import { describe, expect, test } from "bun:test"
import {
  browserBinding,
  browserCapability,
  browserRequestId,
  PartyAccess,
  PartyAccessError,
} from "../src/client/party-access"
import { hostProof, publicBinding, verifyHostCredential } from "../src/server/room-auth"
import { PAGES_ORIGIN } from "../src/server/server-policy"
import { publicRoomFixture } from "./support/public-room-fixtures"

const config = {
  version: 2,
  enabled: true,
  creationEnabled: true,
  siteKey: "public-site-key",
  environment: "staging",
  maxPlayers: 8,
  course: "sunrise-scramble",
}
const created = {
  code: "BCDF",
  roomInstanceId: crypto.randomUUID(),
  environment: "staging",
  expiresAtMs: Date.now() + 60000,
}
function fetcher(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init),
    { preconnect: fetch.preconnect },
  )
}
describe("public browser room access", () => {
  test("secure random capability and cData match the server's canonical binding", async () => {
    const request = {
      requestId: browserRequestId(),
      issuedAtMs: Date.now(),
      hostCredential: browserCapability(),
    }
    expect(request.hostCredential).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(request.requestId).toMatch(/^[a-f0-9-]{36}$/)
    expect(await browserBinding(request, "staging", PAGES_ORIGIN)).toBe(
      await publicBinding(
        request,
        "staging",
        PAGES_ORIGIN,
        await hostProof(request.hostCredential),
      ),
    )
    expect(browserCapability() === request.hostCredential).toBe(false)
  })
  test("insecure HTTP cannot fall back to weak random generation", () => {
    Object.defineProperty(globalThis, "isSecureContext", { value: false, configurable: true })
    try {
      expect(() => browserCapability()).toThrow("HTTPS")
    } finally {
      Reflect.deleteProperty(globalThis, "isSecureContext")
    }
  })
  test("browser creation traverses real API, Siteverify boundary, owner binding and quotas", async () => {
    const f = publicRoomFixture()
    f.setTime(Date.now())
    f.env.TURNSTILE_SITE_KEY = "public-site-key"
    let binding = "",
      action = ""
    f.setVerification(async () =>
      Response.json({
        success: true,
        hostname: new URL(PAGES_ORIGIN).hostname,
        action,
        cdata: binding,
        challenge_ts: new Date().toISOString(),
      }),
    )
    const access = new PartyAccess({
      origin: () => PAGES_ORIGIN,
      challenge: async (_key, a, c) => {
        action = a
        binding = c
        return "synthetic-browser-token"
      },
      fetcher: fetcher((url, init) =>
        f.app.fetch(
          new Request(`https://staging.invalid${url}`, {
            ...init,
            headers: { ...init?.headers, Origin: PAGES_ORIGIN },
          }),
          f.env,
        ),
      ),
    })
    const room = await access.create(new AbortController().signal)
    const lease = await f.directory.lookup(room.code, Date.now())
    if (lease?.owner === undefined) throw new Error("Missing owner")
    expect(
      await verifyHostCredential(
        room.hostCredential,
        lease.owner,
        "staging",
        room.roomInstanceId,
        Date.now(),
      ),
    ).toBe(true)
    expect(f.verificationCalls).toBe(1)
    expect((await access.create(new AbortController().signal)).code).toBe(room.code)
    expect(f.rooms.size).toBe(1)
  })
  test("202 and uncertain network replay keep exactly the same request and single Turnstile challenge", async () => {
    const bodies: string[] = []
    let challenges = 0,
      posts = 0
    const access = new PartyAccess({
      origin: () => PAGES_ORIGIN,
      wait: async () => {},
      challenge: async () => {
        challenges++
        return "synthetic"
      },
      fetcher: fetcher((url, init) => {
        if (url.endsWith("config")) return Response.json(config)
        bodies.push(String(init?.body))
        posts++
        if (posts === 1) throw new Error("Synthetic transport drop")
        if (posts === 2) return Response.json({ status: "pending" }, { status: 202 })
        return Response.json(created)
      }),
    })
    await access.create(new AbortController().signal)
    expect(challenges).toBe(1)
    expect(new Set(bodies).size).toBe(1)
    expect(posts).toBe(3)
  })
  for (const code of [
    "daily_rooms",
    "active_rooms",
    "rate_limited",
    "service_paused",
    "turnstile_expired_or_used",
    "turnstile_rejected",
  ])
    test(`safe actionable API failure: ${code}`, async () => {
      let posts = 0
      const access = new PartyAccess({
        origin: () => PAGES_ORIGIN,
        challenge: async () => "synthetic",
        fetcher: fetcher((url) => {
          if (url.endsWith("config")) return Response.json(config)
          posts++
          return Response.json(
            { error: { code } },
            { status: code === "service_paused" ? 503 : code.startsWith("turnstile") ? 403 : 429 },
          )
        }),
      })
      await expect(access.create(new AbortController().signal)).rejects.toBeInstanceOf(
        PartyAccessError,
      )
      expect(posts).toBe(1)
    })
  test("disabled or missing verification configuration never opens a room", async () => {
    for (const overrides of [{ enabled: false }, { creationEnabled: false }, { siteKey: null }]) {
      let posts = 0
      const access = new PartyAccess({
        fetcher: fetcher((url) => {
          if (url.endsWith("config")) return Response.json({ ...config, ...overrides })
          posts++
          return Response.json(created)
        }),
      })
      await expect(access.create(new AbortController().signal)).rejects.toBeInstanceOf(
        PartyAccessError,
      )
      expect(posts).toBe(0)
    }
  })
  test("cancelled and expired verification never submits an API request", async () => {
    let posts = 0
    for (const code of ["cancelled", "turnstile_expired_or_used"]) {
      const access = new PartyAccess({
        origin: () => PAGES_ORIGIN,
        challenge: async () => {
          throw new PartyAccessError(code)
        },
        fetcher: fetcher((url) => {
          if (url.endsWith("config")) return Response.json(config)
          posts++
          return Response.json(created)
        }),
      })
      await expect(access.create(new AbortController().signal)).rejects.toBeInstanceOf(
        PartyAccessError,
      )
    }
    expect(posts).toBe(0)
  })
  test("bounded 202 processing can be retried without minting another requestId", async () => {
    let complete = false
    const bodies: string[] = []
    const access = new PartyAccess({
      origin: () => PAGES_ORIGIN,
      wait: async () => {},
      challenge: async () => "synthetic",
      fetcher: fetcher((url, init) => {
        if (url.endsWith("config")) return Response.json(config)
        bodies.push(String(init?.body))
        return complete
          ? Response.json(created)
          : Response.json({ status: "pending" }, { status: 202 })
      }),
    })
    await expect(access.create(new AbortController().signal)).rejects.toBeInstanceOf(
      PartyAccessError,
    )
    complete = true
    await access.create(new AbortController().signal)
    expect(new Set(bodies).size).toBe(1)
  })
})

test("config publishes only public settings and never server or management secrets", async () => {
  const f = publicRoomFixture()
  f.env.TURNSTILE_SITE_KEY = "public-site-key"
  const response = await f.app.fetch(
    new Request("https://staging.invalid/api/config", { headers: { Origin: PAGES_ORIGIN } }),
    f.env,
  )
  const value = (await response.json()) as Record<string, unknown>
  expect(Object.keys(value).sort()).toEqual(
    [
      "version",
      "enabled",
      "creationEnabled",
      "siteKey",
      "environment",
      "maxPlayers",
      "course",
    ].sort(),
  )
  expect(JSON.stringify(value).includes(f.secret)).toBe(false)
  expect(JSON.stringify(value).includes(f.env.TURNSTILE_SECRET_KEY ?? "never-match")).toBe(false)
})
