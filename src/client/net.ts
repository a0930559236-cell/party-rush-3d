/**
 * WebSocket client for party mode. Owns exactly one socket, surfaces every failure
 * to the caller (no silent reconnect loops that hide a dead server).
 */

import { NET } from "../shared/constants"
import {
  decodePartyServerMessage,
  type PartyContext,
  type PartyServerMessage,
} from "../shared/party-protocol"
import type { ClientMessage } from "../shared/protocol"
import { apiUrl, roomSocketUrl } from "./server-config"

export class NetworkError extends Error {
  readonly detail: string
  constructor(detail: string) {
    super(`Multiplayer connection failed: ${detail}`)
    this.name = "NetworkError"
    this.detail = detail
  }
}

export type NetHandlers = {
  onMessage(message: PartyServerMessage): void
  onClose(reason: string): void
  onError(error: NetworkError): void
}

export class NetClient {
  private socket: WebSocket | null = null
  private readonly handlers: NetHandlers
  private lastStateSentMs = 0
  private context: PartyContext | null = null
  private seq = 0
  private authenticated = false
  private intentional = false
  private pendingStates = 0
  private you: string | null = null

  constructor(handlers: NetHandlers) {
    this.handlers = handlers
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN
  }

  static socketUrl(code: string): string {
    return roomSocketUrl(code)
  }

  /** Resolves once the socket is open; rejects with NetworkError otherwise. */
  connect(
    code: string,
    identity: {
      name: string
      colorIndex: number
      hostCredential?: string
      expected?: { environment: string; roomInstanceId?: string }
      recovery?: {
        credential: string
        roomInstanceId: string
        environment: string
        raceId: number
        playerId: string
      }
    },
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let socket: WebSocket
      try {
        socket = new WebSocket(NetClient.socketUrl(code))
      } catch (error) {
        reject(new NetworkError(error instanceof Error ? error.message : String(error)))
        return
      }
      this.socket = socket

      const timeout = setTimeout(() => {
        reject(new NetworkError("authentication timed out"))
        this.close()
      }, 12000)
      socket.addEventListener("error", () => {
        const failure = new NetworkError(`could not reach room ${code}`)
        this.handlers.onError(failure)
        clearTimeout(timeout)
        reject(failure)
      })
      socket.addEventListener("close", (event) => {
        clearTimeout(timeout)
        this.socket = null
        reject(new NetworkError("connection closed"))
        if (!this.intentional)
          this.handlers.onClose(event.reason === "" ? "connection closed" : event.reason)
      })
      socket.addEventListener("message", (event) => {
        if (this.intentional) return
        const data: unknown = event.data
        if (typeof data !== "string") return
        try {
          const message = decodePartyServerMessage(data)
          if (
            this.context !== null &&
            (message.roomInstanceId !== this.context.roomInstanceId ||
              message.environment !== this.context.environment ||
              message.raceId < this.context.raceId)
          )
            throw new NetworkError("room context changed")
          this.context = message
          if (message.type === "challenge") {
            if (
              identity.expected !== undefined &&
              (message.environment !== identity.expected.environment ||
                (identity.expected.roomInstanceId !== undefined &&
                  message.roomInstanceId !== identity.expected.roomInstanceId))
            )
              throw new NetworkError("room context changed")
            const recovery = identity.recovery
            if (
              recovery !== undefined &&
              (message.roomInstanceId !== recovery.roomInstanceId ||
                message.environment !== recovery.environment ||
                message.raceId !== recovery.raceId)
            )
              throw new NetworkError("recovery context changed")
            socket.send(
              JSON.stringify({
                type: "authenticate",
                version: 3,
                roomInstanceId: message.roomInstanceId,
                environment: message.environment,
                raceId: message.raceId,
                hostVersion: message.hostVersion,
                name: identity.name,
                colorIndex: identity.colorIndex,
                ...(recovery !== undefined
                  ? { resumeCredential: recovery.credential }
                  : identity.hostCredential !== undefined
                    ? { hostCredential: identity.hostCredential }
                    : {}),
              }),
            )
          }
          if (message.type === "session") {
            if (identity.recovery !== undefined && message.you !== identity.recovery.playerId)
              throw new NetworkError("identity changed")
            this.authenticated = true
            this.you = message.you
            clearTimeout(timeout)
          }
          if (
            message.type === "states" &&
            message.players.length === 1 &&
            message.players[0]?.id === this.you
          )
            this.pendingStates = Math.max(0, this.pendingStates - 1)
          this.handlers.onMessage(message)
          if (message.type === "session") resolve()
          if (message.type === "error" && !this.authenticated) {
            clearTimeout(timeout)
            reject(new NetworkError(message.code))
          }
        } catch (error) {
          clearTimeout(timeout)
          this.handlers.onError(new NetworkError("invalid multiplayer response"))
          reject(error instanceof NetworkError ? error : new NetworkError("invalid response"))
          this.close()
        }
      })
    })
  }

  send(
    message: ClientMessage | { type: "start" | "close_room" } | { type: "set_ai"; count: number },
  ): void {
    const socket = this.socket
    if (
      socket === null ||
      socket.readyState !== WebSocket.OPEN ||
      !this.authenticated ||
      this.context === null
    )
      return
    socket.send(
      JSON.stringify({
        version: 3,
        roomInstanceId: this.context.roomInstanceId,
        environment: this.context.environment,
        raceId: this.context.raceId,
        hostVersion: this.context.hostVersion,
        seq: ++this.seq,
        payload: message,
      }),
    )
    if (message.type === "state") this.pendingStates++
  }

  /** Rate-limited position broadcast. */
  sendState(nowMs: number, message: ClientMessage): void {
    // Existing own-state relays acknowledge progress. Bound bursts during network/CPU stalls
    // without increasing 15 Hz, relaxing the server limiter, or accumulating a replay queue.
    if (this.pendingStates >= 3) return
    if (nowMs - this.lastStateSentMs < 1000 / NET.stateHz) return
    this.lastStateSentMs = nowMs
    this.send(message)
  }

  close(): void {
    this.intentional = true
    this.authenticated = false
    this.pendingStates = 0
    const socket = this.socket
    this.socket = null
    if (socket !== null && socket.readyState < 2) {
      socket.close(1000, "left")
    }
  }
}

/** Human-readable notice while the budget breaker has multiplayer paused. */
export function pauseMessage(resetsAtIso: string | null): string {
  const day =
    resetsAtIso !== null && !Number.isNaN(Date.parse(resetsAtIso))
      ? resetsAtIso.slice(0, 10)
      : "next month"
  return `Multiplayer is paused to stay inside the hosting budget - back ${day}. Solo still works!`
}

export type ServiceStatus = { readonly paused: boolean; readonly resetsAt: string | null }

const SERVICE_STATUS_OPEN: ServiceStatus = { paused: false, resetsAt: null }

/**
 * Reads GET /api/status. Fails open on any error — a status endpoint we cannot
 * reach must never block play on its own.
 */
export async function fetchServiceStatus(fetcher: typeof fetch): Promise<ServiceStatus> {
  try {
    const response = await fetcher(apiUrl("/api/status"))
    if (!response.ok) return SERVICE_STATUS_OPEN
    const payload: unknown = await response.json()
    if (typeof payload !== "object" || payload === null) return SERVICE_STATUS_OPEN
    if (!("paused" in payload) || typeof payload.paused !== "boolean") return SERVICE_STATUS_OPEN
    if (!("resetsAt" in payload)) return SERVICE_STATUS_OPEN
    const resetsAt: unknown = payload.resetsAt
    if (resetsAt !== null && typeof resetsAt !== "string") return SERVICE_STATUS_OPEN
    return { paused: payload.paused, resetsAt }
  } catch {
    return SERVICE_STATUS_OPEN
  }
}

/** Asks the server for a fresh room code. */
export async function createRoom(fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher(apiUrl("/api/rooms"), { method: "POST" })
  if (!response.ok) {
    let pauseDetail: string | null = null
    try {
      const payload: unknown = await response.json()
      if (typeof payload === "object" && payload !== null && "error" in payload) {
        const body: unknown = payload.error
        if (
          typeof body === "object" &&
          body !== null &&
          "code" in body &&
          body.code === "service_paused"
        ) {
          const resetsAt: unknown = "resetsAt" in body ? body.resetsAt : null
          pauseDetail = pauseMessage(typeof resetsAt === "string" ? resetsAt : null)
        }
      }
    } catch {
      // Unreadable body — fall through to the generic HTTP error.
    }
    throw new NetworkError(pauseDetail ?? `room creation failed with HTTP ${response.status}`)
  }
  const payload: unknown = await response.json()
  if (typeof payload !== "object" || payload === null || !("code" in payload)) {
    throw new NetworkError("room creation returned an unexpected payload")
  }
  const code = payload.code
  if (typeof code !== "string") throw new NetworkError("room creation returned a non-string code")
  return code
}
