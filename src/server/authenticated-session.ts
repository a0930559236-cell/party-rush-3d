/** V2 transport authority. All entry points are serialized by the owning DO (and a local queue). */

import { z } from "zod"
import { NET, RUNNER } from "../shared/constants"
import { PARTY_COURSES } from "../shared/party-match"
import {
  type Authenticate,
  authenticateSchema,
  decodePartyCommand,
  PARTY_PROTOCOL_VERSION,
  type PartyContext,
  RECONNECT_MS,
} from "../shared/party-protocol"
import { SUNRISE_SCRAMBLE } from "../shared/sunrise-scramble"
import { partyCourse } from "./party-bots"
import { createHostCredential, digest, equalDigest, verifyHostCredential } from "./room-auth"
import { hardExpiry, type RoomLease } from "./room-directory"
import { RoomSession, type RoomSocket, readAttachment, type SessionPorts } from "./room-session"
import { type Bucket, type RoomLimits, roomLimits, takeToken } from "./server-policy"
import type { ServiceControl } from "./service-control"

type Identity = {
  id: string
  proof: string
  connection: string
  disconnectedUntil: number | null
  order: number
}
type Authority = {
  v: 2
  environment: string
  instance: string
  expires: number
  hostVersion: number
  hostId: string | null
  claimed: boolean
  nextOrder: number
  identities: Identity[]
}
const authoritySchema = z
  .object({
    v: z.literal(2),
    environment: z.enum(["local", "staging", "production"]),
    instance: z.uuid(),
    expires: z.number().int().nonnegative(),
    hostVersion: z.number().int().positive(),
    hostId: z.uuid().nullable(),
    claimed: z.boolean(),
    nextOrder: z.number().int().nonnegative(),
    identities: z
      .array(
        z
          .object({
            id: z.uuid(),
            proof: z.string().regex(/^[a-f0-9]{64}$/),
            connection: z.string().min(1),
            disconnectedUntil: z.number().nullable(),
            order: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(8),
  })
  .strict()
type Envelope = {
  v: 2
  connection: string
  opened: number
  closed: boolean
  seq: number
  authBucket: Bucket
  playerId: string | null
  transport: unknown
}

function envelope(socket: RoomSocket): Envelope | null {
  const value = socket.deserializeAttachment() as Partial<Envelope> | null
  return value?.v === 2 &&
    typeof value.connection === "string" &&
    typeof value.opened === "number" &&
    typeof value.closed === "boolean" &&
    typeof value.seq === "number" &&
    value.authBucket !== undefined &&
    (value.playerId === null || typeof value.playerId === "string")
    ? (value as Envelope)
    : null
}

export class AuthenticatedRoomSession {
  private readonly core: RoomSession
  private authority: Authority | null = null
  private loaded: Promise<void> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private nowMs = 0
  constructor(
    private readonly ports: SessionPorts,
    private readonly environment: string,
    private readonly limits: RoomLimits = roomLimits(),
  ) {
    this.core = new RoomSession(
      {
        ...ports,
        sockets: () => ports.sockets().map((socket) => this.proxy(socket)),
        accept: () => {}, // The raw socket is accepted once, before the authentication challenge.
      },
      limits,
      true,
    )
  }
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.catch(() => {})
    return result
  }
  load(): Promise<void> {
    this.loaded ??= (async () => {
      await this.core.load()
      const parsed = authoritySchema.safeParse(await this.ports.storage.get("authority-v2"))
      const record = this.core.view()
      this.authority =
        parsed.success &&
        record !== null &&
        parsed.data.instance === record.lease.owner?.roomInstanceId &&
        parsed.data.environment === record.lease.owner.environment &&
        parsed.data.expires === hardExpiry(record.lease)
          ? parsed.data
          : null
    })()
    return this.loaded
  }
  initialize(lease: RoomLease, seed: number, now: number): Promise<boolean> {
    return this.serial(async () => {
      this.nowMs = now
      await this.load()
      const existing = this.core.view()
      if (
        existing !== null &&
        existing.lease.token !== lease.token &&
        hardExpiry(existing.lease) <= now &&
        (this.authority === null || !existing.room.hostControlled)
      )
        await this.closeInvalidRoom(now)
      const result = await this.core.initialize(lease, seed, now)
      if (!result) return false
      if (existing?.lease.token === lease.token)
        return this.authority !== null && this.authority.instance === lease.owner?.roomInstanceId
      if (this.authority?.instance === lease.owner?.roomInstanceId) return true
      // Old ownerless reservations can still be cleaned up, but can never elect a host by first arrival.
      this.authority =
        lease.owner === undefined
          ? null
          : {
              v: 2,
              environment: lease.owner.environment,
              instance: lease.owner.roomInstanceId,
              expires: hardExpiry(lease),
              hostVersion: 1,
              hostId: null,
              claimed: false,
              nextOrder: 0,
              identities: [],
            }
      if (this.authority !== null) await this.save()
      return true
    })
  }
  connect(
    socket: RoomSocket,
    connection: string,
    leaseToken: string,
    now: number,
  ): Promise<string | null> {
    return this.serial(async () => {
      this.nowMs = now
      await this.load()
      const record = this.core.view()
      if (record === null || record.lease.token !== leaseToken) return "room_not_found"
      // Fail closed on legacy persisted rooms: no role is inferred from their roster or attachments.
      if (this.authority === null || !record.room.hostControlled) {
        await this.closeInvalidRoom(now)
        return "protocol_upgrade_required"
      }
      if (this.authority.environment !== this.environment) return "environment_mismatch"
      await this.maintenance(now)
      if (this.core.view() === null || now >= this.authority.expires) return "room_not_found"
      const pending = this.ports.sockets().filter((s) => {
        const a = envelope(s)
        return a !== null && !a.closed && a.playerId === null
      })
      if (
        pending.length >= 2 ||
        this.ports.sockets().filter((s) => !envelope(s)?.closed).length >=
          this.limits.maxPlayers + 2
      )
        return "connection_limit"
      socket.serializeAttachment({
        v: 2,
        connection,
        opened: now,
        closed: false,
        seq: 0,
        authBucket: { tokens: 1, atMs: now },
        playerId: null,
        transport: null,
      } satisfies Envelope)
      this.ports.accept(socket)
      this.send(socket, { type: "challenge", expiresAtMs: this.authority.expires })
      await this.schedule(now)
      return null
    })
  }
  message(socket: RoomSocket, raw: string | ArrayBuffer, now: number): Promise<void> {
    return this.serial(async () => {
      this.nowMs = now
      await this.load()
      if (this.core.view() !== null && this.authority === null) {
        await this.closeInvalidRoom(now)
        return
      }
      await this.maintenance(now)
      const a = envelope(socket)
      if (a === null || a.closed || this.authority === null || this.core.view() === null) return
      const bytes =
        typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength
      if (bytes > this.limits.frameBytes) return this.reject(socket, "frame_too_large", now)
      let data: unknown
      try {
        data = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw))
      } catch {
        return this.reject(socket, "protocol", now)
      }
      if (a.playerId === null) {
        const bucket = takeToken(a.authBucket, now, this.limits.controlHz, 1)
        if (bucket === null) return this.reject(socket, "rate_limited", now)
        socket.serializeAttachment({ ...a, authBucket: bucket })
        const parsed = authenticateSchema.safeParse(data)
        if (!parsed.success) return this.reject(socket, "protocol_version_or_authentication", now)
        await this.authenticate(socket, parsed.data, now)
        return
      }
      const identity = this.authority.identities.find(
        (p) => p.id === a.playerId && p.connection === a.connection && p.disconnectedUntil === null,
      )
      if (identity === undefined) return this.reject(socket, "session_replaced", now)
      const command = decodePartyCommand(data)
      const record = this.core.view()
      if (
        command === null ||
        record === null ||
        command.seq <= a.seq ||
        command.roomInstanceId !== this.authority.instance ||
        command.environment !== this.environment ||
        command.raceId !== record.round
      )
        return this.reject(socket, "stale_or_invalid_command", now)
      socket.serializeAttachment({ ...a, seq: command.seq })
      const type = command.payload.type
      if (["start", "restart", "close_room", "set_ai"].includes(type)) {
        // Preserve the core's control bucket and lifetime budget for privileged commands too.
        const attached = readAttachment(this.proxy(socket))
        if (attached === null) return this.reject(socket, "session_missing", now)
        const bucket = takeToken(
          attached.controlBucket,
          now,
          this.limits.controlHz,
          this.limits.controlBurst,
        )
        if (bucket === null || attached.received >= this.limits.messagesPerConnection)
          return this.reject(socket, "rate_limited", now)
        if (
          type !== "restart" ||
          this.authority.hostId !== identity.id ||
          command.hostVersion !== this.authority.hostVersion
        )
          this.proxy(socket).serializeAttachment({
            ...attached,
            controlBucket: bucket,
            received: attached.received + 1,
          })
        if (
          this.authority.hostId !== identity.id ||
          command.hostVersion !== this.authority.hostVersion
        )
          return this.deny(socket, "host_required")
        if (type === "close_room") {
          await this.core.shutdown("host_closed_room", now)
          this.authority = null
          return
        }
        if (command.payload.type === "set_ai") {
          if (!(await this.core.setAI(command.payload.count, now)))
            this.deny(socket, "ai_settings_not_allowed")
          await this.schedule(now)
          return
        }
        if (type === "start" && this.core.onlineHumans() < 2)
          return this.deny(socket, "minimum_humans")
        if (type === "start") {
          const failure = this.core.startFailure(now)
          if (failure !== null) return this.deny(socket, failure)
          const allOnline =
            record.room.players.filter((p) => !p.bot).length >= 2 &&
            record.room.players.every(
              (p) =>
                p.bot ||
                this.authority?.identities.some(
                  (i) => i.id === p.id && i.disconnectedUntil === null,
                ),
            )
          const started = allOnline && (await this.core.start(identity.id, now))
          if (this.core.view() === null) {
            this.authority = null
            return
          }
          if (!started) this.deny(socket, "start_not_allowed")
          await this.schedule(now)
          return
        }
        if (!this.core.restartAllowed(now)) {
          this.proxy(socket).serializeAttachment({
            ...attached,
            controlBucket: bucket,
            received: attached.received + 1,
          })
          return this.deny(socket, "restart_not_allowed")
        }
      }
      if (type === "leave") {
        await this.depart(socket, now, true)
        return
      }
      let payload = command.payload
      if (payload.type === "finish") {
        if (record.match?.finishDeadlineMs != null && now >= record.match.finishDeadlineMs) {
          await this.core.alarm(now)
          // Still consume the existing control budget; a late finish cannot score.
          await this.core.message(this.proxy(socket), JSON.stringify(payload), now)
          await this.schedule(now)
          return
        }
        const player = record.room.players.find((p) => p.id === identity.id),
          state = player?.state
        const course =
          record.match === undefined
            ? SUNRISE_SCRAMBLE
            : partyCourse(PARTY_COURSES[record.match.roundIndex] ?? PARTY_COURSES[0])
        const finish = course.finish,
          start = record.raceStartsAtMs
        if (player?.finishedMs !== null && player?.finishedMs !== undefined) {
          // The reducer deduplicates this, but it must still consume the normal control budget.
          await this.core.message(this.proxy(socket), JSON.stringify(payload), now)
          if (readAttachment(this.proxy(socket))?.closed) await this.depart(socket, now, true)
          await this.schedule(now)
          return
        }
        if (
          record.room.phase !== "racing" ||
          start === undefined ||
          now < start ||
          payload.timeMs < 0 ||
          state === null ||
          state === undefined ||
          now - (player?.lastSeenMs ?? 0) > 2000 ||
          state.cp !== course.checkpoints.at(-1)?.index ||
          Math.abs(state.p[0] - finish.center.x) > finish.halfExtents.x + RUNNER.radius ||
          Math.abs(state.p[1] - finish.center.y) > finish.halfExtents.y + RUNNER.radius ||
          Math.abs(state.p[2] - finish.center.z) > finish.halfExtents.z + RUNNER.radius
        ) {
          const attached = readAttachment(this.proxy(socket))
          if (attached === null) return this.reject(socket, "session_missing", now)
          const bucket = takeToken(
            attached.controlBucket,
            now,
            this.limits.controlHz,
            this.limits.controlBurst,
          )
          if (bucket === null || attached.received >= this.limits.messagesPerConnection)
            return this.reject(socket, "rate_limited", now)
          this.proxy(socket).serializeAttachment({
            ...attached,
            controlBucket: bucket,
            received: attached.received + 1,
          })
          return this.deny(socket, "finish_not_verified")
        }
        payload = { type: "finish", timeMs: Math.round(now - start) }
      }
      await this.core.message(this.proxy(socket), JSON.stringify(payload), now)
      if (this.core.view() === null) {
        this.authority = null
        return
      }
      // Reducer timeouts and rate-limit rejects revoke the corresponding active generation.
      if (readAttachment(this.proxy(socket))?.closed) await this.depart(socket, now, true)
      await this.schedule(now)
    })
  }
  leave(socket: RoomSocket, now: number): Promise<void> {
    return this.serial(async () => {
      this.nowMs = now
      await this.load()
      await this.depart(socket, now, false)
    })
  }
  alarm(now: number): Promise<void> {
    return this.serial(async () => {
      this.nowMs = now
      await this.load()
      if (this.core.view() !== null && this.authority === null) {
        await this.closeInvalidRoom(now)
        return
      }
      await this.maintenance(now)
      await this.core.alarm(now)
      // Core stale-player removal must also revoke authority, including a silently dead host.
      await this.prune(now)
      await this.schedule(now)
    })
  }
  applyControl(token: string, control: ServiceControl, now: number): Promise<boolean> {
    return this.serial(async () => {
      this.nowMs = now
      await this.load()
      if (this.core.view() !== null && this.authority === null) {
        if (this.core.view()?.lease.token !== token) return false
        await this.closeInvalidRoom(now)
        return true
      }
      const result = await this.core.applyControl(token, control, now)
      if (this.core.view() === null) this.authority = null
      await this.schedule(now)
      return result
    })
  }
  private context(): PartyContext | null {
    const a = this.authority,
      record = this.core.view()
    return a === null || record === null
      ? null
      : {
          version: PARTY_PROTOCOL_VERSION,
          roomInstanceId: a.instance,
          environment: a.environment,
          raceId: record.round,
          hostVersion: a.hostVersion,
          hostId: a.hostId,
          roomExpiresAtMs: record.lease.expiresAtMs,
          course:
            record.match === undefined
              ? "sunrise-scramble"
              : (PARTY_COURSES[record.match.roundIndex] ?? PARTY_COURSES[0]),
          ...(record.match === undefined ? {} : { match: record.match }),
          serverNowMs: this.nowMs,
          raceStartsAtMs: record.raceStartsAtMs ?? null,
          grid: (record.room.phase === "lobby"
            ? record.room.players
            : (record.racers ?? record.room.players)
          ).map((p) => p.id),
        }
  }
  private async closeInvalidRoom(now: number): Promise<void> {
    // Legacy attachments cannot be reconstructed as v2 identities, but their raw sockets must close too.
    await this.ports.storage.setAlarm(now + 5000)
    for (const socket of this.ports.sockets()) {
      if ((socket.readyState ?? 1) >= 2) continue
      try {
        socket.send(
          JSON.stringify({
            type: "error",
            code: "protocol_upgrade_required",
            message: "Recreate this room with protocol v2",
          }),
        )
      } catch {
        /* Still attempt the close; no untrusted frame or capability is logged. */
      }
      socket.close(1001, "protocol_upgrade_required")
    }
    await this.core.shutdown("protocol_upgrade_required", now)
    this.authority = null
  }
  private send(socket: RoomSocket, message: object): void {
    const context = this.context()
    // Do not repeat score history on every high-frequency position frame.
    if (context !== null && "type" in message && message.type === "states") delete context.match
    socket.send(JSON.stringify({ ...message, ...context }))
  }
  private proxy(socket: RoomSocket): RoomSocket {
    return {
      get readyState() {
        return socket.readyState ?? 1
      },
      deserializeAttachment: () => envelope(socket)?.transport ?? null,
      serializeAttachment: (transport) => {
        const a = envelope(socket)
        if (a !== null) socket.serializeAttachment({ ...a, transport })
      },
      send: (raw) => this.send(socket, JSON.parse(raw)),
      close: (code, reason) => {
        const a = envelope(socket)
        if (a !== null) socket.serializeAttachment({ ...a, closed: true })
        socket.close(code, reason)
      },
    }
  }
  private async save(): Promise<void> {
    if (
      this.authority !== null &&
      this.core.view() !== null &&
      this.core.view()?.closingReason === undefined
    )
      await this.ports.storage.put("authority-v2", this.authority)
  }
  private async proof(credential: string, id: string): Promise<string> {
    const a = this.authority
    return digest(
      JSON.stringify([
        "party-recovery-v2",
        a?.environment,
        a?.instance,
        a?.expires,
        id,
        credential,
      ]),
    )
  }
  private async authenticate(
    socket: RoomSocket,
    request: Authenticate,
    now: number,
  ): Promise<void> {
    const a = this.authority,
      pending = envelope(socket),
      record = this.core.view()
    if (a === null || pending === null || record === null) return
    if (
      request.roomInstanceId !== a.instance ||
      request.environment !== a.environment ||
      request.raceId !== record.round ||
      now >= a.expires
    )
      return this.reject(socket, "authentication_failed", now)
    let identity: Identity | undefined
    const resumed = request.resumeCredential !== undefined
    if (request.resumeCredential !== undefined) {
      // At most eight hashes; no plaintext recovery secret survives this method.
      for (const item of a.identities) {
        if (await equalDigest(item.proof, await this.proof(request.resumeCredential, item.id))) {
          identity = item
          break
        }
      }
      if (
        identity === undefined ||
        (identity.disconnectedUntil !== null && now >= identity.disconnectedUntil) ||
        !record.room.players.some((p) => p.id === identity?.id)
      )
        return this.reject(socket, "recovery_rejected", now)
    } else {
      if (record.room.phase !== "lobby" || now >= record.lease.expiresAtMs)
        return this.reject(socket, "race_in_progress", now)
      if (a.identities.length >= this.limits.maxPlayers)
        return this.reject(socket, "room_full", now)
      if (request.hostCredential !== undefined) {
        if (
          a.claimed ||
          request.hostVersion !== a.hostVersion ||
          record.lease.owner === undefined ||
          !(await verifyHostCredential(
            request.hostCredential,
            record.lease.owner,
            this.environment,
            a.instance,
            now,
          ))
        )
          return this.reject(socket, "host_authentication_failed", now)
      }
      identity = {
        id: crypto.randomUUID(),
        proof: "",
        connection: pending.connection,
        disconnectedUntil: null,
        order: a.nextOrder,
      }
    }
    // Rotation makes parallel reuse of a recovery token fail. Invalidate the previous socket before admission.
    const previousConnection = identity.connection
    if (resumed) {
      this.authority = {
        ...a,
        identities: a.identities.map((p) =>
          p.id === identity?.id ? { ...p, disconnectedUntil: now + RECONNECT_MS } : p,
        ),
      }
      await this.save()
    }
    if (resumed)
      for (const peer of this.ports.sockets()) {
        const attached = envelope(peer)
        if (peer !== socket && attached?.connection === previousConnection) {
          const transport = readAttachment(this.proxy(peer))
          if (transport !== null)
            this.proxy(peer).serializeAttachment({ ...transport, closed: true })
          peer.serializeAttachment({ ...envelope(peer), closed: true })
          peer.close(1008, "session_replaced")
        }
      }
    const credential = createHostCredential()
    const updated: Identity = {
      ...identity,
      proof: await this.proof(credential, identity.id),
      connection: pending.connection,
      disconnectedUntil: null,
    }
    // Prepare the authenticated envelope; core acceptance is a no-op on the already accepted raw socket.
    socket.serializeAttachment({ ...pending, playerId: updated.id })
    const failure = await this.core.connect(
      this.proxy(socket),
      updated.id,
      record.lease.token,
      now,
      resumed,
    )
    if (failure !== null) return this.reject(socket, failure, now)
    if (!resumed)
      await this.core.message(
        this.proxy(socket),
        JSON.stringify({
          type: "join",
          name: request.name,
          mode: "party",
          colorIndex: request.colorIndex,
        }),
        now,
      )
    if (readAttachment(this.proxy(socket))?.closed) return this.reject(socket, "join_rejected", now)
    this.authority = {
      ...a,
      nextOrder: a.nextOrder + (resumed ? 0 : 1),
      claimed: a.claimed || request.hostCredential !== undefined,
      hostId: request.hostCredential === undefined ? a.hostId : updated.id,
      identities: [...a.identities.filter((p) => p.id !== updated.id), updated],
    }
    await this.core.retainPlayer(updated.id, now, true)
    await this.save()
    this.send(socket, {
      type: "session",
      you: updated.id,
      resumeCredential: credential,
      expiresAtMs: a.expires,
      resumed,
    })
    this.broadcastAuthority()
    const results = this.core.view()?.results
    if (this.core.view()?.room.phase === "finished" && results !== undefined && results.length > 0)
      this.send(socket, { type: "results", results })
    await this.schedule(now)
  }
  private broadcastAuthority(): void {
    for (const peer of this.ports.sockets()) {
      const p = envelope(peer)
      if (p !== null && !p.closed && p.playerId !== null)
        this.send(peer, {
          type: "authority",
          members:
            this.authority?.identities.map((i) => ({
              id: i.id,
              connected: i.disconnectedUntil === null,
            })) ?? [],
        })
    }
  }
  private async depart(socket: RoomSocket, now: number, revoke: boolean): Promise<void> {
    const a = envelope(socket)
    if (a === null || this.authority === null) return
    if (this.core.view() === null) {
      this.authority = null
      return
    }
    const identity = this.authority.identities.find(
      (p) => p.id === a.playerId && p.connection === a.connection,
    )
    socket.serializeAttachment({ ...a, closed: true })
    const attached = readAttachment(this.proxy(socket))
    if (attached !== null) this.proxy(socket).serializeAttachment({ ...attached, closed: true })
    if (identity === undefined || identity.disconnectedUntil !== null) return
    this.authority = {
      ...this.authority,
      identities: this.authority.identities.map((p) =>
        p === identity ? { ...p, disconnectedUntil: revoke ? now : now + RECONNECT_MS } : p,
      ),
    }
    await this.core.retainPlayer(identity.id, now)
    await this.core.cancelCountdown(now)
    await this.save()
    this.broadcastAuthority()
    if (revoke) {
      socket.close(1000, "left")
      await this.maintenance(now)
    }
    await this.schedule(now)
  }
  private async maintenance(now: number): Promise<void> {
    if (this.authority === null || this.core.view() === null) return
    await this.prune(now)
    if (this.authority === null || this.core.view() === null) return
    const record = this.core.view()
    if (
      record?.closingReason !== undefined ||
      now >= this.authority.expires ||
      (now >= (record?.lease.expiresAtMs ?? 0) &&
        record?.room.phase !== "racing" &&
        !record?.graceRace &&
        !this.core.expiryExtensionAllowed(now))
    ) {
      await this.core.shutdown(
        record?.closingReason ??
          (record !== null && now >= hardExpiry(record.lease) && record.lease.graceMs > 0
            ? "room_grace_expired"
            : "room_expired"),
        now,
      )
      this.authority = null
      return
    }
    for (const socket of this.ports.sockets()) {
      const attached = envelope(socket),
        core = readAttachment(this.proxy(socket))
      if (
        attached !== null &&
        !attached.closed &&
        attached.playerId !== null &&
        core !== null &&
        now > core.lastSeenMs + NET.timeoutSec * 1000 &&
        record?.room.phase === "racing" &&
        record.room.players.find((p) => p.id === attached.playerId)?.finishedMs === null
      ) {
        await this.depart(socket, now, false)
        socket.close(1001, "connection_timeout")
      }
    }
    // A crash can leave an online identity without a surviving socket or a joined core record
    // without its authority commit. Neither may be used to infer a new host.
    let changed = false
    for (const identity of this.authority.identities) {
      if (
        identity.disconnectedUntil === null &&
        !this.ports.sockets().some((s) => {
          const a = envelope(s)
          return (
            a !== null &&
            !a.closed &&
            a.connection === identity.connection &&
            a.playerId === identity.id
          )
        })
      ) {
        identity.disconnectedUntil = now + RECONNECT_MS
        await this.core.retainPlayer(identity.id, now)
        changed = true
      }
    }
    if (changed) await this.save()
    for (const socket of this.ports.sockets()) {
      const attached = envelope(socket)
      if (
        attached !== null &&
        !attached.closed &&
        attached.playerId === null &&
        now >= attached.opened + this.limits.joinMs
      ) {
        socket.serializeAttachment({ ...attached, closed: true })
        socket.close(1008, "authentication_timeout")
      }
    }
    const expired = this.authority.identities.filter(
      (p) => p.disconnectedUntil !== null && now >= p.disconnectedUntil,
    )
    for (const id of expired) {
      const peer = this.ports.sockets().find((s) => envelope(s)?.connection === id.connection)
      // Cloudflare removes closed WebSockets from getWebSockets(); synthesize only a private core attachment.
      const proxy = peer === undefined ? this.detached(id.id, now) : this.proxy(peer)
      await this.core.leave(proxy, now)
    }
    if (this.core.view() === null) {
      this.authority = null
      return
    }
    if (expired.length > 0) {
      this.authority = {
        ...this.authority,
        identities: this.authority.identities.filter((p) => !expired.some((e) => e.id === p.id)),
      }
      await this.elect(now)
      await this.save()
    }
  }
  private async elect(now: number): Promise<void> {
    const a = this.authority
    if (a === null || !a.claimed || a.identities.some((p) => p.id === a.hostId)) return
    const next = a.identities
      .filter(
        (p) =>
          p.disconnectedUntil === null &&
          this.ports.sockets().some((socket) => {
            const s = envelope(socket)
            return (
              s !== null &&
              !s.closed &&
              s.playerId === p.id &&
              s.connection === p.connection &&
              (socket.readyState ?? 1) < 2 &&
              readAttachment(this.proxy(socket))?.joined === true
            )
          }),
      )
      .sort((p, q) => p.order - q.order)[0]
    if (next === undefined) {
      await this.core.shutdown("host_unavailable", now)
      this.authority = null
      return
    }
    this.authority = { ...a, hostId: next.id, hostVersion: a.hostVersion + 1 }
    await this.save()
    this.broadcastAuthority()
  }
  private async prune(now: number): Promise<void> {
    const record = this.core.view(),
      a = this.authority
    if (record === null) {
      this.authority = null
      return
    }
    if (a === null) return
    for (const player of record.room.players) {
      if (!player.bot && !a.identities.some((p) => p.id === player.id))
        await this.core.leave(this.detached(player.id, now), now)
    }
    if (this.core.view() === null) {
      this.authority = null
      return
    }
    const valid = a.identities.filter((p) => record.room.players.some((r) => r.id === p.id))
    if (valid.length !== a.identities.length) {
      this.authority = { ...a, identities: valid }
      await this.elect(now)
      await this.save()
    }
  }
  private detached(id: string, now: number): RoomSocket {
    return {
      deserializeAttachment: () => ({
        v: 1,
        playerId: id,
        token: this.core.view()?.lease.token,
        joined: true,
        closed: false,
        openedAtMs: now,
        lastSeenMs: now,
        round: this.core.view()?.round,
        received: 0,
        stateBucket: { tokens: 0, atMs: now },
        controlBucket: { tokens: 0, atMs: now },
        state: null,
      }),
      serializeAttachment: () => {},
      send: () => {},
      close: () => {},
    }
  }
  private async schedule(now: number): Promise<void> {
    if (this.authority === null || this.core.view() === null) return
    const deadlines = this.authority.identities.flatMap((p) =>
      p.disconnectedUntil === null ? [] : [p.disconnectedUntil],
    )
    for (const socket of this.ports.sockets()) {
      const a = envelope(socket)
      if (a !== null && !a.closed && a.playerId === null)
        deadlines.push(a.opened + this.limits.joinMs)
    }
    if (deadlines.length === 0) return
    const next = Math.max(now + 1, Math.min(...deadlines)),
      armed = await this.ports.storage.getAlarm()
    if (armed === null || armed > next) await this.ports.storage.setAlarm(next)
  }
  private deny(socket: RoomSocket, code: string): void {
    this.send(socket, { type: "error", code, message: code })
  }
  private async reject(socket: RoomSocket, code: string, now: number): Promise<void> {
    this.deny(socket, code)
    await this.depart(socket, now, true)
    const a = envelope(socket)
    if (a !== null) socket.serializeAttachment({ ...a, closed: true })
    socket.close(1008, code)
  }
}
