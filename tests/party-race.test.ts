import { expect, spyOn, test } from "bun:test"
import { RaceClock } from "../src/client/race-clock"
import type { RoomRecord } from "../src/server/room-session"
import { decodePartyServerMessage, partySpawn } from "../src/shared/party-protocol"
import { authenticatedFixture } from "./support/authenticated-room-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

test("two, four and eight players have deterministic, separated Sunrise spawn slots", () => {
  for (const count of [2, 4, 8]) {
    const ids = Array.from({ length: count }, (_, i) => String(i)),
      points = ids.map((id) => partySpawn(ids, id))
    for (let i = 0; i < count; i++)
      for (let j = i + 1; j < count; j++) {
        const a = points[i],
          b = points[j]
        if (!a || !b) throw new Error("Missing slot")
        expect(Math.hypot(a.x - b.x, a.z - b.z) >= 2).toBe(true)
        expect(a.x >= -6.5 && a.x <= 6.5 && a.z >= -9 && a.z <= 6).toBe(true)
      }
    expect(ids.map((id) => partySpawn(ids, id))).toEqual(points)
  }
  expect(() => partySpawn(["a"], "unknown")).toThrow()
})
test("party clocks restore one server timeline and do not contaminate subsequent solo clocks", () => {
  const clock = new RaceClock(),
    time = spyOn(Date, "now").mockReturnValue(1000)
  try {
    clock.synchronizeParty("racing", 10000, 15000)
    expect(clock.raceMs).toBe(5000)
    time.mockReturnValue(3500)
    clock.tick(0.01, false)
    expect(clock.raceMs).toBe(7500)
    expect(clock.worldTimeSec).toBe(10.5)
    clock.beginCountdown(3)
    clock.tick(3, true)
    clock.tick(1, true)
    expect(clock.raceMs).toBe(1000)
  } finally {
    time.mockRestore()
  }
})
test("v2 decoder preserves public race metadata and redacts malformed private messages", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true)
  const frame = host.last("session")
  expect(decodePartyServerMessage(JSON.stringify(frame)).type).toBe("session")
  let message = ""
  try {
    decodePartyServerMessage(
      JSON.stringify({ ...frame, resumeCredential: "synthetic-private-value" }),
    )
  } catch (error) {
    message = String(error)
  }
  expect(message.includes("synthetic-private-value")).toBe(false)
  expect(() => decodePartyServerMessage(JSON.stringify({ ...frame, version: 1 }))).toThrow()
})
test("server rejects unverified finishes and replaces claimed time with its own elapsed time", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.command(host, { type: "finish", timeMs: 1 }, TEST_NOW + 4000)
  expect(host.last("error").code).toBe("finish_not_verified")
  await f.finish(host, TEST_NOW + 5000, 999999)
  await f.finish(guest, TEST_NOW + 6000, 1)
  expect(host.last("results").results.map((r) => r.timeMs)).toEqual([2000, 3000])
  expect(guest.last("results").results).toEqual(host.last("results").results)
  await f.command(host, { type: "finish", timeMs: 0 }, TEST_NOW + 6100)
  expect(host.last("results").results.map((r) => r.timeMs)).toEqual([2000, 3000])
})
test("original race roster preserves offline DNF and durable results for recovery", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.finish(host, TEST_NOW + 5000)
  await f.session.leave(guest, TEST_NOW + 6000)
  guest.close()
  await f.recover()
  await f.session.alarm(TEST_NOW + 36000)
  const rows = host.last("results").results
  expect(rows).toHaveLength(2)
  expect(rows[1]?.timeMs).toBeNull()
  expect(String(rows[1]?.id)).toBe(guest.last("session").you)
  expect((await f.storage.get<RoomRecord>("room"))?.results).toEqual(rows)
  const restored = await f.resume(host, TEST_NOW + 36001)
  expect(restored.last("results").results).toEqual(rows)
})

test("verified finish is broadcast before the last racer finishes and duplicate finish stays silent", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  const before = guest.frames.length
  await f.finish(host, TEST_NOW + 5000)
  const frames = guest.frames.slice(before)
  const roster = frames.findLast((m) => m.type === "roster")
  expect(roster?.type).toBe("roster")
  if (roster?.type !== "roster") throw new Error("Missing verified finish roster")
  expect(roster.snapshot.players.find((p) => p.id === host.last("session").you)?.finishedMs).toBe(
    2000,
  )
  expect(
    roster.snapshot.players.find((p) => p.id === guest.last("session").you)?.finishedMs,
  ).toBeNull()
  expect(frames.some((m) => m.type === "results")).toBe(false)
  const after = guest.frames.length
  await f.command(host, { type: "finish", timeMs: 1 }, TEST_NOW + 5100)
  expect(guest.frames.slice(after).some((m) => m.type === "roster")).toBe(false)
  await f.recover()
  const restored = await f.resume(host, TEST_NOW + 5200)
  expect(
    restored.last("welcome").snapshot.players.find((p) => p.id === host.last("session").you)
      ?.finishedMs,
  ).toBe(2000)
})

test("duplicate finishes remain idempotent while consuming the existing control budget", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.finish(host, TEST_NOW + 5000)
  await f.command(host, { type: "finish", timeMs: 0 }, TEST_NOW + 5100)
  const record = await f.storage.get<RoomRecord>("room")
  expect(record?.room.players.find((p) => p.id === host.last("session").you)?.finishedMs).toBe(2000)
  for (let i = 0; i < 12 && host.readyState === 1; i++)
    await f.command(host, { type: "finish", timeMs: 0 }, TEST_NOW + 5100)
  expect(host.readyState).toBe(3)
  expect(host.last("error").code).toBe("rate_limited")
  const revoked = await f.storage.get<RoomRecord>("room")
  expect(revoked?.room.players.some((p) => p.id === host.last("session").you)).toBe(false)
})

test("a verified finisher keeps its official time after leaving and Hibernation", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.finish(guest, TEST_NOW + 5000)
  await f.command(guest, { type: "leave" }, TEST_NOW + 6000)
  await f.recover()
  await f.finish(host, TEST_NOW + 7000)
  const rows = host.last("results").results
  expect(rows.map((r) => r.timeMs)).toEqual([2000, 4000])
  expect(String(rows[0]?.id)).toBe(guest.last("session").you)
  expect((await f.storage.get<RoomRecord>("room"))?.results).toEqual(rows)
})

for (const operation of ["restart", "finish"] as const)
  test(`invalid ${operation} stays inside the existing control limiter`, async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true)
    await f.join()
    for (let i = 0; i < 12 && host.readyState === 1; i++)
      await f.command(
        host,
        operation === "finish" ? { type: "finish", timeMs: 1 } : { type: "restart" },
      )
    expect(host.readyState).toBe(3)
    expect(host.last("error").code).toBe("rate_limited")
  })
