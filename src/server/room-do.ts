/** Cloudflare adapter; the testable session retains the existing shared reducer. */
import { DurableObject } from "cloudflare:workers"
import { z } from "zod"
import { AuthenticatedRoomSession } from "./authenticated-session"
import { leaseSchema } from "./room-directory"
import type { RoomSocket } from "./room-session"
import {
  allowedOrigin,
  jsonError,
  type PolicyEnv,
  ROOM_CODE_PATTERN,
  roomLimits,
  servingEnabled,
} from "./server-policy"
import { controlSchema } from "./service-control"

export type Env = PolicyEnv & {
  readonly ROOMS: DurableObjectNamespace
  readonly DIRECTORY: DurableObjectNamespace
}

export class RoomDurableObject extends DurableObject<Env> {
  private readonly session: AuthenticatedRoomSession
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))
    this.session = new AuthenticatedRoomSession(
      {
        storage: ctx.storage,
        sockets: () => ctx.getWebSockets(),
        accept: (socket: RoomSocket) => ctx.acceptWebSocket(socket as WebSocket),
        release: async (lease) => {
          const response = await env.DIRECTORY.getByName("party-rush-room-directory-v1").fetch(
            new Request("https://directory/release", {
              method: "POST",
              body: JSON.stringify(lease),
            }),
          )
          if (!response.ok) throw new Error("directory release failed")
        },
        readControl: async () => {
          const response = await env.DIRECTORY.getByName("party-rush-room-directory-v1").fetch(
            new Request("https://directory/control"),
          )
          if (!response.ok) throw new Error("control state unavailable")
          return controlSchema.parse(await response.json())
        },
        chargeRuntime: async (lease, _now, load) => {
          const response = await env.DIRECTORY.getByName("party-rush-room-directory-v1").fetch(
            new Request("https://directory/runtime", {
              method: "POST",
              body: JSON.stringify({
                code: lease.code,
                token: lease.token,
                ...(load ?? { humans: 8, bots: true }),
              }),
            }),
          )
          if (!response.ok) throw new Error("Runtime budget unavailable")
          return z
            .object({ allowed: z.boolean(), untilMs: z.number(), resetsAtMs: z.number() })
            .parse(await response.json())
        },
      },
      env.ENVIRONMENT,
      roomLimits(env),
    )
    void ctx.blockConcurrencyWhile(() => this.session.load())
  }

  override fetch(request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const url = new URL(request.url)
      if (request.method === "POST" && url.pathname === "/control") {
        const parsed = z
          .object({ token: z.string(), control: controlSchema })
          .safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_control", "Invalid internal control")
        const applied = await this.session.applyControl(
          parsed.data.token,
          parsed.data.control,
          Date.now(),
        )
        return applied
          ? Response.json({ ok: true })
          : jsonError(409, "lease_conflict", "Room lease changed")
      }
      if (request.method === "POST" && url.pathname === "/initialize") {
        const parsed = leaseSchema.safeParse(await request.json())
        if (!parsed.success) return jsonError(400, "invalid_lease", "Invalid room lease")
        const seed = new Uint32Array(1)
        crypto.getRandomValues(seed)
        const initialized = await this.session.initialize(parsed.data, seed[0] ?? 0, Date.now())
        return initialized
          ? Response.json({ ok: true })
          : jsonError(409, "room_exists", "Room already reserved")
      }
      const code = url.pathname.split("/").at(-1) ?? ""
      if (!ROOM_CODE_PATTERN.test(code))
        return jsonError(400, "invalid_room_code", "Invalid room code")
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
        return jsonError(426, "upgrade_required", "Expected WebSocket")
      const origin = request.headers.get("Origin")
      if (url.search !== "")
        return jsonError(400, "query_forbidden", "WebSocket credentials belong in private messages")
      if (origin === null || !allowedOrigin(origin, request.url, this.env))
        return jsonError(403, "origin_forbidden", "WebSocket Origin is not allowed")
      if (!servingEnabled(this.env))
        return jsonError(503, "service_paused", "Multiplayer has not been enabled")
      const token = request.headers.get("X-Party-Room-Lease") ?? ""
      const pair = new WebSocketPair()
      const failure = await this.session.connect(pair[1], crypto.randomUUID(), token, Date.now())
      if (failure !== null) {
        const status =
          failure === "room_not_found" ? 404 : failure === "connection_limit" ? 429 : 409
        return jsonError(status, failure, failure)
      }
      return new Response(null, { status: 101, webSocket: pair[0] })
    })
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => this.session.message(ws, message, Date.now()))
  }
  override webSocketClose(
    ws: WebSocket,
    code: number,
    _reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.session.leave(ws, Date.now())
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code)
      else ws.close()
    })
  }
  override webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => this.session.leave(ws, Date.now()))
  }
  override alarm(): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => this.session.alarm(Date.now()))
  }
}
