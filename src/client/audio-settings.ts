/** Normalized persisted audio levels; invalid legacy values use safe defaults. */
export const DEFAULT_MUSIC_VOLUME = 0.25
export const DEFAULT_SFX_VOLUME = 1

export function audioVolume(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : fallback
}
