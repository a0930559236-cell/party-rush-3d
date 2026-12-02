import { describe, expect, test } from "bun:test"
import { RoomDirectory } from "../src/server/room-directory"
import { SERVER_LIMITS } from "../src/server/server-policy"
import { MemoryStorage, TEST_NOW } from "./support/server-fixtures"

describe("durable room admission", () => {
  test("room creation reserves a code and unknown codes are not implicitly created", async () => {
    const storage = new MemoryStorage()
    const directory = new RoomDirectory(storage)
    expect(await directory.lookup("4827", TEST_NOW)).toBeNull()
    expect(storage.writes).toBe(0)
    const result = await directory.reserve(TEST_NOW, () => 0)
    expect(result.kind).toBe("reserved")
    if (result.kind !== "reserved") throw new Error("reservation failed")
    expect(result.lease.code).toBe("0000")
    expect(await directory.lookup("0000", TEST_NOW)).toBeNull()
    expect(await directory.confirm(result.lease.code, result.lease.token)).toBe(true)
    expect(await directory.lookup("0000", TEST_NOW)).toEqual(result.lease)
    expect(await directory.lookup("0000", result.lease.expiresAtMs)).toBeNull()
  })
  test("duplicate codes are retried, never overwritten; retries are bounded", async () => {
    const storage = new MemoryStorage()
    const directory = new RoomDirectory(storage)
    await directory.reserve(TEST_NOW, () => 0)
    const writes = storage.writes
    let calls = 0
    expect(
      await directory.reserve(TEST_NOW, () => {
        calls += 1
        return 0
      }),
    ).toEqual({ kind: "limited", reason: "code_collision" })
    expect(calls).toBe(32)
    expect(storage.writes).toBe(writes)
    const retry = await directory.reserve(TEST_NOW, () => 0.1)
    expect(retry.kind).toBe("reserved")
  })
  test("concurrent room cap persists across reinitialization; stale tokens cannot release a slot", async () => {
    const storage = new MemoryStorage()
    const d = new RoomDirectory(storage)
    const a = await d.reserve(TEST_NOW, () => 0)
    await d.reserve(TEST_NOW, () => 0.1)
    expect(await new RoomDirectory(storage).reserve(TEST_NOW, () => 0.2)).toEqual({
      kind: "limited",
      reason: "active_rooms",
    })
    if (a.kind !== "reserved") throw new Error("reservation failed")
    await d.release(a.lease.code, "wrong-token")
    expect(await d.reserve(TEST_NOW, () => 0.2)).toEqual({
      kind: "limited",
      reason: "active_rooms",
    })
    await d.release(a.lease.code, a.lease.token)
    expect((await d.reserve(TEST_NOW, () => 0.2)).kind).toBe("reserved")
  })
  test("daily cap survives releases, expired rooms and process restarts", async () => {
    const storage = new MemoryStorage()
    for (let i = 0; i < SERVER_LIMITS.roomsPerDay; i += 1) {
      const d = new RoomDirectory(storage)
      const result = await d.reserve(TEST_NOW, () => i / 10)
      if (result.kind !== "reserved") throw new Error(result.reason)
      await d.release(result.lease.code, result.lease.token)
    }
    expect(
      await new RoomDirectory(storage).reserve(TEST_NOW + SERVER_LIMITS.roomLifetimeMs, () => 0.5),
    ).toEqual({ kind: "limited", reason: "daily_rooms" })
    expect((await new RoomDirectory(storage).reserve(TEST_NOW + 86400000, () => 0.5)).kind).toBe(
      "reserved",
    )
  })
  test("expired leases no longer occupy concurrent capacity", async () => {
    const storage = new MemoryStorage()
    const d = new RoomDirectory(storage)
    await d.reserve(TEST_NOW, () => 0)
    await d.reserve(TEST_NOW, () => 0.1)
    expect(
      (
        await d.reserve(
          TEST_NOW + SERVER_LIMITS.roomLifetimeMs + SERVER_LIMITS.roomGraceMs,
          () => 0.2,
        )
      ).kind,
    ).toBe("reserved")
  })
})
