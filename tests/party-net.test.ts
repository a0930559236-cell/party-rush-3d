import { expect, test } from "bun:test"
import { NetClient } from "../src/client/net"
import type { ClientMessage } from "../src/shared/protocol"
import { authenticatedFixture } from "./support/authenticated-room-fixtures"

class Transport extends EventTarget {
  static readonly OPEN = 1
  static latest: Transport | null = null
  readyState = 1
  readonly sent: {
    type?: string
    payload?: ClientMessage | { type: "start" }
    hostCredential?: string
  }[] = []
  constructor(readonly url: string) {
    super()
    Transport.latest = this
  }
  send(raw: string): void {
    this.sent.push(JSON.parse(raw))
  }
  frame(message: object): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }))
  }
  close(_code?: number, reason = "closed"): void {
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event("close"), { reason }))
  }
}
async function withTransport(run: () => Promise<void>): Promise<void> {
  const socket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")
  const location = Object.getOwnPropertyDescriptor(globalThis, "location")
  Object.defineProperty(globalThis, "WebSocket", { value: Transport, configurable: true })
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "http:", host: "127.0.0.1:4173" },
    configurable: true,
  })
  try {
    await run()
  } finally {
    if (socket) Object.defineProperty(globalThis, "WebSocket", socket)
    else Reflect.deleteProperty(globalThis, "WebSocket")
    if (location) Object.defineProperty(globalThis, "location", location)
    else Reflect.deleteProperty(globalThis, "location")
  }
}
async function connected() {
  const f = await authenticatedFixture(),
    peer = await f.join(true)
  const client = new NetClient({ onMessage: () => {}, onClose: () => {}, onError: () => {} })
  const pending = client.connect(f.lease.code, {
    name: "Synthetic",
    colorIndex: 0,
    hostCredential: f.hostCredential,
    expected: { environment: "local", roomInstanceId: f.instance },
  })
  const socket = Transport.latest
  if (socket === null) throw new Error("Missing test transport")
  socket.frame(peer.last("challenge"))
  socket.frame(peer.last("session"))
  await pending
  return { client, socket, peer, f }
}
const state: Extract<ClientMessage, { type: "state" }> = {
  type: "state",
  p: [0, 1, 0],
  v: [0, 0, 0],
  yaw: 0,
  st: "idle",
  cp: 0,
}
test("backpressure bounds delayed position traffic without relaxing server limits or buffering replay", async () =>
  withTransport(async () => {
    const { client, socket, peer } = await connected()
    try {
      for (let i = 1; i <= 10; i++) client.sendState(i * 100, state)
      expect(socket.sent.filter((m) => m.payload?.type === "state").length).toBe(3)
      const meta = peer.last("session"),
        own = { id: meta.you, p: [0, 1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 }
      socket.frame({ ...meta, type: "states", players: [{ ...own, id: "another-player" }] })
      client.sendState(1100, state)
      expect(socket.sent.filter((m) => m.payload?.type === "state").length).toBe(3)
      socket.frame({ ...meta, type: "states", players: [own] })
      client.sendState(1200, state)
      expect(socket.sent.filter((m) => m.payload?.type === "state").length).toBe(4)
      client.send(state)
      client.send({ type: "finish", timeMs: 1000 })
      expect(socket.sent.filter((m) => m.payload?.type === "state").length).toBe(5)
      expect(socket.sent.filter((m) => m.payload?.type === "finish").length).toBe(1)
    } finally {
      client.close()
    }
  }))
test("healthy own-state acknowledgements preserve the existing 15 Hz ceiling", async () =>
  withTransport(async () => {
    const { client, socket, peer } = await connected()
    try {
      let previous = 0
      for (let ms = 0; ms < 1000; ms++) {
        client.sendState(ms, state)
        const count = socket.sent.filter((m) => m.payload?.type === "state").length
        if (count > previous) {
          const meta = peer.last("session")
          socket.frame({ ...meta, type: "states", players: [{ ...state, id: meta.you }] })
          previous = count
        }
      }
      expect(previous <= 15 && previous >= 14).toBe(true)
    } finally {
      client.close()
    }
  }))
test("host capability is private first-frame data and never enters a URL", async () =>
  withTransport(async () => {
    const { client, socket, f } = await connected()
    try {
      expect(socket.url.includes(f.hostCredential)).toBe(false)
      expect(socket.url.includes("?")).toBe(false)
      expect(socket.sent[0]?.type).toBe("authenticate")
      expect(socket.sent[0]?.hostCredential === f.hostCredential).toBe(true)
    } finally {
      client.close()
    }
  }))
test("wrong room context is rejected before transmitting any host credential", async () =>
  withTransport(async () => {
    const f = await authenticatedFixture(),
      peer = await f.join(true)
    const client = new NetClient({ onMessage: () => {}, onClose: () => {}, onError: () => {} })
    const promise = client.connect(f.lease.code, {
      name: "Synthetic",
      colorIndex: 0,
      hostCredential: f.hostCredential,
      expected: { environment: "production", roomInstanceId: f.instance },
    })
    const socket = Transport.latest
    if (socket === null) throw new Error("Missing transport")
    socket.frame(peer.last("challenge"))
    await expect(promise).rejects.toThrow("context")
    expect(socket.sent.length).toBe(0)
    client.close()
  }))
