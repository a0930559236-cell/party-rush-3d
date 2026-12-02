/** Real LOCAL SQLite/WebSockets. Synthetic human packets, stock server AI, test-only Siteverify. */
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { createHostCredential, hostProof, publicBinding } from "../../src/server/room-auth"
import { PAGES_ORIGIN } from "../../src/server/server-policy"
import { COURSES } from "../../src/shared/course-catalog"
import { matchStandings, pointsFor } from "../../src/shared/party-match"
import type { PartyServerMessage } from "../../src/shared/party-protocol"

type Client = {
  socket: WebSocket
  frames: PartyServerMessage[]
  context: PartyServerMessage | null
  seq: number
  phase: string
  payload: object
  sent: number
  received: number
  observedStateIds: Set<string>
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function frame<T extends PartyServerMessage["type"]>(
  c: Client,
  type: T,
  predicate: (m: Extract<PartyServerMessage, { type: T }>) => boolean = () => true,
  timeoutMs = 8000,
) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const found = c.frames.findLast(
      (m) => m.type === type && predicate(m as Extract<PartyServerMessage, { type: T }>),
    )
    if (found) return found as Extract<PartyServerMessage, { type: T }>
    await sleep(20)
  }
  throw Error(
    `Timed out: ${type}, errors=${c.frames.filter((m) => m.type === "error").map((m) => m.code)}`,
  )
}
function send(c: Client, payload: object) {
  const m = c.context
  assert(m)
  c.socket.send(
    JSON.stringify({
      version: 3,
      roomInstanceId: m.roomInstanceId,
      environment: m.environment,
      raceId: m.raceId,
      hostVersion: m.hostVersion,
      seq: ++c.seq,
      payload,
    }),
  )
  c.sent++
}
const idleState = () => ({
  type: "state",
  p: [0, 1.1, 0],
  v: [0, 0, 0],
  yaw: 0,
  st: "idle",
  cp: 0,
})
async function main() {
  const mixed = process.argv.includes("--mixed")
  if (process.versions.bun) {
    const work = resolve(`node_modules/.party-tools/five-rooms-${crypto.randomUUID().slice(0, 8)}`)
    await mkdir(work, { recursive: true })
    for (const [entry, file, target, external] of [
      ["tests/support/five-room-worker.js", "worker.mjs", "browser", ["cloudflare:workers"]],
      ["tests/support/five-room-runtime.ts", "driver.mjs", "node", ["miniflare", "ws"]],
    ] as const) {
      const result = await Bun.build({
        entrypoints: [entry],
        target,
        format: "esm",
        external: [...external],
      })
      if (!result.success || !result.outputs[0]) throw Error("Local build failed")
      await Bun.write(resolve(work, file), await result.outputs[0].text())
    }
    const child = Bun.spawn(
      ["node", resolve(work, "driver.mjs"), work, ...(mixed ? ["--mixed"] : [])],
      { stdout: "inherit", stderr: "inherit" },
    )
    if ((await child.exited) !== 0) throw Error("Five-room acceptance failed")
    return
  }
  const work = process.argv[2]
  assert(work)
  const { Miniflare, Log, LogLevel } = await import("miniflare")
  const Socket = createRequire(import.meta.url)("ws") as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => WebSocket
  const config = JSON.parse((await readFile("wrangler.jsonc", "utf8")).replace(/^\s*\/\/.*$/gm, ""))
  const secret = crypto.randomUUID() + crypto.randomUUID(),
    clients: Client[] = [],
    counts = mixed ? [8, 8, 2, 4, 6] : [8, 8, 8, 8, 8],
    started = Date.now()
  let workerRequests = 0,
    loadTimer: ReturnType<typeof setInterval> | undefined
  const loadTimers: ReturnType<typeof setInterval>[] = []
  const metricSamples: unknown[] = []
  let metricTimer: ReturnType<typeof setInterval> | undefined
  const runtime = new Miniflare({
    name: "five-room-local-only",
    rootPath: process.cwd(),
    host: "127.0.0.1",
    port: 0,
    modules: true,
    script: await readFile(resolve(work, "worker.mjs"), "utf8"),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings: {
      ...config.env.production.vars,
      ACTIVE_ROOMS: "5", // trial candidate; leaves every budget/rate/lifetime guard intact
      PRODUCTION_ORIGIN: PAGES_ORIGIN,
      MULTIPLAYER_ENABLED: "true",
      PUBLIC_ROOM_CREATION_ENABLED: "true",
      ADMIN_CONTROL_ENABLED: "true",
      ADMIN_API_TOKEN: secret,
      TURNSTILE_SECRET_KEY: `local-only-${crypto.randomUUID()}`,
      TURNSTILE_SITE_KEY: "local-public-site-key",
      TURNSTILE_EXPECTED_HOSTNAME: new URL(PAGES_ORIGIN).hostname,
    },
    durableObjects: {
      ROOMS: { className: "RoomDurableObject", useSQLite: true },
      DIRECTORY: { className: "RoomDirectoryDurableObject", useSQLite: true },
    },
    durableObjectsPersist: resolve(work, "do"),
    defaultPersistRoot: work,
    log: new Log(LogLevel.NONE),
  })
  const request = (
    url: string,
    init: NonNullable<Parameters<typeof runtime.dispatchFetch>[1]> = {},
  ) => {
    workerRequests++
    return runtime.dispatchFetch(url, init)
  }
  let collectMetrics: (() => Promise<unknown>) | undefined
  let passed = false
  try {
    const base = await runtime.ready
    assert.equal(base.hostname, "127.0.0.1")
    const create = async (index: number) => {
      const hostCredential = createHostCredential(),
        body = {
          requestId: crypto.randomUUID(),
          issuedAtMs: Date.now(),
          hostCredential,
          matchSettings: { fillBots: false, targetPlayers: 8 },
        },
        binding = await publicBinding(
          body,
          "production",
          PAGES_ORIGIN,
          await hostProof(hostCredential),
        )
      const response = await request("https://production.local.invalid/api/rooms", {
        method: "POST",
        headers: {
          Origin: PAGES_ORIGIN,
          "Content-Type": "application/json",
          "CF-Connecting-IP": `192.0.2.${index}`,
        },
        body: JSON.stringify({
          ...body,
          turnstileToken:
            "local-fixture-" +
            Buffer.from(
              JSON.stringify({
                hostname: new URL(PAGES_ORIGIN).hostname,
                action: "room_create_production",
                cdata: binding,
                challenge_ts: new Date().toISOString(),
              }),
            ).toString("base64"),
        }),
      })
      const data = (await response.json()) as {
        code: string
        roomInstanceId: string
        error?: { code: string }
      }
      return { status: response.status, ...data, hostCredential }
    }
    const created = await Promise.all(counts.map((_n, i) => create(i + 1)))
    collectMetrics = async () => {
      const ns = await runtime.getDurableObjectNamespace("ROOMS")
      return Promise.all(
        created
          .filter((r) => r.status === 200)
          .map(async (r, index) => ({
            roomIndex: index,
            metrics: await (
              await ns.getByName(r.code).fetch("https://private.local/__test/metrics")
            ).json(),
          })),
      )
    }
    assert(
      created.every((r) => r.status === 200),
      "Five concurrent room creations failed",
    )
    assert.equal(new Set(created.map((r) => r.code)).size, 5)
    assert.equal(new Set(created.map((r) => r.roomInstanceId)).size, 5)
    assert(created.every((r) => /^[0-9]{4}$/.test(r.code)))
    let inspecting = false
    metricTimer = setInterval(async () => {
      if (inspecting || !collectMetrics) return
      inspecting = true
      try {
        metricSamples.push({ elapsedMs: Date.now() - started, rooms: await collectMetrics() })
      } finally {
        inspecting = false
      }
    }, 5000)
    const sixth = await create(6)
    assert.equal(sixth.error?.code, "active_rooms")
    assert.equal(sixth.status, 429)
    const open = async (code: string, hostCredential?: string) => {
      // Respect the unchanged 30-burst/1Hz global Upgrade limiter.
      await sleep(400)
      workerRequests++
      const socket = new Socket(`${base.origin.replace("http:", "ws:")}/ws/${code}`, {
        headers: { Origin: PAGES_ORIGIN, "CF-Connecting-IP": `198.51.100.${clients.length + 1}` },
      })
      const c: Client = {
        socket,
        frames: [],
        context: null,
        seq: 0,
        phase: "lobby",
        payload: idleState(),
        sent: 0,
        received: 0,
        observedStateIds: new Set(),
      }
      clients.push(c)
      socket.addEventListener("message", (e) => {
        c.received++
        const m = JSON.parse(String(e.data)) as PartyServerMessage
        if (m.type === "error" && m.code !== "room_full" && m.code !== "host_closed_room")
          console.log(
            JSON.stringify({
              publicError: m.code,
              phase: c.phase,
              sent: c.sent,
              elapsedMs: Date.now() - started,
            }),
          )
        c.context = m
        if (m.type === "phase") c.phase = m.phase
        if (m.type === "results") c.phase = "finished"
        if (m.type === "states") for (const player of m.players) c.observedStateIds.add(player.id)
        // Keep structural frames; count, but do not retain a 40-player state flood.
        if (m.type !== "states") c.frames.push(m)
      })
      const challenge = await frame(c, "challenge")
      socket.send(
        JSON.stringify({
          type: "authenticate",
          version: 3,
          roomInstanceId: challenge.roomInstanceId,
          environment: challenge.environment,
          raceId: challenge.raceId,
          hostVersion: challenge.hostVersion,
          name: `Client${clients.length}`,
          colorIndex: clients.length % 8,
          ...(hostCredential ? { hostCredential } : {}),
        }),
      )
      c.sent++
      return c
    }
    const groups: Client[][] = []
    for (const [i, count] of counts.entries()) {
      const room = created[i]
      assert(room)
      const group: Client[] = []
      for (let p = 0; p < count; p++) {
        const c = await open(room.code, p === 0 ? room.hostCredential : undefined)
        await frame(c, "session")
        group.push(c)
        if (mixed && i === 3 && p === 1) {
          const host = group[0]
          assert(host)
          send(host, { type: "set_ai", count: 6 })
          await frame(host, "roster", (m) => m.match?.settings.aiCount === 6)
        }
      }
      groups.push(group)
      if (count === 8) {
        const ninth = await open(room.code)
        assert.equal((await frame(ninth, "error")).code, "room_full")
      }
      if (mixed) {
        const host = group[0]
        assert(host)
        send(host, { type: "set_ai", count: 8 - count })
        await frame(host, "roster", (m) => m.match?.settings.aiCount === 8 - count)
      }
    }
    const ninthDeniedRooms = counts.filter((n) => n === 8).length
    const transferred = groups[0]
    assert(transferred)
    transferred.shift()?.socket.close()
    await sleep(31500)
    const successor = transferred[0]
    assert(successor)
    await frame(
      successor,
      "authority",
      (m) => m.hostId === successor.frames.find((f) => f.type === "session")?.you,
    )
    send(successor, { type: "set_ai", count: 0 })
    const replacement = await open(created[0]?.code ?? "invalid")
    await frame(replacement, "session")
    transferred.push(replacement)
    // Independent clients have independent send clocks. Stagger their normal
    // 15Hz clocks rather than making one Node task emit all 40 sockets at once.
    for (const c of groups.flat()) {
      await sleep(2)
      let tick = 0,
        held = 0
      loadTimers.push(
        setInterval(() => {
          if (c.phase !== "racing" || c.socket.readyState !== 1) {
            held = 0
            return
          }
          tick++
          // Batch four normal updates every ~2 seconds; do not generate extra traffic.
          if (tick % 30 >= 26 && tick % 30 < 29) {
            held++
            return
          }
          for (let n = 0; n <= held; n++) send(c, c.payload)
          held = 0
        }, 67),
      )
    }
    const roomRoundMetrics: object[] = []
    for (let round = 1; round <= 3; round++) {
      for (const group of groups) {
        for (const c of group) {
          c.payload = idleState()
          send(c, { type: "ready", ready: true })
        }
      }
      await Promise.all(
        groups.map(async (group) => {
          const host = group[0]
          assert(host)
          await frame(
            host,
            "roster",
            (m) =>
              m.raceId === round - 1 &&
              m.snapshot.phase === "lobby" &&
              m.snapshot.players.every((p) => p.ready),
          )
          send(host, { type: "start" })
          await frame(host, "phase", (m) => m.raceId === round && m.phase === "racing")
        }),
      )
      const before = Date.now()
      await Promise.all(
        groups.map(async (group, index) => {
          const host = group[0]
          assert(host)
          const roster = await frame(
            host,
            "roster",
            (m) => m.raceId === round && m.snapshot.players.length === 8,
          )
          const ids = new Set<string>(roster.snapshot.players.map((p) => p.id))
          for (const client of group)
            assert(
              [...client.observedStateIds].every((id) => ids.has(id)),
              "Cross-room position leak",
            )
          if (mixed && index === 2)
            await frame(
              host,
              "roster",
              (m) =>
                m.raceId === round &&
                m.snapshot.players.some((p) => p.bot && p.finishedMs !== null),
              195000,
            )
          else await sleep(6000)
          const finishers = index === 0 || counts[index] !== 8 ? group.slice(0, -1) : group
          // Vary human finishing order between rooms, preventing identical-room results from hiding leakage.
          const ordered = index % 2 ? [...finishers].reverse() : finishers
          for (const c of ordered) {
            const course = COURSES.find((x) => x.id === c.context?.course)
            assert(course)
            const p = course.finish.center
            c.payload = {
              type: "state",
              p: [p.x, p.y, p.z],
              v: [0, 0, 0],
              yaw: 0,
              st: "idle",
              cp: course.checkpoints.at(-1)?.index,
            }
            send(c, c.payload)
            send(c, { type: "finish", timeMs: 1000 })
            await sleep(100)
          }
          const results = await Promise.all(
            group.map((c) => frame(c, "results", (m) => m.raceId === round, 20000)),
          )
          for (const result of results) {
            assert.deepEqual(result.results, results[0]?.results)
            assert.equal(result.match?.rounds.length, round)
            assert(
              result.results.every((r) => ids.has(r.id)),
              "Cross-room result leak",
            )
            for (const row of result.results)
              if (row.timeMs === null) {
                assert.equal(row.place, 0)
                assert.equal(pointsFor(row.place, row.timeMs), 0)
              }
            const match = result.match
            assert(match)
            for (const standing of matchStandings(match))
              assert.equal(
                standing.points,
                match.rounds.reduce((sum, r) => {
                  const finish = r.results.find((f) => f.id === standing.id)
                  return sum + (finish ? pointsFor(finish.place, finish.timeMs) : 0)
                }, 0),
              )
          }
          const first = results[0]
          assert(first?.match)
          if (index === 0 || counts[index] !== 8) {
            assert(
              first.results.some((r) => r.timeMs === null),
              "Expected timed-out DNF",
            )
            assert(first.match.finishDeadlineMs !== null)
            assert(first.serverNowMs >= first.match.finishDeadlineMs)
          }
          if (mixed && index === 2) {
            const winner = first.results.find((r) => r.place === 1)
            assert(
              roster.snapshot.players.find((p) => p.id === winner?.id)?.bot,
              "Stock AI did not win",
            )
          }
          roomRoundMetrics.push({
            roomIndex: index,
            round,
            humans: group.length,
            bots: 8 - group.length,
            dnf: first.results.filter((r) => r.timeMs === null).length,
            course: first.course,
            elapsedMs: Date.now() - before,
          })
        }),
      )
      console.log(
        JSON.stringify({
          round,
          concurrentRooms: 5,
          scoring: "PASS",
          mixed,
          elapsedMs: Date.now() - started,
        }),
      )
      await sleep(8000) // Honor privileged-command refill; never relax security to pass a test.
      await Promise.all(
        groups.map(async (group) => {
          const host = group[0]
          assert(host)
          send(host, { type: "restart" })
          await frame(host, "phase", (m) => m.phase === "lobby" && m.raceId === round)
          if (round === 3) assert.equal(host.context?.match?.rounds.length, 0)
          assert.equal(host.context?.match?.finishDeadlineMs, null)
        }),
      )
    }
    clearInterval(loadTimer)
    for (const timer of loadTimers) clearInterval(timer)
    const metrics = async (binding: string, name: string) => {
      const ns = await runtime.getDurableObjectNamespace(binding)
      return await (await ns.getByName(name).fetch("https://private.local/__test/metrics")).json()
    }
    const measurements = {
      rooms: await Promise.all(created.map((r) => metrics("ROOMS", r.code))),
      directory: await metrics("DIRECTORY", "party-rush-room-directory-v1"),
    }
    const capacity = async () => {
      const r = await request("https://production.local.invalid/admin/capacity", {
        headers: { Authorization: `Bearer ${secret}` },
      })
      assert.equal(r.status, 200)
      return (await r.json()) as { activeRooms: number; runtimeSecondsUsed: number }
    }
    const beforeClose = await capacity()
    assert.equal(beforeClose.activeRooms, 5)
    assert(beforeClose.runtimeSecondsUsed > 0 && beforeClose.runtimeSecondsUsed <= 7200)
    const attacker = groups[1]?.at(-1)
    assert(attacker)
    for (let n = 0; n < 100; n++) send(attacker, idleState())
    await frame(attacker, "error", (m) => m.code === "rate_limited")
    // Last real players leave an AI room: recovery expires and AI cannot hold the lease forever.
    const leaving = groups.at(-1)
    assert(leaving)
    for (const c of leaving) c.socket.close()
    await sleep(31500)
    assert.equal((await capacity()).activeRooms, 4)
    for (const group of groups.slice(0, -1)) {
      const host = group[0]
      assert(host)
      assert.equal(host.socket.readyState, 1, "Other rooms were disrupted")
      send(host, { type: "close_room" })
      await frame(host, "error", (m) => m.code === "host_closed_room")
    }
    assert.equal((await capacity()).activeRooms, 0)
    const empty = await create(7)
    assert.equal(empty.status, 200, "Capacity did not release")
    assert.equal((await capacity()).activeRooms, 1)
    const waiting = await open(empty.code, empty.hostCredential)
    await frame(waiting, "session")
    await sleep(181500) // Actual three-minute waiting lobby, never shorten the configured timeout.
    assert.equal((await capacity()).activeRooms, 0)
    const report = {
      status: "PASS",
      localOnly: true,
      realCloud: false,
      realHumanDevices: false,
      realSQLite: true,
      realWebSockets: true,
      syntheticHumanStateTraffic: true,
      mixed,
      rooms: 5,
      humanCounts: counts,
      participants: 40,
      roundsPerRoom: 3,
      ninthDeniedRooms,
      sixthRoomDenied: true,
      aiFirst: mixed,
      isolatedResults: true,
      sameCodesAfterRestart: true,
      pointsAndDeadlineReset: true,
      emptyIdleRecycle: true,
      lobbyIdleThreeMinutes: true,
      maliciousFloodRejected: true,
      hostTransfer: true,
      boundedNetworkJitter: true,
      lastHumanRecoveryCleanup: true,
      durationMs: Date.now() - started,
      workerRequests,
      clientFramesSent: clients.reduce((n, c) => n + c.sent, 0),
      clientFramesReceived: clients.reduce((n, c) => n + c.received, 0),
      runtimeSecondsUsedBeforeCleanup: beforeClose.runtimeSecondsUsed,
      measurements,
      metricSamples,
      roomRoundMetrics,
      caveat:
        "Instrumented local storage API calls and SQLite bytes, not Cloudflare billed rows or CPU. Counters are per active DO instance; potential hibernation resets remain visible in instanceSince.",
    }
    await writeFile(resolve(work, "results.json"), JSON.stringify(report, null, 2))
    passed = true
    console.log(
      JSON.stringify({
        ...report,
        measurements: "see results.json",
        metricSamples: "see results.json",
        roomRoundMetrics: "see results.json",
        work,
      }),
    )
  } finally {
    clearInterval(loadTimer)
    clearInterval(metricTimer)
    for (const timer of loadTimers) clearInterval(timer)
    if (!passed && collectMetrics) {
      await writeFile(
        resolve(work, "failed-metrics.json"),
        JSON.stringify(
          {
            elapsedMs: Date.now() - started,
            workerRequests,
            sent: clients.reduce((n, c) => n + c.sent, 0),
            received: clients.reduce((n, c) => n + c.received, 0),
            metricSamples,
            latest: await collectMetrics(),
          },
          null,
          2,
        ),
      )
      console.log(
        JSON.stringify({ status: "FAILED", diagnostic: resolve(work, "failed-metrics.json") }),
      )
    }
    for (const c of clients) c.socket.close()
    await runtime.dispose()
  }
}
main().catch((e) => {
  console.error(
    `Five-room LOCAL acceptance failed: ${String(e).replace(/[A-Za-z0-9_-]{43,}/g, "[redacted]")}`,
  )
  process.exitCode = 1
})
