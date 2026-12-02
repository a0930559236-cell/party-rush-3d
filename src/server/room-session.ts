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
  type RaceResult,
  type RemoteRunnerState,
  type RoomAction,
  type RoomEffect,
  type RoomPlayer,
  type RoomState,
  reduceRoom,
} from "../shared/room"
import { buildResults, phaseMessage, rosterMessage } from "../shared/room-messages"
import { asPlayerId, asRoomCode, assertNever, RUNNER_STATES } from "../shared/types"
import { hardExpiry, leaseSchema, type RecordStorage, type RoomLease } from "./room-directory"
import { type RoomLimits, roomLimits, takeToken } from "./server-policy"
import { INITIAL_CONTROL, type ServiceControl } from "./service-control"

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
  readonly readyState?: number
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
  readonly raceStartsAtMs?: number
  readonly racers?: readonly RoomPlayer[]
  readonly results?: readonly RaceResult[]
  readonly v: 1
  readonly lease: RoomLease
  readonly room: RoomState
  readonly round: number
  readonly connections: number
  readonly idleAtMs: number
  readonly control?: ServiceControl
  readonly graceRace?: boolean
  readonly closingReason?: string
}
export type SessionPorts = {
  readonly storage: RoomStorage
  sockets(): readonly RoomSocket[]
  accept(socket: RoomSocket): void
  release(lease: RoomLease): Promise<void>
  readControl?(): Promise<ServiceControl>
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

  constructor(
    private readonly ports: SessionPorts,
    private readonly limits: RoomLimits = roomLimits(),
    private readonly hostControlled = false,
  ) {}

  load(): Promise<void> {
    this.loaded ??= (async () => {
      this.record = (await this.ports.storage.get<RoomRecord>("room")) ?? null
      this.armedAtMs = await this.ports.storage.getAlarm()
      if (this.record === null) return
      this.record = {
        ...this.record,
        lease: leaseSchema.parse(this.record.lease),
        control: this.record.control ?? this.record.lease.control ?? INITIAL_CONTROL,
      }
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
      if (hardExpiry(this.record.lease) > nowMs) return false
      await this.expire("room_expired", nowMs)
    }
    if (lease.expiresAtMs <= nowMs || lease.createdAtMs > nowMs) return false
    this.room = {
      ...createRoom(asRoomCode(lease.code), seed),
      ...(this.hostControlled ? { hostControlled: true } : {}),
    }
    this.record = {
      v: 1,
      lease,
      room: this.room,
      round: 0,
      connections: 0,
      control: lease.control,
      idleAtMs: Math.min(lease.expiresAtMs, nowMs + this.limits.reservationMs),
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
    resume = false,
  ): Promise<string | null> {
    await this.load()
    if (this.record === null || this.room === null || this.record.lease.token !== token)
      return "room_not_found"
    if (await this.expired(nowMs)) return "room_not_found"
    if (resume && !this.room.players.some((p) => p.id === playerId)) return "identity_expired"
    if (!resume && this.room.phase !== "lobby") return "race_in_progress"
    if (!resume && nowMs >= this.record.lease.expiresAtMs) return "room_expired"
    if (this.activeSockets().length >= this.limits.maxPlayers) return "room_full"
    if (this.record.connections >= this.limits.connectionsPerRoom) return "connection_limit"
    this.record = { ...this.record, connections: this.record.connections + 1 }
    await this.persist()
    socket.serializeAttachment({
      v: 1,
      playerId,
      token,
      joined: resume,
      closed: false,
      round: this.record.round,
      openedAtMs: nowMs,
      lastSeenMs: nowMs,
      state: null,
      received: 0,
      stateBucket: { tokens: this.limits.stateBurst, atMs: nowMs },
      controlBucket: { tokens: this.limits.controlBurst, atMs: nowMs },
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

  /** Private transport adapter access; never sent as a lease or capability on the wire. */
  view(): RoomRecord | null {
    return this.record === null || this.room === null ? null : { ...this.record, room: this.room }
  }

  async shutdown(reason: string, nowMs: number): Promise<void> {
    await this.expire(reason, nowMs)
  }

  async retainPlayer(id: string, nowMs: number): Promise<void> {
    if (this.room === null) return
    this.room = {
      ...this.room,
      players: this.room.players.map((p) => (p.id === id ? { ...p, lastSeenMs: nowMs } : p)),
    }
    await this.persist()
  }

  async cancelCountdown(nowMs: number): Promise<void> {
    if (this.room?.phase !== "countdown") return
    this.room = {
      ...this.room,
      phase: "lobby",
      phaseEndsAtMs: null,
      players: this.room.players.map((p) => ({ ...p, ready: false })),
    }
    await this.persist()
    await this.effects([
      { kind: "broadcast", message: phaseMessage(this.room, nowMs) },
      { kind: "broadcast", message: rosterMessage(this.room) },
    ])
  }

  async start(id: string, nowMs: number): Promise<boolean> {
    if (
      this.record === null ||
      this.room === null ||
      nowMs + NET.countdownSec * 1000 >= this.record.lease.expiresAtMs ||
      !(await this.canStart(nowMs))
    )
      return false
    if (this.record === null || this.room === null) return false
    const previous = this.room
    const result = reduceRoom(previous, { kind: "start", id: asPlayerId(id) }, nowMs)
    if (result.state === previous) return false
    this.room = {
      ...result.state,
      players: result.state.players.map((p) => ({ ...p, state: null, lastSeenMs: nowMs })),
    }
    this.record = {
      ...this.record,
      round: this.record.round + 1,
      raceStartsAtMs: result.state.phaseEndsAtMs ?? nowMs + 3000,
      racers: this.room.players,
      results: [],
    }
    for (const socket of this.activeSockets()) {
      const a = readAttachment(socket)
      if (a !== null)
        socket.serializeAttachment({
          ...a,
          round: this.record.round,
          state: null,
          lastSeenMs: nowMs,
        })
    }
    await this.persist()
    await this.effects(result.effects)
    await this.schedule(nowMs)
    return true
  }

  async message(socket: RoomSocket, raw: string | ArrayBuffer, nowMs: number): Promise<void> {
    await this.load()
    if (this.record?.closingReason !== undefined) {
      await this.expire(this.record.closingReason, nowMs)
      return
    }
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
    if (bytes > this.limits.frameBytes)
      return this.reject(socket, attached, "frame_too_large", nowMs)
    if (attached.received >= this.limits.messagesPerConnection)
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
      isState ? this.limits.stateHz : this.limits.controlHz,
      isState ? this.limits.stateBurst : this.limits.controlBurst,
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
      if (decoded.ready) {
        if (nowMs + NET.countdownSec * 1000 >= this.record.lease.expiresAtMs) {
          socket.send(
            encodeServerMessage({
              type: "error",
              code: "room_expiring",
              message: "Room is expiring; create a new room",
            }),
          )
          return
        }
        if (!(await this.canStart(nowMs))) {
          if (this.room !== null)
            socket.send(
              encodeServerMessage({
                type: "error",
                code: "new_races_paused",
                message: "New races are paused",
              }),
            )
          return
        }
      }
    }
    if (this.room === null || this.record === null) return
    if (decoded.type === "restart" && nowMs >= this.record.lease.expiresAtMs) {
      await this.expire("room_expired", nowMs)
      return
    }
    const previous = this.room
    const reduction = reduceRoom(previous, toAction(decoded, updated.playerId), nowMs)
    this.room = reduction.state
    const player = this.room.players.find((p) => p.id === updated.playerId)
    if (player !== undefined) {
      updated = { ...updated, joined: true, lastSeenMs: player.lastSeenMs, state: player.state }
      socket.serializeAttachment(updated)
      if (
        decoded.type === "finish" &&
        player.finishedMs !== null &&
        this.record.racers !== undefined
      )
        this.record = {
          ...this.record,
          racers: this.record.racers.map((r) =>
            r.id === player.id ? { ...r, finishedMs: player.finishedMs } : r,
          ),
        }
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
        idleAtMs: Math.min(this.record.lease.expiresAtMs, nowMs + this.limits.idleMs),
      }
      await this.persist()
    }
    const newlyFinished =
      decoded.type === "finish" &&
      previous.players.find((p) => p.id === updated.playerId)?.finishedMs === null &&
      player?.finishedMs != null
    await this.effects(
      newlyFinished
        ? [{ kind: "broadcast", message: rosterMessage(this.room) }, ...reduction.effects]
        : reduction.effects,
    )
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
      await this.expire("room_closed", nowMs)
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
      if (a !== null && !a.joined && nowMs >= a.openedAtMs + this.limits.joinMs) {
        await this.reject(socket, a, "join_timeout", nowMs)
      }
    }
    if (this.room === null || this.record === null) return
    if (this.room.phase === "countdown" && !(await this.canStart(nowMs))) {
      await this.schedule(nowMs)
      return
    }
    if (this.room === null || this.record === null) return
    const previous = this.room
    // V2 transport owns the 30-second recovery window; its alarm removes expired identities.
    const ticking =
      this.hostControlled && previous.phase === "racing"
        ? {
            ...previous,
            players: previous.players.map((p) => ({ ...p, lastSeenMs: nowMs })),
          }
        : previous
    const reduction = reduceRoom(ticking, { kind: "tick" }, nowMs)
    if (this.hostControlled && reduction.state.phase === "racing") {
      this.room = {
        ...reduction.state,
        players: reduction.state.players.map((p) => ({
          ...p,
          lastSeenMs: previous.players.find((old) => old.id === p.id)?.lastSeenMs ?? p.lastSeenMs,
        })),
      }
    } else {
      this.room = reduction.state
    }
    if (this.room !== previous) await this.persist()
    await this.effects(reduction.effects)
    if (this.room.players.length === 0 && this.activeSockets().length === 0) {
      await this.expire("room_closed", nowMs)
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
    const grace = this.record.graceRace && nowMs >= this.record.lease.expiresAtMs
    const deadlines = [grace ? hardExpiry(this.record.lease) : this.record.lease.expiresAtMs]
    if (!grace && (this.room.phase === "lobby" || this.room.phase === "finished"))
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
      if (a !== null && !a.joined) deadlines.push(a.openedAtMs + this.limits.joinMs)
    }
    const next = Math.max(nowMs + 1, Math.min(...deadlines))
    // Keep an earlier armed alarm; refreshing a moving deadline must not write at 15 Hz.
    if (this.armedAtMs !== null && this.armedAtMs <= next) return
    await this.ports.storage.setAlarm(next)
    this.armedAtMs = next
  }

  private async expired(nowMs: number): Promise<boolean> {
    if (this.record === null || this.room === null) return true
    if (this.record.closingReason !== undefined) {
      await this.expire(this.record.closingReason, nowMs)
      return true
    }
    if (nowMs >= hardExpiry(this.record.lease)) {
      await this.expire(
        this.record.lease.graceMs > 0 ? "room_grace_expired" : "room_expired",
        nowMs,
      )
      return true
    }
    if (nowMs >= this.record.lease.expiresAtMs && this.room.phase === "racing") {
      if (!this.record.graceRace) {
        this.record = { ...this.record, graceRace: true }
        await this.persist()
      }
      return false
    }
    if (this.record.graceRace && this.room.phase === "finished") return false
    const idle = this.room.phase === "lobby" || this.room.phase === "finished"
    if (nowMs < this.record.lease.expiresAtMs && (!idle || nowMs < this.record.idleAtMs))
      return false
    await this.expire("room_expired", nowMs)
    return true
  }

  private async expire(reason: string, nowMs: number): Promise<void> {
    if (this.record === null) return
    const lease = this.record.lease
    if (this.record.closingReason === undefined) {
      this.record = { ...this.record, closingReason: reason }
      await this.persist()
    }
    // Durable retry remains armed even if this cleanup started from a message or management call.
    await this.ports.storage.setAlarm(nowMs + 5000)
    this.armedAtMs = nowMs + 5000
    let closeFailed = false
    for (const socket of this.ports.sockets()) {
      const a = readAttachment(socket)
      if (
        a !== null &&
        a.token === lease.token &&
        (socket.readyState ?? 1) < 2 &&
        !(reason === "room_closed" && a.closed)
      ) {
        try {
          socket.send(
            encodeServerMessage({
              type: "error",
              code: reason,
              message:
                reason === "service_terminated"
                  ? "Multiplayer stopped by organizer"
                  : reason === "room_grace_expired"
                    ? "Race grace period ended; room closed"
                    : "Room closed; create a new room",
            }),
          )
        } catch {
          /* A peer may already be unreachable; still attempt its close. */
        }
        try {
          this.close(socket, a, 1001, reason)
        } catch {
          closeFailed = true
        }
      }
    }
    if (closeFailed) throw new Error("room cleanup incomplete: socket close failed")
    await this.ports.release(lease)
    // Only this room's SQLite store is touched. No other namespace or Worker is accessed.
    await this.ports.storage.deleteAll()
    await this.ports.storage.deleteAlarm()
    this.room = null
    this.record = null
    this.armedAtMs = null
  }

  async applyControl(token: string, control: ServiceControl, nowMs: number): Promise<boolean> {
    await this.load()
    if (this.record === null || this.room === null) return true
    if (this.record.lease.token !== token) return false
    if (this.record.closingReason !== undefined) {
      await this.expire(this.record.closingReason, nowMs)
      return true
    }
    const previous = this.record.control ?? INITIAL_CONTROL
    if (control.version < previous.version) return true
    const terminating = control.terminateEpoch > previous.terminateEpoch
    let changed = false
    if (control.version > previous.version || terminating) {
      this.record = {
        ...this.record,
        control,
        ...(terminating ? { closingReason: "service_terminated" } : {}),
      }
      await this.persist()
      changed = true
    }
    if (terminating) {
      await this.expire("service_terminated", nowMs)
      return true
    }
    if (!control.allowStart && this.room.phase === "countdown") {
      this.room = {
        ...this.room,
        phase: "lobby",
        phaseEndsAtMs: null,
        players: this.room.players.map((p) => ({ ...p, ready: false })),
      }
      await this.persist()
      await this.effects([
        { kind: "broadcast", message: phaseMessage(this.room, nowMs) },
        { kind: "broadcast", message: rosterMessage(this.room) },
      ])
      changed = true
    }
    if (changed) await this.schedule(nowMs)
    return true
  }

  private async canStart(nowMs: number): Promise<boolean> {
    if (this.record === null) return false
    if (this.ports.readControl !== undefined) {
      const control = await this.ports.readControl()
      await this.applyControl(this.record.lease.token, control, nowMs)
    }
    return this.record !== null && (this.record.control ?? INITIAL_CONTROL).allowStart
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
          if (
            effect.message.type === "results" &&
            this.record?.racers !== undefined &&
            this.room !== null
          ) {
            const results = buildResults(
              this.record.racers.map((r) => ({
                ...r,
                finishedMs:
                  this.room?.players.find((p) => p.id === r.id)?.finishedMs ?? r.finishedMs,
              })),
            )
            this.record = { ...this.record, results }
            await this.persist()
            for (const peer of this.activeSockets())
              if (readAttachment(peer)?.joined)
                peer.send(encodeServerMessage({ type: "results", results }))
            break
          }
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
