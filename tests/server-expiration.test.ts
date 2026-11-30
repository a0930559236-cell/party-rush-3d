import { describe, expect, test } from "bun:test"
import { type RoomRecord, RoomSession } from "../src/server/room-session"
import { roomLimits } from "../src/server/server-policy"
import { addPlayer, sessionFixture, TEST_LEASE, TEST_NOW } from "./support/server-fixtures"

const json = (value: object) => JSON.stringify(value)
const position = json({ type: "state", p: [0, 1, 2], v: [0, 0, 0], yaw: 0, st: "run", cp: 0 })
async function expiringRace() {
  const f = sessionFixture()
  const lease = { ...TEST_LEASE, expiresAtMs: TEST_NOW + 60000, graceMs: 120000 }
  await f.session.initialize(lease, 1, TEST_NOW)
  const a = await addPlayer(f.session, "a"),
    b = await addPlayer(f.session, "b")
  await f.session.message(a, json({ type: "ready", ready: true }), TEST_NOW)
  await f.session.message(b, json({ type: "ready", ready: true }), TEST_NOW)
  await f.session.alarm(TEST_NOW + 3000)
  await f.session.message(a, position, TEST_NOW + 59000)
  await f.session.message(b, position, TEST_NOW + 59000)
  return { ...f, lease, a, b }
}

describe("configurable room expiry and bounded race grace", () => {
  test("a lobby expires normally; a new connection or countdown cannot extend it", async () => {
    const f = sessionFixture()
    await f.session.initialize(
      { ...TEST_LEASE, expiresAtMs: TEST_NOW + 60000, graceMs: 120000 },
      1,
      TEST_NOW,
    )
    const a = await addPlayer(f.session, "a")
    await f.session.message(a, json({ type: "ready", ready: true }), TEST_NOW + 59000)
    expect(a.frames.at(-1)).toMatchObject({ type: "error", code: "room_expiring" })
    await f.session.alarm(TEST_NOW + 60000)
    expect(a.closes.at(-1)?.reason).toBe("room_expired")
    expect(f.storage.values.size).toBe(0)
  })
  test("an ongoing race survives the soft expiry, including recovery", async () => {
    const f = await expiringRace()
    const recovered = f.recover()
    await recovered.alarm(f.lease.expiresAtMs)
    expect(f.a.closes).toHaveLength(0)
    expect(f.b.closes).toHaveLength(0)
    expect((await f.storage.get<RoomRecord>("room"))?.graceRace).toBe(true)
    await f.recover().message(f.a, position, TEST_NOW + 61000)
    expect(f.a.closes).toHaveLength(0)
  })
  test("players can finish and receive results during grace, but cannot restart a new race", async () => {
    const f = await expiringRace()
    await f.session.message(f.a, json({ type: "finish", timeMs: 61000 }), TEST_NOW + 61000)
    await f.session.message(f.b, json({ type: "finish", timeMs: 62000 }), TEST_NOW + 62000)
    expect(f.a.frames.at(-1)?.type).toBe("results")
    expect(f.b.frames.at(-1)?.type).toBe("results")
    expect(f.a.closes).toHaveLength(0)
    await f.session.message(f.a, json({ type: "restart" }), TEST_NOW + 63000)
    expect(f.a.closes.at(-1)?.reason).toBe("room_expired")
    expect(f.releases).toHaveLength(1)
  })
  test("unfinished race receives an explicit notice at the hard grace deadline", async () => {
    const f = await expiringRace()
    await f.session.alarm(f.lease.expiresAtMs)
    await f.recover().alarm(f.lease.expiresAtMs + f.lease.graceMs)
    expect(f.a.frames.at(-1)).toMatchObject({ type: "error", code: "room_grace_expired" })
    expect(f.a.closes.at(-1)?.code).toBe(1001)
    expect(f.storage.values.size).toBe(0)
    expect(f.storage.alarm).toBeNull()
  })
  test("grace does not free concurrent capacity while a race may still be running", async () => {
    const { RoomDirectory } = await import("../src/server/room-directory")
    const f = sessionFixture(),
      d = new RoomDirectory(f.storage, roomLimits({ ROOM_LIFETIME_SEC: "60" }))
    await d.reserve(TEST_NOW, () => 0)
    await d.reserve(TEST_NOW, () => 0.1)
    expect(await d.reserve(TEST_NOW + 60000, () => 0.2)).toEqual({
      kind: "limited",
      reason: "active_rooms",
    })
    expect((await d.reserve(TEST_NOW + 180000, () => 0.2)).kind).toBe("reserved")
  })
  test("the 30-minute profile accepts normal traffic beyond the old message cap", async () => {
    const f = sessionFixture()
    const limits = roomLimits({ ROOM_LIFETIME_SEC: "1800", MESSAGES_PER_CONNECTION: "30000" })
    const session = new RoomSession(f.ports, limits)
    const lease = { ...TEST_LEASE, expiresAtMs: TEST_NOW + 1800000, graceMs: 120000 }
    await session.initialize(lease, 1, TEST_NOW)
    const a = await addPlayer(session, "a"),
      b = await addPlayer(session, "b")
    await session.message(a, json({ type: "ready", ready: true }), TEST_NOW)
    await session.message(b, json({ type: "ready", ready: true }), TEST_NOW)
    await session.alarm(TEST_NOW + 3000)
    const { readAttachment } = await import("../src/server/room-session")
    const attached = readAttachment(a)
    if (attached === null) throw new Error("attachment missing")
    a.serializeAttachment({ ...attached, received: 17000 })
    await session.message(a, position, TEST_NOW + 1200000)
    expect(a.closes).toHaveLength(0)
    expect(readAttachment(a)?.received).toBe(17001)
  })
})
