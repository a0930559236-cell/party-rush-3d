/** Public room access only. No management credential or server Secret is imported here. */
import { z } from "zod"
import { DEFAULT_MATCH_SETTINGS, type MatchSettings } from "../shared/party-match"
import { apiUrl } from "./server-config"

export const publicConfigSchema = z.object({
  version: z.literal(3),
  enabled: z.boolean(),
  creationEnabled: z.boolean(),
  siteKey: z.string().nullable(),
  environment: z.enum(["local", "staging", "production"]),
  maxPlayers: z.number().int().min(2).max(8),
  course: z.literal("sunrise-scramble"),
})
export type PublicConfig = z.infer<typeof publicConfigSchema>
const roomSchema = z.object({
  code: z.string().regex(/^[0-9]{4}$/),
  roomInstanceId: z.uuid(),
  environment: z.enum(["local", "staging", "production"]),
  expiresAtMs: z.number(),
})
export type CreatedRoom = z.infer<typeof roomSchema> & { hostCredential: string }
export class PartyAccessError extends Error {
  constructor(
    readonly code: string,
    details?: { environment?: string; resetsAtMs?: number },
  ) {
    super(accessMessage(code, details))
  }
}
export function accessMessage(
  code: string,
  details?: { environment?: string; resetsAtMs?: number },
): string {
  const messages: Record<string, string> = {
    secure_context: "請使用 HTTPS 或 localhost 遊玩。",
    service_paused: "線上遊玩目前已停止，單人遊戲還可遊玩。",
    public_creation_not_configured: "現在無法開房間。",
    turnstile_rejected: "Turnstile 失敗，請重新點擊開房間並完成驗證。",
    turnstile_expired_or_used: "Turnstile 已過期，請再試一次。",
    turnstile_unavailable: "無法載入 Turnstile，請再試一次。",
    cancelled: "已停止連線。",
    daily_rooms:
      details?.environment === "staging" ? "今日測試房間額度已用盡。" : "今日服務安全額度已用盡。",
    daily_attempts: "今日開房安全嘗試額度已用盡。",
    public_verification_limit: "今日真人驗證安全額度已用盡。",
    active_rooms: "目前房間已滿，請稍後再試。",
    minimum_humans: "至少需要 2 名真人玩家才能開始比賽",
    ai_settings_not_allowed: "AI 只能由房主在開賽前設定，請確認人數後再試。",
    creation_rate_limited: "開房太頻繁，請稍後重試（同一網路共用限流）。",
    creation_identity_unavailable: "無法確認連線來源，請稍後重試。",
    runtime_budget_exhausted: "今日多人資源安全預算已用盡；進行中的比賽將結束後關閉。",
    room_expiring: "房間剩餘時間不足以完成新一輪三關，請重新開房。",
    runtime_budget_unavailable: "資源控管暫時無法連線，請稍後重試。",
    runtime_budget_exhausted_draining:
      "今日多人資源安全預算已用盡，目前這一關可結束，但無法開始下一關。",
    runtime_budget_unavailable_draining:
      "資源控管暫時無法連線，目前這一關可結束，但無法開始下一關。",
    rate_limited: "操作太快，請等一下再試。",
    processing: "房間還在開啟中，請按開房間重試。",
    network: "連線失敗，請稍後重試。",
    room_full: "房間已滿。",
    room_not_found: "房號不存在或已過期。",
    host_closed_room: "房主已關閉房間。",
    service_terminated: "線上遊玩已停止。",
    room_expired: "房間已過期。",
    room_grace_expired: "比賽時間已結束，房間已關閉。",
    recovery_rejected: "無法恢復玩家，請重新加入房間。",
    connection_limit: "房間連線次數已達上限。",
    host_unavailable: "房主離線，房間已關閉。",
    start_not_allowed: "請等待所有玩家準備完成。",
    host_required: "只有房主可以操作。",
    new_races_paused: "目前暫停開始新比賽。",
    finish_not_verified: "還未通過終點檢查，請繼續比賽。",
  }
  const text = messages[code] ?? "連線失敗，請稍後重試。"
  const retry = details?.resetsAtMs
  return typeof retry === "number" &&
    Number.isFinite(retry) &&
    retry > Date.now() &&
    retry < 8.64e15
    ? `${text} 可於 ${new Date(retry)
        .toISOString()
        .replace("T", " ")
        .replace(/\.\d{3}Z$/, " UTC")} 後重試。`
    : text
}
export function requireSecureParty(): Crypto {
  const source = globalThis.crypto
  if (
    globalThis.isSecureContext === false ||
    source?.subtle === undefined ||
    typeof source.getRandomValues !== "function"
  )
    throw new PartyAccessError("secure_context")
  return source
}
const sha = async (value: unknown): Promise<string> =>
  Array.from(
    new Uint8Array(
      await requireSecureParty().subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(value)),
      ),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("")
export function browserCapability(): string {
  return btoa(String.fromCharCode(...requireSecureParty().getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}
export function browserRequestId(): string {
  const bytes = requireSecureParty().getRandomValues(new Uint8Array(16))
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
export async function browserBinding(
  request: {
    requestId: string
    issuedAtMs: number
    hostCredential: string
    matchSettings?: MatchSettings
  },
  environment: string,
  origin: string,
): Promise<string> {
  return sha([
    "party-public-create-v1",
    environment,
    origin,
    request.requestId,
    request.issuedAtMs,
    await sha(["party-host-proof-v1", request.hostCredential]),
    request.matchSettings ?? null,
  ])
}
type Turnstile = {
  render(element: HTMLElement, options: Record<string, unknown>): string
  remove(id: string): void
}
let loader: Promise<Turnstile> | null = null
function loadTurnstile(): Promise<Turnstile> {
  loader ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script"),
      timer = setTimeout(() => reject(new PartyAccessError("turnstile_unavailable")), 15000)
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
    script.async = true
    script.onload = () => {
      const api = (globalThis as typeof globalThis & { turnstile?: Turnstile }).turnstile
      clearTimeout(timer)
      if (api === undefined || typeof api.render !== "function") {
        reject(new PartyAccessError("turnstile_unavailable"))
        return
      }
      // onload runs after api.js initializes. ready() rejects async script loading.
      resolve(api)
    }
    script.onerror = () => {
      clearTimeout(timer)
      script.remove()
      reject(new PartyAccessError("turnstile_unavailable"))
    }
    document.head.append(script)
  }).catch((error: unknown) => {
    loader = null
    throw error
  })
  return loader
}
export async function turnstileChallenge(
  siteKey: string,
  action: string,
  cData: string,
  signal: AbortSignal,
): Promise<string> {
  const api = await loadTurnstile()
  if (signal.aborted) throw new PartyAccessError("cancelled")
  const container = document.getElementById("party-verification")
  if (container === null) throw new PartyAccessError("turnstile_unavailable")
  container.hidden = false
  let widget: string | undefined
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = (code: string) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
        reject(new PartyAccessError(code))
      }
      const abort = () => fail("cancelled"),
        timer = setTimeout(() => fail("turnstile_expired_or_used"), 120000)
      signal.addEventListener("abort", abort, { once: true })
      widget = api.render(container, {
        sitekey: siteKey,
        action,
        cData,
        size: "flexible",
        retry: "never",
        "refresh-expired": "never",
        callback: (token: string) => {
          clearTimeout(timer)
          signal.removeEventListener("abort", abort)
          resolve(token)
        },
        "error-callback": () => fail("turnstile_rejected"),
        "expired-callback": () => fail("turnstile_expired_or_used"),
        "timeout-callback": () => fail("turnstile_expired_or_used"),
      })
    })
  } finally {
    if (widget !== undefined) api.remove(widget)
    container.hidden = true
    container.replaceChildren()
  }
}
type Attempt = {
  matchSettings: MatchSettings
  requestId: string
  issuedAtMs: number
  hostCredential: string
  turnstileToken: string
}
export type AccessPorts = {
  fetcher?: typeof fetch
  challenge?: typeof turnstileChallenge
  wait?: (ms: number) => Promise<void>
  origin?: () => string
  status?: (text: string) => void
}
export class PartyAccess {
  private attempt: Attempt | null = null
  private created: CreatedRoom | null = null
  constructor(private readonly ports: AccessPorts = {}) {}
  private async request(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 10000)
    const abort = () => controller.abort()
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) controller.abort()
    try {
      return await (this.ports.fetcher ?? fetch)(apiUrl(path), {
        ...init,
        signal: controller.signal,
        cache: "no-store",
      })
    } catch {
      throw new PartyAccessError(signal?.aborted ? "cancelled" : "network")
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
  }
  async config(signal?: AbortSignal): Promise<PublicConfig> {
    requireSecureParty()
    const response = await this.request("/api/config", {}, signal)
    if (!response.ok) throw new PartyAccessError("network")
    const parsed = publicConfigSchema.safeParse(await response.json())
    if (!parsed.success) throw new PartyAccessError("network")
    if (!parsed.data.enabled) throw new PartyAccessError("service_paused")
    return parsed.data
  }
  complete(): void {
    this.attempt = null
    this.created = null
  }
  async create(
    signal: AbortSignal,
    matchSettings: MatchSettings = DEFAULT_MATCH_SETTINGS,
  ): Promise<CreatedRoom> {
    const config = await this.config(signal)
    if (!config.creationEnabled || config.siteKey === null)
      throw new PartyAccessError("public_creation_not_configured")
    if (this.created !== null && this.created.expiresAtMs > Date.now()) return this.created
    if (this.attempt !== null && Date.now() - this.attempt.issuedAtMs > 300000) this.attempt = null
    if (this.attempt === null) {
      const request = {
        matchSettings,
        requestId: browserRequestId(),
        issuedAtMs: Date.now(),
        hostCredential: browserCapability(),
      }
      this.ports.status?.("請完成 Turnstile。")
      const token = await (this.ports.challenge ?? turnstileChallenge)(
        config.siteKey,
        `room_create_${config.environment}`,
        await browserBinding(
          request,
          config.environment,
          (this.ports.origin ?? (() => location.origin))(),
        ),
        signal,
      )
      this.attempt = { ...request, turnstileToken: token }
    }
    const body = JSON.stringify(this.attempt)
    for (let i = 0; i < 12; i++) {
      if (signal.aborted) throw new PartyAccessError("cancelled")
      this.ports.status?.("開房間中…")
      let response: Response
      try {
        response = await this.request(
          "/api/rooms",
          { method: "POST", headers: { "Content-Type": "application/json" }, body },
          signal,
        )
      } catch (error) {
        if (i >= 2 || signal.aborted) throw error
        await (this.ports.wait ?? delay)(1000)
        continue
      }
      if (response.status === 202) {
        await (this.ports.wait ?? delay)(
          Math.min(3000, Math.max(1000, Number(response.headers.get("Retry-After") ?? 1) * 1000)),
        )
        continue
      }
      if (!response.ok) {
        let code = response.status === 429 ? "rate_limited" : "network"
        let resetsAtMs: number | undefined
        try {
          const error = (await response.json()) as {
            error?: { code?: string; resetsAtMs?: number }
          }
          code = error.error?.code ?? code
          resetsAtMs = error.error?.resetsAtMs
        } catch {
          /* No response body is logged. */
        }
        if (response.status < 500 || code === "service_paused" || code.startsWith("turnstile_"))
          this.attempt = null
        throw new PartyAccessError(code, {
          environment: config.environment,
          ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
        })
      }
      const parsed = roomSchema.safeParse(await response.json())
      if (!parsed.success || parsed.data.environment !== config.environment)
        throw new PartyAccessError("network")
      this.created = { ...parsed.data, hostCredential: this.attempt.hostCredential }
      return this.created
    }
    throw new PartyAccessError("processing")
  }
}
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
