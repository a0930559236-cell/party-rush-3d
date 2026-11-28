import { describe, expect, test } from "bun:test"
import { FIXED_STEP_SEC } from "../src/shared/constants"
import { COURSES } from "../src/shared/course"
import { deck, pendulum, sweeper } from "../src/shared/course-builders"
import { themeFor } from "../src/shared/course-themes"
import { FallingTileClock } from "../src/shared/falling-tiles"
import {
  createNpcRacers,
  NPC_DIFFICULTIES,
  NPC_PROFILES,
  npcInput,
  updateNpcProgress,
} from "../src/shared/npc"
import { hubDetour, openLaneOffset, pendulumBlocks } from "../src/shared/npc-hazards"
import { pendulumBobAt } from "../src/shared/obstacles"
import { createRunner, stepRunner } from "../src/shared/player"
import type { CourseDefinition, ObstacleSpec, Platform } from "../src/shared/types"
import { createWorldSnapshot } from "../src/shared/world"
import { makeSim } from "./support/npc-fixtures"

/** Runs `count` racers of one difficulty; returns how many finished inside the limit. */
function race(course: CourseDefinition, seed: number, level: (typeof NPC_DIFFICULTIES)[number]) {
  const tiles = new FallingTileClock()
  const racers = createNpcRacers(course, seed, 8, level)
  const sims = racers.map((_r, i) =>
    createRunner(
      { x: course.spawn.x + ((i % 4) - 1.5) * 1.5, y: course.spawn.y, z: course.spawn.z },
      0,
    ),
  )
  const done = racers.map(() => false)
  for (let t = 0; t < 150 && !done.every(Boolean); t += FIXED_STEP_SEC) {
    const world = createWorldSnapshot(course, t, tiles)
    racers.forEach((racer, i) => {
      const sim = sims[i]
      if (sim === undefined || done[i]) return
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
      if (events.some((e) => e.kind === "finish")) done[i] = true
    })
  }
  return done.filter(Boolean).length
}

describe("the three courses (規劃書 4.1, N-05)", () => {
  test("there are three courses, each with a theme", () => {
    expect(COURSES.map((c) => c.id)).toEqual(["sunrise-scramble", "frost-peaks", "neon-city"])
    for (const course of COURSES) expect(themeFor(course.id)).not.toBeNull()
  })

  test("checkpoint indices run 0..n in order", () => {
    for (const course of COURSES) {
      course.checkpoints.forEach((checkpoint, index) => {
        expect(Number(checkpoint.index)).toBe(index)
      })
    }
  })

  for (const course of COURSES) {
    test(`${course.name}: all 8 normal racers finish`, () => {
      expect(race(course, 1, "normal")).toBe(8)
    })
  }
})

describe("difficulty profiles", () => {
  test("easy is slower and slower to react than hard", () => {
    expect(NPC_PROFILES.easy.maxSkill).toBeLessThanOrEqual(NPC_PROFILES.hard.minSkill)
    expect(NPC_PROFILES.easy.reactionSec).toBeGreaterThan(NPC_PROFILES.hard.reactionSec)
  })

  test("a mixed field cycles through the given difficulties", () => {
    const racers = createNpcRacers(COURSES[0] as CourseDefinition, 3, 6, NPC_DIFFICULTIES)
    expect(racers.map((r) => r.difficulty)).toEqual([
      "easy",
      "normal",
      "hard",
      "easy",
      "normal",
      "hard",
    ])
    for (const racer of racers) {
      const profile = NPC_PROFILES[racer.difficulty]
      expect(racer.skill).toBeGreaterThanOrEqual(profile.minSkill)
      expect(racer.skill).toBeLessThanOrEqual(profile.maxSkill)
    }
  })
})

const flat = (
  platforms: readonly Platform[],
  obstacles: readonly ObstacleSpec[],
): CourseDefinition => ({
  id: "p3-test",
  name: "p3",
  spawn: { x: 0, y: 1, z: 0 },
  spawnYaw: 0,
  platforms,
  obstacles,
  checkpoints: [],
  finish: { center: { x: 0, y: 0, z: 999 }, halfExtents: { x: 1, y: 1, z: 1 }, yaw: 0 },
  killY: -14,
  waypoints: [{ x: 0, y: 0, z: 30 }],
})

describe("reading hazards", () => {
  const spec = pendulum("p", 0, 10)

  test("within one swing there are moments to wait and moments to go", () => {
    const sim = makeSim({ x: 0, y: 0.45, z: 7 })
    let wait = 0
    let go = 0
    for (let t = 0; t < spec.periodSec; t += 0.05) {
      if (pendulumBlocks(spec, sim, 0, 1, t, 7, 0.18)) wait += 1
      else go += 1
    }
    expect(wait).toBeGreaterThan(0)
    expect(go).toBeGreaterThan(0)
    expect(pendulumBobAt(spec, 0).center.x).toBeCloseTo(0, 6)
  })

  test("ignores a pendulum it is not heading towards", () => {
    const sim = makeSim({ x: 0, y: 0.45, z: 7 })
    expect(pendulumBlocks(spec, sim, 1, 0, 0, 7, 0.18)).toBe(false)
  })

  test("steps round a sweeper's post when there is floor beside it, not off a bridge", () => {
    const post = sweeper("s", { x: 0, y: 0.9, z: 10 }, 5, 90, 0)
    const wide = flat([deck("d", "path", "#fff", -5, 5, -5, 30)], [post])
    const sim = makeSim({ x: 0, y: 0.45, z: 5 })
    const detour = hubDetour(wide, sim, createWorldSnapshot(wide, 0), 0, 1)
    expect(detour).not.toBeNull()
    expect(Math.abs(detour?.x ?? 0)).toBeGreaterThan(2)
    const bridge = flat([deck("b", "bridge", "#fff", -1.4, 1.4, -5, 30)], [post])
    expect(hubDetour(bridge, sim, createWorldSnapshot(bridge, 0), 0, 1)).toBeNull()
  })

  test("sidesteps a hole in the floor but jumps a real gap", () => {
    const holey = flat(
      [
        deck("left", "path", "#fff", -5, -0.8, -5, 30),
        deck("right", "path", "#fff", 0.8, 5, -5, 30),
        deck("near", "path", "#fff", -0.8, 0.8, -5, 6),
      ],
      [],
    )
    const sim = makeSim({ x: 0, y: 0.45, z: 5 })
    const lane = openLaneOffset(sim, 0, 1, createWorldSnapshot(holey, 0), 2.9)
    expect(lane).not.toBeNull()
    expect(Math.abs(lane ?? 0)).toBeGreaterThanOrEqual(1.5)
    const gap = flat(
      [deck("a", "path", "#fff", -5, 5, -5, 6), deck("b", "path", "#fff", -5, 5, 10, 30)],
      [],
    )
    expect(openLaneOffset(sim, 0, 1, createWorldSnapshot(gap, 0), 2.9)).toBeNull()
  })
})
