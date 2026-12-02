/** V2 orchestration. Capabilities stay inside this private transport layer. */
import { z } from "zod"
import type { MatchSettings } from "../shared/party-match"
import type { PartyContext, PartyServerMessage } from "../shared/party-protocol"
import type { ClientMessage } from "../shared/protocol"
import type { RaceResult, RemoteRunnerState, RoomPhase, RoomSnapshot } from "../shared/room"
import { asPlayerId, type PlayerId, RUNNER_STATES } from "../shared/types"
import { NetClient } from "./net"
import { accessMessage, PartyAccess, PartyAccessError } from "./party-access"
import { apiUrl } from "./server-config"

export function partyFailureText(code: string, message: string): string {
  return code === "service_paused" ? message : `${code}: ${message}`
}
export type PartySync = {
  context: PartyContext
  resumed: boolean
  selfState: RemoteRunnerState | null
}
export type PartyAuthority = {
  context: PartyContext
  you: string
  maxPlayers?: number
  members: readonly { id: string; connected: boolean }[]
}
export type PartyEvents = {
  onWelcome(you: PlayerId, snapshot: RoomSnapshot, seed: number, sync?: PartySync): void
  onRoster(snapshot: RoomSnapshot): void
  onPhase(
    phase: RoomPhase,
    phaseEndsAtMs: number | null,
    serverNowMs: number,
    context?: PartyContext,
  ): void
  onStates(players: readonly RemoteRunnerState[]): void
  onResults(results: readonly RaceResult[]): void
  onFailure(message: string): void
  onClosed(reason: string): void
  onAuthority?(authority: PartyAuthority): void
  onStatus?(text: string, connected: boolean): void
}
const recoverySchema = z.object({
  code: z.string().regex(/^[0-9]{4}$/),
  name: z.string().min(1).max(16),
  colorIndex: z.number().int().min(0).max(7),
  credential: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  roomInstanceId: z.uuid(),
  environment: z.string(),
  raceId: z.number().int().nonnegative(),
  playerId: z.string(),
  expiresAtMs: z.number(),
  lastState: z
    .object({
      id: z.string().transform(asPlayerId),
      p: z.tuple([z.number(), z.number(), z.number()]),
      v: z.tuple([z.number(), z.number(), z.number()]),
      yaw: z.number(),
      st: z.enum(RUNNER_STATES),
      cp: z.number(),
    })
    .nullable(),
})
type Recovery = Omit<z.infer<typeof recoverySchema>, "lastState"> & {
  lastState: RemoteRunnerState | null
}
const terminal = new Set([
  "host_closed_room",
  "room_closed",
  "room_expired",
  "room_grace_expired",
  "service_terminated",
  "host_unavailable",
  "recovery_rejected",
  "authentication_failed",
  "host_authentication_failed",
  "session_replaced",
  "connection_limit",
  "protocol_upgrade_required",
  "runtime_budget_exhausted",
  "runtime_budget_unavailable",
])
const publicContext = (m: PartyContext): PartyContext => ({
  version: 3,
  roomInstanceId: m.roomInstanceId,
  environment: m.environment,
  raceId: m.raceId,
  hostVersion: m.hostVersion,
  hostId: m.hostId,
  roomExpiresAtMs: m.roomExpiresAtMs,
  course: m.course,
  serverNowMs: m.serverNowMs,
  raceStartsAtMs: m.raceStartsAtMs,
  grid: [...m.grid],
  ...(m.match === undefined ? {} : { match: m.match }),
})

export class PartyLink {
  private client: NetClient | null = null
  private contextValue: PartyContext | null = null
  private recovery: Recovery | null = null
  private profile = { name: "玩家", colorIndex: 0 }
  private code = ""
  private generation = 0
  private controller: AbortController | null = null
  private busy = false
  private online = false
  private stopped = false
  private welcome: Extract<PartyServerMessage, { type: "welcome" }> | null = null
  private pendingRoster: RoomSnapshot | null = null
  private members: PartyAuthority["members"] = []
  private lastSaved = 0
  private environment = ""
  private maxPlayers = 8
  private createdInstance: string | undefined
  private readonly access: PartyAccess
  private readonly storageKey = `party-v2:${apiUrl("/api/config")}`
  constructor(
    private readonly events: PartyEvents,
    access?: PartyAccess,
  ) {
    this.access = access ?? new PartyAccess({ status: (text) => this.status(text, false) })
    try {
      const raw: unknown = JSON.parse(sessionStorage.getItem(this.storageKey) ?? "null")
      const parsed = recoverySchema.safeParse(raw)
      if (parsed.success && parsed.data.expiresAtMs > Date.now()) this.recovery = parsed.data
    } catch {
      /* Storage may be disabled. Memory recovery still works. */
    }
  }
  get active(): boolean {
    return this.client !== null || this.busy
  }
  get connected(): boolean {
    return this.online
  }
  get isHost(): boolean {
    return this.online && this.contextValue?.hostId === this.recovery?.playerId
  }
  get context(): PartyContext | null {
    return this.contextValue
  }
  get savedCode(): string | null {
    return this.recovery?.code ?? null
  }
  get you(): string | null {
    return this.recovery?.playerId ?? null
  }
  private status(text: string, online: boolean): void {
    this.online = online
    this.events.onStatus?.(text, online)
  }
  private save(): void {
    try {
      if (this.recovery === null) sessionStorage.removeItem(this.storageKey)
      else sessionStorage.setItem(this.storageKey, JSON.stringify(this.recovery))
    } catch {
      /* Never log a credential. */
    }
  }
  async join(code: string | null, join: ClientMessage, settings?: MatchSettings): Promise<void> {
    if (this.busy || join.type !== "join") return
    this.cancel()
    const generation = ++this.generation
    this.busy = true
    this.stopped = false
    this.controller = new AbortController()
    this.profile = { name: join.name.trim() || "玩家", colorIndex: join.colorIndex }
    try {
      const config = await this.access.config(this.controller.signal)
      this.environment = config.environment
      this.maxPlayers = config.maxPlayers
      this.createdInstance = undefined
      let hostCredential: string | undefined
      if (code === null) {
        const created = await this.access.create(this.controller.signal, settings)
        code = created.code
        hostCredential = created.hostCredential
        this.createdInstance = created.roomInstanceId
      }
      if (!/^[0-9]{4}$/.test(code)) throw new PartyAccessError("room_not_found")
      this.code = code
      const saved =
        this.recovery?.code === code && this.recovery.environment === config.environment
          ? this.recovery
          : null
      if (saved !== null) this.profile = { name: saved.name, colorIndex: saved.colorIndex }
      else {
        this.recovery = null
        this.save()
      }
      if (generation !== this.generation) return
      await this.connect(generation, hostCredential, saved)
    } catch (error) {
      if (generation === this.generation && !this.stopped)
        this.status(
          error instanceof PartyAccessError ? error.message : accessMessage("network"),
          false,
        )
    } finally {
      if (generation === this.generation) this.busy = false
    }
  }
  private async connect(
    generation: number,
    hostCredential: string | undefined,
    recovery: Recovery | null,
  ): Promise<void> {
    this.welcome = null
    this.pendingRoster = null
    const client = new NetClient({
      onMessage: (message) => {
        if (generation === this.generation) this.dispatch(message)
      },
      onClose: (reason) => {
        if (generation === this.generation && !this.stopped) void this.reconnect(generation, reason)
      },
      onError: () => {
        if (!this.stopped) this.status(accessMessage("network"), false)
      },
    })
    this.client = client
    this.status(recovery === null ? "連線中…" : "重新連線中…", false)
    await client.connect(this.code, {
      ...this.profile,
      expected: {
        environment: this.environment,
        ...(this.createdInstance !== undefined ? { roomInstanceId: this.createdInstance } : {}),
      },
      ...(hostCredential !== undefined ? { hostCredential } : {}),
      ...(recovery !== null ? { recovery } : {}),
    })
    if (generation !== this.generation) client.close()
  }
  private async reconnect(generation: number, reason: string): Promise<void> {
    this.online = false
    if (terminal.has(reason) || this.recovery === null || this.stopped) {
      this.end(reason)
      return
    }
    if (this.busy) return
    this.busy = true
    const deadline = Date.now() + 28000
    try {
      for (let i = 0; i < 6 && Date.now() < deadline; i++) {
        if (generation !== this.generation || this.stopped || this.recovery === null) return
        this.status("連線中斷，重新連線中…", false)
        await new Promise<void>((done) => setTimeout(done, Math.min(4000, 1000 * 2 ** i)))
        try {
          await this.connect(generation, undefined, this.recovery)
          return
        } catch {
          this.client?.close()
          if (this.stopped) return
        }
      }
      this.end("recovery_rejected")
    } finally {
      if (generation === this.generation) this.busy = false
    }
  }
  private end(reason: string): void {
    this.stopped = true
    this.client?.close()
    this.client = null
    this.recovery = null
    this.save()
    this.status(accessMessage(reason), false)
    this.events.onClosed(accessMessage(reason))
  }
  cancel(): void {
    this.generation++
    this.controller?.abort()
    this.client?.close()
    this.client = null
    this.busy = false
    this.online = false
  }
  close(): void {
    this.cancel()
    this.recovery = null
    this.save()
    this.contextValue = null
  }
  suspend(): void {
    this.save()
    this.cancel()
  }
  leave(): void {
    this.client?.send({ type: "leave" })
    this.close()
    this.status("", false)
  }
  start(): void {
    if (this.isHost) this.send({ type: "start" })
  }
  closeRoom(): void {
    if (this.isHost) this.send({ type: "close_room" })
  }
  setAI(count: number): void {
    if (this.isHost) this.send({ type: "set_ai", count })
  }
  send(
    message: ClientMessage | { type: "start" | "close_room" } | { type: "set_ai"; count: number },
  ): void {
    if (["start", "restart", "close_room", "set_ai"].includes(message.type) && !this.isHost) return
    this.client?.send(message)
    if (message.type === "state" && this.recovery !== null)
      this.recovery.lastState = { ...message, id: asPlayerId(this.recovery.playerId) }
  }
  sendState(nowMs: number, message: ClientMessage): void {
    this.client?.sendState(nowMs, message)
    if (message.type === "state" && this.recovery !== null) {
      this.recovery.lastState = { ...message, id: asPlayerId(this.recovery.playerId) }
      if (Date.now() - this.lastSaved >= 1000) {
        this.lastSaved = Date.now()
        this.save()
      }
    }
  }
  private authority(): void {
    if (this.contextValue !== null && this.recovery !== null)
      this.events.onAuthority?.({
        context: this.contextValue,
        you: this.recovery.playerId,
        maxPlayers: this.maxPlayers,
        members: this.members,
      })
  }
  private dispatch(message: PartyServerMessage): void {
    const previousMatch = this.contextValue?.match
    this.contextValue = {
      ...publicContext(message),
      ...(message.match === undefined && previousMatch !== undefined
        ? { match: previousMatch }
        : {}),
    }
    if (this.recovery !== null) this.recovery.raceId = message.raceId
    switch (message.type) {
      case "challenge":
        return
      case "welcome":
        this.welcome = message
        return
      case "session": {
        const welcome = this.welcome
        if (welcome === null) {
          this.end("recovery_rejected")
          return
        }
        const previous = this.recovery,
          snapshot = this.pendingRoster ?? welcome.snapshot
        this.recovery = {
          code: this.code,
          ...this.profile,
          credential: message.resumeCredential,
          roomInstanceId: message.roomInstanceId,
          environment: message.environment,
          raceId: message.raceId,
          playerId: message.you,
          expiresAtMs: message.expiresAtMs,
          lastState: message.resumed ? (previous?.lastState ?? null) : null,
        }
        this.save()
        this.access.complete()
        this.status("已連線", true)
        this.events.onWelcome(asPlayerId(message.you), snapshot, welcome.seed, {
          context: publicContext(message),
          resumed: message.resumed,
          selfState:
            snapshot.players.find((p) => p.id === message.you)?.state ?? this.recovery.lastState,
        })
        this.events.onRoster(snapshot)
        this.authority()
        return
      }
      case "authority":
        this.members = message.members
        this.authority()
        return
      case "roster":
        if (this.online) this.events.onRoster(message.snapshot)
        else this.pendingRoster = message.snapshot
        this.authority()
        return
      case "phase":
        if (message.phase === "lobby") this.status("已連線", this.online)
        if (this.recovery !== null) {
          this.recovery.raceId = message.raceId
          if (message.phase === "countdown") this.recovery.lastState = null
          this.save()
        }
        this.authority()
        this.events.onPhase(
          message.phase,
          message.phaseEndsAtMs,
          message.serverNowMs,
          publicContext(message),
        )
        return
      case "states":
        if (this.online) this.events.onStates(message.players)
        return
      case "results":
        this.authority()
        this.events.onResults(message.results)
        return
      case "error":
        if (terminal.has(message.code)) {
          this.end(message.code)
          return
        }
        this.status(accessMessage(message.code), this.online)
        if (message.code === "finish_not_verified")
          this.events.onFailure(accessMessage(message.code))
        return
    }
  }
}
