/** The solo results table (personal bests moved to leaderboard.ts). */

import type { RaceResult } from "../shared/room"
import type { PlayerId } from "../shared/types"
import { asPlayerId } from "../shared/types"

export type FinisherRow = {
  readonly id: PlayerId
  readonly name: string
  readonly timeMs: number | null
}

/** Sorts finishers by time, with unfinished racers last. */
export function rankFinishers(rows: readonly FinisherRow[]): readonly RaceResult[] {
  return [...rows]
    .sort((a, b) => (a.timeMs ?? Number.POSITIVE_INFINITY) - (b.timeMs ?? Number.POSITIVE_INFINITY))
    .map((row, index) => ({ id: row.id, name: row.name, timeMs: row.timeMs, place: index + 1 }))
}

export const localFinisherId = (index: number): PlayerId => asPlayerId(`local-${index}`)

/** "第 3 名 / 6" — the runner's position among everyone else on the course. */
export function placementLabel(selfZ: number, otherZ: readonly number[]): string {
  if (otherZ.length === 0) return ""
  const ahead = otherZ.filter((z) => z > selfZ).length
  return `第 ${ahead + 1} 名 / ${otherZ.length + 1}`
}
