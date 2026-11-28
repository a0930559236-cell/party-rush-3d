/**
 * Meshes for the obstacles added in P2 (規劃書 5.2): pendulum hammers,
 * bounce pads and falling tiles. Same rules as obstacle-meshes.ts: hazards
 * are glossy and warm with yellow caution striping; things that help you are
 * cool-coloured; shared materials and geometries come from the caches.
 */

import * as THREE from "three"
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js"
import { PALETTE } from "../shared/course"
import type { BouncePadSpec, FallingTileSpec, PendulumSpec } from "../shared/types"
import { boxMesh, type MeshTools } from "./obstacle-meshes"

/* ---- pendulum ------------------------------------------------------------ */

export type PendulumMesh = {
  readonly spec: PendulumSpec
  readonly group: THREE.Group
  /** Rotates about its local Z by the swing angle. */
  readonly swing: THREE.Group
}

const POST_RADIUS = 0.28

export function buildPendulum(spec: PendulumSpec, tools: MeshTools): PendulumMesh {
  const group = new THREE.Group()
  group.position.set(spec.pivot.x, spec.pivot.y, spec.pivot.z)
  group.rotation.y = spec.swingYaw

  // A swing-set frame spanning the swing: posts sit beyond the ball's reach.
  const reach = Math.sin((spec.amplitudeDeg * Math.PI) / 180) * spec.length + spec.bobRadius + 1.1
  const frameMaterial = tools.vinyl.get(PALETTE.ink, { roughness: 0.45 })
  const postHeight = spec.pivot.y + 0.6
  const post = tools.geometry.get(
    `pend-post:${postHeight}`,
    () => new THREE.CylinderGeometry(POST_RADIUS, POST_RADIUS * 1.3, postHeight, 16),
  )
  for (const side of [-1, 1]) {
    const mesh = new THREE.Mesh(post, frameMaterial)
    mesh.position.set(side * reach, -spec.pivot.y + postHeight / 2 - 0.6, 0)
    mesh.castShadow = true
    group.add(mesh)
  }
  const beam = new THREE.Mesh(
    tools.geometry.get(`pend-beam:${reach}`, () =>
      new THREE.CylinderGeometry(0.24, 0.24, reach * 2 + 0.6, 14).rotateZ(Math.PI / 2),
    ),
    frameMaterial,
  )
  beam.castShadow = true
  group.add(beam)

  const swing = new THREE.Group()
  const rod = new THREE.Mesh(
    tools.geometry.get(`pend-rod:${spec.length}`, () =>
      new THREE.CylinderGeometry(0.09, 0.09, spec.length, 10).translate(0, -spec.length / 2, 0),
    ),
    frameMaterial,
  )
  const ball = new THREE.Mesh(
    tools.geometry.get(
      `pend-ball:${spec.bobRadius}`,
      () => new THREE.SphereGeometry(spec.bobRadius, 32, 22),
    ),
    tools.vinyl.get(spec.color, { roughness: 0.22, clearcoat: 0.9, clearcoatRoughness: 0.12 }),
  )
  ball.position.y = -spec.length
  ball.castShadow = true
  // Caution band around the ball, facing the runners.
  const band = new THREE.Mesh(
    tools.geometry.get(
      `pend-band:${spec.bobRadius}`,
      () => new THREE.TorusGeometry(spec.bobRadius * 1.005, spec.bobRadius * 0.14, 10, 36),
    ),
    tools.vinyl.get(PALETTE.hazardStripe, { roughness: 0.25, clearcoat: 0.8 }),
  )
  band.position.y = -spec.length
  swing.add(rod, ball, band)
  group.add(swing)
  return { spec, group, swing }
}

/* ---- bounce pad ---------------------------------------------------------- */

export type PadMesh = {
  readonly spec: BouncePadSpec
  readonly group: THREE.Group
  /** Squashes and springs back on every launch. */
  readonly top: THREE.Object3D
  bouncedAt: number | null
}

export function buildBouncePad(spec: BouncePadSpec, tools: MeshTools): PadMesh {
  const group = new THREE.Group()
  const { center, halfExtents, yaw } = spec.box
  group.position.set(center.x, center.y, center.z)
  group.rotation.y = yaw

  const base = boxMesh(
    {
      center: { x: 0, y: -halfExtents.y * 0.35, z: 0 },
      halfExtents: { ...halfExtents, y: halfExtents.y * 0.65 },
      yaw: 0,
    },
    tools.vinyl.get(PALETTE.ink, { roughness: 0.5 }),
    0.12,
    tools,
  )
  group.add(base)

  // The springy top pivots at its bottom edge so it squashes downwards.
  const top = new THREE.Group()
  top.position.y = halfExtents.y * 0.3
  const slab = boxMesh(
    {
      center: { x: 0, y: halfExtents.y * 0.35, z: 0 },
      halfExtents: { x: halfExtents.x * 0.94, y: halfExtents.y * 0.35, z: halfExtents.z * 0.94 },
      yaw: 0,
    },
    tools.vinyl.get(spec.color, { roughness: 0.25, clearcoat: 0.8, sheen: 0.3 }),
    0.18,
    tools,
  )
  top.add(slab)

  // Up-arrows (chevrons) painted on top: "this throws you upward".
  const chevronMaterial = tools.vinyl.get("#FFFFFF", { roughness: 0.4 })
  const chevron = tools.geometry.get("pad-chevron", () => {
    const shape = new THREE.Shape()
    shape.moveTo(-0.5, -0.15)
    shape.lineTo(0, 0.3)
    shape.lineTo(0.5, -0.15)
    shape.lineTo(0.5, -0.4)
    shape.lineTo(0, 0.05)
    shape.lineTo(-0.5, -0.4)
    shape.closePath()
    return new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2)
  })
  const scale = Math.min(halfExtents.x, halfExtents.z) * 0.9
  for (const offset of [-0.35, 0.35]) {
    const mark = new THREE.Mesh(chevron, chevronMaterial)
    mark.scale.setScalar(scale)
    mark.position.set(0, halfExtents.y * 0.71, offset * scale)
    top.add(mark)
  }
  group.add(top)
  return { spec, group, top, bouncedAt: null }
}

/** Squash on launch, spring back with a little overshoot. */
export function padSquash(bouncedAt: number | null, timeSec: number): number {
  if (bouncedAt === null) return 1
  const t = timeSec - bouncedAt
  if (t < 0 || t > 0.45) return 1
  if (t < 0.08) return 1 - (t / 0.08) * 0.45
  const u = (t - 0.08) / 0.37
  return 0.55 + 0.45 * (1 + Math.sin(u * Math.PI) * 0.35 * (1 - u))
}

/* ---- falling tiles ------------------------------------------------------- */

export type TileSet = {
  readonly group: THREE.Group
  readonly mesh: THREE.InstancedMesh
  readonly specs: readonly FallingTileSpec[]
}

export function buildTileSet(specs: readonly FallingTileSpec[], tools: MeshTools): TileSet {
  const group = new THREE.Group()
  const first = specs[0]
  // All tiles on a course share one size; one instanced draw for the lot.
  const half = first?.box.halfExtents ?? { x: 1, y: 0.35, z: 1 }
  // Dozens of instances: one bevel segment (~100 triangles) instead of the
  // usual three (~600) — at tile size the difference is invisible.
  const geometry = tools.geometry.get(
    `tile:${half.x}:${half.y}:${half.z}`,
    () => new RoundedBoxGeometry(half.x * 1.92, half.y * 2, half.z * 1.92, 1, 0.12),
  )
  const mesh = new THREE.InstancedMesh(
    geometry,
    tools.vinyl.get("#ffffff", { roughness: 0.4, clearcoat: 0.3 }),
    Math.max(1, specs.length),
  )
  mesh.count = specs.length
  mesh.castShadow = true
  mesh.receiveShadow = true
  mesh.frustumCulled = false
  specs.forEach((spec, index) => {
    mesh.setColorAt(index, new THREE.Color(spec.color))
  })
  if (mesh.instanceColor !== null) mesh.instanceColor.needsUpdate = true
  group.add(mesh)
  return { group, mesh, specs }
}
