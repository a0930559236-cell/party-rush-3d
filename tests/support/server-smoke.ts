/**
 * Small local-only Workers smoke test. No browser, rendering or real-phone claim.
 * Usage: bun run tests/support/server-smoke.ts http://127.0.0.1:8787 <admin-created-room-code>
 */
import { strict as assert } from "node:assert"
import { PAGES_ORIGIN } from "../../src/server/server-policy"
import { decodeServerMessage, type ServerMessage } from "../../src/shared/protocol"

type Client = { socket: WebSocket; frames: ServerMessage[]; cursor: number }
export async function waitFor(
  client: Client,
  predicate: (message: ServerMessage) => boolean,
): Promise<ServerMessage> {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const index = client.frames.findIndex((m, i) => i >= client.cursor && predicate(m))
    if (index >= 0) {
      client.cursor = index + 1
      const result = client.frames[index]
      if (result !== undefined) return result
    }
    await Bun.sleep(20)
  }
  throw new Error("Timed out waiting for local Worker message")
}
export async function connect(url: string, origin = PAGES_ORIGIN): Promise<Client> {
  // Bun supports custom handshake headers; the browser DOM constructor does not.
  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: Bun.WebSocketOptions): WebSocket
  }
  const socket = new Socket(url, { headers: { Origin: origin } })
  const client: Client = { socket, frames: [], cursor: 0 }
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") client.frames.push(decodeServerMessage(event.data))
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Local socket open timed out")), 8000)
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer)
        reject(new Error("Local socket failed"))
      },
      { once: true },
    )
  })
  return client
}
export const send = (client: Client, message: object): void =>
  client.socket.send(JSON.stringify(message))

export async function runServerSmoke(
  baseUrl: string,
  roomCode?: string,
  origin = PAGES_ORIGIN,
): Promise<void> {
  const base = new URL(baseUrl)
  assert(
    base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname),
    "This test is local-only",
  )
  const health = await fetch(new URL("/api/health", base))
  assert.equal(health.status, 200)
  const forbidden = await fetch(new URL("/api/status", base), {
    headers: { Origin: "https://evil.example" },
  })
  assert.equal(forbidden.status, 403)
  const preflight = await fetch(new URL("/api/rooms", base), {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "Content-Type",
    },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin)
  const publicCreation = await fetch(new URL("/api/rooms", base), {
    method: "POST",
    headers: { Origin: origin },
  })
  assert.equal(publicCreation.status, 403)
  assert.equal(publicCreation.headers.get("access-control-allow-origin"), origin)
  assert(
    typeof roomCode === "string" && /^[A-HJ-NP-Z]{4}$/.test(roomCode),
    "Supply an admin-created room code",
  )
  const code = roomCode
  const wsBase = base.origin.replace(/^http/, "ws")
  const clients: Client[] = []
  try {
    const host = await connect(`${wsBase}/ws/${code}`, origin)
    clients.push(host)
    const guest = await connect(`${wsBase}/ws/${code}`, origin)
    clients.push(guest)
    const a = await waitFor(host, (m) => m.type === "welcome")
    const b = await waitFor(guest, (m) => m.type === "welcome")
    assert(a.type === "welcome" && b.type === "welcome")
    assert.notEqual(a.you, b.you)
    assert.equal(a.seed, b.seed)
    send(host, { type: "join", name: "Host", mode: "party", colorIndex: 0 })
    send(guest, { type: "join", name: "Guest", mode: "party", colorIndex: 1 })
    await waitFor(host, (m) => m.type === "roster" && m.snapshot.players.length === 2)
    for (let round = 1; round <= 3; round += 1) {
      send(host, { type: "ready", ready: true })
      send(guest, { type: "ready", ready: true })
      await waitFor(host, (m) => m.type === "phase" && m.phase === "countdown")
      await waitFor(host, (m) => m.type === "phase" && m.phase === "racing")
      await waitFor(guest, (m) => m.type === "phase" && m.phase === "racing")
      const from = guest.frames.length
      for (let i = 0; i < 15; i += 1) {
        send(host, {
          type: "state",
          p: [0, 1, round * 100 + i],
          v: [0, 0, 8],
          yaw: 0,
          st: "run",
          cp: 1,
        })
        await Bun.sleep(70)
      }
      const relayed = guest.frames.slice(from).filter((m) => m.type === "states").length
      assert(relayed >= 12, `Only ${relayed}/15 position frames arrived`)
      send(host, { type: "finish", timeMs: 42000 })
      send(guest, { type: "finish", timeMs: 51500 })
      for (const client of clients) {
        const result = await waitFor(client, (m) => m.type === "results")
        assert(result.type === "results")
        assert.deepEqual(
          result.results.map((row) => [row.name, row.place]),
          [
            ["Host", 1],
            ["Guest", 2],
          ],
        )
      }
      send(host, { type: "restart" })
      await waitFor(host, (m) => m.type === "phase" && m.phase === "lobby")
      await waitFor(guest, (m) => m.type === "phase" && m.phase === "lobby")
      console.log(`Local round ${round}: countdown, relay ${relayed}/15, results, restart PASS`)
    }
    assert(
      !clients.some((client) => client.frames.some((m) => m.type === "error")),
      "Unexpected server error",
    )
    console.log("Local API/CORS and two real WebSocket connections: PASS (synthetic runner data)")
  } finally {
    for (const client of clients) client.socket.close(1000, "local test complete")
    await Bun.sleep(300)
  }
}
if (import.meta.main) await runServerSmoke(Bun.argv[2] ?? "http://127.0.0.1:8787", Bun.argv[3])
