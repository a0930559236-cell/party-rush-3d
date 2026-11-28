/**
 * Course 3 (the final): 霓虹夜城 (Neon City), 規劃書 4.1.
 *
 * Theme: the floor will not wait for you. Falling tiles punish standing still,
 * two bounce pads climb to the rooftops, fast sweepers and pendulums guard the
 * lanes. Layout runs along +Z and climbs from street level (0) to the roof (4):
 *
 *   start → fast sweepers → rest → tile field → rest →
 *   pad → mezzanine (2 m, pendulum) → pad → rooftop rest (4 m) →
 *   pendulum lane + fast sweeper → rest → rooftop tiles under a sweeper → finish
 */

import {
  bouncePad,
  box,
  checkpointBox,
  deck,
  pendulum,
  sweeper,
  tileGrid,
} from "../course-builders"
import { PALETTE } from "../course-palette"
import type { Checkpoint, CourseDefinition, ObstacleSpec, Platform, Vec3 } from "../types"
import { asCheckpointIndex, asObstacleId } from "../types"

const MEZZANINE = 2
const ROOF = 4
const TILE_COLORS = [PALETTE.neonTile, PALETTE.neonTileAlt] as const

const platforms: readonly Platform[] = [
  deck("nc-start", "start", PALETTE.nightDeck, -6.5, 6.5, -9, 6),

  // 1. Fast sweepers on a wide street.
  deck("nc-street", "path", PALETTE.nightDeckAlt, -5.2, 5.2, 6, 26),
  deck("nc-cp1", "path", PALETTE.nightRest, -5.2, 5.2, 26, 31),

  // 2. Tile field at street level (the tiles themselves are obstacles).
  deck("nc-cp2", "path", PALETTE.nightRest, -5, 5, 52, 57),

  // 3. Pad up to the mezzanine, pad again up to the roof.
  deck("nc-runup", "path", PALETTE.nightDeckAlt, -4, 4, 57, 64),
  deck("nc-mezzanine", "path", PALETTE.nightDeck, -4, 4, 69, 80, MEZZANINE),
  deck("nc-cp3", "path", PALETTE.nightRest, -4.5, 4.5, 85, 92, ROOF),

  // 4. Rooftop lane: two pendulums and a fast sweeper.
  deck("nc-roof-lane", "bridge", PALETTE.nightDeckAlt, -4.5, 4.5, 92, 114, ROOF),
  deck("nc-cp4", "path", PALETTE.nightRest, -4.5, 4.5, 114, 119, ROOF),

  // 5. Rooftop tiles under a sweeper, then the finish.
  deck("nc-finish", "finish", PALETTE.finish, -6, 6, 137, 149, ROOF),
]

const obstacles: readonly ObstacleSpec[] = [
  sweeper("nc-sweep-1", { x: 0, y: 0.9, z: 12 }, 5.4, 165, 0, 8.5),
  sweeper("nc-sweep-2", { x: 0, y: 0.9, z: 20 }, 5.4, -185, 90, 8.5),

  ...tileGrid("nc-tiles-a", -4.5, 4.5, 31, 52, { colors: TILE_COLORS }),

  bouncePad("nc-pad-1", -2, 2, 61, 64),
  pendulum("nc-pend-mezz", 0, 74, { top: MEZZANINE, phaseSec: 0.8 }),
  bouncePad("nc-pad-2", -2, 2, 77, 80, { top: MEZZANINE }),

  pendulum("nc-pend-1", 0, 97, { top: ROOF, phaseSec: 0 }),
  pendulum("nc-pend-2", 0, 103.5, { top: ROOF, phaseSec: 1.3, periodSec: 2.8 }),
  sweeper("nc-sweep-3", { x: 0, y: ROOF + 0.9, z: 110 }, 4.4, 170, 30, 8.5),

  ...tileGrid("nc-tiles-b", -4.5, 4.5, 119, 137, { top: ROOF, colors: TILE_COLORS }),
  sweeper("nc-sweep-4", { x: 0, y: ROOF + 0.9, z: 128 }, 4.4, -150, 0, 8),
]

const checkpoint = (
  index: number,
  id: string,
  respawn: Vec3,
  trigger: ReturnType<typeof checkpointBox>,
  label: string,
): Checkpoint => ({
  index: asCheckpointIndex(index),
  id: asObstacleId(id),
  respawn,
  trigger,
  label,
})

const checkpoints: readonly Checkpoint[] = [
  checkpoint(0, "nc-cp-start", { x: 0, y: 1.1, z: -4 }, checkpointBox(-6.5, 6.5, -9, 6), "起點"),
  checkpoint(1, "nc-cp-1", { x: 0, y: 1.1, z: 28.5 }, checkpointBox(-5.2, 5.2, 26, 31), "橫桿通過"),
  checkpoint(2, "nc-cp-2", { x: 0, y: 1.1, z: 54.5 }, checkpointBox(-5, 5, 52, 57), "地板通過"),
  checkpoint(
    3,
    "nc-cp-3",
    { x: 0, y: ROOF + 1.1, z: 88.5 },
    checkpointBox(-4.5, 4.5, 85, 92, ROOF),
    "登上屋頂",
  ),
  checkpoint(
    4,
    "nc-cp-4",
    { x: 0, y: ROOF + 1.1, z: 116.5 },
    checkpointBox(-4.5, 4.5, 114, 119, ROOF),
    "屋頂通過",
  ),
]

const waypoints: readonly Vec3[] = [
  { x: 0, y: 0, z: 2 },
  { x: 0, y: 0, z: 9 },
  { x: 0, y: 0, z: 16 },
  { x: 0, y: 0, z: 23 },
  { x: 0, y: 0, z: 28.5 },
  { x: 0, y: 0, z: 36 },
  { x: 0, y: 0, z: 43 },
  { x: 0, y: 0, z: 50 },
  { x: 0, y: 0, z: 54.5 },
  { x: 0, y: 0, z: 62.5 },
  { x: 0, y: MEZZANINE, z: 72 },
  { x: 0, y: MEZZANINE, z: 78.5 },
  { x: 0, y: ROOF, z: 88.5 },
  { x: 0, y: ROOF, z: 95 },
  { x: 0, y: ROOF, z: 101 },
  { x: 0, y: ROOF, z: 107 },
  { x: 0, y: ROOF, z: 112 },
  { x: 0, y: ROOF, z: 116.5 },
  { x: 0, y: ROOF, z: 123 },
  { x: 0, y: ROOF, z: 130 },
  { x: 0, y: ROOF, z: 136 },
  { x: 0, y: ROOF, z: 141 },
  { x: 0, y: ROOF, z: 146 },
]

export const NEON_CITY: CourseDefinition = {
  id: "neon-city",
  name: "霓虹夜城",
  spawn: { x: 0, y: 1.1, z: -4 },
  spawnYaw: 0,
  platforms,
  obstacles,
  checkpoints,
  finish: box({ x: 0, y: ROOF + 1.4, z: 143.5 }, { x: 4.5, y: 2.4, z: 5.5 }),
  killY: -14,
  waypoints,
}
