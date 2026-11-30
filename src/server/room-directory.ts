/** Bounded registry for this Worker only; never queries a Cloudflare account. */
import { z } from "zod"
import { generateRoomCode } from "../shared/room"
import { ROOM_CODE_PATTERN, SERVER_LIMITS } from "./server-policy"

export const leaseSchema = z.object({
  code: z.string().regex(ROOM_CODE_PATTERN),
  token: z.string().min(1),
  createdAtMs: z.number(),
  expiresAtMs: z.number(),
})
export type RoomLease = z.infer<typeof leaseSchema>
export interface RecordStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
}
type DirectoryRecord = {
  readonly day: string
  readonly usedCodes: readonly string[]
  readonly leases: readonly RoomLease[]
}
export type Reservation =
  | { readonly kind: "reserved"; readonly lease: RoomLease }
  | { readonly kind: "limited"; readonly reason: "active_rooms" | "daily_rooms" | "code_collision" }

export class RoomDirectory {
  private record: DirectoryRecord | null = null
  private loaded: Promise<void> | null = null
  constructor(private readonly storage: RecordStorage) {}
  private load(): Promise<void> {
    this.loaded ??= this.storage.get<DirectoryRecord>("directory").then((stored) => {
      this.record = stored ?? { day: "", usedCodes: [], leases: [] }
    })
    return this.loaded
  }
  async reserve(nowMs: number, random: () => number = randomFloat): Promise<Reservation> {
    await this.load()
    const current = this.record
    if (current === null) throw new Error("directory not loaded")
    const day = new Date(nowMs).toISOString().slice(0, 10)
    const leases = current.leases.filter((lease) => lease.expiresAtMs > nowMs)
    const usedCodes = current.day === day ? current.usedCodes : []
    if (usedCodes.length >= SERVER_LIMITS.roomsPerDay)
      return { kind: "limited", reason: "daily_rooms" }
    if (leases.length >= SERVER_LIMITS.activeRooms)
      return { kind: "limited", reason: "active_rooms" }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = generateRoomCode(random)
      if (usedCodes.includes(code) || leases.some((lease) => lease.code === code)) continue
      const lease: RoomLease = {
        code,
        token: crypto.randomUUID(),
        createdAtMs: nowMs,
        expiresAtMs: nowMs + SERVER_LIMITS.roomLifetimeMs,
      }
      const next = { day, usedCodes: [...usedCodes, code], leases: [...leases, lease] }
      await this.storage.put("directory", next)
      this.record = next
      return { kind: "reserved", lease }
    }
    return { kind: "limited", reason: "code_collision" }
  }
  async lookup(code: string, nowMs: number): Promise<RoomLease | null> {
    await this.load()
    return (
      this.record?.leases.find((lease) => lease.code === code && lease.expiresAtMs > nowMs) ?? null
    )
  }
  async release(code: string, token: string): Promise<void> {
    await this.load()
    const current = this.record
    if (current === null) return
    const leases = current.leases.filter((lease) => lease.code !== code || lease.token !== token)
    if (leases.length === current.leases.length) return
    const next = { ...current, leases }
    await this.storage.put("directory", next)
    this.record = next
  }
}
function randomFloat(): number {
  const sample = new Uint32Array(1)
  crypto.getRandomValues(sample)
  return (sample[0] ?? 0) / 2 ** 32
}
