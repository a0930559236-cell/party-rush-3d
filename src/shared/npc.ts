/**
 * Deterministic NPC racers for Wobble Rush 3D.
 *
 * Every NPC decision is a pure function of (seed, course, tick sequence), so
 * each multiplayer client simulates byte-identical opponents locally with
 * zero server cost. No `Math.random`, no `Date.now`, no hidden state beyond
 * the fields on `NpcRacer`.
 */

import { FIXED_STEP_SEC, NPC, RUNNER } from "./constants"
import {
  hazardsOf,
  hubDetour,
  openLaneOffset,
  pendulumBlocks,
  sweeperCallsForJump,
} from "./npc-hazards"
import { hashString, mulberry32, type Rng, randomRange } from "./rng"
import {
  asPlayerId,
  type CourseDefinition,
  NEUTRAL_INPUT,
  type PlayerId,
  type PlayerInput,
  type RunnerSim,
  type Vec3,
  type WorldSnapshot,
} from "./types"

/** Playful racer names for the computer opponents (original, not from any other game). */
export const NPC_NAMES: readonly string[] = [
  "閃電餅乾",
  "搖搖小溫",
  "豆腐快車",
  "酥皮船長",
  "之字小莉",
  "酸瓜火箭",
  "麵條騎士",
  "飛船貝蒂",
  "襪子先生",
  "迷糊蜂",
]

export const NPC_DIFFICULTIES = ["easy", "normal", "hard"] as const
export type NpcDifficulty = (typeof NPC_DIFFICULTIES)[number]

export type NpcProfile = {
  readonly label: string
  /** Run-speed multiplier range; each racer draws one. */
  readonly minSkill: number
  readonly maxSkill: number
  /** Delay before reacting to a ledge or gap, s. */
  readonly reactionSec: number
  /** Steering noise: a sloppier racer weaves more. */
  readonly wobbleAmplitude: number
  /** Share of pendulums / sweepers the racer actually times (the rest it charges). */
  readonly caution: number
  /** Sidesteps holes in the floor instead of jumping into the next one. */
  readonly avoidsHoles: boolean
}

/**
 * 規劃書 5.4: the three levels differ in reaction time, mistakes and top
 * speed. "normal" keeps the original racers' numbers exactly.
 */
export const NPC_PROFILES: Readonly<Record<NpcDifficulty, NpcProfile>> = {
  easy: {
    label: "簡單",
    minSkill: 0.7,
    maxSkill: 0.82,
    reactionSec: 0.3,
    wobbleAmplitude: 0.5,
    caution: 0.4,
    avoidsHoles: true,
  },
  normal: {
    label: "普通",
    minSkill: NPC.minSkill,
    maxSkill: NPC.maxSkill,
    reactionSec: NPC.reactionSec,
    wobbleAmplitude: NPC.wobbleAmplitude,
    caution: 0.85,
    avoidsHoles: true,
  },
  hard: {
    label: "困難",
    minSkill: 0.95,
    maxSkill: 1,
    reactionSec: 0.1,
    wobbleAmplitude: 0.18,
    caution: 1,
    avoidsHoles: true,
  },
}

/**
 * The seven rivals of a solo race or a tournament (規劃書 5.4: a mix spreads
 * the pack). 「標準」 is the default; 「輕鬆」 is for showing the game to an
 * audience, so the presenter is not knocked out in the first round (規劃書 10).
 */
export const RIVAL_STRENGTHS = ["easy", "mixed", "hard"] as const
export type RivalStrength = (typeof RIVAL_STRENGTHS)[number]

export const RIVAL_STRENGTH_LABELS: Readonly<Record<RivalStrength, string>> = {
  easy: "輕鬆",
  mixed: "標準",
  hard: "激烈",
}

export const RIVAL_FIELDS: Readonly<Record<RivalStrength, readonly NpcDifficulty[]>> = {
  easy: ["easy", "normal", "easy", "easy", "normal", "easy", "easy"],
  mixed: ["hard", "normal", "easy", "normal", "hard", "easy", "normal"],
  hard: ["hard", "hard", "normal", "hard", "hard", "normal", "hard"],
}

export type NpcRacer = {
  readonly id: PlayerId
  readonly name: string
  readonly colorIndex: number
  readonly difficulty: NpcDifficulty
  /** Multiplier on run speed drawn from the difficulty's range; spreads the pack. */
  readonly skill: number
  waypointIndex: number
  reactionTimer: number
  /** Seconds spent waiting at the current hazard; past PATIENCE_SEC it goes anyway. */
  holdSec: number
  wobblePhase: number
  finishedAtMs: number | null
}

/**
 * `reactionTimer` encodes the jump state machine so no extra fields are
 * needed (the type above is the multiplayer-serialisable contract):
 *   0               — idle, no hazard detected
 *   > 0             — hazard detected, counting down the reaction delay
 *   REACTION_READY  — delay elapsed; fire on the next `npcInput` tick
 *   JUMP_LATCHED    — already fired for this continuous hazard (rising edge)
 * Clearing the hazard resets the timer to 0, cancelling a pending jump and
 * re-arming the latch.
 */
const REACTION_READY = -0.5
const JUMP_LATCHED = -1

/** Waypoint must be at least this much higher than the NPC to trigger a jump. */
const ELEVATED_JUMP_DELTA = 0.6
/** Depth below the NPC's feet at which the ground probe samples the world. */
const GAP_PROBE_DROP = 1.2
/** Remaining distance to the final waypoint that triggers a finish-line lunge. */
const DIVE_DISTANCE = 6
/** Fraction of the NPC's top speed required before it will dive. */
const DIVE_SPEED_FRACTION = 0.85

/** Fisher–Yates shuffle driven by the seeded RNG (deterministic). */
const shuffle = (items: readonly string[], rng: Rng): string[] => {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const a = result[i]
    const b = result[j]
    if (a !== undefined && b !== undefined) {
      result[i] = b
      result[j] = a
    }
  }
  return result
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max)

/** Who an NPC is, independent of the course: kept across tournament rounds. */
export type NpcEntrant = {
  readonly id: PlayerId
  readonly name: string
  readonly colorIndex: number
  readonly difficulty: NpcDifficulty
}

const levelAt = (difficulty: NpcDifficulty | readonly NpcDifficulty[], i: number): NpcDifficulty =>
  typeof difficulty === "string" ? difficulty : (difficulty[i % difficulty.length] ?? "normal")

/** Names drawn without repetition; past the pool, later cycles get a numeric suffix. */
function entrantsFrom(
  rng: Rng,
  count: number,
  difficulty: NpcDifficulty | readonly NpcDifficulty[],
): NpcEntrant[] {
  const names = shuffle(NPC_NAMES, rng)
  const entrants: NpcEntrant[] = []
  for (let i = 0; i < count; i++) {
    const cycle = Math.floor(i / names.length)
    const base = names[i % names.length] ?? `Racer ${i + 1}`
    entrants.push({
      id: asPlayerId(`npc-${i}`),
      name: cycle === 0 ? base : `${base} ${cycle + 1}`,
      colorIndex: i,
      difficulty: levelAt(difficulty, i),
    })
  }
  return entrants
}

function racersFrom(rng: Rng, entrants: readonly NpcEntrant[]): NpcRacer[] {
  return entrants.map((entrant) => {
    const profile = NPC_PROFILES[entrant.difficulty]
    return {
      ...entrant,
      skill: randomRange(rng, profile.minSkill, profile.maxSkill),
      waypointIndex: 0,
      reactionTimer: 0,
      wobblePhase: randomRange(rng, 0, Math.PI * 2),
      holdSec: 0,
      finishedAtMs: null,
    }
  })
}

/**
 * A field of opponents for a tournament or a solo race: names and colours
 * depend only on the seed, so the same rivals can race several courses.
 */
export function createNpcEntrants(
  seed: number,
  count: number,
  difficulty: NpcDifficulty | readonly NpcDifficulty[] = "normal",
): NpcEntrant[] {
  return entrantsFrom(mulberry32(seed >>> 0), count, difficulty)
}

/** Racers for known entrants on one course; skill and wobble are seeded per course. */
export function createNpcRacersFor(
  course: CourseDefinition,
  seed: number,
  entrants: readonly NpcEntrant[],
): NpcRacer[] {
  return racersFrom(mulberry32((seed ^ hashString(course.id)) >>> 0), entrants)
}

/**
 * Build `count` racers deterministically from `seed` (mixed with the course
 * id so different courses field different packs from the same seed). This is
 * the multiplayer path: every client calls it with the room's seed, so the
 * draw order (names first, then skill and wobble per racer) must not change.
 */
export function createNpcRacers(
  course: CourseDefinition,
  seed: number,
  count: number,
  difficulty: NpcDifficulty | readonly NpcDifficulty[] = "normal",
): NpcRacer[] {
  const rng = mulberry32((seed ^ hashString(course.id)) >>> 0)
  return racersFrom(rng, entrantsFrom(rng, count, difficulty))
}

/** True when the current target warrants a jump (ledge above, or gap ahead). */
const detectJumpCondition = (
  sim: RunnerSim,
  target: Vec3,
  dist: number,
  dirX: number,
  dirZ: number,
  world: WorldSnapshot,
): boolean => {
  if (target.y - sim.position.y > ELEVATED_JUMP_DELTA && dist <= NPC.jumpLookAhead) {
    return true
  }
  if (dist <= 1e-6) {
    return false
  }
  // Look ahead for a hole: `hasFallen` only reports "already fell", so ask the
  // world what supports the column the runner is about to enter.
  //
  // The probe distance is speed-derived on purpose. A fixed look-ahead makes a
  // fast runner jump far too early and land inside the gap it was avoiding; this
  // keeps take-off just short of the ledge whatever the runner's speed.
  const speed = Math.hypot(sim.velocity.x, sim.velocity.z)
  const lookAhead = Math.min(NPC.jumpLookAhead, speed * (NPC.reactionSec + 0.06) + 0.5)
  const aheadX = sim.position.x + dirX * lookAhead
  const aheadZ = sim.position.z + dirZ * lookAhead
  const support = world.supportHeightAt(aheadX, aheadZ, sim.position.y)
  return support === null || sim.position.y - support > GAP_PROBE_DROP
}

/**
 * Compute this tick's input for one NPC. Steering is expressed in world
 * space: `cameraYaw` is fixed at 0 and forward/strafe carry the normalised
 * XZ direction towards the target waypoint, scaled by `skill`.
 */
export function npcInput(
  npc: NpcRacer,
  sim: RunnerSim,
  course: CourseDefinition,
  world: WorldSnapshot,
  timeSec: number,
): PlayerInput {
  const waypoints = course.waypoints
  const lastIndex = waypoints.length - 1
  const targetIndex = clamp(npc.waypointIndex, 0, Math.max(lastIndex, 0))
  const target = waypoints[targetIndex]
  if (target === undefined) {
    return NEUTRAL_INPUT
  }

  const profile = NPC_PROFILES[npc.difficulty]
  const dx = target.x - sim.position.x
  const dz = target.z - sim.position.z
  const dist = Math.hypot(dx, dz)
  const dirX = dist > 1e-6 ? dx / dist : 0
  const dirZ = dist > 1e-6 ? dz / dist : 0
  const steer = steerDirection(npc, profile, sim, course, world, dirX, dirZ)

  // NPCs steer in world space with cameraYaw fixed at 0, where the right-hand
  // axis is -X. Negating dirX expresses the world direction in the same
  // camera-relative strafe channel a human's D key uses.
  let forward = steer.z * npc.skill
  let strafe = -steer.x * npc.skill
  strafe +=
    Math.sin(timeSec * 2 * Math.PI * NPC.wobbleHz + npc.wobblePhase) * profile.wobbleAmplitude

  // Pendulums: wait short of the swing plane until the ball has gone by.
  // A racer that has waited PATIENCE_SEC goes anyway, like an impatient human,
  // so no swing timing can park it for good.
  const blocked = sim.grounded && waitsForPendulum(npc, profile, sim, course, dirX, dirZ, timeSec)
  // npcInput runs once per fixed simulation step, so it can keep the clock.
  npc.holdSec = blocked ? npc.holdSec + FIXED_STEP_SEC : 0
  if (blocked && npc.holdSec < PATIENCE_SEC) {
    forward = 0
    strafe = 0
  }

  // Jump: rising-edge only, gated by the reaction-delay state machine.
  const jumpCondition = detectJumpCondition(sim, target, dist, steer.x, steer.z, world)
  let jumpPressed = false
  if (jumpCondition) {
    if (npc.reactionTimer === 0) {
      npc.reactionTimer = profile.reactionSec
    } else if (npc.reactionTimer === REACTION_READY) {
      jumpPressed = true
      npc.reactionTimer = JUMP_LATCHED
    }
  } else if (npc.reactionTimer !== 0) {
    npc.reactionTimer = 0
  }
  // Sweepers are timed, not reacted to: the jump fires the moment it would clear the arm.
  if (!jumpPressed && sim.grounded && jumpsSweeper(npc, profile, sim, course, timeSec)) {
    jumpPressed = true
  }
  // Keep the key held for the whole rise so the jump reaches full height.
  const jumpHeld = jumpPressed || sim.jumpRising

  // Dive: finish-line lunge when grounded and moving near top speed.
  const finalWaypoint = waypoints[lastIndex]
  let divePressed = false
  if (finalWaypoint !== undefined && sim.grounded && sim.diveTimer <= 0 && sim.diveCooldown <= 0) {
    const finalDist = Math.hypot(finalWaypoint.x - sim.position.x, finalWaypoint.z - sim.position.z)
    const speed = Math.hypot(sim.velocity.x, sim.velocity.z)
    if (finalDist < DIVE_DISTANCE && speed >= RUNNER.runSpeed * npc.skill * DIVE_SPEED_FRACTION) {
      divePressed = true
    }
  }

  forward = clamp(Number.isFinite(forward) ? forward : 0, -1, 1)
  strafe = clamp(Number.isFinite(strafe) ? strafe : 0, -1, 1)

  return { forward, strafe, jumpHeld, jumpPressed, divePressed, cameraYaw: 0 }
}

/** Deterministic per racer and hazard: does this racer time this one? */
const isCareful = (npc: NpcRacer, profile: NpcProfile, hazardId: string): boolean =>
  profile.caution >= 1 || (hashString(`${npc.id}|${hazardId}`) % 1000) / 1000 < profile.caution

/**
 * Direction to run: straight at the waypoint, bent around a hole in the floor,
 * and on ice aimed at the velocity the racer wants instead of the way it
 * faces, so it counter-steers a slide instead of drifting off the edge.
 */
function steerDirection(
  npc: NpcRacer,
  profile: NpcProfile,
  sim: RunnerSim,
  course: CourseDefinition,
  world: WorldSnapshot,
  dirX: number,
  dirZ: number,
): { x: number; z: number } {
  let x = dirX
  let z = dirZ
  const detour = hubDetour(course, sim, world, dirX, dirZ)
  if (detour !== null) {
    const ax = detour.x - sim.position.x
    const az = detour.z - sim.position.z
    const length = Math.hypot(ax, az)
    if (length > 1e-6) {
      x = ax / length
      z = az / length
    }
  }
  if (profile.avoidsHoles) {
    const lane = openLaneOffset(sim, dirX, dirZ, world, NPC.jumpLookAhead * 0.9)
    if (lane !== null) {
      x = dirX * 2 + dirZ * lane
      z = dirZ * 2 - dirX * lane
    }
  }
  if (sim.grounded && sim.surfaceFriction < 0.6) {
    const top = RUNNER.runSpeed * npc.skill
    x = x * top - sim.velocity.x * ICE_CORRECTION
    z = z * top - sim.velocity.z * ICE_CORRECTION
  }
  const length = Math.hypot(x, z)
  return length > 1e-6 ? { x: x / length, z: z / length } : { x: dirX, z: dirZ }
}

/** Longest a racer waits for one pendulum, s. */
const PATIENCE_SEC = 2.5

/** Share of the current slide cancelled by ice steering. */
const ICE_CORRECTION = 0.6

function waitsForPendulum(
  npc: NpcRacer,
  profile: NpcProfile,
  sim: RunnerSim,
  course: CourseDefinition,
  dirX: number,
  dirZ: number,
  timeSec: number,
): boolean {
  const planned = RUNNER.runSpeed * npc.skill * 0.9
  for (const spec of hazardsOf(course).pendulums) {
    if (!isCareful(npc, profile, spec.id)) continue
    if (pendulumBlocks(spec, sim, dirX, dirZ, timeSec, planned, profile.reactionSec)) return true
  }
  return false
}

function jumpsSweeper(
  npc: NpcRacer,
  profile: NpcProfile,
  sim: RunnerSim,
  course: CourseDefinition,
  timeSec: number,
): boolean {
  for (const spec of hazardsOf(course).sweepers) {
    if (!isCareful(npc, profile, spec.id)) continue
    if (sweeperCallsForJump(spec, sim, timeSec)) return true
  }
  return false
}

/**
 * Advance waypoint progress and tick the reaction timer. Pure function of
 * its arguments: advances `waypointIndex` (never backwards, clamped at the
 * last waypoint) while the NPC is inside `NPC.waypointRadius` of its target.
 */
export function updateNpcProgress(
  npc: NpcRacer,
  sim: RunnerSim,
  course: CourseDefinition,
  dt: number,
): void {
  if (npc.reactionTimer > 0) {
    npc.reactionTimer -= dt
    if (npc.reactionTimer <= 0) {
      npc.reactionTimer = REACTION_READY
    }
  }

  const waypoints = course.waypoints
  const lastIndex = waypoints.length - 1
  if (lastIndex < 0) {
    return
  }
  npc.waypointIndex = clamp(npc.waypointIndex, 0, lastIndex)
  while (npc.waypointIndex < lastIndex) {
    const target = waypoints[npc.waypointIndex]
    if (target === undefined) {
      break
    }
    const dist = Math.hypot(target.x - sim.position.x, target.z - sim.position.z)
    if (dist >= NPC.waypointRadius) {
      break
    }
    npc.waypointIndex += 1
  }
}
