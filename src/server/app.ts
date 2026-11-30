/** API-only Worker. Static game assets continue to belong to GitHub Pages. */
import { Hono } from "hono"
import { PROTOCOL_VERSION } from "../shared/protocol"
import { adminControl } from "./admin-control"
import { leaseSchema } from "./room-directory"
import {
  allowedOrigin,
  IngressLimiter,
  jsonError,
  type PolicyEnv,
  ROOM_CODE_PATTERN,
  roomLimits,
  servingEnabled,
} from "./server-policy"

type Namespace = { getByName(name: string): { fetch(request: Request): Promise<Response> } }
export type GateEnv = PolicyEnv & { readonly ROOMS: Namespace; readonly DIRECTORY: Namespace }

/** Factory isolates ingress counters in tests; these are not an account-wide budget. */
export function createApp() {
  const app = new Hono<{ Bindings: GateEnv }>()
  const ingress = new IngressLimiter()
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/admin/")) {
      await next()
      c.header("Cache-Control", "no-store")
      return c.res
    }
    const origin = c.req.header("Origin")
    if (origin !== undefined && !allowedOrigin(origin, c.req.url, c.env)) {
      return jsonError(403, "origin_forbidden", "Origin is not allowed")
    }
    await next()
    if (origin !== undefined) {
      c.header("Access-Control-Allow-Origin", origin)
      c.header("Vary", "Origin")
    }
    c.header("Cache-Control", "no-store")
    return c.res
  })
  app.onError((_error, c) =>
    c.json({ error: { code: "server_error", message: "Server request failed" } }, 500),
  )
  app.route("/admin", adminControl)

  for (const [path, method] of [
    ["/api/rooms", "POST"],
    ["/api/status", "GET"],
  ] as const) {
    app.options(path, (c) => {
      const origin = c.req.header("Origin")
      const requested = c.req.header("Access-Control-Request-Method")
      const headers = (c.req.header("Access-Control-Request-Headers") ?? "")
        .toLowerCase()
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
      if (
        origin === undefined ||
        requested !== method ||
        headers.some((value) => value !== "content-type")
      ) {
        return jsonError(403, "preflight_forbidden", "Preflight method or headers not allowed")
      }
      c.header("Access-Control-Allow-Methods", `${method}, OPTIONS`)
      c.header("Access-Control-Allow-Headers", "Content-Type")
      c.header("Access-Control-Max-Age", "600")
      return c.body(null, 204)
    })
  }
  app.get("/api/health", (c) => c.json({ ok: true, version: PROTOCOL_VERSION }))
  app.get("/api/status", (c) => c.json({ paused: !servingEnabled(c.env), resetsAt: null }))

  app.use("/api/rooms", async (c, next) => {
    if (c.req.method !== "POST") return next()
    if (c.req.header("Origin") === undefined)
      return jsonError(403, "origin_required", "Origin is required")
    if (!servingEnabled(c.env))
      return jsonError(503, "service_paused", "Multiplayer has not been enabled")
    if (
      !ingress.allow(
        c.req.header("CF-Connecting-IP") ?? "local",
        Date.now(),
        roomLimits(c.env).ingressIpBurst,
      )
    ) {
      return jsonError(429, "rate_limited", "Too many room requests")
    }
    return next()
  })
  app.post("/api/rooms", async (c) => {
    const directory = c.env.DIRECTORY.getByName("party-rush-room-directory-v1")
    const reserved = await directory.fetch(
      new Request("https://directory/reserve", { method: "POST" }),
    )
    if (!reserved.ok) return reserved
    const lease = leaseSchema.parse(await reserved.json())
    try {
      const initialized = await c.env.ROOMS.getByName(lease.code).fetch(
        new Request("https://room/initialize", { method: "POST", body: JSON.stringify(lease) }),
      )
      if (!initialized.ok) throw new Error("initialization rejected")
      const confirmed = await directory.fetch(
        new Request("https://directory/confirm", {
          method: "POST",
          body: JSON.stringify(lease),
        }),
      )
      if (!confirmed.ok) throw new Error("confirmation rejected")
    } catch {
      try {
        const cancelled = await directory.fetch(
          new Request("https://directory/cancel", {
            method: "POST",
            body: JSON.stringify(lease),
          }),
        )
        if (cancelled.ok)
          return jsonError(
            503,
            "room_unavailable",
            "Room initialization failed; reservation cancelled",
          )
      } catch {
        // Report incomplete compensation; no token or internal exception is returned.
      }
      return jsonError(
        503,
        "reservation_cleanup_failed",
        "Room initialization and reservation cleanup did not complete",
      )
    }
    return c.json({ code: lease.code })
  })
  app.get("/ws/:code", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
      return jsonError(426, "upgrade_required", "Expected a WebSocket upgrade request")
    const code = c.req.param("code")
    if (!ROOM_CODE_PATTERN.test(code))
      return jsonError(
        400,
        "invalid_room_code",
        "Room code must be 4 uppercase letters (no I or O)",
      )
    if (c.req.header("Origin") === undefined)
      return jsonError(403, "origin_required", "WebSocket Origin is required")
    if (!servingEnabled(c.env))
      return jsonError(503, "service_paused", "Multiplayer has not been enabled")
    if (
      !ingress.allow(
        c.req.header("CF-Connecting-IP") ?? "local",
        Date.now(),
        roomLimits(c.env).ingressIpBurst,
      )
    )
      return jsonError(429, "rate_limited", "Too many connection attempts")
    const found = await c.env.DIRECTORY.getByName("party-rush-room-directory-v1").fetch(
      new Request(`https://directory/lookup/${code}`),
    )
    if (!found.ok) return found
    const lease = leaseSchema.parse(await found.json())
    const forwarded = new Request(c.req.raw)
    // Never trust a lease header supplied by an external client.
    forwarded.headers.set("X-Party-Room-Lease", lease.token)
    return c.env.ROOMS.getByName(code).fetch(forwarded)
  })
  app.notFound(() => jsonError(404, "not_found", "This Worker serves multiplayer APIs only"))
  return app
}
export const app = createApp()
