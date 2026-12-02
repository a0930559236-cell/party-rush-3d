/** Opt-in CLI-only management. Secret authentication precedes body parsing and any DO access. */
import { Hono } from "hono"
import { z } from "zod"
import type { GateEnv } from "./app"
import { environmentSchema, hostProof, publicCreationSchema } from "./room-auth"
import { createManagedRoom } from "./room-creation"
import { creationCommandSchema, leaseSchema } from "./room-directory"
import { IngressLimiter, jsonError, roomLimits, servingEnabled } from "./server-policy"
import { controlCommandSchema, controlSchema } from "./service-control"

const receiptSchema = z.object({
  command: controlCommandSchema,
  control: controlSchema,
  pending: z.array(leaseSchema),
})
async function verifySecret(expected: Uint8Array, supplied: Uint8Array): Promise<boolean> {
  // Native HMAC verification avoids an early-return string comparison and needs no Node bindings.
  const algorithm = { name: "HMAC", hash: "SHA-256" }
  const challenge = new TextEncoder().encode("party-rush-admin-control-v1")
  const verifier = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(expected),
    algorithm,
    false,
    ["verify"],
  )
  const signer = await crypto.subtle.importKey("raw", new Uint8Array(supplied), algorithm, false, [
    "sign",
  ])
  const proof = await crypto.subtle.sign("HMAC", signer, challenge)
  return crypto.subtle.verify("HMAC", verifier, proof, challenge)
}
export function createAdminControl() {
  const adminControl = new Hono<{ Bindings: GateEnv }>()
  const roomIngress = new IngressLimiter()
  adminControl.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    if (c.req.header("Origin") !== undefined || new URL(c.req.url).search !== "")
      return jsonError(403, "admin_transport_forbidden", "Use the protected management client")
    if (c.env.ADMIN_CONTROL_ENABLED !== "true")
      return jsonError(503, "admin_disabled", "Management is disabled")
    const secret = c.env.ADMIN_API_TOKEN
    const authorization = c.req.header("Authorization") ?? ""
    const expected = new TextEncoder().encode(secret ?? "")
    const supplied = new TextEncoder().encode(
      authorization.startsWith("Bearer ") ? authorization.slice(7) : "",
    )
    if (
      expected.byteLength < 32 ||
      expected.byteLength > 512 ||
      supplied.byteLength !== expected.byteLength ||
      !(await verifySecret(expected, supplied))
    )
      return jsonError(401, "unauthorized", "Management authentication failed")
    return next()
  })
  adminControl.get("/control", async (c) => {
    const result = await c.env.DIRECTORY.getByName("party-rush-room-directory-v1").fetch(
      new Request("https://directory/control"),
    )
    if (!result.ok) return jsonError(503, "control_unavailable", "Control state is unavailable")
    return c.json(controlSchema.parse(await result.json()))
  })
  adminControl.get("/capacity", async (c) => {
    const result = await c.env.DIRECTORY.getByName("party-rush-room-directory-v1").fetch(
      new Request("https://directory/capacity"),
    )
    return result.ok
      ? Response.json(await result.json())
      : jsonError(503, "capacity_unavailable", "Capacity unavailable")
  })
  adminControl.post("/control", async (c) => {
    const raw = await c.req.text()
    if (new TextEncoder().encode(raw).byteLength > 2048)
      return jsonError(413, "control_too_large", "Control command is too large")
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      return jsonError(400, "invalid_control", "Invalid control command")
    }
    const parsed = controlCommandSchema.safeParse(data)
    if (!parsed.success) return jsonError(400, "invalid_control", "Invalid control command")
    const directory = c.env.DIRECTORY.getByName("party-rush-room-directory-v1")
    const committed = await directory.fetch(
      new Request("https://directory/control", {
        method: "POST",
        body: JSON.stringify(parsed.data),
      }),
    )
    if (!committed.ok) return committed
    const receipt = receiptSchema.parse(await committed.json())
    const failed: string[] = []
    for (const lease of receipt.pending) {
      try {
        const delivered = await c.env.ROOMS.getByName(lease.code).fetch(
          new Request("https://room/control", {
            method: "POST",
            body: JSON.stringify({ token: lease.token, control: receipt.control }),
          }),
        )
        if (!delivered.ok) throw new Error("delivery rejected")
        const acknowledged = await directory.fetch(
          new Request("https://directory/control/ack", {
            method: "POST",
            body: JSON.stringify({
              requestId: receipt.command.requestId,
              code: lease.code,
              token: lease.token,
            }),
          }),
        )
        if (!acknowledged.ok) throw new Error("acknowledgement rejected")
      } catch {
        failed.push(lease.code)
      }
    }
    if (failed.length > 0)
      return c.json(
        {
          error: {
            code: "control_delivery_incomplete",
            message: "Control saved; retry the same command to finish delivery",
          },
          requestId: receipt.command.requestId,
          control: receipt.control,
          pendingRooms: failed,
        },
        503,
      )
    return c.json({
      ok: true,
      requestId: receipt.command.requestId,
      control: receipt.control,
      pendingRooms: [],
    })
  })

  adminControl.post("/rooms", async (c) => {
    if (!servingEnabled(c.env))
      return jsonError(503, "service_paused", "Multiplayer has not been enabled")
    // Separate from control traffic: exhausting creation ingress must not block emergency shutdown.
    if (
      !roomIngress.allow(
        c.req.header("CF-Connecting-IP") ?? "local",
        Date.now(),
        roomLimits(c.env).ingressIpBurst,
      )
    )
      return jsonError(429, "rate_limited", "Too many management room requests")
    const raw = await c.req.text()
    if (new TextEncoder().encode(raw).byteLength > 256)
      return jsonError(413, "creation_too_large", "Creation command is too large")
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      return jsonError(400, "invalid_creation_request", "Invalid creation request")
    }
    const parsed = creationCommandSchema
      .omit({ ownerProof: true, environment: true })
      .extend({
        hostCredential: publicCreationSchema.shape.hostCredential,
      })
      .safeParse(data)
    if (!parsed.success)
      return jsonError(400, "invalid_creation_request", "Invalid creation request")
    const { hostCredential, ...command } = parsed.data
    const environment = environmentSchema.safeParse(c.env.ENVIRONMENT)
    if (!environment.success)
      return jsonError(503, "environment_invalid", "Room creation unavailable")
    return createManagedRoom(c.env, {
      ...command,
      ownerProof: await hostProof(hostCredential),
      environment: environment.data,
    })
  })
  return adminControl
}
