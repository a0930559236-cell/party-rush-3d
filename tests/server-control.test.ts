import { describe, expect, test } from "bun:test"
import { createApp } from "../src/server/app"
import { type RoomRecord, RoomSession } from "../src/server/room-session"
import { INITIAL_CONTROL } from "../src/server/service-control"
import { controlFixture } from "./support/server-control-fixtures"
import {
  addPlayer,
  racingFixture,
  sessionFixture,
  TEST_LEASE,
  TEST_NOW,
} from "./support/server-fixtures"

const json = (value: object) => JSON.stringify(value)
describe("protected management transport", () => {
  test("disabled, missing, wrong, short, browser and query credentials never reach a DO", async () => {
    const f = controlFixture()
    f.env.ADMIN_CONTROL_ENABLED = "false"
    expect((await f.request("/admin/control", { method: "POST" })).status).toBe(503)
    f.env.ADMIN_CONTROL_ENABLED = "true"
    expect((await f.request("/admin/control", { method: "POST" })).status).toBe(401)
    expect(
      (
        await f.request("/admin/control", {
          method: "POST",
          headers: { Authorization: `Bearer ${"x".repeat(f.secret.length)}` },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await f.request("/admin/control", {
          headers: {
            Authorization: `Bearer ${f.secret}`,
            Origin: "https://a0930559236-cell.github.io",
          },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await f.request("/admin/control?token=forbidden", {
          headers: { Authorization: `Bearer ${f.secret}` },
        })
      ).status,
    ).toBe(403)
    f.env.ADMIN_API_TOKEN = "short-test-value"
    expect(
      (await f.request("/admin/control", { headers: { Authorization: "Bearer short-test-value" } }))
        .status,
    ).toBe(401)
    expect(f.calls).toHaveLength(0)
  })
  test("valid authorization reads control without CORS or secret disclosure", async () => {
    const f = controlFixture()
    const response = await f.request("/admin/control", {
      headers: { Authorization: `Bearer ${f.secret}` },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
    const text = await response.text()
    expect(text.includes(f.secret)).toBe(false)
    expect(JSON.parse(text)).toEqual(INITIAL_CONTROL)
  })
  test("malformed, empty, oversized and unsupported commands do not change durable controls", async () => {
    const f = controlFixture()
    expect((await f.admin({ requestId: "valid-request-id-1", expectedVersion: 0 })).status).toBe(
      400,
    )
    expect(
      (
        await f.admin({
          requestId: "valid-request-id-1",
          expectedVersion: 0,
          allowStart: false,
          unsupported: true,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await f.request("/admin/control", {
          method: "POST",
          headers: { Authorization: `Bearer ${f.secret}` },
          body: "{",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await f.request("/admin/control", {
          method: "POST",
          headers: { Authorization: `Bearer ${f.secret}` },
          body: "x".repeat(2049),
        })
      ).status,
    ).toBe(413)
    expect(await f.directory.control()).toEqual(INITIAL_CONTROL)
  })
})

describe("durable control fanout", () => {
  test("stop creation does not kick existing players or block joining their confirmed room", async () => {
    const f = controlFixture()
    const { code } = (await (await f.create()).json()) as { code: string }
    const host = await f.add(code, "host")
    const response = await f.admin({
      requestId: "stop-new-rooms-0001",
      expectedVersion: 0,
      allowCreate: false,
    })
    expect(response.status).toBe(200)
    expect((await f.create()).status).toBe(503)
    expect(host.closes).toHaveLength(0)
    const guest = await f.add(code, "guest")
    expect(guest.closes).toHaveLength(0)
    expect(await f.directory.lookup(code, TEST_NOW)).not.toBeNull()
  })
  test("emergency reaches two live rooms; the same command retries only failed deliveries", async () => {
    const f = controlFixture()
    const { code: a } = (await (await f.create()).json()) as { code: string }
    const { code: b } = (await (await f.create()).json()) as { code: string }
    const host = await f.add(a, "host"),
      guest = await f.add(b, "guest")
    f.failedDeliveries.add(b)
    const command = {
      requestId: "emergency-request-001",
      expectedVersion: 0,
      terminateExisting: true,
    }
    const first = await f.admin(command)
    expect(first.status).toBe(503)
    const body = await first.json()
    expect(body).toMatchObject({
      error: { code: "control_delivery_incomplete" },
      pendingRooms: [b],
    })
    expect(JSON.stringify(body).includes(f.secret)).toBe(false)
    expect(JSON.stringify(body).includes(f.rooms.get(a)?.lease.token ?? "missing")).toBe(false)
    expect(host.closes.at(-1)?.reason).toBe("service_terminated")
    expect(guest.closes).toHaveLength(0)
    expect(await f.directory.control()).toMatchObject({
      version: 1,
      allowCreate: false,
      allowStart: false,
      terminateEpoch: 1,
    })
    f.failedDeliveries.clear()
    expect((await f.admin(command)).status).toBe(200)
    expect(guest.closes.at(-1)?.reason).toBe("service_terminated")
    expect(await f.directory.control()).toMatchObject({ version: 1, terminateEpoch: 1 })
    expect((await f.admin(command)).status).toBe(200)
    expect(f.releases.filter((code) => code === a)).toHaveLength(1)
    expect(f.releases.filter((code) => code === b)).toHaveLength(1)
    expect((await f.admin({ ...command, allowCreate: true })).status).toBe(409)
    expect(
      (await f.admin({ requestId: "stale-new-request-001", expectedVersion: 0, allowStart: true }))
        .status,
    ).toBe(409)
  })
  test("a new app instance can retry a stored command after a transport failure", async () => {
    const f = controlFixture()
    const { code } = (await (await f.create()).json()) as { code: string }
    const socket = await f.add(code, "player")
    f.failedDeliveries.add(code)
    const command = {
      requestId: "recover-management-01",
      expectedVersion: 0,
      terminateExisting: true,
    }
    expect((await f.admin(command)).status).toBe(503)
    f.failedDeliveries.clear()
    const recoveredApp = createApp()
    const response = await recoveredApp.fetch(
      new Request("http://localhost:8787/admin/control", {
        method: "POST",
        headers: { Authorization: `Bearer ${f.secret}` },
        body: json(command),
      }),
      f.env,
    )
    expect(response.status).toBe(200)
    expect(socket.closes.at(-1)?.reason).toBe("service_terminated")
  })
})

describe("room control survives recovery", () => {
  test("stop new races cancels a countdown and clears readiness", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    const a = await addPlayer(f.session, "a"),
      b = await addPlayer(f.session, "b")
    await f.session.message(a, json({ type: "ready", ready: true }), TEST_NOW)
    await f.session.message(b, json({ type: "ready", ready: true }), TEST_NOW)
    const recovered = f.recover()
    await recovered.applyControl(
      TEST_LEASE.token,
      { ...INITIAL_CONTROL, version: 1, allowStart: false },
      TEST_NOW + 1000,
    )
    await recovered.alarm(TEST_NOW + 3000)
    const record = await f.storage.get<RoomRecord>("room")
    expect(record?.room.phase).toBe("lobby")
    expect(record?.room.players.every((p) => !p.ready)).toBe(true)
    expect(a.frames.some((m) => m.type === "phase" && m.phase === "racing")).toBe(false)
  })
  test("stop new races lets a running race finish and prevents the next one", async () => {
    const f = await racingFixture()
    const recovered = f.recover()
    await recovered.applyControl(
      TEST_LEASE.token,
      { ...INITIAL_CONTROL, version: 1, allowStart: false },
      f.start + 1,
    )
    await recovered.message(f.host, json({ type: "finish", timeMs: 1000 }), f.start + 1000)
    await recovered.message(f.guest, json({ type: "finish", timeMs: 2000 }), f.start + 2000)
    expect(f.host.frames.at(-1)?.type).toBe("results")
    await recovered.message(f.host, json({ type: "restart" }), f.start + 3000)
    await f.recover().message(f.host, json({ type: "ready", ready: true }), f.start + 4000)
    expect(f.host.frames.at(-1)).toMatchObject({ type: "error", code: "new_races_paused" })
    expect(f.host.closes).toHaveLength(0)
  })
  test("fresh directory controls are rechecked before a race, covering a missed notification", async () => {
    const f = sessionFixture()
    await f.session.initialize(TEST_LEASE, 1, TEST_NOW)
    const a = await addPlayer(f.session, "a")
    const guarded = new RoomSession({
      ...f.ports,
      readControl: async () => ({ ...INITIAL_CONTROL, version: 1, allowStart: false }),
    })
    await guarded.message(a, json({ type: "ready", ready: true }), TEST_NOW)
    expect(a.frames.at(-1)).toMatchObject({ type: "error", code: "new_races_paused" })
  })
  test("wrong lease and stale version cannot terminate another valid room", async () => {
    const f = await racingFixture()
    expect(
      await f.session.applyControl(
        "wrong",
        { ...INITIAL_CONTROL, version: 3, terminateEpoch: 1 },
        f.start,
      ),
    ).toBe(false)
    await f.session.applyControl(TEST_LEASE.token, { ...INITIAL_CONTROL, version: 2 }, f.start)
    await f.session.applyControl(
      TEST_LEASE.token,
      { ...INITIAL_CONTROL, version: 1, allowStart: false },
      f.start,
    )
    expect(f.host.closes).toHaveLength(0)
    expect((await f.storage.get<RoomRecord>("room"))?.control?.version).toBe(2)
  })
  test("failed release retains a durable close request and an alarm; retry after recovery completes", async () => {
    const f = await racingFixture()
    const release = f.ports.release
    f.ports.release = async () => {
      throw new Error("release unavailable")
    }
    const command = {
      ...INITIAL_CONTROL,
      version: 1,
      allowStart: false,
      allowCreate: false,
      terminateEpoch: 1,
    }
    await expect(f.session.applyControl(TEST_LEASE.token, command, f.start)).rejects.toThrow(
      "release unavailable",
    )
    expect((await f.storage.get<RoomRecord>("room"))?.closingReason).toBe("service_terminated")
    expect(f.storage.alarm).toBe(f.start + 5000)
    f.ports.release = release
    await f.recover().alarm(f.start + 5000)
    expect(f.storage.values.size).toBe(0)
    expect(f.storage.alarm).toBeNull()
    expect(f.releases).toHaveLength(1)
  })
  test("one failed socket close is retried without falsely reporting a completed termination", async () => {
    const f = await racingFixture()
    const close = f.host.close.bind(f.host)
    let failed = true
    f.host.close = (code, reason) => {
      if (failed) throw new Error("close failed")
      close(code, reason)
    }
    const command = { ...INITIAL_CONTROL, version: 1, terminateEpoch: 1 }
    await expect(f.session.applyControl(TEST_LEASE.token, command, f.start)).rejects.toThrow(
      "socket close failed",
    )
    expect(f.releases).toHaveLength(0)
    failed = false
    expect(await f.recover().applyControl(TEST_LEASE.token, command, f.start + 1000)).toBe(true)
    expect(f.host.closes.at(-1)?.reason).toBe("service_terminated")
    expect(f.releases).toHaveLength(1)
  })
})
