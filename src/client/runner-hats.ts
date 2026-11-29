/**
 * Hats and belly patterns for the runner (規劃書 4.2, F-09), built from
 * primitives and small canvas textures — no external models or images.
 *
 * Geometry, materials and textures are cached and shared by every runner
 * wearing the same thing; a RunnerView never disposes them.
 */

import * as THREE from "three"
import type { Hat, Pattern } from "../shared/cosmetics"
import { createVinyl } from "./scene-kit"

/** Height of the top of the egg (runner-view.ts BODY_PROFILE), where hats sit. */
export const HAT_BASE_Y = 1.34

const geometries = new Map<string, THREE.BufferGeometry>()
const materials = new Map<string, THREE.Material>()

function geometry(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let value = geometries.get(key)
  if (value === undefined) {
    value = make()
    geometries.set(key, value)
  }
  return value
}

function material(key: string, make: () => THREE.Material): THREE.Material {
  let value = materials.get(key)
  if (value === undefined) {
    value = make()
    materials.set(key, value)
  }
  return value
}

const vinyl = (color: string): THREE.Material =>
  material(`vinyl:${color}`, () => createVinyl(color, { roughness: 0.3, clearcoat: 0.8 }))

const gold = (): THREE.Material =>
  material(
    "gold",
    () =>
      new THREE.MeshStandardMaterial({
        color: "#FFC93C",
        metalness: 0.75,
        roughness: 0.25,
        emissive: new THREE.Color("#5A3A00"),
        emissiveIntensity: 0.4,
        side: THREE.DoubleSide,
      }),
  )

/** A party hat's stripes: a tiny canvas wrapped round the cone. */
function partyStripes(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas")
  canvas.width = 64
  canvas.height = 64
  const context = canvas.getContext("2d")
  if (context !== null) {
    context.fillStyle = "#A98BFF"
    context.fillRect(0, 0, 64, 64)
    context.fillStyle = "#FFE45E"
    for (let row = 0; row < 4; row += 1) context.fillRect(0, row * 16 + 4, 64, 7)
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  return texture
}

function partyHat(): THREE.Object3D {
  const group = new THREE.Group()
  const cone = new THREE.Mesh(
    geometry("party:cone", () => new THREE.ConeGeometry(0.2, 0.46, 24, 1)),
    material(
      "party:paper",
      () => new THREE.MeshStandardMaterial({ map: partyStripes(), roughness: 0.6 }),
    ),
  )
  cone.position.y = 0.2
  const pom = new THREE.Mesh(
    geometry("party:pom", () => new THREE.SphereGeometry(0.075, 14, 10)),
    vinyl("#FF7AD9"),
  )
  pom.position.y = 0.45
  group.add(cone, pom)
  group.rotation.z = -0.18
  return group
}

function crown(): THREE.Object3D {
  const group = new THREE.Group()
  const band = new THREE.Mesh(
    geometry("crown:band", () => new THREE.CylinderGeometry(0.23, 0.21, 0.15, 24, 1, true)),
    gold(),
  )
  band.position.y = 0.06
  group.add(band)
  const spike = geometry("crown:spike", () => new THREE.ConeGeometry(0.055, 0.15, 8))
  const gem = geometry("crown:gem", () => new THREE.SphereGeometry(0.035, 10, 8))
  const gems = ["#FF5A6E", "#5CC9F5", "#8FE870", "#FF5A6E", "#5CC9F5"]
  for (let index = 0; index < 5; index += 1) {
    const angle = (index / 5) * Math.PI * 2
    const point = new THREE.Mesh(spike, gold())
    point.position.set(Math.sin(angle) * 0.21, 0.2, Math.cos(angle) * 0.21)
    const stone = new THREE.Mesh(gem, vinyl(gems[index] ?? "#FF5A6E"))
    stone.position.set(Math.sin(angle) * 0.225, 0.06, Math.cos(angle) * 0.225)
    group.add(point, stone)
  }
  return group
}

function bunnyEars(): THREE.Object3D {
  const group = new THREE.Group()
  const ear = geometry("bunny:ear", () => new THREE.SphereGeometry(0.1, 16, 12))
  const inner = geometry("bunny:inner", () => new THREE.SphereGeometry(0.06, 12, 10))
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group()
    pivot.position.set(side * 0.1, 0, 0)
    pivot.rotation.z = -side * 0.28
    const outer = new THREE.Mesh(ear, vinyl("#FFFFFF"))
    outer.scale.set(0.75, 2.6, 0.45)
    outer.position.y = 0.24
    const pink = new THREE.Mesh(inner, vinyl("#FFB3D9"))
    pink.scale.set(0.75, 3.1, 0.3)
    pink.position.set(0, 0.24, 0.03)
    pivot.add(outer, pink)
    group.add(pivot)
  }
  return group
}

function chefHat(): THREE.Object3D {
  const group = new THREE.Group()
  const white = vinyl("#FFFFFF")
  const band = new THREE.Mesh(
    geometry("chef:band", () => new THREE.CylinderGeometry(0.2, 0.19, 0.2, 24)),
    white,
  )
  band.position.y = 0.08
  const puff = geometry("chef:puff", () => new THREE.SphereGeometry(0.15, 16, 12))
  group.add(band)
  const spots: readonly (readonly [number, number, number])[] = [
    [0, 0.3, 0],
    [0.11, 0.25, 0.05],
    [-0.11, 0.25, 0.05],
    [0, 0.25, -0.11],
    [0.05, 0.27, 0.12],
  ]
  for (const [x, y, z] of spots) {
    const ball = new THREE.Mesh(puff, white)
    ball.position.set(x, y, z)
    group.add(ball)
  }
  return group
}

function halo(): THREE.Object3D {
  const ring = new THREE.Mesh(
    geometry("halo:ring", () => new THREE.TorusGeometry(0.2, 0.035, 10, 32)),
    material(
      "halo:glow",
      () => new THREE.MeshBasicMaterial({ color: "#FFE45E", toneMapped: false }),
    ),
  )
  ring.rotation.x = Math.PI / 2
  ring.position.y = 0.36
  ring.name = "halo"
  return ring
}

/** A fresh object for the hat, or null for none. Parts are shared; do not dispose. */
export function buildHat(hat: Hat): THREE.Object3D | null {
  switch (hat) {
    case "none":
      return null
    case "party":
      return partyHat()
    case "crown":
      return crown()
    case "bunny":
      return bunnyEars()
    case "chef":
      return chefHat()
    case "halo":
      return halo()
    default:
      return hat
  }
}

// ---- belly patterns ---------------------------------------------------------------

const patterns = new Map<string, THREE.CanvasTexture>()

/**
 * The belly panel's texture: an oval in the belly colour with the pattern in
 * white, transparent around it (the panel spans the whole canvas: 256 × 192
 * covers about 1.0 m across by 0.7 m high on the body).
 */
export function bellyTexture(pattern: Pattern, base: THREE.Color): THREE.CanvasTexture {
  const key = `${pattern}:${base.getHexString()}`
  const cached = patterns.get(key)
  if (cached !== undefined) return cached
  const canvas = document.createElement("canvas")
  canvas.width = 256
  canvas.height = 192
  const context = canvas.getContext("2d")
  if (context !== null) {
    const cx = canvas.width / 2
    const cy = canvas.height * 0.52
    context.beginPath()
    context.ellipse(cx, cy, canvas.width * 0.3, canvas.height * 0.44, 0, 0, Math.PI * 2)
    context.fillStyle = `#${base.getHexString(THREE.SRGBColorSpace)}`
    context.fill()
    context.save()
    context.clip()
    context.fillStyle = "rgba(255, 255, 255, 0.95)"
    if (pattern === "stripes") {
      for (let y = 22; y < canvas.height; y += 40) context.fillRect(0, y, canvas.width, 16)
    } else if (pattern === "dots") {
      for (let row = 0; row < 5; row += 1) {
        for (let column = 0; column < 7; column += 1) {
          const x = column * 36 + (row % 2 === 0 ? 20 : 38)
          context.beginPath()
          context.arc(x, row * 40 + 18, 9, 0, Math.PI * 2)
          context.fill()
        }
      }
    } else if (pattern === "star") {
      drawStar(context, cx, cy, 58, 24)
    }
    context.restore()
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  patterns.set(key, texture)
  return texture
}

function drawStar(
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outer: number,
  inner: number,
): void {
  context.beginPath()
  for (let index = 0; index < 10; index += 1) {
    const radius = index % 2 === 0 ? outer : inner
    const angle = -Math.PI / 2 + (index * Math.PI) / 5
    const x = cx + Math.cos(angle) * radius
    const y = cy + Math.sin(angle) * radius
    if (index === 0) context.moveTo(x, y)
    else context.lineTo(x, y)
  }
  context.closePath()
  context.fill()
}
