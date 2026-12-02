/** Local real SQLite/WebSocket integration. Test-only Siteverify fixture; never a cloud deployment. */
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { createHostCredential, hostProof, publicBinding } from "../../src/server/room-auth"
import { PAGES_ORIGIN } from "../../src/server/server-policy"
import { COURSES } from "../../src/shared/course-catalog"
import type { PartyServerMessage } from "../../src/shared/party-protocol"

type Client = {
  socket: WebSocket
  frames: PartyServerMessage[]
  context: PartyServerMessage | null
  seq: number
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function frame<T extends PartyServerMessage["type"]>(
  c: Client,
  type: T,
  predicate: (m: Extract<PartyServerMessage, { type: T }>) => boolean = () => true,
) {
  const end = Date.now() + 8000
  while (Date.now() < end) {
    const found = c.frames.findLast(
      (m) => m.type === type && predicate(m as Extract<PartyServerMessage, { type: T }>),
    )
    if (found) return found as Extract<PartyServerMessage, { type: T }>
    await sleep(20)
  }
  throw Error(
    `Timed out waiting for ${type}; public errors=${c.frames
      .filter((m) => m.type === "error")
      .map((m) => m.code)
      .join(",")}`,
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
}
async function main() {
  if (process.versions.bun) {
    const work = resolve(
      `node_modules/.party-tools/production-rooms-${crypto.randomUUID().slice(0, 8)}`,
    )
    await mkdir(work, { recursive: true })
    for (const [entry, file, target, external] of [
      ["tests/support/phase3b-worker.js", "worker.mjs", "browser", ["cloudflare:workers"]],
      ["tests/support/production-rooms-runtime.ts", "driver.mjs", "node", ["miniflare", "ws"]],
    ] as const) {
      const build = await Bun.build({
        entrypoints: [entry],
        target,
        format: "esm",
        external: [...external],
      })
      if (!build.success || !build.outputs[0]) throw Error("Local build failed")
      await Bun.write(resolve(work, file), await build.outputs[0].text())
    }
    const child = Bun.spawn(["node", resolve(work, "driver.mjs"), work], {
      stdout: "inherit",
      stderr: "inherit",
    })
    if ((await child.exited) !== 0) throw Error("Production local acceptance failed")
    return
  }
  const work = process.argv[2]
  assert(work)
  const { Miniflare, Log, LogLevel } = await import("miniflare")
  const Socket = createRequire(import.meta.url)("ws") as new (
    url: string,
    options: { headers: { Origin: string } },
  ) => WebSocket
  const config = JSON.parse((await readFile("wrangler.jsonc", "utf8")).replace(/^\s*\/\/.*$/gm, ""))
  const secret = crypto.randomUUID() + crypto.randomUUID(),
    clients: Client[] = []
  const runtime = new Miniflare({
    name: "production-local-only",
    rootPath: process.cwd(),
    host: "127.0.0.1",
    port: 0,
    modules: true,
    script: await readFile(resolve(work, "worker.mjs"), "utf8"),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings: {
      ...config.env.production.vars,
      ACTIVE_ROOMS: "3", // Keep this existing three-room regression; five-room-runtime tests the larger candidate.
      PRODUCTION_ORIGIN: PAGES_ORIGIN,
      MULTIPLAYER_ENABLED: "true",
      PUBLIC_ROOM_CREATION_ENABLED: "true",
      ADMIN_CONTROL_ENABLED: "true",
      ADMIN_API_TOKEN: secret,
      TURNSTILE_SECRET_KEY: `local-siteverify-only-${crypto.randomUUID()}`,
      TURNSTILE_SITE_KEY: "local-public-site-key",
      TURNSTILE_EXPECTED_HOSTNAME: new URL(PAGES_ORIGIN).hostname,
    },
    durableObjects: {
      ROOMS: { className: "RoomDurableObject", useSQLite: true },
      DIRECTORY: { className: "RoomDirectoryDurableObject", useSQLite: true },
    },
    durableObjectsPersist: resolve(work, "do"),
    defaultPersistRoot: work,
    unsafeInspectDurableObjects: true,
    log: new Log(LogLevel.NONE),
  })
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
        ),
        turnstileToken =
          "local-fixture-" +
          Buffer.from(
            JSON.stringify({
              hostname: new URL(PAGES_ORIGIN).hostname,
              action: "room_create_production",
              cdata: binding,
              challenge_ts: new Date().toISOString(),
            }),
          ).toString("base64")
      const response = await runtime.dispatchFetch("https://production.local.invalid/api/rooms", {
        method: "POST",
        headers: {
          Origin: PAGES_ORIGIN,
          "Content-Type": "application/json",
          "CF-Connecting-IP": `192.0.2.${index}`,
        },
        body: JSON.stringify({ ...body, turnstileToken }),
      })
      const data = (await response.json()) as {
        code: string
        roomInstanceId: string
        error?: { code: string }
      }
      return { status: response.status, ...data, hostCredential }
    }
    const created = await Promise.all([1, 2, 3].map(create))
    assert(
      created.every((r) => r.status === 200),
      "Three concurrent public creations failed: " +
        JSON.stringify(created.map((r) => ({ status: r.status, error: r.error?.code }))),
    )
    assert.equal(new Set(created.map((r) => r.code)).size, 3)
    assert(created.every((r) => /^[0-9]{4}$/.test(r.code)))
    const overflow = await create(4)
    assert.equal(overflow.status, 429)
    assert.equal(overflow.error?.code, "active_rooms")
    const open = async (code: string, hostCredential?: string) => {
      const socket = new Socket(`${base.origin.replace("http:", "ws:")}/ws/${code}`, {
          headers: { Origin: PAGES_ORIGIN },
        }),
        c: Client = { socket, frames: [], context: null, seq: 0 }
      clients.push(c)
      socket.addEventListener("message", (e) => {
        const m = JSON.parse(String(e.data)) as PartyServerMessage
        c.context = m
        c.frames.push(m)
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
      return c
    }
    const groups: Client[][] = []
    for (const [i, count] of [2, 3, 8].entries()) {
      const room = created[i]
      assert(room)
      const group = []
      for (let p = 0; p < count; p++) {
        const c = await open(room.code, p === 0 ? room.hostCredential : undefined)
        await frame(c, "session")
        group.push(c)
      }
      groups.push(group)
    }
    const full = created[2]
    assert(full)
    const ninth = await open(full.code)
    assert.equal((await frame(ninth, "error")).code, "room_full")
    for (let round = 1; round <= 3; round++) {
      for (const group of groups) for (const c of group) send(c, { type: "ready", ready: true })
      for (const group of groups) {
        const host = group[0]
        assert(host)
        await frame(host, "roster", (m) => m.snapshot.players.every((p) => p.ready))
        send(host, { type: "start" })
        await frame(host, "phase", (m) => m.raceId === round && m.phase === "countdown")
      }
      await Promise.all(
        groups.flatMap((group) =>
          group.map((c) => frame(c, "phase", (m) => m.raceId === round && m.phase === "racing")),
        ),
      )
      for (const group of groups) {
        const ids = new Set(group.map((c) => c.frames.find((m) => m.type === "session")?.you))
        for (const c of group) {
          const context = c.context
          assert(context)
          const course = COURSES.find((x) => x.id === context.course)
          assert(course)
          const p = course.finish.center
          send(c, {
            type: "state",
            p: [p.x, p.y, p.z],
            v: [0, 0, 0],
            yaw: 0,
            st: "idle",
            cp: course.checkpoints.at(-1)?.index,
          })
          send(c, { type: "finish", timeMs: 1000 })
        }
        const results = await Promise.all(
          group.map((c) => frame(c, "results", (m) => m.raceId === round)),
        )
        for (const r of results) {
          assert.deepEqual(r.results, results[0]?.results)
          assert.equal(r.match?.rounds.length, round)
          assert(
            r.results.every((row) => ids.has(row.id)),
            "Cross-room player/results leak",
          )
        }
      }
      await sleep(8000) // Honor the real privileged-command token bucket; no test-only rate relaxation.
      for (const group of groups) {
        const host = group[0]
        assert(host)
        send(host, { type: "restart" })
        await frame(host, "phase", (m) => m.phase === "lobby" && m.raceId === round)
      }
    }
    for (const group of groups)
      for (const c of group) assert.equal(c.context?.match?.rounds.length, 0)
    const first = groups[0]?.[0]
    assert(first)
    send(first, { type: "close_room" })
    await frame(first, "error", (m) => m.code === "host_closed_room")
    for (const n of [5, 6]) {
      const extra = await create(n)
      assert.equal(
        extra.status,
        200,
        "More than four rooms/day should remain possible with free slots",
      )
      const host = await open(extra.code, extra.hostCredential)
      await frame(host, "session")
      send(host, { type: "close_room" })
      await frame(host, "error", (m) => m.code === "host_closed_room")
    }
    for (const group of groups.slice(1)) {
      assert.equal(group[0]?.socket.readyState, 1, "Closing one room affected another")
      const host = group[0]
      assert(host)
      send(host, { type: "close_room" })
      await frame(host, "error", (m) => m.code === "host_closed_room")
    }
    const stats = await runtime.dispatchFetch("https://production.local.invalid/admin/capacity", {
      headers: { Authorization: `Bearer ${secret}` },
    })
    assert.equal(stats.status, 200)
    const data = (await stats.json()) as {
      activeRooms: number
      createdToday: number
      runtimeSecondsUsed: number
    }
    assert.equal(data.activeRooms, 0)
    assert.equal(data.createdToday, 5)
    assert(data.runtimeSecondsUsed > 0)
    console.log(
      JSON.stringify({
        status: "PASS",
        localOnly: true,
        realSQLite: true,
        realWebSockets: true,
        productionMode: true,
        concurrentRooms: 3,
        players: [2, 3, 8],
        roundsPerRoom: 3,
        ninthDenied: true,
        isolatedResults: true,
        independentClose: true,
        moreThanFourCreations: true,
        noAdminNeededForPlayers: true,
        runtimeBudgetCharged: true,
        work,
      }),
    )
  } finally {
    for (const c of clients) c.socket.close()
    await runtime.dispose()
  }
}
main().catch((error) => {
  console.error(
    "Production local SQLite/WebSocket acceptance failed: " +
      String(error).replace(/[A-Za-z0-9_-]{43,}/g, "[redacted]"),
  )
  process.exitCode = 1
})
