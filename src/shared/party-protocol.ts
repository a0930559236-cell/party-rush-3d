/** Authenticated network protocol. V1 is retained only for the offline reducer/client until Phase 3B. */
import { z } from "zod"
import { PARTY_COURSES, type PartyCourse, type PartyMatch, partyMatchSchema } from "./party-match"
import {
  type ClientMessage,
  decodeClientMessage,
  decodeServerMessage,
  ProtocolError,
  type ServerMessage,
} from "./protocol"

export const PARTY_PROTOCOL_VERSION = 3 as const
export const RECONNECT_MS = 30_000
const capability = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
const context = {
  version: z.literal(PARTY_PROTOCOL_VERSION),
  roomInstanceId: z.uuid(),
  environment: z.enum(["local", "staging", "production"]),
  raceId: z.number().int().nonnegative(),
}
export const authenticateSchema = z
  .object({
    ...context,
    type: z.literal("authenticate"),
    name: z.string().trim().min(1).max(16),
    colorIndex: z.number().int().min(0).max(7),
    hostVersion: z.number().int().positive(),
    hostCredential: capability.optional(),
    resumeCredential: capability.optional(),
  })
  .strict()
  .refine((m) => !(m.hostCredential && m.resumeCredential))
export type Authenticate = z.infer<typeof authenticateSchema>
const commandSchema = z
  .object({
    ...context,
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    hostVersion: z.number().int().positive(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict()
export type PartyCommand = Omit<z.infer<typeof commandSchema>, "payload"> & {
  payload:
    | Exclude<ClientMessage, { type: "join" }>
    | { type: "start" | "close_room" }
    | { type: "set_ai"; count: number }
}
export function decodePartyCommand(raw: unknown): PartyCommand | null {
  const parsed = commandSchema.safeParse(raw)
  if (!parsed.success) return null
  const p = parsed.data.payload
  const fields: Record<string, string[]> = {
    ready: ["type", "ready"],
    state: ["type", "p", "v", "yaw", "st", "cp"],
    finish: ["type", "timeMs"],
    restart: ["type"],
    leave: ["type"],
    start: ["type"],
    close_room: ["type"],
    set_ai: ["type", "count"],
  }
  const keys = typeof p.type === "string" ? fields[p.type] : undefined
  if (keys === undefined || Object.keys(p).some((key) => !keys.includes(key))) return null
  if (p.type === "start" || p.type === "close_room")
    return { ...parsed.data, payload: { type: p.type } }
  if (p.type === "set_ai")
    return typeof p.count === "number" && Number.isInteger(p.count) && p.count >= 0 && p.count <= 6
      ? { ...parsed.data, payload: { type: "set_ai", count: p.count } }
      : null
  try {
    const payload = decodeClientMessage(JSON.stringify(p))
    return payload.type === "join" ? null : { ...parsed.data, payload }
  } catch {
    return null
  }
}
export type PartyContext = {
  version: 3
  roomInstanceId: string
  environment: string
  raceId: number
  hostVersion: number
  hostId: string | null
  roomExpiresAtMs?: number | undefined
  course: PartyCourse
  match?: PartyMatch | undefined
  serverNowMs: number
  raceStartsAtMs: number | null
  grid: readonly string[]
}
export type PartyServerMessage =
  | (ServerMessage & PartyContext)
  | (PartyContext &
      (
        | { type: "challenge"; expiresAtMs: number }
        | {
            type: "session"
            you: string
            resumeCredential: string
            expiresAtMs: number
            resumed: boolean
          }
        | { type: "authority"; members: readonly { id: string; connected: boolean }[] }
      ))

/** Strict public boundary: credentials are validated without including their values in errors. */
export function decodePartyServerMessage(raw: string): PartyServerMessage {
  try {
    const value: unknown = JSON.parse(raw)
    const parsed = z
      .object({
        ...context,
        hostVersion: z.number().int().positive(),
        hostId: z.string().nullable(),
        roomExpiresAtMs: z.number().finite().optional(),
        course: z.enum(PARTY_COURSES),
        match: partyMatchSchema.optional(),
        serverNowMs: z.number(),
        raceStartsAtMs: z.number().nullable(),
        grid: z.array(z.string()).max(8),
      })
      .parse(value)
    const meta = { ...parsed, version: PARTY_PROTOCOL_VERSION }
    const object = z.object({ type: z.string() }).parse(value)
    if (object.type === "session")
      return {
        ...meta,
        ...z
          .object({
            type: z.literal("session"),
            you: z.string(),
            resumeCredential: capability,
            expiresAtMs: z.number(),
            resumed: z.boolean(),
          })
          .parse(value),
      }
    if (object.type === "challenge")
      return {
        ...meta,
        ...z.object({ type: z.literal("challenge"), expiresAtMs: z.number() }).parse(value),
      }
    if (object.type === "authority")
      return {
        ...meta,
        ...z
          .object({
            type: z.literal("authority"),
            members: z.array(z.object({ id: z.string(), connected: z.boolean() })).max(8),
          })
          .parse(value),
      }
    return { ...decodeServerMessage(raw), ...meta }
  } catch {
    throw new ProtocolError(["Invalid multiplayer v3 message"])
  }
}

/** Stable four-column, two-row grid on Sunrise's existing start platform. */
export function partySpawn(
  grid: readonly string[],
  id: string,
  spawn: { x: number; y: number; z: number } = { x: 0, y: 1.1, z: 0 },
): { x: number; y: number; z: number } {
  const index = grid.indexOf(id)
  if (index < 0 || index >= 8) throw new Error("Missing multiplayer spawn slot")
  return {
    x: spawn.x + ((index % 4) - 1.5) * 2,
    y: spawn.y,
    z: spawn.z - 3 - Math.floor(index / 4) * 2,
  }
}
