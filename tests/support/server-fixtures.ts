/** In-memory Cloudflare ports with real serialization and explicit I/O counters. */

import type { RoomLease } from "../../src/server/room-directory"
import { RoomSession, type RoomSocket, type RoomStorage } from "../../src/server/room-session"
import { SERVER_LIMITS } from "../../src/server/server-policy"
import { INITIAL_CONTROL } from "../../src/server/service-control"
import { decodeServerMessage, type ServerMessage } from "../../src/shared/protocol"

export const TEST_NOW = Date.parse("2026-11-30T12:00:00Z")
export const TEST_LEASE: RoomLease = {
  code: "4827",
  token: "test-lease",
  createdAtMs: TEST_NOW,
  expiresAtMs: TEST_NOW + SERVER_LIMITS.roomLifetimeMs,
  graceMs: 0,
  control: INITIAL_CONTROL,
}
export class MemoryStorage implements RoomStorage {
  readonly values = new Map<string, unknown>()
  reads = 0
  writes = 0
  alarmWrites = 0
  deletes = 0
  alarm: number | null = null
  async get<T>(key: string): Promise<T | undefined> {
    this.reads += 1
    return structuredClone(this.values.get(key)) as T | undefined
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.writes += 1
    this.values.set(key, structuredClone(value))
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm
  }
  async setAlarm(atMs: number): Promise<void> {
    this.alarmWrites += 1
    this.alarm = atMs
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null
  }
  async deleteAll(): Promise<void> {
    this.deletes += 1
    this.values.clear()
    this.alarm = null
  }
}
export class TestSocket implements RoomSocket {
  readyState = 1
  attachment: unknown = null
  readonly frames: ServerMessage[] = []
  readonly closes: { code: number | undefined; reason: string | undefined }[] = []
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value)
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment)
  }
  send(message: string): void {
    this.frames.push(decodeServerMessage(message))
  }
  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closes.push({ code, reason })
  }
}
export function sessionFixture() {
  const storage = new MemoryStorage()
  const sockets: TestSocket[] = []
  const releases: RoomLease[] = []
  const ports = {
    storage,
    sockets: () => sockets,
    accept: (socket: RoomSocket) => {
      sockets.push(socket as TestSocket)
    },
    release: async (lease: RoomLease) => {
      releases.push(lease)
    },
  }
  const session = new RoomSession(ports)
  return { storage, sockets, releases, ports, session, recover: () => new RoomSession(ports) }
}
export async function addPlayer(
  session: RoomSession,
  id: string,
  nowMs = TEST_NOW,
): Promise<TestSocket> {
  const socket = new TestSocket()
  const failure = await session.connect(socket, id, TEST_LEASE.token, nowMs)
  if (failure !== null) throw new Error(failure)
  await session.message(
    socket,
    JSON.stringify({ type: "join", name: id, mode: "party", colorIndex: 0 }),
    nowMs,
  )
  return socket
}
export async function racingFixture() {
  const fixture = sessionFixture()
  await fixture.session.initialize(TEST_LEASE, 42, TEST_NOW)
  const host = await addPlayer(fixture.session, "host")
  const guest = await addPlayer(fixture.session, "guest")
  await fixture.session.message(host, JSON.stringify({ type: "ready", ready: true }), TEST_NOW)
  await fixture.session.message(guest, JSON.stringify({ type: "ready", ready: true }), TEST_NOW)
  await fixture.session.alarm(TEST_NOW + 3000)
  return { ...fixture, host, guest, start: TEST_NOW + 3000 }
}
