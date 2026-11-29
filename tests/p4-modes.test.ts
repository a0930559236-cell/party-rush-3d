import { describe, expect, test } from "bun:test"
import type { Leaderboard } from "../src/client/leaderboard"
import {
  BOARD_SIZE,
  EMPTY_BOARD,
  loadLeaderboard,
  parseLeaderboard,
  recordChampion,
  recordRun,
  saveLeaderboard,
} from "../src/client/leaderboard"
import type { KeyValueStore } from "../src/client/storage"
import { SurvivalRun } from "../src/client/survival-run"
import { FIXED_STEP_SEC } from "../src/shared/constants"
import { COURSES } from "../src/shared/course"
import { FallingTileClock } from "../src/shared/falling-tiles"
import { MEDAL_TARGETS, medalFor, medalInReach } from "../src/shared/medals"
import {
  createNpcEntrants,
  createNpcRacers,
  createNpcRacersFor,
  npcInput,
  RIVAL_FIELDS,
  RIVAL_STRENGTHS,
  updateNpcProgress,
} from "../src/shared/npc"
import { createRunner, stepRunner } from "../src/shared/player"
import { routeLength, routeProgress } from "../src/shared/route-progress"
import type { Entrant, RoundRunner } from "../src/shared/tournament"
import {
  advanceTournament,
  ROUND_TIME_LIMIT_SEC,
  roundIsOver,
  scoreRound,
  startTournament,
  TOURNAMENT_ROUNDS,
  tournamentOver,
} from "../src/shared/tournament"
import type { CourseDefinition } from "../src/shared/types"
import { asPlayerId } from "../src/shared/types"
import { createWorldSnapshot } from "../src/shared/world"

const entrant = (id: string): Entrant => ({ id, name: id, colorIndex: 0, difficulty: "normal" })
const runner = (id: string, finishedMs: number | null, progress = 0): RoundRunner => ({
  id,
  finishedMs,
  progress,
})

describe("tournament rules (規劃書 5.3)", () => {
  test("three rounds on the three courses: 8 → 6 → 4 → 1", () => {
    expect(TOURNAMENT_ROUNDS.map((round) => round.courseId)).toEqual(COURSES.map((c) => c.id))
    expect(TOURNAMENT_ROUNDS.map((round) => round.qualify)).toEqual([6, 4, 1])
  })

  test("a round ends once its places are filled, or at the time limit", () => {
    const round = { courseId: "x", label: "x", qualify: 6 }
    expect(roundIsOver(round, 5, 8, 30)).toBe(false)
    expect(roundIsOver(round, 6, 8, 30)).toBe(true)
    expect(roundIsOver(round, 0, 8, ROUND_TIME_LIMIT_SEC)).toBe(true)
    // Fewer racers than places (everyone left is home) also ends it.
    expect(roundIsOver(round, 3, 3, 10)).toBe(true)
  })

  test("finishers rank by time, the rest by distance; the top places go through", () => {
    const field = ["a", "b", "c", "d"].map(entrant)
    const standings = scoreRound(
      field,
      [runner("a", null, 40), runner("b", 21_000), runner("c", 19_000), runner("d", null, 55)],
      3,
    )
    expect(standings.map((s) => s.entrant.id)).toEqual(["c", "b", "d", "a"])
    expect(standings.map((s) => s.qualified)).toEqual([true, true, true, false])
    expect(standings.map((s) => s.place)).toEqual([1, 2, 3, 4])
  })

  test("advancing keeps the qualifiers and crowns the final's winner", () => {
    const rivals = createNpcEntrants(4, 7, RIVAL_FIELDS.mixed)
    let state = startTournament({ name: "我", colorIndex: 2 }, rivals)
    expect(state.alive).toHaveLength(8)
    for (const round of TOURNAMENT_ROUNDS) {
      // The player always finishes last but one place inside the cut, until the final.
      const order = [...state.alive].reverse()
      const standings = scoreRound(
        state.alive,
        order.map((e, i) => runner(e.id, 20_000 + i * 1000)),
        round.qualify,
      )
      state = advanceTournament(state, standings)
      expect(state.alive).toHaveLength(round.qualify)
    }
    expect(tournamentOver(state)).toBe(true)
    expect(state.champion).not.toBeNull()
    expect(state.history).toHaveLength(3)
  })
})

describe("persistent rivals", () => {
  test("names and colours depend on the seed only, not the course", () => {
    const entrants = createNpcEntrants(9, 7, RIVAL_FIELDS.hard)
    const [a, b] = COURSES
    if (a === undefined || b === undefined) throw new Error("courses")
    const onA = createNpcRacersFor(a, 1, entrants)
    const onB = createNpcRacersFor(b, 2, entrants.slice(2))
    expect(onB.map((r) => r.name)).toEqual(onA.slice(2).map((r) => r.name))
    expect(onB.map((r) => r.difficulty)).toEqual(entrants.slice(2).map((e) => e.difficulty))
  })

  test("the multiplayer pack is unchanged by the refactor (same seed → same racers)", () => {
    const course = COURSES[0] as CourseDefinition
    const racers = createNpcRacers(course, 1234, 3)
    expect(racers.map((r) => r.id)).toEqual(["npc-0", "npc-1", "npc-2"].map(asPlayerId))
    expect(createNpcRacers(course, 1234, 3)).toEqual(racers)
  })

  test("every rival strength fields seven", () => {
    for (const strength of RIVAL_STRENGTHS) expect(RIVAL_FIELDS[strength]).toHaveLength(7)
  })
})

describe("route progress", () => {
  test("grows from the start to the finish of every course", () => {
    for (const course of COURSES) {
      expect(routeProgress(course, course.spawn)).toBeCloseTo(0, 3)
      const last = course.waypoints[course.waypoints.length - 1]
      if (last === undefined) throw new Error("waypoints")
      expect(routeProgress(course, last)).toBeCloseTo(routeLength(course), 3)
      const mid = course.waypoints[Math.floor(course.waypoints.length / 2)]
      if (mid === undefined) throw new Error("waypoints")
      const midway = routeProgress(course, mid)
      expect(midway).toBeGreaterThan(0)
      expect(midway).toBeLessThan(routeLength(course))
    }
  })
})

describe("time-trial medals (F-08)", () => {
  test("each course has gold < silver < bronze", () => {
    for (const course of COURSES) {
      const targets = MEDAL_TARGETS[course.id]
      if (targets === undefined) throw new Error(course.id)
      expect(targets.gold).toBeLessThan(targets.silver)
      expect(targets.silver).toBeLessThan(targets.bronze)
    }
  })

  test("a time earns the best medal whose target it meets", () => {
    const id = "sunrise-scramble"
    const t = MEDAL_TARGETS[id]
    if (t === undefined) throw new Error(id)
    expect(medalFor(id, t.gold)).toBe("gold")
    expect(medalFor(id, t.gold + 1)).toBe("silver")
    expect(medalFor(id, t.bronze)).toBe("bronze")
    expect(medalFor(id, t.bronze + 1)).toBeNull()
    expect(medalFor("unknown", 1)).toBeNull()
    expect(medalInReach(id, 0)?.medal).toBe("gold")
    expect(medalInReach(id, t.silver + 1)?.medal).toBe("bronze")
    expect(medalInReach(id, t.bronze + 1)).toBeNull()
  })
})

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>()
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  }
}

describe("leaderboard (F-12)", () => {
  test("keeps the five best per course, fastest first", () => {
    let board: Leaderboard = EMPTY_BOARD
    const ranks: (number | null)[] = []
    for (const time of [30_000, 25_000, 40_000, 22_000, 35_000, 28_000, 50_000]) {
      const outcome = recordRun(board, "c", { timeMs: time, date: "2026-12-01", medal: null })
      board = outcome.board
      ranks.push(outcome.rank)
    }
    expect(board.courses.c?.map((r) => r.timeMs)).toEqual([22_000, 25_000, 28_000, 30_000, 35_000])
    expect(board.courses.c).toHaveLength(BOARD_SIZE)
    expect(ranks).toEqual([1, 1, 3, 1, 4, 3, null])
  })

  test("remembers the best medal and counts championships", () => {
    let board = recordRun(EMPTY_BOARD, "c", {
      timeMs: 30_000,
      date: "2026-12-01",
      medal: "silver",
    }).board
    const bronze = recordRun(board, "c", { timeMs: 33_000, date: "2026-12-01", medal: "bronze" })
    expect(bronze.board.medals.c).toBe("silver")
    expect(bronze.newMedal).toBe(false)
    const gold = recordRun(board, "c", { timeMs: 20_000, date: "2026-12-02", medal: "gold" })
    expect(gold.newMedal).toBe(true)
    board = recordChampion(gold.board)
    expect(board.medals.c).toBe("gold")
    expect(board.championships).toBe(1)
  })

  test("round-trips through storage and survives junk", () => {
    const store = memoryStore()
    const board = recordChampion(
      recordRun(EMPTY_BOARD, "c", { timeMs: 21_000, date: "2026-12-01", medal: "gold" }).board,
    )
    saveLeaderboard(board, store)
    expect(loadLeaderboard(store)).toEqual(board)
    expect(
      parseLeaderboard({ courses: { c: [{ timeMs: -1, date: "x" }] }, championships: -3 }),
    ).toEqual({ courses: { c: [] }, medals: {}, championships: 0 })
    expect(parseLeaderboard("nope")).toBeNull()
  })
})

describe("SurvivalRun", () => {
  test("knocked out in round one, the player watches the rest", () => {
    const rivals = createNpcEntrants(3, 7, RIVAL_FIELDS.mixed)
    const run = new SurvivalRun({ name: "我", colorIndex: 0 }, rivals)
    run.beginRound()
    const npcs = run.rivals().map((r, i) => runner(String(r.id), 20_000 + i * 500, 100))
    // Six rivals home before the player: places are filled.
    const summary = run.check(
      npcs.slice(0, 6).concat(npcs.slice(6).map((n) => ({ ...n, finishedMs: null }))),
      50,
      26_000,
    )
    expect(summary?.verdict).toBe("eliminated")
    run.advance()
    expect(run.playerRacing).toBe(false)
    expect(run.rivals()).toHaveLength(6)
    run.beginRound()
    expect(run.round?.courseId).toBe("frost-peaks")
  })

  test("the player crossing the line inside the cut is through", () => {
    const run = new SurvivalRun({ name: "我", colorIndex: 0 }, createNpcEntrants(5, 7))
    run.beginRound()
    expect(run.playerFinish(19_000, 0)).toBe(true)
    expect(run.hudNote(2, 20_000)).toBe("晉級名額 3／6")
    const npcs = run.rivals().map((r, i) => runner(String(r.id), i < 5 ? 21_000 + i : null, 80))
    expect(run.check(npcs, 0, 23_000)?.verdict).toBe("qualified")
  })
})

/**
 * A whole tournament on the real courses with a computer racer in the
 * player's seat: every round must end and a champion must be crowned
 * (規劃書 9 — a stuck racer may never hang the tournament).
 */
describe("a full simulated tournament", () => {
  test("ends with a champion on every rival strength", () => {
    for (const strength of RIVAL_STRENGTHS) {
      const rivals = createNpcEntrants(11, 7, RIVAL_FIELDS[strength])
      const run = new SurvivalRun({ name: "代打", colorIndex: 7 }, rivals)
      while (!run.over) {
        run.beginRound()
        const round = run.round
        const course = COURSES.find((c) => c.id === round?.courseId)
        if (round === undefined || round === null || course === undefined) throw new Error("round")
        const seat = run.playerRacing
          ? [
              {
                id: asPlayerId("player"),
                name: "代打",
                colorIndex: 7,
                difficulty: "normal" as const,
              },
            ]
          : []
        const racers = createNpcRacersFor(course, run.roundNumber, [...run.rivals(), ...seat])
        const sims = racers.map((_, i) =>
          createRunner(
            {
              x: course.spawn.x + ((i % 4) - 1.5) * 1.5,
              y: course.spawn.y,
              z: course.spawn.z - Math.floor(i / 4) * 1.6,
            },
            0,
          ),
        )
        const tiles = new FallingTileClock()
        let summary = null
        for (let t = 0; summary === null; t += FIXED_STEP_SEC) {
          const world = createWorldSnapshot(course, t, tiles)
          racers.forEach((racer, i) => {
            const sim = sims[i]
            if (sim === undefined || racer.finishedAtMs !== null) return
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
              racer.finishedAtMs = t * 1000
              if (String(racer.id) === "player")
                run.playerFinish(t * 1000, racers.filter((r) => r.finishedAtMs !== null).length - 1)
            }
          })
          const npcRows = racers
            .map((racer, i) => ({ racer, sim: sims[i] }))
            .filter(({ racer }) => String(racer.id) !== "player")
            .map(({ racer, sim }) =>
              runner(
                String(racer.id),
                racer.finishedAtMs,
                sim === undefined ? 0 : routeProgress(course, sim.position),
              ),
            )
          const seatIndex = racers.findIndex((r) => String(r.id) === "player")
          const seatSim = sims[seatIndex]
          summary = run.check(
            npcRows,
            seatSim === undefined ? 0 : routeProgress(course, seatSim.position),
            t * 1000,
          )
        }
        expect(summary.timedOut).toBe(false)
        run.advance()
      }
      expect(run.champion).not.toBeNull()
    }
  })
})
