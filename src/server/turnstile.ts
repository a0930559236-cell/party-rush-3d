/** Canonical server-only Siteverify. No environment-controlled test bypass. */
import { z } from "zod"
import { environmentSchema, type PublicClaim } from "./room-auth"
import type { PolicyEnv } from "./server-policy"

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
export const SITEVERIFY_TIMEOUT_MS = 5_000
export type SiteverifyFetcher = (url: string, init: RequestInit) => Promise<Response>
export type TurnstileConfig = {
  readonly secret: string
  readonly hostname: string
  readonly action: string
  readonly environment: PublicClaim["environment"]
}
export function turnstileConfig(env: PolicyEnv, origin: string): TurnstileConfig | null {
  const environment = environmentSchema.safeParse(env.ENVIRONMENT)
  const secret = env.TURNSTILE_SECRET_KEY ?? ""
  const hostname = env.TURNSTILE_EXPECTED_HOSTNAME ?? ""
  // Official dummy keys are intentionally rejected, including in local runtime configuration.
  if (
    !environment.success ||
    secret.length < 20 ||
    secret.length > 512 ||
    /\s/.test(secret) ||
    /^[123]x0+AA$/.test(secret) ||
    hostname === ""
  )
    return null
  try {
    const url = new URL(origin)
    if (
      url.origin !== origin ||
      url.hostname !== hostname ||
      hostname.includes("*") ||
      (environment.data === "production" &&
        (url.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(hostname)))
    )
      return null
  } catch {
    return null
  }
  return {
    secret,
    hostname,
    action: `room_create_${environment.data}`,
    environment: environment.data,
  }
}
const resultSchema = z.object({
  success: z.literal(true),
  hostname: z.string(),
  action: z.string(),
  cdata: z.string(),
  challenge_ts: z.iso.datetime({ offset: true }),
  "error-codes": z.array(z.string()).optional(),
})
export type Verification =
  | "verified"
  | "turnstile_rejected"
  | "turnstile_expired_or_used"
  | "turnstile_unavailable"

export async function verifyTurnstile(
  config: TurnstileConfig,
  token: string,
  binding: string,
  claimId: string,
  clock: () => number,
  fetcher: SiteverifyFetcher = fetch,
  remoteIp?: string,
): Promise<Verification> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = async (): Promise<Verification> => {
    try {
      const response = await fetcher(SITEVERIFY_URL, {
        method: "POST",
        // The pinned Workers runtime supports manual/follow only. Never forward
        // the verification Secret to a redirect target; non-2xx fails closed below.
        redirect: "manual",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: config.secret,
          response: token,
          idempotency_key: claimId,
          ...(remoteIp === undefined ? {} : { remoteip: remoteIp }),
        }),
      })
      if (!response.ok || response.body === null) return "turnstile_unavailable"
      const reader = response.body.getReader()
      let text = "",
        bytes = 0
      const decoder = new TextDecoder()
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          bytes += chunk.value.byteLength
          if (bytes > 8192) {
            await reader.cancel()
            return "turnstile_unavailable"
          }
          text += decoder.decode(chunk.value, { stream: true })
        }
        text += decoder.decode()
      } finally {
        reader.releaseLock()
      }
      const raw: unknown = JSON.parse(text)
      if (
        typeof raw === "object" &&
        raw !== null &&
        "error-codes" in raw &&
        Array.isArray(raw["error-codes"]) &&
        raw["error-codes"].includes("timeout-or-duplicate")
      )
        return "turnstile_expired_or_used"
      const result = resultSchema.safeParse(raw)
      if (!result.success) return "turnstile_rejected"
      const value = result.data,
        issued = Date.parse(value.challenge_ts)
      const nowMs = clock()
      return value.hostname === config.hostname &&
        value.action === config.action &&
        value.cdata === binding &&
        (value["error-codes"]?.length ?? 0) === 0 &&
        issued <= nowMs + 5000 &&
        nowMs - issued <= 300_000
        ? "verified"
        : "turnstile_rejected"
    } catch {
      return "turnstile_unavailable"
    }
  }
  try {
    return await Promise.race([
      run(),
      new Promise<Verification>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve("turnstile_unavailable")
        }, SITEVERIFY_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
