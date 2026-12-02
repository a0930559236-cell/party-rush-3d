/** Accelerated server-core workload, NOT a real-time cloud/phone or SQLite billing measurement. */
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { RoomDirectory } from "../../src/server/room-directory"
import { RoomSession, type RoomSocket } from "../../src/server/room-session"
import { roomLimits } from "../../src/server/server-policy"
import { MemoryStorage, TEST_NOW } from "./server-fixtures"

class Storage extends MemoryStorage {
  alarmReads = 0
  peakValueBytes = 0
  override async getAlarm() {
    this.alarmReads++
    return super.getAlarm()
  }
  override async put<T>(key: string, value: T) {
    this.peakValueBytes = Math.max(this.peakValueBytes, Buffer.byteLength(JSON.stringify(value)))
    await super.put(key, value)
  }
}
class Socket implements RoomSocket {
  readyState = 1
  attachment: unknown = null
  outgoing = 0
  outgoingBytes = 0
  resultFrames = 0
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value)
  }
  deserializeAttachment() {
    return structuredClone(this.attachment)
  }
  send(raw: string) {
    this.outgoing++
    this.outgoingBytes += Buffer.byteLength(raw)
    if (raw.startsWith('{"type":"results"')) this.resultFrames++
  }
  close() {
    this.readyState = 3
  }
}
const json = (value: object) => JSON.stringify(value)
const work = mkdtempSync(resolve("node_modules/.party-tools/capacity-simulation-"))
const rows: object[] = []
async function run(humans: number, ai: boolean) {
  const began = performance.now(),
    storage = new Storage(),
    directoryStorage = new Storage(),
    limits = roomLimits({ ENVIRONMENT: "production" }),
    directory = new RoomDirectory(directoryStorage, limits)
  const reserved = await directory.reserve(TEST_NOW, () => 0.4827)
  assert.equal(reserved.kind, "reserved")
  if (reserved.kind !== "reserved") throw Error("No lease")
  await directory.confirm(reserved.lease.code, reserved.lease.token)
  const sockets: Socket[] = [],
    lease = { ...reserved.lease, matchSettings: { fillBots: ai, targetPlayers: 8 } },
    session = new RoomSession(
      {
        storage,
        sockets: () => sockets.filter((s) => s.readyState === 1),
        accept: (s) => sockets.push(s as Socket),
        release: async (l) => {
          await directory.release(l.code, l.token)
        },
        readControl: () => directory.control(),
        chargeRuntime: (l, now, load) => directory.chargeRuntime(l.code, l.token, now, load),
      },
      limits,
      true,
    )
  await session.initialize(lease, 42, TEST_NOW)
  for (let i = 0; i < humans; i++) {
    const s = new Socket()
    assert.equal(await session.connect(s, `human-${i}`, lease.token, TEST_NOW), null)
    await session.message(
      s,
      json({ type: "join", name: `Player${i}`, mode: "party", colorIndex: i }),
      TEST_NOW,
    )
  }
  let stateFrames = 0,
    controlFrames = humans,
    alarms = 0,
    rounds = 0,
    series = 0,
    finishedAt: number | null = null,
    lastRound = 0
  for (let tick = 0; tick < 20 * 60 * 15; tick++) {
    const now = TEST_NOW + (tick * 1000) / 15
    while (storage.alarm !== null && storage.alarm <= now) {
      const at = storage.alarm
      await session.alarm(at)
      alarms++
      assert(alarms < 10000, "Runaway alarm loop")
    }
    let view = session.view()
    assert(view, "Room closed during normal workload")
    if (view.room.phase === "lobby") {
      for (const s of sockets) {
        await session.message(s, json({ type: "ready", ready: true }), now)
        controlFrames++
      }
      assert(await session.start("human-0", now), "Unable to start normal next round")
      controlFrames++
      finishedAt = null
      view = session.view()
      assert(view)
    }
    if (view.room.phase === "racing") {
      for (const s of sockets) {
        await session.message(
          s,
          json({ type: "state", p: [0, 1.1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 }),
          now,
        )
        stateFrames++
      }
      // With AI, the stock server NPC must finish and the server deadline DNFs the
      // stationary human load generators. Without AI, synthetic finish commands
      // exercise scoring/restart after one minute; this is not a physics pilot.
      if (!ai && now - (view.raceStartsAtMs ?? now) >= 60000) {
        for (const [i, s] of sockets.entries()) {
          await session.message(
            s,
            json({ type: "finish", timeMs: Math.round(now - (view.raceStartsAtMs ?? now)) + i }),
            now,
          )
          controlFrames++
        }
      }
    }
    view = session.view()
    assert(view)
    if (view.room.phase === "finished") {
      if (lastRound !== view.round) {
        lastRound = view.round
        rounds++
        finishedAt = now
        if (view.match?.rounds.length === 3) series++
      }
      if (finishedAt !== null && now - finishedAt >= 8000) {
        const host = sockets[0]
        assert(host)
        await session.message(host, json({ type: "restart" }), now)
        controlFrames++
        finishedAt = null
      }
    }
  }
  assert(rounds >= 3, "Did not exercise a full three-round series")
  assert(
    sockets.every((s) => s.readyState === 1),
    "A healthy client was disconnected",
  )
  const usage = await directory.capacity(TEST_NOW + 1199999)
  const row = {
    humans,
    ai,
    aiCount: ai ? 8 - humans : 0,
    simulatedSeconds: 1200,
    stateFrames,
    controlFrames,
    alarms,
    rounds,
    series,
    roomPutOps: storage.writes,
    roomAlarmWriteOps: storage.alarmWrites,
    roomGetOps: storage.reads,
    roomGetAlarmOps: storage.alarmReads,
    directoryPutOps: directoryStorage.writes,
    directoryGetOps: directoryStorage.reads,
    peakRoomValueBytes: storage.peakValueBytes,
    peakDirectoryValueBytes: directoryStorage.peakValueBytes,
    outgoingFrames: sockets.reduce((n, s) => n + s.outgoing, 0),
    outgoingBytes: sockets.reduce((n, s) => n + s.outgoingBytes, 0),
    budgetSecondsCharged: usage.runtimeSecondsUsed,
    simulationWallMs: Math.round(performance.now() - began),
  }
  rows.push(row)
  writeFileSync(
    resolve(work, "results.json"),
    JSON.stringify(
      { localOnly: true, accelerated: true, realCloud: false, realSQLite: false, rows },
      null,
      2,
    ),
  )
  console.log(JSON.stringify(row))
}
for (const humans of [2, 4, 8])
  for (const ai of humans === 8 ? [false] : [false, true]) await run(humans, ai)
console.log(
  JSON.stringify({
    status: "PASS",
    work,
    scenarios: rows.length,
    warning: "Accelerated server workload; billing rows/CPU/real users require cloud verification",
  }),
)
