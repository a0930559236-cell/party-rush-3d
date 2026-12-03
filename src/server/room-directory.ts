/** This Worker's bounded registry and durable control state; never reads account analytics. */
import { z } from "zod"
import { DEFAULT_MATCH_SETTINGS, matchSettingsSchema } from "../shared/party-match"
import { generateRoomCode } from "../shared/room"
import {
  bindRoomOwner,
  PUBLIC_PENDING_MS,
  PUBLIC_RECEIPT_MS,
  PUBLIC_REQUEST_MS,
  type PublicAttempt,
  type PublicClaim,
  type PublicReference,
  roomOwnerSchema,
} from "./room-auth"
import {
  type Bucket,
  type RoomLimits,
  type RuntimeLoad,
  roomLimits,
  runtimeChargeSeconds,
  takeToken,
} from "./server-policy"
import {
  type ControlCommand,
  controlSchema,
  INITIAL_CONTROL,
  type ServiceControl,
} from "./service-control"

/** Short-lived management command, distinct from a browser host ticket. */
export const creationCommandSchema = z
  .object({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
    issuedAtMs: z.number().int().nonnegative(),
    ownerProof: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    environment: z.enum(["local", "staging", "production"]).optional(),
  })
  .strict()
export type CreationCommand = z.infer<typeof creationCommandSchema>
export const CREATION_REQUEST_MS = 60_000

export const leaseSchema = z.object({
  // Legacy leases must remain readable for cleanup; public ingress is numeric-only.
  code: z.string().regex(/^(?:[0-9]{4}|[A-HJ-NP-Z]{4})$/),
  token: z.string().min(1),
  createdAtMs: z.number(),
  expiresAtMs: z.number(),
  graceMs: z.number().int().min(0).max(600000).default(0),
  control: controlSchema.default(INITIAL_CONTROL),
  owner: roomOwnerSchema.optional(),
  matchSettings: matchSettingsSchema.optional(),
})
export type RoomLease = z.infer<typeof leaseSchema>
export const hardExpiry = (lease: RoomLease): number => lease.expiresAtMs + lease.graceMs
export interface RecordStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
}
type StoredLease = RoomLease & { readonly confirmed: boolean; readonly quotaDay: string }
type Receipt = {
  readonly command: ControlCommand
  readonly control: ServiceControl
  readonly pending: readonly RoomLease[]
}
type DirectoryRecord = {
  readonly day: string
  readonly usedCodes: readonly string[]
  readonly createdCount: number
  readonly attempts: number
  readonly leases: readonly StoredLease[]
  readonly control: ServiceControl
  readonly receipts: readonly Receipt[]
  readonly publicAttempts: readonly PublicAttempt[]
  readonly publicDay: string
  readonly publicCount: number
  readonly creationRates: readonly { key: string; bucket: Bucket }[]
  readonly creationGlobal: Bucket
  readonly runtimeDay: string
  readonly runtimeSeconds: number
  readonly runtimeGrants: readonly { token: string; slot: number; seconds?: number }[]
  readonly creationRequests: readonly (CreationCommand & {
    readonly code: string
    readonly token: string
  })[]
}
export type Reservation =
  | { readonly kind: "reserved"; readonly lease: RoomLease }
  | {
      readonly kind: "limited"
      readonly reason:
        | "active_rooms"
        | "daily_rooms"
        | "code_collision"
        | "daily_attempts"
        | "service_paused"
        | "creation_request_expired"
        | "creation_request_conflict"
        | "creation_request_used"
    }
export type ControlUpdate =
  | { readonly kind: "accepted"; readonly receipt: Receipt }
  | { readonly kind: "conflict" }

export type PublicClaimResult =
  | { readonly kind: "verify"; readonly claimId: string }
  | { readonly kind: "pending" }
  | { readonly kind: "complete"; readonly lease: RoomLease }
  | {
      readonly kind: "limited"
      readonly reason:
        | "creation_request_expired"
        | "creation_request_conflict"
        | "creation_request_used"
        | "turnstile_replayed"
        | "public_verification_limit"
        | "creation_rate_limited"
        | "creation_identity_unavailable"
        | "runtime_budget_exhausted"
        | "service_paused"
    }

export class RoomDirectory {
  private record: DirectoryRecord | null = null
  private loaded: Promise<void> | null = null
  constructor(
    private readonly storage: RecordStorage,
    private readonly limits: RoomLimits = roomLimits(),
  ) {}
  private load(): Promise<void> {
    this.loaded ??= this.storage.get<DirectoryRecord>("directory").then((stored) => {
      // Preserve pre-1C registries. Existing leases are considered confirmed, never refundable.
      this.record =
        stored === undefined
          ? {
              day: "",
              usedCodes: [],
              createdCount: 0,
              attempts: 0,
              leases: [],
              control: INITIAL_CONTROL,
              receipts: [],
              creationRequests: [],
              publicAttempts: [],
              publicDay: "",
              publicCount: 0,
              creationRates: [],
              creationGlobal: { tokens: 6, atMs: 0 },
              runtimeDay: "",
              runtimeSeconds: 0,
              runtimeGrants: [],
            }
          : {
              ...stored,
              createdCount: stored.createdCount ?? stored.usedCodes.length,
              attempts: stored.attempts ?? stored.usedCodes.length,
              control: stored.control ?? INITIAL_CONTROL,
              receipts: stored.receipts ?? [],
              creationRequests: stored.creationRequests ?? [],
              publicAttempts: stored.publicAttempts ?? [],
              publicDay: stored.publicDay ?? "",
              publicCount: stored.publicCount ?? 0,
              creationRates: stored.creationRates ?? [],
              creationGlobal: stored.creationGlobal ?? { tokens: 6, atMs: 0 },
              runtimeDay: stored.runtimeDay ?? "",
              runtimeSeconds: stored.runtimeSeconds ?? 0,
              runtimeGrants: stored.runtimeGrants ?? [],
              leases: stored.leases.map((lease) => ({
                ...leaseSchema.parse(lease),
                confirmed: lease.confirmed ?? true,
                quotaDay: lease.quotaDay ?? stored.day,
              })),
            }
    })
    return this.loaded
  }
  private async save(next: DirectoryRecord): Promise<void> {
    await this.storage.put("directory", next)
    this.record = next
  }
  private current(): DirectoryRecord {
    if (this.record === null) throw new Error("directory not loaded")
    return this.record
  }
  async reserve(
    nowMs: number,
    random: () => number = randomFloat,
    command?: CreationCommand,
    publicAttempt?: PublicAttempt,
  ): Promise<Reservation> {
    await this.load()
    const current = this.current()
    if (
      command !== undefined &&
      (command.issuedAtMs > nowMs + 5000 || nowMs - command.issuedAtMs > CREATION_REQUEST_MS)
    )
      return { kind: "limited", reason: "creation_request_expired" }
    if (!current.control.allowCreate) return { kind: "limited", reason: "service_paused" }
    if (command !== undefined) {
      const previous = current.creationRequests.find((item) => item.requestId === command.requestId)
      if (previous !== undefined) {
        if (
          previous.issuedAtMs !== command.issuedAtMs ||
          previous.ownerProof !== command.ownerProof ||
          previous.environment !== command.environment
        )
          return { kind: "limited", reason: "creation_request_conflict" }
        const lease = current.leases.find(
          (item) =>
            item.code === previous.code &&
            item.token === previous.token &&
            item.expiresAtMs > nowMs,
        )
        return lease === undefined
          ? { kind: "limited", reason: "creation_request_used" }
          : { kind: "reserved", lease: leaseSchema.parse(lease) }
      }
    }
    const day = new Date(nowMs).toISOString().slice(0, 10)
    const leases = current.leases.filter((lease) => hardExpiry(lease) > nowMs)
    const sameDay = current.day === day
    const usedCodes = sameDay ? current.usedCodes : []
    const createdCount = sameDay ? current.createdCount : 0
    const attempts = sameDay ? current.attempts : 0
    if (this.limits.roomsPerDay > 0 && createdCount >= this.limits.roomsPerDay)
      return { kind: "limited", reason: "daily_rooms" }
    if (
      this.limits.reservationAttemptsPerDay > 0 &&
      attempts >= this.limits.reservationAttemptsPerDay
    )
      return { kind: "limited", reason: "daily_attempts" }
    if (leases.length >= this.limits.activeRooms) return { kind: "limited", reason: "active_rooms" }
    const ownerProof =
      publicAttempt ??
      (command?.ownerProof !== undefined && command.environment !== undefined
        ? { credentialHash: command.ownerProof, environment: command.environment }
        : null)
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = generateRoomCode(random)
      if (usedCodes.includes(code) || leases.some((lease) => lease.code === code)) continue
      const lease: RoomLease = {
        code,
        ...(publicAttempt === undefined
          ? {}
          : { matchSettings: publicAttempt.matchSettings ?? DEFAULT_MATCH_SETTINGS }),
        token: crypto.randomUUID(),
        createdAtMs: nowMs,
        expiresAtMs: nowMs + this.limits.roomLifetimeMs,
        graceMs: this.limits.roomGraceMs,
        control: current.control,
        ...(ownerProof === null
          ? {}
          : {
              owner: await bindRoomOwner(
                ownerProof.credentialHash,
                ownerProof.environment,
                crypto.randomUUID(),
                nowMs + this.limits.roomLifetimeMs,
              ),
            }),
      }
      await this.save({
        ...current,
        day,
        usedCodes: [...usedCodes, code],
        attempts: attempts + 1,
        createdCount: createdCount + 1,
        leases: [...leases, { ...lease, confirmed: false, quotaDay: day }],
        publicAttempts: current.publicAttempts.map((item) =>
          item === publicAttempt
            ? { ...item, status: "initializing", code, token: lease.token }
            : item,
        ),
        creationRequests: [
          ...current.creationRequests.filter(
            (item) => item.issuedAtMs >= nowMs - CREATION_REQUEST_MS,
          ),
          ...(command === undefined ? [] : [{ ...command, code, token: lease.token }]),
        ].slice(-32),
      })
      return { kind: "reserved", lease }
    }
    return { kind: "limited", reason: "code_collision" }
  }
  async lookup(code: string, nowMs: number): Promise<RoomLease | null> {
    await this.load()
    const lease = this.current().leases.find(
      (lease) =>
        lease.code === code &&
        lease.confirmed &&
        (lease.owner === undefined ? lease.expiresAtMs : hardExpiry(lease)) > nowMs,
    )
    return lease === undefined ? null : leaseSchema.parse(lease)
  }

  /** Called inside the DO's serialized request handler; no external I/O is held here. */
  async claimPublic(claim: PublicClaim, nowMs: number): Promise<PublicClaimResult> {
    await this.load()
    if (claim.issuedAtMs > nowMs + 5000 || nowMs - claim.issuedAtMs > PUBLIC_REQUEST_MS)
      return { kind: "limited", reason: "creation_request_expired" }
    await this.reapPublic(nowMs)
    const current = this.current()
    if (!current.control.allowCreate) return { kind: "limited", reason: "service_paused" }
    const previous = current.publicAttempts.find((item) => item.requestId === claim.requestId)
    if (previous !== undefined) {
      if (
        previous.binding !== claim.binding ||
        previous.turnstileHash !== claim.turnstileHash ||
        previous.credentialHash !== claim.credentialHash ||
        previous.environment !== claim.environment ||
        previous.origin !== claim.origin ||
        previous.hostname !== claim.hostname ||
        previous.issuedAtMs !== claim.issuedAtMs
      )
        return { kind: "limited", reason: "creation_request_conflict" }
      const lease = current.leases.find(
        (item) => item.code === previous.code && item.token === previous.token,
      )
      if (lease?.confirmed && lease.expiresAtMs > nowMs)
        return { kind: "complete", lease: leaseSchema.parse(lease) }
      if (previous.status === "failed" || previous.status === "complete")
        return { kind: "limited", reason: "creation_request_used" }
      if (nowMs - previous.createdAtMs > PUBLIC_PENDING_MS) {
        if (lease !== undefined) await this.cancel(lease.code, lease.token)
        else await this.rejectPublic({ requestId: previous.requestId, claimId: previous.claimId })
        return { kind: "limited", reason: "creation_request_used" }
      }
      return { kind: "pending" }
    }
    const retained = current.publicAttempts.filter(
      (item) => nowMs - item.createdAtMs <= PUBLIC_RECEIPT_MS,
    )
    if (retained.some((item) => item.turnstileHash === claim.turnstileHash))
      return { kind: "limited", reason: "turnstile_replayed" }
    const day = new Date(nowMs).toISOString().slice(0, 10)
    const count = current.publicDay === day ? current.publicCount : 0
    if (
      this.limits.runtimeSecondsPerDay > 0 &&
      current.runtimeDay === day &&
      current.runtimeSeconds >= this.limits.runtimeSecondsPerDay
    )
      return { kind: "limited", reason: "runtime_budget_exhausted" }
    if (
      count >= this.limits.publicVerificationsPerDay ||
      retained.length >= Math.max(128, 2 * this.limits.publicVerificationsPerDay)
    )
      return { kind: "limited", reason: "public_verification_limit" }
    let rates = current.creationRates,
      global = current.creationGlobal
    if (this.limits.creationIpBurst > 0) {
      if (claim.sourceHash === undefined)
        return { kind: "limited", reason: "creation_identity_unavailable" }
      const next = takeToken(
        rates.find((r) => r.key === claim.sourceHash)?.bucket ?? {
          tokens: this.limits.creationIpBurst,
          atMs: nowMs,
        },
        nowMs,
        1 / 300,
        this.limits.creationIpBurst,
      )
      const nextGlobal = takeToken(global, nowMs, 1 / 30, 6)
      if (next === null || nextGlobal === null)
        return { kind: "limited", reason: "creation_rate_limited" }
      rates = [
        ...rates
          .filter((r) => r.key !== claim.sourceHash && nowMs - r.bucket.atMs < 86400000)
          .slice(-255),
        { key: claim.sourceHash, bucket: next },
      ]
      global = nextGlobal
    }
    const claimId = crypto.randomUUID()
    await this.save({
      ...current,
      publicDay: day,
      publicCount: count + 1,
      creationRates: rates,
      creationGlobal: global,
      publicAttempts: [...retained, { ...claim, claimId, createdAtMs: nowMs, status: "verifying" }],
    })
    return { kind: "verify", claimId }
  }

  /** Recover abandoned work on the next public request, without refunding confirmed rooms. */
  private async reapPublic(nowMs: number): Promise<void> {
    const current = this.current()
    const stale = current.publicAttempts.filter(
      (item) =>
        (item.status === "verifying" || item.status === "initializing") &&
        nowMs - item.createdAtMs > PUBLIC_PENDING_MS,
    )
    if (stale.length === 0) return
    const abandoned = current.leases.filter(
      (lease) =>
        !lease.confirmed &&
        stale.some((item) => item.code === lease.code && item.token === lease.token),
    )
    const refunds = abandoned.filter((lease) => lease.quotaDay === current.day).length
    await this.save({
      ...current,
      leases: current.leases.filter((lease) => !abandoned.includes(lease)),
      createdCount: Math.max(0, current.createdCount - refunds),
      publicAttempts: current.publicAttempts.map((item) =>
        stale.includes(item) ? { ...item, status: "failed" } : item,
      ),
    })
  }

  async reservePublic(
    reference: PublicReference,
    nowMs: number,
  ): Promise<Reservation | { readonly kind: "pending" }> {
    await this.load()
    const attempt = this.current().publicAttempts.find(
      (item) => item.requestId === reference.requestId,
    )
    if (
      attempt === undefined ||
      attempt.claimId !== reference.claimId ||
      attempt.status === "failed"
    )
      return { kind: "limited", reason: "creation_request_used" }
    if (attempt.status !== "verifying") return { kind: "pending" }
    if (nowMs - attempt.createdAtMs > PUBLIC_PENDING_MS) {
      await this.rejectPublic(reference)
      return { kind: "limited", reason: "creation_request_expired" }
    }
    return this.reserve(
      nowMs,
      undefined,
      { requestId: `public_${attempt.requestId}`, issuedAtMs: attempt.createdAtMs },
      attempt,
    )
  }

  async rejectPublic(reference: PublicReference): Promise<boolean> {
    await this.load()
    const current = this.current()
    const attempt = current.publicAttempts.find((item) => item.requestId === reference.requestId)
    if (attempt === undefined || attempt.claimId !== reference.claimId) return false
    if (attempt.status !== "verifying") return attempt.status === "failed"
    await this.save({
      ...current,
      publicAttempts: current.publicAttempts.map((item) =>
        item === attempt ? { ...item, status: "failed" } : item,
      ),
    })
    return true
  }
  async confirm(code: string, token: string): Promise<boolean> {
    await this.load()
    const current = this.current()
    const found = current.leases.find((lease) => lease.code === code && lease.token === token)
    if (found === undefined) return false
    if (found.confirmed) return true
    if (
      !current.control.allowCreate ||
      found.control.terminateEpoch !== current.control.terminateEpoch
    )
      return false
    await this.save({
      ...current,
      leases: current.leases.map((lease) =>
        lease === found ? { ...lease, confirmed: true } : lease,
      ),
      publicAttempts: current.publicAttempts.map((item) =>
        item.code === code && item.token === token ? { ...item, status: "complete" } : item,
      ),
    })
    return true
  }
  /** Only a matching, unconfirmed initialization may refund the creation quota. */
  async cancel(code: string, token: string): Promise<boolean> {
    await this.load()
    const current = this.current()
    const found = current.leases.find((lease) => lease.code === code)
    if (found === undefined) return true // Idempotent retry, with no quota decrement.
    if (found.token !== token || found.confirmed) return false
    await this.save({
      ...current,
      leases: current.leases.filter((lease) => lease !== found),
      publicAttempts: current.publicAttempts.map((item) =>
        item.code === code && item.token === token ? { ...item, status: "failed" } : item,
      ),
      createdCount:
        found.quotaDay === current.day
          ? Math.max(0, current.createdCount - 1)
          : current.createdCount,
      // Keep the code tombstone and attempt count so repeated failures cannot create unlimited objects.
    })
    return true
  }
  async release(code: string, token: string): Promise<void> {
    await this.load()
    const current = this.current()
    const leases = current.leases.filter((lease) => lease.code !== code || lease.token !== token)
    if (leases.length === current.leases.length) return
    await this.save({ ...current, leases })
  }
  async control(): Promise<ServiceControl> {
    await this.load()
    return this.current().control
  }

  /** Atomic per-minute runtime reservation. Repeated room/alarm delivery is idempotent. */
  async chargeRuntime(
    code: string,
    token: string,
    nowMs: number,
    load: RuntimeLoad = { humans: 8, bots: true },
  ): Promise<{ allowed: boolean; untilMs: number; resetsAtMs: number }> {
    await this.load()
    const current = this.current(),
      day = new Date(nowMs).toISOString().slice(0, 10),
      slot = Math.floor(nowMs / 60000),
      resetsAtMs = (Math.floor(nowMs / 86400000) + 1) * 86400000,
      untilMs = (slot + 1) * 60000
    const lease = current.leases.find(
      (l) => l.code === code && l.token === token && l.confirmed && hardExpiry(l) > nowMs,
    )
    if (!lease || lease.control.terminateEpoch !== current.control.terminateEpoch)
      return { allowed: false, untilMs: nowMs, resetsAtMs }
    if (this.limits.runtimeSecondsPerDay === 0) return { allowed: true, untilMs, resetsAtMs }
    const grants = current.runtimeDay === day ? current.runtimeGrants : [],
      used = current.runtimeDay === day ? current.runtimeSeconds : 0
    const charge = runtimeChargeSeconds(load),
      previous = grants.find((g) => g.token === token && g.slot === slot),
      extra = Math.max(0, charge - (previous === undefined ? 0 : (previous.seconds ?? 60)))
    if (extra === 0) return { allowed: true, untilMs, resetsAtMs }
    if (used + extra > this.limits.runtimeSecondsPerDay)
      return { allowed: false, untilMs: nowMs, resetsAtMs }
    await this.save({
      ...current,
      runtimeDay: day,
      runtimeSeconds: used + extra,
      runtimeGrants: [
        ...grants.filter((g) => g.slot === slot && g.token !== token),
        { token, slot, seconds: charge },
      ],
    })
    return { allowed: true, untilMs, resetsAtMs }
  }

  /** Protected management summary; no player identities, credentials or room codes. */
  async capacity(nowMs: number) {
    await this.load()
    const r = this.current(),
      day = new Date(nowMs).toISOString().slice(0, 10)
    return {
      activeRooms: r.leases.filter((l) => hardExpiry(l) > nowMs).length,
      maxRooms: this.limits.activeRooms,
      maxPlayers: this.limits.maxPlayers,
      createdToday: r.day === day ? r.createdCount : 0,
      roomsPerDay: this.limits.roomsPerDay || null,
      runtimeSecondsUsed: r.runtimeDay === day ? r.runtimeSeconds : 0,
      runtimeSecondsLimit: this.limits.runtimeSecondsPerDay || null,
      runtimeAccounting: "weighted-equivalent-seconds",
      resetsAtMs: (Math.floor(nowMs / 86400000) + 1) * 86400000,
    }
  }
  async updateControl(command: ControlCommand, nowMs: number): Promise<ControlUpdate> {
    await this.load()
    const current = this.current()
    const previous = current.receipts.find(
      (receipt) => receipt.command.requestId === command.requestId,
    )
    if (previous !== undefined) {
      return JSON.stringify(previous.command) === JSON.stringify(command)
        ? { kind: "accepted", receipt: previous }
        : { kind: "conflict" }
    }
    if (command.expectedVersion !== current.control.version) return { kind: "conflict" }
    const control: ServiceControl = {
      version: current.control.version + 1,
      allowCreate: command.terminateExisting
        ? false
        : (command.allowCreate ?? current.control.allowCreate),
      allowStart: command.terminateExisting
        ? false
        : (command.allowStart ?? current.control.allowStart),
      terminateEpoch: current.control.terminateEpoch + (command.terminateExisting ? 1 : 0),
    }
    const receipt: Receipt = {
      command,
      control,
      pending: current.leases
        .filter((lease) => hardExpiry(lease) > nowMs)
        .map((lease) => leaseSchema.parse(lease)),
    }
    await this.save({ ...current, control, receipts: [...current.receipts.slice(-15), receipt] })
    return { kind: "accepted", receipt }
  }
  async acknowledge(requestId: string, code: string, token: string): Promise<void> {
    await this.load()
    const current = this.current()
    const found = current.receipts.find((receipt) => receipt.command.requestId === requestId)
    if (
      found === undefined ||
      !found.pending.some((lease) => lease.code === code && lease.token === token)
    )
      return
    await this.save({
      ...current,
      receipts: current.receipts.map((receipt) =>
        receipt !== found
          ? receipt
          : {
              ...receipt,
              pending: receipt.pending.filter(
                (lease) => lease.code !== code || lease.token !== token,
              ),
            },
      ),
    })
  }
}
function randomFloat(): number {
  const sample = new Uint32Array(1)
  crypto.getRandomValues(sample)
  return (sample[0] ?? 0) / 2 ** 32
}
