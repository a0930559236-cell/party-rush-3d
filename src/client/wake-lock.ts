/**
 * Keeps a phone's screen on during a race (規劃書 N-09): someone watching
 * the rest of the field after finishing touches nothing for a minute, and the
 * screen would dim and lock mid-round. Uses the Screen Wake Lock API where
 * the browser has it; elsewhere this does nothing.
 *
 * The browser drops the lock whenever the page is hidden, so `want(true)` is
 * called every frame and quietly asks again after the player comes back.
 */

type Sentinel = { readonly released: boolean; release(): Promise<void> }
type WakeLockApi = { request(type: "screen"): Promise<Sentinel> }

export class ScreenWakeLock {
  private sentinel: Sentinel | null = null
  private pending = false

  private get api(): WakeLockApi | null {
    const candidate = (globalThis.navigator as { wakeLock?: WakeLockApi } | undefined)?.wakeLock
    return candidate ?? null
  }

  want(on: boolean): void {
    const held = this.sentinel !== null && !this.sentinel.released
    if (on && !held && !this.pending && !document.hidden) {
      const api = this.api
      if (api === null) return
      this.pending = true
      api
        .request("screen")
        .then((sentinel) => {
          this.sentinel = sentinel
        })
        .catch(() => undefined)
        .finally(() => {
          this.pending = false
        })
    } else if (!on && held) {
      const sentinel = this.sentinel
      this.sentinel = null
      sentinel?.release().catch(() => undefined)
    }
  }
}
