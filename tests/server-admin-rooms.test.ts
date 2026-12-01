import { describe, expect, test } from "bun:test"
import { hostProof } from "../src/server/room-auth"
import { creationCommandSchema, RoomDirectory } from "../src/server/room-directory"
import { PAGES_ORIGIN, roomLimits } from "../src/server/server-policy"
import { controlFixture } from "./support/server-control-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

const staging = { ACTIVE_ROOMS: "1", ROOM_MAX_PLAYERS: "2" }
const command = () => ({ requestId: crypto.randomUUID(), issuedAtMs: TEST_NOW })
const data = (body: object) => JSON.stringify(body)

describe("staging management-only room creation", () => {
  test("disabled, missing, wrong and incomplete credentials never access a DO", async () => {
    const f = controlFixture(staging)
    f.env.ADMIN_CONTROL_ENABLED = "false"
    expect((await f.create()).status).toBe(503)
    f.env.ADMIN_CONTROL_ENABLED = "true"
    for (const authorization of [
      "",
      "Basic invalid",
      "Bearer invalid",
      `Bearer ${"x".repeat(f.secret.length)}`,
    ]) {
      const response = await f.request("/admin/rooms", {
        method: "POST",
        headers: { Authorization: authorization },
        body: data(command()),
      })
      expect(response.status).toBe(401)
      expect(response.headers.get("access-control-allow-origin")).toBeNull()
    }
    expect(f.calls).toHaveLength(0)
  })
  test("Origin, query parameters, GET, HEAD and browser preflight cannot create rooms", async () => {
    const f = controlFixture(staging)
    const headers = { Authorization: `Bearer ${f.secret}` }
    for (const origin of [PAGES_ORIGIN, "https://evil.example", "null"]) {
      const response = await f.request("/admin/rooms", {
        method: "POST",
        headers: { ...headers, Origin: origin },
        body: data(command()),
      })
      expect(response.status).toBe(403)
      expect(response.headers.get("access-control-allow-origin")).toBeNull()
    }
    expect(
      (await f.request("/admin/rooms?extra=1", { method: "POST", headers, body: data(command()) }))
        .status,
    ).toBe(403)
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const response = await f.request("/admin/rooms", { method, headers })
      expect(response.status).toBe(404)
      expect(response.headers.get("access-control-allow-origin")).toBeNull()
    }
    expect(f.calls).toHaveLength(0)
  })
  test("public creation is closed in every environment, including a forged Origin and valid admin credential", async () => {
    for (const environment of ["local", "staging", "production"]) {
      const f = controlFixture(staging)
      f.env.ENVIRONMENT = environment
      if (environment === "staging") f.env.STAGING_TEST_ORIGIN = PAGES_ORIGIN
      for (const headers of [
        {},
        { Origin: PAGES_ORIGIN },
        { Origin: PAGES_ORIGIN, Authorization: `Bearer ${f.secret}` },
      ]) {
        const response = await f.request("/api/rooms", { method: "POST", headers })
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ error: { code: "host_creation_required" } })
      }
      expect(f.calls).toHaveLength(0)
    }
  })
  test("public paths cannot forward private DO initialization, reservation or control operations", async () => {
    const f = controlFixture(staging)
    for (const path of [
      "/initialize",
      "/reserve",
      "/confirm",
      "/cancel",
      "/control",
      "/directory/reserve",
      "/ws/BCDF",
    ]) {
      const response = await f.request(path, {
        method: "POST",
        headers: { Origin: PAGES_ORIGIN, "X-Party-Room-Lease": "forged" },
        body: data(command()),
      })
      expect(response.status).toBe(404)
    }
    expect(f.calls).toHaveLength(0)
  })
  test("disabled gameplay cannot be bypassed by valid management authentication", async () => {
    const f = controlFixture(staging)
    f.env.MULTIPLAYER_ENABLED = "false"
    expect((await f.create()).status).toBe(503)
    expect(f.calls).toHaveLength(0)
  })
  for (const raw of [
    "",
    "{",
    "x".repeat(257),
    data({}),
    data({ ...command(), unsupported: true }),
    data({ ...command(), requestId: "short" }),
  ]) {
    test(`invalid management body ${raw.length} bytes is rejected before directory access`, async () => {
      const f = controlFixture(staging)
      const response = await f.request("/admin/rooms", {
        method: "POST",
        headers: { Authorization: `Bearer ${f.secret}` },
        body: raw,
      })
      expect(response.status).toBe(raw.length > 256 ? 413 : 400)
      expect(f.calls).toHaveLength(0)
    })
  }
  test("valid authorization returns public room context; two players join without management credentials", async () => {
    const f = controlFixture(staging)
    const response = await f.create()
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
    const body = await response.text()
    expect(body.includes(f.secret)).toBe(false)
    const parsed = JSON.parse(body) as { code: string }
    expect(Object.keys(parsed)).toEqual(["code", "roomInstanceId", "environment", "expiresAtMs"])
    expect(parsed.code).toMatch(/^[A-HJ-NP-Z]{4}$/)
    expect(f.calls).toEqual(["/reserve", "/initialize", "/confirm"])
    const lease = f.rooms.get(parsed.code)?.lease
    if (lease === undefined) throw new Error("room missing")
    expect(body.includes(lease.token)).toBe(false)
    await f.add(parsed.code, "first")
    await f.add(parsed.code, "second")
    await expect(f.add(parsed.code, "third")).rejects.toThrow("room_full")
  })
  test("authenticated malformed request flooding is throttled without blocking emergency control", async () => {
    const f = controlFixture(staging)
    for (let i = 0; i < 10; i += 1) {
      expect(
        (
          await f.request("/admin/rooms", {
            method: "POST",
            headers: { Authorization: `Bearer ${f.secret}` },
            body: "{}",
          })
        ).status,
      ).toBe(400)
    }
    expect((await f.create()).status).toBe(429)
    expect(f.calls).toHaveLength(0)
    expect(
      (
        await f.admin({
          requestId: crypto.randomUUID(),
          expectedVersion: 0,
          terminateExisting: true,
        })
      ).status,
    ).toBe(200)
  })
  test("concurrent quota blocks a different request; replay returns the existing room without consuming quota", async () => {
    const f = controlFixture(staging)
    const request = command()
    const first = await f.create(request)
    const body = await first.json()
    expect((await f.create()).status).toBe(429)
    const again = await f.create(request)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual(body)
    expect(f.rooms.size).toBe(1)
    const saved = await f.directoryStorage.get<{ createdCount: number; attempts: number }>(
      "directory",
    )
    expect(saved?.createdCount).toBe(1)
    expect(saved?.attempts).toBe(1)
  })
  test("daily quota remains four after rooms close normally", async () => {
    const f = controlFixture(staging)
    for (let i = 0; i < 4; i += 1) {
      const now = TEST_NOW + i * 61000
      f.setTime(now)
      const response = await f.create()
      expect(response.status).toBe(200)
      const { code } = (await response.json()) as { code: string }
      const room = f.rooms.get(code)
      if (room === undefined) throw new Error("room missing")
      await room.session.alarm(now + 60000)
      expect(await f.directory.lookup(code, now + 60000)).toBeNull()
    }
    const blocked = await f.create()
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toMatchObject({ error: { code: "daily_rooms" } })
    expect(f.releases).toHaveLength(4)
  })
  test("failed initialization refunds quota but replay cannot create a replacement room", async () => {
    const f = controlFixture(staging)
    const request = command()
    f.failInitialization("throw")
    expect((await f.create(request)).status).toBe(503)
    f.failInitialization("ok")
    expect((await f.create(request)).status).toBe(409)
    expect((await f.create()).status).toBe(200)
    expect(f.calls.filter((path) => path === "/initialize")).toHaveLength(2)
  })
  test("a completed room request survives directory recovery and cannot recreate a released room", async () => {
    const f = controlFixture(staging)
    const request = command()
    const { code } = (await (await f.create(request)).json()) as { code: string }
    const credential = f.managedCredentials.get(request.requestId)
    if (credential === undefined) throw new Error("Missing synthetic capability")
    const internalRequest = {
      ...request,
      ownerProof: await hostProof(credential),
      environment: "local" as const,
    }
    const recovered = new RoomDirectory(f.directoryStorage, roomLimits(staging))
    const replay = await recovered.reserve(TEST_NOW, undefined, internalRequest)
    expect(replay.kind).toBe("reserved")
    const lease = await recovered.lookup(code, TEST_NOW)
    if (lease === null) throw new Error("room missing")
    await recovered.release(code, lease.token)
    expect(
      await new RoomDirectory(f.directoryStorage, roomLimits(staging)).reserve(
        TEST_NOW,
        undefined,
        internalRequest,
      ),
    ).toEqual({ kind: "limited", reason: "creation_request_used" })
  })
  test("expired, future-dated and altered replays are rejected without additional reservations", async () => {
    const f = controlFixture(staging)
    const request = command()
    expect((await f.create(request)).status).toBe(200)
    expect((await f.create({ ...request, issuedAtMs: TEST_NOW + 1 })).status).toBe(409)
    for (const issuedAtMs of [TEST_NOW - 60001, TEST_NOW + 5001]) {
      const response = await f.create({ requestId: crypto.randomUUID(), issuedAtMs })
      expect(response.status).toBe(400)
    }
    const saved = await f.directoryStorage.get<{ createdCount: number; attempts: number }>(
      "directory",
    )
    expect(saved?.createdCount).toBe(1)
    expect(saved?.attempts).toBe(1)
    expect(creationCommandSchema.safeParse({ ...request, issuedAtMs: -1 }).success).toBe(false)
  })
})
