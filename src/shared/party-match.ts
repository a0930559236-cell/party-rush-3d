/** Multiplayer scoring only; solo tournament/elimination rules are untouched. */
import { z } from "zod"
import type { RaceResult } from "./room-types"

export const PARTY_COURSES = ["sunrise-scramble", "frost-peaks", "neon-city"] as const
export type PartyCourse = (typeof PARTY_COURSES)[number]
export const PARTY_ROUND_MS = 180_000
export const PARTY_FINISH_WINDOW_MS = 10_000
export const matchSettingsSchema = z
  .object({
    fillBots: z.boolean(),
    targetPlayers: z.number().int().min(2).max(8),
    aiCount: z.number().int().min(0).max(6).optional(),
  })
  .strict()
export type MatchSettings = z.infer<typeof matchSettingsSchema>
export const DEFAULT_MATCH_SETTINGS: MatchSettings = { fillBots: false, targetPlayers: 8 }
const entrantSchema = z.object({
  id: z.string(),
  name: z.string(),
  bot: z.boolean(),
  colorIndex: z.number().int().min(0).max(7).optional(),
})
const resultSchema = z.object({
  id: z.string(),
  name: z.string(),
  timeMs: z.number().nonnegative().nullable(),
  place: z.number().int().nonnegative(),
})
export const partyMatchSchema = z.object({
  rulesVersion: z.literal(1),
  settings: matchSettingsSchema,
  roundIndex: z.number().int().min(0).max(2),
  finishDeadlineMs: z.number().nullable(),
  entrants: z.array(entrantSchema).max(8),
  rounds: z
    .array(z.object({ course: z.enum(PARTY_COURSES), results: z.array(resultSchema).max(8) }))
    .max(3),
})
export type PartyMatch = z.infer<typeof partyMatchSchema>
export type Standing = {
  id: string
  name: string
  bot: boolean
  points: number
  wins: number
  seconds: number
  totalTimeMs: number
  place: number
}
export const newPartyMatch = (settings: MatchSettings): PartyMatch => ({
  rulesVersion: 1,
  settings,
  roundIndex: 0,
  finishDeadlineMs: null,
  entrants: [],
  rounds: [],
})
export const pointsFor = (place: number, timeMs: number | null): number =>
  timeMs === null || place < 1 ? 0 : Math.max(0, 4 - place)
export function matchStandings(match: PartyMatch): Standing[] {
  const rows = match.entrants.map((entrant, order) => {
    const rows = match.rounds.map((round) => round.results.find((r) => r.id === entrant.id))
    return {
      ...entrant,
      order,
      place: 0,
      points: rows.reduce((sum, r) => sum + (r ? pointsFor(r.place, r.timeMs) : 0), 0),
      wins: rows.filter((r) => r?.timeMs != null && r.place === 1).length,
      seconds: rows.filter((r) => r?.timeMs != null && r.place === 2).length,
      totalTimeMs: rows.reduce((sum, r) => sum + (r?.timeMs ?? 0), 0),
    }
  })
  rows.sort(
    (a, b) =>
      b.points - a.points ||
      b.wins - a.wins ||
      b.seconds - a.seconds ||
      a.totalTimeMs - b.totalTimeMs ||
      a.order - b.order,
  )
  return rows.map(({ order: _order, ...row }, i) => ({ ...row, place: i + 1 }))
}
export function scorePartyRound(match: PartyMatch, results: readonly RaceResult[]): PartyMatch {
  if (match.rounds.length !== match.roundIndex) return match
  return {
    ...match,
    rounds: [
      ...match.rounds,
      {
        course: PARTY_COURSES[match.roundIndex] ?? PARTY_COURSES[0],
        results: results.map((r) => ({ ...r })),
      },
    ],
  }
}
