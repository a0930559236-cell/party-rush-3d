/**
 * Core shared vocabulary for Wobble Rush 3D.
 *
 * Everything in `src/shared` is pure, DOM-free and Workers-safe so the same
 * simulation runs in the browser, in the Durable Object and in `bun test`.
 */

declare const brand: unique symbol

/** Nominal type helper. `Brand<string, "PlayerId">` is not assignable from `string`. */
export type Brand<T, B extends string> = T & { readonly [brand]: B }

export type PlayerId = Brand<string, "PlayerId">
export type RoomCode = Brand<string, "RoomCode">
export type ObstacleId = Brand<string, "ObstacleId">
export type CheckpointIndex = Brand<number, "CheckpointIndex">

/**
 * Brand constructors.
 *
 * These four functions are the ONLY place a type assertion is allowed in this
 * codebase: a nominal type cannot be produced without one, and confining the
 * assertion here is exactly what buys nominal safety everywhere else. Every
 * other module must go through these instead of casting.
 */
export const asPlayerId = (value: string): PlayerId => value as PlayerId
export const asRoomCode = (value: string): RoomCode => value as RoomCode
export const asObstacleId = (value: string): ObstacleId => value as ObstacleId
export const asCheckpointIndex = (value: number): CheckpointIndex => value as CheckpointIndex

/** Exhaustiveness guard for discriminated unions. */
export function assertNever(value: never, context: string): never {
  throw new UnreachableVariantError(context, value)
}

export class UnreachableVariantError extends Error {
  readonly context: string
  readonly value: unknown
  constructor(context: string, value: unknown) {
    super(`Unreachable variant in ${context}: ${JSON.stringify(value)}`)
    this.name = "UnreachableVariantError"
    this.context = context
    this.value = value
  }
}

/* ------------------------------------------------------------------ *
 * Vectors — plain data, no Three.js dependency.
 * ------------------------------------------------------------------ */

export type Vec3 = { readonly x: number; readonly y: number; readonly z: number }
/** Mutable scratch vector. Only simulation internals may hold one. */
export type MutVec3 = { x: number; y: number; z: number }

export const vec3 = (x: number, y: number, z: number): Vec3 => ({ x, y, z })
export const ZERO_VEC3: Vec3 = { x: 0, y: 0, z: 0 }

/* ------------------------------------------------------------------ *
 * Colliders
 * ------------------------------------------------------------------ */

/** Axis-aligned-in-local-space box, rotated by `yaw` radians around +Y. */
export type BoxCollider = {
  readonly center: Vec3
  readonly halfExtents: Vec3
  /** Rotation around the Y axis, radians. 0 for axis-aligned boxes. */
  readonly yaw: number
}

export type SphereCollider = {
  readonly center: Vec3
  readonly radius: number
}

/* ------------------------------------------------------------------ *
 * Course description — authored data, consumed by sim + renderer.
 * ------------------------------------------------------------------ */

export const PLATFORM_KINDS = ["start", "path", "bridge", "ramp", "finish", "decor"] as const
export type PlatformKind = (typeof PLATFORM_KINDS)[number]

export type Platform = {
  readonly id: ObstacleId
  readonly kind: PlatformKind
  readonly box: BoxCollider
  /** Palette token from DESIGN.md, resolved by the renderer. */
  readonly color: string
  /** Grip multiplier for steering and braking; 1 = normal, ice ≈ 0.15. */
  readonly friction?: number
}

/** Rotating sweeper bar: an arm revolving around a vertical pivot. */
export type SweeperSpec = {
  readonly kind: "sweeper"
  readonly id: ObstacleId
  /** Pivot position; the arm sweeps in the XZ plane at `pivot.y`. */
  readonly pivot: Vec3
  readonly armLength: number
  readonly armHalfThickness: number
  readonly armHalfHeight: number
  /** Degrees per second. Negative reverses the sweep direction. */
  readonly angularVelocityDeg: number
  /** Starting angle in degrees, so neighbouring sweepers can be de-synced. */
  readonly phaseDeg: number
  /** Horizontal speed imparted to a struck player, m/s. */
  readonly knockbackSpeed: number
  /** Vertical speed imparted to a struck player, m/s. */
  readonly knockbackLift: number
  readonly color: string
}

/** Platform shuttling between two points with a dwell at each end. */
export type MoverSpec = {
  readonly kind: "mover"
  readonly id: ObstacleId
  readonly from: Vec3
  readonly to: Vec3
  readonly halfExtents: Vec3
  /** Seconds for one one-way traversal (excluding dwell). */
  readonly travelSec: number
  /** Seconds paused at each endpoint. */
  readonly dwellSec: number
  /** Phase offset in seconds within the full cycle. */
  readonly phaseSec: number
  readonly color: string
}

/** Static dome that pops the player away on contact. */
export type BumperSpec = {
  readonly kind: "bumper"
  readonly id: ObstacleId
  readonly center: Vec3
  readonly radius: number
  /** Horizontal speed imparted on contact, m/s. */
  readonly impulseSpeed: number
  /** Vertical speed imparted on contact, m/s. */
  readonly impulseLift: number
  /** Bob amplitude in metres for the idle animation (visual + collider). */
  readonly bobAmplitude: number
  readonly bobPeriodSec: number
  readonly color: string
}

/**
 * Pendulum hammer: a heavy ball on a rod, swinging in a vertical plane.
 * Slowest at the top of each swing — that is the moment to run through.
 */
export type PendulumSpec = {
  readonly kind: "pendulum"
  readonly id: ObstacleId
  /** Hinge point at the top of the rod. */
  readonly pivot: Vec3
  /** Hinge to ball centre, m. */
  readonly length: number
  readonly bobRadius: number
  /**
   * Direction of the swing plane, radians. The ball swings along
   * (cos(swingYaw), 0, -sin(swingYaw)) — the same convention as box yaw.
   */
  readonly swingYaw: number
  readonly amplitudeDeg: number
  readonly periodSec: number
  readonly phaseSec: number
  readonly knockbackSpeed: number
  readonly knockbackLift: number
  readonly color: string
}

/** Springy pad: standing on it launches the runner to a fixed height. */
export type BouncePadSpec = {
  readonly kind: "bouncePad"
  readonly id: ObstacleId
  readonly box: BoxCollider
  /** Upward speed at launch, m/s. */
  readonly launchSpeed: number
  /** Minimum horizontal velocity at launch, m/s: speed along this direction is raised to at least its length (zero for a straight-up pad). */
  readonly boost: Vec3
  readonly color: string
}

/**
 * Floor tile that drops away shortly after anyone steps on it, then comes
 * back. Its state lives outside the course (see falling-tiles.ts).
 */
export type FallingTileSpec = {
  readonly kind: "fallingTile"
  readonly id: ObstacleId
  readonly box: BoxCollider
  readonly color: string
}

export type ObstacleSpec =
  | SweeperSpec
  | MoverSpec
  | BumperSpec
  | PendulumSpec
  | BouncePadSpec
  | FallingTileSpec

export type Checkpoint = {
  readonly index: CheckpointIndex
  readonly id: ObstacleId
  /** Where the player is placed when respawning here. */
  readonly respawn: Vec3
  /** Volume that captures the checkpoint when the player overlaps it. */
  readonly trigger: BoxCollider
  readonly label: string
}

export type CourseDefinition = {
  readonly id: string
  readonly name: string
  readonly spawn: Vec3
  /** Facing angle at spawn, radians (0 = +Z). */
  readonly spawnYaw: number
  readonly platforms: readonly Platform[]
  readonly obstacles: readonly ObstacleSpec[]
  readonly checkpoints: readonly Checkpoint[]
  readonly finish: BoxCollider
  /** Below this Y the runner has fallen off the course. */
  readonly killY: number
  /** Ordered path hints used by NPC navigation. */
  readonly waypoints: readonly Vec3[]
}

/* ------------------------------------------------------------------ *
 * Player simulation
 * ------------------------------------------------------------------ */

export type PlayerInput = {
  /** -1 back .. +1 forward, already clamped. */
  readonly forward: number
  /**
   * -1 left .. +1 right, already clamped. Positive is the CAMERA'S right-hand
   * side — what the player sees as right when pressing D — which for a camera
   * looking along (sin yaw, 0, cos yaw) is the axis (-cos yaw, 0, sin yaw).
   */
  readonly strafe: number
  /** True while the jump key is held (enables variable jump height). */
  readonly jumpHeld: boolean
  /** True only on the frame the jump key went down. */
  readonly jumpPressed: boolean
  /** True only on the frame the dive key went down. */
  readonly divePressed: boolean
  /** Camera yaw in radians; movement is camera-relative. */
  readonly cameraYaw: number
}

export const NEUTRAL_INPUT: PlayerInput = {
  forward: 0,
  strafe: 0,
  jumpHeld: false,
  jumpPressed: false,
  divePressed: false,
  cameraYaw: 0,
}

export const RUNNER_STATES = ["idle", "run", "air", "dive", "stumble"] as const
export type RunnerState = (typeof RUNNER_STATES)[number]

/**
 * Full mutable simulation state for one runner.
 * Mutable by design: the fixed-step integrator writes it in place every tick.
 */
export type RunnerSim = {
  position: MutVec3
  velocity: MutVec3
  /** Facing angle in radians, smoothed towards the movement direction. */
  yaw: number
  grounded: boolean
  /** Seconds since the runner last left the ground (coyote-time source). */
  timeSinceGrounded: number
  /** Seconds remaining in which a buffered jump will fire on landing. */
  jumpBuffer: number
  /** Seconds remaining of the current dive. */
  diveTimer: number
  /** Seconds until diving is allowed again. */
  diveCooldown: number
  /** Seconds remaining of the knockback stumble (input is ignored). */
  stumbleTimer: number
  /** True while a jump is rising and the key is still held. */
  jumpRising: boolean
  state: RunnerState
  checkpoint: CheckpointIndex
  /** Ground platform velocity applied this tick (moving-platform carry). */
  carry: MutVec3
  /**
   * Obstacle whose impulse most recently fired, with the remaining lockout in
   * seconds. One physical collision must produce one impulse and one event,
   * however many ticks the overlap lasts.
   */
  lastContactId: string | null
  contactLockout: number
  /** Grip of the surface stood on last tick (1 = normal, ice ≈ 0.15). */
  surfaceFriction: number
  /**
   * True from a bounce-pad launch until touchdown: full-height rise whatever the
   * jump key does, and the launch speed is kept (steering only turns it).
   */
  launched: boolean
}

/** Side effects produced by one simulation tick, consumed by FX/audio/HUD. */
export type SimEvent =
  | { readonly kind: "jump"; readonly position: Vec3 }
  | { readonly kind: "land"; readonly position: Vec3; readonly impactSpeed: number }
  | { readonly kind: "dive"; readonly position: Vec3 }
  | {
      readonly kind: "hit"
      readonly position: Vec3
      readonly obstacle: ObstacleId
      /** Speed the obstacle imparted, m/s — lets a graze read softer than a slam. */
      readonly impactSpeed: number
    }
  | {
      readonly kind: "bounce"
      readonly position: Vec3
      readonly obstacle: ObstacleId
      readonly impactSpeed: number
    }
  | { readonly kind: "checkpoint"; readonly position: Vec3; readonly index: CheckpointIndex }
  | { readonly kind: "respawn"; readonly position: Vec3 }
  | { readonly kind: "finish"; readonly position: Vec3 }

/* ------------------------------------------------------------------ *
 * World query — the seam between the player controller (lane A) and
 * course/obstacle collision (lane B).
 * ------------------------------------------------------------------ */

export const CONTACT_KINDS = ["sweeper", "bumper", "pendulum", "pad"] as const
export type ContactKind = (typeof CONTACT_KINDS)[number]

/**
 * One obstacle contact detected during a tick.
 *
 * The world reports what the geometry did; it does NOT decide how the runner
 * reacts. Previously the resolver overwrote velocity and emitted an event on
 * every overlapping frame, so a single sweeper pass fired up to six hits — six
 * sounds, six particle bursts, six camera shakes — and pinned the runner to the
 * arm for over a second. Separating detection from response lets the runner
 * apply one impulse per collision and keep its own momentum.
 */
export type ContactImpulse = {
  readonly kind: ContactKind
  readonly obstacle: ObstacleId
  /** Unit horizontal direction to push the runner. */
  readonly direction: Vec3
  /** Horizontal speed the obstacle imparts, m/s. */
  readonly speed: number
  /** Vertical speed the obstacle imparts, m/s. */
  readonly lift: number
  /** Where the contact happened, for effects. */
  readonly point: Vec3
  /** Penetration depth this tick — a graze is shallow, a slam is deep. */
  readonly depth: number
}

export type ContactResult = {
  /** Corrected position after depenetration. */
  readonly position: Vec3
  /** Velocity after collision response (e.g. zeroed into a wall). */
  readonly velocity: Vec3
  readonly grounded: boolean
  /** Velocity of the surface the runner stands on (moving platform carry). */
  readonly carry: Vec3
  /** Grip of the ground stood on (1 when airborne or on a normal surface). */
  readonly friction: number
  /** Obstacle contacts detected this tick. The runner decides how to apply them. */
  readonly impulses: readonly ContactImpulse[]
}

/**
 * A snapshot of the collidable world at one instant.
 * `resolve` moves a sphere of `radius` from `previous` to `desired`,
 * returning the corrected transform plus contact events.
 */
export type WorldSnapshot = {
  readonly timeSec: number
  resolve(previous: Vec3, desired: Vec3, velocity: Vec3, radius: number): ContactResult
  /** Checkpoint captured at this position, if any. */
  checkpointAt(position: Vec3, radius: number): Checkpoint | null
  /** True when the sphere overlaps the finish volume. */
  isFinished(position: Vec3, radius: number): boolean
  /** True when the runner has fallen below the course kill plane. */
  hasFallen(position: Vec3): boolean
  /**
   * Height of the highest walkable surface at (x, z) that sits at or below
   * `fromY`, or null when nothing supports that column. Used to look ahead for
   * gaps — `hasFallen` only answers "already fell", never "about to".
   */
  supportHeightAt(x: number, z: number, fromY: number): number | null
  /** The falling tile a runner at `position` is standing on, if any. */
  fallingTileUnder(position: Vec3, radius: number): ObstacleId | null
}
