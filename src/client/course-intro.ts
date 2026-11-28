/**
 * Course intro (規劃書 4.1, 8 P3): before the countdown the camera flies the
 * route backwards, from above the finish down to the start line, so the
 * audience sees the whole course once. Any key or tap skips it.
 *
 * The flight is a pure function of elapsed time: a point slides back along the
 * waypoint polyline, the camera rides beside and above it and looks at it.
 */

import * as THREE from "three"
import type { CourseDefinition, Vec3 } from "../shared/types"

export const INTRO_SEC = 4.2

type Pose = { readonly position: THREE.Vector3; readonly target: THREE.Vector3 }

const smooth = (t: number): number => t * t * (3 - 2 * t)

export class CourseIntro {
  private readonly points: readonly Vec3[]
  private readonly lengths: readonly number[]
  private readonly total: number
  private readonly position = new THREE.Vector3()
  private readonly target = new THREE.Vector3()
  private elapsed = 0
  private done = false

  constructor(course: CourseDefinition) {
    this.points = [course.spawn, ...course.waypoints]
    const lengths = [0]
    for (let index = 1; index < this.points.length; index += 1) {
      const a = this.points[index - 1]
      const b = this.points[index]
      const step = a === undefined || b === undefined ? 0 : Math.hypot(b.x - a.x, b.z - a.z)
      lengths.push((lengths[index - 1] ?? 0) + step)
    }
    this.lengths = lengths
    this.total = lengths[lengths.length - 1] ?? 0
  }

  get finished(): boolean {
    return this.done
  }

  skip(): void {
    this.done = true
  }

  /** Advance and return where the camera should be, or null once finished. */
  advance(dt: number): Pose | null {
    if (this.done) return null
    this.elapsed += dt
    const u = Math.min(1, this.elapsed / INTRO_SEC)
    if (u >= 1) this.done = true
    const eased = smooth(u)
    // From the finish back to the start.
    const here = this.pointAt(this.total * (1 - eased))
    const ahead = this.pointAt(Math.min(this.total, this.total * (1 - eased) + 8))
    const height = 5 + 14 * (1 - eased)
    const side = 9 * (1 - eased) + 2
    this.position.set(here.x + side, here.y + height, here.z - 10 - 6 * eased)
    this.target.set(ahead.x, ahead.y + 1, ahead.z)
    return { position: this.position, target: this.target }
  }

  private pointAt(distance: number): Vec3 {
    for (let index = 1; index < this.points.length; index += 1) {
      const end = this.lengths[index] ?? 0
      if (distance <= end || index === this.points.length - 1) {
        const start = this.lengths[index - 1] ?? 0
        const a = this.points[index - 1]
        const b = this.points[index]
        if (a === undefined || b === undefined) break
        const f = end > start ? Math.min(1, Math.max(0, (distance - start) / (end - start))) : 0
        return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f }
      }
    }
    return this.points[0] ?? { x: 0, y: 0, z: 0 }
  }
}
