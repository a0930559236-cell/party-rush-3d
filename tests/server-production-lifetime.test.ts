import { expect, test } from "bun:test"
import { RoomDirectory } from "../src/server/room-directory"
import type { RoomRecord } from "../src/server/room-session"
import { roomLimits } from "../src/server/server-policy"
import { authenticatedFixture } from "./support/authenticated-room-fixtures"
import { MemoryStorage, TEST_NOW } from "./support/server-fixtures"

async function thirdRoundAtExpiry(lastRound = true) {
  const f = await authenticatedFixture(
    8,
    600000,
    1800000,
    { fillBots: false, targetPlayers: 8 },
    "production",
  )
  const host = await f.join(true),
    guest = await f.join()
  for (let minute = 1; minute <= 19; minute++)
    for (const p of [host, guest])
      await f.command(p, { type: "ready", ready: minute % 2 === 1 }, TEST_NOW + minute * 60000)
  for (const minute of lastRound ? [19, 24, 29] : [19, 29]) {
    const at = TEST_NOW + minute * 60000
    if (minute !== 19 && (await f.storage.get<RoomRecord>("room"))?.room.phase === "finished")
      await f.command(host, { type: "restart" }, at)
    for (const p of [host, guest]) await f.command(p, { type: "ready", ready: true }, at + 1000)
    await f.command(host, { type: "start" }, at + 1000)
    await f.session.alarm(at + 4000)
    expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("racing")
    if (minute < 29) {
      await f.finish(host, at + 5000)
      await f.finish(guest, at + 6000)
      if (!lastRound) {
        await f.command(host, { type: "restart" }, TEST_NOW + 20 * 60000)
        for (let waiting = 21; waiting < 29; waiting++)
          for (const p of [host, guest])
            await f.command(
              p,
              { type: "ready", ready: waiting % 2 === 1 },
              TEST_NOW + waiting * 60000,
            )
      }
    } else {
      for (const offset of [20000, 40000])
        for (const p of [host, guest])
          await f.command(
            p,
            { type: "state", p: [0, 1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 },
            at + offset,
          )
    }
  }
  return {
    ...f,
    host,
    guest,
    get session() {
      return f.session
    },
  }
}

test("Production has a 30 minute lease, bounded 10 minute series grace and unchanged capacity/budget", async () => {
  const limits = roomLimits({ ENVIRONMENT: "production" })
  expect(limits).toMatchObject({
    roomLifetimeMs: 1800000,
    roomGraceMs: 600000,
    activeRooms: 5,
    maxPlayers: 8,
    runtimeSecondsPerDay: 7200,
    lobbyIdleMs: 180000,
  })
  expect(() => roomLimits({ ENVIRONMENT: "production", ROOM_LIFETIME_SEC: "3600" })).toThrow()
  expect(roomLimits({ ENVIRONMENT: "staging", ACTIVE_ROOMS: "1" })).toMatchObject({
    roomLifetimeMs: 900000,
    roomGraceMs: 120000,
    activeRooms: 1,
    roomsPerDay: 4,
  })
  const directory = new RoomDirectory(new MemoryStorage(), limits)
  const reserved = await directory.reserve(TEST_NOW, () => 0)
  if (reserved.kind !== "reserved") throw Error("Reservation failed")
  expect(reserved.lease.expiresAtMs - reserved.lease.createdAtMs).toBe(1800000)
  await directory.confirm(reserved.lease.code, reserved.lease.token)
  expect((await directory.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(0)
  await directory.chargeRuntime(reserved.lease.code, reserved.lease.token, TEST_NOW, {
    humans: 2,
    bots: false,
  })
  expect((await directory.capacity(TEST_NOW)).runtimeSecondsUsed).toBeLessThanOrEqual(60)
})

test("soft expiry permits the next round of the same locked series, not a new series", async () => {
  const f = await thirdRoundAtExpiry(false)
  await f.finish(f.host, TEST_NOW + 1800000)
  await f.finish(f.guest, TEST_NOW + 1801000)
  expect(f.host.last("results").match?.rounds).toHaveLength(2)
  await f.recover()
  await f.command(f.host, { type: "restart" }, TEST_NOW + 1802000)
  for (const p of [f.host, f.guest])
    await f.command(p, { type: "ready", ready: true }, TEST_NOW + 1803000)
  await f.command(f.host, { type: "start" }, TEST_NOW + 1803000)
  await f.session.alarm(TEST_NOW + 1806000)
  expect(
    (await f.storage.get<RoomRecord>("room"))?.room.phase,
    JSON.stringify({
      phase: (await f.storage.get<RoomRecord>("room"))?.room.phase,
      ends: (await f.storage.get<RoomRecord>("room"))?.room.phaseEndsAtMs,
      lastError: f.host.frames.filter((x) => x.type === "error").map((x) => x.code),
    }),
  ).toBe("racing")
  expect((await f.storage.get<RoomRecord>("room"))?.match?.roundIndex).toBe(2)
  await f.finish(f.host, TEST_NOW + 1807000)
  await f.finish(f.guest, TEST_NOW + 1808000)
  expect(f.host.last("results").match?.rounds).toHaveLength(3)
  await f.session.alarm(TEST_NOW + 1838000)
  expect(f.releases).toHaveLength(1)
})

test("an in-progress three-round series completes after 30 minutes, shows final results, forbids replay and releases once", async () => {
  const f = await thirdRoundAtExpiry()
  await f.session.alarm(TEST_NOW + 1800000)
  expect(f.host.readyState).toBe(1)
  await f.finish(f.host, TEST_NOW + 1800000)
  await f.finish(f.guest, TEST_NOW + 1801000)
  expect(f.host.last("results").match?.rounds).toHaveLength(3)
  expect(f.releases).toHaveLength(0)
  await f.recover()
  await f.command(f.host, { type: "restart" }, TEST_NOW + 1802000)
  expect(f.host.last("error").code).toBe("restart_not_allowed")
  expect(f.host.readyState).toBe(1)
  await f.session.alarm(TEST_NOW + 1831000)
  expect(f.host.readyState).toBe(3)
  expect(f.releases).toHaveLength(1)
  await f.session.alarm(TEST_NOW + 1832000)
  expect(f.releases).toHaveLength(1)
  expect(f.storage.values.size).toBe(0)
})

test("grace has an immutable hard cutoff after hibernation, even if clients never advance the series", async () => {
  const f = await thirdRoundAtExpiry()
  await f.session.alarm(TEST_NOW + 1800000)
  await f.recover()
  await f.session.alarm(TEST_NOW + 2400000)
  expect(f.host.readyState).toBe(3)
  expect(f.releases).toHaveLength(1)
  expect(f.storage.values.size).toBe(0)
})
