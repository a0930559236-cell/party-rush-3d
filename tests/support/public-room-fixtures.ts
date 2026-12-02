/** All credentials and Siteverify responses in this fixture are local synthetic data. */
import { expect } from "bun:test"
import { createApp } from "../../src/server/app"
import {
  createHostCredential,
  hostProof,
  type PublicCreation,
  publicBinding,
} from "../../src/server/room-auth"
import { type LimitEnv, PAGES_ORIGIN } from "../../src/server/server-policy"
import { SITEVERIFY_URL, type SiteverifyFetcher } from "../../src/server/turnstile"
import { controlFixture } from "./server-control-fixtures"
import { TEST_NOW } from "./server-fixtures"

export function publicRoomFixture(limits: LimitEnv = {}) {
  let nowMs = TEST_NOW
  let verificationCalls = 0
  const tokens = new Map<string, object>()
  let transform = async (value: object): Promise<Response> => Response.json(value)
  const fetcher: SiteverifyFetcher = async (url, init) => {
    verificationCalls += 1
    expect(url).toBe(SITEVERIFY_URL)
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("manual")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const body = JSON.parse(String(init.body)) as {
      secret: string
      response: string
      idempotency_key: string
    }
    const configuredSecret = f.env.TURNSTILE_SECRET_KEY
    if (configuredSecret === undefined) throw new Error("Synthetic verifier has no configured key")
    expect(body.secret).toBe(configuredSecret)
    expect(body.idempotency_key).toMatch(/^[a-f0-9-]{36}$/)
    return transform(
      tokens.get(body.response) ?? { success: false, "error-codes": ["invalid-input-response"] },
    )
  }
  const options = { now: () => nowMs, siteverifyFetch: fetcher }
  const f = controlFixture(limits, options)
  f.env.ENVIRONMENT = "staging"
  f.env.STAGING_TEST_ORIGIN = PAGES_ORIGIN
  f.env.PUBLIC_ROOM_CREATION_ENABLED = "true"
  f.env.TURNSTILE_EXPECTED_HOSTNAME = new URL(PAGES_ORIGIN).hostname
  f.env.TURNSTILE_SECRET_KEY = `unit-siteverify-only-${crypto.randomUUID()}`
  const request = (body: unknown, headers: Record<string, string> = {}, app = f.app) =>
    app.fetch(
      new Request("https://staging.example.invalid/api/rooms", {
        method: "POST",
        headers: { Origin: PAGES_ORIGIN, "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      f.env,
    )
  return {
    ...f,
    request,
    get verificationCalls() {
      return verificationCalls
    },
    setTime(value: number) {
      nowMs = value
      f.setTime(value)
    },
    setVerification(value: typeof transform) {
      transform = value
    },
    anotherWorker: () => createApp(options),
    async body(overrides: Partial<PublicCreation> = {}): Promise<PublicCreation> {
      const body = {
        requestId: crypto.randomUUID(),
        issuedAtMs: nowMs,
        hostCredential: createHostCredential(),
        turnstileToken: `unit-token-${crypto.randomUUID()}`,
        ...overrides,
      }
      const binding = await publicBinding(
        body,
        f.env.ENVIRONMENT,
        PAGES_ORIGIN,
        await hostProof(body.hostCredential),
      )
      tokens.set(body.turnstileToken, {
        success: true,
        hostname: new URL(PAGES_ORIGIN).hostname,
        action: `room_create_${f.env.ENVIRONMENT}`,
        cdata: binding,
        challenge_ts: new Date(nowMs).toISOString(),
      })
      return body
    },
  }
}
