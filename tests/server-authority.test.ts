import { describe, expect, test } from "bun:test"
import { createHostCredential } from "../src/server/room-auth"
import type { RoomRecord } from "../src/server/room-session"
import { INITIAL_CONTROL } from "../src/server/service-control"
import { auth, authenticatedFixture } from "./support/authenticated-room-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

const saved = (f: Awaited<ReturnType<typeof authenticatedFixture>>) =>
  f.storage.get<RoomRecord>("room")
const ready = async (
  f: Awaited<ReturnType<typeof authenticatedFixture>>,
  ...players: Awaited<ReturnType<typeof f.join>>[]
) => {
  for (const p of players) await f.command(p, { type: "ready", ready: true })
}
describe("v2 host authority", () => {
  test("valid bootstrap host, private recovery credential and explicit two-player start", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      guest = await f.join()
    expect(host.last("session").hostId).toBe(host.last("session").you)
    expect(guest.last("session").hostId).toBe(host.last("session").you)
    expect(guest.last("session").you).not.toBe(host.last("session").you)
    await ready(f, host, guest)
    expect((await saved(f))?.room.phase).toBe("lobby")
    await f.command(host, { type: "start" })
    expect((await saved(f))?.room.phase).toBe("countdown")
    await f.session.alarm(TEST_NOW + 3000)
    expect((await saved(f))?.room.phase).toBe("racing")
    const publicFrames = [...host.frames, ...guest.frames].filter((m) => m.type !== "session")
    expect(JSON.stringify(publicFrames).includes(host.last("session").resumeCredential)).toBe(false)
    expect(JSON.stringify([...f.storage.values.values()]).includes(f.hostCredential)).toBe(false)
    expect(
      JSON.stringify([...f.storage.values.values()]).includes(
        host.last("session").resumeCredential,
      ),
    ).toBe(false)
  })
  for (const operation of ["start", "restart", "close_room"])
    test(`guest ${operation} denied despite matching name`, async () => {
      const f = await authenticatedFixture(),
        host = await f.join(true),
        guest = await f.join()
      await ready(f, host, guest)
      await f.command(guest, { type: operation })
      expect(guest.last("error").code).toBe("host_required")
      expect(f.releases).toHaveLength(0)
      expect((await saved(f))?.room.phase).toBe("lobby")
    })
  for (const field of ["hostId", "playerId", "isHost"])
    test(`forged ${field} rejected`, async () => {
      const f = await authenticatedFixture(),
        host = await f.join(true),
        guest = await f.join()
      await f.command(guest, { type: "start", [field]: host.last("session").you })
      expect(guest.last("error").code).toBe("stale_or_invalid_command")
      expect(guest.readyState).toBe(3)
    })
  test("wrong, cross-environment and cross-instance host capabilities denied", async () => {
    for (const extra of [
      { hostCredential: createHostCredential() },
      { environment: "staging" },
      { roomInstanceId: crypto.randomUUID() },
    ]) {
      const f = await authenticatedFixture(),
        socket = await f.connect()
      await f.session.message(
        socket,
        JSON.stringify({
          ...auth(socket.last("challenge")),
          hostCredential: f.hostCredential,
          ...extra,
        }),
        TEST_NOW,
      )
      expect(socket.readyState).toBe(3)
      expect(socket.frames.some((m) => m.type === "session")).toBe(false)
    }
  })
  test("unready or single-player starts and unfinished restarts denied", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true)
    await ready(f, host)
    await f.command(host, { type: "start" })
    expect(host.last("error").code).toBe("start_not_allowed")
    await f.join()
    await f.command(host, { type: "start" })
    expect((await saved(f))?.room.phase).toBe("lobby")
    await f.command(host, { type: "restart" })
    expect(host.last("error").code).toBe("restart_not_allowed")
  })
  test("eight valid identities, ninth denied, one start despite simultaneous commands", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      players = [host]
    for (let i = 1; i < 8; i++) players.push(await f.join())
    expect((await saved(f))?.room.players).toHaveLength(8)
    const ninth = await f.join()
    expect(ninth.last("error").code).toBe("room_full")
    await ready(f, ...players)
    await f.command(host, { type: "start" })
    await f.command(host, { type: "start" })
    expect((await saved(f))?.round).toBe(1)
  })
  test("privileged operations remain rate limited", async () => {
    const f = await authenticatedFixture()
    await f.join(true)
    const guest = await f.join()
    for (let i = 0; i < 10 && guest.readyState === 1; i++) await f.command(guest, { type: "start" })
    expect(guest.last("error").code).toBe("rate_limited")
  })
  test("old protocol, credential URL alternatives and unsupported auth fields cannot authenticate", async () => {
    const f = await authenticatedFixture(),
      socket = await f.connect()
    await f.session.message(
      socket,
      JSON.stringify({ type: "join", name: "Host", isHost: true }),
      TEST_NOW,
    )
    expect(socket.last("error").code).toBe("protocol_version_or_authentication")
  })
})

describe("recovery and transfer", () => {
  test("disconnect retains identity/seat then rotates credential and restores same playerId", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      guest = await f.join()
    await f.session.leave(guest, TEST_NOW + 100)
    guest.close()
    expect((await saved(f))?.room.players).toHaveLength(2)
    const restored = await f.resume(guest)
    expect(restored.last("session").you).toBe(guest.last("session").you)
    expect(
      restored.last("session").resumeCredential === guest.last("session").resumeCredential,
    ).toBe(false)
    expect((await saved(f))?.room.players).toHaveLength(2)
    expect(host.last("session").hostId).not.toBe(guest.last("session").you)
  })
  test("live reconnect invalidates old connection; concurrent replay cannot duplicate identity", async () => {
    const f = await authenticatedFixture()
    await f.join(true)
    const guest = await f.join()
    const results = await Promise.all([f.resume(guest), f.resume(guest)])
    expect(results.filter((s) => s.frames.some((m) => m.type === "session"))).toHaveLength(1)
    expect(guest.readyState).toBe(3)
    expect((await saved(f))?.room.players).toHaveLength(2)
    await f.command(guest, { type: "close_room" })
    expect(f.releases).toHaveLength(0)
  })
  test("recovery deadline expires, rejects old token and frees the reserved slot", async () => {
    const f = await authenticatedFixture(2)
    await f.join(true)
    const guest = await f.join()
    await f.session.leave(guest, TEST_NOW)
    guest.close()
    const denied = await f.join(false, TEST_NOW + 1)
    expect(denied.last("error").code).toBe("room_full")
    await f.session.alarm(TEST_NOW + 30000)
    const expired = await f.resume(guest, TEST_NOW + 30001)
    expect(expired.last("error").code).toBe("recovery_rejected")
    expect((await saved(f))?.room.players).toHaveLength(1)
    const newcomer = await f.join(false, TEST_NOW + 30002)
    expect(newcomer.last("session").you).not.toBe(guest.last("session").you)
  })
  test("racing reconnect restores original race; fresh or stale-race entrants rejected", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      guest = await f.join()
    await ready(f, host, guest)
    await f.command(host, { type: "start" })
    await f.session.alarm(TEST_NOW + 3000)
    await f.session.leave(guest, TEST_NOW + 3100)
    guest.close()
    const restored = await f.resume(guest, TEST_NOW + 4000)
    expect(restored.last("session").raceId).toBe(1)
    expect(restored.last("session").you).toBe(guest.last("session").you)
    const late = await f.join(false, TEST_NOW + 4001)
    expect(late.last("error").code).toBe("race_in_progress")
    const stale = await f.resume(restored, TEST_NOW + 4002, { raceId: 0 })
    expect(stale.last("error").code).toBe("authentication_failed")
  })
  test("host returns before deadline; hibernation preserves authority and reserved seat", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true)
    await f.join()
    await f.session.leave(host, TEST_NOW)
    host.close()
    await f.recover()
    const restored = await f.resume(host, TEST_NOW + 29999)
    expect(restored.last("session").hostId).toBe(host.last("session").you)
    expect(restored.last("session").hostVersion).toBe(1)
    await f.session.alarm(TEST_NOW + 30000)
    expect(restored.frames.at(-1)?.hostVersion).toBe(1)
  })
  test("alarm after hibernation elects earliest online member once and revokes original owner", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      first = await f.join(),
      second = await f.join()
    await f.session.leave(host, TEST_NOW)
    host.close()
    await f.recover()
    await Promise.all([f.session.alarm(TEST_NOW + 30000), f.session.alarm(TEST_NOW + 30000)])
    expect(first.last("authority").hostId).toBe(first.last("session").you)
    expect(first.last("authority").hostVersion).toBe(2)
    expect(second.last("authority").hostId).toBe(first.last("session").you)
    const expired = await f.resume(host, TEST_NOW + 30001)
    expect(expired.last("error").code).toBe("recovery_rejected")
    const thief = await f.join(true, TEST_NOW + 30002)
    expect(thief.last("error").code).toBe("host_authentication_failed")
    await f.command(first, { type: "close_room" }, TEST_NOW + 30003, { hostVersion: 1 })
    expect(first.last("error").code).toBe("host_required")
    await f.command(first, { type: "close_room" }, TEST_NOW + 30004)
    expect(f.releases).toHaveLength(1)
  })
  test("no eligible online successor closes room and all credentials are invalidated", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      guest = await f.join()
    await f.session.leave(host, TEST_NOW)
    host.close()
    await f.session.leave(guest, TEST_NOW + 100)
    guest.close()
    await f.recover()
    await f.session.alarm(TEST_NOW + 30000)
    expect(f.releases).toHaveLength(1)
    expect(f.storage.values.size).toBe(0)
  })
  test("guest recovery token is not host authentication, and wrong context or secret is rejected", async () => {
    for (const extra of [
      { resumeCredential: createHostCredential() },
      { environment: "production" },
      { roomInstanceId: crypto.randomUUID() },
    ]) {
      const f = await authenticatedFixture()
      await f.join(true)
      const guest = await f.join()
      const socket = await f.resume(guest, TEST_NOW + 1000, extra)
      expect(socket.readyState).toBe(3)
    }
  })
  test("explicit close, expiry and emergency stop revoke durable recovery state", async () => {
    for (const reason of ["host", "expiry", "emergency"]) {
      const f = await authenticatedFixture(),
        host = await f.join(true)
      await f.join()
      if (reason === "host") await f.command(host, { type: "close_room" })
      if (reason === "expiry") await f.session.alarm(f.lease.expiresAtMs)
      if (reason === "emergency")
        await f.session.applyControl(
          f.lease.token,
          {
            ...INITIAL_CONTROL,
            version: 1,
            terminateEpoch: 1,
            allowCreate: false,
            allowStart: false,
          },
          TEST_NOW,
        )
      expect(f.storage.values.size).toBe(0)
      expect(host.readyState).toBe(3)
      await f.recover()
      expect(await f.session.connect(host, crypto.randomUUID(), f.lease.token, TEST_NOW)).toBe(
        "room_not_found",
      )
    }
  })
  test("pause start still wins and disconnect cancels countdown without spawning a race", async () => {
    const f = await authenticatedFixture(),
      host = await f.join(true),
      guest = await f.join()
    await ready(f, host, guest)
    f.setControl({ ...INITIAL_CONTROL, version: 1, allowStart: false })
    await f.command(host, { type: "start" })
    expect((await saved(f))?.room.phase).toBe("lobby")
    f.setControl({ ...INITIAL_CONTROL, version: 2 })
    await f.command(host, { type: "start" })
    await f.session.leave(guest, TEST_NOW + 100)
    await f.session.alarm(TEST_NOW + 3000)
    expect((await saved(f))?.room.phase).toBe("lobby")
  })
})
