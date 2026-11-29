/**
 * Time-trial medals (規劃書 5.3, F-08).
 *
 * Targets come from the computer racers' measured times (docs/開發紀錄.md, P3
 * and P4): silver sits between a normal and a hard racer, bronze is generous
 * enough that a first-time player usually gets it. Gold (16 s) was set by the
 * player after trying the courses (11/29): faster than any computer racer.
 * `bun scripts/qa/solo-times.ts` re-measures them after a course changes.
 */

export const MEDALS = ["gold", "silver", "bronze"] as const
export type Medal = (typeof MEDALS)[number]

export const MEDAL_LABELS: Readonly<Record<Medal, string>> = {
  gold: "金牌",
  silver: "銀牌",
  bronze: "銅牌",
}

export type MedalTargets = Readonly<Record<Medal, number>>

/** Milliseconds, per course id. */
export const MEDAL_TARGETS: Readonly<Record<string, MedalTargets>> = {
  "sunrise-scramble": { gold: 16_000, silver: 25_500, bronze: 32_000 },
  "frost-peaks": { gold: 16_000, silver: 24_500, bronze: 30_000 },
  "neon-city": { gold: 16_000, silver: 25_000, bronze: 33_000 },
}

export const targetsFor = (courseId: string): MedalTargets | null => MEDAL_TARGETS[courseId] ?? null

/** The best medal a time earns; a time equal to a target earns it. */
export function medalFor(courseId: string, timeMs: number): Medal | null {
  const targets = targetsFor(courseId)
  if (targets === null) return null
  return MEDALS.find((medal) => timeMs <= targets[medal]) ?? null
}

/**
 * The medal still in play `elapsedMs` into a run, for the HUD: the best one
 * whose target has not passed yet. Null once even bronze is out of reach.
 */
export function medalInReach(
  courseId: string,
  elapsedMs: number,
): { readonly medal: Medal; readonly targetMs: number } | null {
  const targets = targetsFor(courseId)
  if (targets === null) return null
  const medal = MEDALS.find((m) => elapsedMs <= targets[m])
  return medal === undefined ? null : { medal, targetMs: targets[medal] }
}

/** Rank order for "is this medal better": gold beats silver beats bronze beats none. */
export const medalRank = (medal: Medal | null): number =>
  medal === null ? MEDALS.length : MEDALS.indexOf(medal)

export const betterMedal = (a: Medal | null, b: Medal | null): Medal | null =>
  medalRank(a) <= medalRank(b) ? a : b
