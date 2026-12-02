import { expect, test } from "bun:test"
import type { RoomRecord } from "../src/server/room-session"
import { RoomSession, readAttachment } from "../src/server/room-session"
import { authenticatedFixture } from "./support/authenticated-room-fixtures"
import { racingFixture, sessionFixture, TEST_LEASE, TEST_NOW } from "./support/server-fixtures"

const settings = { fillBots: false, targetPlayers: 8 }
const state = JSON.stringify({
  type: "state",
  p: [0, 1, 0],
  v: [0, 0, 0],
  yaw: 0,
  st: "idle",
  cp: 0,
})

test("one human and six configured AI cannot start, but a second ready real human enables start", async () => {
  const f = await authenticatedFixture(8, 0, 3600000, settings)
  const host = await f.join(true)
  await f.command(host, { type: "set_ai", count: 6 })
  await f.command(host, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  expect(host.last("error").code).toBe("minimum_humans")
  expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("lobby")
  expect((await f.storage.get<RoomRecord>("room"))?.room.players).toHaveLength(1)
  const guest = await f.join()
  await f.command(guest, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("countdown")
  expect((await f.storage.get<RoomRecord>("room"))?.room.players.filter((p) => p.bot)).toHaveLength(
    6,
  )
})

for (let count = 0; count <= 6; count++)
  test(`two real humans can start with exactly ${count} AI without extra sockets`, async () => {
    const f = await authenticatedFixture(8, 0, 3600000, settings)
    const host = await f.join(true),
      guest = await f.join()
    await f.command(host, { type: "set_ai", count })
    expect(guest.last("roster").match?.settings.aiCount).toBe(count)
    await f.command(host, { type: "ready", ready: true })
    await f.command(guest, { type: "ready", ready: true })
    await f.command(host, { type: "start" })
    const record = await f.storage.get<RoomRecord>("room")
    expect(record?.room.phase).toBe("countdown")
    expect(record?.room.players.filter((p) => p.bot)).toHaveLength(count)
    expect(host.last("authority").members).toHaveLength(2)
    await f.command(host, { type: "set_ai", count: 0 }, TEST_NOW + 1000)
    expect(host.last("error").code).toBe("ai_settings_not_allowed")
    expect((await f.storage.get<RoomRecord>("room"))?.match?.settings.aiCount).toBe(count)
  })

for (let humans = 3; humans <= 8; humans++)
  test(`${humans} real seats restrict AI to ${8 - humans}; guests cannot change the setting`, async () => {
    const f = await authenticatedFixture(8, 0, 3600000, settings)
    const host = await f.join(true)
    const guests = []
    for (let n = 1; n < humans; n++) guests.push(await f.join())
    const guest = guests[0]
    if (!guest) throw Error("Missing guest")
    await f.command(host, { type: "set_ai", count: 8 - humans })
    expect(guest.last("roster").match?.settings.aiCount).toBe(8 - humans)
    await f.command(guest, { type: "set_ai", count: 0 })
    expect(guest.last("error").code).toBe("host_required")
    await f.command(host, { type: "set_ai", count: 9 - humans })
    expect(host.last("error").code).toBe("ai_settings_not_allowed")
    expect((await f.storage.get<RoomRecord>("room"))?.match?.settings.aiCount).toBe(8 - humans)
  })

test("new real arrivals automatically shrink AI; host transfer retains authority to configure", async () => {
  const f = await authenticatedFixture(8, 0, 3600000, settings)
  const host = await f.join(true),
    guest = await f.join()
  await f.command(host, { type: "set_ai", count: 6 })
  const third = await f.join()
  expect(third.last("session").match?.settings.aiCount).toBe(5)
  host.close()
  await f.session.leave(host, TEST_NOW + 1000)
  await f.session.alarm(TEST_NOW + 31001)
  expect(guest.last("authority").hostId).toBe(guest.last("session").you)
  await f.command(guest, { type: "set_ai", count: 1 }, TEST_NOW + 31002)
  expect(third.last("roster").match?.settings.aiCount).toBe(1)
})

test("a departing real player cancels a countdown even when six AI remain; recovery never auto-starts", async () => {
  const f = await authenticatedFixture(8, 0, 3600000, settings)
  const host = await f.join(true),
    guest = await f.join()
  await f.command(host, { type: "set_ai", count: 6 })
  for (const s of [host, guest]) await f.command(s, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  guest.close()
  await f.session.leave(guest, TEST_NOW + 1000)
  await f.session.alarm(TEST_NOW + 3000)
  expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("lobby")
  await f.command(host, { type: "start" }, TEST_NOW + 3001)
  expect(host.last("error").code).toBe("minimum_humans")
  const third = await f.join(false, TEST_NOW + 3002)
  expect(third.last("session").match?.settings.aiCount).toBe(5)
  expect((await f.storage.get<RoomRecord>("room"))?.room.players.some((p) => p.bot)).toBe(false)
})

test("three-minute lobby expires after hibernation; identical AI and state keepalives do not extend it", async () => {
  const f = await authenticatedFixture(8, 0, 3600000, settings)
  const host = await f.join(true)
  await f.command(host, { type: "set_ai", count: 0 })
  const before = (await f.storage.get<RoomRecord>("room"))?.idleAtMs
  expect(before).toBe(TEST_NOW + 180000)
  await f.command(host, { type: "set_ai", count: 0 }, TEST_NOW + 60000)
  await f.command(host, JSON.parse(state), TEST_NOW + 100000)
  expect((await f.storage.get<RoomRecord>("room"))?.idleAtMs).toBe(before)
  await f.recover()
  await f.session.alarm(TEST_NOW + 180001)
  expect(f.releases).toHaveLength(1)
  expect(f.storage.values.size).toBe(0)
})

test("meaningful ready/settings changes renew only the bounded lobby window", async () => {
  const f = await authenticatedFixture(8, 0, 3600000, settings)
  const host = await f.join(true)
  await f.command(host, { type: "set_ai", count: 1 }, TEST_NOW + 100000)
  expect((await f.storage.get<RoomRecord>("room"))?.idleAtMs).toBe(TEST_NOW + 280000)
  await f.command(host, { type: "ready", ready: true }, TEST_NOW + 200000)
  expect((await f.storage.get<RoomRecord>("room"))?.idleAtMs).toBe(TEST_NOW + 380000)
  await f.command(host, { type: "ready", ready: true }, TEST_NOW + 250000)
  expect((await f.storage.get<RoomRecord>("room"))?.idleAtMs).toBe(TEST_NOW + 380000)
})

test("15Hz and bounded batched jitter survive recovery while sustained floods still close", async () => {
  const f = await racingFixture()
  for (let tick = 0; tick < 300; tick++) await f.session.message(f.host, state, f.start + tick * 67)
  const at = f.start + 21000
  // A 400ms network batch: process five, drop three stale positions, retain the connection.
  for (let n = 0; n < 8; n++) await f.session.message(f.host, state, at)
  expect(f.host.readyState).toBe(1)
  const attachment = readAttachment(f.host)
  expect(attachment?.stateOverflowBucket?.tokens).toBe(2)
  const restored = f.recover()
  await restored.message(f.host, state, at)
  await restored.message(f.host, state, at)
  expect(f.host.readyState).toBe(1)
  await restored.message(f.host, state, at)
  expect(f.host.closes.at(-1)?.reason).toBe("rate_limited")
  expect(f.guest.readyState).toBe(1)
})

test("replay resets to the same lobby, and the next three-course series still requires two connected humans", async () => {
  const f = await authenticatedFixture(8, 0, 3600000, settings)
  const host = await f.join(true),
    guest = await f.join()
  let now = TEST_NOW
  for (let round = 0; round < 3; round++) {
    for (const socket of [host, guest]) await f.command(socket, { type: "ready", ready: true }, now)
    await f.command(host, { type: "start" }, now)
    await f.session.alarm(now + 3000)
    await f.finish(host, now + 4000)
    await f.finish(guest, now + 4001)
    now += 15000
    await f.command(host, { type: "restart" }, now)
  }
  await f.command(guest, { type: "leave" }, now + 1)
  await f.command(host, { type: "start" }, now + 2)
  expect(host.last("error").code).toBe("minimum_humans")
  const room = await f.storage.get<RoomRecord>("room")
  expect(String(room?.room.code)).toBe(f.lease.code)
  expect(room?.match?.rounds).toHaveLength(0)
  expect(room?.match?.finishDeadlineMs).toBeNull()
  const replacement = await f.join(false, now + 10000)
  for (const socket of [host, replacement])
    await f.command(socket, { type: "ready", ready: true }, now + 10001)
  await f.command(host, { type: "start" }, now + 10002)
  expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("countdown")
})

test("failed cleanup retains the lease and reports failure, with durable capped backoff rather than a 5s loop", async () => {
  const f = sessionFixture()
  let fail = true
  const session = new RoomSession({
    ...f.ports,
    release: async () => {
      if (fail) throw Error("Local simulated Directory outage")
      f.releases.push(TEST_LEASE)
    },
  })
  await session.initialize(TEST_LEASE, 1, TEST_NOW)
  let now = TEST_NOW
  for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000]) {
    await expect(session.shutdown("room_closed", now)).rejects.toThrow("Directory outage")
    expect(f.storage.alarm).toBe(now + delay)
    expect(f.releases).toHaveLength(0)
    expect((await f.storage.get<RoomRecord>("room"))?.closingReason).toBe("room_closed")
    now += delay
  }
  fail = false
  await session.alarm(now)
  expect(f.releases).toHaveLength(1)
  expect(f.storage.values.size).toBe(0)
})
