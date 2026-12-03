/**
 * Phone controls (規劃書 5.1, F-19): the left half of the screen is a
 * floating virtual stick (it appears where the thumb lands), the right half
 * drags the camera, and the bottom-right corner has big 跳 and 撲 buttons.
 * Everything feeds InputSource, so the simulation never knows the difference.
 *
 * The layer lives inside the HUD and is only switched on for touch screens:
 * at start if the device reports a coarse pointer, or the first time a finger
 * touches the page (a laptop with a touchscreen). Computers are unaffected.
 */

import type { InputSource } from "./input"

/** Thumb travel for a full-speed push, px. */
const STICK_RADIUS = 56
/** Inner dead zone, as a fraction of the radius. */
const DEAD_ZONE = 0.18

type Drag = { readonly id: number; readonly x: number; readonly y: number }

export type TouchHandlers = {
  readonly onPause: () => void
  /** Any touch on the layer (skips the course fly-over, like a click). */
  readonly onTap: () => void
}

export class TouchControls {
  private enabled = false
  private stick: Drag | null = null
  private look: (Drag & { lastX: number; lastY: number }) | null = null
  private readonly base: HTMLElement
  private readonly knob: HTMLElement

  constructor(
    private readonly root: HTMLElement,
    private readonly layer: HTMLElement,
    private readonly input: InputSource,
    private readonly handlers: TouchHandlers,
  ) {
    this.base = query(layer, "#touch-stick")
    this.knob = query(layer, "#touch-knob")
    layer.addEventListener("pointerdown", this.onDown)
    layer.addEventListener("pointermove", this.onMove)
    layer.addEventListener("pointerup", this.onUp)
    layer.addEventListener("pointercancel", this.onUp)
    layer.addEventListener("contextmenu", (event) => event.preventDefault())

    const jump = query(layer, "#touch-jump")
    jump.addEventListener("pointerdown", (event) => {
      event.stopPropagation()
      jump.setPointerCapture(event.pointerId)
      this.input.touchJump(true)
    })
    const releaseJump = (): void => this.input.touchJump(false)
    jump.addEventListener("pointerup", releaseJump)
    jump.addEventListener("pointercancel", releaseJump)
    jump.addEventListener("lostpointercapture", releaseJump)

    this.button("#touch-dive", () => this.input.touchDive())
    this.button("#touch-respawn", () => this.input.touchRespawn())
    this.button("#touch-pause", handlers.onPause)

    if (globalThis.matchMedia("(any-pointer: coarse)").matches) this.enable()
    globalThis.addEventListener("pointerdown", this.onFirstTouch, { capture: true })
  }

  get active(): boolean {
    return this.enabled
  }

  /** Lets go of everything (pause, results, leaving the HUD). */
  release(): void {
    this.endStick()
    this.look = null
    this.input.touchJump(false)
  }

  private enable(): void {
    if (this.enabled) return
    this.enabled = true
    this.layer.hidden = false
    this.root.classList.add("touch-mode")
  }

  private readonly onFirstTouch = (event: PointerEvent): void => {
    if (event.pointerType !== "touch") return
    this.enable()
    globalThis.removeEventListener("pointerdown", this.onFirstTouch, { capture: true })
  }

  private button(selector: string, press: () => void): void {
    const element = query(this.layer, selector)
    element.addEventListener("pointerdown", (event) => {
      event.stopPropagation()
      event.preventDefault()
      press()
    })
  }

  private readonly onDown = (event: PointerEvent): void => {
    if (event.target !== this.layer) return
    event.preventDefault()
    this.handlers.onTap()
    this.layer.setPointerCapture(event.pointerId)
    const bounds = this.layer.getBoundingClientRect()
    const localX = event.clientX - bounds.left
    const localY = event.clientY - bounds.top
    const left = localX < bounds.width / 2
    if (left && this.stick === null) {
      this.stick = { id: event.pointerId, x: event.clientX, y: event.clientY }
      this.base.style.transform = `translate(${localX}px, ${localY}px)`
      this.knob.style.transform = "translate(0px, 0px)"
      this.base.hidden = false
    } else if (!left && this.look === null) {
      this.look = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
      }
    }
  }

  private readonly onMove = (event: PointerEvent): void => {
    const stick = this.stick
    if (stick !== null && event.pointerId === stick.id) {
      const dx = event.clientX - stick.x
      const dy = event.clientY - stick.y
      const length = Math.hypot(dx, dy)
      const clamped = Math.min(length, STICK_RADIUS)
      const scale = length > 0 ? clamped / length : 0
      this.knob.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`
      const strength = clamped / STICK_RADIUS
      if (strength < DEAD_ZONE || length === 0) {
        this.input.setStick(0, 0)
        return
      }
      // Rescale past the dead zone so a gentle push still walks.
      const amount = (strength - DEAD_ZONE) / (1 - DEAD_ZONE)
      this.input.setStick((-dy / length) * amount, (dx / length) * amount)
      return
    }
    const look = this.look
    if (look !== null && event.pointerId === look.id) {
      this.input.addLook(event.clientX - look.lastX, event.clientY - look.lastY)
      look.lastX = event.clientX
      look.lastY = event.clientY
    }
  }

  private readonly onUp = (event: PointerEvent): void => {
    if (this.stick !== null && event.pointerId === this.stick.id) this.endStick()
    if (this.look !== null && event.pointerId === this.look.id) this.look = null
  }

  private endStick(): void {
    this.stick = null
    this.base.hidden = true
    this.input.setStick(0, 0)
  }
}

function query(root: HTMLElement, selector: string): HTMLElement {
  const element = root.querySelector<HTMLElement>(selector)
  if (element === null) throw new Error(`missing ${selector}`)
  return element
}
