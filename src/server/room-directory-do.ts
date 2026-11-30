import { DurableObject } from "cloudflare:workers"
import { z } from "zod"
import { RoomDirectory } from "./room-directory"
import { jsonError } from "./server-policy"

const releaseSchema = z.object({ code: z.string(), token: z.string() })
export class RoomDirectoryDurableObject extends DurableObject {
  private readonly directory: RoomDirectory
  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    this.directory = new RoomDirectory(ctx.storage)
  }
  override fetch(request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const url = new URL(request.url)
      if (request.method === "POST" && url.pathname === "/reserve") {
        const result = await this.directory.reserve(Date.now())
        return result.kind === "reserved"
          ? Response.json(result.lease)
          : jsonError(429, result.reason, "Room creation limit reached; retry later")
      }
      if (request.method === "GET" && url.pathname.startsWith("/lookup/")) {
        const lease = await this.directory.lookup(url.pathname.slice(8), Date.now())
        return lease === null
          ? jsonError(404, "room_not_found", "Room not found or expired")
          : Response.json(lease)
      }
      if (request.method === "POST" && url.pathname === "/release") {
        const parsed = releaseSchema.safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_release", "Invalid room release")
        await this.directory.release(parsed.data.code, parsed.data.token)
        return Response.json({ ok: true })
      }
      return jsonError(404, "not_found", "Unknown directory operation")
    })
  }
}
