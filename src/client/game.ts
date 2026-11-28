/**
 * Game — the shell that binds simulation, scene and race state together.
 *
 * The simulation is the same pure code the unit tests exercise: `stepRunner` against a
 * `WorldSnapshot` built from the course. Rendering only ever reads simulation state.
 * The race lifecycle (solo/party starts, restarts, phase reactions) lives in
 * `race-director.ts`; this class is construction, wiring, the fixed-step pump
 * and rendering.
 */

import type * as THREE from "three"
import { RUNNER } from "../shared/constants"
import { COURSES, DEV_COURSES, RUNNER_COLORS, SUNRISE_SCRAMBLE } from "../shared/course"
import { themeFor, themeOrDefault } from "../shared/course-themes"
import { FallingTileClock } from "../shared/falling-tiles"
import type {
  CourseDefinition,
  PlayerId,
  RunnerSim,
  SimEvent,
  WorldSnapshot,
} from "../shared/types"
import { createWorldSnapshot } from "../shared/world"
import { Ambient } from "./ambient"
import { AudioKit } from "./audio"
import { benchRequested, runBench } from "./bench"
import { createOrbit, updateOrbit } from "./camera-math"
import { CameraRig } from "./camera-rig"
import { CourseIntro } from "./course-intro"
import { CourseView } from "./course-view"
import { runCrowdPass } from "./crowd-pass"
import { installDebugApi } from "./debug-api"
import { Effects } from "./effects"
import { FpsMeter } from "./fps-meter"
import { FrameLoop } from "./frame-loop"
import { InputSource } from "./input"
import { LocalRunner } from "./local-runner"
import { NpcPack } from "./npc-pack"
import { PartyLink } from "./party-link"
import type { PartyPorts } from "./party-wiring"
import { partyEvents } from "./party-wiring"
import {
  applyQuality,
  defaultQuality,
  isSoftwareRendererName,
  lowerQuality,
  QUALITY_PRESETS,
  rendererName,
} from "./quality"
import { RaceClock } from "./race-clock"
import { RaceDirector } from "./race-director"
import type { FeedbackPorts } from "./race-feedback"
import { applyEvents } from "./race-feedback"
import { localFinisherId, placementLabel, rankFinishers, recordBest } from "./race-results"
import { RemoteRunners } from "./remote-runners"
import type { SceneKit } from "./scene-kit"
import { createSceneKit } from "./scene-kit"
import { multiplayerEnabled } from "./server-config"
import type { QualityLevel, Settings } from "./storage"
import { loadProfile, loadSettings, saveProfile, saveSettings } from "./storage"
import { Ui } from "./ui"

/** The benchmark measures the full field the plan targets: you plus 7. */
const BENCH_NPC_COUNT = 7
const PARTY_NPC_COUNT = 2

export class Game {
  private readonly ui: Ui
  private readonly kit: SceneKit
  private readonly camera: CameraRig
  private readonly effects = new Effects()
  private readonly audio = new AudioKit()
  private readonly input = new InputSource()
  private course: CourseDefinition = SUNRISE_SCRAMBLE
  private courseView: CourseView
  private ambient: Ambient
  private readonly tiles = new FallingTileClock()
  /** Courses on the select screen; ?dev=1 adds the obstacle test yard. */
  private readonly courses: readonly CourseDefinition[]
  private readonly remotes: RemoteRunners
  private readonly npcs: NpcPack
  private readonly party: PartyLink
  private readonly clock = new RaceClock()
  private readonly runner: LocalRunner
  private readonly director: RaceDirector
  private readonly loop: FrameLoop
  private readonly reducedMotion: boolean
  private readonly fpsMeter = new FpsMeter()
  private readonly fpsFromUrl: boolean
  private readonly coarsePointer: boolean
  private settings: Settings
  /** The preset in effect (an explicit choice, or the automatic one). */
  private quality: QualityLevel
  private paused = false
  /**
   * Shader warm-up in flight. Compiling on first use stalls a frame for tens to
   * hundreds of ms per program on Windows (ANGLE → D3D), which reads as a
   * stutter right after the start and used to trip the auto-quality drop. While
   * this is set a solo countdown waits and the canvas keeps its last frame.
   */
  private warming: Promise<void> | null = null
  /** Fly-over before a solo countdown; the countdown waits while it plays. */
  private intro: CourseIntro | null = null

  private selfId: PlayerId | null = null
  private roomCode: string | null = null
  private orbit = createOrbit(SUNRISE_SCRAMBLE.spawnYaw)

  constructor(root: HTMLElement) {
    this.reducedMotion = globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches
    this.coarsePointer = globalThis.matchMedia("(pointer: coarse)").matches
    this.fpsFromUrl = new URLSearchParams(globalThis.location.search).get("fps") === "1"
    this.settings = loadSettings()
    const dev = new URLSearchParams(globalThis.location.search).get("dev") === "1"
    this.courses = dev ? [...COURSES, ...DEV_COURSES] : COURSES
    this.quality = this.settings.quality ?? defaultQuality(this.coarsePointer)
    this.ui = new Ui(
      root,
      {
        onPlaySolo: (name, colorIndex, courseId) => {
          this.switchCourse(courseId)
          this.director.startSolo(name, colorIndex)
          // NPCs, labels and the course are all in the scene now.
          void this.warmUp()
          this.startIntro()
        },
        onPlayOnline: (name, colorIndex, code) =>
          void this.director.startParty(name, colorIndex, code),
        onReady: (ready) => this.party.send({ type: "ready", ready }),
        onLeaveLobby: () => {
          this.party.leave()
          this.remotes.clear()
          this.director.backToMenu()
        },
        onRestart: () => {
          this.paused = false
          this.director.restart()
        },
        onBackToMenu: () => {
          this.paused = false
          this.director.backToMenu()
        },
        onToggleSound: (muted) => {
          this.audio.setMuted(muted)
          this.updateSettings({ muted })
        },
        onProfileChange: (profile) => saveProfile(profile),
        onQualityChange: (level) => {
          this.updateSettings({ quality: level })
          this.setQuality(level ?? defaultQuality(this.coarsePointer))
        },
        onShowFpsChange: (show) => {
          this.updateSettings({ showFps: show })
          if (!show && !this.fpsFromUrl) this.ui.setFps(null)
        },
        onResume: () => this.resume(),
      },
      {
        online: multiplayerEnabled(),
        profile: loadProfile(),
        settings: this.settings,
        courses: this.courses.map((course) => {
          const theme = themeFor(course.id)
          return {
            id: course.id,
            name: course.name,
            blurb: theme?.blurb ?? "",
            colors: theme?.cardColors ?? ["#7FA8FF", "#FFE0C0"],
          }
        }),
      },
    )
    this.audio.setMuted(this.settings.muted)

    this.kit = createSceneKit(this.ui.canvas)
    this.camera = new CameraRig(this.kit.camera)
    const theme = themeOrDefault(this.course.id)
    this.courseView = new CourseView(this.course, theme)
    this.kit.applyTheme(theme)
    this.ambient = new Ambient(theme.ambient)
    if (this.ambient.points !== null) this.kit.scene.add(this.ambient.points)
    this.remotes = new RemoteRunners(this.kit.scene)
    this.npcs = new NpcPack(this.kit.scene, this.course)
    this.party = new PartyLink(partyEvents(this.partyPorts()))
    this.runner = new LocalRunner(this.kit.scene, this.course, RUNNER_COLORS[0] ?? "#FF7A5C")
    const game = this
    this.director = new RaceDirector({
      ui: this.ui,
      audio: this.audio,
      clock: this.clock,
      camera: this.camera,
      runner: this.runner,
      remotes: this.remotes,
      npcs: this.npcs,
      party: this.party,
      get course() {
        return game.course
      },
      onRunnersReset: () => {
        this.orbit = createOrbit(this.course.spawnYaw)
        this.tiles.reset()
        this.courseView.resetRace()
      },
    })
    this.kit.scene.add(this.courseView.group, this.effects.group)
    applyQuality(this.kit, this.quality)
    this.ambient.setQuality(this.quality, this.kit.renderer.getPixelRatio())
    this.checkRenderer()
    void this.warmUp()

    globalThis.addEventListener("resize", () => this.kit.resize())
    globalThis.addEventListener("keydown", this.onKeyDown)
    this.input.attach(this.ui.canvas)
    this.ui.canvas.addEventListener("pointerdown", () => this.intro?.skip())
    this.ui.show("start")
    this.camera.snapTo(this.course.spawn, this.course.spawnYaw)
    installDebugApi({
      state: () => ({
        phase: this.clock.phase,
        raceMs: this.clock.raceMs,
        worldTimeSec: this.clock.worldTimeSec,
        checkpoint: this.runner.sim.checkpoint,
        position: { ...this.runner.sim.position },
        remotes: this.remotes.count,
        npcs: this.npcs.size,
        npcProgress: this.npcs.progress(),
        remoteProgress: this.remotes.progress(),
        room: this.roomCode,
      }),
      autopilot: (enabled) => this.runner.setAutopilot(enabled),
    })

    this.loop = new FrameLoop(
      (dt) => this.stepSimulation(dt),
      (dt, nowMs) => this.render(dt, nowMs),
    )
    this.loop.start()
    if (benchRequested(globalThis.location.search)) void this.startBench()
  }

  /** `?bench=1`: time each graphics option on this GPU (see bench.ts). */
  private async startBench(): Promise<void> {
    this.loop.stop()
    this.npcs.spawn(1, BENCH_NPC_COUNT)
    this.npcs.render(0)
    this.runner.render(0)
    this.courseView.update(0, true, this.tiles)
    const game = this
    await runBench(
      {
        kit: this.kit,
        get course() {
          return game.course
        },
        placeCamera: (position, yaw) => {
          this.camera.snapTo(position, yaw)
          this.kit.sun.position.set(position.x + 28, 46, position.z - 18)
          this.kit.sun.target.position.set(position.x, 0, position.z)
          this.kit.sun.target.updateMatrixWorld()
        },
      },
      rendererName(this.kit.renderer) ?? "（瀏覽器未提供）",
    )
  }

  private get ports(): FeedbackPorts {
    return {
      effects: this.effects,
      audio: this.audio,
      ui: this.ui,
      camera: this.camera,
      runnerColor:
        RUNNER_COLORS[this.director.currentColorIndex % RUNNER_COLORS.length] ?? "#FF7A5C",
      checkpointTotal: this.course.checkpoints.length - 1,
    }
  }

  private partyPorts(): PartyPorts {
    return {
      identify: (you, snapshot, seed) => {
        this.selfId = you
        this.roomCode = snapshot.code
        this.ui.setRoom(snapshot, this.director.playerName)
        this.npcs.spawn(seed, PARTY_NPC_COUNT)
      },
      roster: (snapshot) => {
        this.roomCode = snapshot.code
        this.ui.setRoom(snapshot, this.director.playerName)
        this.remotes.sync(snapshot, this.selfId)
      },
      phase: (phase, endsAtMs, serverNowMs) => this.director.onPhase(phase, endsAtMs, serverNowMs),
      states: (players) => this.remotes.push(players, this.selfId, performance.now()),
      results: (results) => {
        this.director.setResults(results)
        if (this.clock.phase === "finished") this.showFinishScreen()
      },
      failure: (message) => this.ui.showError(message),
      closed: (reason) => {
        if (!this.clock.locked || this.clock.phase === "countdown") {
          this.ui.showError(`與房間的連線中斷：${reason}`)
        }
      },
    }
  }

  /** Rebuild the course scenery and point every runner at another course. */
  private switchCourse(courseId: string): void {
    if (courseId === this.course.id) return
    const next = this.courses.find((course) => course.id === courseId)
    if (next === undefined) return
    this.kit.scene.remove(this.courseView.group)
    this.courseView.dispose()
    if (this.ambient.points !== null) this.kit.scene.remove(this.ambient.points)
    this.ambient.dispose()
    this.course = next
    const theme = themeOrDefault(next.id)
    this.kit.applyTheme(theme)
    this.courseView = new CourseView(next, theme)
    this.kit.scene.add(this.courseView.group)
    this.ambient = new Ambient(theme.ambient)
    this.ambient.setQuality(this.quality, this.kit.renderer.getPixelRatio())
    if (this.ambient.points !== null) this.kit.scene.add(this.ambient.points)
    applyQuality(this.kit, this.quality)
    this.npcs.setCourse(next)
    this.runner.setCourse(next)
    this.camera.snapTo(next.spawn, next.spawnYaw)
  }

  /** Anyone standing on a falling tile starts its countdown. */
  private touchTiles(world: WorldSnapshot, sims: readonly RunnerSim[]): void {
    for (const sim of sims) {
      if (!sim.grounded) continue
      const tile = world.fallingTileUnder(sim.position, RUNNER.radius)
      if (tile !== null) this.tiles.touch(tile, this.clock.worldTimeSec)
    }
  }

  /** Pads squash when someone launches off them. */
  private animatePads(events: readonly SimEvent[]): void {
    for (const event of events) {
      if (event.kind === "bounce") this.courseView.bounced(event.obstacle, this.clock.worldTimeSec)
    }
  }

  private updateSettings(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch }
    saveSettings(this.settings)
  }

  private setQuality(level: QualityLevel): void {
    this.quality = level
    applyQuality(this.kit, level)
    this.ambient.setQuality(level, this.kit.renderer.getPixelRatio())
    this.fpsMeter.resetStreak()
    void this.warmUp()
  }

  /** Solo races open with a fly-over of the course (skipped with reduced motion). */
  private startIntro(): void {
    if (this.reducedMotion) return
    this.intro = new CourseIntro(this.course)
    const number = this.courses.findIndex((course) => course.id === this.course.id) + 1
    this.ui.toast(number > 0 ? `第 ${number} 關　${this.course.name}` : this.course.name)
  }

  /** Camera pose for the intro this frame, or null when no intro is playing. */
  private flyIntro(dt: number): THREE.Vector3 | null {
    if (this.intro === null) return null
    const pose = this.intro.advance(dt)
    if (pose === null) {
      this.intro = null
      this.camera.snapTo(this.runner.sim.position, this.course.spawnYaw)
      return null
    }
    this.kit.camera.position.copy(pose.position)
    this.kit.camera.lookAt(pose.target)
    return pose.target
  }

  /** Compile every material in the scene off the main thread where possible. */
  private warmUp(): Promise<void> {
    const job = this.kit.renderer
      .compileAsync(this.kit.scene, this.kit.camera)
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this.warming !== job) return
        this.warming = null
        this.fpsMeter.resetStreak()
      })
    this.warming = job
    return job
  }

  /** Warn when the browser draws with the CPU (hardware acceleration off). */
  private checkRenderer(): void {
    const name = rendererName(this.kit.renderer)
    this.ui.setGpuName(name === null ? "" : `繪圖裝置：${name}`)
    const software = name !== null && isSoftwareRendererName(name)
    this.ui.showGpuWarning(software)
    if (software && this.settings.quality === null) this.setQuality("low")
  }

  /** Esc pauses a solo race and resumes it again. Party races cannot pause. */
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.intro !== null) {
      this.intro.skip()
      return
    }
    if (event.code !== "Escape" || event.repeat) return
    if (this.paused) {
      this.resume()
      return
    }
    const phase = this.clock.phase
    const running = phase === "countdown" || phase === "racing"
    if (!running || this.director.currentMode !== "solo" || this.ui.currentScreen !== "hud") return
    this.paused = true
    this.audio.stopMusic()
    this.ui.show("pause")
  }

  private resume(): void {
    if (!this.paused) return
    this.paused = false
    this.fpsMeter.resetStreak()
    this.ui.show("hud")
    this.audio.startMusic()
  }

  private stepSimulation(dt: number): void {
    if (this.paused) return
    // A party clock follows the server, so only a solo countdown waits.
    if ((this.warming !== null || this.intro !== null) && this.director.currentMode === "solo")
      return
    // Advance the clock first: it owns the world time every obstacle and NPC is
    // sampled at, so the snapshot below must be taken after the step.
    const tick = this.clock.tick(dt, this.director.currentMode === "solo")
    const world = createWorldSnapshot(this.course, this.clock.worldTimeSec, this.tiles)
    if (this.clock.phase === "countdown" || tick.started) this.ui.setCountdown(tick.label)
    if (tick.started) {
      this.audio.play("go")
      globalThis.setTimeout(() => this.ui.setCountdown(null), 450)
    }
    if (this.clock.phase === "racing") this.ui.setTimer(this.clock.raceMs)

    const locked = this.clock.locked
    const manual = this.input.sample(this.orbit.yaw, locked)
    if (!locked || this.runner.autopilotActive) {
      const events = this.runner.step(world, this.clock.worldTimeSec, dt, manual)
      this.animatePads(events)
      if (applyEvents(events, this.ports, true).finished && this.clock.phase === "racing")
        this.finishRace()
    }

    if (this.input.consumeRespawn() && this.clock.phase === "racing") {
      this.runner.respawn()
      this.effects.respawn(this.runner.sim.position)
      this.audio.play("respawn")
    }

    this.npcs.step(
      { world, timeSec: this.clock.worldTimeSec, dt, locked, raceMs: this.clock.raceMs },
      (npcEvents) => {
        this.animatePads(npcEvents)
        applyEvents(npcEvents, this.ports, false)
      },
    )
    if (this.clock.phase === "racing")
      this.touchTiles(world, [this.runner.sim, ...this.npcs.sims()])

    runCrowdPass(this.runner.sim, this.npcs, this.remotes, this.ports)
  }

  private finishRace(): void {
    this.clock.finish()
    this.effects.finish(this.runner.sim.position)
    this.audio.play("finish")
    this.audio.stopMusic()
    this.party.send({ type: "finish", timeMs: Math.round(this.clock.raceMs) })
    if (this.director.currentMode === "solo") this.showFinishScreen()
  }

  private showFinishScreen(): void {
    const best = recordBest(this.clock.raceMs, globalThis.localStorage)
    const results =
      this.director.raceResults.length > 0
        ? this.director.raceResults
        : rankFinishers([
            {
              id: localFinisherId(0),
              name: this.director.playerName,
              timeMs: Math.round(this.clock.raceMs),
            },
            ...this.npcs.finishers(1),
          ])
    this.ui.showFinish(this.clock.raceMs, best.note, results)
  }

  private trackFrameRate(dt: number): void {
    const racing = this.clock.phase === "racing" && !this.paused
    const autoQuality = this.settings.quality === null
    if (this.fpsMeter.frame(dt, racing && autoQuality)) {
      const next = lowerQuality(this.quality)
      if (next !== null) {
        this.setQuality(next)
        this.ui.toast(`畫面較卡，畫質已自動調為「${QUALITY_PRESETS[next].label}」`)
      }
    }
    const show = this.fpsFromUrl || this.settings.showFps
    if (show)
      this.ui.setFps(
        `${Math.round(this.fpsMeter.fps)} FPS · 畫質${QUALITY_PRESETS[this.quality].label}`,
      )
  }

  private render(dt: number, nowMs: number): void {
    this.trackFrameRate(dt)
    this.courseView.update(this.clock.worldTimeSec, this.reducedMotion, this.tiles)
    this.ambient.update(nowMs / 1000, this.kit.camera.position, this.reducedMotion)
    this.runner.render(dt)
    this.npcs.render(dt)
    this.remotes.render(nowMs, dt)
    this.effects.update(dt)

    const sim = this.runner.sim
    this.orbit = updateOrbit(this.orbit, this.input.takeOrbitDelta(), sim.velocity, dt)
    const pose = this.warming === null ? this.flyIntro(dt) : null
    const focus = pose ?? sim.position
    if (pose === null) {
      this.camera.update(sim.position, sim.velocity, this.orbit, dt, this.reducedMotion)
    }
    // The shadow-casting sun follows whatever the camera is looking at.
    this.kit.sun.position.set(focus.x + 28, 46, focus.z - 18)
    this.kit.sun.target.position.set(focus.x, 0, focus.z)
    this.kit.sun.target.updateMatrixWorld()

    if (this.clock.phase === "racing") {
      this.ui.setPlace(
        placementLabel(sim.position.z, [...this.npcs.progress(), ...this.remotes.progress()]),
      )
    }
    if (this.director.currentMode === "party" && this.clock.phase === "racing") {
      this.party.sendState(nowMs, {
        type: "state",
        p: [sim.position.x, sim.position.y, sim.position.z],
        v: [sim.velocity.x, sim.velocity.y, sim.velocity.z],
        yaw: sim.yaw,
        st: sim.state,
        cp: sim.checkpoint,
      })
    }
    if (this.warming === null) this.kit.render()
  }

  dispose(): void {
    this.loop.stop()
    globalThis.removeEventListener("keydown", this.onKeyDown)
    this.input.detach(this.ui.canvas)
    this.party.close()
    this.audio.dispose()
    this.effects.dispose()
    this.runner.dispose()
    this.npcs.dispose()
    this.remotes.clear()
    this.courseView.dispose()
    this.kit.dispose()
  }
}
