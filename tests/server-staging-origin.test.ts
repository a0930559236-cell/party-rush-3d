import { describe, expect, test } from "bun:test"
import { allowedOrigin, PAGES_ORIGIN, type PolicyEnv } from "../src/server/server-policy"
import { controlFixture } from "./support/server-control-fixtures"

const origin = "http://172.20.10.2:4173"
const url = "https://staging.example.invalid/api/status"
const policy = (configured: string | undefined = origin): PolicyEnv => ({
  ENVIRONMENT: "staging",
  MULTIPLAYER_ENABLED: "false",
  LOCAL_ORIGINS: "http://localhost:4173",
  ...(configured === undefined ? {} : { STAGING_TEST_ORIGIN: configured }),
})
function stagingFixture() {
  const f = controlFixture({ ACTIVE_ROOMS: "1", ROOM_MAX_PLAYERS: "2" })
  f.env.ENVIRONMENT = "staging"
  f.env.STAGING_TEST_ORIGIN = origin
  return f
}
describe("exact staging test Origin", () => {
  test("accepts only the configured scheme, host and port on remote requests", () => {
    expect(allowedOrigin(origin, url, policy())).toBe(true)
    expect(
      allowedOrigin("https://demo.example:8443", url, policy("https://demo.example:8443")),
    ).toBe(true)
    expect(allowedOrigin("https://demo.example", url, policy("https://demo.example"))).toBe(true)
  })
  for (const other of [
    PAGES_ORIGIN,
    "http://172.20.10.3:4173",
    "http://172.20.10.2:4174",
    "https://172.20.10.2:4173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://172.20.10.2:4173/",
    "http://172.20.10.2:4173/path",
    "http://172.20.10.2:4173.evil.example",
    "null",
    "",
  ])
    test(`rejects mismatched request Origin: ${other || "(empty)"}`, () => {
      expect(allowedOrigin(other, url, policy())).toBe(false)
    })
  test("missing staging setting fails closed, including the Pages origin", () => {
    const env = policy()
    delete (env as { STAGING_TEST_ORIGIN?: string }).STAGING_TEST_ORIGIN
    expect(allowedOrigin(origin, url, env)).toBe(false)
    expect(allowedOrigin(PAGES_ORIGIN, url, env)).toBe(false)
  })
  for (const invalid of [
    "*",
    "http://*:4173",
    "http://172.20.10.0/24",
    "http://172.20.*.*:4173",
    "http://0.0.0.0:4173",
    "http://[::]:4173",
    "null",
    "",
    "not a URL",
    "http://host:4173/",
    "http://host:4173/path",
    "http://host:4173?x=1",
    "http://host:4173#x",
    "http://user:password@host:4173",
    "file://host",
    "ws://host:4173",
    "https://host:443",
    " https://host",
    "https://host ",
    "https://one.example,https://two.example",
  ])
    test(`invalid configured Origin fails closed: ${invalid || "(empty)"}`, () => {
      expect(allowedOrigin(invalid, url, policy(invalid))).toBe(false)
      expect(allowedOrigin(origin, url, policy(invalid))).toBe(false)
    })
  test("staging setting never changes Production or Local policy", () => {
    for (const environment of ["production", "local"]) {
      const env = { ...policy(), ENVIRONMENT: environment }
      expect(allowedOrigin(PAGES_ORIGIN, url, env)).toBe(true)
      expect(allowedOrigin(origin, url, env)).toBe(false)
      expect(allowedOrigin("http://localhost:4173", "http://localhost:8787/api/status", env)).toBe(
        environment === "local",
      )
      expect(allowedOrigin("http://localhost:4173", url, env)).toBe(false)
    }
  })
  test("HTTP success, public creation rejection and preflight reflect only the exact origin", async () => {
    const f = stagingFixture()
    const response = await f.request("/api/status", { headers: { Origin: origin } })
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe(origin)
    expect(response.headers.get("access-control-allow-credentials")).toBeNull()
    expect(
      (await f.request("/api/rooms", { method: "POST", headers: { Origin: origin } })).status,
    ).toBe(403)
    const preflight = await f.request("/api/status", {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin)
    expect(f.calls).toHaveLength(0)
  })
  test("forbidden HTTP and WebSocket Origins never touch a DO", async () => {
    const f = stagingFixture()
    for (const other of [PAGES_ORIGIN, "http://172.20.10.2:4174", "null"]) {
      for (const request of [
        ["/api/status", { headers: { Origin: other } }],
        ["/ws/4827", { headers: { Origin: other, Upgrade: "websocket" } }],
      ] as const) {
        const response = await f.request(request[0], request[1])
        expect(response.status).toBe(403)
        expect(response.headers.get("access-control-allow-origin")).toBeNull()
      }
    }
    expect(f.calls).toHaveLength(0)
  })
  test("even an allowed browser Origin cannot access management APIs with valid local test credentials", async () => {
    const f = stagingFixture()
    for (const endpoint of ["/admin/rooms", "/admin/control"]) {
      const response = await f.request(endpoint, {
        method: "POST",
        headers: { Origin: origin, Authorization: `Bearer ${f.secret}` },
        body: "{}",
      })
      expect(response.status).toBe(403)
      expect(response.headers.get("access-control-allow-origin")).toBeNull()
    }
    expect(f.calls).toHaveLength(0)
  })
  test("an existing room and trusted lease forwarding still work for the exact Origin", async () => {
    const f = stagingFixture()
    const created = await f.create()
    expect(created.status).toBe(200)
    const { code } = (await created.json()) as { code: string }
    const response = await f.request(`/ws/${code}`, {
      headers: { Origin: origin, Upgrade: "websocket", "X-Party-Room-Lease": "forged" },
    })
    expect(response.status).toBe(418)
    expect(f.calls).toContain(`/lookup/${code}`)
    expect(f.calls).toContain(`/ws/${code}`)
    await f.add(code, "first")
    await f.add(code, "second")
    await expect(f.add(code, "third")).rejects.toThrow("room_full")
  })
})
