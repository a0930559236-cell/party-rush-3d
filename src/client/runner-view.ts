/**
 * "Wobble" — the runner mascot, built from primitives per DESIGN.md section 4.
 *
 * A weeble: one egg body whose head is an integrated bulge, two stubby flared legs,
 * nub arms, high eye dots, and a spring-lagged antenna that sells every direction change.
 * Geometry and the ink/accent materials are module-level singletons shared by
 * every runner; only the body colour materials and the name label are per-runner.
 */

import * as THREE from "three"
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js"
import { RUNNER } from "../shared/constants"
import type { Hat, Pattern } from "../shared/cosmetics"
import type { RunnerSim, RunnerState } from "../shared/types"
import { createNameLabel, type NameLabel } from "./name-label"
import { bellyTexture, buildHat, HAT_BASE_Y } from "./runner-hats"
import { createVinyl } from "./scene-kit"

/** Egg silhouette: widest at 40% height, tapering into the dome. Units are metres. */
const BODY_PROFILE: readonly (readonly [number, number])[] = [
  [0.0, 0.0],
  [0.28, 0.02],
  [0.44, 0.12],
  [0.53, 0.32],
  [0.55, 0.52],
  [0.52, 0.75],
  [0.44, 0.95],
  [0.34, 1.12],
  [0.26, 1.26],
  [0.16, 1.38],
  [0.06, 1.46],
  [0.0, 1.48],
]

/** The body radius at height `y`, read off BODY_PROFILE (linear between points). */
function profileRadius(y: number): number {
  for (let index = 1; index < BODY_PROFILE.length; index += 1) {
    const [x0, y0] = BODY_PROFILE[index - 1] ?? [0, 0]
    const [x1, y1] = BODY_PROFILE[index] ?? [0, 0]
    if (y <= y1) return x0 + ((x1 - x0) * (y - y0)) / Math.max(1e-6, y1 - y0)
  }
  return 0
}

/**
 * The belly panel: a slice of the egg's own surface on the front, a hair
 * outside it, so a texture (an oval with the pattern) sits flat on the body.
 * UVs run left→right across the front and bottom→top, evenly in height.
 */
function bellyPanel(): THREE.LatheGeometry {
  const points: THREE.Vector2[] = []
  const steps = 12
  for (let index = 0; index <= steps; index += 1) {
    const y = 0.2 + (0.7 * index) / steps
    points.push(new THREE.Vector2(profileRadius(y) * 1.012, y))
  }
  return new THREE.LatheGeometry(points, 20, -Math.PI * 0.3, Math.PI * 0.6)
}

const lighten = (hex: string, amount: number): THREE.Color =>
  new THREE.Color(hex).lerp(new THREE.Color("#ffffff"), amount)

type SharedAssets = {
  readonly shell: THREE.BufferGeometry
  readonly belly: THREE.BufferGeometry
  readonly eyes: THREE.BufferGeometry
  readonly glints: THREE.BufferGeometry
  readonly arm: THREE.BufferGeometry
  readonly leg: THREE.BufferGeometry
  readonly foot: THREE.BufferGeometry
  readonly stalk: THREE.BufferGeometry
  readonly ball: THREE.BufferGeometry
  readonly ink: THREE.Material
  readonly accent: THREE.Material
  readonly glint: THREE.Material
  readonly rim: THREE.Material
}

/** What a runner wears (規劃書 4.2). A bare colour string means no hat, plain belly. */
export type RunnerLook = {
  readonly color: string
  readonly hat: Hat
  readonly pattern: Pattern
}

const lookOf = (look: string | RunnerLook): RunnerLook =>
  typeof look === "string" ? { color: look, hat: "none", pattern: "plain" } : look

let shared: SharedAssets | null = null

/** Runner shapes are identical for every runner: build once, share forever. */
function assets(): SharedAssets {
  if (shared !== null) return shared
  const eyeLeft = new THREE.SphereGeometry(0.062, 14, 12).translate(-0.13, 1.2, 0.27)
  const eyeRight = new THREE.SphereGeometry(0.062, 14, 12).translate(0.13, 1.2, 0.27)
  const eyes = mergeGeometries([eyeLeft, eyeRight])
  eyeLeft.dispose()
  eyeRight.dispose()
  const glintLeft = new THREE.SphereGeometry(0.022, 8, 8).translate(-0.15, 1.23, 0.31)
  const glintRight = new THREE.SphereGeometry(0.022, 8, 8).translate(0.15, 1.23, 0.31)
  const glints = mergeGeometries([glintLeft, glintRight])
  glintLeft.dispose()
  glintRight.dispose()
  shared = {
    shell: new THREE.LatheGeometry(
      BODY_PROFILE.map(([x, y]) => new THREE.Vector2(x, y)),
      40,
    ),
    belly: bellyPanel(),
    eyes,
    glints,
    arm: new THREE.SphereGeometry(0.13, 16, 12),
    leg: new THREE.CylinderGeometry(0.11, 0.125, 0.26, 14),
    foot: new THREE.SphereGeometry(0.15, 16, 12),
    stalk: new THREE.CylinderGeometry(0.022, 0.028, 0.42, 10),
    ball: new THREE.SphereGeometry(0.11, 18, 14),
    ink: createVinyl("#2A2440", { roughness: 0.4, clearcoat: 0.3 }),
    accent: createVinyl("#FFD400", { roughness: 0.25, clearcoat: 0.9 }),
    glint: new THREE.MeshBasicMaterial({ color: "#ffffff" }),
    rim: new THREE.MeshBasicMaterial({ color: "#2A2440", side: THREE.BackSide }),
  }
  return shared
}

export class RunnerView {
  readonly group = new THREE.Group()
  private readonly body = new THREE.Group()
  private readonly legLeft: THREE.Mesh
  private readonly legRight: THREE.Mesh
  private readonly armLeft: THREE.Mesh
  private readonly armRight: THREE.Mesh
  private readonly antenna = new THREE.Group()
  private readonly hat: THREE.Object3D | null
  private readonly halo: THREE.Object3D | null
  private haloPhase = Math.random() * Math.PI * 2
  private readonly label: NameLabel | null
  private readonly bodyMaterial: THREE.MeshPhysicalMaterial
  private readonly bellyMaterial: THREE.MeshPhysicalMaterial

  private runPhase = 0
  private squash = 0
  private antennaAngle = 0
  private antennaVelocity = 0
  private lastState: RunnerState = "idle"

  constructor(appearance: string | RunnerLook, label?: string) {
    const kit = assets()
    const look = lookOf(appearance)
    const color = look.color
    this.bodyMaterial = createVinyl(color, {
      roughness: 0.28,
      clearcoat: 0.85,
      clearcoatRoughness: 0.15,
      sheen: 0.4,
    })
    // The texture carries the belly colour, its oval outline and the pattern.
    this.bellyMaterial = new THREE.MeshPhysicalMaterial({
      map: bellyTexture(look.pattern, lighten(color, 0.4)),
      alphaTest: 0.5,
      roughness: 0.3,
      clearcoat: 0.8,
      clearcoatRoughness: 0.18,
      envMapIntensity: 0.42,
    })

    const shell = new THREE.Mesh(kit.shell, this.bodyMaterial)
    shell.castShadow = true
    this.body.add(shell)

    // Ink rim: an inverted hull a whisper larger than the shell — the
    // silhouette reads at distance even against the bright horizon.
    const rim = new THREE.Mesh(kit.shell, kit.rim)
    rim.scale.setScalar(1.045)
    this.body.add(rim)

    // Belly: an oval panel on the front of the egg, carrying the pattern.
    this.body.add(new THREE.Mesh(kit.belly, this.bellyMaterial))

    this.body.add(new THREE.Mesh(kit.eyes, kit.ink))
    this.body.add(new THREE.Mesh(kit.glints, kit.glint))

    this.armLeft = new THREE.Mesh(kit.arm, this.bodyMaterial)
    this.armLeft.position.set(-0.5, 0.74, 0)
    this.armLeft.scale.set(0.8, 1.05, 0.8)
    this.armLeft.castShadow = true
    this.armRight = new THREE.Mesh(kit.arm, this.bodyMaterial)
    this.armRight.position.set(0.5, 0.74, 0)
    this.armRight.scale.set(0.8, 1.05, 0.8)
    this.armRight.castShadow = true
    this.body.add(this.armLeft, this.armRight)

    // Antenna: the read at distance.
    const stalk = new THREE.Mesh(kit.stalk, kit.ink)
    stalk.position.y = 0.21
    const ball = new THREE.Mesh(kit.ball, kit.accent)
    ball.position.y = 0.48
    ball.castShadow = true
    this.antenna.add(stalk, ball)
    this.antenna.position.y = 1.44
    this.body.add(this.antenna)

    // A hat takes the antenna's place on top of the head.
    this.hat = buildHat(look.hat)
    this.halo = this.hat?.name === "halo" ? this.hat : null
    if (this.hat !== null) {
      this.hat.position.y += HAT_BASE_Y
      this.hat.traverse((part) => {
        part.castShadow = true
      })
      this.body.add(this.hat)
      this.antenna.visible = false
    }

    const makeLeg = (side: number): THREE.Mesh => {
      const leg = new THREE.Mesh(kit.leg, this.bodyMaterial)
      leg.position.set(side * 0.19, 0.14, 0)
      leg.castShadow = true
      const foot = new THREE.Mesh(kit.foot, kit.ink)
      foot.scale.set(1, 0.55, 1.35)
      foot.position.y = -0.14
      leg.add(foot)
      return leg
    }
    this.legLeft = makeLeg(-1)
    this.legRight = makeLeg(1)
    this.body.add(this.legLeft, this.legRight)

    this.group.add(this.body)
    this.label = label === undefined ? null : createNameLabel(label)
    if (this.label !== null) {
      this.label.sprite.position.y = 2.25
      this.group.add(this.label.sprite)
    }
  }

  /** Squash on landing; the harder the landing, the deeper the squash. */
  impact(speed: number): void {
    this.squash = Math.min(1, speed / 18)
  }

  update(sim: RunnerSim, dt: number): void {
    this.group.position.set(sim.position.x, sim.position.y - RUNNER.radius, sim.position.z)
    this.group.rotation.y = sim.yaw

    const horizontalSpeed = Math.hypot(sim.velocity.x, sim.velocity.z)

    if (sim.state === "run" && this.lastState !== "run") this.runPhase = 0
    if (sim.grounded && this.lastState === "air") this.impact(Math.abs(sim.velocity.y) + 4)
    this.lastState = sim.state

    // Run cycle: legs counter-swing, body bobs on the off-beat.
    this.runPhase += horizontalSpeed * dt * 2.6
    const swing = sim.grounded
      ? Math.sin(this.runPhase) * Math.min(1, horizontalSpeed / RUNNER.runSpeed)
      : 0
    this.legLeft.rotation.x = swing * 0.9
    this.legRight.rotation.x = -swing * 0.9
    this.armLeft.rotation.x = -swing * 0.7
    this.armRight.rotation.x = swing * 0.7
    this.body.position.y = sim.grounded ? Math.abs(Math.sin(this.runPhase)) * 0.045 : 0

    // Squash and stretch.
    this.squash *= 2 ** (-dt / 0.09)
    const dive = sim.state === "dive" ? 1 : 0
    const stretch = !sim.grounded && sim.velocity.y > 2 ? 0.08 : 0
    this.body.scale.set(
      1 + this.squash * 0.16,
      1 - this.squash * 0.22 + stretch,
      1 + this.squash * 0.16,
    )

    // Lean into acceleration; roll fully while diving.
    const lean = THREE.MathUtils.clamp(horizontalSpeed / RUNNER.runSpeed, 0, 1) * 0.24
    const targetPitch = dive === 1 ? 1.22 : lean
    this.body.rotation.x += (targetPitch - this.body.rotation.x) * Math.min(1, dt * 14)
    this.body.rotation.z =
      sim.state === "stumble" ? Math.sin(this.runPhase * 3) * 0.28 : this.body.rotation.z * 0.85

    // Antenna: a damped spring that lags behind the body's motion.
    const drive = -horizontalSpeed * 0.045 - sim.velocity.y * 0.02
    this.antennaVelocity += (drive - this.antennaAngle) * 62 * dt
    this.antennaVelocity *= 2 ** (-dt / 0.14)
    this.antennaAngle += this.antennaVelocity * dt
    this.antenna.rotation.x = THREE.MathUtils.clamp(this.antennaAngle, -0.9, 0.9)

    if (this.halo !== null) {
      this.haloPhase += dt * 2.4
      this.halo.position.y = HAT_BASE_Y + 0.36 + Math.sin(this.haloPhase) * 0.04
    }
  }

  /** Per-runner resources only; shared geometry and ink/accent materials persist. */
  dispose(): void {
    this.bodyMaterial.dispose()
    this.bellyMaterial.dispose()
    this.label?.dispose()
  }
}
