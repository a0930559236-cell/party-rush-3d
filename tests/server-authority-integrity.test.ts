import { expect, test } from "bun:test"
import { AuthenticatedRoomSession } from "../src/server/authenticated-session"
import { createHostCredential, verifyHostCredential } from "../src/server/room-auth"
import type { RoomRecord } from "../src/server/room-session"
import { auth, authenticatedFixture, PartySocket } from "./support/authenticated-room-fixtures"
import { publicRoomFixture } from "./support/public-room-fixtures"

test("a legacy admin command without an independent host capability is rejected before reservation", async () => {
  const f = controlFixture()
  const response = await f.request("/admin/rooms", {
    method: "POST",
    headers: { Authorization: `Bearer ${f.secret}` },
    body: JSON.stringify({ requestId: crypto.randomUUID(), issuedAtMs: TEST_NOW }),
  })
  expect(response.status).toBe(400)
  expect(f.calls).toHaveLength(0)
})

import { controlFixture } from "./support/server-control-fixtures"
import { TEST_LEASE, TEST_NOW } from "./support/server-fixtures"

test("admin creation accepts a separate host proof, preserves replay and never stores plaintext", async () => {
  const f = controlFixture(),
    credential = createHostCredential()
  const body = { requestId: crypto.randomUUID(), issuedAtMs: TEST_NOW, hostCredential: credential }
  const request = (value: object) =>
    f.request("/admin/rooms", {
      method: "POST",
      headers: { Authorization: `Bearer ${f.secret}` },
      body: JSON.stringify(value),
    })
  const first = await request(body),
    second = await request(body)
  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  const created = (await first.json()) as { code: string; roomInstanceId: string }
  expect(((await second.json()) as { code: string }).code).toBe(created.code)
  const lease = await f.directory.lookup(created.code, TEST_NOW)
  expect(lease?.owner !== undefined).toBe(true)
  if (lease?.owner === undefined) throw new Error("Missing host binding")
  expect(
    await verifyHostCredential(
      credential,
      lease.owner,
      f.env.ENVIRONMENT,
      created.roomInstanceId,
      TEST_NOW,
    ),
  ).toBe(true)
  expect((await request({ ...body, hostCredential: createHostCredential() })).status).toBe(409)
  expect((await request({ ...body, ownerProof: "0".repeat(64) })).status).toBe(400)
  expect(JSON.stringify([...f.directoryStorage.values.values()]).includes(credential)).toBe(false)
  expect(JSON.stringify(created).includes(credential)).toBe(false)
})

test("public-created room accepts only its Turnstile-bound bootstrap capability", async () => {
  const f = publicRoomFixture(),
    body = await f.body(),
    response = await f.request(body)
  expect(response.status).toBe(200)
  const created = (await response.json()) as { code: string }
  const lease = await f.directory.lookup(created.code, TEST_NOW)
  if (lease === null) throw new Error("Missing public room")
  const g = await authenticatedFixture()
  await g.storage.deleteAll()
  const session = new AuthenticatedRoomSession(g.ports, "staging", g.limits)
  await session.initialize(lease, 42, TEST_NOW)
  const socket = new PartySocket()
  expect(await session.connect(socket, crypto.randomUUID(), lease.token, TEST_NOW)).toBeNull()
  await session.message(
    socket,
    JSON.stringify({ ...auth(socket.last("challenge")), hostCredential: body.hostCredential }),
    TEST_NOW,
  )
  expect(socket.last("session").hostId).toBe(socket.last("session").you)
})

test("legacy ownerless rooms fail closed without choosing the first arrival", async () => {
  const f = await authenticatedFixture()
  await f.storage.deleteAll()
  const session = new AuthenticatedRoomSession(f.ports, "local", f.limits)
  await session.initialize(TEST_LEASE, 1, TEST_NOW)
  expect(
    await session.connect(new PartySocket(), crypto.randomUUID(), TEST_LEASE.token, TEST_NOW),
  ).toBe("protocol_upgrade_required")
  expect(f.releases).toHaveLength(1)
  expect(f.storage.values.size).toBe(0)
})

test("alarm upgrades legacy persisted data by closing raw v1 sockets and releasing the old room", async () => {
  const f = await authenticatedFixture(),
    old = new PartySocket()
  const record = await f.storage.get<RoomRecord>("room")
  if (record === undefined) throw new Error("Missing legacy snapshot")
  await f.storage.put("room", {
    ...record,
    room: { ...record.room, hostControlled: false, phase: "countdown", phaseEndsAtMs: TEST_NOW },
  })
  f.storage.values.delete("authority-v2")
  old.serializeAttachment({ v: 1, playerId: "legacy" })
  f.ports.accept(old)
  await f.recover()
  await f.session.alarm(TEST_NOW + 1)
  expect(old.readyState).toBe(3)
  expect(old.last("error").code).toBe("protocol_upgrade_required")
  expect(f.releases).toHaveLength(1)
  expect(f.storage.values.size).toBe(0)
})

test("missing or mismatched durable authority cannot be rebuilt from roster or reset by initialize replay", async () => {
  for (const mode of ["missing", "version", "instance", "environment"]) {
    const f = await authenticatedFixture()
    await f.join(true)
    await f.join()
    const authority = f.storage.values.get("authority-v2") as Record<string, unknown>
    if (mode === "missing") f.storage.values.delete("authority-v2")
    else
      f.storage.values.set("authority-v2", {
        ...authority,
        ...(mode === "version"
          ? { v: 1 }
          : mode === "instance"
            ? { instance: crypto.randomUUID() }
            : { environment: "production" }),
      })
    await f.recover()
    expect(await f.session.initialize(f.lease, 99, TEST_NOW)).toBe(false)
    expect(
      await f.session.connect(new PartySocket(), crypto.randomUUID(), f.lease.token, TEST_NOW),
    ).toBe("protocol_upgrade_required")
  }
})

test("an unclaimed guest cannot self-elect; a valid later host can claim once", async () => {
  const f = await authenticatedFixture(),
    guest = await f.join()
  await f.command(guest, { type: "start" })
  expect(guest.last("error").code).toBe("host_required")
  const host = await f.join(true)
  expect(host.last("session").hostId).toBe(host.last("session").you)
  const duplicate = await f.join(true)
  expect(duplicate.last("error").code).toBe("host_authentication_failed")
})

test("guest recovery secret cannot bootstrap a host; cross-room recovery fails", async () => {
  const f = await authenticatedFixture(),
    guest = await f.join()
  const stolenRole = await f.connect()
  await f.session.message(
    stolenRole,
    JSON.stringify({
      ...auth(stolenRole.last("challenge")),
      hostCredential: guest.last("session").resumeCredential,
    }),
    TEST_NOW,
  )
  expect(stolenRole.last("error").code).toBe("host_authentication_failed")
  const other = await authenticatedFixture(),
    socket = await other.connect()
  await other.session.message(
    socket,
    JSON.stringify({
      ...auth(socket.last("challenge")),
      resumeCredential: guest.last("session").resumeCredential,
    }),
    TEST_NOW,
  )
  expect(socket.last("error").code).toBe("recovery_rejected")
})

test("expired bootstrap and all late recovery are denied after room expiry", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true)
  await f.join()
  await f.session.alarm(f.lease.expiresAtMs)
  expect(
    await f.session.connect(
      new PartySocket(),
      crypto.randomUUID(),
      f.lease.token,
      f.lease.expiresAtMs,
    ),
  ).toBe("room_not_found")
  expect(host.readyState).toBe(3)
})

test("eight occupied seats include disconnected racers and allow only recovery into their existing slot", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    players = [host]
  for (let i = 1; i < 8; i++) players.push(await f.join())
  const old = players[7]
  if (old === undefined) throw new Error("Missing racer")
  await f.session.leave(old, TEST_NOW)
  old.close()
  const intruder = await f.join()
  expect(intruder.last("error").code).toBe("room_full")
  const restored = await f.resume(old)
  expect(restored.last("session").you).toBe(old.last("session").you)
  expect((await f.storage.get<RoomRecord>("room"))?.room.players).toHaveLength(8)
})

test("sequence replay is rejected, and simultaneous restart cannot erase a subsequent lobby", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const socket of [host, guest]) await f.command(socket, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.command(host, { type: "finish", timeMs: 10 }, TEST_NOW + 3100)
  await f.command(guest, { type: "finish", timeMs: 20 }, TEST_NOW + 3100)
  await f.command(host, { type: "restart" }, TEST_NOW + 3200)
  await f.command(host, { type: "restart" }, TEST_NOW + 3201)
  expect(host.last("error").code).toBe("restart_not_allowed")
  expect((await f.storage.get<RoomRecord>("room"))?.room.players.every((p) => !p.ready)).toBe(true)
  await f.command(guest, { type: "ready", ready: true }, TEST_NOW + 3300, { seq: 1 })
  expect(guest.last("error").code).toBe("stale_or_invalid_command")
})

test("explicit departure revokes immediately and transfers only to an online authenticated identity", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  await f.command(host, { type: "leave" })
  expect(guest.last("authority").hostId).toBe(guest.last("session").you)
  const denied = await f.resume(host)
  expect(denied.last("error").code).toBe("recovery_rejected")
})

test("orphaned socket is detected after restoration and gets a bounded grace window", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  host.close()
  await f.recover()
  await f.session.alarm(TEST_NOW + 100)
  expect(guest.frames.at(-1)?.hostVersion).toBe(1)
  await f.session.alarm(TEST_NOW + 30100)
  expect(guest.last("authority").hostVersion).toBe(2)
})

test("hibernation with a different runtime environment cannot reuse the host or recovery authority", async () => {
  const f = await authenticatedFixture()
  await f.join(true)
  await f.recover("staging")
  expect(
    await f.session.connect(new PartySocket(), crypto.randomUUID(), f.lease.token, TEST_NOW),
  ).toBe("environment_mismatch")
})

test("stalled authentication and oversize frames close without allocating a player", async () => {
  const f = await authenticatedFixture(),
    socket = await f.connect()
  await f.session.alarm(TEST_NOW + f.limits.joinMs)
  expect(socket.readyState).toBe(3)
  expect(f.releases).toHaveLength(1)
  const fresh = await authenticatedFixture()
  const large = await fresh.connect()
  await fresh.session.message(large, "x".repeat(1025), TEST_NOW)
  expect(large.last("error").code).toBe("frame_too_large")
  expect((await fresh.storage.get<RoomRecord>("room"))?.room.players).toHaveLength(0)
})

test("position relay after authority admission still performs zero per-frame storage reads or writes", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const socket of [host, guest]) await f.command(socket, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  const reads = f.storage.reads,
    writes = f.storage.writes,
    alarms = f.storage.alarmWrites
  for (let i = 0; i < 150; i++)
    await f.command(
      host,
      { type: "state", p: [0, 1, i], v: [0, 0, 8], yaw: 0, st: "run", cp: 1 },
      TEST_NOW + 3000 + i * 70,
    )
  expect(f.storage.reads - reads).toBe(0)
  expect(f.storage.writes - writes).toBe(0)
  expect(f.storage.alarmWrites - alarms).toBe(0)
  expect(guest.frames.filter((m) => m.type === "states").length >= 150).toBe(true)
})

test("room deadline permits original racing recovery during grace but forbids restart and eventually closes", async () => {
  const f = await authenticatedFixture(8, 120000, 60000),
    host = await f.join(true),
    guest = await f.join()
  const now = f.lease.expiresAtMs - 10000
  for (const socket of [host, guest]) await f.command(socket, { type: "ready", ready: true }, now)
  await f.command(host, { type: "start" }, now)
  await f.session.alarm(now + 3000)
  await f.session.leave(guest, f.lease.expiresAtMs - 100)
  guest.close()
  const restored = await f.resume(guest, f.lease.expiresAtMs + 1)
  expect(restored.last("session").resumed).toBe(true)
  await f.command(host, { type: "finish", timeMs: 4000 }, f.lease.expiresAtMs + 10)
  await f.command(restored, { type: "finish", timeMs: 4500 }, f.lease.expiresAtMs + 10)
  await f.command(host, { type: "restart" }, f.lease.expiresAtMs + 11)
  expect(host.last("error").code).toBe("restart_not_allowed")
  await f.session.alarm(f.lease.expiresAtMs + 120000)
  expect(host.last("error").code).toBe("room_grace_expired")
  expect(f.storage.values.size).toBe(0)
})

test("a finished host remains online while awaiting slower racers; a stalled unfinished peer gets recovery grace", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const socket of [host, guest]) await f.command(socket, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  await f.command(host, { type: "finish", timeMs: 1000 }, TEST_NOW + 4000)
  await f.session.alarm(TEST_NOW + 34000)
  expect(host.readyState).toBe(1)
  expect(guest.readyState).toBe(3)
  const recovered = await f.resume(guest, TEST_NOW + 35000)
  expect(recovered.last("session").you).toBe(guest.last("session").you)
  expect(recovered.last("session").hostId).toBe(host.last("session").you)
})

test("corrupt partial join cannot preserve an unauthenticated roster identity across recovery", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true)
  await f.join()
  const record = await f.storage.get<RoomRecord>("room")
  if (record === undefined || record.room.players[0] === undefined) throw new Error("Missing room")
  await f.storage.put("room", {
    ...record,
    room: {
      ...record.room,
      players: [
        ...record.room.players,
        { ...record.room.players[0], id: crypto.randomUUID(), name: "Orphan" },
      ],
    },
  })
  await f.recover()
  await f.session.alarm(TEST_NOW + 1)
  const recovered = await f.storage.get<RoomRecord>("room")
  expect(recovered?.room.players).toHaveLength(2)
  expect(host.frames.at(-1)?.hostId).toBe(host.last("session").you)
})

test("idle cleanup triggered by a late message cannot resurrect the authority record", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true)
  await f.join()
  await f.command(host, { type: "ready", ready: true }, TEST_NOW + 6 * 60000)
  expect(f.storage.values.size).toBe(0)
  expect(f.releases).toHaveLength(1)
})

test("a newly observed emergency during start closes all peers without sending on closed sockets", async () => {
  const f = await authenticatedFixture(),
    host = await f.join(true),
    guest = await f.join()
  for (const socket of [host, guest]) await f.command(socket, { type: "ready", ready: true })
  f.setControl({ allowCreate: false, allowStart: false, version: 1, terminateEpoch: 1 })
  await f.command(host, { type: "start" })
  expect(f.storage.values.size).toBe(0)
  expect(host.readyState).toBe(3)
  expect(guest.last("error").code).toBe("service_terminated")
})
