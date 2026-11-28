/**
 * World collision layer for Wobble Rush 3D.
 *
 * `createWorldSnapshot` freezes every dynamic collider at `timeSec` and
 * exposes sphere queries against the whole course. Deterministic: the same
 * (course, timeSec, inputs) always produce the same ContactResult.
 *
 * `resolve` reports: it depenetrates, detects ground and slides along walls,
 * and returns one ContactImpulse per distinct obstacle touched. It never
 * decides how the runner reacts to a sweeper or bumper — that is the
 * consumer's job, so one physical collision can produce one response.
 */

import { sphereVsBox, sphereVsSphere } from "./collision"
import { FALLING_TILE } from "./constants"
import type { TileStateReader } from "./falling-tiles"
import { NO_TILE_TOUCHES } from "./falling-tiles"
import {
  bumperSphereAt,
  moverBoxAt,
  moverVelocityAt,
  pendulumAxis,
  pendulumBobAt,
  pendulumBobVelocityAt,
  sweeperArmAt,
} from "./obstacles"
import type {
  BouncePadSpec,
  BoxCollider,
  BumperSpec,
  Checkpoint,
  ContactImpulse,
  ContactResult,
  CourseDefinition,
  FallingTileSpec,
  MoverSpec,
  ObstacleId,
  PendulumSpec,
  SphereCollider,
  SweeperSpec,
  Vec3,
  WorldSnapshot,
} from "./types"
import { assertNever, vec3, ZERO_VEC3 } from "./types"

/** Contacts with normal.y at or above this count as ground. */
const GROUND_NORMAL_Y = 0.6
/** Depenetration passes so corner contacts settle. */
const MAX_RESOLVE_ITERATIONS = 4

type MoverEntry = { readonly spec: MoverSpec; readonly box: BoxCollider }
type SweeperEntry = { readonly spec: SweeperSpec; readonly arm: BoxCollider }
type BumperEntry = { readonly spec: BumperSpec; readonly sphere: SphereCollider }
type PendulumEntry = {
  readonly spec: PendulumSpec
  readonly bob: SphereCollider
  readonly velocity: Vec3
}

/** Pendulum hits throw at least this hard even when the ball is nearly still. */
const PENDULUM_MIN_THROW = 0.45

/** True when the (x, z) column lies inside a yaw-rotated box footprint. */
function containsColumn(box: BoxCollider, x: number, z: number): boolean {
  const dx = x - box.center.x
  const dz = z - box.center.z
  const cos = Math.cos(-box.yaw)
  const sin = Math.sin(-box.yaw)
  const localX = dx * cos - dz * sin
  const localZ = dx * sin + dz * cos
  return Math.abs(localX) <= box.halfExtents.x && Math.abs(localZ) <= box.halfExtents.z
}

/** Highest deck top at or below `fromY` under the (x, z) column. */
function highestSupport(
  boxes: readonly BoxCollider[],
  x: number,
  z: number,
  fromY: number,
): number | null {
  let best: number | null = null
  for (const box of boxes) {
    if (!containsColumn(box, x, z)) continue
    const top = box.center.y + box.halfExtents.y
    if (top > fromY) continue
    if (best === null || top > best) best = top
  }
  return best
}

export function createWorldSnapshot(
  course: CourseDefinition,
  timeSec: number,
  tiles: TileStateReader = NO_TILE_TOUCHES,
): WorldSnapshot {
  const platformBoxes: readonly BoxCollider[] = course.platforms.map((p) => p.box)
  const platformFriction: readonly number[] = course.platforms.map((p) => p.friction ?? 1)
  const movers: MoverEntry[] = []
  const sweepers: SweeperEntry[] = []
  const bumpers: BumperEntry[] = []
  const pendulums: PendulumEntry[] = []
  const pads: BouncePadSpec[] = []
  const solidTiles: FallingTileSpec[] = []
  for (const obstacle of course.obstacles) {
    switch (obstacle.kind) {
      case "mover":
        movers.push({ spec: obstacle, box: moverBoxAt(obstacle, timeSec) })
        break
      case "sweeper":
        sweepers.push({ spec: obstacle, arm: sweeperArmAt(obstacle, timeSec) })
        break
      case "bumper":
        bumpers.push({ spec: obstacle, sphere: bumperSphereAt(obstacle, timeSec) })
        break
      case "pendulum":
        pendulums.push({
          spec: obstacle,
          bob: pendulumBobAt(obstacle, timeSec),
          velocity: pendulumBobVelocityAt(obstacle, timeSec),
        })
        break
      case "bouncePad":
        pads.push(obstacle)
        break
      case "fallingTile":
        if (tiles.viewAt(obstacle.id, timeSec).phase !== "gone") solidTiles.push(obstacle)
        break
      default:
        assertNever(obstacle, "createWorldSnapshot")
    }
  }

  const resolve = (
    _previous: Vec3,
    desired: Vec3,
    velocity: Vec3,
    radius: number,
  ): ContactResult => {
    let px = desired.x
    let py = desired.y
    let pz = desired.z
    let vx = velocity.x
    let vy = velocity.y
    let vz = velocity.z
    let grounded = false
    let carry: Vec3 = ZERO_VEC3
    let friction = 1
    // One wall-slide projection per collider per tick, in first-contact order.
    // Depenetration can touch the same collider on several iterations; applying
    // the projection every time bleeds the tangential component (a 45-degree
    // wedge halves the slide per pass), so the velocity response runs once per
    // surface after the position loop.
    const wallNormals = new Map<string, Vec3>()
    // One impulse per distinct obstacle, however many iterations touch it.
    const impulses = new Map<string, ContactImpulse>()

    /** Returns true when this solid is now the ground under the sphere. */
    const depenetrateSolid = (
      key: string,
      box: BoxCollider,
      moverSpec: MoverSpec | null,
      grip = 1,
    ): boolean => {
      const hit = sphereVsBox(vec3(px, py, pz), radius, box)
      if (!hit.hit) return false
      anyHit = true
      px += hit.normal.x * hit.depth
      py += hit.normal.y * hit.depth
      pz += hit.normal.z * hit.depth
      if (hit.normal.y >= GROUND_NORMAL_Y) {
        grounded = true
        friction = grip
        if (moverSpec !== null) carry = moverVelocityAt(moverSpec, timeSec)
        return true
      }
      if (!wallNormals.has(key)) wallNormals.set(key, hit.normal)
      return false
    }

    // Bounce pads are solid; standing on one reports a launch.
    const depenetratePad = (pad: BouncePadSpec): void => {
      if (!depenetrateSolid(`b:${pad.id}`, pad.box, null)) return
      if (impulses.has(pad.id)) return
      const boost = Math.hypot(pad.boost.x, pad.boost.z)
      impulses.set(pad.id, {
        kind: "pad",
        obstacle: pad.id,
        direction: boost > 1e-9 ? vec3(pad.boost.x / boost, 0, pad.boost.z / boost) : ZERO_VEC3,
        speed: boost,
        lift: pad.launchSpeed,
        point: vec3(px, pad.box.center.y + pad.box.halfExtents.y, pz),
        depth: 0,
      })
    }

    // Pendulum balls depenetrate and throw the runner along the swing.
    const depenetratePendulum = (entry: PendulumEntry): void => {
      const hit = sphereVsSphere(vec3(px, py, pz), radius, entry.bob.center, entry.bob.radius)
      if (!hit.hit) return
      anyHit = true
      px += hit.normal.x * hit.depth
      py += hit.normal.y * hit.depth
      pz += hit.normal.z * hit.depth
      if (impulses.has(entry.spec.id)) return
      // Thrown the way the ball is travelling; near the top of the swing the
      // ball barely moves, so fall back to the side of the ball we touched.
      const axis = pendulumAxis(entry.spec)
      const along = entry.velocity.x * axis.x + entry.velocity.z * axis.z
      const sideOfBall = hit.normal.x * axis.x + hit.normal.z * axis.z
      const sign = Math.abs(along) > 0.5 ? Math.sign(along) : sideOfBall >= 0 ? 1 : -1
      const speedShare = Math.min(1, Math.abs(along) / 6)
      impulses.set(entry.spec.id, {
        kind: "pendulum",
        obstacle: entry.spec.id,
        direction: vec3(axis.x * sign, 0, axis.z * sign),
        speed: entry.spec.knockbackSpeed * Math.max(PENDULUM_MIN_THROW, speedShare),
        lift: entry.spec.knockbackLift,
        point: hit.point,
        depth: hit.depth,
      })
    }

    // Sweeper arms depenetrate and report a tangential push direction.
    const depenetrateSweeper = (entry: SweeperEntry): void => {
      const hit = sphereVsBox(vec3(px, py, pz), radius, entry.arm)
      if (!hit.hit) return
      anyHit = true
      px += hit.normal.x * hit.depth
      py += hit.normal.y * hit.depth
      pz += hit.normal.z * hit.depth
      if (impulses.has(entry.spec.id)) return
      // Tangential direction: omega x r, with omega along +/-Y.
      const spin = entry.spec.angularVelocityDeg >= 0 ? 1 : -1
      const rx = px - entry.spec.pivot.x
      const rz = pz - entry.spec.pivot.z
      let tx = spin * rz
      let tz = -spin * rx
      const tangentLen = Math.hypot(tx, tz)
      if (tangentLen > 1e-9) {
        tx /= tangentLen
        tz /= tangentLen
      } else {
        // Directly above the pivot: fall back to the contact normal.
        const normalLen = Math.hypot(hit.normal.x, hit.normal.z)
        if (normalLen > 1e-9) {
          tx = hit.normal.x / normalLen
          tz = hit.normal.z / normalLen
        } else {
          tx = 1
          tz = 0
        }
      }
      impulses.set(entry.spec.id, {
        kind: "sweeper",
        obstacle: entry.spec.id,
        direction: vec3(tx, 0, tz),
        speed: entry.spec.knockbackSpeed,
        lift: entry.spec.knockbackLift,
        point: hit.point,
        depth: hit.depth,
      })
    }

    // Bumpers depenetrate and report a radially outward push direction.
    const depenetrateBumper = (entry: BumperEntry): void => {
      const hit = sphereVsSphere(vec3(px, py, pz), radius, entry.sphere.center, entry.sphere.radius)
      if (!hit.hit) return
      anyHit = true
      px += hit.normal.x * hit.depth
      py += hit.normal.y * hit.depth
      pz += hit.normal.z * hit.depth
      if (impulses.has(entry.spec.id)) return
      let ox = hit.normal.x
      let oz = hit.normal.z
      const outwardLen = Math.hypot(ox, oz)
      if (outwardLen > 1e-9) {
        ox /= outwardLen
        oz /= outwardLen
      } else {
        // Directly above/below the bumper centre: push along +X deterministically.
        ox = 1
        oz = 0
      }
      impulses.set(entry.spec.id, {
        kind: "bumper",
        obstacle: entry.spec.id,
        direction: vec3(ox, 0, oz),
        speed: entry.spec.impulseSpeed,
        lift: entry.spec.impulseLift,
        point: hit.point,
        depth: hit.depth,
      })
    }

    // Every solid pushes the sphere out along the contact normal; corner
    // contacts settle over a few passes.
    let anyHit = false
    for (let iteration = 0; iteration < MAX_RESOLVE_ITERATIONS; iteration++) {
      anyHit = false
      for (const [index, box] of platformBoxes.entries())
        depenetrateSolid(`p:${index}`, box, null, platformFriction[index] ?? 1)
      for (const [index, entry] of movers.entries())
        depenetrateSolid(`m:${index}`, entry.box, entry.spec)
      for (const tile of solidTiles) depenetrateSolid(`t:${tile.id}`, tile.box, null)
      for (const pad of pads) depenetratePad(pad)
      for (const entry of sweepers) depenetrateSweeper(entry)
      for (const entry of bumpers) depenetrateBumper(entry)
      for (const entry of pendulums) depenetratePendulum(entry)
      if (!anyHit) break
    }

    // Slide along walls: remove only the velocity component into the surface,
    // once per surface touched this tick.
    for (const normal of wallNormals.values()) {
      const into = vx * normal.x + vy * normal.y + vz * normal.z
      if (into < 0) {
        vx -= normal.x * into
        vy -= normal.y * into
        vz -= normal.z * into
      }
    }
    if (grounded && vy < 0) vy = 0

    return {
      position: vec3(px, py, pz),
      velocity: vec3(vx, vy, vz),
      grounded,
      carry,
      friction: grounded ? friction : 1,
      impulses: [...impulses.values()],
    }
  }

  const checkpointAt = (position: Vec3, radius: number): Checkpoint | null => {
    let best: Checkpoint | null = null
    for (const checkpoint of course.checkpoints) {
      if (!sphereVsBox(position, radius, checkpoint.trigger).hit) continue
      if (best === null || checkpoint.index > best.index) best = checkpoint
    }
    return best
  }

  const isFinished = (position: Vec3, radius: number): boolean =>
    sphereVsBox(position, radius, course.finish).hit

  const hasFallen = (position: Vec3): boolean => position.y < course.killY

  const supportBoxes: readonly BoxCollider[] = [
    ...platformBoxes,
    ...movers.map((entry) => entry.box),
    ...pads.map((pad) => pad.box),
    ...solidTiles.map((tile) => tile.box),
  ]
  const supportHeightAt = (x: number, z: number, fromY: number): number | null =>
    highestSupport(supportBoxes, x, z, fromY)

  const fallingTileUnder = (position: Vec3, radius: number): ObstacleId | null => {
    const feet = position.y - radius
    for (const tile of solidTiles) {
      const top = tile.box.center.y + tile.box.halfExtents.y
      if (Math.abs(feet - top) > FALLING_TILE.standTolerance) continue
      if (containsColumn(tile.box, position.x, position.z)) return tile.id
    }
    return null
  }

  return {
    timeSec,
    resolve,
    checkpointAt,
    isFinished,
    hasFallen,
    supportHeightAt,
    fallingTileUnder,
  }
}
