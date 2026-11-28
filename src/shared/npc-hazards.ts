/**
 * How computer racers read the moving hazards (規劃書 5.4). Pure functions of
 * (course, world, time, runner): no randomness, so every client still
 * simulates byte-identical opponents.
 *
 * - Pendulum: stop short of the swing plane until crossing it is safe.
 * - Sweeper: jump when the arm is about to pass and a jump would clear it.
 * - Falling tiles (and any hole): sidestep to a lane that still has floor,
 *   and only jump when no lane does.
 */

import { sphereVsBox } from "./collision"
import { RUNNER } from "./constants"
import { pendulumAxis, pendulumBobAt, sweeperArmAt } from "./obstacles"
import type { CourseDefinition, PendulumSpec, RunnerSim, SweeperSpec, WorldSnapshot } from "./types"

/** Extra room the racer leaves around the ball, m. */
const PENDULUM_MARGIN = 0.35
/** How far before the swing plane a racer stops and waits, m. */
const PENDULUM_HOLD_RANGE = 3.2

/**
 * Height of a full jump above take-off after `t` seconds (rise gravity until
 * the apex, fall gravity after), matching player.ts with the key held.
 */
export function jumpHeightAt(t: number): number {
  const apexT = RUNNER.jumpSpeed / RUNNER.gravityRise
  if (t <= apexT) return RUNNER.jumpSpeed * t - 0.5 * RUNNER.gravityRise * t * t
  const apex = (RUNNER.jumpSpeed * RUNNER.jumpSpeed) / (2 * RUNNER.gravityRise)
  const fall = t - apexT
  return Math.max(0, apex - 0.5 * RUNNER.gravityFall * fall * fall)
}

/**
 * True while crossing the pendulum's swing plane now would meet the ball.
 * `plannedSpeed` is the speed the racer will cross at (it may be standing).
 */
export function pendulumBlocks(
  spec: PendulumSpec,
  sim: RunnerSim,
  dirX: number,
  dirZ: number,
  timeSec: number,
  plannedSpeed: number,
  reactionSec: number,
): boolean {
  const axis = pendulumAxis(spec)
  // Normal of the swing plane (perpendicular to the swing, horizontal).
  const nx = -axis.z
  const nz = axis.x
  const toward = dirX * nx + dirZ * nz
  if (Math.abs(toward) < 0.35) return false
  const offset = (sim.position.x - spec.pivot.x) * nx + (sim.position.z - spec.pivot.z) * nz
  // Distance still to go before the plane, along the direction of travel.
  const ahead = -offset * Math.sign(toward)
  const band = spec.bobRadius + RUNNER.radius + PENDULUM_MARGIN
  // Already committed (inside the band) or past it, or still far away.
  if (ahead < band || ahead > band + PENDULUM_HOLD_RANGE) return false
  const bottom = spec.pivot.y - spec.length
  if (sim.position.y - RUNNER.radius > bottom + spec.bobRadius * 2) return false

  const speed = Math.max(plannedSpeed, 1)
  // Reaction delays the start of the crossing, not its length.
  const enter = (ahead - band) / speed + reactionSec
  const exit = (ahead + band) / speed + reactionSec
  const lateral =
    (sim.position.x - spec.pivot.x) * axis.x + (sim.position.z - spec.pivot.z) * axis.z
  for (let t = Math.max(0, enter - 0.1); t <= exit; t += 0.05) {
    const bob = pendulumBobAt(spec, timeSec + t).center
    const bobLateral = (bob.x - spec.pivot.x) * axis.x + (bob.z - spec.pivot.z) * axis.z
    if (Math.abs(bobLateral - lateral) < band && bob.y - spec.bobRadius < sim.position.y + 1)
      return true
  }
  return false
}

/**
 * True when the arm is about to hit a racer who keeps running and jumping now
 * takes fewer hits. Near the pivot an arm is always overhead somewhere, so
 * "clears it completely" is too strict; "hit less" is what a player does.
 */
export function sweeperCallsForJump(spec: SweeperSpec, sim: RunnerSim, timeSec: number): boolean {
  const dx = sim.position.x - spec.pivot.x
  const dz = sim.position.z - spec.pivot.z
  const reach = spec.armLength + 3
  if (dx * dx + dz * dz > reach * reach) return false
  if (Math.abs(sim.position.y - spec.pivot.y) > 2) return false
  let firstHit = Number.POSITIVE_INFINITY
  let stayHits = 0
  let jumpHits = 0
  // Long enough to cover the landing: a jump that clears one pass but lands
  // on the pivot as the arm comes round again is no better than staying.
  for (let t = 0.04; t <= 0.8; t += 0.04) {
    const arm = sweeperArmAt(spec, timeSec + t)
    const x = sim.position.x + sim.velocity.x * t
    const z = sim.position.z + sim.velocity.z * t
    if (sphereVsBox({ x, y: sim.position.y, z }, RUNNER.radius, arm).hit) {
      stayHits += 1
      firstHit = Math.min(firstHit, t)
    }
    if (sphereVsBox({ x, y: sim.position.y + jumpHeightAt(t), z }, RUNNER.radius, arm).hit)
      jumpHits += 1
  }
  // Too late to get off the ground in time: take the hit rather than hop into it.
  return stayHits > 0 && firstHit >= 0.12 && jumpHits < stayHits
}

/** Every pendulum/sweeper in a course, collected once per course. */
export type HazardIndex = {
  readonly pendulums: readonly PendulumSpec[]
  readonly sweepers: readonly SweeperSpec[]
}

const indexCache = new WeakMap<CourseDefinition, HazardIndex>()

export function hazardsOf(course: CourseDefinition): HazardIndex {
  const known = indexCache.get(course)
  if (known !== undefined) return known
  const pendulums: PendulumSpec[] = []
  const sweepers: SweeperSpec[] = []
  for (const obstacle of course.obstacles) {
    if (obstacle.kind === "pendulum") pendulums.push(obstacle)
    if (obstacle.kind === "sweeper") sweepers.push(obstacle)
  }
  const index = { pendulums, sweepers }
  indexCache.set(course, index)
  return index
}

/** Lateral offsets tried when the floor straight ahead is missing, m. */
const LANE_OFFSETS = [1.5, -1.5, 3, -3] as const
/** How far above the racer's feet still counts as "the same floor", m. */
const SAME_FLOOR = 0.6

/**
 * When the floor straight ahead is gone (a fallen tile) but floor at the same
 * height exists to one side, the sideways offset to steer towards; null when
 * the way is clear or there is no floor anywhere (a real gap: jump it).
 */
export function openLaneOffset(
  sim: RunnerSim,
  dirX: number,
  dirZ: number,
  world: WorldSnapshot,
  lookAhead: number,
): number | null {
  const feet = sim.position.y - RUNNER.radius
  const floorAt = (x: number, z: number): boolean => {
    const support = world.supportHeightAt(x, z, sim.position.y)
    return support !== null && Math.abs(support - feet) < SAME_FLOOR
  }
  const clear = (side: number): boolean => {
    // Perpendicular to travel: (dirZ, -dirX) is "right" of the direction.
    const ox = dirZ * side
    const oz = -dirX * side
    for (const step of [0.7, lookAhead * 0.6, lookAhead]) {
      if (!floorAt(sim.position.x + dirX * step + ox, sim.position.z + dirZ * step + oz))
        return false
    }
    return true
  }
  if (!sim.grounded || clear(0)) return null
  for (const side of LANE_OFFSETS) if (clear(side)) return side
  return null
}

/** How far beside a sweeper's post a racer passes, m. */
const HUB_CLEARANCE = 2.2
/** Start bending around a post this far before it, m. */
const HUB_LOOKAHEAD = 8

/**
 * A sweeper arm turns about its post, so the post itself is always under the
 * arm: running straight over it means a guaranteed hit. When the route passes
 * within HUB_CLEARANCE of a post ahead, the point beside the post to aim at
 * (on whichever side the racer already is); null otherwise.
 */
export function hubDetour(
  course: CourseDefinition,
  sim: RunnerSim,
  world: WorldSnapshot,
  dirX: number,
  dirZ: number,
): { x: number; z: number } | null {
  const feet = sim.position.y - RUNNER.radius
  const floorAt = (x: number, z: number): boolean => {
    const support = world.supportHeightAt(x, z, sim.position.y)
    return support !== null && Math.abs(support - feet) < SAME_FLOOR
  }
  for (const spec of hazardsOf(course).sweepers) {
    if (Math.abs(sim.position.y - spec.pivot.y) > 2) continue
    const px = spec.pivot.x - sim.position.x
    const pz = spec.pivot.z - sim.position.z
    const along = px * dirX + pz * dirZ
    // Hold the line until clear past the post, or it cuts back into the arm.
    if (along < -1.2 || along > HUB_LOOKAHEAD) continue
    // Signed sideways distance of the post from the line of travel.
    const side = px * dirZ - pz * dirX
    if (Math.abs(side) >= HUB_CLEARANCE) continue
    // Prefer the side the racer is already on; on a narrow bridge neither
    // side has floor, and the jump logic has to handle the post instead.
    const preferred = side >= 0 ? -1 : 1
    for (const away of [preferred, -preferred]) {
      const x = spec.pivot.x + dirZ * HUB_CLEARANCE * away
      const z = spec.pivot.z - dirX * HUB_CLEARANCE * away
      // Room for the body as well: the runner is 0.9 m wide.
      const edgeX = spec.pivot.x + dirZ * (HUB_CLEARANCE + 0.7) * away
      const edgeZ = spec.pivot.z - dirX * (HUB_CLEARANCE + 0.7) * away
      if (floorAt(x, z) && floorAt(edgeX, edgeZ)) return { x, z }
    }
    return null
  }
  return null
}
