/** Local safeguards, independent of client gameplay and account-wide analytics. */
export const SERVER_LIMITS = {
  activeRooms: 2,
  roomsPerDay: 4,
  roomLifetimeMs: 15 * 60_000,
  roomGraceMs: 2 * 60_000,
  idleMs: 5 * 60_000,
  reservationMs: 60_000,
  joinMs: 10_000,
  connectionsPerRoom: 16,
  messagesPerConnection: 17_000,
  reservationAttemptsPerDay: 8,
  maxPlayers: 8,
  ingressIpBurst: 10,
  frameBytes: 1024,
  stateHz: 15,
  stateBurst: 5,
  stateOverflowHz: 0.5,
  stateOverflowBurst: 5,
  lobbyIdleMs: 3 * 60_000,
  controlHz: 0.2,
  controlBurst: 8,
  runtimeSecondsPerDay: 0,
  creationIpBurst: 0,
  publicVerificationsPerDay: 32,
} as const

export const PAGES_ORIGIN = "https://a0930559236-cell.github.io"
export const ROOM_CODE_PATTERN = /^[0-9]{4}$/

export type RuntimeLoad = { readonly humans: number; readonly bots: boolean }
/** Conservative equivalent seconds per minute, not a Cloudflare billing meter.
 * AI retains full cost for its 1Hz checkpoint/alarm loop. Human-only rooms
 * scale with capped inbound traffic, with a 25% floor for duration/overheads.
 */
export function runtimeChargeSeconds(load: RuntimeLoad): number {
  if (
    !Number.isInteger(load.humans) ||
    load.humans < 1 ||
    load.humans > 8 ||
    typeof load.bots !== "boolean"
  )
    throw new Error("Invalid runtime workload")
  if (load.bots) return 60
  const perHuman =
    (SERVER_LIMITS.stateHz + SERVER_LIMITS.stateOverflowHz + SERVER_LIMITS.controlHz) / 20
  const baseline = 8 * perHuman + 1 + 1 / 60
  return Math.max(15, Math.ceil((60 * (load.humans * perHuman + 1 / 30 + 1 / 60)) / baseline))
}
export type PolicyEnv = {
  readonly MULTIPLAYER_ENABLED: string
  readonly ENVIRONMENT: string
  readonly LOCAL_ORIGINS: string
  readonly ADMIN_CONTROL_ENABLED?: string
  readonly ADMIN_API_TOKEN?: string
  readonly STAGING_TEST_ORIGIN?: string
  readonly PRODUCTION_ORIGIN?: string
  readonly PUBLIC_ROOM_CREATION_ENABLED?: string
  readonly TURNSTILE_SECRET_KEY?: string
  readonly TURNSTILE_EXPECTED_HOSTNAME?: string
  readonly TURNSTILE_SITE_KEY?: string
} & LimitEnv
export type LimitEnv = Partial<
  Record<
    | "ROOM_LIFETIME_SEC"
    | "ROOM_GRACE_SEC"
    | "ROOMS_PER_DAY"
    | "ACTIVE_ROOMS"
    | "ROOM_MAX_PLAYERS"
    | "CONNECTIONS_PER_ROOM"
    | "MESSAGES_PER_CONNECTION"
    | "RESERVATIONS_PER_DAY"
    | "INGRESS_IP_BURST"
    | "ENVIRONMENT"
    | "ROOM_RUNTIME_PER_DAY_SEC"
    | "CREATE_IP_BURST"
    | "PUBLIC_VERIFICATIONS_PER_DAY",
    string
  >
>
export type RoomLimits = Omit<
  typeof SERVER_LIMITS,
  | "roomLifetimeMs"
  | "roomGraceMs"
  | "roomsPerDay"
  | "activeRooms"
  | "maxPlayers"
  | "connectionsPerRoom"
  | "messagesPerConnection"
  | "reservationAttemptsPerDay"
  | "ingressIpBurst"
  | "runtimeSecondsPerDay"
  | "creationIpBurst"
  | "publicVerificationsPerDay"
> & {
  roomLifetimeMs: number
  roomGraceMs: number
  roomsPerDay: number
  activeRooms: number
  maxPlayers: number
  connectionsPerRoom: number
  messagesPerConnection: number
  reservationAttemptsPerDay: number
  ingressIpBurst: number
  runtimeSecondsPerDay: number
  creationIpBurst: number
  publicVerificationsPerDay: number
  production: boolean
}
export function roomLimits(env: LimitEnv = {}): RoomLimits {
  const production = env.ENVIRONMENT === "production"
  const read = (key: keyof LimitEnv, fallback: number, min: number, max: number): number => {
    if (env[key] === undefined) return fallback
    const value = Number(env[key])
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`Invalid server limit: ${key}`)
    return value
  }
  const limits = {
    ...SERVER_LIMITS,
    production,
    roomLifetimeMs: read("ROOM_LIFETIME_SEC", production ? 1800 : 900, 60, 1800) * 1000,
    roomGraceMs: read("ROOM_GRACE_SEC", production ? 600 : 120, 0, production ? 600 : 120) * 1000,
    roomsPerDay: read(
      "ROOMS_PER_DAY",
      production ? 0 : 4,
      production ? 0 : 1,
      production ? 256 : 4,
    ),
    activeRooms: read("ACTIVE_ROOMS", production ? 5 : 2, 1, production ? 5 : 2),
    maxPlayers: read("ROOM_MAX_PLAYERS", 8, 2, 8),
    connectionsPerRoom: read("CONNECTIONS_PER_ROOM", 16, 2, 32),
    messagesPerConnection: read(
      "MESSAGES_PER_CONNECTION",
      production ? 60000 : 17000,
      1000,
      production ? 60000 : 30000,
    ),
    reservationAttemptsPerDay: read(
      "RESERVATIONS_PER_DAY",
      production ? 0 : 8,
      production ? 0 : 1,
      production ? 512 : 16,
    ),
    ingressIpBurst: read("INGRESS_IP_BURST", 10, 10, 24),
    runtimeSecondsPerDay: read(
      "ROOM_RUNTIME_PER_DAY_SEC",
      production ? 7200 : 0,
      production ? 60 : 0,
      7200,
    ),
    creationIpBurst: read("CREATE_IP_BURST", production ? 2 : 0, production ? 1 : 0, 6),
    publicVerificationsPerDay: read(
      "PUBLIC_VERIFICATIONS_PER_DAY",
      production ? 256 : 32,
      1,
      production ? 256 : 32,
    ),
  }
  const expected =
    Math.ceil(
      ((limits.roomLifetimeMs + limits.roomGraceMs) / 1000) * (limits.stateHz + limits.controlHz),
    ) +
    limits.stateBurst +
    limits.controlBurst
  if (
    limits.messagesPerConnection < expected ||
    limits.connectionsPerRoom < limits.maxPlayers ||
    (limits.reservationAttemptsPerDay > 0 && limits.reservationAttemptsPerDay < limits.roomsPerDay)
  )
    throw new Error("Inconsistent server limits")
  return limits
}
export const servingEnabled = (env: PolicyEnv): boolean => env.MULTIPLAYER_ENABLED === "true"
const isLoopback = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "127.0.0.1"

/** Local origins must be explicit AND the API must itself be running on loopback. */
export function allowedOrigin(origin: string, requestUrl: string, env: PolicyEnv): boolean {
  if (env.ENVIRONMENT === "production") {
    const configured = env.PRODUCTION_ORIGIN ?? PAGES_ORIGIN
    try {
      const url = new URL(configured)
      return (
        origin === configured &&
        url.origin === configured &&
        url.protocol === "https:" &&
        !configured.includes("*") &&
        !["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"].includes(url.hostname)
      )
    } catch {
      return false
    }
  }
  if (env.ENVIRONMENT === "staging") {
    const configured = env.STAGING_TEST_ORIGIN
    if (configured === undefined || origin !== configured || configured.includes("*")) return false
    try {
      const url = new URL(configured)
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.origin === configured &&
        url.hostname !== "0.0.0.0" &&
        url.hostname !== "[::]"
      )
    } catch {
      return false
    }
  }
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
  allow(key: string, nowMs: number, burst = 10): boolean {
    const global = takeToken(this.global, nowMs, 1, 30)
    if (global === null) return false
    this.global = global
    const next = takeToken(
      this.buckets.get(key) ?? { tokens: burst, atMs: nowMs },
      nowMs,
      1 / 6,
      burst,
    )
    if (next === null) return false
    if (this.buckets.size >= 256 && !this.buckets.has(key)) {
      const oldest = this.buckets.keys().next().value
      if (oldest !== undefined) this.buckets.delete(oldest)
    }
    this.buckets.set(key, next)
    return true
  }
}
