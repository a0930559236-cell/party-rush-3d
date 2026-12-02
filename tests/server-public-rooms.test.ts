import { describe, expect, test } from "bun:test"
import {
  createHostCredential,
  digest,
  hostProof,
  PUBLIC_PENDING_MS,
  PUBLIC_VERIFICATIONS_PER_DAY,
  type PublicCreation,
  publicBinding,
  verifyHostCredential,
} from "../src/server/room-auth"
import { RoomDirectory, type RoomLease } from "../src/server/room-directory"
import { PAGES_ORIGIN, roomLimits } from "../src/server/server-policy"
import { publicRoomFixture } from "./support/public-room-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

async function claimFor(body: PublicCreation) {
  const credentialHash = await hostProof(body.hostCredential)
  return {
    requestId: body.requestId,
    issuedAtMs: body.issuedAtMs,
    environment: "staging" as const,
    origin: PAGES_ORIGIN,
    hostname: new URL(PAGES_ORIGIN).hostname,
    credentialHash,
    binding: await publicBinding(body, "staging", PAGES_ORIGIN, credentialHash),
    turnstileHash: await digest(body.turnstileToken),
  }
}

describe("opt-in public room creation", () => {
  test("defaults closed in every environment, even with admin credentials", async () => {
    for (const environment of ["local", "staging", "production"]) {
      const f = publicRoomFixture()
      f.env.ENVIRONMENT = environment
      delete f.env.PUBLIC_ROOM_CREATION_ENABLED
      const response = await f.request(await f.body(), { Authorization: `Bearer ${f.secret}` })
      expect(response.status).toBe(403)
      expect(f.verificationCalls).toBe(0)
      expect(f.calls).toHaveLength(0)
    }
  })
  test("disabled multiplayer rejects before verification or storage", async () => {
    const f = publicRoomFixture()
    f.env.MULTIPLAYER_ENABLED = "false"
    expect((await f.request(await f.body())).status).toBe(503)
    expect(f.verificationCalls).toBe(0)
    expect(f.calls).toHaveLength(0)
  })
  for (const patch of [
    { TURNSTILE_SECRET_KEY: undefined },
    { TURNSTILE_EXPECTED_HOSTNAME: undefined },
    { TURNSTILE_EXPECTED_HOSTNAME: "evil.example" },
    { ENVIRONMENT: "unknown" },
    { TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" },
    { TURNSTILE_SECRET_KEY: "2x0000000000000000000000000000000AA" },
    { TURNSTILE_SECRET_KEY: "3x0000000000000000000000000000000AA" },
  ])
    test(`missing or unsafe verification configuration ${JSON.stringify(patch)} fails closed`, async () => {
      const f = publicRoomFixture()
      Object.assign(f.env, patch)
      expect((await f.request(await f.body())).status).toBe(503)
      expect(f.verificationCalls).toBe(0)
      expect(f.calls).toHaveLength(0)
    })
  test("successful creation returns no credentials and retains private bound hashes in storage", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    const response = await f.request(body),
      text = await response.text()
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("access-control-allow-origin")).toBe(PAGES_ORIGIN)
    const payload = JSON.parse(text) as {
      code: string
      roomInstanceId: string
      expiresAtMs: number
    }
    expect(Object.keys(payload).sort()).toEqual([
      "code",
      "environment",
      "expiresAtMs",
      "roomInstanceId",
    ])
    expect(payload.code).toMatch(/^[0-9]{4}$/)
    const room = f.rooms.get(payload.code)
    if (room?.lease.owner === undefined) throw new Error("Owner binding missing")
    const owner = room.lease.owner
    expect(owner.roomInstanceId).toBe(payload.roomInstanceId)
    expect(owner.expiresAtMs).toBe(payload.expiresAtMs)
    expect(owner.credentialHash).not.toBe(await hostProof(body.hostCredential))
    expect(
      await verifyHostCredential(
        body.hostCredential,
        owner,
        "staging",
        payload.roomInstanceId,
        TEST_NOW,
      ),
    ).toBe(true)
    const saved = JSON.stringify([...f.directoryStorage.values, ...room.storage.values])
    for (const value of [
      body.hostCredential,
      body.turnstileToken,
      f.secret,
      f.env.TURNSTILE_SECRET_KEY ?? "",
    ])
      expect(saved.includes(value)).toBe(false)
    for (const value of [
      body.hostCredential,
      body.turnstileToken,
      room.lease.token,
      owner.credentialHash,
      f.secret,
    ])
      expect(text.includes(value)).toBe(false)
    expect(f.verificationCalls).toBe(1)
    expect(f.calls).toEqual(["/public/claim", "/public/reserve", "/initialize", "/confirm"])
    const socket = await f.add(payload.code, "ordinary-player")
    expect(JSON.stringify(socket.frames)).not.toContain(owner.credentialHash)
    expect(JSON.stringify(socket.frames)).not.toContain(body.hostCredential)
  })
  test("invalid, missing and unsolicited authority fields are rejected without verification", async () => {
    for (const change of [
      { turnstileToken: "" },
      { turnstileToken: undefined },
      { hostCredential: "short" },
      { requestId: "not-a-uuid" },
      { isHost: true },
      { playerId: "forged" },
      { environment: "production" },
    ]) {
      const f = publicRoomFixture()
      expect((await f.request({ ...(await f.body()), ...change })).status).toBe(400)
      expect(f.verificationCalls).toBe(0)
      expect(f.calls).toHaveLength(0)
    }
  })
  test("the supplied capability cannot reuse the configured admin or Siteverify secret", async () => {
    for (const target of ["ADMIN_API_TOKEN", "TURNSTILE_SECRET_KEY"] as const) {
      const f = publicRoomFixture(),
        body = await f.body()
      f.env[target] = body.hostCredential
      expect((await f.request(body)).status).toBe(403)
      expect(f.verificationCalls).toBe(0)
      expect(f.calls).toHaveLength(0)
    }
  })
  test("missing Origin, foreign Origin, admin headers, HTTP and URL credentials cannot bypass transport policy", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    for (const [url, headers] of [
      ["https://staging.example.invalid/api/rooms", {}],
      ["https://staging.example.invalid/api/rooms", { Origin: "https://evil.example" }],
      [
        "https://staging.example.invalid/api/rooms",
        { Origin: PAGES_ORIGIN, Authorization: `Bearer ${f.secret}` },
      ],
      ["http://staging.example.invalid/api/rooms", { Origin: PAGES_ORIGIN }],
      [
        "https://staging.example.invalid/api/rooms?token=not-a-credential",
        { Origin: PAGES_ORIGIN },
      ],
    ] as const) {
      const response = await f.app.fetch(
        new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
        f.env,
      )
      expect(response.status).toBe(403)
    }
    expect(f.verificationCalls).toBe(0)
    expect(f.calls).toHaveLength(0)
  })
  test("body size, JSON and media type are bounded before directory access", async () => {
    const f = publicRoomFixture()
    for (const [body, type, expected] of [
      ["x".repeat(4097), "application/json", 413],
      ["{", "application/json", 400],
      ["{}", "text/plain", 415],
    ] as const) {
      expect(
        (
          await f.app.fetch(
            new Request("https://staging.example.invalid/api/rooms", {
              method: "POST",
              headers: { Origin: PAGES_ORIGIN, "Content-Type": type },
              body,
            }),
            f.env,
          )
        ).status,
      ).toBe(expected)
    }
    expect(f.calls).toHaveLength(0)
  })
  test("admin room creation stays independent and cannot be reached with a room credential", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    expect(
      (
        await f.app.fetch(
          new Request("https://staging.example.invalid/admin/rooms", {
            method: "POST",
            headers: { Authorization: `Bearer ${body.hostCredential}` },
            body: "{}",
          }),
          f.env,
        )
      ).status,
    ).toBe(401)
    f.env.PUBLIC_ROOM_CREATION_ENABLED = "false"
    expect((await f.create()).status).toBe(200)
    expect(f.verificationCalls).toBe(0)
  })
  test("private claim, reserve and rejection paths are never public routes", async () => {
    const f = publicRoomFixture()
    for (const path of [
      "/public/claim",
      "/public/reserve",
      "/public/reject",
      "/directory/public/reserve",
    ]) {
      expect(
        (
          await f.app.fetch(
            new Request(`https://staging.example.invalid${path}`, {
              method: "POST",
              headers: { Origin: PAGES_ORIGIN },
              body: "{}",
            }),
            f.env,
          )
        ).status,
      ).toBe(404)
    }
    expect(f.calls).toHaveLength(0)
  })
})

describe("durable public replay and quota fencing", () => {
  test("same legitimate request retries return one room without repeating Siteverify or initialization", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    const first = await f.request(body),
      payload = await first.json()
    expect(first.status).toBe(200)
    const replay = await f.request(body, {}, f.anotherWorker())
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(payload)
    expect(f.verificationCalls).toBe(1)
    expect(f.calls.filter((p) => p === "/initialize")).toHaveLength(1)
    expect(await f.directoryStorage.get("directory")).toMatchObject({
      createdCount: 1,
      attempts: 1,
    })
  })
  test("different capability or altered request cannot steal an existing request ID", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    expect((await f.request(body)).status).toBe(200)
    for (const change of [
      { hostCredential: createHostCredential() },
      { issuedAtMs: TEST_NOW + 1 },
      { turnstileToken: "another-token" },
    ])
      expect((await f.request({ ...body, ...change })).status).toBe(409)
    expect(f.verificationCalls).toBe(1)
    expect(f.rooms.size).toBe(1)
  })
  test("one token cannot create another room even across worker isolates", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    expect((await f.request(body)).status).toBe(200)
    const other = await f.request(
      { ...body, requestId: crypto.randomUUID() },
      {},
      f.anotherWorker(),
    )
    expect(other.status).toBe(409)
    expect(await other.json()).toMatchObject({ error: { code: "turnstile_replayed" } })
    expect(f.verificationCalls).toBe(1)
  })
  test("concurrent same request has one verification owner and one initialization", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) => f.request(body, {}, i % 2 ? f.anotherWorker() : f.app)),
    )
    expect(responses.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1)
    expect(responses.every((r) => [200, 202].includes(r.status))).toBe(true)
    expect(f.verificationCalls).toBe(1)
    expect(f.calls.filter((p) => p === "/initialize")).toHaveLength(1)
    expect(f.rooms.size).toBe(1)
  })
  test("concurrent different requests still respect the shared one-room quota", async () => {
    const f = publicRoomFixture({ ACTIVE_ROOMS: "1" })
    const bodies = await Promise.all([f.body(), f.body()])
    const responses = await Promise.all(bodies.map((body) => f.request(body)))
    expect(responses.map((r) => r.status).sort()).toEqual([200, 429])
    expect(f.rooms.size).toBe(1)
    expect(await f.directoryStorage.get("directory")).toMatchObject({ createdCount: 1 })
  })
  test("daily successful room quota persists after rooms close", async () => {
    const f = publicRoomFixture({ ACTIVE_ROOMS: "1" })
    for (let i = 0; i < 4; i++) {
      const now = TEST_NOW + i * 61000
      f.setTime(now)
      const response = await f.request(await f.body())
      expect(response.status).toBe(200)
      const { code } = (await response.json()) as { code: string }
      await f.rooms.get(code)?.session.alarm(now + 60000)
    }
    const response = await f.request(await f.body())
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({ error: { code: "daily_rooms" } })
    expect(await f.directoryStorage.get("directory")).toMatchObject({ createdCount: 4 })
  })
  for (const mode of ["throw", "error"] as const)
    test(`initialization ${mode} refunds quota without making its token reusable`, async () => {
      const f = publicRoomFixture(),
        body = await f.body()
      f.failInitialization(mode)
      expect((await f.request(body)).status).toBe(503)
      expect(await f.directoryStorage.get("directory")).toMatchObject({
        createdCount: 0,
        attempts: 1,
      })
      f.failInitialization("ok")
      expect((await f.request(body)).status).toBe(409)
      expect((await f.request({ ...body, requestId: crypto.randomUUID() })).status).toBe(409)
      expect((await f.request(await f.body())).status).toBe(200)
    })
  test("failed compensation is explicit and cannot cancel a confirmed different room", async () => {
    const f = publicRoomFixture()
    f.failInitialization("throw")
    f.failCancellation("error")
    const response = await f.request(await f.body())
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: "reservation_cleanup_failed" } })
    expect(await f.directoryStorage.get("directory")).toMatchObject({ createdCount: 1 })
  })
  test("verification attempts are bounded and durable even for rejected tokens", async () => {
    const f = publicRoomFixture()
    f.setVerification(async () => Response.json({ success: false }))
    for (let i = 0; i < PUBLIC_VERIFICATIONS_PER_DAY; i++) {
      f.setTime(TEST_NOW + i * 6500)
      expect((await f.request(await f.body())).status).toBe(403)
    }
    f.setTime(TEST_NOW + PUBLIC_VERIFICATIONS_PER_DAY * 6500)
    expect((await f.request(await f.body(), {}, f.anotherWorker())).status).toBe(429)
    expect(f.verificationCalls).toBe(PUBLIC_VERIFICATIONS_PER_DAY)
    expect(await f.directoryStorage.get("directory")).toMatchObject({
      publicCount: PUBLIC_VERIFICATIONS_PER_DAY,
      createdCount: 0,
    })
  })
  test("a verified receipt and private owner hash survive directory recovery", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    const { code } = (await (await f.request(body)).json()) as { code: string }
    const recovered = new RoomDirectory(f.directoryStorage, roomLimits())
    const credentialHash = await hostProof(body.hostCredential)
    const result = await recovered.claimPublic(
      {
        requestId: body.requestId,
        issuedAtMs: body.issuedAtMs,
        environment: "staging",
        origin: PAGES_ORIGIN,
        hostname: new URL(PAGES_ORIGIN).hostname,
        credentialHash,
        binding: await publicBinding(body, "staging", PAGES_ORIGIN, credentialHash),
        turnstileHash: await digest(body.turnstileToken),
      },
      TEST_NOW,
    )
    expect(result.kind).toBe("complete")
    expect((await recovered.lookup(code, TEST_NOW))?.owner).toBeDefined()
  })
  test("eight game participants remain supported without changing staging settings", async () => {
    const f = publicRoomFixture({ ROOM_MAX_PLAYERS: "8" }),
      response = await f.request(await f.body())
    const { code } = (await response.json()) as { code: string }
    for (let i = 0; i < 8; i++) await f.add(code, `player-${i}`)
    await expect(f.add(code, "ninth")).rejects.toThrow("room_full")
  })
})

describe("room-only capability verification", () => {
  test("forged secrets, environment, instance, expiration and hash-as-token are rejected", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    const { code } = (await (await f.request(body)).json()) as { code: string }
    const lease: RoomLease | undefined = f.rooms.get(code)?.lease
    if (lease?.owner === undefined) throw new Error("missing owner")
    const owner = lease.owner
    for (const credential of [
      createHostCredential(),
      owner.credentialHash,
      await hostProof(body.hostCredential),
      f.secret,
    ])
      expect(
        await verifyHostCredential(credential, owner, "staging", owner.roomInstanceId, TEST_NOW),
      ).toBe(false)
    expect(
      await verifyHostCredential(
        body.hostCredential,
        owner,
        "production",
        owner.roomInstanceId,
        TEST_NOW,
      ),
    ).toBe(false)
    expect(
      await verifyHostCredential(
        body.hostCredential,
        owner,
        "staging",
        crypto.randomUUID(),
        TEST_NOW,
      ),
    ).toBe(false)
    expect(
      await verifyHostCredential(
        body.hostCredential,
        owner,
        "staging",
        owner.roomInstanceId,
        owner.expiresAtMs,
      ),
    ).toBe(false)
  })
})

describe("public creation failure recovery and cross-boundary controls", () => {
  test("a different request recovers abandoned capacity without requiring the original owner", async () => {
    const f = publicRoomFixture({ ACTIVE_ROOMS: "1" }),
      first = await f.body()
    const claimed = await f.directory.claimPublic(await claimFor(first), TEST_NOW)
    if (claimed.kind !== "verify") throw new Error("Claim unavailable")
    expect(
      (
        await f.directory.reservePublic(
          { requestId: first.requestId, claimId: claimed.claimId },
          TEST_NOW,
        )
      ).kind,
    ).toBe("reserved")
    const now = TEST_NOW + PUBLIC_PENDING_MS + 1
    f.setTime(now)
    const next = await f.request(await f.body())
    expect(next.status).toBe(200)
    expect(await f.directoryStorage.get("directory")).toMatchObject({
      createdCount: 1,
      attempts: 2,
    })
    expect(f.rooms.size).toBe(1)
  })
  test("confirmed rooms cannot be reclaimed by a later public request", async () => {
    const f = publicRoomFixture({ ACTIVE_ROOMS: "1" }),
      body = await f.body()
    const first = await f.request(body),
      payload = (await first.json()) as { code: string }
    expect(first.status).toBe(200)
    f.setTime(TEST_NOW + PUBLIC_PENDING_MS + 1)
    expect((await f.request(await f.body())).status).toBe(429)
    expect(await f.directory.lookup(payload.code, TEST_NOW + PUBLIC_PENDING_MS + 1)).not.toBeNull()
    expect(await f.directoryStorage.get("directory")).toMatchObject({ createdCount: 1 })
  })
  test("administrator and public creation share the same active-room quota", async () => {
    const f = publicRoomFixture({ ACTIVE_ROOMS: "1" })
    expect((await f.create()).status).toBe(200)
    expect((await f.request(await f.body())).status).toBe(429)
    expect(f.rooms.size).toBe(1)
  })
  test("repository configurations remain opt-out with no public verification secrets", async () => {
    const raw = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text()
    const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""))
    for (const env of [config, ...Object.values(config.env)] as {
      vars: Record<string, string>
    }[]) {
      expect(env.vars.PUBLIC_ROOM_CREATION_ENABLED ?? "false").toBe("false")
      expect(env.vars.TURNSTILE_SECRET_KEY).toBeUndefined()
    }
  })
  test("wrong flag values never enable the public API", async () => {
    for (const flag of ["false", "TRUE", "1", "", "enabled"]) {
      const f = publicRoomFixture()
      f.env.PUBLIC_ROOM_CREATION_ENABLED = flag
      expect((await f.request(await f.body())).status).toBe(403)
      expect(f.verificationCalls).toBe(0)
    }
  })
  test("expired and future public requests fail before verification or claiming", async () => {
    for (const issuedAtMs of [TEST_NOW - 300001, TEST_NOW + 5001]) {
      const f = publicRoomFixture()
      expect((await f.request(await f.body({ issuedAtMs }))).status).toBe(400)
      expect(f.calls).toHaveLength(0)
      expect(f.verificationCalls).toBe(0)
    }
  })
  test("a pending initializer cannot be run again by an idempotent retry", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    let release = () => {}
    f.gateInitialization(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    const first = f.request(body)
    try {
      const deadline = Date.now() + 2000
      while (!f.calls.includes("/initialize") && Date.now() < deadline) await Bun.sleep(1)
      expect(f.calls).toContain("/initialize")
      const replay = await f.request(body, {}, f.anotherWorker())
      expect(replay.status).toBe(202)
      expect(replay.headers.get("Retry-After")).toBe("1")
      expect(f.calls.filter((p) => p === "/initialize")).toHaveLength(1)
    } finally {
      release()
    }
    expect((await first).status).toBe(200)
    expect((await f.request(body)).status).toBe(200)
  })
  test("a lost confirmation response never refunds or cancels the confirmed room", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    f.loseConfirmationOnce()
    const uncertain = await f.request(body)
    expect(uncertain.status).toBe(503)
    const retry = await f.request(body)
    expect(retry.status).toBe(200)
    expect(f.verificationCalls).toBe(1)
    expect(f.calls.filter((p) => p === "/initialize")).toHaveLength(1)
    expect(await f.directoryStorage.get("directory")).toMatchObject({ createdCount: 1 })
  })
  test("an abandoned private reservation is fenced and refundable after recovery", async () => {
    const f = publicRoomFixture(),
      body = await f.body(),
      claim = await claimFor(body)
    const result = await f.directory.claimPublic(claim, TEST_NOW)
    if (result.kind !== "verify") throw new Error("Claim unavailable")
    const reference = { requestId: body.requestId, claimId: result.claimId }
    const reserved = await f.directory.reservePublic(reference, TEST_NOW)
    expect(reserved.kind).toBe("reserved")
    const recovered = new RoomDirectory(f.directoryStorage, roomLimits())
    expect(await recovered.claimPublic(claim, TEST_NOW + PUBLIC_PENDING_MS + 1)).toEqual({
      kind: "limited",
      reason: "creation_request_used",
    })
    expect(await f.directoryStorage.get("directory")).toMatchObject({
      createdCount: 0,
      attempts: 1,
    })
    expect(
      await recovered.claimPublic(
        { ...claim, requestId: crypto.randomUUID() },
        TEST_NOW + PUBLIC_PENDING_MS + 2,
      ),
    ).toEqual({ kind: "limited", reason: "turnstile_replayed" })
  })
  test("one token concurrently claimed for different IDs causes at most one verification", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    const replies = await Promise.all([
      f.request(body),
      f.request({ ...body, requestId: crypto.randomUUID() }, {}, f.anotherWorker()),
    ])
    expect(replies.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1)
    expect(replies.some((r) => r.status === 409)).toBe(true)
    expect(f.verificationCalls).toBe(1)
    expect(f.rooms.size).toBeLessThanOrEqual(1)
  })
  test("initial claim storage failure never calls Siteverify or creates a room", async () => {
    const f = publicRoomFixture()
    f.directoryStorage.put = async () => {
      throw new Error("Synthetic SQLite failure")
    }
    expect((await f.request(await f.body())).status).toBe(503)
    expect(f.verificationCalls).toBe(0)
    expect(f.rooms.size).toBe(0)
  })
  test("public throttling does not block the independent administrator emergency path", async () => {
    const f = publicRoomFixture()
    for (let i = 0; i < 10; i++) expect((await f.request({})).status).toBe(400)
    expect((await f.request(await f.body())).status).toBe(429)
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
  test("administrator pause overrides opt-in public creation", async () => {
    const f = publicRoomFixture()
    await f.admin({ requestId: crypto.randomUUID(), expectedVersion: 0, allowCreate: false })
    expect((await f.request(await f.body())).status).toBe(503)
    expect(f.verificationCalls).toBe(0)
  })
  test("creation and owner hashes cannot be replayed across environments", async () => {
    const f = publicRoomFixture(),
      body = await f.body()
    expect((await f.request(body)).status).toBe(200)
    f.env.ENVIRONMENT = "production"
    expect((await f.request(body, { "CF-Connecting-IP": "192.0.2.20" })).status).toBe(409)
    expect(f.verificationCalls).toBe(1)
  })
})

test("room options are bound to the verified request and cannot be changed on replay", async () => {
  const f = publicRoomFixture()
  const body = await f.body({ matchSettings: { fillBots: true, targetPlayers: 4 } })
  const first = await f.request(body)
  expect(first.status).toBe(200)
  const created = (await first.json()) as { code: string }
  expect((await f.directory.lookup(created.code, TEST_NOW))?.matchSettings).toEqual({
    fillBots: true,
    targetPlayers: 4,
  })
  expect(
    (await f.request({ ...body, matchSettings: { fillBots: false, targetPlayers: 8 } })).status,
  ).toBe(409)
  expect(f.verificationCalls).toBe(1)
  expect(
    (
      await f.request({
        ...body,
        requestId: crypto.randomUUID(),
        matchSettings: { fillBots: true, targetPlayers: 9 },
      })
    ).status,
  ).toBe(400)
})
