/** Public creation is opt-in, verified and separate from administrator authentication. */
import { Hono } from "hono"
import { z } from "zod"
import type { GateEnv } from "./app"
import {
  digest,
  hostProof,
  PUBLIC_REQUEST_MS,
  publicBinding,
  publicClaimSchema,
  publicCreationSchema,
  publicReferenceSchema,
} from "./room-auth"
import { initializeReservedRoom } from "./room-creation"
import { leaseSchema, type RoomDirectory, type RoomLease } from "./room-directory"
import {
  allowedOrigin,
  IngressLimiter,
  jsonError,
  roomLimits,
  servingEnabled,
} from "./server-policy"
import { type SiteverifyFetcher, turnstileConfig, verifyTurnstile } from "./turnstile"

export type PublicRoomOptions = {
  readonly siteverifyFetch?: SiteverifyFetcher
  readonly now?: () => number
}
export function publicFailure(reason: string, nowMs = Date.now(), environment = "local"): Response {
  const status =
    reason === "service_paused" || reason === "creation_identity_unavailable"
      ? 503
      : reason === "creation_request_expired"
        ? 400
        : reason.startsWith("creation_request_") || reason === "turnstile_replayed"
          ? 409
          : 429
  const resetsAtMs = [
    "daily_rooms",
    "daily_attempts",
    "public_verification_limit",
    "runtime_budget_exhausted",
  ].includes(reason)
    ? (Math.floor(nowMs / 86400000) + 1) * 86400000
    : undefined
  return Response.json(
    {
      error: {
        code: reason,
        message: "Public room creation is unavailable",
        environment,
        ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
      },
    },
    {
      status,
      headers:
        resetsAtMs === undefined
          ? {}
          : { "Retry-After": String(Math.ceil((resetsAtMs - nowMs) / 1000)) },
    },
  )
}

/** Only reached through the private DIRECTORY binding, never routed by the public Worker. */
export async function publicDirectoryRequest(
  directory: RoomDirectory,
  request: Request,
  nowMs: number,
  environment = "local",
): Promise<Response | null> {
  const path = new URL(request.url).pathname
  if (!["/public/claim", "/public/reserve", "/public/reject"].includes(path)) return null
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "POST required")
  if (path === "/public/claim") {
    const parsed = publicClaimSchema.safeParse(await request.json())
    if (!parsed.success) return jsonError(400, "invalid_public_claim", "Invalid internal claim")
    const result = await directory.claimPublic(parsed.data, nowMs)
    return result.kind === "limited"
      ? publicFailure(result.reason, nowMs, environment)
      : Response.json(result)
  }
  const parsed = publicReferenceSchema.safeParse(await request.json())
  if (!parsed.success)
    return jsonError(400, "invalid_public_reference", "Invalid internal reference")
  if (path === "/public/reject")
    return (await directory.rejectPublic(parsed.data))
      ? Response.json({ ok: true })
      : jsonError(409, "claim_conflict", "Claim unavailable")
  const result = await directory.reservePublic(parsed.data, nowMs)
  return result.kind === "limited"
    ? publicFailure(result.reason, nowMs, environment)
    : Response.json(result)
}

const claimResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("verify"), claimId: z.uuid() }),
  z.object({ kind: z.literal("pending") }),
  z.object({ kind: z.literal("complete"), lease: leaseSchema }),
])
const reserveResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pending") }),
  z.object({ kind: z.literal("reserved"), lease: leaseSchema }),
])
function created(lease: RoomLease): Response {
  if (lease.owner === undefined)
    return jsonError(503, "owner_binding_missing", "Public room creation is unavailable")
  return Response.json({
    code: lease.code,
    roomInstanceId: lease.owner.roomInstanceId,
    environment: lease.owner.environment,
    expiresAtMs: lease.owner.expiresAtMs,
  })
}
function pending(): Response {
  return Response.json({ status: "pending" }, { status: 202, headers: { "Retry-After": "1" } })
}
async function boundedBody(request: Request): Promise<string | null> {
  if (request.body === null) return ""
  const reader = request.body.getReader(),
    decoder = new TextDecoder()
  let text = "",
    bytes = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > 4096) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(part.value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

export function createPublicRooms(options: PublicRoomOptions = {}) {
  const router = new Hono<{ Bindings: GateEnv }>()
  const ingress = new IngressLimiter(),
    clock = options.now ?? Date.now
  router.post("/api/rooms", async (c) => {
    if (c.env.PUBLIC_ROOM_CREATION_ENABLED !== "true")
      return jsonError(403, "host_creation_required", "Public room creation is disabled")
    if (!servingEnabled(c.env)) return jsonError(503, "service_paused", "Multiplayer is disabled")
    const origin = c.req.header("Origin")
    if (
      origin === undefined ||
      !allowedOrigin(origin, c.req.url, c.env) ||
      (c.env.ENVIRONMENT !== "local" && new URL(c.req.url).protocol !== "https:") ||
      c.req.header("Authorization") !== undefined ||
      new URL(c.req.url).search !== ""
    )
      return jsonError(403, "public_transport_forbidden", "Use the approved public client")
    const config = turnstileConfig(c.env, origin)
    if (config === null)
      return jsonError(503, "public_creation_not_configured", "Verification is not configured")
    if (
      !ingress.allow(
        c.req.header("CF-Connecting-IP") ?? "local",
        clock(),
        roomLimits(c.env).ingressIpBurst,
      )
    )
      return jsonError(429, "rate_limited", "Too many creation requests")
    if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return jsonError(415, "json_required", "JSON required")
    const text = await boundedBody(c.req.raw)
    if (text === null) return jsonError(413, "creation_too_large", "Creation request is too large")
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return jsonError(400, "invalid_public_creation", "Invalid creation request")
    }
    const parsed = publicCreationSchema.safeParse(raw)
    if (!parsed.success)
      return jsonError(400, "invalid_public_creation", "Invalid creation request")
    const body = parsed.data,
      nowMs = clock()
    if (roomLimits(c.env).creationIpBurst > 0 && c.req.header("CF-Connecting-IP") === undefined)
      return publicFailure("creation_identity_unavailable", nowMs, c.env.ENVIRONMENT)
    if (body.issuedAtMs > nowMs + 5000 || nowMs - body.issuedAtMs > PUBLIC_REQUEST_MS)
      return publicFailure("creation_request_expired")
    if (body.hostCredential === c.env.ADMIN_API_TOKEN || body.hostCredential === config.secret)
      return jsonError(403, "invalid_host_credential", "Use an independent room capability")
    const credentialHash = await hostProof(body.hostCredential)
    const binding = await publicBinding(body, config.environment, origin, credentialHash)
    const claim = {
      requestId: body.requestId,
      issuedAtMs: body.issuedAtMs,
      credentialHash,
      binding,
      environment: config.environment,
      origin,
      hostname: config.hostname,
      turnstileHash: await digest(body.turnstileToken),
      matchSettings: body.matchSettings,
      ...(roomLimits(c.env).creationIpBurst > 0
        ? {
            sourceHash: await digest(
              JSON.stringify([
                "party-create-ip-v1",
                config.secret,
                new Date(nowMs).toISOString().slice(0, 10),
                c.req.header("CF-Connecting-IP") ?? "unknown",
              ]),
            ),
          }
        : {}),
    }
    const directory = c.env.DIRECTORY.getByName("party-rush-room-directory-v1")
    const call = (path: string, data: unknown) =>
      directory.fetch(
        new Request(`https://directory/public/${path}`, {
          method: "POST",
          body: JSON.stringify(data),
        }),
      )
    try {
      const claimed = await call("claim", claim)
      if (!claimed.ok) return claimed
      const result = claimResultSchema.parse(await claimed.json())
      if (result.kind === "pending") return pending()
      if (result.kind === "complete") return created(result.lease)
      const reference = { requestId: body.requestId, claimId: result.claimId }
      const verification = await verifyTurnstile(
        config,
        body.turnstileToken,
        binding,
        result.claimId,
        clock,
        options.siteverifyFetch,
        c.req.header("CF-Connecting-IP"),
      )
      if (verification !== "verified") {
        await call("reject", reference)
        return jsonError(
          verification === "turnstile_unavailable" ? 503 : 403,
          verification,
          "Human verification failed; obtain a fresh challenge",
        )
      }
      const reserved = await call("reserve", reference)
      if (!reserved.ok) {
        await call("reject", reference)
        return reserved
      }
      const reservation = reserveResultSchema.parse(await reserved.json())
      if (reservation.kind === "pending") return pending()
      const initialized = await initializeReservedRoom(c.env, reservation.lease)
      return initialized.ok ? created(reservation.lease) : initialized
    } catch {
      // A persisted claim fences retries; abandoned initialization is cancelled on its next retry.
      return jsonError(
        503,
        "public_creation_unavailable",
        "Room creation could not complete safely",
      )
    }
  })
  return router
}
