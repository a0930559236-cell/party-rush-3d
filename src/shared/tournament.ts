/**
 * Survival tournament rules (規劃書 5.3, F-07, F-10).
 *
 * Eight racers, three rounds on the three courses in order. Each round ends
 * the moment its qualifying places are filled; everyone not yet home is out.
 * A time limit backs that up (規劃書 9: a stuck racer must never hang the
 * tournament) — when it runs out, racers are ranked by how far they got.
 *
 * Pure data in, data out: the client drives the race and feeds the results
 * back, and the same rules can later run on the multiplayer server (F-17).
 */

import type { NpcDifficulty, NpcEntrant } from "./npc"

export type TournamentRound = {
  readonly courseId: string
  readonly label: string
  /** How many racers go through (the final: one champion). */
  readonly qualify: number
}

export const TOURNAMENT_ROUNDS: readonly TournamentRound[] = [
  { courseId: "sunrise-scramble", label: "第一回合", qualify: 6 },
  { courseId: "frost-peaks", label: "第二回合", qualify: 4 },
  { courseId: "neon-city", label: "決賽", qualify: 1 },
]

/** Safety net only: the field normally fills the places in 25–40 s. */
export const ROUND_TIME_LIMIT_SEC = 120

/** The player is the entrant with a null difficulty. */
export type Entrant = {
  readonly id: string
  readonly name: string
  readonly colorIndex: number
  readonly difficulty: NpcDifficulty | null
}

export const isPlayer = (entrant: Entrant): boolean => entrant.difficulty === null

/** Where one racer stands when the round is scored. */
export type RoundRunner = {
  readonly id: string
  /** Race time at the finish line, or null if not home. */
  readonly finishedMs: number | null
  /** Metres along the route (see route-progress.ts); breaks ties among the unfinished. */
  readonly progress: number
}

export type Standing = {
  readonly entrant: Entrant
  readonly place: number
  readonly timeMs: number | null
  readonly qualified: boolean
}

export type TournamentState = {
  readonly roundIndex: number
  /** Racers still in, in the order they were entered. */
  readonly alive: readonly Entrant[]
  /** Standings of every round played so far. */
  readonly history: readonly (readonly Standing[])[]
  /** Set once the final is scored. */
  readonly champion: Entrant | null
}

export const PLAYER_ENTRANT_ID = "player"

export function startTournament(
  player: { readonly name: string; readonly colorIndex: number },
  rivals: readonly NpcEntrant[],
): TournamentState {
  const you: Entrant = {
    id: PLAYER_ENTRANT_ID,
    name: player.name,
    colorIndex: player.colorIndex,
    difficulty: null,
  }
  return {
    roundIndex: 0,
    alive: [you, ...rivals.map((rival) => ({ ...rival, id: String(rival.id) }))],
    history: [],
    champion: null,
  }
}

export const currentRound = (state: TournamentState): TournamentRound | null =>
  TOURNAMENT_ROUNDS[state.roundIndex] ?? null

export const playerAlive = (state: TournamentState): boolean => state.alive.some(isPlayer)

/** The round is over once its places are filled, everyone is home, or time is up. */
export function roundIsOver(
  round: TournamentRound,
  finishedCount: number,
  racerCount: number,
  elapsedSec: number,
): boolean {
  return (
    finishedCount >= Math.min(round.qualify, racerCount) ||
    finishedCount >= racerCount ||
    elapsedSec >= ROUND_TIME_LIMIT_SEC
  )
}

/**
 * Finishers by time, then the rest by distance covered. The first `qualify`
 * go through — after a time-out that can include racers who did not finish.
 */
export function scoreRound(
  entrants: readonly Entrant[],
  runners: readonly RoundRunner[],
  qualify: number,
): readonly Standing[] {
  const byId = new Map(runners.map((runner) => [runner.id, runner]))
  const rows = entrants.map((entrant, order) => {
    const runner = byId.get(entrant.id)
    return {
      entrant,
      order,
      timeMs: runner?.finishedMs ?? null,
      progress: runner?.progress ?? 0,
    }
  })
  rows.sort((a, b) => {
    if (a.timeMs !== null && b.timeMs !== null) return a.timeMs - b.timeMs || a.order - b.order
    if (a.timeMs !== null) return -1
    if (b.timeMs !== null) return 1
    return b.progress - a.progress || a.order - b.order
  })
  return rows.map((row, index) => ({
    entrant: row.entrant,
    place: index + 1,
    timeMs: row.timeMs,
    qualified: index < qualify,
  }))
}

/** Moves to the next round with the qualifiers; after the final, crowns the winner. */
export function advanceTournament(
  state: TournamentState,
  standings: readonly Standing[],
): TournamentState {
  const through = new Set(standings.filter((s) => s.qualified).map((s) => s.entrant.id))
  const alive = state.alive.filter((entrant) => through.has(entrant.id))
  const final = state.roundIndex >= TOURNAMENT_ROUNDS.length - 1
  return {
    roundIndex: state.roundIndex + 1,
    alive,
    history: [...state.history, standings],
    champion: final ? (standings[0]?.entrant ?? null) : null,
  }
}

export const tournamentOver = (state: TournamentState): boolean =>
  state.roundIndex >= TOURNAMENT_ROUNDS.length

const SKIP_ORDER: Readonly<Record<string, number>> = { hard: 0, normal: 1, easy: 2 }

/**
 * Plays the current round on paper (demo shortcuts, 規劃書 9.3): the
 * stronger computer racers come through ahead of the weaker ones, and the
 * player either wins it or comes last. Deterministic, so the same shortcut
 * always produces the same field.
 */
export function skipRound(state: TournamentState, playerQualifies: boolean): TournamentState {
  const round = currentRound(state)
  if (round === null) return state
  const rivals = state.alive
    .filter((entrant) => !isPlayer(entrant))
    .map((entrant, order) => ({ entrant, order }))
    .sort(
      (a, b) =>
        (SKIP_ORDER[a.entrant.difficulty ?? "normal"] ?? 1) -
          (SKIP_ORDER[b.entrant.difficulty ?? "normal"] ?? 1) || a.order - b.order,
    )
    .map(({ entrant }) => entrant)
  const player = state.alive.find(isPlayer)
  const order =
    player === undefined ? rivals : playerQualifies ? [player, ...rivals] : [...rivals, player]
  const runners: RoundRunner[] = order.map((entrant, index) => ({
    id: entrant.id,
    finishedMs: 20000 + index * 900,
    progress: 0,
  }))
  return advanceTournament(state, scoreRound(state.alive, runners, round.qualify))
}
