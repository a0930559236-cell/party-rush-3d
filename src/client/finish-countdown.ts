import type { PartyMatch } from "../shared/party-match"

export type FinishCountdownView = { key: string; remaining: number } | null
export type FinishCue = "deadline-start" | "deadline-tick" | "deadline-urgent" | "deadline-end"

/** Presentation only: the server's absolute deadline still owns DNF and scoring. */
export function finishCountdownView(
  match: PartyMatch | undefined,
  serverNowMs: number,
): FinishCountdownView {
  const deadline = match?.finishDeadlineMs
  if (
    match === undefined ||
    deadline == null ||
    !Number.isFinite(deadline) ||
    !Number.isFinite(serverNowMs) ||
    match.rounds.length > match.roundIndex
  )
    return null
  return {
    key: `${match.roundIndex}:${deadline}`,
    remaining: Math.max(0, Math.ceil((deadline - serverNowMs) / 1000)),
  }
}

/** One cue per newly observed second; no catch-up bursts after sleep or clock corrections. */
export class FinishCountdownAudio {
  private key: string | null = null
  private previous = 0

  update(view: FinishCountdownView): FinishCue | null {
    if (view === null) {
      this.key = null
      this.previous = 0
      return null
    }
    if (view.key !== this.key) {
      this.key = view.key
      this.previous = view.remaining
      return view.remaining > 0 ? "deadline-start" : null
    }
    if (view.remaining >= this.previous) return null
    this.previous = view.remaining
    return view.remaining === 0
      ? "deadline-end"
      : view.remaining <= 3
        ? "deadline-urgent"
        : "deadline-tick"
  }
}
