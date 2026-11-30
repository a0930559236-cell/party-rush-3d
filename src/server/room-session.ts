/**
 * Server transport state around the unchanged shared reducer.
 * Structural state lives in SQLite. Live positions, last-seen times and rate
 * counters live in hibernatable socket attachments, never in per-frame DB writes.
 */
import { z } from "zod"
import { NET } from "../shared/constants"
import { RUNNER_COLORS } from "../shared/course-palette"
import {
  type ClientMessage,
  decodeClientMessage,
  encodeServerMessage,
  ProtocolError,
} from "../shared/protocol"
import {
  createRoom,
  type RemoteRunnerState,
  type RoomAction,
  type RoomEffect,
  type RoomState,
  reduceRoom,
} from "../shared/room"
import { phaseMessage, rosterMessage } from "../shared/room-messages"
import { asPlayerId, asRoomCode, assertNever, RUNNER_STATES } from "../shared/types"
import type { RecordStorage, RoomLease } from "./room-directory"
import { SERVER_LIMITS, takeToken } from "./server-policy"

const bucketSchema = z.object({ tokens: z.number(), atMs: z.number() })
const vector = z.tuple([z.number(), z.number(), z.number()])
const attachmentSchema = z.object({
  v: z.literal(1),
  playerId: z.string().min(1),
  token: z.string(),
  joined: z.boolean(),
  closed: z.boolean(),
  openedAtMs: z.number(),
  lastSeenMs: z.number(),
  round: z.number(),
  received: z.number(),
  stateBucket: bucketSchema,
  controlBucket: bucketSchema,
  state: z
    .object({
      id: z.string().transform(asPlayerId),
      p: vector,
      v: vector,
      yaw: z.number(),
      st: z.enum(RUNNER_STATES),
      cp: z.number(),
    })
    .nullable(),
})
export type Attachment = Omit<z.infer<typeof attachmentSchema>, "state"> & {
  readonly state: RemoteRunnerState | null
}
export interface RoomSocket {
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
  send(message: string): void
  close(code?: number, reason?: string): void
}
export interface RoomStorage extends RecordStorage {
  getAlarm(): Promise<number | null>
  setAlarm(atMs: number): Promise<void>
  deleteAlarm(): Promise<void>
  deleteAll(): Promise<void>
}
export type RoomRecord = {
  readonly v: 1
  readonly lease: RoomLease
  readonly room: RoomState
  readonly round: number
  readonly connections: number
  readonly idleAtMs: number
}
export type SessionPorts = {
  readonly storage: RoomStorage
  sockets(): readonly RoomSocket[]
  accept(socket: RoomSocket): void
  release(lease: RoomLease): Promise<void>
}

export function readAttachment(socket: RoomSocket): Attachment | null {
  const parsed = attachmentSchema.safeParse(socket.deserializeAttachment())
  return parsed.success ? parsed.data : null
}

export class RoomSession {
  private record: RoomRecord | null = null
  private room: RoomState | null = null
  private loaded: Promise<void> | null = null
  private armedAtMs: number | null = null

  constructor(private readonly ports: SessionPorts) {}

  load(): Promise<void> {
    this.loaded ??= (async () => {
      this.record = (await this.ports.storage.get<RoomRecord>("room")) ?? null
      this.armedAtMs = await this.ports.storage.getAlarm()
      if (this.record === null) return
      const record = this.record
      const attachments = this.ports
        .sockets()
        .map(readAttachment)
        .filter(
          (a): a is Attachment =>
            a !== null && !a.closed && a.joined && a.token === record.lease.token,
        )
      this.room = {
        ...record.room,
        players: record.room.players.map((player) => {
          const attached = attachments.find((a) => a.playerId === player.id)
          return attached?.round === record.round
            ? { ...player, state: attached.state, lastSeenMs: attached.lastSeenMs }
            : player
        }),
      }
    })()
    return this.loaded
  }

  async initialize(lease: RoomLease, seed: number, nowMs: number): Promise<boolean> {
    await this.load()
    if (this.record !== null) {
      if (this.record.lease.token === lease.token) return true
      if (this.record.lease.expiresAtMs > nowMs) return false
      await this.expire("room_expired")
    }
    if (lease.expiresAtMs <= nowMs || lease.createdAtMs > nowMs) return false
    this.room = createRoom(asRoomCode(lease.code), seed)
    this.record = {
      v: 1,
      lease,
      room: this.room,
      round: 0,
      connections: 0,
      idleAtMs: Math.min(lease.expiresAtMs, nowMs + SERVER_LIMITS.reservationMs),
    }
    await this.persist()
    await this.schedule(nowMs)
    return true
  }

  /** null means accepted. Failed admission never accepts a socket or creates a room. */
  async connect(
    socket: RoomSocket,
    playerId: string,
    token: string,
    nowMs: number,
  ): Promise<string | null> {
    await this.load()
    if (this.record === null || this.room === null || this.record.lease.token !== token)
      return "room_not_found"
    if (await this.expired(nowMs)) return "room_not_found"
    if (this.room.phase !== "lobby") return "race_in_progress"
    if (this.activeSockets().length >= NET.maxPlayersPerRoom) return "room_full"
    if (this.record.connections >= SERVER_LIMITS.connectionsPerRoom) return "connection_limit"
    this.record = { ...this.record, connections: this.record.connections + 1 }
    await this.persist()
    socket.serializeAttachment({
      v: 1,
      playerId,
      token,
      joined: false,
      closed: false,
      round: this.record.round,
      openedAtMs: nowMs,
      lastSeenMs: nowMs,
      state: null,
      received: 0,
      stateBucket: { tokens: SERVER_LIMITS.stateBurst, atMs: nowMs },
      controlBucket: { tokens: SERVER_LIMITS.controlBurst, atMs: nowMs },
    } satisfies Attachment)
    this.ports.accept(socket)
    socket.send(
      encodeServerMessage({
        type: "welcome",
        you: asPlayerId(playerId),
        room: this.room.code,
        seed: this.room.seed,
        snapshot: this.room,
      }),
    )
    await this.schedule(nowMs)
    return null
  }

  async message(socket: RoomSocket, raw: string | ArrayBuffer, nowMs: number): Promise<void> {
    await this.load()
    const attached = readAttachment(socket)
    if (attached === null) {
      socket.close(1008, "missing session attachment")
      return
    }
    if (attached.closed) return
    if (this.record === null || this.room === null || attached.token !== this.record.lease.token) {
      this.close(socket, attached, 1008, "room_not_found")
      return
    }
    if (await this.expired(nowMs)) return
    const bytes =
      typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength
    if (bytes > SERVER_LIMITS.frameBytes)
      return this.reject(socket, attached, "frame_too_large", nowMs)
    if (attached.received >= SERVER_LIMITS.messagesPerConnection)
      return this.reject(socket, attached, "message_limit", nowMs)

    let decoded: ClientMessage
    try {
      decoded = decodeClientMessage(raw)
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
      return this.reject(socket, attached, "protocol", nowMs)
    }
    const isState = decoded.type === "state"
    const bucket = takeToken(
      isState ? attached.stateBucket : attached.controlBucket,
      nowMs,
      isState ? SERVER_LIMITS.stateHz : SERVER_LIMITS.controlHz,
      isState ? SERVER_LIMITS.stateBurst : SERVER_LIMITS.controlBurst,
    )
    if (bucket === null) return this.reject(socket, attached, "rate_limited", nowMs)
    let updated: Attachment = {
      ...attached,
      received: attached.received + 1,
      ...(isState ? { stateBucket: bucket } : { controlBucket: bucket }),
    }
    socket.serializeAttachment(updated)
    if (!updated.joined && decoded.type !== "join")
      return this.reject(socket, updated, "join_required", nowMs)
    if (decoded.type === "leave") {
      await this.leave(socket, nowMs)
      socket.close(1000, "left")
      return
    }
    if (decoded.type === "join") {
      if (updated.joined) return
      if (
        !Number.isInteger(decoded.colorIndex) ||
        decoded.colorIndex < 0 ||
        decoded.colorIndex >= RUNNER_COLORS.length
      ) {
        return this.reject(socket, updated, "invalid_color", nowMs)
      }
    }
    if (isState && this.room.phase !== "racing") return
    if (decoded.type === "ready") {
      if (this.room.phase !== "lobby") return
      if (this.room.players.find((p) => p.id === attached.playerId)?.ready === decoded.ready) return
    }
    const previous = this.room
    const reduction = reduceRoom(previous, toAction(decoded, updated.playerId), nowMs)
    this.room = reduction.state
    const player = this.room.players.find((p) => p.id === updated.playerId)
    if (player !== undefined) {
      updated = { ...updated, joined: true, lastSeenMs: player.lastSeenMs, state: player.state }
      socket.serializeAttachment(updated)
    }
    if (previous.phase === "lobby" && this.room.phase === "countdown") {
      this.record = { ...this.record, round: this.record.round + 1 }
      this.room = {
        ...this.room,
        players: this.room.players.map((p) => ({ ...p, state: null, lastSeenMs: nowMs })),
      }
      for (const peer of this.activeSockets()) {
        const a = readAttachment(peer)
        if (a !== null)
          peer.serializeAttachment({
            ...a,
            round: this.record.round,
            lastSeenMs: nowMs,
            state: null,
          })
      }
    }
    if (!isState && this.room !== previous) {
      this.record = {
        ...this.record,
        idleAtMs: Math.min(this.record.lease.expiresAtMs, nowMs + SERVER_LIMITS.idleMs),
      }
      await this.persist()
    }
    await this.effects(reduction.effects)
    await this.schedule(nowMs)
  }

  async leave(socket: RoomSocket, nowMs: number): Promise<void> {
    await this.load()
    const attached = readAttachment(socket)
    if (attached === null) return
    socket.serializeAttachment({ ...attached, closed: true, joined: false })
    if (this.room === null || this.record === null || attached.token !== this.record.lease.token)
      return
    const previous = this.room
    const reduction = reduceRoom(
      previous,
      { kind: "leave", id: asPlayerId(attached.playerId) },
      nowMs,
    )
    this.room = reduction.state
    let effects = [...reduction.effects]
    // Server admission enforces the existing two-player start requirement after a departure too.
    if (this.room.phase === "countdown" && this.room.players.length < 2) {
      this.room = {
        ...this.room,
        phase: "lobby",
        phaseEndsAtMs: null,
        players: this.room.players.map((p) => ({ ...p, ready: false })),
      }
      effects = [
        { kind: "broadcast", message: phaseMessage(this.room, nowMs) },
        { kind: "broadcast", message: rosterMessage(this.room) },
      ]
    }
    if (this.room.players.length === 0 && this.activeSockets().length === 0) {
      await this.expire("room_closed")
      return
    }
    if (this.room !== previous) await this.persist()
    await this.effects(effects)
    await this.schedule(nowMs)
  }

  async alarm(nowMs: number): Promise<void> {
    await this.load()
    this.armedAtMs = null
    if (this.room === null || this.record === null || (await this.expired(nowMs))) return
    for (const socket of this.activeSockets()) {
      const a = readAttachment(socket)
      if (a !== null && !a.joined && nowMs >= a.openedAtMs + SERVER_LIMITS.joinMs) {
        await this.reject(socket, a, "join_timeout", nowMs)
      }
    }
    if (this.room === null || this.record === null) return
    const previous = this.room
    const reduction = reduceRoom(previous, { kind: "tick" }, nowMs)
    this.room = reduction.state
    if (this.room !== previous) await this.persist()
    await this.effects(reduction.effects)
    if (this.room.players.length === 0 && this.activeSockets().length === 0) {
      await this.expire("room_closed")
      return
    }
    await this.schedule(nowMs)
  }

  private async persist(): Promise<void> {
    if (this.record === null || this.room === null) return
    // Persist structure, not a stale replay of a previous high-frequency position.
    const room = { ...this.room, players: this.room.players.map((p) => ({ ...p, state: null })) }
    this.record = { ...this.record, room }
    await this.ports.storage.put("room", this.record)
  }

  private activeSockets(): RoomSocket[] {
    const token = this.record?.lease.token
    return this.ports.sockets().filter((socket) => {
      const a = readAttachment(socket)
      return a !== null && !a.closed && a.token === token
    })
  }

  private async schedule(nowMs: number): Promise<void> {
    if (this.record === null || this.room === null) return
    const deadlines = [this.record.lease.expiresAtMs]
    if (this.room.phase === "lobby" || this.room.phase === "finished")
      deadlines.push(this.record.idleAtMs)
    if (this.room.phase === "countdown" && this.room.phaseEndsAtMs !== null)
      deadlines.push(this.room.phaseEndsAtMs)
    if (this.room.phase === "racing") {
      for (const p of this.room.players) {
        if (p.finishedMs === null) deadlines.push(p.lastSeenMs + NET.timeoutSec * 1000 + 1)
      }
    }
    for (const peer of this.activeSockets()) {
      const a = readAttachment(peer)
      if (a !== null && !a.joined) deadlines.push(a.openedAtMs + SERVER_LIMITS.joinMs)
    }
    const next = Math.max(nowMs + 1, Math.min(...deadlines))
    // Keep an earlier armed alarm; refreshing a moving deadline must not write at 15 Hz.
    if (this.armedAtMs !== null && this.armedAtMs <= next) return
    await this.ports.storage.setAlarm(next)
    this.armedAtMs = next
  }

  private async expired(nowMs: number): Promise<boolean> {
    if (this.record === null || this.room === null) return true
    const idle = this.room.phase === "lobby" || this.room.phase === "finished"
    if (nowMs < this.record.lease.expiresAtMs && (!idle || nowMs < this.record.idleAtMs))
      return false
    await this.expire("room_expired")
    return true
  }

  private async expire(reason: string): Promise<void> {
    const lease = this.record?.lease
    for (const socket of this.activeSockets()) {
      const a = readAttachment(socket)
      if (a !== null) {
        socket.send(
          encodeServerMessage({
            type: "error",
            code: reason,
            message: "Room closed; create a new room",
          }),
        )
        this.close(socket, a, 1001, reason)
      }
    }
    this.room = null
    this.record = null
    this.armedAtMs = null
    // Only this room's SQLite store is touched. No other namespace or Worker is accessed.
    await this.ports.storage.deleteAll()
    await this.ports.storage.deleteAlarm()
    if (lease !== undefined) await this.ports.release(lease)
  }

  private close(socket: RoomSocket, attached: Attachment, code: number, reason: string): void {
    socket.serializeAttachment({ ...attached, closed: true, joined: false })
    socket.close(code, reason)
  }

  private async reject(
    socket: RoomSocket,
    attached: Attachment,
    code: string,
    nowMs: number,
  ): Promise<void> {
    socket.send(encodeServerMessage({ type: "error", code, message: code }))
    this.close(socket, attached, 1008, code)
    await this.leave(socket, nowMs)
  }

  private async effects(effects: readonly RoomEffect[]): Promise<void> {
    for (const effect of effects) {
      switch (effect.kind) {
        case "broadcast": {
          const message =
            effect.message.type === "roster" && this.room !== null
              ? { type: "roster" as const, snapshot: this.room }
              : effect.message
          const encoded = encodeServerMessage(message)
          for (const peer of this.activeSockets()) {
            if (readAttachment(peer)?.joined) peer.send(encoded)
          }
          break
        }
        case "send": {
          const peer = this.activeSockets().find((s) => readAttachment(s)?.playerId === effect.to)
          peer?.send(encodeServerMessage(effect.message))
          break
        }
        case "disconnect": {
          const peer = this.activeSockets().find((s) => readAttachment(s)?.playerId === effect.id)
          const a = peer === undefined ? null : readAttachment(peer)
          if (peer !== undefined && a !== null) this.close(peer, a, 1008, effect.reason)
          break
        }
        case "schedule":
          // The shared phase deadline is combined with cleanup deadlines in schedule().
          break
        default:
          assertNever(effect, "RoomEffect")
      }
    }
  }
}

function toAction(message: ClientMessage, idText: string): RoomAction {
  const id = asPlayerId(idText)
  switch (message.type) {
    case "join":
      return { kind: "join", id, name: message.name, colorIndex: message.colorIndex }
    case "ready":
      return { kind: "ready", id, ready: message.ready }
    case "state":
      return {
        kind: "state",
        id,
        state: { id, p: message.p, v: message.v, yaw: message.yaw, st: message.st, cp: message.cp },
      }
    case "finish":
      return { kind: "finish", id, timeMs: message.timeMs }
    case "restart":
      return { kind: "restart", id }
    case "leave":
      return { kind: "leave", id }
    default:
      return assertNever(message, "ClientMessage")
  }
}
