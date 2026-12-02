/** Local Workers/SQLite acceptance for protocol v2. No remote bindings or credentials are used. */
import { strict as assert } from "node:assert"
import { mkdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { createHostCredential } from "../../src/server/room-auth"
import type { PartyServerMessage } from "../../src/shared/party-protocol"
import { SUNRISE_SCRAMBLE } from "../../src/shared/sunrise-scramble"

type Client = {
  socket: WebSocket
  frames: PartyServerMessage[]
  seq: number
  context: PartyServerMessage | null
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function wait<T extends PartyServerMessage["type"]>(
  client: Client,
  type: T,
  predicate: (m: Extract<PartyServerMessage, { type: T }>) => boolean = () => true,
) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const frame = client.frames.findLast(
      (m) => m.type === type && predicate(m as Extract<PartyServerMessage, { type: T }>),
    )
    if (frame !== undefined) return frame as Extract<PartyServerMessage, { type: T }>
    await sleep(20)
  }
  const codes = client.frames
    .filter((m) => m.type === "error")
    .map((m) => m.code)
    .join(",")
  throw new Error(`Local v2 timeout: ${type}; error codes: ${codes}`)
}
function send(client: Client, payload: object, overrides: object = {}) {
  const c = client.context
  assert(c !== null, "Missing context")
  client.socket.send(
    JSON.stringify({
      version: 3,
      roomInstanceId: c.roomInstanceId,
      environment: c.environment,
      raceId: c.raceId,
      hostVersion: c.hostVersion,
      seq: ++client.seq,
      payload,
      ...overrides,
    }),
  )
}
function finish(client: Client, timeMs: number): void {
  const p = SUNRISE_SCRAMBLE.finish.center
  send(client, { type: "state", p: [p.x, p.y, p.z], v: [0, 0, 0], yaw: 0, st: "idle", cp: 5 })
  send(client, { type: "finish", timeMs })
}
async function main(): Promise<void> {
  if (process.versions.bun !== undefined) {
    const scratch = resolve(`node_modules/.party-tools/a-${crypto.randomUUID().slice(0, 8)}`)
    await mkdir(scratch, { recursive: true })
    const worker = await Bun.build({
      entrypoints: ["src/server/index.ts"],
      target: "browser",
      format: "esm",
      external: ["cloudflare:workers"],
    })
    const driver = await Bun.build({
      entrypoints: ["tests/support/server-authority-runtime.ts"],
      target: "node",
      format: "esm",
      external: ["miniflare"],
    })
    if (!worker.success || !driver.success || !worker.outputs[0] || !driver.outputs[0])
      throw new Error("Local build failed")
    await Bun.write(resolve(scratch, "worker.mjs"), await worker.outputs[0].text())
    await Bun.write(resolve(scratch, "driver.mjs"), await driver.outputs[0].text())
    const child = Bun.spawn(
      ["node", resolve(scratch, "driver.mjs"), resolve(scratch, "worker.mjs"), scratch],
      { stdout: "inherit", stderr: "inherit" },
    )
    if ((await child.exited) !== 0) throw new Error("Local authority runtime acceptance failed")
    return
  }
  const workerPath = process.argv[2],
    scratch = process.argv[3]
  if (!workerPath || !scratch) throw new Error("Run with project Bun")
  const Socket = createRequire(import.meta.url)("ws") as new (
    url: string,
    options: { headers: { Origin: string } },
  ) => WebSocket
  const { Miniflare, Log, LogLevel } = await import("miniflare")
  const config = JSON.parse((await readFile("wrangler.jsonc", "utf8")).replace(/^\s*\/\/.*$/gm, ""))
  const secret = crypto.randomUUID() + crypto.randomUUID(),
    clients: Client[] = []
  const runtime = new Miniflare({
    name: "party-authority-local",
    rootPath: process.cwd(),
    host: "127.0.0.1",
    port: 0,
    modules: true,
    script: await readFile(workerPath, "utf8"),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings: {
      ...config.env.local.vars,
      ENVIRONMENT: "local",
      MULTIPLAYER_ENABLED: "true",
      ADMIN_CONTROL_ENABLED: "true",
      ADMIN_API_TOKEN: secret,
      LOCAL_ORIGINS: "http://localhost:4173",
      ROOM_MAX_PLAYERS: "8",
      INGRESS_IP_BURST: "24",
    },
    durableObjects: {
      ROOMS: { className: "RoomDurableObject", useSQLite: true },
      DIRECTORY: { className: "RoomDirectoryDurableObject", useSQLite: true },
    },
    durableObjectsPersist: resolve(scratch, "do"),
    defaultPersistRoot: scratch,
    unsafeInspectDurableObjects: true,
    log: new Log(LogLevel.NONE),
  })
  try {
    const base = await runtime.ready,
      origin = "http://localhost:4173"
    assert(base.hostname === "127.0.0.1", "Only loopback is allowed")
    const admin = async (path: string, body: object) =>
      fetch(new URL(path, base), {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
      })
    const create = async () => {
      const credential = createHostCredential(),
        command = {
          requestId: crypto.randomUUID(),
          issuedAtMs: Date.now(),
          hostCredential: credential,
        }
      const response = await admin("/admin/rooms", command)
      assert(response.status === 200, "Authenticated creation failed")
      const body = (await response.json()) as { code: string; roomInstanceId: string }
      const replay = await admin("/admin/rooms", command)
      assert(
        replay.status === 200 && ((await replay.json()) as { code: string }).code === body.code,
        "Creation replay changed room",
      )
      return { ...body, credential }
    }
    const open = async (code: string) => {
      const socket = new Socket(`${base.origin.replace(/^http/, "ws")}/ws/${code}`, {
        headers: { Origin: origin },
      })
      const client: Client = { socket, frames: [], seq: 0, context: null }
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as PartyServerMessage
        client.frames.push(frame)
        client.context = frame
      })
      socket.addEventListener("error", () => {})
      clients.push(client)
      await wait(client, "challenge")
      return client
    }
    const authenticate = async (code: string, credential?: string, resumeCredential?: string) => {
      const client = await open(code),
        c = client.context
      assert(c !== null)
      client.socket.send(
        JSON.stringify({
          type: "authenticate",
          version: 3,
          roomInstanceId: c.roomInstanceId,
          environment: c.environment,
          raceId: c.raceId,
          hostVersion: c.hostVersion,
          name: "Runner",
          colorIndex: 0,
          ...(credential ? { hostCredential: credential } : {}),
          ...(resumeCredential ? { resumeCredential } : {}),
        }),
      )
      await wait(client, "session")
      return client
    }
    const evict = (code: string) =>
      runtime.unsafeEvictDurableObject("party-authority-local", "RoomDurableObject", {
        name: code,
        webSockets: "hibernate",
      })
    assert(
      (await fetch(new URL("/admin/rooms", base), { method: "POST" })).status === 401,
      "Admin bypass",
    )
    assert(
      (await fetch(new URL("/api/rooms", base), { method: "POST", headers: { Origin: origin } }))
        .status === 403,
      "Public creation bypass",
    )
    assert(
      (await fetch(new URL("/api/status", base), { headers: { Origin: "https://evil.invalid" } }))
        .status === 403,
      "Origin bypass",
    )
    const first = await create(),
      host = await authenticate(first.code, first.credential),
      guest = await authenticate(first.code)
    const id = (await wait(host, "session")).you
    for (let round = 1; round <= 3; round++) {
      for (const c of [host, guest]) {
        c.frames = []
        send(c, { type: "ready", ready: true })
      }
      await wait(host, "roster", (m) => m.snapshot.players.every((p) => p.ready))
      send(guest, { type: "start" })
      await wait(guest, "error", (m) => m.code === "host_required")
      send(host, { type: "start" })
      await wait(host, "phase", (m) => m.phase === "racing" && m.raceId === round)
      await wait(guest, "phase", (m) => m.phase === "racing" && m.raceId === round)
      await evict(first.code)
      for (let i = 0; i < 15; i++) {
        send(host, {
          type: "state",
          p: [0, 1, round * 100 + i],
          v: [0, 0, 8],
          yaw: 0,
          st: "run",
          cp: 1,
        })
        await sleep(70)
      }
      const relayed = guest.frames.filter(
        (m) => m.type === "states" && m.players.some((p) => p.id === id),
      ).length
      assert(relayed >= 12, "State relay rate regressed")
      finish(host, 42000)
      finish(guest, 51500)
      const a = await wait(host, "results"),
        b = await wait(guest, "results")
      assert(JSON.stringify(a.results) === JSON.stringify(b.results), "Results diverged")
      send(host, { type: "restart" })
      await wait(host, "phase", (m) => m.phase === "lobby")
      await wait(guest, "phase", (m) => m.phase === "lobby")
      console.log(
        `V2 local two-player round ${round}: explicit host start, Hibernation, relay ${relayed}/15, results, restart PASS`,
      )
      // These synthetic races finish in seconds; pace rematches within the unchanged control limiter.
      if (round < 3) await sleep(7000)
    }
    await sleep(5000)
    send(host, { type: "close_room" })
    await wait(guest, "error", (m) => m.code === "host_closed_room")
    const second = await create(),
      players: Client[] = [await authenticate(second.code, second.credential)]
    for (let i = 1; i < 8; i++) players.push(await authenticate(second.code))
    const full = await open(second.code),
      c = full.context
    assert(c !== null)
    full.socket.send(
      JSON.stringify({
        type: "authenticate",
        version: 3,
        roomInstanceId: c.roomInstanceId,
        environment: c.environment,
        raceId: c.raceId,
        hostVersion: c.hostVersion,
        name: "Ninth",
        colorIndex: 0,
      }),
    )
    await wait(full, "error", (m) => m.code === "room_full")
    await evict(second.code)
    const disconnected = players[7]
    assert(disconnected !== undefined)
    const oldSession = await wait(disconnected, "session")
    disconnected.socket.close()
    await sleep(100)
    const resumed = await authenticate(second.code, undefined, oldSession.resumeCredential)
    assert((await wait(resumed, "session")).you === oldSession.you, "Recovery changed identity")
    players[7] = resumed
    for (const p of players) send(p, { type: "ready", ready: true })
    const eightHost = players[0],
      successor = players[1]
    assert(eightHost !== undefined && successor !== undefined)
    await wait(
      eightHost,
      "roster",
      (m) => m.snapshot.players.length === 8 && m.snapshot.players.every((p) => p.ready),
    )
    send(eightHost, { type: "start" })
    for (const p of players) await wait(p, "phase", (m) => m.phase === "racing")
    for (let i = 0; i < 8; i++) {
      const p = players[i]
      assert(p)
      send(p, { type: "state", p: [i, 1, i * 10], v: [0, 0, 8], yaw: 0, st: "run", cp: 1 })
    }
    for (let i = 0; i < 8; i++) {
      const p = players[i]
      assert(p)
      finish(p, 42000 + i * 1000)
    }
    const results = await wait(eightHost, "results")
    assert(results.results.length === 8, "Eight-player results incomplete")
    for (const p of players)
      assert(
        JSON.stringify((await wait(p, "results")).results) === JSON.stringify(results.results),
        "Eight-player result divergence",
      )
    send(eightHost, { type: "restart" })
    await wait(successor, "phase", (m) => m.phase === "lobby")
    eightHost.socket.close()
    await sleep(150)
    await evict(second.code)
    console.log(
      "V2 eight-player SQLite room, ninth rejected, recovery identity, synchronized results PASS; waiting for persisted 30-second host deadline",
    )
    await sleep(30_200)
    await wait(
      successor,
      "authority",
      (m) =>
        m.hostVersion === 2 &&
        m.hostId === (successor.frames.find((f) => f.type === "session") as { you: string }).you,
    )
    send(successor, { type: "close_room" }, { hostVersion: 1 })
    await wait(successor, "error", (m) => m.code === "host_required")
    send(successor, { type: "close_room" })
    await wait(resumed, "error", (m) => m.code === "host_closed_room")
    console.log(
      "V2 real Alarm after Hibernation: earliest-player transfer, old authority version rejected, host close/release PASS",
    )
    const third = await create(),
      a = await authenticate(third.code, third.credential),
      b = await authenticate(third.code)
    await evict(third.code)
    const stopped = await admin("/admin/control", {
      requestId: crypto.randomUUID(),
      expectedVersion: 0,
      terminateExisting: true,
      allowCreate: false,
      allowStart: false,
    })
    assert(stopped.status === 200, "Emergency command failed")
    await wait(a, "error", (m) => m.code === "service_terminated")
    await wait(b, "error", (m) => m.code === "service_terminated")
    console.log(
      "V2 emergency shutdown of hibernated real WebSockets PASS; all acceptance is local synthetic gameplay, no cloud actions",
    )
  } finally {
    for (const c of clients) if (c.socket.readyState < 2) c.socket.close()
    await runtime.dispose()
  }
}
if (import.meta.main) await main()
