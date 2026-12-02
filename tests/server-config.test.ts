import { describe, expect, test } from "bun:test"
import {
  apiUrl,
  multiplayerEnabled,
  parseServerTarget,
  roomSocketUrl,
} from "../src/client/server-config"

const page = { protocol: "https:", host: "player.github.io" }

describe("parseServerTarget", () => {
  test("empty means no multiplayer server", () => {
    expect(parseServerTarget("")).toEqual({ kind: "none" })
    expect(parseServerTarget(undefined)).toEqual({ kind: "none" })
    expect(multiplayerEnabled({ kind: "none" })).toBe(false)
  })

  test("same-origin keeps the page origin", () => {
    const target = parseServerTarget("same-origin")
    expect(multiplayerEnabled(target)).toBe(true)
    expect(apiUrl("/api/rooms", target)).toBe("/api/rooms")
    expect(roomSocketUrl("1234", target, page)).toBe("wss://player.github.io/ws/1234")
  })

  test("a remote server is used for both HTTP and WebSocket", () => {
    const target = parseServerTarget("https://party-rush.example.workers.dev/")
    expect(apiUrl("/api/status", target)).toBe("https://party-rush.example.workers.dev/api/status")
    expect(roomSocketUrl("5678", target, page)).toBe("wss://party-rush.example.workers.dev/ws/5678")
  })

  test("plain http servers get plain ws", () => {
    const target = parseServerTarget("http://localhost:8787")
    expect(roomSocketUrl("1234", target, page)).toBe("ws://localhost:8787/ws/1234")
  })

  test("rejects anything that is not an http(s) URL", () => {
    expect(() => parseServerTarget("party-rush.workers.dev")).toThrow()
    expect(() => parseServerTarget("ftp://example.com")).toThrow()
  })
})
