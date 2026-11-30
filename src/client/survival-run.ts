/**
 * One survival tournament as the client plays it (規劃書 5.3): which round is
 * on, whether the player is still in, when the round ends and what the round
 * screen says afterwards. The rules themselves live in shared/tournament.ts;
 * this adds the player's point of view and the wording.
 */

import type { NpcEntrant } from "../shared/npc"
import type { RoundRunner, Standing, TournamentRound, TournamentState } from "../shared/tournament"
import {
  advanceTournament,
  currentRound,
  isPlayer,
  playerAlive,
  ROUND_TIME_LIMIT_SEC,
  roundIsOver,
  scoreRound,
  skipRound,
  startTournament,
  TOURNAMENT_ROUNDS,
  tournamentOver,
} from "../shared/tournament"
import { asPlayerId } from "../shared/types"

/** How the round went for the player. */
export type RoundVerdict =
  | "qualified" // through to the next round
  | "eliminated" // knocked out this round
  | "champion" // won the final
  | "finalist" // raced the final, did not win
  | "spectator" // was already out, watched

export type RoundSummary = {
  readonly round: TournamentRound
  readonly standings: readonly Standing[]
  readonly verdict: RoundVerdict
  readonly timedOut: boolean
  /** The player's place, when they raced this round. */
  readonly playerPlace: number | null
  readonly final: boolean
}

/** Seconds left at which the HUD starts showing the round clock. */
const CLOCK_WARNING_SEC = 20

export class SurvivalRun {
  private state: TournamentState
  private playerFinishMs: number | null = null
  private summary: RoundSummary | null = null

  constructor(
    player: { readonly name: string; readonly colorIndex: number },
    rivals: readonly NpcEntrant[],
  ) {
    this.state = startTournament(player, rivals)
  }

  get round(): TournamentRound | null {
    return currentRound(this.state)
  }

  get roundNumber(): number {
    return this.state.roundIndex + 1
  }

  get isFinal(): boolean {
    return this.state.roundIndex === TOURNAMENT_ROUNDS.length - 1
  }

  /** The player races this round (false once knocked out). */
  get playerRacing(): boolean {
    return playerAlive(this.state)
  }

  get playerFinished(): boolean {
    return this.playerFinishMs !== null
  }

  get over(): boolean {
    return tournamentOver(this.state)
  }

  get champion(): string | null {
    return this.state.champion?.name ?? null
  }

  /** Did the player win the whole thing? */
  get playerWon(): boolean {
    return this.state.champion !== null && isPlayer(this.state.champion)
  }

  /** Set once the current round has been scored. */
  get lastSummary(): RoundSummary | null {
    return this.summary
  }

  /** The computer racers still in, for spawning this round's pack. */
  rivals(): readonly NpcEntrant[] {
    return this.state.alive
      .filter((entrant) => !isPlayer(entrant))
      .map((entrant) => ({
        id: asPlayerId(entrant.id),
        name: entrant.name,
        colorIndex: entrant.colorIndex,
        difficulty: entrant.difficulty ?? "normal",
      }))
  }

  /** Call when a round starts (after the previous one was advanced past). */
  beginRound(): void {
    this.playerFinishMs = null
    this.summary = null
  }

  /** Records the player's time; true if they crossed while places were still open. */
  playerFinish(raceMs: number, othersFinished: number): boolean {
    if (this.playerFinishMs !== null) return false
    this.playerFinishMs = Math.round(raceMs)
    const round = this.round
    return round !== null && othersFinished < round.qualify
  }

  finishedCount(npcsFinished: number): number {
    return npcsFinished + (this.playerFinishMs === null ? 0 : 1)
  }

  /** "晉級名額 3／6" for the HUD, plus the round clock near the limit. */
  hudNote(npcsFinished: number, raceMs: number): string {
    const round = this.round
    if (round === null) return ""
    const left = Math.ceil(ROUND_TIME_LIMIT_SEC - raceMs / 1000)
    const clock = left <= CLOCK_WARNING_SEC ? `　剩 ${Math.max(0, left)} 秒` : ""
    const quota = this.isFinal
      ? "決賽：第一個到終點的人奪冠"
      : `晉級名額 ${Math.min(round.qualify, this.finishedCount(npcsFinished))}／${round.qualify}`
    return quota + clock
  }

  /** Scores the round once it is over; returns null while it is still running. */
  check(npcs: readonly RoundRunner[], playerProgress: number, raceMs: number): RoundSummary | null {
    const round = this.round
    if (round === null || this.summary !== null) return null
    const racing = this.playerRacing
    const finished = this.finishedCount(npcs.filter((n) => n.finishedMs !== null).length)
    const racers = npcs.length + (racing ? 1 : 0)
    const elapsedSec = raceMs / 1000
    if (!roundIsOver(round, finished, racers, elapsedSec)) return null
    const runners: RoundRunner[] = [...npcs]
    if (racing) {
      runners.push({ id: "player", finishedMs: this.playerFinishMs, progress: playerProgress })
    }
    const standings = scoreRound(this.state.alive, runners, round.qualify)
    const mine = standings.find((standing) => isPlayer(standing.entrant)) ?? null
    const verdict: RoundVerdict =
      mine === null
        ? "spectator"
        : this.isFinal
          ? mine.qualified
            ? "champion"
            : "finalist"
          : mine.qualified
            ? "qualified"
            : "eliminated"
    this.summary = {
      round,
      standings,
      verdict,
      timedOut: finished < Math.min(round.qualify, racers),
      playerPlace: mine?.place ?? null,
      final: this.isFinal,
    }
    return this.summary
  }

  /**
   * Demo shortcut: jumps ahead `rounds` rounds without racing them. The
   * player gets through every one, unless `outInLast`, when the last skipped
   * round knocks them out (they then watch from the next one).
   */
  skipRounds(rounds: number, outInLast: boolean): void {
    for (let index = 0; index < rounds && !this.over && !this.isFinal; index += 1) {
      const last = index === rounds - 1
      this.state = skipRound(this.state, !(last && outInLast))
    }
    this.summary = null
  }

  /** Moves past the scored round. */
  advance(): void {
    if (this.summary === null) return
    this.state = advanceTournament(this.state, this.summary.standings)
  }
}
