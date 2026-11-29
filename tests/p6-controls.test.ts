import { describe, expect, test } from "bun:test"
import { InputSource } from "../src/client/input"
import { displayUrl, PUBLIC_URL, shareUrl } from "../src/client/share-screen"
import { CAMERA } from "../src/shared/constants"

const at = (href: string) => {
  const url = new URL(href)
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    origin: url.origin,
    pathname: url.pathname,
  }
}

describe("touch input", () => {
  test("the virtual stick drives forward and strafe", () => {
    const input = new InputSource()
    input.setStick(0.5, -0.25)
    const sample = input.sample(1.2, false)
    expect(sample.forward).toBeCloseTo(0.5)
    expect(sample.strafe).toBeCloseTo(-0.25)
    expect(sample.cameraYaw).toBe(1.2)
  })

  test("the stick and keys together never exceed full speed", () => {
    const input = new InputSource()
    input.setStick(1, 1)
    const sample = input.sample(0, false)
    expect(sample.forward).toBeLessThanOrEqual(1)
    expect(sample.strafe).toBeLessThanOrEqual(1)
  })

  test("the jump button is one press while held, held for a higher jump", () => {
    const input = new InputSource()
    input.touchJump(true)
    const first = input.sample(0, false)
    expect(first.jumpPressed).toBe(true)
    expect(first.jumpHeld).toBe(true)
    input.touchJump(true)
    const second = input.sample(0, false)
    expect(second.jumpPressed).toBe(false)
    expect(second.jumpHeld).toBe(true)
    input.touchJump(false)
    expect(input.sample(0, false).jumpHeld).toBe(false)
  })

  test("dive and respawn buttons latch until consumed", () => {
    const input = new InputSource()
    input.touchDive()
    input.touchRespawn()
    expect(input.sample(0, false).divePressed).toBe(true)
    expect(input.sample(0, false).divePressed).toBe(false)
    expect(input.consumeRespawn()).toBe(true)
    expect(input.consumeRespawn()).toBe(false)
  })

  test("the countdown lock ignores the stick and drops presses", () => {
    const input = new InputSource()
    input.setStick(1, 0)
    input.touchDive()
    const sample = input.sample(0, true)
    expect(sample.forward).toBe(0)
    expect(sample.divePressed).toBe(false)
  })

  test("a camera drag turns the orbit at the touch sensitivity", () => {
    const input = new InputSource()
    input.addLook(100, -20)
    const delta = input.takeOrbitDelta()
    expect(delta.yaw).toBeCloseTo(-100 * CAMERA.touchLookSensitivity)
    expect(delta.pitch).toBeCloseTo(-20 * CAMERA.touchLookSensitivity)
    expect(input.takeOrbitDelta()).toEqual({ yaw: 0, pitch: 0 })
  })

  test("without a target there is no pointer lock to hold", () => {
    const input = new InputSource()
    expect(input.pointerLocked).toBe(false)
    expect(() => input.requestPointerLock()).not.toThrow()
    expect(() => input.exitPointerLock()).not.toThrow()
  })
})

describe("share page address", () => {
  test("a served copy shares its own address", () => {
    expect(shareUrl(at("https://example.github.io/party-rush-3d/?share=1"))).toBe(
      "https://example.github.io/party-rush-3d/",
    )
    expect(shareUrl(at("http://192.168.1.20:4173/"))).toBe("http://192.168.1.20:4173/")
  })

  test("a local or offline copy shares the public game", () => {
    expect(shareUrl(at("http://localhost:4173/"))).toBe(PUBLIC_URL)
    expect(shareUrl(at("http://127.0.0.1:4173/"))).toBe(PUBLIC_URL)
    expect(shareUrl(at("file:///C:/party-rush-3d/index.html"))).toBe(PUBLIC_URL)
  })

  test("the printed address drops the scheme and trailing slash", () => {
    expect(displayUrl(PUBLIC_URL)).toBe("a0930559236-cell.github.io/party-rush-3d")
  })
})
