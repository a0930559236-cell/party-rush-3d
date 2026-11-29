/**
 * Character cosmetics (規劃書 4.2, F-09): body colour, a hat and a belly
 * pattern. Plain data so it can ride inside a multiplayer message as-is
 * (規劃書 6.8, F-16): `parseCosmetics` validates whatever arrives.
 *
 * Every hat is built from primitives in the client (runner-hats.ts); no
 * external models.
 */

import { RUNNER_COLORS } from "./course-palette"
import { hashString } from "./rng"

export const HATS = ["none", "party", "crown", "bunny", "chef", "halo"] as const
export type Hat = (typeof HATS)[number]

export const HAT_LABELS: Readonly<Record<Hat, string>> = {
  none: "無",
  party: "派對帽",
  crown: "皇冠",
  bunny: "兔耳",
  chef: "廚師帽",
  halo: "光環",
}

export const PATTERNS = ["plain", "stripes", "dots", "star"] as const
export type Pattern = (typeof PATTERNS)[number]

export const PATTERN_LABELS: Readonly<Record<Pattern, string>> = {
  plain: "素色",
  stripes: "條紋",
  dots: "圓點",
  star: "星星",
}

export type Cosmetics = {
  /** Index into RUNNER_COLORS. */
  readonly color: number
  readonly hat: Hat
  readonly pattern: Pattern
}

export const DEFAULT_COSMETICS: Cosmetics = { color: 0, hat: "none", pattern: "plain" }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Accepts untrusted data (storage, the network); anything invalid falls back per field. */
export function parseCosmetics(value: unknown): Cosmetics | null {
  if (!isRecord(value)) return null
  const color =
    typeof value.color === "number" &&
    Number.isInteger(value.color) &&
    value.color >= 0 &&
    value.color < RUNNER_COLORS.length
      ? value.color
      : DEFAULT_COSMETICS.color
  return {
    color,
    hat: HATS.find((hat) => hat === value.hat) ?? DEFAULT_COSMETICS.hat,
    pattern: PATTERNS.find((pattern) => pattern === value.pattern) ?? DEFAULT_COSMETICS.pattern,
  }
}

/**
 * A computer racer's outfit, fixed by its name so it keeps the same look in
 * every round of a tournament and on every client of a party. Colour stays
 * the racer's own colour index.
 */
export function npcCosmetics(name: string, colorIndex: number): Cosmetics {
  const hash = hashString(`look|${name}`)
  return {
    color: colorIndex % RUNNER_COLORS.length,
    hat: HATS[hash % HATS.length] ?? "none",
    pattern: PATTERNS[Math.floor(hash / HATS.length) % PATTERNS.length] ?? "plain",
  }
}

/**
 * Colour slots for `count` rivals that skip the player's colour, so with
 * eight colours and seven rivals nobody on the course looks the same.
 */
export function rivalColorSlots(playerColor: number, count: number): number[] {
  const slots: number[] = []
  for (let index = 0; slots.length < count; index += 1) {
    const color = index % RUNNER_COLORS.length
    if (color !== playerColor || index >= RUNNER_COLORS.length) slots.push(color)
  }
  return slots
}
