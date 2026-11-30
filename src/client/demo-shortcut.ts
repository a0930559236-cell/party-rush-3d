/**
 * Demo shortcuts (規劃書 9.3): a URL that lands one tap away from the part of
 * the game the presenter wants to show, for when something goes wrong on
 * stage and there is no time to replay two rounds.
 *
 *   ?mode=survival&round=3          the tournament final, player qualified
 *   ?mode=survival&round=3&watch=1  the final with the player already out
 *                                   (spectate straight through to the podium)
 *   ?mode=race&course=2             a race on 冰晶雪嶺
 *   ?mode=trial&course=3            a time trial on 霓虹夜城
 *   &rivals=easy|mixed|hard         rival strength for this visit only
 *
 * The start screen's 開始遊戲 button becomes the shortcut, so the first tap is
 * still a real click (sound, full screen and the mouse lock need one).
 */

import type { RivalStrength } from "../shared/npc"
import { RIVAL_STRENGTHS } from "../shared/npc"
import { TOURNAMENT_ROUNDS } from "../shared/tournament"

export type Shortcut =
  | {
      readonly kind: "survival"
      /** 1-based round to start on. */
      readonly round: number
      /** The player went out in the round before (spectate from the start). */
      readonly watch: boolean
      readonly rivals: RivalStrength | null
    }
  | {
      readonly kind: "race" | "trial"
      readonly courseId: string
      readonly rivals: RivalStrength | null
    }

const MODE_LABELS = { race: "競速闖關", trial: "限時挑戰" } as const

/** Reads the shortcut from the query string; null when there is none or it is malformed. */
export function parseShortcut(search: string, courseIds: readonly string[]): Shortcut | null {
  const params = new URLSearchParams(search)
  const mode = params.get("mode")
  const rivals = RIVAL_STRENGTHS.find((strength) => strength === params.get("rivals")) ?? null
  const whole = (key: string, fallback: number): number => {
    const value = Number(params.get(key) ?? fallback)
    return Number.isInteger(value) ? value : fallback
  }
  if (mode === "survival" || mode === "tournament") {
    const round = Math.min(TOURNAMENT_ROUNDS.length, Math.max(1, whole("round", 1)))
    // Watching needs a round before it to have been knocked out in.
    const watch = params.get("watch") === "1" && round > 1
    return { kind: "survival", round, watch, rivals }
  }
  if (mode === "race" || mode === "trial") {
    const index = Math.min(courseIds.length, Math.max(1, whole("course", 1))) - 1
    const courseId = courseIds[index]
    if (courseId === undefined) return null
    return { kind: mode, courseId, rivals }
  }
  return null
}

/** The start button's text for a shortcut. */
export function shortcutLabel(shortcut: Shortcut, courseName: (id: string) => string): string {
  if (shortcut.kind === "survival") {
    const round = TOURNAMENT_ROUNDS[shortcut.round - 1]
    const label = round?.label ?? `第 ${shortcut.round} 輪`
    return shortcut.watch ? `開始：${label}（觀戰）` : `開始：淘汰賽${label}`
  }
  return `開始：${MODE_LABELS[shortcut.kind]}　${courseName(shortcut.courseId)}`
}
