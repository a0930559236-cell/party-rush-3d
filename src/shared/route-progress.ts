/**
 * How far along the course a runner is, in metres along the route (spawn
 * followed by the waypoints). Used to rank racers who have not finished yet —
 * the live placement and a round that ends before everyone is home.
 *
 * A runner is projected onto the route segment nearest to them in 3D, so a
 * lane that passes under a higher deck still counts on the right segment.
 */

import type { CourseDefinition, Vec3 } from "./types"

type Route = { readonly points: readonly Vec3[]; readonly starts: readonly number[] }

const routes = new WeakMap<CourseDefinition, Route>()

function routeOf(course: CourseDefinition): Route {
  const cached = routes.get(course)
  if (cached !== undefined) return cached
  const points = [course.spawn, ...course.waypoints]
  const starts = [0]
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]
    const b = points[index]
    const length = a === undefined || b === undefined ? 0 : Math.hypot(b.x - a.x, b.z - a.z)
    starts.push((starts[index - 1] ?? 0) + length)
  }
  const route = { points, starts }
  routes.set(course, route)
  return route
}

export const routeLength = (course: CourseDefinition): number => {
  const { starts } = routeOf(course)
  return starts[starts.length - 1] ?? 0
}

export function routeProgress(course: CourseDefinition, position: Vec3): number {
  const { points, starts } = routeOf(course)
  let best = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]
    const b = points[index]
    if (a === undefined || b === undefined) continue
    const dx = b.x - a.x
    const dz = b.z - a.z
    const lengthSq = dx * dx + dz * dz
    const raw = lengthSq === 0 ? 0 : ((position.x - a.x) * dx + (position.z - a.z) * dz) / lengthSq
    const f = Math.min(1, Math.max(0, raw))
    const px = a.x + dx * f
    const py = a.y + (b.y - a.y) * f
    const pz = a.z + dz * f
    const distance = Math.hypot(position.x - px, (position.y - py) * 0.5, position.z - pz)
    if (distance < bestDistance) {
      bestDistance = distance
      best = (starts[index - 1] ?? 0) + Math.sqrt(lengthSq) * f
    }
  }
  return best
}
