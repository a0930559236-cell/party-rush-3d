import { describe, expect, test } from "bun:test"
import { type RoomRecord, readAttachment } from "../src/server/room-session"
import { SERVER_LIMITS } from "../src/server/server-policy"
import { decodeClientMessage } from "../src/shared/protocol"
import { type RoomState, reduceRoom } from "../src/shared/room"
import { asPlayerId } from "../src/shared/types"
import {
  addPlayer,
  MemoryStorage,
  racingFixture,
  sessionFixture,
  TEST_LEASE,
  TEST_NOW,
  TestSocket,
} from "./support/server-fixtures"

const state = (z: number) =>
  JSON.stringify({ type: "state", p: [1, 2, z], v: [0, 0, 8], yaw: 0.5, st: "run", cp: 1 })
const message = (value: object) => JSON.stringify(value)

describe("server room lifecycle with the original reducer", () => {
  test("missing rooms and wrong leases never create storage or accept a socket", async () => {
    const f = sessionFixture()
    expect(await f.session.connect(new TestSocket(), "a", "wrong", TEST_NOW)).toBe("room_not_found")
    expect(f.storage.writes).toBe(0)
    expect(f.sockets).toHaveLength(0)
    await f.session.initialize(TEST_LEASE, 42, TEST_NOW)
    const writes = f.storage.writes
    expect(await f.session.connect(new TestSocket(), "a", "wrong", TEST_NOW)).toBe("room_not_found")
    expect(f.storage.writes).toBe(writes)
  })

  test("initialization is idempotent but never overwrites a live room", async () => {
    const f = sessionFixture()
    expect(await f.session.initialize(TEST_LEASE, 42, TEST_NOW)).toBe(true)
    const writes = f.storage.writes
    expect(await f.session.initialize(TEST_LEASE, 99, TEST_NOW)).toBe(true)
    expect(f.storage.writes).toBe(writes)
    expect(await f.session.initialize({ ...TEST_LEASE, token: "other" }, 99, TEST_NOW)).toBe(false)
  })

  test("join, ready, countdown, position, finish, restart and leave form a full cycle", async () => {
    const f = await racingFixture()
    expect(f.host.frames.some((m) => m.type === "phase" && m.phase === "countdown")).toBe(true)
    expect(f.guest.frames.some((m) => m.type === "phase" && m.phase === "racing")).toBe(true)
    await f.session.message(f.host, state(123), f.start + 100)
    expect(f.guest.frames.at(-1)).toMatchObject({
      type: "states",
      players: [{ id: "host", p: [1, 2, 123] }],
    })
    await f.session.message(f.host, message({ type: "finish", timeMs: 42000 }), f.start + 42000)
    await f.session.message(f.guest, message({ type: "finish", timeMs: 51500 }), f.start + 51500)
    expect(f.guest.frames.at(-1)).toMatchObject({
      type: "results",
      results: [
        { id: "host", place: 1 },
        { id: "guest", place: 2 },
      ],
    })
    await f.session.message(f.host, message({ type: "restart" }), f.start + 52000)
    expect(f.guest.frames.some((m) => m.type === "phase" && m.phase === "lobby")).toBe(true)
    const saved = await f.storage.get<RoomRecord>("room")
    expect(saved?.room.players.every((p) => !p.ready && p.finishedMs === null)).toBe(true)
    await f.session.leave(f.host, f.start + 53000)
    await f.session.leave(f.guest, f.start + 53000)
    expect(f.storage.values.size).toBe(0)
    expect(f.storage.alarm).toBeNull()
    expect(f.releases).toEqual([TEST_LEASE])
  })

  test("full room includes unjoined sockets, with an independent lifetime connection cap", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    await addPlayer(f.session, "host")
    for (let i = 0; i < 7; i += 1) {
      expect(
        await f.session.connect(new TestSocket(), String(i), TEST_LEASE.token, TEST_NOW),
      ).toBeNull()
    }
    expect(await f.session.connect(new TestSocket(), "ninth", TEST_LEASE.token, TEST_NOW)).toBe(
      "room_full",
    )
    for (const socket of f.sockets.slice(1)) await f.session.leave(socket, TEST_NOW)
    for (let i = 0; i < 8; i += 1) {
      const socket = new TestSocket()
      expect(await f.session.connect(socket, String(i), TEST_LEASE.token, TEST_NOW)).toBeNull()
      await f.session.leave(socket, TEST_NOW)
    }
    expect(await f.session.connect(new TestSocket(), "again", TEST_LEASE.token, TEST_NOW)).toBe(
      "connection_limit",
    )
  })

  test("late join is rejected before accepting a socket", async () => {
    const f = await racingFixture()
    expect(await f.session.connect(new TestSocket(), "late", TEST_LEASE.token, f.start)).toBe(
      "race_in_progress",
    )
    expect(f.sockets).toHaveLength(2)
  })

  test("leaving during countdown cancels an invalid one-player start", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    const a = await addPlayer(f.session, "a")
    const b = await addPlayer(f.session, "b")
    await f.session.message(a, message({ type: "ready", ready: true }), TEST_NOW)
    await f.session.message(b, message({ type: "ready", ready: true }), TEST_NOW)
    await f.session.leave(b, TEST_NOW + 1000)
    expect(a.frames.some((m) => m.type === "phase" && m.phase === "lobby")).toBe(true)
    await f.session.alarm(TEST_NOW + 3000)
    const saved = await f.storage.get<RoomRecord>("room")
    expect(saved?.room.phase).toBe("lobby")
    expect(saved?.room.players[0]?.ready).toBe(false)
  })
})

describe("storage optimization and hibernation recovery", () => {
  test("2,250 frames: old get/put pattern versus zero position DB reads, puts or alarm writes", async () => {
    const f = await racingFixture()
    const reference = new MemoryStorage()
    const saved = await f.storage.get<RoomRecord>("room")
    if (saved === undefined) throw new Error("missing initial room")
    await reference.put("room", saved.room)
    const oldReads = reference.reads
    const oldWrites = reference.writes
    const before = {
      reads: f.storage.reads,
      writes: f.storage.writes,
      alarms: f.storage.alarmWrites,
    }
    const previousFrames = f.guest.frames.length
    for (let i = 1; i <= 2250; i += 1) {
      const raw = state(i)
      const now = f.start + i * (1000 / 15)
      const wire = decodeClientMessage(raw)
      if (wire.type !== "state") throw new Error("expected position")
      // Controlled reference of the original handler's load -> reduce -> save path.
      const previous = await reference.get<RoomState>("room")
      if (previous === undefined) throw new Error("missing reference room")
      const id = asPlayerId("host")
      const reduced = reduceRoom(
        previous,
        {
          kind: "state",
          id,
          state: { id, p: wire.p, v: wire.v, yaw: wire.yaw, st: wire.st, cp: wire.cp },
        },
        now,
      )
      await reference.put("room", reduced.state)
      await f.session.message(f.host, raw, now)
    }
    expect(reference.reads - oldReads).toBe(2250)
    expect(reference.writes - oldWrites).toBe(2250)
    expect(f.storage.reads - before.reads).toBe(0)
    expect(f.storage.writes - before.writes).toBe(0)
    expect(f.storage.alarmWrites - before.alarms).toBe(0)
    expect(f.guest.frames.length - previousFrames).toBe(2250)
    // The previous webSocketMessage implementation called get+put once per frame.
    expect(f.guest.frames.at(-1)).toMatchObject({ type: "states", players: [{ p: [1, 2, 2250] }] })
    expect(JSON.stringify(f.host.attachment).length).toBeLessThan(2048)
  })

  test("a new session restores positions, identity, rate counters and last-seen from attachments", async () => {
    const f = await racingFixture()
    const at = f.start + 20000
    await f.session.message(f.host, state(75), at)
    await f.session.message(f.guest, state(25), at)
    const before = readAttachment(f.host)
    const recovered = f.recover()
    await recovered.load()
    const persisted = await f.storage.get<RoomRecord>("room")
    expect(persisted?.room.players.every((p) => p.state === null)).toBe(true)
    await recovered.alarm(f.start + 30001)
    expect(f.host.closes).toHaveLength(0)
    expect(f.guest.frames.at(-1)).toMatchObject({
      type: "states",
      players: [
        { id: "host", p: [1, 2, 75] },
        { id: "guest", p: [1, 2, 25] },
      ],
    })
    expect(readAttachment(f.host)?.received).toBe(before?.received)
    await recovered.message(f.host, message({ type: "finish", timeMs: 32000 }), f.start + 32000)
    const again = f.recover()
    await again.message(f.guest, message({ type: "finish", timeMs: 33000 }), f.start + 33000)
    expect(f.host.frames.at(-1)).toMatchObject({
      type: "results",
      results: [
        { id: "host", timeMs: 32000 },
        { id: "guest", timeMs: 33000 },
      ],
    })
  })

  test("countdown deadline survives reinitialization and old positions do not leak into the next race", async () => {
    const f = await racingFixture()
    await f.session.message(f.host, state(88), f.start + 100)
    await f.session.message(f.host, message({ type: "finish", timeMs: 1000 }), f.start + 1000)
    await f.session.message(f.guest, message({ type: "finish", timeMs: 2000 }), f.start + 2000)
    await f.session.message(f.host, message({ type: "restart" }), f.start + 3000)
    await f.session.message(f.host, message({ type: "ready", ready: true }), f.start + 4000)
    await f.session.message(f.guest, message({ type: "ready", ready: true }), f.start + 4000)
    expect(readAttachment(f.host)?.state).toBeNull()
    const recovered = f.recover()
    await recovered.alarm(f.start + 7000)
    expect(f.host.frames.at(-1)).toMatchObject({ type: "phase", phase: "racing" })
    expect(f.storage.alarm).toBeGreaterThan(f.start + 7000 + 1000)
  })

  test("a healthy race schedules timeout checks roughly every 30 seconds, not every second", async () => {
    const f = await racingFixture()
    let ticks = 0
    const before = f.storage.alarmWrites
    for (let i = 1; i <= 900; i += 1) {
      const now = f.start + i * (1000 / 15)
      await f.session.message(f.host, state(i), now)
      await f.session.message(f.guest, state(i), now)
      if (f.storage.alarm !== null && f.storage.alarm <= now) {
        await f.session.alarm(now)
        ticks += 1
      }
    }
    expect(ticks).toBeLessThanOrEqual(3)
    expect(f.storage.alarmWrites - before).toBeLessThanOrEqual(3)
    expect(f.host.closes).toHaveLength(0)
  })
})

describe("bounded room and socket lifetime", () => {
  test("invalid attachments are closed instead of silently retaining a socket", async () => {
    const f = sessionFixture()
    const socket = new TestSocket()
    await f.session.message(socket, state(1), TEST_NOW)
    expect(socket.closes.at(-1)).toEqual({ code: 1008, reason: "missing session attachment" })
    expect(f.storage.writes).toBe(0)
  })
  test("a connection's total message limit is retained across recovery", async () => {
    const f = await racingFixture()
    const attached = readAttachment(f.host)
    if (attached === null) throw new Error("missing attachment")
    f.host.serializeAttachment({ ...attached, received: SERVER_LIMITS.messagesPerConnection })
    await f.recover().message(f.host, state(1), f.start + 100)
    expect(f.host.frames.at(-1)).toMatchObject({ type: "error", code: "message_limit" })
    expect(f.host.closes.at(-1)?.code).toBe(1008)
  })
  test("unclaimed reservation expires and releases its directory slot", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    await f.session.alarm(TEST_NOW + SERVER_LIMITS.reservationMs)
    expect(f.releases).toEqual([TEST_LEASE])
    expect(f.storage.values.size).toBe(0)
  })
  test("sockets must join within ten seconds; abandoned handshake has no immortal room", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    const socket = new TestSocket()
    await f.session.connect(socket, "idle", TEST_LEASE.token, TEST_NOW)
    await f.session.alarm(TEST_NOW + SERVER_LIMITS.joinMs)
    expect(socket.frames.at(-1)).toMatchObject({ type: "error", code: "join_timeout" })
    expect(f.releases).toHaveLength(1)
  })
  test("lobby idleness and hard room expiration remain enforced after hibernation", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    const a = await addPlayer(f.session, "a")
    await f.recover().alarm(TEST_NOW + SERVER_LIMITS.idleMs)
    expect(a.frames.at(-1)).toMatchObject({ type: "error", code: "room_expired" })
    const race = await racingFixture()
    await race.recover().alarm(TEST_LEASE.expiresAtMs)
    expect(race.releases).toEqual([TEST_LEASE])
    expect(race.storage.alarm).toBeNull()
  })
  test("a stale racer leaves while the finisher remains eligible for results", async () => {
    const f = await racingFixture()
    await f.session.message(f.host, message({ type: "finish", timeMs: 1000 }), f.start + 1000)
    await f.session.alarm(f.start + 30001)
    expect(f.host.closes).toHaveLength(0)
    expect(f.guest.closes.at(-1)?.reason).toBe("timed out")
    expect(f.host.frames.at(-1)).toMatchObject({
      type: "results",
      results: [{ id: "host", place: 1 }],
    })
  })
  for (const [label, raw, expected] of [
    ["oversized frames", "x".repeat(1025), "frame_too_large"],
    ["invalid JSON", "{", "protocol"],
    ["messages before join", message({ type: "ready", ready: true }), "join_required"],
    [
      "invalid color",
      message({ type: "join", name: "a", mode: "party", colorIndex: -1 }),
      "invalid_color",
    ],
  ] as const) {
    test(label, async () => {
      const f = sessionFixture()
      await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
      const socket = new TestSocket()
      await f.session.connect(socket, "a", TEST_LEASE.token, TEST_NOW)
      await f.session.message(socket, raw, TEST_NOW)
      expect(socket.frames.at(-1)).toMatchObject({ type: "error", code: expected })
      expect(socket.closes.at(-1)?.code).toBe(1008)
    })
  }
  test("position flood closes the sender and the rate state survives hibernation", async () => {
    const f = await racingFixture()
    for (let i = 0; i < SERVER_LIMITS.stateBurst; i += 1)
      await f.session.message(f.host, state(i), f.start)
    for (let i = 0; i < SERVER_LIMITS.stateOverflowBurst; i++)
      await f.recover().message(f.host, state(98), f.start)
    expect(f.host.readyState).toBe(1)
    await f.recover().message(f.host, state(99), f.start)
    expect(f.host.frames.at(-1)).toMatchObject({ type: "error", code: "rate_limited" })
    expect(f.host.closes.at(-1)?.code).toBe(1008)
  })
  test("repeated identical ready does not create DB writes and control flood is bounded", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    const a = await addPlayer(f.session, "a")
    await f.session.message(a, message({ type: "ready", ready: true }), TEST_NOW)
    const writes = f.storage.writes
    await f.session.message(a, message({ type: "ready", ready: true }), TEST_NOW)
    expect(f.storage.writes).toBe(writes)
    for (let i = 0; i < SERVER_LIMITS.controlBurst; i += 1) {
      await f.session.message(a, message({ type: "ready", ready: true }), TEST_NOW)
    }
    expect(a.closes.at(-1)?.reason).toBe("rate_limited")
  })
})
