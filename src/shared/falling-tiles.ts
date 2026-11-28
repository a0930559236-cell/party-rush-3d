/**
 * Falling-tile timing (規劃書 5.2). A tile is solid until someone stands on it,
 * wobbles for FALLING_TILE.shakeSec, disappears for FALLING_TILE.goneSec and
 * then returns. The only state is "when was it first stepped on", so the same
 * touches at the same times always give the same floor — the world snapshot
 * stays a pure function of (course, time, touches).
 */

import { FALLING_TILE } from "./constants"

export const TILE_PHASES = ["solid", "shaking", "gone"] as const
export type TilePhase = (typeof TILE_PHASES)[number]

export type TileView = {
  readonly phase: TilePhase
  /** Seconds spent in the current phase (0 while solid). */
  readonly elapsed: number
}

const SOLID: TileView = { phase: "solid", elapsed: 0 }

/** Phase of a tile first stepped on at `touchedAt` (null = never). Pure. */
export function tilePhase(touchedAt: number | null, timeSec: number): TileView {
  if (touchedAt === null || timeSec < touchedAt) return SOLID
  const since = timeSec - touchedAt
  if (since < FALLING_TILE.shakeSec) return { phase: "shaking", elapsed: since }
  if (since < FALLING_TILE.shakeSec + FALLING_TILE.goneSec)
    return { phase: "gone", elapsed: since - FALLING_TILE.shakeSec }
  return SOLID
}

/** Read side used by the world snapshot and the renderer. */
export type TileStateReader = {
  viewAt(id: string, timeSec: number): TileView
}

export const NO_TILE_TOUCHES: TileStateReader = { viewAt: () => SOLID }

/** Records first touches. One per race; reset on restart. */
export class FallingTileClock implements TileStateReader {
  private readonly touched = new Map<string, number>()

  /** Start the countdown unless the tile is already shaking or gone. */
  touch(id: string, timeSec: number): void {
    const view = this.viewAt(id, timeSec)
    if (view.phase === "solid") this.touched.set(id, timeSec)
  }

  viewAt(id: string, timeSec: number): TileView {
    return tilePhase(this.touched.get(id) ?? null, timeSec)
  }

  reset(): void {
    this.touched.clear()
  }
}
