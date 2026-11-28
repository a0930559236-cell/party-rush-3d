/**
 * The course catalog: every course the game can load.
 */

import { FROST_PEAKS } from "./courses/frost-peaks"
import { NEON_CITY } from "./courses/neon-city"
import { TEST_YARD } from "./courses/test-yard"
import { SUNRISE_SCRAMBLE } from "./sunrise-scramble"
import type { CourseDefinition } from "./types"

/** Every course the game can load, in difficulty order (also the elimination rounds). */
export const COURSES: readonly CourseDefinition[] = [SUNRISE_SCRAMBLE, FROST_PEAKS, NEON_CITY]

/** Development-only courses, listed on the course screen with ?dev=1. */
export const DEV_COURSES: readonly CourseDefinition[] = [TEST_YARD]
