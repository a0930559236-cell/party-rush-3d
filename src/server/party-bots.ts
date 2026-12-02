/** Server-owned AI, using the existing NPC input, runner physics and course data. */
import { FIXED_STEP_SEC, RUNNER } from "../shared/constants"
import { COURSES } from "../shared/course-catalog"
import { tilePhase } from "../shared/falling-tiles"
import { createNpcRacersFor, type NpcRacer, npcInput, updateNpcProgress } from "../shared/npc"
import type { PartyCourse } from "../shared/party-match"
import { partySpawn } from "../shared/party-protocol"
import { createRunner, stepRunner } from "../shared/player"
import type { RemoteRunnerState, RoomPlayer } from "../shared/room-types"
import { SUNRISE_SCRAMBLE } from "../shared/sunrise-scramble"
import type { RunnerSim } from "../shared/types"
import { createWorldSnapshot } from "../shared/world"

export type PartyBots = {
  tick: number
  entries: { racer: NpcRacer; sim: RunnerSim }[]
  tiles: Record<string, number>
}
export const partyCourse = (id: PartyCourse) => COURSES.find((c) => c.id === id) ?? SUNRISE_SCRAMBLE
export function createPartyBots(
  courseId: PartyCourse,
  seed: number,
  players: readonly RoomPlayer[],
): PartyBots {
  const course = partyCourse(courseId),
    grid = players.map((p) => p.id)
  const racers = createNpcRacersFor(
    course,
    seed,
    players.filter((p) => p.bot).map((p) => ({ ...p, difficulty: "normal" as const })),
  )
  return {
    tick: 0,
    tiles: {},
    entries: racers.map((racer) => ({
      racer,
      sim: createRunner(partySpawn(grid, racer.id, course.spawn), course.spawnYaw),
    })),
  }
}
export function stepPartyBots(bots: PartyBots, courseId: PartyCourse, raceMs: number): void {
  if (bots.entries.every((e) => e.racer.finishedAtMs !== null)) return
  const course = partyCourse(courseId),
    target = Math.floor(raceMs / (FIXED_STEP_SEC * 1000))
  // Bound catch-up after a delayed alarm; no single invocation simulates an unbounded backlog.
  const end = Math.min(target, bots.tick + 120)
  for (; bots.tick < end; bots.tick++) {
    const timeSec = 3 + bots.tick * FIXED_STEP_SEC
    const world = createWorldSnapshot(course, timeSec, {
      viewAt: (id, t) => tilePhase(bots.tiles[id] ?? null, t),
    })
    for (const entry of bots.entries) {
      if (entry.racer.finishedAtMs !== null) continue
      const input = npcInput(entry.racer, entry.sim, course, world, timeSec)
      const respawn =
        course.checkpoints.find((c) => c.index === entry.sim.checkpoint)?.respawn ?? course.spawn
      const events = stepRunner(entry.sim, input, world, FIXED_STEP_SEC, respawn)
      updateNpcProgress(entry.racer, entry.sim, course, FIXED_STEP_SEC)
      if (entry.sim.grounded) {
        const id = world.fallingTileUnder(entry.sim.position, RUNNER.radius)
        if (id !== null && tilePhase(bots.tiles[id] ?? null, timeSec).phase === "solid")
          bots.tiles[id] = timeSec
      }
      if (events.some((e) => e.kind === "finish"))
        entry.racer.finishedAtMs = Math.round((bots.tick + 1) * FIXED_STEP_SEC * 1000)
    }
  }
}
export function botStates(bots: PartyBots): RemoteRunnerState[] {
  return bots.entries.map(({ racer, sim }) => ({
    id: racer.id,
    p: [sim.position.x, sim.position.y, sim.position.z],
    v: [sim.velocity.x, sim.velocity.y, sim.velocity.z],
    yaw: sim.yaw,
    st: sim.state,
    cp: sim.checkpoint,
  }))
}
