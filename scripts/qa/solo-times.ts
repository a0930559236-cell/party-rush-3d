/** Solo (no crowd) finish times per course and difficulty — calibrates the medal targets. */
import { FIXED_STEP_SEC } from "../../src/shared/constants"
import { COURSES } from "../../src/shared/course"
import { FallingTileClock } from "../../src/shared/falling-tiles"
import {
  createNpcRacers,
  NPC_DIFFICULTIES,
  npcInput,
  updateNpcProgress,
} from "../../src/shared/npc"
import { createRunner, stepRunner } from "../../src/shared/player"
import { createWorldSnapshot } from "../../src/shared/world"

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)] ?? Number.NaN
}
for (const course of COURSES) {
  const row: string[] = [course.name]
  for (const level of NPC_DIFFICULTIES) {
    const times: number[] = []
    for (let seed = 1; seed <= 12; seed += 1) {
      const tiles = new FallingTileClock()
      const racer = createNpcRacers(course, seed, 1, level)[0]
      if (racer === undefined) continue
      const sim = createRunner(course.spawn, course.spawnYaw)
      for (let t = 0; t < 120; t += FIXED_STEP_SEC) {
        const world = createWorldSnapshot(course, t, tiles)
        const respawn =
          course.checkpoints.find((c) => c.index === sim.checkpoint)?.respawn ?? course.spawn
        const events = stepRunner(
          sim,
          npcInput(racer, sim, course, world, t),
          world,
          FIXED_STEP_SEC,
          respawn,
        )
        updateNpcProgress(racer, sim, course, FIXED_STEP_SEC)
        if (sim.grounded) {
          const tile = world.fallingTileUnder(sim.position, 0.45)
          if (tile !== null) tiles.touch(tile, t)
        }
        if (events.some((e) => e.kind === "finish")) {
          times.push(t)
          break
        }
      }
    }
    const s = [...times].sort((a, b) => a - b)
    row.push(
      `${level}: best ${s[0]?.toFixed(1)} med ${median(times).toFixed(1)} (${times.length}/12)`,
    )
  }
  console.log(row.join(" | "))
}
