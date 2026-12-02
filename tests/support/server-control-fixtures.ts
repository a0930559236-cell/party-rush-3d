/** Real server logic with serialized in-memory DO transports and injectable failures. */
import { createApp, type GateEnv } from "../../src/server/app"
import { type PublicRoomOptions, publicDirectoryRequest } from "../../src/server/public-rooms"
import { createHostCredential } from "../../src/server/room-auth"
import {
  creationCommandSchema,
  leaseSchema,
  RoomDirectory,
  type RoomLease,
} from "../../src/server/room-directory"
import { RoomSession } from "../../src/server/room-session"
import { type LimitEnv, roomLimits } from "../../src/server/server-policy"
import {
  controlCommandSchema,
  INITIAL_CONTROL,
  type ServiceControl,
} from "../../src/server/service-control"
import { MemoryStorage, TEST_NOW, TestSocket } from "./server-fixtures"

export function controlFixture(limits: LimitEnv = {}, options: PublicRoomOptions = {}) {
  const directoryStorage = new MemoryStorage()
  const directory = new RoomDirectory(directoryStorage, roomLimits(limits))
  const calls: string[] = []
  const releases: string[] = []
  const rooms = new Map<
    string,
    { session: RoomSession; storage: MemoryStorage; sockets: TestSocket[]; lease: RoomLease }
  >()
  const failedDeliveries = new Set<string>()
  const secret = `local-test-only-${crypto.randomUUID()}`
  const managedCredentials = new Map<string, string>()
  let initialization: "ok" | "error" | "throw" = "ok"
  let cancellation: "ok" | "error" | "throw" = "ok"
  let initializeGate: Promise<void> | null = null
  let loseConfirmation = false
  let nowMs = TEST_NOW
  let queue = Promise.resolve()
  async function directoryFetch(request: Request): Promise<Response> {
    const task = queue.then(async () => {
      const path = new URL(request.url).pathname
      calls.push(path)
      const publicResult = await publicDirectoryRequest(directory, request, nowMs, env.ENVIRONMENT)
      if (publicResult !== null) return publicResult
      if (path === "/capacity") return Response.json(await directory.capacity(nowMs))
      if (path === "/reserve") {
        const result = await directory.reserve(
          nowMs,
          undefined,
          creationCommandSchema.parse(await request.json()),
        )
        return result.kind === "reserved"
          ? Response.json(result.lease)
          : Response.json(
              { error: { code: result.reason } },
              {
                status:
                  result.reason === "service_paused"
                    ? 503
                    : result.reason === "creation_request_expired"
                      ? 400
                      : result.reason.startsWith("creation_request_")
                        ? 409
                        : 429,
              },
            )
      }
      if (path.startsWith("/lookup/")) {
        const lease = await directory.lookup(path.slice(8), nowMs)
        return lease === null
          ? Response.json({ error: { code: "room_not_found" } }, { status: 404 })
          : Response.json(lease)
      }
      if (path === "/control" && request.method === "GET")
        return Response.json(await directory.control())
      if (path === "/control") {
        const result = await directory.updateControl(
          controlCommandSchema.parse(await request.json()),
          nowMs,
        )
        return result.kind === "accepted"
          ? Response.json(result.receipt)
          : Response.json({ error: { code: "control_conflict" } }, { status: 409 })
      }
      const data = (await request.json()) as { code: string; token: string; requestId?: string }
      if (path === "/control/ack") {
        await directory.acknowledge(data.requestId ?? "", data.code, data.token)
        return Response.json({ ok: true })
      }
      if (path === "/cancel") {
        if (cancellation === "throw") throw new Error("cancel transport failed")
        if (cancellation === "error") return new Response(null, { status: 503 })
        return new Response(null, {
          status: (await directory.cancel(data.code, data.token)) ? 200 : 409,
        })
      }
      if (path === "/confirm") {
        const confirmed = await directory.confirm(data.code, data.token)
        if (loseConfirmation) {
          loseConfirmation = false
          throw new Error("Synthetic lost confirmation response")
        }
        return new Response(null, { status: confirmed ? 200 : 409 })
      }
      if (path === "/release") {
        await directory.release(data.code, data.token)
        releases.push(data.code)
        return Response.json({ ok: true })
      }
      return new Response(null, { status: 404 })
    })
    queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }
  const env: { -readonly [K in keyof GateEnv]: GateEnv[K] } = {
    MULTIPLAYER_ENABLED: "true",
    ENVIRONMENT: "local",
    LOCAL_ORIGINS: "http://localhost:4173",
    ADMIN_CONTROL_ENABLED: "true",
    ADMIN_API_TOKEN: secret,
    ...limits,
    DIRECTORY: { getByName: () => ({ fetch: directoryFetch }) },
    ROOMS: {
      getByName: (code) => ({
        fetch: async (request) => {
          const path = new URL(request.url).pathname
          calls.push(path)
          if (path === "/initialize") {
            if (initializeGate !== null) await initializeGate
            if (initialization === "throw") throw new Error("init transport failed")
            if (initialization === "error") return new Response(null, { status: 409 })
            const lease = leaseSchema.parse(await request.json())
            const storage = new MemoryStorage(),
              sockets: TestSocket[] = []
            const session = new RoomSession(
              {
                storage,
                sockets: () => sockets,
                accept: (socket) => {
                  sockets.push(socket as TestSocket)
                },
                release: async (value) => {
                  await directoryFetch(
                    new Request("https://directory/release", {
                      method: "POST",
                      body: JSON.stringify(value),
                    }),
                  )
                },
                readControl: () => directory.control(),
              },
              roomLimits(env),
            )
            await session.initialize(lease, 42, nowMs)
            rooms.set(code, { session, storage, sockets, lease })
            return Response.json({ ok: true })
          }
          if (path === "/control") {
            if (failedDeliveries.has(code)) throw new Error("room delivery failed")
            const body = (await request.json()) as { token: string; control: ServiceControl }
            const room = rooms.get(code)
            return new Response(null, {
              status:
                room === undefined ||
                (await room.session.applyControl(body.token, body.control, nowMs))
                  ? 200
                  : 409,
            })
          }
          return new Response(null, { status: 418 })
        },
      }),
    },
  }
  const app = createApp({ ...options, now: options.now ?? (() => nowMs) })
  const request = (path: string, init: RequestInit = {}) =>
    app.fetch(new Request(`http://localhost:8787${path}`, init), env)
  return {
    app,
    env,
    directory,
    directoryStorage,
    rooms,
    calls,
    releases,
    failedDeliveries,
    secret,
    managedCredentials,
    request,
    setTime: (value: number) => {
      nowMs = value
    },
    failInitialization: (value: typeof initialization) => {
      initialization = value
    },
    failCancellation: (value: typeof cancellation) => {
      cancellation = value
    },
    gateInitialization: (gate: Promise<void>) => {
      initializeGate = gate
    },
    loseConfirmationOnce: () => {
      loseConfirmation = true
    },
    create: (command = { requestId: crypto.randomUUID(), issuedAtMs: nowMs }) => {
      const hostCredential = managedCredentials.get(command.requestId) ?? createHostCredential()
      managedCredentials.set(command.requestId, hostCredential)
      return request("/admin/rooms", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ ...command, hostCredential }),
      })
    },
    admin: (body: object) =>
      request("/admin/control", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
      }),
    async add(code: string, id: string) {
      const room = rooms.get(code)
      if (room === undefined) throw new Error("room missing")
      const socket = new TestSocket()
      const result = await room.session.connect(socket, id, room.lease.token, nowMs)
      if (result !== null) throw new Error(result)
      await room.session.message(
        socket,
        JSON.stringify({ type: "join", name: id, mode: "party", colorIndex: 0 }),
        nowMs,
      )
      return socket
    },
    control: INITIAL_CONTROL,
  }
}
