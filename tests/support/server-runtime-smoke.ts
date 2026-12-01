/**
 * Local-only acceptance using the already-installed Miniflare/Workers runtime.
 * Builds the server in memory. No Cloudflare login, provisioning, uploads or front-end build.
 */
import { strict as assert } from "node:assert"
import { mkdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { connect, runServerSmoke, send, waitFor } from "./server-smoke"

async function main(): Promise<void> {
  if (process.versions.bun !== undefined) {
    // Keep SQLite database paths below Windows' legacy path length limit.
    const scratch = resolve(`node_modules/.party-tools/r-${crypto.randomUUID().slice(0, 8)}`)
    await mkdir(scratch, { recursive: true })
    const worker = await Bun.build({
      entrypoints: ["src/server/index.ts"],
      target: "browser",
      format: "esm",
      external: ["cloudflare:workers"],
    })
    const driver = await Bun.build({
      entrypoints: ["tests/support/server-runtime-smoke.ts"],
      target: "node",
      format: "esm",
      external: ["miniflare"],
    })
    if (
      !worker.success ||
      !driver.success ||
      worker.outputs[0] === undefined ||
      driver.outputs[0] === undefined
    )
      throw new Error("Local memory build failed")
    const workerPath = resolve(scratch, "worker.mjs"),
      driverPath = resolve(scratch, "driver.mjs")
    await Bun.write(workerPath, await worker.outputs[0].text())
    await Bun.write(driverPath, await driver.outputs[0].text())
    const child = Bun.spawn(["node", driverPath, workerPath, scratch], {
      stdout: "inherit",
      stderr: "inherit",
    })
    if ((await child.exited) !== 0) throw new Error("Local Node runtime acceptance failed")
    return
  }
  const workerPath = process.argv[2],
    scratch = process.argv[3]
  if (workerPath === undefined || scratch === undefined)
    throw new Error("Run this harness with the project's Bun")
  Object.assign(globalThis, {
    Bun: { sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) },
    WebSocket: createRequire(import.meta.url)("ws") as typeof WebSocket,
  })
  await mkdir(scratch, { recursive: true })
  const durablePath = resolve(scratch, "do")
  await mkdir(durablePath, { recursive: true })
  const previousTmp = process.env.TMP,
    previousTemp = process.env.TEMP
  process.env.TMP = scratch
  process.env.TEMP = scratch
  const secret = crypto.randomUUID() + crypto.randomUUID()
  const { Miniflare, Log, LogLevel } = await import("miniflare")
  const config = JSON.parse((await readFile("wrangler.jsonc", "utf8")).replace(/^\s*\/\/.*$/gm, ""))
  const runtime = new Miniflare({
    name: "party-rush-local-acceptance",
    rootPath: process.cwd(),
    host: "127.0.0.1",
    port: 0,
    modules: true,
    script: await readFile(workerPath, "utf8"),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings: {
      ...config.env.staging.vars,
      MULTIPLAYER_ENABLED: "true",
      ADMIN_CONTROL_ENABLED: "true",
      ADMIN_API_TOKEN: secret,
    },
    durableObjects: {
      ROOMS: { className: "RoomDurableObject", useSQLite: true },
      DIRECTORY: { className: "RoomDirectoryDurableObject", useSQLite: true },
    },
    durableObjectsPersist: durablePath,
    defaultPersistRoot: scratch,
    unsafeInspectDurableObjects: true,
    log: new Log(LogLevel.NONE),
  })
  const clients: Awaited<ReturnType<typeof connect>>[] = []
  try {
    const testOrigin = config.env.staging.vars.STAGING_TEST_ORIGIN as string
    const base = await runtime.ready
    assert.equal(base.hostname, "127.0.0.1")
    const headers = { Authorization: `Bearer ${secret}` }
    assert.equal((await fetch(new URL("/admin/rooms", base), { method: "POST" })).status, 401)
    assert.equal((await fetch(new URL("/admin/rooms", base), { headers })).status, 404)
    assert.equal(
      (
        await fetch(new URL("/admin/rooms", base), {
          method: "POST",
          headers: { ...headers, Origin: testOrigin },
        })
      ).status,
      403,
    )
    assert.equal(
      (
        await fetch(new URL("/api/rooms", base), {
          method: "POST",
          headers: { ...headers, Origin: testOrigin },
        })
      ).status,
      403,
    )
    const create = (command = { requestId: crypto.randomUUID(), issuedAtMs: Date.now() }) =>
      fetch(new URL("/admin/rooms", base), {
        method: "POST",
        headers,
        body: JSON.stringify(command),
      })
    const firstCommand = { requestId: crypto.randomUUID(), issuedAtMs: Date.now() }
    const first = await create(firstCommand)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get("access-control-allow-origin"), null)
    const firstBody = await first.text()
    assert(!firstBody.includes(secret))
    const firstCode = JSON.parse(firstBody).code as string
    const replay = await create(firstCommand)
    assert.equal(replay.status, 200)
    assert.equal(((await replay.json()) as { code: string }).code, firstCode)
    console.log(
      "Staging-local managed creation: unauthorized, browser and public bypass rejected; authenticated replay retains one room PASS",
    )
    await runServerSmoke(base.href, firstCode, testOrigin)
    const created = await create()
    assert.equal(created.status, 200)
    const payload: unknown = await created.json()
    assert(
      payload !== null &&
        typeof payload === "object" &&
        "code" in payload &&
        typeof payload.code === "string",
    )
    const code = payload.code,
      ws = `${base.origin.replace(/^http/, "ws")}/ws/${code}`
    const a = await connect(ws, testOrigin),
      b = await connect(ws, testOrigin)
    clients.push(a, b)
    const welcome = await waitFor(a, (m) => m.type === "welcome")
    await waitFor(b, (m) => m.type === "welcome")
    assert(welcome.type === "welcome")
    send(a, { type: "join", name: "ControlHost", mode: "party", colorIndex: 0 })
    send(b, { type: "join", name: "ControlGuest", mode: "party", colorIndex: 1 })
    await waitFor(a, (m) => m.type === "roster" && m.snapshot.players.length === 2)
    await runtime.unsafeEvictDurableObject("party-rush-local-acceptance", "RoomDurableObject", {
      name: code,
      webSockets: "hibernate",
    })
    console.log("Local forced Hibernation: existing sockets retained")
    const command = async (body: object) => {
      const response = await fetch(new URL("/admin/control", base), {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      const text = await response.text()
      assert(!text.includes(secret))
      return JSON.parse(text)
    }
    await command({ requestId: crypto.randomUUID(), expectedVersion: 0, allowCreate: false })
    assert.equal((await create()).status, 503)
    send(a, { type: "ready", ready: true })
    send(b, { type: "ready", ready: true })
    await waitFor(a, (m) => m.type === "phase" && m.phase === "countdown")
    await command({ requestId: crypto.randomUUID(), expectedVersion: 1, allowStart: false })
    await waitFor(a, (m) => m.type === "phase" && m.phase === "lobby")
    await waitFor(b, (m) => m.type === "phase" && m.phase === "lobby")
    await runtime.unsafeEvictDurableObject("party-rush-local-acceptance", "RoomDurableObject", {
      name: code,
      webSockets: "hibernate",
    })
    send(a, { type: "ready", ready: true })
    await waitFor(a, (m) => m.type === "error" && m.code === "new_races_paused")
    await command({ requestId: crypto.randomUUID(), expectedVersion: 2, allowStart: true })
    send(a, { type: "ready", ready: true })
    send(b, { type: "ready", ready: true })
    await waitFor(a, (m) => m.type === "phase" && m.phase === "racing")
    await waitFor(b, (m) => m.type === "phase" && m.phase === "racing")
    send(a, { type: "state", p: [0, 1, 77], v: [0, 0, 8], yaw: 0, st: "run", cp: 1 })
    const state = await waitFor(
      b,
      (m) => m.type === "states" && m.players.some((p) => p.p[2] === 77),
    )
    assert(state.type === "states" && state.players.some((p) => p.id === welcome.you))
    const closed = clients.map(
      (client) =>
        new Promise<void>((done, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Emergency did not close a live socket")),
            8000,
          )
          client.socket.addEventListener(
            "close",
            () => {
              clearTimeout(timer)
              done()
            },
            { once: true },
          )
        }),
    )
    await command({ requestId: crypto.randomUUID(), expectedVersion: 3, terminateExisting: true })
    await Promise.all(closed)
    for (const client of clients)
      assert(client.frames.some((m) => m.type === "error" && m.code === "service_terminated"))
    console.log(
      "Local control: stop creation, cancel countdown, persist pause, resume, terminate live sockets PASS",
    )
    console.log(
      "Local forced Hibernation and emergency acceptance PASS; no cloud operation performed",
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(message.replaceAll(secret, "[redacted]"))
  } finally {
    for (const client of clients)
      if (client.socket.readyState === WebSocket.OPEN) client.socket.close()
    await runtime.dispose()
    if (previousTmp === undefined) delete process.env.TMP
    else process.env.TMP = previousTmp
    if (previousTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = previousTemp
  }
}
if (import.meta.main) await main()
