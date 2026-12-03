/**
 * Small, failure-tolerant wrapper around localStorage (規劃書 F-09, F-12, F-14).
 *
 * localStorage can be missing or throw (private windows, blocked site data), and
 * nothing here may ever stop the game: every read falls back to a default and
 * every write is best-effort.
 */

import { HATS, type Hat, PATTERNS, type Pattern } from "../shared/cosmetics"
import { RIVAL_STRENGTHS, type RivalStrength } from "../shared/npc"
import { audioVolume, DEFAULT_MUSIC_VOLUME, DEFAULT_SFX_VOLUME } from "./audio-settings"

const PREFIX = "party-rush-3d:"

export type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultStore(): KeyValueStore | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

export function readJson<T>(
  key: string,
  parse: (value: unknown) => T | null,
  fallback: T,
  store: KeyValueStore | null = defaultStore(),
): T {
  if (store === null) return fallback
  try {
    const raw = store.getItem(PREFIX + key)
    if (raw === null) return fallback
    return parse(JSON.parse(raw)) ?? fallback
  } catch {
    return fallback
  }
}

export function writeJson(
  key: string,
  value: unknown,
  store: KeyValueStore | null = defaultStore(),
): void {
  if (store === null) return
  try {
    store.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    // Quota exceeded or storage blocked: the game keeps running without saving.
  }
}

export function removeKey(key: string, store: KeyValueStore | null = defaultStore()): void {
  if (store === null) return
  try {
    store.removeItem(PREFIX + key)
  } catch {
    // Same as writeJson: best-effort.
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// ---- the records the game keeps ---------------------------------------------------

export const QUALITY_LEVELS = ["high", "medium", "low"] as const
export type QualityLevel = (typeof QUALITY_LEVELS)[number]

export type Settings = {
  readonly quality: QualityLevel | null // null = pick automatically for this device
  readonly muted: boolean
  readonly musicVolume: number
  readonly sfxVolume: number
  readonly showFps: boolean
  /** How strong the seven computer rivals are in solo races and tournaments. */
  readonly rivals: RivalStrength
}

export const DEFAULT_SETTINGS: Settings = {
  quality: null,
  muted: false,
  musicVolume: DEFAULT_MUSIC_VOLUME,
  sfxVolume: DEFAULT_SFX_VOLUME,
  showFps: false,
  rivals: "mixed",
}

export function parseSettings(value: unknown): Settings | null {
  if (!isRecord(value)) return null
  const quality = QUALITY_LEVELS.find((level) => level === value.quality) ?? null
  return {
    quality,
    muted: value.muted === true,
    musicVolume: audioVolume(value.musicVolume, DEFAULT_MUSIC_VOLUME),
    sfxVolume: audioVolume(value.sfxVolume, DEFAULT_SFX_VOLUME),
    showFps: value.showFps === true,
    rivals: RIVAL_STRENGTHS.find((strength) => strength === value.rivals) ?? "mixed",
  }
}

/** The player's name and outfit (規劃書 4.2: the choice is remembered). */
export type Profile = {
  readonly name: string
  readonly colorIndex: number
  readonly hat: Hat
  readonly pattern: Pattern
}

export const DEFAULT_PROFILE: Profile = { name: "", colorIndex: 0, hat: "none", pattern: "plain" }

export function parseProfile(value: unknown): Profile | null {
  if (!isRecord(value)) return null
  const name = typeof value.name === "string" ? value.name.slice(0, 16) : ""
  const colorIndex =
    typeof value.colorIndex === "number" &&
    Number.isInteger(value.colorIndex) &&
    value.colorIndex >= 0
      ? value.colorIndex
      : 0
  return {
    name,
    colorIndex,
    hat: HATS.find((hat) => hat === value.hat) ?? "none",
    pattern: PATTERNS.find((pattern) => pattern === value.pattern) ?? "plain",
  }
}

export const loadSettings = (store?: KeyValueStore | null): Settings =>
  readJson("settings", parseSettings, DEFAULT_SETTINGS, store)
export const saveSettings = (settings: Settings, store?: KeyValueStore | null): void =>
  writeJson("settings", settings, store)
export const loadProfile = (store?: KeyValueStore | null): Profile =>
  readJson("profile", parseProfile, DEFAULT_PROFILE, store)
export const saveProfile = (profile: Profile, store?: KeyValueStore | null): void =>
  writeJson("profile", profile, store)
