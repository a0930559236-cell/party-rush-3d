import { describe, expect, test } from "bun:test"
import { createApp, type GateEnv } from "../src/server/app"
import { createHostCredential } from "../src/server/room-auth"
import { PAGES_ORIGIN } from "../src/server/server-policy"
import { TEST_LEASE } from "./support/server-fixtures"

function fixture(
  options: {
    enabled?: boolean
    missing?: boolean
    limited?: boolean
    broken?: boolean
    initializationFails?: boolean
  } = {},
) {
  const calls: { path: string; token: string | null }[] = []
  const secret = crypto.randomUUID() + crypto.randomUUID()
  const env: GateEnv = {
    ADMIN_CONTROL_ENABLED: "true",
    ADMIN_API_TOKEN: secret,
    MULTIPLAYER_ENABLED: options.enabled === false ? "false" : "true",
    ENVIRONMENT: "local",
    LOCAL_ORIGINS: "http://localhost:4173,http://127.0.0.1:4173",
    DIRECTORY: {
      getByName: () => ({
        fetch: async (request) => {
          calls.push({ path: new URL(request.url).pathname, token: null })
          if (options.broken) throw new Error("internal detail must not leak")
          if (options.limited)
            return Response.json({ error: { code: "daily_rooms" } }, { status: 429 })
          if (options.missing)
            return Response.json({ error: { code: "room_not_found" } }, { status: 404 })
          return Response.json(TEST_LEASE)
        },
      }),
    },
    ROOMS: {
      getByName: () => ({
        fetch: async (request) => {
          const path = new URL(request.url).pathname
          calls.push({ path, token: request.headers.get("X-Party-Room-Lease") })
          return path === "/initialize"
            ? new Response("initialized", { status: options.initializationFails ? 409 : 200 })
            : new Response("forwarded", { status: 418 })
        },
      }),
    },
  }
  const app = createApp()
  return {
    calls,
    env,
    create: () =>
      app.fetch(
        new Request("http://localhost:8787/admin/rooms", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
          body: JSON.stringify({
            requestId: crypto.randomUUID(),
            issuedAtMs: Date.now(),
            hostCredential: createHostCredential(),
          }),
        }),
        env,
      ),
    call: (path: string, init: RequestInit = {}, base = "http://localhost:8787") =>
      app.fetch(new Request(base + path, init), env),
  }
}
const origin = { Origin: PAGES_ORIGIN }
const upgrade = { ...origin, Upgrade: "websocket" }

describe("independent API characterization", () => {
  test("GET /api/health answers 200 with the existing protocol version", async () => {
    const f = fixture({ enabled: false })
    const response = await f.call("/api/health")
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, version: 3 })
    expect(f.calls).toHaveLength(0)
  })
  test("authenticated POST /admin/rooms reserves and initializes before returning a four-letter code", async () => {
    const f = fixture()
    const response = await f.create()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ code: TEST_LEASE.code })
    expect(f.calls.map((c) => c.path)).toEqual(["/reserve", "/initialize", "/confirm"])
  })
  test("GET /api/status reports unpaused with no-store", async () => {
    const f = fixture()
    const response = await f.call("/api/status", { headers: origin })
    expect(await response.json()).toEqual({ paused: false, resetsAt: null })
    expect(response.headers.get("cache-control")).toBe("no-store")
  })
  test("unknown paths return JSON 404 without an ASSETS binding", async () => {
    const response = await fixture().call("/some/page", { headers: origin })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } })
  })
  test("WebSocket without upgrade answers 426", async () => {
    expect((await fixture().call("/ws/4827", { headers: origin })).status).toBe(426)
  })
  test("WebSocket query parameters cannot carry credentials or reach a room", async () => {
    const f = fixture()
    expect((await f.call("/ws/4827?unsupported=1", { headers: upgrade })).status).toBe(400)
    expect(f.calls).toHaveLength(0)
  })
  test("invalid room code answers 400 before accessing a namespace", async () => {
    const f = fixture()
    expect((await f.call("/ws/bad!!", { headers: upgrade })).status).toBe(400)
    expect(f.calls).toHaveLength(0)
  })
  test("existing-room upgrades are forwarded using the directory's trusted lease", async () => {
    const f = fixture()
    const response = await f.call("/ws/4827", {
      headers: { ...upgrade, "X-Party-Room-Lease": "forged" },
    })
    expect(response.status).toBe(418)
    expect(await response.text()).toBe("forwarded")
    expect(f.calls).toEqual([
      { path: "/lookup/4827", token: null },
      { path: "/ws/4827", token: TEST_LEASE.token },
    ])
  })
  test("a nonexistent room returns 404 without touching ROOMS", async () => {
    const f = fixture({ missing: true })
    expect((await f.call("/ws/4827", { headers: upgrade })).status).toBe(404)
    expect(f.calls.map((c) => c.path)).toEqual(["/lookup/4827"])
  })
  test("daily admission limits remain visible as 429", async () => {
    const response = await fixture({ limited: true }).create()
    expect(response.status).toBe(429)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
  })
  test("failed initialization releases the slot without leaking a reserved token", async () => {
    const f = fixture({ initializationFails: true })
    const response = await f.create()
    expect(response.status).toBe(503)
    expect(f.calls.map((c) => c.path)).toEqual(["/reserve", "/initialize", "/cancel"])
    expect(await response.text()).not.toContain(TEST_LEASE.token)
  })
})

describe("explicit enable switch replaces the unused account-wide KV cron gate", () => {
  test("disabled creation answers 503 before any directory or room I/O", async () => {
    const f = fixture({ enabled: false })
    const response = await f.create()
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: "service_paused" } })
    expect(f.calls).toHaveLength(0)
  })
  test("disabled valid upgrades answer 503", async () => {
    const f = fixture({ enabled: false })
    expect((await f.call("/ws/4827", { headers: upgrade })).status).toBe(503)
    expect(f.calls).toHaveLength(0)
  })
  test("upgrade and room format validation still precede the disabled gate", async () => {
    const f = fixture({ enabled: false })
    expect((await f.call("/ws/4827", { headers: origin })).status).toBe(426)
    expect((await f.call("/ws/bad!!", { headers: upgrade })).status).toBe(400)
  })
  test("disabled status is readable and health is never paused", async () => {
    const f = fixture({ enabled: false })
    expect(await (await f.call("/api/status")).json()).toEqual({ paused: true, resetsAt: null })
    expect((await f.call("/api/health")).status).toBe(200)
  })
})

describe("CORS and independent WebSocket origin validation", () => {
  for (const path of ["/api/status", "/api/rooms", "/missing"] as const) {
    test(`allowed origin is reflected on ${path} success or error`, async () => {
      const response = await fixture().call(path, {
        method: path === "/api/rooms" ? "POST" : "GET",
        headers: origin,
      })
      expect(response.headers.get("access-control-allow-origin")).toBe(PAGES_ORIGIN)
      expect(response.headers.get("vary")).toContain("Origin")
      expect(response.headers.get("access-control-allow-credentials")).toBeNull()
    })
    test(`forbidden origin is rejected on ${path}`, async () => {
      const f = fixture()
      const response = await f.call(path, {
        method: path === "/api/rooms" ? "POST" : "GET",
        headers: { Origin: "https://evil.example" },
      })
      expect(response.status).toBe(403)
      expect(response.headers.get("access-control-allow-origin")).toBeNull()
      expect(f.calls).toHaveLength(0)
    })
  }
  for (const [path, method] of [
    ["/api/rooms", "POST"],
    ["/api/status", "GET"],
  ] as const) {
    test(`OPTIONS ${path} supports only its intended method and Content-Type`, async () => {
      const f = fixture({ enabled: false })
      const response = await f.call(path, {
        method: "OPTIONS",
        headers: {
          ...origin,
          "Access-Control-Request-Method": method,
          "Access-Control-Request-Headers": "content-type",
        },
      })
      expect(response.status).toBe(204)
      expect(response.headers.get("access-control-allow-methods")).toBe(`${method}, OPTIONS`)
      expect(response.headers.get("access-control-allow-origin")).toBe(PAGES_ORIGIN)
      expect(f.calls).toHaveLength(0)
    })
    test(`OPTIONS ${path} rejects disallowed origin, method, header and missing origin`, async () => {
      for (const headers of [
        { Origin: "null", "Access-Control-Request-Method": method },
        { ...origin, "Access-Control-Request-Method": "DELETE" },
        {
          ...origin,
          "Access-Control-Request-Method": method,
          "Access-Control-Request-Headers": "authorization",
        },
        { "Access-Control-Request-Method": method },
      ]) {
        expect((await fixture().call(path, { method: "OPTIONS", headers })).status).toBe(403)
      }
    })
  }
  test("server errors carry allowed CORS headers without internal details", async () => {
    const response = await fixture({ broken: true }).call("/ws/4827", { headers: upgrade })
    expect(response.status).toBe(500)
    expect(response.headers.get("access-control-allow-origin")).toBe(PAGES_ORIGIN)
    expect(await response.text()).not.toContain("internal detail")
  })
  test("localhost is allowed only by exact origin in local loopback mode", async () => {
    const f = fixture()
    expect(
      (await f.call("/api/status", { headers: { Origin: "http://localhost:4173" } })).status,
    ).toBe(200)
    expect(
      (await f.call("/api/status", { headers: { Origin: "http://localhost:9999" } })).status,
    ).toBe(403)
    expect(
      (
        await f.call(
          "/api/status",
          { headers: { Origin: "http://localhost:4173" } },
          "https://party.example.workers.dev",
        )
      ).status,
    ).toBe(403)
    const production = { ...f.env, ENVIRONMENT: "production" }
    const app = createApp()
    expect(
      (
        await app.fetch(
          new Request("http://localhost:8787/api/status", {
            headers: { Origin: "http://localhost:4173" },
          }),
          production,
        )
      ).status,
    ).toBe(403)
  })
  test("missing and forbidden WebSocket origins are rejected separately from CORS", async () => {
    const f = fixture()
    expect((await f.call("/ws/4827", { headers: { Upgrade: "websocket" } })).status).toBe(403)
    expect(
      (
        await f.call("/ws/4827", {
          headers: { Upgrade: "websocket", Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403)
    expect(f.calls).toHaveLength(0)
  })
  test("mutating HTTP requests also require an Origin, without pretending it is authentication", async () => {
    const f = fixture()
    expect((await f.call("/api/rooms", { method: "POST" })).status).toBe(403)
    expect(f.calls).toHaveLength(0)
  })
  test("public creation is rejected repeatedly even with a forged allowed Origin", async () => {
    const f = fixture()
    for (let i = 0; i < 10; i += 1)
      expect((await f.call("/api/rooms", { method: "POST", headers: origin })).status).toBe(403)
    const previous = f.calls.length
    expect((await f.call("/api/rooms", { method: "POST", headers: origin })).status).toBe(403)
    expect(f.calls).toHaveLength(previous)
  })
})
