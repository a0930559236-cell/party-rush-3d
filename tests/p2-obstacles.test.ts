import { describe, expect, test } from "bun:test"
import { FALLING_TILE, FIXED_STEP_SEC, RUNNER } from "../src/shared/constants"
import { bouncePad, box, deck, iceDeck, pendulum, tileGrid } from "../src/shared/course-builders"
import { FallingTileClock, tilePhase } from "../src/shared/falling-tiles"
import { pendulumAngleAt, pendulumBobAt } from "../src/shared/obstacles"
import { createRunner, stepRunner } from "../src/shared/player"
import type { CourseDefinition, ObstacleSpec, Platform, PlayerInput } from "../src/shared/types"
import { asCheckpointIndex, asObstacleId, NEUTRAL_INPUT } from "../src/shared/types"
import { createWorldSnapshot } from "../src/shared/world"

const flat = (
  platforms: readonly Platform[],
  obstacles: readonly ObstacleSpec[],
): CourseDefinition => ({
  id: "p2-test",
  name: "p2",
  spawn: { x: 0, y: 1, z: 0 },
  spawnYaw: 0,
  platforms,
  obstacles,
  checkpoints: [
    {
      index: asCheckpointIndex(0),
      id: asObstacleId("cp"),
      respawn: { x: 0, y: 1, z: 0 },
      trigger: box({ x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 1 }),
      label: "start",
    },
  ],
  finish: box({ x: 0, y: 1, z: 999 }, { x: 1, y: 1, z: 1 }),
  killY: -20,
  waypoints: [],
})

const forward: PlayerInput = { ...NEUTRAL_INPUT, forward: 1 }

function run(
  course: CourseDefinition,
  input: PlayerInput,
  seconds: number,
  start = { x: 0, y: 0.45, z: 0 },
) {
  const sim = createRunner(start, 0)
  const events: string[] = []
  let peakY = sim.position.y
  for (let t = 0; t < seconds; t += FIXED_STEP_SEC) {
    const world = createWorldSnapshot(course, t)
    for (const event of stepRunner(sim, input, world, FIXED_STEP_SEC, course.spawn))
      events.push(event.kind)
    peakY = Math.max(peakY, sim.position.y)
  }
  return { sim, events, peakY }
}

describe("pendulum", () => {
  const spec = pendulum("p", 0, 10)

  test("hangs straight down at the centre of its swing and is slowest at the ends", () => {
    const quarter = spec.periodSec / 4
    expect(pendulumAngleAt(spec, 0).angle).toBeCloseTo(0, 6)
    expect(Math.abs(pendulumAngleAt(spec, 0).rate)).toBeGreaterThan(1)
    expect(pendulumAngleAt(spec, quarter).angle).toBeCloseTo((spec.amplitudeDeg * Math.PI) / 180, 6)
    expect(pendulumAngleAt(spec, quarter).rate).toBeCloseTo(0, 6)
  })

  test("the ball swings low enough that it cannot be jumped", () => {
    const lowest = pendulumBobAt(spec, 0)
    expect(lowest.center.y - lowest.radius).toBeLessThan(0.2)
    expect(lowest.center.y + lowest.radius).toBeGreaterThan(1.9)
  })

  test("is deterministic", () => {
    expect(pendulumBobAt(spec, 2.37)).toEqual(pendulumBobAt(spec, 2.37))
  })

  test("knocks a runner standing in its path and makes it stumble", () => {
    const course = flat([deck("floor", "path", "#fff", -10, 10, -10, 20)], [pendulum("p", 0, 0)])
    const { events } = run(course, NEUTRAL_INPUT, 0.5)
    expect(events).toContain("hit")
  })
})

describe("bounce pad", () => {
  const course = flat(
    [deck("floor", "path", "#fff", -6, 6, -6, 30)],
    [bouncePad("pad", -2, 2, 3, 6, { boost: { x: 0, y: 0, z: 0 } })],
  )

  test("launches to the same height whether or not jump is held", () => {
    const released = run(course, forward, 2)
    const held = run(course, { ...forward, jumpHeld: true }, 2)
    expect(released.events).toContain("bounce")
    expect(released.peakY).toBeGreaterThan(4)
    expect(Math.abs(released.peakY - held.peakY)).toBeLessThan(0.05)
  })

  test("is flush enough to walk onto (no snag at the lip)", () => {
    const { events } = run(course, forward, 1.2)
    expect(events).toContain("bounce")
  })

  describe("boost is a guaranteed carry, not an add-on", () => {
    const carry = flat(
      [deck("floor", "path", "#fff", -6, 6, -6, 60)],
      [bouncePad("pad", -2, 2, 3, 6, { boost: { x: 0, y: 0, z: 10 } })],
    )
    const launchSpeedZ = (input: PlayerInput, start: { x: number; y: number; z: number }) => {
      const sim = createRunner(start, 0)
      for (let t = 0; t < 2; t += FIXED_STEP_SEC) {
        const events = stepRunner(
          sim,
          input,
          createWorldSnapshot(carry, t),
          FIXED_STEP_SEC,
          carry.spawn,
        )
        if (events.some((e) => e.kind === "bounce")) return sim.velocity.z
      }
      throw new Error("never launched")
    }

    test("a runner standing still on the pad is carried forward", () => {
      expect(launchSpeedZ(NEUTRAL_INPUT, { x: 0, y: 0.5, z: 4.5 })).toBeCloseTo(10, 1)
    })

    test("a runner already faster than the carry keeps their own speed", () => {
      const fast = flat(carry.platforms, [
        bouncePad("pad", -2, 2, 3, 6, { boost: { x: 0, y: 0, z: 4 } }),
      ])
      const sim = createRunner({ x: 0, y: 0.45, z: -5 }, 0)
      let before = 0
      for (let t = 0; t < 2; t += FIXED_STEP_SEC) {
        const v = sim.velocity.z
        const events = stepRunner(
          sim,
          forward,
          createWorldSnapshot(fast, t),
          FIXED_STEP_SEC,
          fast.spawn,
        )
        if (events.some((e) => e.kind === "bounce")) {
          before = v
          break
        }
      }
      expect(before).toBeGreaterThan(4)
      expect(sim.velocity.z).toBeLessThanOrEqual(before + 0.5)
    })
  })
})

describe("ice", () => {
  const stopDistance = (platform: Platform): number => {
    const course = flat([platform], [])
    const sim = createRunner({ x: 0, y: 0.45, z: 0 }, 0)
    let t = 0
    for (; t < 1.5; t += FIXED_STEP_SEC)
      stepRunner(sim, forward, createWorldSnapshot(course, t), FIXED_STEP_SEC, course.spawn)
    const brakeFrom = sim.position.z
    for (; t < 6; t += FIXED_STEP_SEC)
      stepRunner(sim, NEUTRAL_INPUT, createWorldSnapshot(course, t), FIXED_STEP_SEC, course.spawn)
    return sim.position.z - brakeFrom
  }

  test("a runner slides much further before stopping", () => {
    const normal = stopDistance(deck("d", "path", "#fff", -5, 5, -5, 200))
    const icy = stopDistance(iceDeck("i", -5, 5, -5, 200))
    expect(icy).toBeGreaterThan(normal * 4)
  })

  test("the world reports the grip of the ground", () => {
    const course = flat([iceDeck("i", -5, 5, -5, 5)], [])
    const result = createWorldSnapshot(course, 0).resolve(
      { x: 0, y: 0.45, z: 0 },
      { x: 0, y: 0.4, z: 0 },
      { x: 0, y: -1, z: 0 },
      RUNNER.radius,
    )
    expect(result.grounded).toBe(true)
    expect(result.friction).toBeCloseTo(0.15)
  })
})

describe("falling tiles", () => {
  test("phases: solid → shaking → gone → solid", () => {
    expect(tilePhase(null, 5).phase).toBe("solid")
    expect(tilePhase(1, 1.2).phase).toBe("shaking")
    expect(tilePhase(1, 1 + FALLING_TILE.shakeSec + 0.1).phase).toBe("gone")
    expect(tilePhase(1, 1 + FALLING_TILE.shakeSec + FALLING_TILE.goneSec + 0.1).phase).toBe("solid")
  })

  test("a second touch while shaking does not restart the countdown", () => {
    const clock = new FallingTileClock()
    clock.touch("t", 1)
    clock.touch("t", 1.5)
    expect(clock.viewAt("t", 1 + FALLING_TILE.shakeSec + 0.01).phase).toBe("gone")
  })

  test("the floor disappears only once the tile is gone", () => {
    const tiles = tileGrid("t", -0.75, 0.75, -0.75, 0.75)
    const course = flat([], tiles)
    const clock = new FallingTileClock()
    const first = tiles[0]
    if (first === undefined) throw new Error("tileGrid produced no tiles")
    const id = first.id
    const stand = { x: 0, y: 0.45, z: 0 }
    expect(createWorldSnapshot(course, 0, clock).fallingTileUnder(stand, RUNNER.radius)).toBe(id)
    clock.touch(id, 0)
    expect(createWorldSnapshot(course, 0.5, clock).supportHeightAt(0, 0, 5)).toBeCloseTo(0)
    const later = createWorldSnapshot(course, FALLING_TILE.shakeSec + 0.1, clock)
    expect(later.supportHeightAt(0, 0, 5)).toBeNull()
    expect(later.fallingTileUnder(stand, RUNNER.radius)).toBeNull()
  })
})
