/**
 * Builds the course geometry and drives obstacle transforms from the shared
 * kinematics every frame, so what you see is exactly what the simulation
 * collides with. Static decks merge into one mesh per look; repeated
 * obstacles render instanced; everything shares cached vinyl materials.
 */

import * as THREE from "three"
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js"
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js"
import { PALETTE } from "../shared/course"
import { type CourseTheme, SUNRISE_THEME } from "../shared/course-themes"
import type { TileStateReader } from "../shared/falling-tiles"
import { NO_TILE_TOUCHES } from "../shared/falling-tiles"
import { bumperSphereAt, moverBoxAt, pendulumAngleAt, sweeperArmAt } from "../shared/obstacles"
import type {
  BumperSpec,
  CourseDefinition,
  FallingTileSpec,
  Platform,
  SweeperSpec,
} from "../shared/types"
import { assertNever } from "../shared/types"
import { createBackdrop } from "./backdrop"
import type { BackdropSet } from "./backdrop-kit"
import { buildCheckpointFlags, buildFinishGate, type FinishGate } from "./course-furniture"
import {
  type BumperSet,
  buildBumperSet,
  buildMover,
  buildSweeper,
  buildSweeperHubs,
  type MoverMesh,
  type SweeperMesh,
} from "./obstacle-meshes"
import {
  buildBouncePad,
  buildPendulum,
  buildTileSet,
  type PadMesh,
  type PendulumMesh,
  padSquash,
  type TileSet,
} from "./obstacle-meshes-p2"
import { GeometryCache, VinylCache } from "./render-cache"

const TILE_WARNING = new THREE.Color(PALETTE.hazard)

export class CourseView {
  readonly group = new THREE.Group()
  private readonly vinyl = new VinylCache()
  private readonly geometry = new GeometryCache()
  private readonly mergedGeometries: THREE.BufferGeometry[] = []
  private readonly glowMaterials: THREE.Material[] = []
  private readonly sweepers: SweeperMesh[] = []
  private readonly movers: MoverMesh[] = []
  private readonly bumpers: BumperSet
  private readonly pendulums: PendulumMesh[] = []
  private readonly pads = new Map<string, PadMesh>()
  private readonly tiles: TileSet | null
  private readonly tileColor = new THREE.Color()
  private readonly tileBase: THREE.Color[] = []
  private readonly backdrop: BackdropSet
  private readonly finish: FinishGate
  private readonly finishBeamBaseY: number
  private readonly scratchMatrix = new THREE.Matrix4()
  private readonly ringMatrix = new THREE.Matrix4()

  constructor(course: CourseDefinition, theme: CourseTheme = SUNRISE_THEME) {
    this.backdrop = createBackdrop(theme.backdrop)
    this.buildDecks(course.platforms)
    if (theme.deckGlow !== null) this.buildDeckGlow(course.platforms, theme.deckGlow)

    const bumperSpecs: BumperSpec[] = []
    const sweeperSpecs: SweeperSpec[] = []
    const tileSpecs: FallingTileSpec[] = []
    for (const spec of course.obstacles) {
      switch (spec.kind) {
        case "bumper":
          bumperSpecs.push(spec)
          break
        case "sweeper": {
          sweeperSpecs.push(spec)
          const sweeper = buildSweeper(spec, this.tools())
          this.group.add(sweeper.group)
          this.sweepers.push(sweeper)
          break
        }
        case "mover": {
          const mover = buildMover(spec, this.tools())
          this.group.add(mover.mesh)
          this.movers.push(mover)
          break
        }
        case "pendulum": {
          const pendulum = buildPendulum(spec, this.tools())
          this.group.add(pendulum.group)
          this.pendulums.push(pendulum)
          break
        }
        case "bouncePad": {
          const pad = buildBouncePad(spec, this.tools())
          this.group.add(pad.group)
          this.pads.set(spec.id, pad)
          break
        }
        case "fallingTile":
          tileSpecs.push(spec)
          break
        default:
          assertNever(spec, "CourseView")
      }
    }
    this.tiles = tileSpecs.length > 0 ? buildTileSet(tileSpecs, this.tools()) : null
    for (const spec of tileSpecs) this.tileBase.push(new THREE.Color(spec.color))
    if (this.tiles !== null) this.group.add(this.tiles.group)
    this.group.add(buildSweeperHubs(sweeperSpecs, this.tools()))
    this.bumpers = buildBumperSet(bumperSpecs, this.tools())
    this.group.add(this.bumpers.group)

    this.group.add(
      buildCheckpointFlags(
        course.checkpoints
          .filter((checkpoint) => checkpoint.index !== 0)
          .map((checkpoint) => ({
            x: checkpoint.respawn.x,
            z: checkpoint.respawn.z,
            bounds: {
              minX: checkpoint.trigger.center.x - checkpoint.trigger.halfExtents.x,
              maxX: checkpoint.trigger.center.x + checkpoint.trigger.halfExtents.x,
              minZ: checkpoint.trigger.center.z - checkpoint.trigger.halfExtents.z,
              maxZ: checkpoint.trigger.center.z + checkpoint.trigger.halfExtents.z,
            },
          })),
        this.tools(),
      ),
    )

    this.finish = buildFinishGate(course, this.tools())
    this.finishBeamBaseY = this.finish.beam.position.y
    this.group.add(this.finish.group, this.backdrop.group)
  }

  private tools(): { vinyl: VinylCache; geometry: GeometryCache } {
    return { vinyl: this.vinyl, geometry: this.geometry }
  }

  /** Decks are static: merge every slab sharing a look into a single mesh. */
  private buildDecks(platforms: readonly Platform[]): void {
    const buckets = new Map<string, { material: THREE.Material; parts: THREE.BufferGeometry[] }>()
    const skirtParts: THREE.BufferGeometry[] = []
    for (const platform of platforms) {
      // Decks are the calm surface: matte enough that the sun does not blow a
      // white hotspot across them. Gloss is reserved for hazards, so "shiny"
      // always means "this one moves and hurts".
      // Exception: ice is glassy on purpose — it is the surface that betrays you.
      const icy = (platform.friction ?? 1) < 1
      const roughness = icy ? 0.12 : platform.kind === "bridge" ? 0.5 : 0.56
      const key = `${platform.color}|${roughness}`
      let bucket = buckets.get(key)
      if (bucket === undefined) {
        bucket = {
          material: this.vinyl.get(platform.color, {
            roughness,
            clearcoat: icy ? 0.9 : 0.12,
            clearcoatRoughness: icy ? 0.05 : 0.5,
          }),
          parts: [],
        }
        buckets.set(key, bucket)
      }
      const deck = new RoundedBoxGeometry(
        platform.box.halfExtents.x * 2,
        platform.box.halfExtents.y * 2,
        platform.box.halfExtents.z * 2,
        3,
        Math.min(0.22, platform.box.halfExtents.x, platform.box.halfExtents.y),
      )
      deck.rotateY(platform.box.yaw)
      deck.translate(platform.box.center.x, platform.box.center.y, platform.box.center.z)
      bucket.parts.push(deck)

      // A darker skirt under every deck reads as thickness and grounds the toy.
      const skirt = new RoundedBoxGeometry(
        platform.box.halfExtents.x * 1.94,
        0.9,
        platform.box.halfExtents.z * 1.94,
        2,
        0.12,
      )
      skirt.rotateY(platform.box.yaw)
      skirt.translate(platform.box.center.x, platform.box.center.y - 0.55, platform.box.center.z)
      skirtParts.push(skirt)
    }
    for (const bucket of buckets.values()) {
      const merged = mergeGeometries(bucket.parts)
      for (const part of bucket.parts) part.dispose()
      const mesh = new THREE.Mesh(merged, bucket.material)
      mesh.castShadow = true
      mesh.receiveShadow = true
      this.group.add(mesh)
      this.mergedGeometries.push(merged)
    }
    const skirts = mergeGeometries(skirtParts)
    for (const part of skirtParts) part.dispose()
    const skirtMesh = new THREE.Mesh(
      skirts,
      this.vinyl.get(PALETTE.ink, { roughness: 0.6, clearcoat: 0.1 }),
    )
    skirtMesh.receiveShadow = true
    this.group.add(skirtMesh)
    this.mergedGeometries.push(skirts)
  }

  /**
   * Night course: a glowing strip round every deck's top edge, the colour
   * cycling per deck. Unlit and untone-mapped so it stays neon-bright; merged
   * into one mesh per colour.
   */
  private buildDeckGlow(platforms: readonly Platform[], colors: readonly string[]): void {
    const parts = colors.map(() => [] as THREE.BufferGeometry[])
    const strip = (cx: number, cy: number, cz: number, sx: number, sz: number, yaw: number) => {
      const geometry = new THREE.BoxGeometry(sx, 0.08, sz)
      geometry.translate(cx, 0, cz)
      geometry.rotateY(yaw)
      geometry.translate(0, cy, 0)
      return geometry
    }
    platforms.forEach((platform, index) => {
      const { center, halfExtents, yaw } = platform.box
      const top = center.y + halfExtents.y + 0.02
      const w = 0.14
      const bucket = parts[index % colors.length]
      if (bucket === undefined) return
      const pieces = [
        strip(-halfExtents.x + w / 2, top, 0, w, halfExtents.z * 2, yaw),
        strip(halfExtents.x - w / 2, top, 0, w, halfExtents.z * 2, yaw),
        strip(0, top, -halfExtents.z + w / 2, halfExtents.x * 2, w, yaw),
        strip(0, top, halfExtents.z - w / 2, halfExtents.x * 2, w, yaw),
      ]
      for (const piece of pieces) {
        piece.translate(center.x, 0, center.z)
        bucket.push(piece)
      }
    })
    parts.forEach((bucket, index) => {
      if (bucket.length === 0) return
      const merged = mergeGeometries(bucket)
      for (const part of bucket) part.dispose()
      const material = new THREE.MeshBasicMaterial({
        color: colors[index] ?? "#FFFFFF",
        toneMapped: false,
      })
      this.glowMaterials.push(material)
      this.group.add(new THREE.Mesh(merged, material))
      this.mergedGeometries.push(merged)
    })
  }

  /** A runner launched off this pad (ignored for other obstacles). */
  bounced(obstacleId: string, timeSec: number): void {
    const pad = this.pads.get(obstacleId)
    if (pad !== undefined) pad.bouncedAt = timeSec
  }

  /** Forget per-race visual state (pad squash). */
  resetRace(): void {
    for (const pad of this.pads.values()) pad.bouncedAt = null
  }

  private updateTiles(timeSec: number, tiles: TileStateReader): void {
    if (this.tiles === null) return
    const { mesh, specs } = this.tiles
    specs.forEach((spec, index) => {
      const view = tiles.viewAt(spec.id, timeSec)
      const base = this.tileBase[index] ?? TILE_WARNING
      let { x, y, z } = spec.box.center
      let scale = 1
      this.tileColor.copy(base)
      if (view.phase === "shaking") {
        // Wobble harder and blush red as the drop approaches.
        const urgency = view.elapsed / 0.8
        x += Math.sin(timeSec * 55 + index) * 0.07 * urgency
        z += Math.cos(timeSec * 47 + index) * 0.07 * urgency
        this.tileColor.lerp(TILE_WARNING, Math.min(1, urgency * 1.2))
      } else if (view.phase === "gone") {
        const t = view.elapsed
        y -= 0.5 * 14 * t * t
        scale = Math.max(0, 1 - Math.max(0, t - 0.5) / 0.5)
        this.tileColor.lerp(TILE_WARNING, 1)
      }
      this.scratchMatrix.makeScale(scale, scale, scale).setPosition(x, y, z)
      mesh.setMatrixAt(index, this.scratchMatrix)
      mesh.setColorAt(index, this.tileColor)
    })
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor !== null) mesh.instanceColor.needsUpdate = true
  }

  update(timeSec: number, reducedMotion: boolean, tiles: TileStateReader = NO_TILE_TOUCHES): void {
    for (const { spec, swing } of this.pendulums)
      swing.rotation.z = pendulumAngleAt(spec, timeSec).angle
    for (const pad of this.pads.values()) pad.top.scale.y = padSquash(pad.bouncedAt, timeSec)
    this.updateTiles(timeSec, tiles)
    for (const { spec, arm } of this.sweepers) {
      const box = sweeperArmAt(spec, timeSec)
      arm.position.set(box.center.x, box.center.y, box.center.z)
      arm.rotation.y = box.yaw
    }
    for (const { spec, mesh } of this.movers) {
      const box = moverBoxAt(spec, timeSec)
      mesh.position.set(box.center.x, box.center.y, box.center.z)
    }
    for (const entry of this.bumpers.entries) {
      const sphere = bumperSphereAt(entry.spec, timeSec)
      this.scratchMatrix.makeTranslation(sphere.center.x, sphere.center.y, sphere.center.z)
      entry.domes.setMatrixAt(entry.index, this.scratchMatrix)
      this.ringMatrix
        .makeRotationX(Math.PI / 2)
        .setPosition(sphere.center.x, sphere.center.y + entry.spec.radius * 0.34, sphere.center.z)
      entry.rings.setMatrixAt(entry.index, this.ringMatrix)
    }
    for (const mesh of this.bumpers.instanced) mesh.instanceMatrix.needsUpdate = true

    // Finish gate presence: a gentle bob plus the 1.6 s emissive pulse DESIGN.md asks for.
    this.finish.beam.position.y = this.finishBeamBaseY + Math.sin(timeSec * 2.4) * 0.05
    this.finish.material.emissiveIntensity = 0.35 + 0.12 * Math.sin((timeSec * Math.PI * 2) / 1.6)

    this.backdrop.update(timeSec, reducedMotion)
  }

  dispose(): void {
    for (const geometry of this.mergedGeometries) geometry.dispose()
    for (const material of this.glowMaterials) material.dispose()
    this.finish.dispose()
    this.backdrop.dispose()
    this.vinyl.dispose()
    this.geometry.dispose()
  }
}
