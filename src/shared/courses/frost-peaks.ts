/**
 * Course 2: 冰晶雪嶺 (Frost Peaks), 規劃書 4.1.
 *
 * Theme: ice. The floor betrays you — on ice you have to start turning early —
 * and the pendulums are what throws you onto it. Layout runs along +Z:
 *
 *   start → pendulum lane → rest → ice field with a dog-leg → rest →
 *   hop chain with sliding ferries → rest → pendulum bridge → rest →
 *   ice rink with a sweeper → toy steps → finish
 *
 * Same fairness rules as the first course: every knock-down section ends on a
 * rest pad with a checkpoint, and every gap is a single clean jump.
 */

import { box, checkpointBox, deck, iceDeck, pendulum, sweeper } from "../course-builders"
import { PALETTE } from "../course-palette"
import type {
  Checkpoint,
  CourseDefinition,
  MoverSpec,
  ObstacleSpec,
  Platform,
  Vec3,
} from "../types"
import { asCheckpointIndex, asObstacleId } from "../types"

/** A ferry sliding across a 3.2 m gap along X (0.1 m clearance each side). */
const ferry = (id: string, z: number, phaseSec: number, travelSec = 3.2): MoverSpec => ({
  kind: "mover",
  id: asObstacleId(id),
  from: { x: -7, y: -0.35, z },
  to: { x: 13, y: -0.35, z },
  halfExtents: { x: 2.4, y: 0.35, z: 1.5 },
  travelSec,
  dwellSec: 0.7,
  phaseSec,
  color: PALETTE.frostMover,
})

const platforms: readonly Platform[] = [
  deck("fp-start", "start", PALETTE.snow, -6.5, 6.5, -9, 6),

  // 1. Pendulum lane: two hammers on solid snow — learn their rhythm first.
  deck("fp-pend-lane", "path", PALETTE.snowAlt, -5.2, 5.2, 6, 28),
  deck("fp-cp1", "path", PALETTE.glacierRest, -5.2, 5.2, 28, 33),

  // 2. Ice field with a dog-leg: the left half ends at z 47, so a runner who
  //    keeps going straight on the left slides off. Turn early.
  iceDeck("fp-ice-1", -5.2, 5.2, 33, 47),
  iceDeck("fp-ice-2", -0.8, 6.8, 47, 58),
  deck("fp-cp2", "path", PALETTE.glacierRest, -0.8, 6.8, 58, 63),

  // 3. Hop chain: three snow islands, 3.2 m gaps, ferries sliding through.
  deck("fp-isle-1", "path", PALETTE.snow, -0.2, 6.2, 66.2, 70.6),
  deck("fp-isle-2", "path", PALETTE.snow, -0.2, 6.2, 73.8, 78.2),
  deck("fp-isle-3", "path", PALETTE.snow, -0.2, 6.2, 81.4, 85.8),
  deck("fp-cp3", "path", PALETTE.glacierRest, -0.8, 6.8, 89, 94),

  // 4. Pendulum bridge: 6 m wide, three hammers that sweep all of it and
  //    can throw you off the side.
  deck("fp-bridge", "bridge", PALETTE.snowAlt, 0, 6, 94, 118),
  deck("fp-cp4", "path", PALETTE.glacierRest, -1, 7, 118, 123),

  // 5. Ice rink with one slow sweeper, then toy steps up to the finish.
  iceDeck("fp-rink", -2.5, 8.5, 123, 133),
  deck("fp-step-1", "ramp", PALETTE.snowAlt, 0, 6, 133, 133.9, 0.15),
  deck("fp-step-2", "ramp", PALETTE.snowAlt, 0, 6, 133.9, 134.8, 0.3),
  deck("fp-step-3", "ramp", PALETTE.snowAlt, 0, 6, 134.8, 135.7, 0.45),
  deck("fp-step-4", "ramp", PALETTE.snowAlt, 0, 6, 135.7, 136.6, 0.6),
  deck("fp-step-5", "ramp", PALETTE.snowAlt, 0, 6, 136.6, 137.5, 0.75),
  deck("fp-step-6", "ramp", PALETTE.snowAlt, 0, 6, 137.5, 138.4, 0.9),
  deck("fp-step-7", "ramp", PALETTE.snowAlt, 0, 6, 138.4, 139.3, 1.05),
  deck("fp-step-8", "ramp", PALETTE.snowAlt, 0, 6, 139.3, 140.2, 1.2),
  deck("fp-finish", "finish", PALETTE.finish, -1.5, 7.5, 140.2, 152, 1.2),
]

const obstacles: readonly ObstacleSpec[] = [
  pendulum("fp-pend-1", 0, 12, { phaseSec: 0 }),
  pendulum("fp-pend-2", 0, 21, { phaseSec: 1.6 }),

  ferry("fp-ferry-1", 64.6, 0),
  ferry("fp-ferry-2", 72.2, 1.4, 2.9),
  ferry("fp-ferry-3", 79.8, 0.6, 3.4),
  ferry("fp-ferry-4", 87.4, 2.1, 3),

  pendulum("fp-pend-3", 3, 100, { phaseSec: 0.4 }),
  pendulum("fp-pend-4", 3, 107, { phaseSec: 2, periodSec: 2.8 }),
  pendulum("fp-pend-5", 3, 114, { phaseSec: 1.2 }),

  sweeper("fp-sweep-rink", { x: 3, y: 0.9, z: 128 }, 4.6, 80, 40, 6),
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
  checkpoint(0, "fp-cp-start", { x: 0, y: 1.1, z: -4 }, checkpointBox(-6.5, 6.5, -9, 6), "起點"),
  checkpoint(1, "fp-cp-1", { x: 0, y: 1.1, z: 30.5 }, checkpointBox(-5.2, 5.2, 28, 33), "擺錘通過"),
  checkpoint(2, "fp-cp-2", { x: 3, y: 1.1, z: 60.5 }, checkpointBox(-0.8, 6.8, 58, 63), "冰面通過"),
  checkpoint(3, "fp-cp-3", { x: 3, y: 1.1, z: 91.5 }, checkpointBox(-0.8, 6.8, 89, 94), "浮冰通過"),
  checkpoint(
    4,
    "fp-cp-4",
    { x: 3, y: 1.1, z: 120.5 },
    checkpointBox(-1, 7, 118, 123),
    "擺錘橋通過",
  ),
]

/** NPC route: the centre line, bending early into the dog-leg. */
const waypoints: readonly Vec3[] = [
  { x: 0, y: 0, z: 2 },
  { x: 0, y: 0, z: 9 },
  { x: 0, y: 0, z: 17 },
  { x: 0, y: 0, z: 25 },
  { x: 0, y: 0, z: 30.5 },
  { x: 0.5, y: 0, z: 37 },
  { x: 2.6, y: 0, z: 43 },
  { x: 3, y: 0, z: 50 },
  { x: 3, y: 0, z: 56 },
  { x: 3, y: 0, z: 60.5 },
  { x: 3, y: 0, z: 68.4 },
  { x: 3, y: 0, z: 76 },
  { x: 3, y: 0, z: 83.6 },
  { x: 3, y: 0, z: 91.5 },
  { x: 3, y: 0, z: 97 },
  { x: 3, y: 0, z: 103.5 },
  { x: 3, y: 0, z: 110.5 },
  { x: 3, y: 0, z: 116 },
  { x: 3, y: 0, z: 120.5 },
  { x: 3, y: 0, z: 125.5 },
  { x: 3, y: 0, z: 131 },
  { x: 3, y: 0.6, z: 136 },
  { x: 3, y: 1.2, z: 142 },
  { x: 3, y: 1.2, z: 148 },
]

export const FROST_PEAKS: CourseDefinition = {
  id: "frost-peaks",
  name: "冰晶雪嶺",
  spawn: { x: 0, y: 1.1, z: -4 },
  spawnYaw: 0,
  platforms,
  obstacles,
  checkpoints,
  finish: box({ x: 3, y: 2.6, z: 146.5 }, { x: 4.5, y: 2.4, z: 5.5 }),
  killY: -14,
  waypoints,
}
