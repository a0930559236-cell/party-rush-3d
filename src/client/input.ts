/**
 * Keyboard, mouse and touch state → PlayerInput, plus the camera orbit.
 *
 * On a computer the mouse steers the camera like most games: once the canvas
 * holds the pointer lock the cursor disappears and plain mouse movement turns
 * the view, no button held (Game decides when to ask for the lock). Without
 * the lock, a left-button drag still orbits. Touch controls feed the same
 * state through setStick / touchJump / touchDive / addLook.
 *
 * Edge-triggered actions are latched so a press is never missed between two
 * fixed simulation steps. Drags use pointer capture on the canvas so a fast
 * flick off-window still ends cleanly, and every focus-loss path (blur,
 * tab hide) drops held keys and latched presses so nothing sticks.
 */

import { CAMERA } from "../shared/constants"
import type { PlayerInput } from "../shared/types"
import type { OrbitDelta } from "./camera-math"

const MOVE_KEYS = {
  forward: ["KeyW", "ArrowUp"],
  back: ["KeyS", "ArrowDown"],
  left: ["KeyA", "ArrowLeft"],
  right: ["KeyD", "ArrowRight"],
} as const

/** Keys the page must never see as scroll commands. */
const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
])

/** A locked-pointer jump bigger than this is a browser glitch, not a flick. */
const MAX_LOOK_STEP_PX = 250

const isTypingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement

const keyCode = (event: KeyboardEvent): string => {
  if (
    event.key === "Shift" &&
    (event.code === "" || event.code === "Unidentified" || event.code === "Shift")
  )
    return event.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT ? "ShiftRight" : "ShiftLeft"
  return event.code
}

export class InputSource {
  private readonly held = new Set<string>()
  private jumpLatched = false
  private diveLatched = false
  private respawnLatched = false
  private attached = false
  private dragging = false
  private activePointerId: number | null = null
  private target: HTMLElement | null = null
  private dragYaw = 0
  private dragPitch = 0
  private stickForward = 0
  private stickStrafe = 0
  private touchJumpHeld = false

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return
    if (isTypingTarget(event.target)) return
    const code = keyCode(event)
    const diveHeld = this.held.has("ShiftLeft") || this.held.has("ShiftRight")
    this.held.add(code)
    if (SCROLL_KEYS.has(code)) event.preventDefault()
    if (code === "Space") this.jumpLatched = true
    if ((code === "ShiftLeft" || code === "ShiftRight") && !diveHeld) this.diveLatched = true
    if (code === "KeyR") this.respawnLatched = true
  }

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.held.delete(keyCode(event))
  }

  /** Drops everything: held keys, latched presses and any drag in flight. */
  private releaseAll(): void {
    this.held.clear()
    this.jumpLatched = false
    this.diveLatched = false
    this.dragging = false
    this.activePointerId = null
    this.stickForward = 0
    this.stickStrafe = 0
    this.touchJumpHeld = false
  }

  private readonly onBlur = (): void => {
    this.releaseAll()
  }

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) this.releaseAll()
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.target === null || this.pointerLocked) return
    this.dragging = true
    this.activePointerId = event.pointerId
    this.target.setPointerCapture(event.pointerId)
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.activePointerId) return
    this.dragging = false
    this.activePointerId = null
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.pointerLocked) {
      if (Math.abs(event.movementX) > MAX_LOOK_STEP_PX) return
      if (Math.abs(event.movementY) > MAX_LOOK_STEP_PX) return
      this.dragYaw -= event.movementX * CAMERA.mouseLookSensitivity
      this.dragPitch += event.movementY * CAMERA.mouseLookSensitivity
      return
    }
    if (!this.dragging || event.pointerId !== this.activePointerId) return
    this.dragYaw -= event.movementX * CAMERA.orbitSensitivity
    this.dragPitch += event.movementY * CAMERA.orbitSensitivity
  }

  attach(target: HTMLElement): void {
    if (this.attached) return
    this.attached = true
    this.target = target
    globalThis.addEventListener("keydown", this.onKeyDown)
    globalThis.addEventListener("keyup", this.onKeyUp)
    globalThis.addEventListener("blur", this.onBlur)
    document.addEventListener("visibilitychange", this.onVisibilityChange)
    target.addEventListener("pointerdown", this.onPointerDown)
    target.addEventListener("pointermove", this.onPointerMove)
    globalThis.addEventListener("pointerup", this.onPointerUp)
    globalThis.addEventListener("pointercancel", this.onPointerUp)
  }

  detach(target: HTMLElement): void {
    if (!this.attached) return
    this.attached = false
    this.target = null
    globalThis.removeEventListener("keydown", this.onKeyDown)
    globalThis.removeEventListener("keyup", this.onKeyUp)
    globalThis.removeEventListener("blur", this.onBlur)
    document.removeEventListener("visibilitychange", this.onVisibilityChange)
    target.removeEventListener("pointerdown", this.onPointerDown)
    target.removeEventListener("pointermove", this.onPointerMove)
    globalThis.removeEventListener("pointerup", this.onPointerUp)
    globalThis.removeEventListener("pointercancel", this.onPointerUp)
    this.releaseAll()
  }

  /** True while the canvas holds the pointer lock (cursor hidden, mouse turns the view). */
  get pointerLocked(): boolean {
    return this.target !== null && document.pointerLockElement === this.target
  }

  /**
   * Asks for the pointer lock. Browsers only grant it inside a user gesture
   * (a click, a key other than Esc) and refuse it for about a second after
   * the player left it with Esc, so a refusal is expected and ignored.
   */
  requestPointerLock(): void {
    const target = this.target
    if (target === null || this.pointerLocked || typeof target.requestPointerLock !== "function")
      return
    this.dragging = false
    try {
      const result: unknown = target.requestPointerLock()
      if (result instanceof Promise) result.catch(() => undefined)
    } catch {
      // Refused (no gesture, cooldown, sandboxed frame): the click-to-lock hint stays up.
    }
  }

  exitPointerLock(): void {
    if (this.pointerLocked) document.exitPointerLock()
  }

  // ---- touch controls (touch-controls.ts) -----------------------------------------

  /** The virtual stick, each axis in [-1, 1]; forward is up the screen. */
  setStick(forward: number, strafe: number): void {
    this.stickForward = forward
    this.stickStrafe = strafe
  }

  touchJump(down: boolean): void {
    if (down && !this.touchJumpHeld) this.jumpLatched = true
    this.touchJumpHeld = down
  }

  touchDive(): void {
    this.diveLatched = true
  }

  touchRespawn(): void {
    this.respawnLatched = true
  }

  /** Camera drag from the touch layer, in screen pixels. */
  addLook(dx: number, dy: number): void {
    this.dragYaw -= dx * CAMERA.touchLookSensitivity
    this.dragPitch += dy * CAMERA.touchLookSensitivity
  }

  /** Camera orbit accumulated from the mouse or touch since the last frame. */
  takeOrbitDelta(): OrbitDelta {
    const delta = { yaw: this.dragYaw, pitch: this.dragPitch }
    this.dragYaw = 0
    this.dragPitch = 0
    return delta
  }

  consumeRespawn(): boolean {
    const value = this.respawnLatched
    this.respawnLatched = false
    return value
  }

  private anyHeld(codes: readonly string[]): boolean {
    return codes.some((code) => this.held.has(code))
  }

  /** Samples the current keyboard into one simulation step's input. */
  sample(cameraYaw: number, locked: boolean): PlayerInput {
    if (locked) {
      this.jumpLatched = false
      this.diveLatched = false
      return {
        forward: 0,
        strafe: 0,
        jumpHeld: false,
        jumpPressed: false,
        divePressed: false,
        cameraYaw,
      }
    }
    const keyForward =
      (this.anyHeld(MOVE_KEYS.forward) ? 1 : 0) - (this.anyHeld(MOVE_KEYS.back) ? 1 : 0)
    const keyStrafe =
      (this.anyHeld(MOVE_KEYS.right) ? 1 : 0) - (this.anyHeld(MOVE_KEYS.left) ? 1 : 0)
    const clamp = (value: number): number => Math.max(-1, Math.min(1, value))
    const forward = clamp(keyForward + this.stickForward)
    const strafe = clamp(keyStrafe + this.stickStrafe)
    const jumpPressed = this.jumpLatched
    const divePressed = this.diveLatched
    this.jumpLatched = false
    this.diveLatched = false
    return {
      forward,
      strafe,
      jumpHeld: this.held.has("Space") || this.touchJumpHeld,
      jumpPressed,
      divePressed,
      cameraYaw,
    }
  }
}
