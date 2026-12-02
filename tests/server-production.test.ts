import { expect, test } from "bun:test"
import { accessMessage, PartyAccessError } from "../src/client/party-access"
import { invitedRoomCode } from "../src/client/server-config"
import { RoomDirectory } from "../src/server/room-directory"
import { RoomSession } from "../src/server/room-session"
import { allowedOrigin, PAGES_ORIGIN, roomLimits } from "../src/server/server-policy"
import { INITIAL_CONTROL } from "../src/server/service-control"
import { publicRoomFixture } from "./support/public-room-fixtures"
import {
  MemoryStorage,
  racingFixture,
  TEST_LEASE,
  TEST_NOW,
  TestSocket,
} from "./support/server-fixtures"

const prod = roomLimits({ ENVIRONMENT: "production" })
test("explicit Production HTTPS origin fails closed until configured and does not inherit Staging overrides", () => {
  const env = {
    ENVIRONMENT: "production",
    MULTIPLAYER_ENABLED: "true",
    LOCAL_ORIGINS: "",
    PRODUCTION_ORIGIN: "https://play.example.invalid",
    STAGING_TEST_ORIGIN: PAGES_ORIGIN,
  }
  expect(allowedOrigin("https://play.example.invalid", "https://api.example.invalid", env)).toBe(
    true,
  )
  expect(allowedOrigin(PAGES_ORIGIN, "https://api.example.invalid", env)).toBe(false)
  for (const configured of [
    "",
    "*",
    "https://*.example.invalid",
    "http://play.example.invalid",
    "https://localhost",
    "https://u:p@play.example.invalid",
    "https://play.example.invalid/path",
  ])
    expect(
      allowedOrigin(configured, "https://api.example.invalid", {
        ...env,
        PRODUCTION_ORIGIN: configured,
      }),
    ).toBe(false)
})
test("Production defaults to five isolated rooms without a daily four-room product cap; initial service needs no admin Resume", async () => {
  const storage = new MemoryStorage(),
    d = new RoomDirectory(storage, prod)
  expect(INITIAL_CONTROL).toMatchObject({ allowCreate: true, allowStart: true })
  expect(prod).toMatchObject({
    activeRooms: 5,
    maxPlayers: 8,
    roomsPerDay: 0,
    runtimeSecondsPerDay: 7200,
    creationIpBurst: 2,
  })
  const leases = []
  for (let i = 0; i < 5; i++) {
    const r = await d.reserve(TEST_NOW, () => i / 10)
    if (r.kind !== "reserved") throw Error(r.reason)
    await d.confirm(r.lease.code, r.lease.token)
    leases.push(r.lease)
  }
  expect(await d.reserve(TEST_NOW, () => 0.6)).toEqual({ kind: "limited", reason: "active_rooms" })
  expect(leases.map((l) => l.code)).toEqual(["0000", "1111", "2222", "3333", "4444"])
  for (const lease of leases) await d.release(lease.code, lease.token)
  for (let i = 5; i < 9; i++) {
    const recovered = new RoomDirectory(storage, prod)
    const r = await recovered.reserve(TEST_NOW, () => i / 10)
    if (r.kind !== "reserved") throw Error(r.reason)
    await recovered.release(r.lease.code, r.lease.token)
  }
  expect((await new RoomDirectory(storage, prod).capacity(TEST_NOW)).createdToday).toBe(9)
})

test("runtime reservation survives recovery, is idempotent, shared across rooms and resets only at UTC midnight", async () => {
  const storage = new MemoryStorage(),
    limits = { ...prod, runtimeSecondsPerDay: 120 },
    d = new RoomDirectory(storage, limits)
  const reserve = async (n: number) => {
    const r = await d.reserve(TEST_NOW, () => n)
    if (r.kind !== "reserved") throw Error(r.reason)
    await d.confirm(r.lease.code, r.lease.token)
    return r.lease
  }
  const a = await reserve(0),
    b = await reserve(0.1),
    c = await reserve(0.2)
  expect((await d.chargeRuntime(a.code, "wrong", TEST_NOW)).allowed).toBe(false)
  expect((await d.chargeRuntime(a.code, a.token, TEST_NOW)).allowed).toBe(true)
  expect(
    (await new RoomDirectory(storage, limits).chargeRuntime(a.code, a.token, TEST_NOW + 500))
      .allowed,
  ).toBe(true)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(60)
  expect((await d.chargeRuntime(b.code, b.token, TEST_NOW)).allowed).toBe(true)
  expect((await d.chargeRuntime(c.code, c.token, TEST_NOW)).allowed).toBe(false)
  expect((await d.capacity(TEST_NOW)).runtimeSecondsUsed).toBe(120)
  const tomorrow = (Math.floor(TEST_NOW / 86400000) + 1) * 86400000
  const next = await d.reserve(tomorrow, () => 0.3)
  if (next.kind !== "reserved") throw Error(next.reason)
  await d.confirm(next.lease.code, next.lease.token)
  expect((await d.chargeRuntime(next.lease.code, next.lease.token, tomorrow)).allowed).toBe(true)
  expect((await d.capacity(tomorrow)).runtimeSecondsUsed).toBe(60)
})

test("durable per-network creation throttle survives different Worker isolates; retries don't consume another token", async () => {
  const f = publicRoomFixture({ ENVIRONMENT: "production" })
  f.env.ENVIRONMENT = "production"
  f.env.ADMIN_CONTROL_ENABLED = "false"
  delete f.env.ADMIN_API_TOKEN
  for (let i = 0; i < 2; i++) {
    const body = await f.body()
    expect(
      (await f.request(body, { "CF-Connecting-IP": "192.0.2.10" }, f.anotherWorker())).status,
    ).toBe(200)
    expect(
      (await f.request(body, { "CF-Connecting-IP": "192.0.2.10" }, f.anotherWorker())).status,
    ).toBe(200)
  }
  const denied = await f.request(
    await f.body(),
    { "CF-Connecting-IP": "192.0.2.10" },
    f.anotherWorker(),
  )
  expect(denied.status).toBe(429)
  expect((await denied.json()).error.code).toBe("creation_rate_limited")
  expect(f.verificationCalls).toBe(2)
  expect(
    (await f.request(await f.body(), { "CF-Connecting-IP": "192.0.2.11" }, f.anotherWorker()))
      .status,
  ).toBe(200)
  const record = JSON.stringify([...f.directoryStorage.values.values()])
  expect(record).not.toContain("192.0.2.10")
  expect(record).not.toContain(f.env.TURNSTILE_SECRET_KEY ?? "must-not-match")
  expect((await f.request({ ...(await f.body()), sourceHash: "0".repeat(64) })).status).toBe(400)
})

test("daily test quota errors contain the real UTC recovery time and no credentials; capacity monitoring is protected", async () => {
  const f = publicRoomFixture()
  for (let i = 0; i < 4; i++) {
    const r = await f.request(await f.body())
    const b = await r.json()
    expect(r.status).toBe(200)
    const lease = await f.directory.lookup(b.code, TEST_NOW)
    if (!lease) throw Error("missing lease")
    await f.directory.release(lease.code, lease.token)
  }
  const denied = await f.request(await f.body()),
    body = await denied.json()
  expect(body.error).toMatchObject({
    code: "daily_rooms",
    environment: "staging",
    resetsAtMs: Date.parse("2026-12-01T00:00:00Z"),
  })
  expect(denied.headers.get("Retry-After")).toBe("43200")
  const url = "https://staging.example.invalid/admin/capacity"
  expect((await f.app.fetch(new Request(url), f.env)).status).toBe(401)
  const stats = await f.app.fetch(
    new Request(url, { headers: { Authorization: `Bearer ${f.secret}` } }),
    f.env,
  )
  expect(stats.status).toBe(200)
  expect(await stats.json()).toMatchObject({ activeRooms: 0, createdToday: 4, maxRooms: 2 })
})

test("error copy distinguishes capacity, staging daily quota, network, Turnstile and truthful recovery times", () => {
  expect(accessMessage("active_rooms")).toContain("目前房間已滿")
  expect(accessMessage("daily_rooms", { environment: "staging" })).toContain(
    "今日測試房間額度已用盡",
  )
  expect(accessMessage("daily_rooms", { environment: "production" })).not.toContain("測試")
  expect(accessMessage("network")).toBe("連線失敗，請稍後重試。")
  expect(accessMessage("turnstile_rejected")).toContain("完成驗證")
  expect(
    new PartyAccessError("daily_rooms", {
      environment: "staging",
      resetsAtMs: Date.now() + 86400000,
    }).message,
  ).toContain("UTC")
  expect(accessMessage("active_rooms", { resetsAtMs: NaN })).not.toContain("UTC")
})

test("empty/default invitation state and numeric links preserve leading zero without accepting malformed parameters", () => {
  expect(invitedRoomCode("")).toBeNull()
  expect(invitedRoomCode("?room=0482")).toBe("0482")
  for (const search of ["?room=482", "?room=ABCD", "?room=0482&room=9999", "?room=0482x"])
    expect(invitedRoomCode(search)).toBeNull()
})

test("production refuses a late new series, retains a bounded immutable lifetime and gives results a fresh idle window", async () => {
  const storage = new MemoryStorage(),
    sockets: TestSocket[] = [],
    releases: unknown[] = []
  const ports = {
    storage,
    sockets: () => sockets,
    accept: (s: TestSocket) => sockets.push(s),
    release: async (l: unknown) => {
      releases.push(l)
    },
    chargeRuntime: async (_l: unknown, now: number) => ({
      allowed: true,
      untilMs: (Math.floor(now / 60000) + 1) * 60000,
      resetsAtMs: now + 86400000,
    }),
  }
  const session = new RoomSession(ports, prod, true),
    lease = {
      ...TEST_LEASE,
      matchSettings: { fillBots: false, targetPlayers: 8 },
      expiresAtMs: TEST_NOW + 3600000,
    }
  await session.initialize(lease, 1, TEST_NOW)
  expect(session.startFailure(TEST_NOW)).toBeNull()
  expect(session.startFailure(TEST_NOW + 3000000)).toBe("room_expiring")
  const expired = new RoomSession(ports, prod, true)
  await expired.load()
  await expired.alarm(TEST_NOW + 300001)
  expect(storage.values.size).toBe(0)
  expect(releases).toHaveLength(1)
})

test("budget denial fails closed in lobby and permits only a bounded current-race grace; hibernation cannot reset it", async () => {
  const storage = new MemoryStorage(),
    sockets: TestSocket[] = [],
    leases: unknown[] = []
  let allow = true
  const ports = {
    storage,
    sockets: () => sockets,
    accept: (s: TestSocket) => sockets.push(s),
    release: async (l: unknown) => {
      leases.push(l)
    },
    chargeRuntime: async (_l: unknown, now: number) => ({
      allowed: allow,
      untilMs: (Math.floor(now / 60000) + 1) * 60000,
      resetsAtMs: now + 86400000,
    }),
  }
  let session = new RoomSession(ports, prod, true)
  await session.initialize(
    {
      ...TEST_LEASE,
      matchSettings: { fillBots: false, targetPlayers: 8 },
      expiresAtMs: TEST_NOW + 3600000,
    },
    1,
    TEST_NOW,
  )
  for (const id of ["a", "b"]) {
    const s = new TestSocket()
    expect(await session.connect(s, id, TEST_LEASE.token, TEST_NOW)).toBeNull()
    await session.message(
      s,
      JSON.stringify({ type: "join", name: id, colorIndex: 0, mode: "party" }),
      TEST_NOW,
    )
    await session.message(s, JSON.stringify({ type: "ready", ready: true }), TEST_NOW)
  }
  expect(await session.start("a", TEST_NOW)).toBe(true)
  await session.alarm(TEST_NOW + 3000)
  const puts = storage.writes,
    reads = storage.reads
  for (let i = 1; i <= 100; i++)
    for (const player of sockets)
      await session.message(
        player,
        JSON.stringify({ type: "state", p: [0, 1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 }),
        TEST_NOW + 3000 + i * 70,
      )
  expect(storage.writes).toBe(puts)
  expect(storage.reads).toBe(reads)
  allow = false
  await session.alarm(TEST_NOW + 60000)
  const until = session.view()?.budgetStopAtMs
  expect(until).toBe(TEST_NOW + 260000)
  session = new RoomSession(ports, prod, true)
  await session.load()
  expect(session.startFailure(TEST_NOW + 61000)).toBe("runtime_budget_exhausted")
  await session.alarm(TEST_NOW + 260000)
  expect(storage.values.size).toBe(0)
  expect(leases).toHaveLength(1)
  expect(sockets.every((s) => s.closes.at(-1)?.reason === "runtime_budget_exhausted")).toBe(true)
})

test("missing runtime authority fails closed rather than opening an unmetered Production room", async () => {
  const storage = new MemoryStorage(),
    closed: unknown[] = []
  const session = new RoomSession(
    {
      storage,
      sockets: () => [],
      accept: () => {
        throw Error("Must not accept")
      },
      release: async (l) => {
        closed.push(l)
      },
    },
    prod,
    true,
  )
  await session.initialize({ ...TEST_LEASE, expiresAtMs: TEST_NOW + 3600000 }, 1, TEST_NOW)
  expect(await session.connect(new TestSocket(), "a", TEST_LEASE.token, TEST_NOW)).toBe(
    "runtime_budget_unavailable",
  )
  expect(storage.values.size).toBe(0)
  expect(closed).toHaveLength(1)
})

test("Production rejects unverifiable ingress identity without asking Siteverify or disabling protection", async () => {
  const f = publicRoomFixture({ ENVIRONMENT: "production" })
  f.env.ENVIRONMENT = "production"
  const r = await f.request(await f.body())
  expect(r.status).toBe(503)
  expect((await r.json()).error.code).toBe("creation_identity_unavailable")
  expect(f.verificationCalls).toBe(0)
})

test("official results reset the idle intermission deadline instead of inheriting an old race start", async () => {
  const f = await racingFixture()
  await f.session.message(
    f.host,
    JSON.stringify({ type: "finish", timeMs: 150000 }),
    TEST_NOW + 153000,
  )
  await f.session.message(
    f.guest,
    JSON.stringify({ type: "finish", timeMs: 151000 }),
    TEST_NOW + 154000,
  )
  expect(f.session.view()?.room.phase).toBe("finished")
  expect(f.session.view()?.idleAtMs).toBe(TEST_NOW + 454000)
})
