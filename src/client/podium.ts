/**
 * The champion ceremony (規劃書 4.3, F-11): a three-tier podium past the
 * finish line, the top three bouncing on it (the winner in a crown), confetti
 * and a slow camera arc. About seven seconds, skippable; afterwards the
 * figures keep celebrating behind the final results panel.
 *
 * Everything here is decoration: plain meshes driven by elapsed time.
 */

import * as THREE from "three"
import { createRunner } from "../shared/player"
import type { RunnerSim, Vec3 } from "../shared/types"
import type { RunnerLook } from "./runner-view"
import { RunnerView } from "./runner-view"
import { createVinyl } from "./scene-kit"

export const PODIUM_SEC = 7

export type PodiumPlace = { readonly name: string; readonly look: RunnerLook }

type Pose = { readonly position: THREE.Vector3; readonly target: THREE.Vector3 }

/** Tier layout seen from the camera: 2nd on the left, 1st centre, 3rd right. */
const TIERS = [
  { x: 0, height: 1.1, color: "#FFC93C", label: "1" },
  { x: 1.7, height: 0.75, color: "#D8E0EC", label: "2" },
  { x: -1.7, height: 0.5, color: "#E0975A", label: "3" },
] as const

const CONFETTI = 220
const CONFETTI_COLORS = ["#FF5A6E", "#FFE45E", "#5CC9F5", "#8FE870", "#FF7AD9", "#A98BFF"]

const smooth = (t: number): number => t * t * (3 - 2 * t)

function numberTexture(text: string): THREE.CanvasTexture {
  const canvas = document.createElement("canvas")
  canvas.width = 128
  canvas.height = 128
  const context = canvas.getContext("2d")
  if (context !== null) {
    context.fillStyle = "#2A2440"
    context.font = 'bold 96px "Party Rush Latin", system-ui, sans-serif'
    context.textAlign = "center"
    context.textBaseline = "middle"
    context.fillText(text, 64, 70)
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  return texture
}

type Figure = {
  readonly view: RunnerView
  readonly sim: RunnerSim
  readonly base: number
  readonly hop: number
  readonly phase: number
}

export class Podium {
  readonly group = new THREE.Group()
  private readonly figures: Figure[] = []
  private readonly confetti: THREE.InstancedMesh
  private readonly flakes: {
    x: number
    y: number
    z: number
    fall: number
    spin: number
    sway: number
  }[] = []
  private readonly disposables: { dispose(): void }[] = []
  private readonly matrix = new THREE.Matrix4()
  private readonly rotation = new THREE.Quaternion()
  private readonly euler = new THREE.Euler()
  private readonly scale = new THREE.Vector3(1, 1, 1)
  private readonly point = new THREE.Vector3()
  private readonly position = new THREE.Vector3()
  private readonly target = new THREE.Vector3()
  private elapsed = 0
  private skipped = false

  /**
   * `anchor` is the floor point the podium stands on; the figures face -z,
   * back down the course, where the camera watches from.
   */
  constructor(
    places: readonly PodiumPlace[],
    private readonly anchor: Vec3,
    private readonly reducedMotion: boolean,
  ) {
    this.group.position.set(anchor.x, anchor.y, anchor.z)
    const box = new THREE.BoxGeometry(1.5, 1, 1.5)
    const face = new THREE.PlaneGeometry(0.8, 0.8)
    this.disposables.push(box, face)
    TIERS.forEach((tier, index) => {
      const material = createVinyl(tier.color, { roughness: 0.3, clearcoat: 0.8 })
      const block = new THREE.Mesh(box, material)
      block.scale.y = tier.height
      block.position.set(tier.x, tier.height / 2, 0)
      block.castShadow = true
      block.receiveShadow = true
      const texture = numberTexture(tier.label)
      const numberMaterial = new THREE.MeshBasicMaterial({ map: texture, transparent: true })
      const number = new THREE.Mesh(face, numberMaterial)
      number.position.set(tier.x, tier.height / 2, -0.76)
      number.rotation.y = Math.PI
      this.group.add(block, number)
      this.disposables.push(material, texture, numberMaterial)

      const place = places[index]
      if (place === undefined) return
      const view = new RunnerView(place.look, place.name)
      const sim = createRunner({ x: tier.x, y: tier.height + 0.45, z: 0 }, Math.PI)
      this.group.add(view.group)
      this.disposables.push(view)
      this.figures.push({
        view,
        sim,
        base: tier.height + 0.45,
        hop: index === 0 ? 0.75 : 0.35,
        phase: index * 1.3,
      })
    })

    const flake = new THREE.PlaneGeometry(0.12, 0.08)
    const flakeMaterial = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
    this.disposables.push(flake, flakeMaterial)
    this.confetti = new THREE.InstancedMesh(flake, flakeMaterial, CONFETTI)
    this.confetti.frustumCulled = false
    const color = new THREE.Color()
    for (let index = 0; index < CONFETTI; index += 1) {
      this.flakes.push({
        x: (Math.random() - 0.5) * 8,
        y: Math.random() * 8,
        z: (Math.random() - 0.5) * 5,
        fall: 1 + Math.random() * 1.4,
        spin: (Math.random() - 0.5) * 10,
        sway: Math.random() * Math.PI * 2,
      })
      this.confetti.setColorAt(
        index,
        color.set(CONFETTI_COLORS[index % CONFETTI_COLORS.length] ?? "#FFE45E"),
      )
    }
    this.confetti.visible = !reducedMotion
    this.group.add(this.confetti)
  }

  /** True once the camera arc has played (or was skipped). */
  get finished(): boolean {
    return this.skipped || this.elapsed >= PODIUM_SEC
  }

  skip(): void {
    this.skipped = true
  }

  /** Advances the celebration; returns where the camera should be. */
  advance(dt: number): Pose {
    this.elapsed += dt
    this.animateFigures(dt)
    if (!this.reducedMotion) this.animateConfetti(dt)

    const u =
      this.reducedMotion || this.finished ? 1 : smooth(Math.min(1, this.elapsed / PODIUM_SEC))
    const angle = -0.7 + 1.1 * u
    const radius = 6.6 - 1.6 * u
    const { x, y, z } = this.anchor
    this.position.set(x + Math.sin(angle) * radius, y + 2.9 - 0.7 * u, z - Math.cos(angle) * radius)
    this.target.set(x, y + 1.6, z)
    return { position: this.position, target: this.target }
  }

  private animateFigures(dt: number): void {
    for (const figure of this.figures) {
      const wave = this.reducedMotion ? 0 : Math.sin(this.elapsed * 5 + figure.phase)
      const lift = Math.max(0, wave) * figure.hop
      figure.sim.position.y = figure.base + lift
      figure.sim.grounded = lift <= 0.001
      figure.sim.velocity.y = Math.cos(this.elapsed * 5 + figure.phase) * 3
      figure.sim.state = figure.sim.grounded ? "idle" : "air"
      figure.view.update(figure.sim, dt)
    }
  }

  private animateConfetti(dt: number): void {
    const t = this.elapsed
    this.flakes.forEach((flake, index) => {
      flake.y -= flake.fall * dt
      if (flake.y < 0) flake.y += 8
      this.point.set(flake.x + Math.sin(t * 1.6 + flake.sway) * 0.4, flake.y, flake.z)
      this.euler.set(t * flake.spin, t * flake.spin * 0.7, flake.sway)
      this.rotation.setFromEuler(this.euler)
      this.matrix.compose(this.point, this.rotation, this.scale)
      this.confetti.setMatrixAt(index, this.matrix)
    })
    this.confetti.instanceMatrix.needsUpdate = true
  }

  dispose(): void {
    this.group.removeFromParent()
    for (const item of this.disposables) item.dispose()
    this.confetti.dispose()
  }
}
