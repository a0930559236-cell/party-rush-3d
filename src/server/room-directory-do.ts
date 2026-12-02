import { DurableObject } from "cloudflare:workers"
import { z } from "zod"
import { publicDirectoryRequest } from "./public-rooms"
import { creationCommandSchema, RoomDirectory } from "./room-directory"
import { jsonError, type LimitEnv, roomLimits } from "./server-policy"
import { controlCommandSchema } from "./service-control"

const referenceSchema = z.object({ code: z.string(), token: z.string() })
export class RoomDirectoryDurableObject extends DurableObject<LimitEnv> {
  private readonly directory: RoomDirectory
  constructor(ctx: DurableObjectState, env: LimitEnv) {
    super(ctx, env)
    this.directory = new RoomDirectory(ctx.storage, roomLimits(env))
  }
  override fetch(request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const url = new URL(request.url)
      const publicResult = await publicDirectoryRequest(
        this.directory,
        request,
        Date.now(),
        this.env.ENVIRONMENT,
      )
      if (publicResult !== null) return publicResult
      if (request.method === "POST" && url.pathname === "/reserve") {
        const parsed = creationCommandSchema.safeParse(await request.json())
        if (!parsed.success)
          return jsonError(400, "invalid_creation_request", "Invalid creation request")
        const result = await this.directory.reserve(Date.now(), undefined, parsed.data)
        return result.kind === "reserved"
          ? Response.json(result.lease)
          : jsonError(
              result.reason === "service_paused"
                ? 503
                : result.reason === "creation_request_expired"
                  ? 400
                  : result.reason.startsWith("creation_request_")
                    ? 409
                    : 429,
              result.reason,
              "Room creation is currently unavailable",
            )
      }
      if (request.method === "GET" && url.pathname.startsWith("/lookup/")) {
        const lease = await this.directory.lookup(url.pathname.slice(8), Date.now())
        return lease === null
          ? jsonError(404, "room_not_found", "Room not found or expired")
          : Response.json(lease)
      }
      if (request.method === "GET" && url.pathname === "/control")
        return Response.json(await this.directory.control())
      if (request.method === "GET" && url.pathname === "/capacity")
        return Response.json(await this.directory.capacity(Date.now()))
      if (request.method === "POST" && url.pathname === "/runtime") {
        const parsed = referenceSchema
          .extend({ humans: z.number().int().min(1).max(8), bots: z.boolean() })
          .safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_reference", "Invalid room reference")
        return Response.json(
          await this.directory.chargeRuntime(
            parsed.data.code,
            parsed.data.token,
            Date.now(),
            parsed.data,
          ),
        )
      }
      if (request.method === "POST" && url.pathname === "/control") {
        const parsed = controlCommandSchema.safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_control", "Invalid control command")
        const result = await this.directory.updateControl(parsed.data, Date.now())
        return result.kind === "accepted"
          ? Response.json(result.receipt)
          : jsonError(409, "control_conflict", "Control version or request ID conflict")
      }
      if (request.method === "POST" && url.pathname === "/control/ack") {
        const parsed = referenceSchema
          .extend({ requestId: z.string() })
          .safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_ack", "Invalid acknowledgement")
        await this.directory.acknowledge(parsed.data.requestId, parsed.data.code, parsed.data.token)
        return Response.json({ ok: true })
      }
      if (request.method === "POST" && ["/release", "/cancel", "/confirm"].includes(url.pathname)) {
        const parsed = referenceSchema.safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_reference", "Invalid room reference")
        const { code, token } = parsed.data
        if (url.pathname === "/confirm")
          return (await this.directory.confirm(code, token))
            ? Response.json({ ok: true })
            : jsonError(409, "reservation_conflict", "Reservation is no longer available")
        if (url.pathname === "/cancel")
          return (await this.directory.cancel(code, token))
            ? Response.json({ ok: true })
            : jsonError(
                409,
                "reservation_conflict",
                "Cannot cancel a confirmed or different reservation",
              )
        await this.directory.release(code, token)
        return Response.json({ ok: true })
      }
      return jsonError(404, "not_found", "Unknown directory operation")
    })
  }
}
