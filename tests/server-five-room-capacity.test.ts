import { expect, test } from "bun:test"
import { RoomDirectory } from "../src/server/room-directory"
import { roomLimits } from "../src/server/server-policy"
import { publicRoomFixture } from "./support/public-room-fixtures"
import { MemoryStorage, TEST_NOW } from "./support/server-fixtures"

test("five-room candidate preserves daily budget, eight seats and all ingress/creation protections", () => {
  const normal = roomLimits({ ENVIRONMENT: "production" }),
    candidate = roomLimits({ ENVIRONMENT: "production", ACTIVE_ROOMS: "5" })
  expect(candidate).toEqual({ ...normal, activeRooms: 5 })
  expect(candidate.runtimeSecondsPerDay).toBe(7200)
  expect(candidate.maxPlayers).toBe(8)
  expect(() => roomLimits({ ENVIRONMENT: "production", ACTIVE_ROOMS: "6" })).toThrow()
  expect(() => roomLimits({ ENVIRONMENT: "staging", ACTIVE_ROOMS: "5" })).toThrow()
})

test("five isolated leases share one atomic runtime budget; close cannot refund consumed quota", async () => {
  const storage = new MemoryStorage(),
    limits = {
      ...roomLimits({ ENVIRONMENT: "production", ACTIVE_ROOMS: "5" }),
      runtimeSecondsPerDay: 75,
    },
    directory = new RoomDirectory(storage, limits)
  const leases = []
  for (let n = 0; n < 5; n++) {
    const result = await directory.reserve(TEST_NOW, () => n / 10)
    if (result.kind !== "reserved") throw Error(result.reason)
    await directory.confirm(result.lease.code, result.lease.token)
    leases.push(result.lease)
    expect(
      (
        await directory.chargeRuntime(result.lease.code, result.lease.token, TEST_NOW, {
          humans: 2,
          bots: false,
        })
      ).allowed,
    ).toBe(true)
  }
  expect((await directory.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(75)
  expect(await directory.reserve(TEST_NOW, () => 0.6)).toEqual({
    kind: "limited",
    reason: "active_rooms",
  })
  const first = leases[0]
  if (!first) throw Error("Missing lease")
  const recovered = new RoomDirectory(storage, limits)
  expect(
    (await recovered.chargeRuntime(first.code, first.token, TEST_NOW, { humans: 8, bots: false }))
      .allowed,
  ).toBe(false)
  expect((await recovered.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(75)
  for (const lease of leases) await recovered.release(lease.code, lease.token)
  expect((await recovered.capacity(TEST_NOW)).activeRooms).toBe(0)
  // No refund/clear after closing: another room cannot re-spend today's consumed budget.
  expect((await recovered.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(75)
  const reserved = await recovered.reserve(TEST_NOW, () => 0.6)
  if (reserved.kind !== "reserved") throw Error(reserved.reason)
  await recovered.confirm(reserved.lease.code, reserved.lease.token)
  expect(
    (
      await recovered.chargeRuntime(reserved.lease.code, reserved.lease.token, TEST_NOW, {
        humans: 2,
        bots: false,
      })
    ).allowed,
  ).toBe(false)
})

test("public creation refuses an exhausted shared runtime budget after old rooms close", async () => {
  const f = publicRoomFixture({
    ENVIRONMENT: "production",
    ACTIVE_ROOMS: "5",
    ROOM_RUNTIME_PER_DAY_SEC: "60",
  })
  f.env.ENVIRONMENT = "production"
  for (let n = 1; n <= 4; n++) {
    const response = await f.request(await f.body(), { "CF-Connecting-IP": `192.0.2.${n}` })
    expect(response.status).toBe(200)
    const body = await response.json()
    const lease = await f.directory.lookup(body.code, TEST_NOW)
    if (!lease) throw Error("Missing room")
    expect(
      (
        await f.directory.chargeRuntime(lease.code, lease.token, TEST_NOW, {
          humans: 2,
          bots: false,
        })
      ).allowed,
    ).toBe(true)
    await f.directory.release(lease.code, lease.token)
  }
  const response = await f.request(await f.body(), { "CF-Connecting-IP": "192.0.2.9" })
  expect(response.status).toBe(429)
  expect((await response.json()).error.code).toBe("runtime_budget_exhausted")
})

test("five-room capacity releases a slot for a new independent room without changing the daily budget", async () => {
  const directory = new RoomDirectory(
    new MemoryStorage(),
    roomLimits({ ENVIRONMENT: "production", ACTIVE_ROOMS: "5" }),
  )
  const leases = []
  for (let n = 0; n < 5; n++) {
    const r = await directory.reserve(TEST_NOW, () => n / 10)
    if (r.kind !== "reserved") throw Error(r.reason)
    leases.push(r.lease)
  }
  expect(await directory.reserve(TEST_NOW, () => 0.6)).toEqual({
    kind: "limited",
    reason: "active_rooms",
  })
  const first = leases[0]
  if (!first) throw Error("Missing lease")
  await directory.release(first.code, first.token)
  const newRoom = await directory.reserve(TEST_NOW, () => 0.6)
  expect(newRoom.kind).toBe("reserved")
  expect((await directory.capacity(TEST_NOW)).activeRooms).toBe(5)
})
