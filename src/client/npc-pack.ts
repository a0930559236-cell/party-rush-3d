/**
 * The AI pack: spawning, stepping and rendering NPC racers.
 *
 * NPCs are seeded, so every client in a party simulates an identical pack with zero
 * server cost — the seed arrives in the `welcome` message.
 */

import type * as THREE from "three"
import { RUNNER } from "../shared/constants"
import { npcCosmetics } from "../shared/cosmetics"
import { RUNNER_COLORS } from "../shared/course"
import type { CrowdBody } from "../shared/crowd"
import type { NpcDifficulty, NpcEntrant, NpcRacer } from "../shared/npc"
import { createNpcRacers, createNpcRacersFor, npcInput, updateNpcProgress } from "../shared/npc"
import { createRunner, respawnRunner, stepRunner } from "../shared/player"
import { routeProgress } from "../shared/route-progress"
import type {
  CheckpointIndex,
  CourseDefinition,
  RunnerSim,
  SimEvent,
  Vec3,
  WorldSnapshot,
} from "../shared/types"
import { NEUTRAL_INPUT } from "../shared/types"
import type { FinisherRow } from "./race-results"
import { localFinisherId } from "./race-results"
import type { RunnerLook } from "./runner-view"
import { RunnerView } from "./runner-view"

type NpcEntry = { readonly racer: NpcRacer; readonly sim: RunnerSim; readonly view: RunnerView }

export type NpcStepContext = {
  readonly world: WorldSnapshot
  readonly timeSec: number
  readonly dt: number
  readonly locked: boolean
  readonly raceMs: number
}

/** Staggers the starting grid so runners do not spawn inside each other. */
export function startOffset(spawn: Vec3, index: number): Vec3 {
  return {
    x: spawn.x + ((index % 4) - 1.5) * 1.5,
    y: spawn.y,
    z: spawn.z - Math.floor(index / 4) * 1.6,
  }
}

/** A computer racer's outfit as the renderer wants it. */
export function npcLook(name: string, colorIndex: number): RunnerLook {
  const outfit = npcCosmetics(name, colorIndex)
  return {
    color: RUNNER_COLORS[outfit.color] ?? "#5CC9F5",
    hat: outfit.hat,
    pattern: outfit.pattern,
  }
}

export class NpcPack {
  private readonly scene: THREE.Scene
  private course: CourseDefinition
  private readonly entries: NpcEntry[] = []

  constructor(scene: THREE.Scene, course: CourseDefinition) {
    this.scene = scene
    this.course = course
  }

  /** Switch courses; call spawn() afterwards. */
  setCourse(course: CourseDefinition): void {
    this.dispose()
    this.course = course
  }

  /** Every NPC's simulation state, for world interactions like falling tiles. */
  sims(): readonly RunnerSim[] {
    return this.entries.map((entry) => entry.sim)
  }

  get size(): number {
    return this.entries.length
  }

  /** Bodies for runner-vs-runner separation; NPCs are simulated here, so movable. */
  bodies(): CrowdBody[] {
    return this.entries.map((entry) => ({
      id: entry.racer.id,
      radius: RUNNER.radius,
      position: entry.sim.position,
      velocity: entry.sim.velocity,
      movable: true,
    }))
  }

  progress(): number[] {
    return this.entries.map((entry) => entry.sim.position.z)
  }

  /** A seeded pack (multiplayer and the benchmark use this). */
  spawn(
    seed: number,
    count: number,
    difficulty: NpcDifficulty | readonly NpcDifficulty[] = "normal",
  ): void {
    this.place(createNpcRacers(this.course, seed, count, difficulty))
  }

  /** Known rivals — a tournament keeps the same racers from round to round. */
  spawnEntrants(seed: number, entrants: readonly NpcEntrant[]): void {
    this.place(createNpcRacersFor(this.course, seed, entrants))
  }

  private place(racers: readonly NpcRacer[]): void {
    this.dispose()
    racers.forEach((racer, slot) => {
      const view = new RunnerView(npcLook(racer.name, racer.colorIndex), racer.name)
      this.scene.add(view.group)
      const sim = createRunner(startOffset(this.course.spawn, slot), this.course.spawnYaw)
      this.entries.push({ racer, sim, view })
    })
  }

  /** How many NPCs have crossed the finish line this race. */
  get finishedCount(): number {
    return this.entries.filter((entry) => entry.racer.finishedAtMs !== null).length
  }

  /** Each NPC's finish time and distance along the route, for scoring a round. */
  standings(): readonly {
    readonly id: string
    readonly finishedMs: number | null
    readonly progress: number
  }[] {
    return this.entries.map((entry) => ({
      id: String(entry.racer.id),
      finishedMs: entry.racer.finishedAtMs === null ? null : Math.round(entry.racer.finishedAtMs),
      progress: routeProgress(this.course, entry.sim.position),
    }))
  }

  /** Route distance of every NPC, for the live placement label. */
  routeProgress(): number[] {
    return this.entries.map((entry) => routeProgress(this.course, entry.sim.position))
  }

  /**
   * The NPC a spectator should watch: the leader among those still racing
   * (once everyone is home, the first of the pack). Null for an empty pack.
   */
  leader(): RunnerSim | null {
    let best: NpcEntry | null = null
    let bestProgress = Number.NEGATIVE_INFINITY
    for (const entry of this.entries) {
      if (entry.racer.finishedAtMs !== null) continue
      const progress = routeProgress(this.course, entry.sim.position)
      if (progress > bestProgress) {
        best = entry
        bestProgress = progress
      }
    }
    return (best ?? this.entries[0])?.sim ?? null
  }

  reset(checkpoint: CheckpointIndex): void {
    this.entries.forEach((entry, slot) => {
      respawnRunner(entry.sim, startOffset(this.course.spawn, slot))
      entry.sim.checkpoint = checkpoint
      entry.racer.waypointIndex = 0
      entry.racer.finishedAtMs = null
      entry.racer.holdSec = 0
      entry.racer.reactionTimer = 0
    })
  }

  /** Advances every racer one fixed step. `locked` freezes them during the countdown. */
  step(context: NpcStepContext, onEvents: (events: readonly SimEvent[]) => void): void {
    for (const entry of this.entries) {
      const input = context.locked
        ? NEUTRAL_INPUT
        : npcInput(entry.racer, entry.sim, this.course, context.world, context.timeSec)
      const respawn =
        this.course.checkpoints.find((cp) => cp.index === entry.sim.checkpoint)?.respawn ??
        this.course.spawn
      const events = stepRunner(entry.sim, input, context.world, context.dt, respawn)
      updateNpcProgress(entry.racer, entry.sim, this.course, context.dt)
      if (entry.racer.finishedAtMs === null && events.some((event) => event.kind === "finish")) {
        entry.racer.finishedAtMs = context.raceMs
      }
      onEvents(events)
    }
  }

  /** Hide the pack (the podium ceremony shows its own figures). */
  setVisible(visible: boolean): void {
    for (const entry of this.entries) entry.view.group.visible = visible
  }

  render(dt: number): void {
    for (const entry of this.entries) entry.view.update(entry.sim, dt)
  }

  finishers(startIndex: number): readonly FinisherRow[] {
    return this.entries.map((entry, index) => ({
      id: localFinisherId(startIndex + index),
      name: entry.racer.name,
      timeMs: entry.racer.finishedAtMs === null ? null : Math.round(entry.racer.finishedAtMs),
    }))
  }

  dispose(): void {
    for (const entry of this.entries) {
      this.scene.remove(entry.view.group)
      entry.view.dispose()
    }
    this.entries.length = 0
  }
}
