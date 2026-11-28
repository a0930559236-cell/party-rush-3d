/**
 * 障礙測試場 — a short course that exercises every P2 obstacle in a row:
 * pendulums, ice, a bounce pad over a gap and a field of falling tiles.
 * Only listed with ?dev=1; the real courses (P3) reuse these pieces.
 */

import {
  bouncePad,
  box,
  checkpointBox,
  deck,
  iceDeck,
  pendulum,
  tileGrid,
} from "../course-builders"
import { PALETTE } from "../course-palette"
import type { Checkpoint, CourseDefinition, ObstacleSpec, Platform, Vec3 } from "../types"
import { asCheckpointIndex, asObstacleId } from "../types"

const HIGH = 2

const platforms: readonly Platform[] = [
  deck("yard-start", "start", PALETTE.deckSun, -6.5, 6.5, -9, 6),
  // Pendulum lane.
  deck("yard-pend", "path", PALETTE.deckAqua, -5.2, 5.2, 6, 30),
  deck("yard-cp1", "path", PALETTE.deckRest, -5.2, 5.2, 30, 35),
  // Ice: wide, then narrowing — brake early or slide off.
  iceDeck("yard-ice-1", -5.2, 5.2, 35, 48),
  iceDeck("yard-ice-2", -3, 3, 48, 58),
  deck("yard-cp2", "path", PALETTE.deckRest, -5.2, 5.2, 58, 63),
  // Bounce pad up onto a high deck across a gap.
  deck("yard-run-up", "path", PALETTE.deckAqua, -4, 4, 63, 70.5),
  deck("yard-high", "path", PALETTE.deckRest, -4, 4, 75.5, 86, HIGH),
  // Falling tiles (obstacles below) sit between the high deck and the finish.
  deck("yard-finish", "finish", PALETTE.finish, -6, 6, 110, 122, HIGH),
]

const obstacles: readonly ObstacleSpec[] = [
  pendulum("yard-pend-1", 0, 14, { phaseSec: 0 }),
  pendulum("yard-pend-2", 0, 23, { phaseSec: 1.6 }),
  bouncePad("yard-pad", -2, 2, 67.5, 70.5),
  ...tileGrid("yard-tile", -4.5, 4.5, 86, 110, { top: HIGH }),
]

const checkpoints: readonly Checkpoint[] = [
  {
    index: asCheckpointIndex(0),
    id: asObstacleId("yard-cp-start"),
    respawn: { x: 0, y: 1.1, z: -4 },
    trigger: checkpointBox(-6.5, 6.5, -9, 6),
    label: "起點",
  },
  {
    index: asCheckpointIndex(1),
    id: asObstacleId("yard-cp-1"),
    respawn: { x: 0, y: 1.1, z: 32.5 },
    trigger: checkpointBox(-5.2, 5.2, 30, 35),
    label: "擺錘通過",
  },
  {
    index: asCheckpointIndex(2),
    id: asObstacleId("yard-cp-2"),
    respawn: { x: 0, y: 1.1, z: 60.5 },
    trigger: checkpointBox(-5.2, 5.2, 58, 63),
    label: "冰面通過",
  },
  {
    index: asCheckpointIndex(3),
    id: asObstacleId("yard-cp-3"),
    respawn: { x: 0, y: HIGH + 1.1, z: 81 },
    trigger: checkpointBox(-4, 4, 75.5, 86, HIGH),
    label: "彈跳墊通過",
  },
]

const waypoints: readonly Vec3[] = [
  { x: 0, y: 0, z: 4 },
  { x: 0, y: 0, z: 14 },
  { x: 0, y: 0, z: 23 },
  { x: 0, y: 0, z: 32.5 },
  { x: 0, y: 0, z: 46 },
  { x: 0, y: 0, z: 56 },
  { x: 0, y: 0, z: 60.5 },
  { x: 0, y: 0, z: 69 },
  { x: 0, y: HIGH, z: 81 },
  { x: 0, y: HIGH, z: 92 },
  { x: 0, y: HIGH, z: 100 },
  { x: 0, y: HIGH, z: 108 },
  { x: 0, y: HIGH, z: 116 },
]

export const TEST_YARD: CourseDefinition = {
  id: "test-yard",
  name: "障礙測試場",
  spawn: { x: 0, y: 1.1, z: -4 },
  spawnYaw: 0,
  platforms,
  obstacles,
  checkpoints,
  finish: box({ x: 0, y: HIGH + 2.4, z: 118 }, { x: 6, y: 2.4, z: 4 }),
  killY: -14,
  waypoints,
}
