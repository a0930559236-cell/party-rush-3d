import { expect, test } from "bun:test"
import { shareUrl } from "../src/client/share-screen"
import { viewportRect } from "../src/client/viewport"

test("browser chrome changes the visible height without stretching the game to layout height", () => {
  expect(
    viewportRect(844, 390, { width: 844, height: 290, offsetLeft: 0, offsetTop: 0, scale: 1 }),
  ).toEqual({ width: 844, height: 290, left: 0, top: 0 })
  expect(
    viewportRect(844, 390, { width: 844, height: 350, offsetLeft: 0, offsetTop: 0, scale: 1 })
      .height,
  ).toBe(350)
})
test("keyboard/scanner offsets and portrait rotation keep the same visible coordinate system", () => {
  expect(
    viewportRect(390, 844, { width: 390, height: 420, offsetLeft: 0, offsetTop: 24, scale: 1 }),
  ).toEqual({ width: 390, height: 420, left: 0, top: 24 })
  expect(
    viewportRect(844, 390, { width: 844, height: 300, offsetLeft: 0, offsetTop: 0, scale: 1 })
      .width,
  ).toBe(844)
})
test("missing or transient viewport geometry is safe, while pinch zoom keeps the layout size", () => {
  expect(viewportRect(390, 844, null)).toEqual({ width: 390, height: 844, left: 0, top: 0 })
  expect(
    viewportRect(390, 844, { width: 195, height: 422, offsetLeft: 20, offsetTop: 30, scale: 2 }),
  ).toEqual({ width: 390, height: 844, left: 0, top: 0 })
  expect(
    viewportRect(0, 0, { width: 0, height: 0, offsetLeft: NaN, offsetTop: NaN, scale: 1 }),
  ).toEqual({ width: 1, height: 1, left: 0, top: 0 })
})
test("a room QR link carries only the numeric room and preserves its leading zero", () => {
  const location = {
    protocol: "https:",
    hostname: "party-rush-3d.pages.dev",
    origin: "https://party-rush-3d.pages.dev",
    pathname: "/",
  }
  expect(shareUrl(location, "0482")).toBe("https://party-rush-3d.pages.dev/?room=0482")
  expect(shareUrl(location, "ABCD")).toBe("https://party-rush-3d.pages.dev/")
  expect(shareUrl(location, "0482&token=bad")).toBe("https://party-rush-3d.pages.dev/")
})
