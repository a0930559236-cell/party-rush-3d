/**
 * Server transport state around the unchanged shared reducer.
 * Structural state lives in SQLite. Live positions, last-seen times and rate
 * counters live in hibernatable socket attachments, never in per-frame DB writes.
 */
import { z } from "zod"
import { NET } from "../shared/constants"
import { RUNNER_COLORS } from "../shared/course-palette"
import {
  newPartyMatch,
  PARTY_COURSES,
  PARTY_FINISH_WINDOW_MS,
  PARTY_ROUND_MS,
  type PartyMatch,
  scorePartyRound,
} from "../shared/party-match"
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
import { botStates, createPartyBots, type PartyBots, stepPartyBots } from "./party-bots"
import { hardExpiry, leaseSchema, type RecordStorage, type RoomLease } from "./room-directory"
import {
  type RoomLimits,
  type RuntimeLoad,
  roomLimits,
  runtimeChargeSeconds,
  takeToken,
} from "./server-policy"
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
  stateOverflowBucket: bucketSchema.optional(),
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
  readonly finishSequence?: number
  readonly match?: PartyMatch
  readonly bots?: PartyBots | undefined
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
  readonly finalDisplayUntilMs?: number | undefined
  readonly closingReason?: string
  readonly cleanupAttempts?: number
  readonly runtimeUntilMs?: number
  readonly runtimeCharge?: number
  readonly budgetStopAtMs?: number
  readonly budgetStopReason?: string
}
export type SessionPorts = {
  readonly storage: RoomStorage
  sockets(): readonly RoomSocket[]
  accept(socket: RoomSocket): void
  release(lease: RoomLease): Promise<void>
  readControl?(): Promise<ServiceControl>
  chargeRuntime?(
    lease: RoomLease,
    nowMs: number,
    load?: RuntimeLoad,
  ): Promise<{ allowed: boolean; untilMs: number; resetsAtMs: number }>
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
  private botRelayAtMs = 0
  private botSavedAtMs = 0
  private nowMs = 0
  private runtimeFailure = "runtime_budget_exhausted"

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
      if (record.bots !== undefined) {
        const states = botStates(record.bots)
        this.room = {
          ...this.room,
          players: this.room.players.map((p) =>
            p.bot ? { ...p, state: states.find((s) => s.id === p.id) ?? null } : p,
          ),
        }
      }
    })()
    return this.loaded
  }

  async initialize(lease: RoomLease, seed: number, nowMs: number): Promise<boolean> {
    this.nowMs = nowMs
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
      ...(lease.matchSettings === undefined ? {} : { match: newPartyMatch(lease.matchSettings) }),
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
    if (!resume && (this.record.match?.rounds.length ?? 0) > 0) return "race_in_progress"
    if (resume && !this.room.players.some((p) => p.id === playerId)) return "identity_expired"
    if (!resume && this.room.phase !== "lobby") return "race_in_progress"
    if (!resume && nowMs >= this.record.lease.expiresAtMs) return "room_expired"
    if (this.activeSockets().length >= this.limits.maxPlayers) return "room_full"
    if (this.record.connections >= this.limits.connectionsPerRoom) return "connection_limit"
    const nextHumans =
      this.room.players.filter((p) => !p.bot).length +
      (this.room.players.some((p) => p.id === playerId) ? 0 : 1)
    if (nextHumans > this.limits.maxPlayers) return "room_full"
    if (
      !(await this.ensureRuntime(nowMs, true, {
        humans: nextHumans,
        bots: this.room.players.some((p) => p.bot),
      }))
    )
      return this.runtimeFailure
    if (this.record === null) return "room_not_found"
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

  async retainPlayer(id: string, nowMs: number, activity = false): Promise<void> {
    if (this.room === null) return
    this.room = {
      ...this.room,
      players: this.room.players.map((p) => (p.id === id ? { ...p, lastSeenMs: nowMs } : p)),
    }
    if (activity) this.noteLobbyActivity(nowMs)
    await this.persist()
  }

  onlineHumans(): number {
    const ids = new Set<string>(this.room?.players.filter((p) => !p.bot).map((p) => p.id))
    return new Set(
      this.activeSockets()
        .filter((s) => {
          const a = readAttachment(s)
          return (s.readyState ?? 1) === 1 && a?.joined && ids.has(a.playerId)
        })
        .map((s) => readAttachment(s)?.playerId),
    ).size
  }

  private noteLobbyActivity(nowMs: number): void {
    if (this.record === null || this.room?.phase !== "lobby") return
    const wait =
      (this.record.match?.rounds.length ?? 0) === 0 ? this.limits.lobbyIdleMs : this.limits.idleMs
    this.record = {
      ...this.record,
      idleAtMs: Math.min(this.record.lease.expiresAtMs, nowMs + wait),
    }
  }

  async setAI(count: number, nowMs: number): Promise<boolean> {
    if (
      this.record?.match === undefined ||
      this.room?.phase !== "lobby" ||
      this.record.match.rounds.length > 0
    )
      return false
    const humans = this.room.players.filter((p) => !p.bot).length
    if (
      !Number.isInteger(count) ||
      count < 0 ||
      count > Math.min(6, this.limits.maxPlayers - humans)
    )
      return false
    if (this.record.match.settings.aiCount === count) return true
    this.record = {
      ...this.record,
      match: {
        ...this.record.match,
        settings: {
          fillBots: count > 0,
          targetPlayers: Math.max(2, humans + count),
          aiCount: count,
        },
      },
    }
    this.noteLobbyActivity(nowMs)
    await this.persist()
    await this.effects([{ kind: "broadcast", message: rosterMessage(this.room) }])
    await this.schedule(nowMs)
    return true
  }

  private configuredAI(humans: number): number {
    const settings = this.record?.match?.settings
    if (settings === undefined) return 0
    const requested = settings.aiCount ?? (settings.fillBots ? settings.targetPlayers - humans : 0)
    // Use the same bounded count for budget authorization and actual AI creation.
    return Math.max(0, Math.min(6, this.limits.maxPlayers - humans, requested))
  }

  async cancelCountdown(nowMs: number, alreadyCancelled = false): Promise<void> {
    if (this.room?.phase !== "countdown" && !(alreadyCancelled && this.room?.phase === "lobby"))
      return
    const unlock = this.record?.match !== undefined && this.record.match.rounds.length === 0
    this.room = {
      ...this.room,
      phase: "lobby",
      phaseEndsAtMs: null,
      players: this.room.players
        .filter((p) => !unlock || !p.bot)
        .map((p) => ({ ...p, ready: false })),
    }
    if (unlock && this.record?.match !== undefined)
      this.record = {
        ...this.record,
        match: { ...this.record.match, entrants: [] },
        bots: undefined,
      }
    this.noteLobbyActivity(nowMs)
    await this.persist()
    await this.effects([
      { kind: "broadcast", message: phaseMessage(this.room, nowMs) },
      { kind: "broadcast", message: rosterMessage(this.room) },
    ])
  }

  async start(id: string, nowMs: number): Promise<boolean> {
    this.nowMs = nowMs
    if (this.onlineHumans() < 2) return false
    const humans = this.room?.players.filter((p) => !p.bot).length ?? 0
    const plannedBots = this.room?.players.some((p) => p.bot) || this.configuredAI(humans) > 0
    if (
      this.startFailure(nowMs) !== null ||
      !(await this.ensureRuntime(nowMs, false, {
        humans: Math.max(1, humans),
        bots: plannedBots === true,
      }))
    )
      return false
    if (
      this.record === null ||
      this.room === null ||
      nowMs + NET.countdownSec * 1000 >= this.startCutoffMs() ||
      !(await this.canStart(nowMs))
    )
      return false
    if (this.record === null || this.room === null) return false
    if (this.room.phase !== "lobby" || !this.room.players.every((p) => p.ready)) return false
    const match = this.record.match
    if (match !== undefined && match.entrants.length === 0) {
      const count = this.configuredAI(humans)
      const bots: RoomPlayer[] = Array.from({ length: count }, (_, i) => ({
        id: asPlayerId(`ai-${i}-${this.record?.lease.owner?.roomInstanceId}`),
        name: `AI ${i + 1}`,
        colorIndex: ((this.room?.players.length ?? 0) + i) % 8,
        ready: true,
        bot: true,
        finishedMs: null,
        lastSeenMs: nowMs,
        state: null,
      }))
      this.room = { ...this.room, players: [...this.room.players, ...bots] }
      this.record = {
        ...this.record,
        match: {
          ...match,
          entrants: this.room.players.map((p) => ({
            id: p.id,
            name: p.name,
            bot: p.bot === true,
            colorIndex: p.colorIndex,
          })),
        },
      }
    }
    const previous = this.room
    const result = reduceRoom(previous, { kind: "start", id: asPlayerId(id) }, nowMs)
    if (result.state === previous) return false
    this.room = {
      ...result.state,
      players: result.state.players.map((p) => ({
        ...p,
        state: null,
        lastSeenMs: nowMs,
        finishOrder: undefined,
      })),
    }
    this.record = {
      ...this.record,
      round: this.record.round + 1,
      raceStartsAtMs: result.state.phaseEndsAtMs ?? nowMs + 3000,
      racers: this.room.players,
      results: [],
      finishSequence: 0,
      ...(this.record.match === undefined
        ? {}
        : {
            bots: createPartyBots(
              PARTY_COURSES[this.record.match.roundIndex] ?? PARTY_COURSES[0],
              this.room.seed,
              this.room.players,
            ),
          }),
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
    await this.effects([
      { kind: "broadcast", message: rosterMessage(this.room) },
      ...result.effects,
    ])
    await this.schedule(nowMs)
    return true
  }

  startFailure(nowMs: number): string | null {
    if (this.record?.budgetStopAtMs !== undefined)
      return this.record.budgetStopReason ?? "runtime_budget_exhausted"
    const match = this.record?.match
    // Reserve enough wall time for all three maximum-length rounds, two idle
    // intermissions and the original ceremony within the immutable hard deadline.
    const seriesMs =
      3 * (PARTY_ROUND_MS + PARTY_FINISH_WINDOW_MS + NET.countdownSec * 1000) +
      2 * this.limits.idleMs +
      30000
    return this.limits.production &&
      match?.roundIndex === 0 &&
      match.rounds.length === 0 &&
      this.record !== null &&
      (nowMs >= this.record.lease.expiresAtMs || nowMs + seriesMs >= hardExpiry(this.record.lease))
      ? "room_expiring"
      : null
  }

  /** Only the already locked series can continue past soft expiry; never a fresh replay. */
  expiryExtensionAllowed(nowMs: number): boolean {
    const record = this.record,
      match = record?.match
    return (
      this.limits.production &&
      record !== null &&
      nowMs < hardExpiry(record.lease) &&
      ((match !== undefined && match.entrants.length > 0 && match.rounds.length < 3) ||
        (record.finalDisplayUntilMs !== undefined && nowMs < record.finalDisplayUntilMs))
    )
  }

  private startCutoffMs(): number {
    if (this.record === null) return 0
    return this.limits.production &&
      (this.record.match?.roundIndex ?? 0) > 0 &&
      (this.record.match?.entrants.length ?? 0) > 0
      ? hardExpiry(this.record.lease)
      : this.record.lease.expiresAtMs
  }

  restartAllowed(nowMs: number): boolean {
    return (
      this.room?.phase === "finished" &&
      this.record !== null &&
      (nowMs < this.record.lease.expiresAtMs ||
        (this.expiryExtensionAllowed(nowMs) && (this.record.match?.rounds.length ?? 3) < 3))
    )
  }

  private async ensureRuntime(
    nowMs: number,
    force = false,
    requested?: RuntimeLoad,
  ): Promise<boolean> {
    if (this.record === null || this.room === null) return false
    if (
      this.limits.runtimeSecondsPerDay === 0 ||
      (!force && !this.room.players.some((p) => !p.bot))
    )
      return true
    if (this.record.budgetStopAtMs !== undefined) {
      if (nowMs < this.record.budgetStopAtMs) return true
      this.runtimeFailure = this.record.budgetStopReason ?? "runtime_budget_exhausted"
      await this.expire(this.runtimeFailure, nowMs)
      return false
    }
    const load = requested ?? {
      humans: Math.max(1, this.room.players.filter((p) => !p.bot).length),
      bots: this.room.players.some((p) => p.bot),
    }
    const charge = runtimeChargeSeconds(load)
    if ((this.record.runtimeUntilMs ?? 0) > nowMs && (this.record.runtimeCharge ?? 60) >= charge)
      return true
    let grant: { allowed: boolean; untilMs: number } | undefined
    try {
      grant = await this.ports.chargeRuntime?.(this.record.lease, nowMs, load)
    } catch {
      /* Fail closed; no unmetered fallback. */
    }
    if (
      grant?.allowed &&
      Number.isFinite(grant.untilMs) &&
      grant.untilMs > nowMs &&
      grant.untilMs <= nowMs + 60000
    ) {
      this.record = { ...this.record, runtimeUntilMs: grant.untilMs, runtimeCharge: charge }
      await this.persist()
      return true
    }
    const reason = grant === undefined ? "runtime_budget_unavailable" : "runtime_budget_exhausted"
    this.runtimeFailure = reason
    // A failed seat-cost upgrade refuses the newcomer, preserving the existing
    // players' already-paid minute rather than closing their healthy room.
    if (force && (this.record.runtimeUntilMs ?? 0) > nowMs) return false
    if (this.room.phase === "racing") {
      this.record = { ...this.record, budgetStopAtMs: nowMs + 200000, budgetStopReason: reason }
      await this.persist()
      await this.effects([
        {
          kind: "broadcast",
          message: {
            type: "error",
            code: `${reason}_draining`,
            message: "Resource budget exhausted; current race may finish, then room closes",
          },
        },
      ])
      return true
    }
    await this.expire(reason, nowMs)
    return false
  }

  async message(socket: RoomSocket, raw: string | ArrayBuffer, nowMs: number): Promise<void> {
    this.nowMs = nowMs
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
    if (!(await this.ensureRuntime(nowMs))) return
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
    if (bucket === null) {
      if (!isState) return this.reject(socket, attached, "rate_limited", nowMs)
      // Drop a bounded number of stale positions caused by network batching.
      // Every dropped frame still consumes the lifetime and overflow budgets.
      const overflow = takeToken(
        attached.stateOverflowBucket ?? { tokens: this.limits.stateOverflowBurst, atMs: nowMs },
        nowMs,
        this.limits.stateOverflowHz,
        this.limits.stateOverflowBurst,
      )
      const counted = { ...attached, received: attached.received + 1 }
      if (overflow === null) return this.reject(socket, counted, "rate_limited", nowMs)
      socket.serializeAttachment({ ...counted, stateOverflowBucket: overflow })
      return
    }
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
        if (nowMs + NET.countdownSec * 1000 >= this.startCutoffMs()) {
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
    if (
      decoded.type === "restart" &&
      nowMs >= this.record.lease.expiresAtMs &&
      !this.restartAllowed(nowMs)
    ) {
      await this.expire("room_expired", nowMs)
      return
    }
    await this.advanceBots(nowMs, false)
    if (this.room === null || this.record === null) return
    if (isState && this.room.phase !== "racing") return
    const previous = this.room
    const reduction = reduceRoom(previous, toAction(decoded, updated.playerId), nowMs)
    this.room = reduction.state
    if (decoded.type === "join" && this.record.match?.settings.aiCount !== undefined) {
      const humans = this.room.players.filter((p) => !p.bot).length
      const count = Math.min(
        this.record.match.settings.aiCount,
        Math.max(0, this.limits.maxPlayers - humans),
      )
      this.record = {
        ...this.record,
        match: {
          ...this.record.match,
          settings: {
            fillBots: count > 0,
            targetPlayers: Math.max(2, humans + count),
            aiCount: count,
          },
        },
      }
    }
    if (
      decoded.type === "finish" &&
      this.record.match !== undefined &&
      previous.players.find((p) => p.id === updated.playerId)?.finishedMs === null &&
      this.room.players.find((p) => p.id === updated.playerId)?.finishedMs != null
    ) {
      const order = (this.record.finishSequence ?? 0) + 1
      this.record = {
        ...this.record,
        finishSequence: order,
        match: {
          ...this.record.match,
          finishDeadlineMs: this.record.match.finishDeadlineMs ?? nowMs + PARTY_FINISH_WINDOW_MS,
        },
      }
      this.room = {
        ...this.room,
        players: this.room.players.map((p) =>
          p.id === updated.playerId ? { ...p, finishOrder: order } : p,
        ),
      }
    }
    if (
      decoded.type === "restart" &&
      previous.phase === "finished" &&
      this.room.phase === "lobby" &&
      this.record.match !== undefined
    ) {
      const match = this.record.match
      if (match.rounds.length >= 3) {
        this.room = { ...this.room, players: this.room.players.filter((p) => !p.bot) }
        this.record = {
          ...this.record,
          match: newPartyMatch(match.settings),
          finalDisplayUntilMs: undefined,
          bots: undefined,
          results: [],
        }
      } else {
        this.room = {
          ...this.room,
          players: this.room.players.map((p) => ({ ...p, ready: p.bot === true, state: null })),
        }
        this.record = {
          ...this.record,
          match: { ...match, roundIndex: match.roundIndex + 1, finishDeadlineMs: null },
          bots: undefined,
          results: [],
        }
      }
    }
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
            r.id === player.id
              ? { ...r, finishedMs: player.finishedMs, finishOrder: player.finishOrder }
              : r,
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
      this.noteLobbyActivity(nowMs)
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
    this.nowMs = nowMs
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
    if (previous.phase === "countdown" && this.onlineHumans() < 2) {
      await this.cancelCountdown(nowMs, true)
      effects = []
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
    this.nowMs = nowMs
    await this.load()
    this.armedAtMs = null
    if (this.room === null || this.record === null || (await this.expired(nowMs))) return
    if (!(await this.ensureRuntime(nowMs))) return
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
    if (this.room.phase === "countdown" && this.onlineHumans() < 2) {
      await this.cancelCountdown(nowMs)
      await this.schedule(nowMs)
      return
    }
    if (this.room === null || this.record === null) return
    await this.advanceBots(nowMs, true)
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
    const structural =
      this.room.phase !== previous.phase ||
      this.room.phaseEndsAtMs !== previous.phaseEndsAtMs ||
      this.room.players.length !== previous.players.length ||
      this.room.players.some((p, i) => {
        const old = previous.players[i]
        return (
          !old ||
          p.id !== old.id ||
          p.name !== old.name ||
          p.ready !== old.ready ||
          p.finishedMs !== old.finishedMs ||
          p.colorIndex !== old.colorIndex ||
          p.bot !== old.bot ||
          p.finishOrder !== old.finishOrder
        )
      })
    const botCheckpoint =
      (this.record.bots?.entries.length ?? 0) > 0 && nowMs - this.botSavedAtMs >= 1000
    if (structural || botCheckpoint) await this.persist()
    await this.effects(reduction.effects)
    if (this.room.players.length === 0 && this.activeSockets().length === 0) {
      await this.expire("room_closed", nowMs)
      return
    }
    await this.schedule(nowMs)
  }

  private async advanceBots(nowMs: number, fromAlarm: boolean): Promise<void> {
    const record = this.record
    if (
      record?.match === undefined ||
      this.room?.phase !== "racing" ||
      record.raceStartsAtMs === undefined
    )
      return
    const start = record.raceStartsAtMs
    const elapsed = Math.max(0, nowMs - start)
    const bots = record.bots
    if (bots !== undefined) {
      stepPartyBots(
        bots,
        PARTY_COURSES[record.match.roundIndex] ?? PARTY_COURSES[0],
        Math.min(elapsed, (record.match.finishDeadlineMs ?? Infinity) - record.raceStartsAtMs),
      )
      const states = botStates(bots)
      let finished = false
      this.room = {
        ...this.room,
        players: this.room.players.map((p) => {
          if (!p.bot) return p
          const bot = bots.entries.find((e) => e.racer.id === p.id)
          const candidate = bot?.racer.finishedAtMs ?? null
          const time =
            candidate !== null &&
            (record.match?.finishDeadlineMs == null ||
              start + candidate < record.match.finishDeadlineMs)
              ? candidate
              : null
          let order = p.finishOrder
          if (p.finishedMs === null && time !== null) {
            finished = true
            order = (this.record?.finishSequence ?? 0) + 1
            if (this.record?.match !== undefined)
              this.record = {
                ...this.record,
                finishSequence: order,
                match: {
                  ...this.record.match,
                  finishDeadlineMs:
                    this.record.match.finishDeadlineMs ?? nowMs + PARTY_FINISH_WINDOW_MS,
                },
              }
          }
          return {
            ...p,
            state: states.find((s) => s.id === p.id) ?? p.state,
            finishedMs: time,
            finishOrder: order,
            lastSeenMs: nowMs,
          }
        }),
      }
      if (finished) {
        // The first-finisher deadline is structural authority, never a deferred position checkpoint.
        await this.persist()
        await this.effects([{ kind: "broadcast", message: rosterMessage(this.room) }])
      }
      if (states.length > 0 && nowMs - this.botRelayAtMs >= 66) {
        this.botRelayAtMs = nowMs
        await this.effects([
          { kind: "broadcast", message: { type: "states", serverNowMs: nowMs, players: states } },
        ])
      }
      if (!fromAlarm && states.length > 0 && nowMs - this.botSavedAtMs >= 1000) await this.persist()
    }
    if (
      (this.record?.match?.finishDeadlineMs == null && elapsed >= PARTY_ROUND_MS) ||
      nowMs >= (this.record?.match?.finishDeadlineMs ?? Infinity) ||
      this.room.players.every((p) => p.finishedMs !== null)
    ) {
      this.room = { ...this.room, phase: "finished", phaseEndsAtMs: null }
      await this.effects([
        {
          kind: "broadcast",
          message: { type: "results", results: buildResults(this.room.players) },
        },
      ])
    }
  }

  private async persist(): Promise<void> {
    if (this.record === null || this.room === null) return
    // Persist structure, not a stale replay of a previous high-frequency position.
    const room = { ...this.room, players: this.room.players.map((p) => ({ ...p, state: null })) }
    this.record = { ...this.record, room }
    await this.ports.storage.put("room", this.record)
    this.botSavedAtMs = this.botRelayAtMs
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
    if (this.limits.production && this.record.finalDisplayUntilMs !== undefined)
      deadlines.push(Math.max(this.record.lease.expiresAtMs, this.record.finalDisplayUntilMs))
    if (this.record.budgetStopAtMs !== undefined) deadlines.push(this.record.budgetStopAtMs)
    else if (this.limits.runtimeSecondsPerDay > 0 && this.room.players.some((p) => !p.bot))
      deadlines.push(this.record.runtimeUntilMs ?? nowMs + 60000)
    if (!grace && (this.room.phase === "lobby" || this.room.phase === "finished"))
      deadlines.push(this.record.idleAtMs)
    if (this.room.phase === "countdown" && this.room.phaseEndsAtMs !== null)
      deadlines.push(this.room.phaseEndsAtMs)
    if (this.room.phase === "racing") {
      if (this.record.match?.finishDeadlineMs != null)
        deadlines.push(this.record.match.finishDeadlineMs)
      if (this.record.match !== undefined && this.record.match.finishDeadlineMs === null)
        deadlines.push((this.record.raceStartsAtMs ?? nowMs) + PARTY_ROUND_MS)
      if (this.record.bots?.entries.some((e) => e.racer.finishedAtMs === null))
        deadlines.push(nowMs + 1000)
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
    if (this.limits.production && nowMs >= this.record.lease.expiresAtMs) {
      if (!this.expiryExtensionAllowed(nowMs)) {
        await this.expire("room_expired", nowMs)
        return true
      }
      if (!this.record.graceRace) {
        this.record = { ...this.record, graceRace: true }
        await this.persist()
      }
      return false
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
    const attempts = Math.min(7, (this.record.cleanupAttempts ?? 0) + 1)
    this.record = {
      ...this.record,
      closingReason: this.record.closingReason ?? reason,
      cleanupAttempts: attempts,
    }
    await this.persist()
    // Durable retry remains armed even if this cleanup started from a message or management call.
    // A prolonged Directory outage must not turn five closing rooms into a perpetual 5s write loop.
    const retryAtMs = nowMs + Math.min(300000, 5000 * 2 ** (attempts - 1))
    await this.ports.storage.setAlarm(retryAtMs)
    this.armedAtMs = retryAtMs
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
      await this.cancelCountdown(nowMs)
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
            const results = [
              ...buildResults(
                this.record.racers.map((r) => ({
                  ...r,
                  finishedMs:
                    this.room?.players.find((p) => p.id === r.id)?.finishedMs ?? r.finishedMs,
                })),
              ),
            ]
            if (this.record.match !== undefined) {
              for (let i = 0; i < results.length; i++) {
                const row = results[i]
                if (row?.timeMs === null) results[i] = { ...row, place: 0 }
              }
              for (const entrant of this.record.match.entrants) {
                if (!results.some((r) => r.id === entrant.id))
                  results.push({
                    id: asPlayerId(entrant.id),
                    name: entrant.name,
                    timeMs: null,
                    place: 0,
                  })
              }
            }
            this.record = {
              ...this.record,
              results,
              idleAtMs: Math.min(this.record.lease.expiresAtMs, this.nowMs + this.limits.idleMs),
              ...(this.record.match === undefined
                ? {}
                : {
                    match: scorePartyRound(this.record.match, results),
                    ...(this.limits.production && this.record.match.roundIndex === 2
                      ? {
                          finalDisplayUntilMs:
                            this.record.finalDisplayUntilMs ??
                            Math.min(hardExpiry(this.record.lease), this.nowMs + 30000),
                        }
                      : {}),
                  }),
            }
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
