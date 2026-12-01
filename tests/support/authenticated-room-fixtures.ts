/** Synthetic in-memory capabilities; never print frames containing private session responses. */
import { AuthenticatedRoomSession } from "../../src/server/authenticated-session"
import { bindRoomOwner, createHostCredential, hostProof } from "../../src/server/room-auth"
import type { RoomLease } from "../../src/server/room-directory"
import type { RoomSocket } from "../../src/server/room-session"
import { roomLimits } from "../../src/server/server-policy"
import { INITIAL_CONTROL } from "../../src/server/service-control"
import type { PartyServerMessage } from "../../src/shared/party-protocol"
import { SUNRISE_SCRAMBLE } from "../../src/shared/sunrise-scramble"
import { MemoryStorage, TEST_LEASE, TEST_NOW } from "./server-fixtures"

export class PartySocket implements RoomSocket {
  readyState = 1
  attachment: unknown = null
  frames: PartyServerMessage[] = []
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value)
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment)
  }
  send(message: string): void {
    this.frames.push(JSON.parse(message) as PartyServerMessage)
  }
  close(): void {
    this.readyState = 3
  }
  last<T extends PartyServerMessage["type"]>(type: T): Extract<PartyServerMessage, { type: T }> {
    const result = this.frames.findLast((m) => m.type === type)
    if (result === undefined) throw new Error(`Missing frame type ${type}`)
    return result as Extract<PartyServerMessage, { type: T }>
  }
}
export async function authenticatedFixture(
  maxPlayers = 8,
  graceMs = 0,
  lifetimeMs = TEST_LEASE.expiresAtMs - TEST_NOW,
) {
  const storage = new MemoryStorage(),
    sockets: PartySocket[] = [],
    releases: RoomLease[] = []
  const hostCredential = createHostCredential(),
    instance = crypto.randomUUID()
  const owner = await bindRoomOwner(
    await hostProof(hostCredential),
    "local",
    instance,
    TEST_NOW + lifetimeMs,
  )
  const lease = {
    ...TEST_LEASE,
    token: crypto.randomUUID(),
    owner,
    graceMs,
    expiresAtMs: TEST_NOW + lifetimeMs,
  }
  let control = INITIAL_CONTROL
  const ports = {
    storage,
    sockets: () => sockets.filter((s) => s.readyState < 2),
    accept: (socket: RoomSocket) => {
      sockets.push(socket as PartySocket)
    },
    release: async (room: RoomLease) => {
      releases.push(room)
    },
    readControl: async () => control,
  }
  const limits = roomLimits({ ROOM_MAX_PLAYERS: String(maxPlayers) })
  let session = new AuthenticatedRoomSession(ports, "local", limits)
  await session.initialize(lease, 123, TEST_NOW)
  async function connect(now = TEST_NOW) {
    const socket = new PartySocket()
    const error = await session.connect(socket, crypto.randomUUID(), lease.token, now)
    if (error !== null) throw new Error(error)
    return socket
  }
  async function join(host = false, now = TEST_NOW) {
    const socket = await connect(now),
      challenge = socket.last("challenge")
    await session.message(
      socket,
      JSON.stringify({ ...auth(challenge), ...(host ? { hostCredential } : {}) }),
      now,
    )
    return socket
  }
  async function command(
    socket: PartySocket,
    payload: object,
    now = TEST_NOW,
    overrides: object = {},
  ) {
    const a = socket.deserializeAttachment() as { seq: number }
    const frame = socket.frames.at(-1) ?? socket.last("session")
    await session.message(
      socket,
      JSON.stringify({
        version: 2,
        roomInstanceId: instance,
        environment: "local",
        raceId: frame.raceId,
        hostVersion: frame.hostVersion,
        seq: a.seq + 1,
        payload,
        ...overrides,
      }),
      now,
    )
  }
  async function resume(old: PartySocket, now = TEST_NOW + 1000, overrides: object = {}) {
    const socket = await connect(now),
      challenge = socket.last("challenge")
    await session.message(
      socket,
      JSON.stringify({
        ...auth(challenge),
        resumeCredential: old.last("session").resumeCredential,
        ...overrides,
      }),
      now,
    )
    return socket
  }
  async function finish(socket: PartySocket, now: number, timeMs = 1000) {
    const point = SUNRISE_SCRAMBLE.finish.center
    await command(
      socket,
      { type: "state", p: [point.x, point.y, point.z], v: [0, 0, 0], yaw: 0, st: "idle", cp: 5 },
      now,
    )
    await command(socket, { type: "finish", timeMs }, now)
  }
  return {
    storage,
    sockets,
    releases,
    lease,
    ports,
    hostCredential,
    instance,
    limits,
    connect,
    join,
    command,
    resume,
    finish,
    get session() {
      return session
    },
    async recover(environment = "local") {
      session = new AuthenticatedRoomSession(ports, environment, limits)
      await session.load()
    },
    setControl(value: typeof control) {
      control = value
    },
  }
}
export function auth(challenge: PartyServerMessage) {
  return {
    type: "authenticate",
    version: 2,
    roomInstanceId: challenge.roomInstanceId,
    environment: challenge.environment,
    raceId: challenge.raceId,
    hostVersion: challenge.hostVersion,
    name: "SameName",
    colorIndex: 0,
  }
}
