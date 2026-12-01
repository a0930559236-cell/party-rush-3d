import { describe, expect, test } from "bun:test"
import { publicRoomFixture } from "./support/public-room-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

describe("server-side Siteverify validation", () => {
  for (const patch of [
    { success: false },
    { success: "true" },
    { hostname: "evil.example" },
    { hostname: "A0930559236-cell.github.io" },
    { action: "room_create_production" },
    { action: "signup" },
    { cdata: "forged-binding" },
    { action: undefined },
    { hostname: undefined },
    { cdata: undefined },
    { challenge_ts: undefined },
    { challenge_ts: "not-a-date" },
    { challenge_ts: new Date(TEST_NOW - 300001).toISOString() },
    { challenge_ts: new Date(TEST_NOW + 5001).toISOString() },
    { "error-codes": ["invalid-input-response"] },
  ])
    test(`rejects forged, expired or missing Siteverify metadata ${JSON.stringify(patch)}`, async () => {
      const f = publicRoomFixture()
      f.setVerification(async (value) => Response.json({ ...value, ...patch }))
      const body = await f.body(),
        response = await f.request(body)
      expect(response.status).toBe(403)
      expect(f.rooms.size).toBe(0)
      expect(await f.directoryStorage.get("directory")).toMatchObject({ createdCount: 0 })
      expect(f.calls).not.toContain("/initialize")
      const replay = await f.request(body)
      expect(replay.status).toBe(409)
      expect(f.verificationCalls).toBe(1)
    })
  test("a reused/expired provider token is rejected and never retried against Siteverify", async () => {
    const f = publicRoomFixture()
    f.setVerification(async () =>
      Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }),
    )
    const body = await f.body(),
      response = await f.request(body)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: "turnstile_expired_or_used" } })
    expect((await f.request(body)).status).toBe(409)
    expect(f.verificationCalls).toBe(1)
  })
  for (const mode of ["network", "http", "json", "oversized"] as const)
    test(`Siteverify ${mode} failure is unavailable and fails closed`, async () => {
      const f = publicRoomFixture()
      f.setVerification(async () => {
        if (mode === "network") throw new Error("Synthetic local network failure")
        if (mode === "http") return new Response(null, { status: 503 })
        if (mode === "json") return new Response("not-json")
        return new Response("x".repeat(8193))
      })
      const response = await f.request(await f.body())
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: { code: "turnstile_unavailable" } })
      expect(f.rooms.size).toBe(0)
    })
  test("a hanging verifier times out without opening a room", async () => {
    const f = publicRoomFixture()
    f.setVerification(() => new Promise<Response>(() => {}))
    const response = await f.request(await f.body())
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: "turnstile_unavailable" } })
    expect(f.calls).not.toContain("/public/reserve")
  }, 8000)
})
