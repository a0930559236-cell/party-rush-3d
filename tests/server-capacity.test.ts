import { expect, test } from "bun:test"
import { RoomDirectory } from "../src/server/room-directory"
import { RoomSession } from "../src/server/room-session"
import { roomLimits, runtimeChargeSeconds } from "../src/server/server-policy"
import {
  MemoryStorage,
  racingFixture,
  TEST_LEASE,
  TEST_NOW,
  TestSocket,
} from "./support/server-fixtures"

test("weighted minutes keep the same total guard; AI pays full checkpoint cost and light rooms have a duration floor", () => {
  expect([1, 2, 4, 8].map((humans) => runtimeChargeSeconds({ humans, bots: false }))).toEqual([
    15, 15, 27, 53,
  ])
  for (const humans of [1, 2, 4, 8]) expect(runtimeChargeSeconds({ humans, bots: true })).toBe(60)
  for (const humans of [0, 9, 1.5, NaN])
    expect(() => runtimeChargeSeconds({ humans, bots: false })).toThrow()
  expect(roomLimits({ ENVIRONMENT: "production" }).runtimeSecondsPerDay).toBe(7200)
})

test("same-slot seat/AI upgrades charge only the difference, never refund, replay or bypass a shared budget", async () => {
  const storage = new MemoryStorage(),
    limits = { ...roomLimits({ ENVIRONMENT: "production" }), runtimeSecondsPerDay: 60 }
  let d = new RoomDirectory(storage, limits)
  const r = await d.reserve(TEST_NOW, () => 0)
  if (r.kind !== "reserved") throw Error(r.reason)
  await d.confirm(r.lease.code, r.lease.token)
  const grant = (humans: number, bots: boolean, at = TEST_NOW) =>
    d.chargeRuntime(r.lease.code, r.lease.token, at, { humans, bots })
  expect((await grant(2, false)).allowed).toBe(true)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(15)
  expect((await grant(4, false)).allowed).toBe(true)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(27)
  d = new RoomDirectory(storage, limits)
  expect((await grant(2, false)).allowed).toBe(true)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(27)
  expect((await grant(8, false)).allowed).toBe(true)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(53)
  expect((await grant(2, true)).allowed).toBe(true)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(60)
  expect((await grant(2, true)).allowed).toBe(true)
  expect((await grant(2, false, TEST_NOW + 60000)).allowed).toBe(false)
})

test("legacy grants without weights are fully paid, so data upgrades cannot re-spend them", async () => {
  const storage = new MemoryStorage(),
    limits = roomLimits({ ENVIRONMENT: "production" }),
    d = new RoomDirectory(storage, limits)
  const r = await d.reserve(TEST_NOW, () => 0)
  if (r.kind !== "reserved") throw Error(r.reason)
  await d.confirm(r.lease.code, r.lease.token)
  await d.chargeRuntime(r.lease.code, r.lease.token, TEST_NOW)
  const record = await storage.get<{ runtimeGrants: { seconds?: number }[] }>("directory")
  if (!record) throw Error("Missing fixture")
  for (const grant of record.runtimeGrants) delete grant.seconds
  await storage.put("directory", record)
  const recovered = new RoomDirectory(storage, limits)
  expect(
    (
      await recovered.chargeRuntime(r.lease.code, r.lease.token, TEST_NOW, {
        humans: 2,
        bots: false,
      })
    ).allowed,
  ).toBe(true)
  expect((await recovered.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(60)
})

test("failed newcomer cost upgrade leaves existing players and their paid minute alive", async () => {
  const storage = new MemoryStorage(),
    sockets: TestSocket[] = [],
    limits = roomLimits({ ENVIRONMENT: "production" })
  let allow = true
  const ports = {
    storage,
    sockets: () => sockets,
    accept: (s: TestSocket) => sockets.push(s),
    release: async () => {},
    chargeRuntime: async (_l: unknown, now: number) => ({
      allowed: allow,
      untilMs: TEST_NOW + 60000,
      resetsAtMs: now + 86400000,
    }),
  }
  const s = new RoomSession(ports, limits, true)
  await s.initialize({ ...TEST_LEASE, expiresAtMs: TEST_NOW + 3600000 }, 1, TEST_NOW)
  for (const id of ["a", "b"]) {
    const socket = new TestSocket()
    expect(await s.connect(socket, id, TEST_LEASE.token, TEST_NOW)).toBeNull()
    await s.message(
      socket,
      JSON.stringify({ type: "join", name: id, colorIndex: 0, mode: "party" }),
      TEST_NOW,
    )
  }
  allow = false
  expect(await s.connect(new TestSocket(), "c", TEST_LEASE.token, TEST_NOW + 100)).toBe(
    "runtime_budget_exhausted",
  )
  expect(s.view()?.room.players).toHaveLength(2)
  expect(sockets.every((c) => c.readyState === 1)).toBe(true)
})

test("liveness-only alarms do not write a room snapshot and restore live attachments after hibernation", async () => {
  const f = await racingFixture()
  for (let elapsed = 1000; elapsed <= 29000; elapsed += 1000)
    for (const p of [f.host, f.guest])
      await f.session.message(
        p,
        JSON.stringify({ type: "state", p: [0, 1, 2], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 }),
        f.start + elapsed,
      )
  const puts = f.storage.writes
  await f.session.alarm(f.start + 30001)
  expect(f.storage.writes).toBe(puts)
  const recovered = f.recover()
  await recovered.load()
  expect(recovered.view()?.room.players.every((p) => p.lastSeenMs === f.start + 29000)).toBe(true)
  expect(recovered.view()?.room.phase).toBe("racing")
})

test("AI is charged before countdown, never after starting with a cheap human-only grant", async () => {
  const storage = new MemoryStorage(),
    sockets: TestSocket[] = [],
    requested: boolean[] = []
  const session = new RoomSession(
    {
      storage,
      sockets: () => sockets,
      accept: (s) => sockets.push(s as TestSocket),
      release: async () => {},
      chargeRuntime: async (_l, now, load) => {
        requested.push(load?.bots === true)
        return { allowed: !load?.bots, untilMs: TEST_NOW + 60000, resetsAtMs: now + 86400000 }
      },
    },
    roomLimits({ ENVIRONMENT: "production" }),
    true,
  )
  await session.initialize(
    {
      ...TEST_LEASE,
      expiresAtMs: TEST_NOW + 3600000,
      matchSettings: { fillBots: true, targetPlayers: 8 },
    },
    1,
    TEST_NOW,
  )
  for (const id of ["a", "b"]) {
    const socket = new TestSocket()
    expect(await session.connect(socket, id, TEST_LEASE.token, TEST_NOW)).toBeNull()
    for (const payload of [
      { type: "join", name: id, colorIndex: 0, mode: "party" },
      { type: "ready", ready: true },
    ])
      await session.message(socket, JSON.stringify(payload), TEST_NOW)
  }
  expect(await session.start("a", TEST_NOW)).toBe(false)
  expect(requested).toEqual([false, true])
  expect(session.view()?.room.phase).not.toBe("countdown")
})
