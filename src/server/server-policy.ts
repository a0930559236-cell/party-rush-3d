/** Local safeguards, independent of client gameplay and account-wide analytics. */
export const SERVER_LIMITS = {
  activeRooms: 2,
  roomsPerDay: 4,
  roomLifetimeMs: 15 * 60_000,
  idleMs: 5 * 60_000,
  reservationMs: 60_000,
  joinMs: 10_000,
  connectionsPerRoom: 16,
  messagesPerConnection: 15_000,
  frameBytes: 1024,
  stateHz: 15,
  stateBurst: 5,
  controlHz: 0.2,
  controlBurst: 8,
} as const

export const PAGES_ORIGIN = "https://a0930559236-cell.github.io"
export const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z]{4}$/
export type PolicyEnv = {
  readonly MULTIPLAYER_ENABLED: string
  readonly ENVIRONMENT: string
  readonly LOCAL_ORIGINS: string
}
export const servingEnabled = (env: PolicyEnv): boolean => env.MULTIPLAYER_ENABLED === "true"
const isLoopback = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "127.0.0.1"

/** Local origins must be explicit AND the API must itself be running on loopback. */
export function allowedOrigin(origin: string, requestUrl: string, env: PolicyEnv): boolean {
  if (origin === PAGES_ORIGIN) return true
  if (env.ENVIRONMENT !== "local" || !isLoopback(new URL(requestUrl).hostname)) return false
  if (
    !env.LOCAL_ORIGINS.split(",")
      .map((value) => value.trim())
      .includes(origin)
  )
    return false
  try {
    const url = new URL(origin)
    return url.protocol === "http:" && isLoopback(url.hostname) && url.origin === origin
  } catch {
    return false
  }
}

export function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status })
}

export type Bucket = { readonly tokens: number; readonly atMs: number }
export function takeToken(
  bucket: Bucket,
  nowMs: number,
  rate: number,
  burst: number,
): Bucket | null {
  const tokens = Math.min(burst, bucket.tokens + (Math.max(0, nowMs - bucket.atMs) / 1000) * rate)
  return tokens < 1 ? null : { tokens: tokens - 1, atMs: nowMs }
}

/** Best-effort isolate throttle; the directory supplies durable room creation caps. */
export class IngressLimiter {
  private readonly buckets = new Map<string, Bucket>()
  private global: Bucket = { tokens: 30, atMs: 0 }
  allow(key: string, nowMs: number): boolean {
    const global = takeToken(this.global, nowMs, 1, 30)
    if (global === null) return false
    this.global = global
    const next = takeToken(this.buckets.get(key) ?? { tokens: 10, atMs: nowMs }, nowMs, 1 / 6, 10)
    if (next === null) return false
    if (this.buckets.size >= 256 && !this.buckets.has(key)) {
      const oldest = this.buckets.keys().next().value
      if (oldest !== undefined) this.buckets.delete(oldest)
    }
    this.buckets.set(key, next)
    return true
  }
}
