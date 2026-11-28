/**
 * Small geometry builders for authoring a course: deck slabs, sweeper arms,
 * bumper domes and checkpoint trigger volumes.
 */

import { PALETTE } from "./course-palette"
import type {
  BouncePadSpec,
  BoxCollider,
  BumperSpec,
  FallingTileSpec,
  PendulumSpec,
  Platform,
  PlatformKind,
  SweeperSpec,
  Vec3,
} from "./types"
import { asObstacleId } from "./types"

/** Deck slabs are 0.7 m thick with their top face at y = `top`. */
const DECK_HALF_THICKNESS = 0.35

export const box = (center: Vec3, halfExtents: Vec3, yaw = 0): BoxCollider => ({
  center,
  halfExtents,
  yaw,
})

/** Slab spanning [x0,x1] x [z0,z1] with its walking surface at `top`. */
export function deck(
  id: string,
  kind: PlatformKind,
  color: string,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  top = 0,
): Platform {
  return {
    id: asObstacleId(id),
    kind,
    color,
    box: box(
      { x: (x0 + x1) / 2, y: top - DECK_HALF_THICKNESS, z: (z0 + z1) / 2 },
      { x: (x1 - x0) / 2, y: DECK_HALF_THICKNESS, z: (z1 - z0) / 2 },
    ),
  }
}

export const sweeper = (
  id: string,
  pivot: Vec3,
  armLength: number,
  angularVelocityDeg: number,
  phaseDeg: number,
  knockbackSpeed = 7.5,
): SweeperSpec => ({
  kind: "sweeper",
  id: asObstacleId(id),
  pivot,
  armLength,
  armHalfThickness: 0.3,
  armHalfHeight: 0.35,
  angularVelocityDeg,
  phaseDeg,
  knockbackSpeed,
  knockbackLift: 4.2,
  color: PALETTE.hazard,
})

export const bumper = (id: string, x: number, z: number, radius = 1.1): BumperSpec => ({
  kind: "bumper",
  id: asObstacleId(id),
  center: { x, y: 0.32, z },
  radius,
  impulseSpeed: 12.5,
  impulseLift: 6.4,
  bobAmplitude: 0.22,
  bobPeriodSec: 2.4,
  color: PALETTE.bumper,
})

export const checkpointBox = (
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  top = 0,
): BoxCollider =>
  box(
    { x: (x0 + x1) / 2, y: top + 1.4, z: (z0 + z1) / 2 },
    { x: (x1 - x0) / 2, y: 1.8, z: (z1 - z0) / 2 },
  )

/** Slippery deck: same as `deck`, with low grip. */
export function iceDeck(
  id: string,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  top = 0,
  friction = 0.15,
): Platform {
  return { ...deck(id, "path", PALETTE.ice, x0, x1, z0, z1, top), friction }
}

/**
 * Pendulum hammer hanging over (x, z) and swinging across the lane (along X
 * by default). The ball's lowest point sits just above a deck at `top`, so a
 * runner cannot jump over it — you time your run instead.
 */
export const pendulum = (
  id: string,
  x: number,
  z: number,
  options: {
    readonly top?: number
    readonly length?: number
    readonly bobRadius?: number
    readonly amplitudeDeg?: number
    readonly periodSec?: number
    readonly phaseSec?: number
    readonly swingYaw?: number
  } = {},
): PendulumSpec => {
  const top = options.top ?? 0
  const length = options.length ?? 5.4
  const bobRadius = options.bobRadius ?? 1
  return {
    kind: "pendulum",
    id: asObstacleId(id),
    pivot: { x, y: top + 0.05 + bobRadius + length, z },
    length,
    bobRadius,
    swingYaw: options.swingYaw ?? 0,
    amplitudeDeg: options.amplitudeDeg ?? 58,
    periodSec: options.periodSec ?? 3.2,
    phaseSec: options.phaseSec ?? 0,
    knockbackSpeed: 11,
    knockbackLift: 5.2,
    color: PALETTE.pendulum,
  }
}

/**
 * Bounce pad covering [x0,x1] x [z0,z1]. Its surface sits only 6 cm above the
 * deck at `top`: anything taller is a wall the runner snags on, not a pad.
 */
export const bouncePad = (
  id: string,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  options: { readonly top?: number; readonly launchSpeed?: number; readonly boost?: Vec3 } = {},
): BouncePadSpec => {
  const top = options.top ?? 0
  const halfHeight = 0.15
  const lip = 0.06
  return {
    kind: "bouncePad",
    id: asObstacleId(id),
    box: box(
      { x: (x0 + x1) / 2, y: top + lip - halfHeight, z: (z0 + z1) / 2 },
      { x: (x1 - x0) / 2, y: halfHeight, z: (z1 - z0) / 2 },
    ),
    launchSpeed: options.launchSpeed ?? 15,
    boost: options.boost ?? { x: 0, y: 0, z: 4.5 },
    color: PALETTE.pad,
  }
}

/**
 * A grid of falling tiles filling [x0,x1] x [z0,z1] with `size`-metre squares,
 * their tops at `top`. Ids are `${prefix}-${row}-${column}`.
 */
export function tileGrid(
  prefix: string,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  options: {
    readonly size?: number
    readonly top?: number
    readonly colors?: readonly string[]
  } = {},
): FallingTileSpec[] {
  const size = options.size ?? 1.5
  const top = options.top ?? 0
  const colors = options.colors ?? [PALETTE.tile, PALETTE.tileAlt]
  const columns = Math.round((x1 - x0) / size)
  const rows = Math.round((z1 - z0) / size)
  const tiles: FallingTileSpec[] = []
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      tiles.push({
        kind: "fallingTile",
        id: asObstacleId(`${prefix}-${row}-${column}`),
        box: box(
          {
            x: x0 + (column + 0.5) * size,
            y: top - DECK_HALF_THICKNESS,
            z: z0 + (row + 0.5) * size,
          },
          { x: size / 2, y: DECK_HALF_THICKNESS, z: size / 2 },
        ),
        color: colors[(row + column) % colors.length] ?? PALETTE.tile,
      })
    }
  }
  return tiles
}
