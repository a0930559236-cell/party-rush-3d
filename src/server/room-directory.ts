/** This Worker's bounded registry and durable control state; never reads account analytics. */
import { z } from "zod"
import { generateRoomCode } from "../shared/room"
import { ROOM_CODE_PATTERN, type RoomLimits, roomLimits } from "./server-policy"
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
  })
  .strict()
export type CreationCommand = z.infer<typeof creationCommandSchema>
export const CREATION_REQUEST_MS = 60_000

export const leaseSchema = z.object({
  code: z.string().regex(ROOM_CODE_PATTERN),
  token: z.string().min(1),
  createdAtMs: z.number(),
  expiresAtMs: z.number(),
  graceMs: z.number().int().min(0).max(120000).default(0),
  control: controlSchema.default(INITIAL_CONTROL),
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
            }
          : {
              ...stored,
              createdCount: stored.createdCount ?? stored.usedCodes.length,
              attempts: stored.attempts ?? stored.usedCodes.length,
              control: stored.control ?? INITIAL_CONTROL,
              receipts: stored.receipts ?? [],
              creationRequests: stored.creationRequests ?? [],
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
        if (previous.issuedAtMs !== command.issuedAtMs)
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
    if (createdCount >= this.limits.roomsPerDay) return { kind: "limited", reason: "daily_rooms" }
    if (attempts >= this.limits.reservationAttemptsPerDay)
      return { kind: "limited", reason: "daily_attempts" }
    if (leases.length >= this.limits.activeRooms) return { kind: "limited", reason: "active_rooms" }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = generateRoomCode(random)
      if (usedCodes.includes(code) || leases.some((lease) => lease.code === code)) continue
      const lease: RoomLease = {
        code,
        token: crypto.randomUUID(),
        createdAtMs: nowMs,
        expiresAtMs: nowMs + this.limits.roomLifetimeMs,
        graceMs: this.limits.roomGraceMs,
        control: current.control,
      }
      await this.save({
        ...current,
        day,
        usedCodes: [...usedCodes, code],
        attempts: attempts + 1,
        createdCount: createdCount + 1,
        leases: [...leases, { ...lease, confirmed: false, quotaDay: day }],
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
      (lease) => lease.code === code && lease.confirmed && lease.expiresAtMs > nowMs,
    )
    return lease === undefined ? null : leaseSchema.parse(lease)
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
