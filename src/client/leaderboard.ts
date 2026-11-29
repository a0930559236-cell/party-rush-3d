/**
 * The local leaderboard (規劃書 5.5, F-12): each course's five best times
 * with the date and the medal earned, the best time-trial medal per course,
 * and how many tournaments the player has won. Kept in the browser only.
 *
 * Pure updates (`recordRun`, `recordChampion`) plus a load/save pair through
 * the failure-tolerant storage wrapper.
 */

import type { Medal } from "../shared/medals"
import { betterMedal, MEDALS } from "../shared/medals"
import type { KeyValueStore } from "./storage"
import { readJson, removeKey, writeJson } from "./storage"

export const BOARD_SIZE = 5

export type RunRecord = {
  readonly timeMs: number
  /** ISO date, YYYY-MM-DD. */
  readonly date: string
  readonly medal: Medal | null
}

export type Leaderboard = {
  readonly courses: Readonly<Record<string, readonly RunRecord[]>>
  readonly medals: Readonly<Record<string, Medal>>
  readonly championships: number
}

export const EMPTY_BOARD: Leaderboard = { courses: {}, medals: {}, championships: 0 }

export type RunOutcome = {
  readonly board: Leaderboard
  /** 1-based place on this course's board, or null if it did not make the top five. */
  readonly rank: number | null
  /** The course's best time before this run. */
  readonly previousBestMs: number | null
  /** True when the run earned a better medal than any before on this course. */
  readonly newMedal: boolean
}

export function recordRun(board: Leaderboard, courseId: string, run: RunRecord): RunOutcome {
  const previous = board.courses[courseId] ?? []
  const previousBestMs = previous[0]?.timeMs ?? null
  // A tie keeps the older run ahead.
  const index = previous.findIndex((entry) => run.timeMs < entry.timeMs)
  const at = index === -1 ? previous.length : index
  const runs = [...previous.slice(0, at), run, ...previous.slice(at)].slice(0, BOARD_SIZE)
  const rank = at < BOARD_SIZE ? at + 1 : null
  const before = board.medals[courseId] ?? null
  const best = betterMedal(run.medal, before)
  const newMedal = run.medal !== null && best === run.medal && run.medal !== before
  const medals = best === null ? board.medals : { ...board.medals, [courseId]: best }
  return {
    board: { ...board, courses: { ...board.courses, [courseId]: runs }, medals },
    rank,
    previousBestMs,
    newMedal,
  }
}

export const recordChampion = (board: Leaderboard): Leaderboard => ({
  ...board,
  championships: board.championships + 1,
})

export const today = (now: Date = new Date()): string => {
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

// ---- storage ---------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const asMedal = (value: unknown): Medal | null => MEDALS.find((m) => m === value) ?? null

function parseRun(value: unknown): RunRecord | null {
  if (!isRecord(value)) return null
  const { timeMs, date } = value
  if (typeof timeMs !== "number" || !Number.isFinite(timeMs) || timeMs <= 0) return null
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  return { timeMs, date, medal: asMedal(value.medal) }
}

export function parseLeaderboard(value: unknown): Leaderboard | null {
  if (!isRecord(value)) return null
  const courses: Record<string, readonly RunRecord[]> = {}
  if (isRecord(value.courses)) {
    for (const [id, runs] of Object.entries(value.courses)) {
      if (!Array.isArray(runs)) continue
      courses[id] = runs
        .map(parseRun)
        .filter((run): run is RunRecord => run !== null)
        .sort((a, b) => a.timeMs - b.timeMs)
        .slice(0, BOARD_SIZE)
    }
  }
  const medals: Record<string, Medal> = {}
  if (isRecord(value.medals)) {
    for (const [id, medal] of Object.entries(value.medals)) {
      const parsed = asMedal(medal)
      if (parsed !== null) medals[id] = parsed
    }
  }
  const wins = value.championships
  const championships = typeof wins === "number" && Number.isInteger(wins) && wins >= 0 ? wins : 0
  return { courses, medals, championships }
}

const KEY = "leaderboard"

export const loadLeaderboard = (store?: KeyValueStore | null): Leaderboard =>
  readJson(KEY, parseLeaderboard, EMPTY_BOARD, store)
export const saveLeaderboard = (board: Leaderboard, store?: KeyValueStore | null): void =>
  writeJson(KEY, board, store)
export const clearLeaderboard = (store?: KeyValueStore | null): void => removeKey(KEY, store)
