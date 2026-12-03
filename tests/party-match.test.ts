import { expect, test } from "bun:test"
import type { RoomRecord } from "../src/server/room-session"
import {
  matchStandings,
  newPartyMatch,
  PARTY_COURSES,
  pointsFor,
  scorePartyRound,
} from "../src/shared/party-match"
import { TOURNAMENT_ROUNDS } from "../src/shared/tournament"
import { asPlayerId } from "../src/shared/types"
import { authenticatedFixture } from "./support/authenticated-room-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

function present<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("Missing test fixture value")
  return value
}

test("multiplayer follows the unchanged survival course order", () => {
  expect(PARTY_COURSES.join(",")).toBe(TOURNAMENT_ROUNDS.map((r) => r.courseId).join(","))
})

test("scoring is 3/2/1/0 with no points for DNF, including a two-player field", () => {
  expect([1, 2, 3, 4, 8].map((p) => pointsFor(p, 100))).toEqual([3, 2, 1, 0, 0])
  expect(pointsFor(2, null)).toBe(0)
})

test("standings order: points, wins, seconds, total time, stable original seat; only valid finish times count", () => {
  const base = newPartyMatch({ fillBots: false, targetPlayers: 8 })
  const entrants = ["a", "b", "c", "d"].map((id) => ({ id, name: id, bot: id === "d" }))
  let m = { ...base, entrants }
  const results = [
    { id: asPlayerId("a"), name: "a", timeMs: 1000, place: 1 },
    { id: asPlayerId("b"), name: "b", timeMs: 1200, place: 2 },
    { id: asPlayerId("c"), name: "c", timeMs: null, place: 3 },
    { id: asPlayerId("d"), name: "d", timeMs: 1500, place: 4 },
  ]
  m = scorePartyRound(m, results)
  expect(scorePartyRound(m, results)).toBe(m)
  expect(matchStandings(m).map((r) => r.points)).toEqual([3, 2, 0, 0])
  expect(matchStandings(m).find((r) => r.id === "c")?.totalTimeMs).toBe(0)
  const tie = (rounds: { results: typeof results }[]) => ({
    ...base,
    entrants: entrants.slice(0, 2),
    rounds: rounds.map((r, i) => ({ ...r, course: PARTY_COURSES[i] ?? PARTY_COURSES[0] })),
  })
  // Equal points: a's win outranks b's two second places at equal points.
  const wins = tie([
    {
      results: [
        { ...present(results[0]), place: 1 },
        { ...present(results[1]), place: 2 },
      ],
    },
    {
      results: [
        { ...present(results[0]), place: 3 },
        { ...present(results[1]), place: 2 },
      ],
    },
  ])
  expect(matchStandings(wins)[0]?.id).toBe("a")
  const seconds = tie([
    {
      results: [
        { ...present(results[0]), place: 2, timeMs: 2000 },
        { ...present(results[1]), place: 3, timeMs: 500 },
      ],
    },
    {
      results: [
        { ...present(results[0]), place: 4, timeMs: 2000 },
        { ...present(results[1]), place: 3, timeMs: 500 },
      ],
    },
  ])
  expect(matchStandings(seconds)[0]?.id).toBe("a")
  const stable = tie([
    {
      results: [
        { ...present(results[0]), place: 4, timeMs: 1000 },
        { ...present(results[1]), place: 4, timeMs: 1000 },
      ],
    },
  ])
  expect(matchStandings(stable).map((r) => r.id)).toEqual(["a", "b"])
  const faster = tie([
    {
      results: [
        { ...present(results[0]), place: 4, timeMs: 1500 },
        { ...present(results[1]), place: 4, timeMs: 1000 },
      ],
    },
  ])
  expect(matchStandings(faster)[0]?.id).toBe("b")
})

for (const count of [2, 3, 4, 8])
  test(`${count} authenticated humans complete three different courses, cumulative scores, final reset and recovery`, async () => {
    const f = await authenticatedFixture(8, 120000, 900000, { fillBots: false, targetPlayers: 8 })
    const players = [await f.join(true)]
    for (let i = 1; i < count; i++) players.push(await f.join())
    let now = TEST_NOW
    for (let round = 0; round < 3; round++) {
      for (const p of players) await f.command(p, { type: "ready", ready: true }, now)
      await f.command(present(players[0]), { type: "start" }, now)
      expect(present(players[0]).last("phase").course).toBe(present(PARTY_COURSES[round]))
      await f.session.alarm(now + 3000)
      for (const [i, p] of players.entries()) await f.finish(p, now + 4000 + i * 100)
      const first = present(players[0]).last("results")
      expect(first.match?.rounds).toHaveLength(round + 1)
      for (const p of players) expect(p.last("results").results).toEqual(first.results)
      expect(matchStandings(present(first.match)).map((r) => r.points)).toEqual(
        Array.from({ length: count }, (_, i) => Math.max(0, 3 - i) * (round + 1)),
      )
      await f.recover()
      expect((await f.storage.get<RoomRecord>("room"))?.match?.rounds).toHaveLength(round + 1)
      await f.command(present(players[0]), { type: "restart" }, now + 5000)
      now += 20000
    }
    expect((await f.storage.get<RoomRecord>("room"))?.match?.rounds).toHaveLength(0)
    expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("lobby")
  })

test("server-owned AI really move, finish and score; survive Hibernation without an elected AI host", async () => {
  const f = await authenticatedFixture(8, 120000, 900000, { fillBots: true, targetPlayers: 4 })
  const host = await f.join(true),
    guest = await f.join()
  for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  expect((await f.storage.get<RoomRecord>("room"))?.room.players.filter((p) => p.bot)).toHaveLength(
    2,
  )
  await f.session.alarm(TEST_NOW + 3000)
  await f.session.alarm(TEST_NOW + 5000)
  const moved = await f.storage.get<RoomRecord>("room")
  expect(moved?.bots?.tick).toBeGreaterThan(0)
  expect(moved?.bots?.entries.some((e) => e.sim.position.z > 0)).toBe(true)
  await f.recover()
  let firstAt = 0
  for (let elapsed = 6000; elapsed <= 150000; elapsed += 1000) {
    for (const p of [host, guest])
      await f.command(
        p,
        { type: "state", p: [0, 1.1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 },
        TEST_NOW + elapsed,
      )
    await f.session.alarm(TEST_NOW + elapsed)
    if ((await f.storage.get<RoomRecord>("room"))?.match?.finishDeadlineMs != null) {
      firstAt = elapsed
      break
    }
  }
  expect(firstAt).toBeGreaterThan(0)
  const first = await f.storage.get<RoomRecord>("room")
  expect(first?.match?.finishDeadlineMs).toBe(TEST_NOW + firstAt + 10000)
  await f.recover()
  await f.session.alarm(TEST_NOW + firstAt + 50)
  expect((await f.storage.get<RoomRecord>("room"))?.match?.finishDeadlineMs).toBe(
    first?.match?.finishDeadlineMs,
  )
  await f.finish(host, TEST_NOW + firstAt + 100)
  await f.finish(guest, TEST_NOW + firstAt + 200)
  for (let elapsed = firstAt + 1000; elapsed <= firstAt + 10000; elapsed += 1000) {
    await f.session.alarm(TEST_NOW + elapsed)
    if ((await f.storage.get<RoomRecord>("room"))?.room.phase === "finished") break
  }
  const result = host.last("results")
  expect(result.results).toHaveLength(4)
  expect(
    result.results.filter((r) => String(r.id).startsWith("ai-") && r.timeMs !== null).length,
  ).toBeGreaterThan(0)
  expect(result.match?.rounds).toHaveLength(1)
  expect(result.hostId).toBe(host.last("session").you)
  expect(matchStandings(present(result.match))[0]?.bot).toBe(true)
  expect(matchStandings(present(result.match))[0]?.points).toBe(3)
}, 30000)

test("one host plus AI cannot start; two humans retain mid-series identity and old protocol rejection", async () => {
  const f = await authenticatedFixture(8, 120000, 900000, { fillBots: true, targetPlayers: 2 })
  const host = await f.join(true)
  await f.command(host, { type: "start" })
  expect(host.last("error").code).toBe("minimum_humans")
  expect((await f.storage.get<RoomRecord>("room"))?.room.players).toHaveLength(1)
  await f.command(host, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  expect(host.last("error").code).toBe("minimum_humans")
  const guest = await f.join()
  await f.command(guest, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.finish(host, TEST_NOW + 4000)
  await f.finish(guest, TEST_NOW + 4001)
  for (let t = 5000; t <= 183000; t += 1000) {
    await f.session.alarm(TEST_NOW + t)
    if ((await f.storage.get<RoomRecord>("room"))?.room.phase === "finished") break
  }
  await f.command(host, { type: "restart" }, TEST_NOW + 184000)
  const newcomer = await f.join(false, TEST_NOW + 184001)
  expect(newcomer.last("error").code).toBe("race_in_progress")
  const restored = await f.resume(host, TEST_NOW + 184002)
  expect(restored.last("session").you).toBe(host.last("session").you)
  expect(restored.last("session").match?.roundIndex).toBe(1)
  await f.command(restored, { type: "start" }, TEST_NOW + 184003, { version: 2 })
  expect(restored.last("error").code).toBe("stale_or_invalid_command")
}, 30000)

for (const target of [2, 4, 8])
  test(`two authenticated humans plus server AI respect total capacity ${target}`, async () => {
    const f = await authenticatedFixture(8, 120000, 900000, {
      fillBots: true,
      targetPlayers: target,
    })
    const host = await f.join(true)
    const guest = await f.join()
    await f.command(host, { type: "ready", ready: true })
    await f.command(guest, { type: "ready", ready: true })
    await f.command(host, { type: "start" })
    const record = await f.storage.get<RoomRecord>("room")
    expect(record?.room.players).toHaveLength(target)
    expect(record?.room.players.filter((p) => p.bot)).toHaveLength(target - 2)
    expect(new Set(record?.room.players.map((p) => p.id)).size).toBe(target)
    expect(host.last("authority").members).toHaveLength(2)
  })

test("six server bots keep position traffic bounded to periodic SQLite checkpoints", async () => {
  const f = await authenticatedFixture(8, 120000, 900000, { fillBots: true, targetPlayers: 8 })
  const host = await f.join(true)
  const guest = await f.join()
  await f.command(host, { type: "ready", ready: true })
  await f.command(guest, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  const reads = f.storage.reads,
    writes = f.storage.writes
  for (let i = 0; i < 150; i++)
    await f.command(
      host,
      { type: "state", p: [0, 1.1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 },
      TEST_NOW + 3000 + i * 70,
    )
  expect(host.readyState).toBe(1)
  expect(f.storage.reads - reads).toBe(0)
  expect(f.storage.writes - writes).toBeLessThanOrEqual(12)
  expect(
    host.frames.filter(
      (m) => m.type === "states" && m.players.some((p) => String(p.id).startsWith("ai-")),
    ).length,
  ).toBeGreaterThan(100)
})
