/**
 * Frames-per-second meter (規劃書 6.6): drives the optional on-screen counter
 * (`?fps=1` or the setting) and the automatic quality step-down.
 */

/** Sustained low frame rate before quality steps down. */
export const LOW_FPS = 40
export const LOW_FPS_SECONDS = 5
const WINDOW_SEC = 0.5

export class FpsMeter {
  private frames = 0
  private elapsed = 0
  private lowFor = 0
  private latest = 0

  /** Average of the last completed half-second window. */
  get fps(): number {
    return this.latest
  }

  /**
   * Feed one rendered frame. Returns true once the frame rate has stayed below
   * LOW_FPS for LOW_FPS_SECONDS while `watching` (then the timer resets).
   */
  frame(dtSec: number, watching: boolean): boolean {
    this.frames += 1
    this.elapsed += dtSec
    if (this.elapsed < WINDOW_SEC) return false
    this.latest = this.frames / this.elapsed
    const windowSec = this.elapsed
    this.frames = 0
    this.elapsed = 0
    if (!watching || this.latest >= LOW_FPS) {
      this.lowFor = 0
      return false
    }
    this.lowFor += windowSec
    if (this.lowFor < LOW_FPS_SECONDS) return false
    this.lowFor = 0
    return true
  }

  /** Forget the low-frame-rate streak (after a quality change or a menu). */
  resetStreak(): void {
    this.lowFor = 0
  }
}
