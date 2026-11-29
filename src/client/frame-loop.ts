/**
 * Fixed-timestep loop with a capped substep budget.
 *
 * Simulation always advances in whole `FIXED_STEP_SEC` slices so jump arcs and
 * obstacle timing are identical on every machine; rendering happens once per frame.
 * When a frame stalls, the step budget caps the catch-up instead of spiralling.
 *
 * `maxFps` (phones) skips display refreshes beyond that rate: a 120 Hz phone
 * would otherwise draw every frame twice as often, run hot and throttle
 * itself mid-race. Frames are scheduled against a running due time, so a
 * 90 Hz screen still averages 60 rather than dropping to 45.
 */

import { FIXED_STEP_SEC, MAX_STEPS_PER_FRAME } from "../shared/constants"

const MAX_FRAME_SEC = 0.25
const FRAME_SLACK_MS = 2

export class FrameLoop {
  private readonly step: (dt: number) => void
  private readonly draw: (dt: number, nowMs: number) => void
  private accumulator = 0
  private lastMs = 0
  private handle = 0
  private dueMs = 0
  private readonly minFrameMs: number

  constructor(
    step: (dt: number) => void,
    draw: (dt: number, nowMs: number) => void,
    maxFps: number | null = null,
  ) {
    this.step = step
    this.draw = draw
    this.minFrameMs = maxFps === null ? 0 : 1000 / maxFps
  }

  /** Whether this display refresh should be drawn (always, without a cap). */
  private due(nowMs: number): boolean {
    if (this.minFrameMs === 0) return true
    // Within a couple of ms counts as on time: refresh intervals jitter.
    if (nowMs < this.dueMs - FRAME_SLACK_MS) return false
    this.dueMs += this.minFrameMs
    // Fell behind (a stall, a hidden tab): restart the schedule from now.
    if (this.dueMs < nowMs) this.dueMs = nowMs + this.minFrameMs
    return true
  }

  start(): void {
    this.lastMs = performance.now()
    this.dueMs = this.lastMs
    const frame = (nowMs: number): void => {
      this.handle = globalThis.requestAnimationFrame(frame)
      if (!this.due(nowMs)) return
      const elapsed = Math.min(MAX_FRAME_SEC, (nowMs - this.lastMs) / 1000)
      this.lastMs = nowMs
      this.accumulator += elapsed

      let steps = 0
      while (this.accumulator >= FIXED_STEP_SEC && steps < MAX_STEPS_PER_FRAME) {
        this.step(FIXED_STEP_SEC)
        this.accumulator -= FIXED_STEP_SEC
        steps += 1
      }
      if (steps === MAX_STEPS_PER_FRAME) this.accumulator = 0

      this.draw(elapsed, nowMs)
    }
    this.handle = globalThis.requestAnimationFrame(frame)
  }

  stop(): void {
    globalThis.cancelAnimationFrame(this.handle)
  }
}
