import { describe, expect, test } from "bun:test"
import { controlFixture } from "./support/server-control-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

describe("room initialization compensation", () => {
  test("successful initialization is confirmed, joinable and never cancelled", async () => {
    const f = controlFixture()
    const response = await f.create()
    expect(response.status).toBe(200)
    const { code } = (await response.json()) as { code: string }
    expect(await f.directory.lookup(code, TEST_NOW)).not.toBeNull()
    expect(f.calls).toEqual(["/reserve", "/initialize", "/confirm"])
    const lease = f.rooms.get(code)?.lease
    if (lease === undefined) throw new Error("lease missing")
    expect(await f.directory.cancel(code, lease.token)).toBe(false)
    expect(await f.directory.lookup(code, TEST_NOW)).not.toBeNull()
  })
  for (const mode of ["error", "throw"] as const) {
    test(`initialization ${mode} refunds capacity and daily creation quota`, async () => {
      const f = controlFixture()
      f.failInitialization(mode)
      for (let i = 0; i < 4; i += 1) {
        const response = await f.create()
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ error: { code: "room_unavailable" } })
      }
      f.failInitialization("ok")
      const response = await f.create()
      expect(response.status).toBe(200)
      expect(f.calls.filter((path) => path === "/cancel")).toHaveLength(4)
    })
  }
  for (const mode of ["error", "throw"] as const) {
    test(`cancellation ${mode} is explicitly reported, never returned as success`, async () => {
      const f = controlFixture()
      f.failInitialization("throw")
      f.failCancellation(mode)
      const response = await f.create()
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: { code: "reservation_cleanup_failed" } })
    })
  }
  test("repeated failed initialization is capped even when creation quota is refunded", async () => {
    const f = controlFixture()
    f.failInitialization("throw")
    for (let i = 0; i < 8; i += 1) expect((await f.create()).status).toBe(503)
    expect((await f.create()).status).toBe(429)
  })
  test("cancellation is idempotent and an old token cannot cancel another reservation", async () => {
    const f = controlFixture()
    const first = await f.directory.reserve(TEST_NOW, () => 0)
    if (first.kind !== "reserved") throw new Error("reservation failed")
    expect(await f.directory.cancel(first.lease.code, first.lease.token)).toBe(true)
    expect(await f.directory.cancel(first.lease.code, first.lease.token)).toBe(true)
    const next = await f.directory.reserve(TEST_NOW, () => 0.1)
    if (next.kind !== "reserved") throw new Error("reservation failed")
    expect(await f.directory.cancel(next.lease.code, first.lease.token)).toBe(false)
    expect(await f.directory.confirm(next.lease.code, next.lease.token)).toBe(true)
    expect(await f.directory.lookup(next.lease.code, TEST_NOW)).toEqual(next.lease)
  })
  test("pausing creation during initialization prevents confirmation and remains refundable", async () => {
    const f = controlFixture()
    const result = await f.directory.reserve(TEST_NOW)
    if (result.kind !== "reserved") throw new Error("reservation failed")
    await f.directory.updateControl(
      { requestId: "pause-initialization-1", expectedVersion: 0, allowCreate: false },
      TEST_NOW,
    )
    expect(await f.directory.confirm(result.lease.code, result.lease.token)).toBe(false)
    expect(await f.directory.cancel(result.lease.code, result.lease.token)).toBe(true)
    expect(await f.directory.lookup(result.lease.code, TEST_NOW)).toBeNull()
  })
})
