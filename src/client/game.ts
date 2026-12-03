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
import { rivalColorSlots } from "../shared/cosmetics"
import { COURSES, DEV_COURSES, RUNNER_COLORS, SUNRISE_SCRAMBLE } from "../shared/course"
import { themeFor, themeOrDefault } from "../shared/course-themes"
import { FallingTileClock } from "../shared/falling-tiles"
import type { Medal } from "../shared/medals"
import { MEDAL_LABELS, MEDALS, medalFor, medalInReach, targetsFor } from "../shared/medals"
import type { NpcEntrant, RivalStrength } from "../shared/npc"
import { createNpcEntrants, RIVAL_FIELDS } from "../shared/npc"
import { matchStandings, pointsFor } from "../shared/party-match"
import { partySpawn } from "../shared/party-protocol"
import { routeProgress } from "../shared/route-progress"
import { isPlayer, TOURNAMENT_ROUNDS } from "../shared/tournament"
import type {
  CourseDefinition,
  PlayerId,
  RunnerSim,
  SimEvent,
  WorldSnapshot,
} from "../shared/types"
import { asCheckpointIndex } from "../shared/types"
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
import type { Shortcut } from "./demo-shortcut"
import { parseShortcut, shortcutLabel } from "./demo-shortcut"
import { Effects } from "./effects"
import { FinishCountdownAudio } from "./finish-countdown"
import { FpsMeter } from "./fps-meter"
import { FrameLoop } from "./frame-loop"
import { InputSource } from "./input"
import type { Leaderboard, RunOutcome } from "./leaderboard"
import {
  clearLeaderboard,
  EMPTY_BOARD,
  loadLeaderboard,
  recordChampion,
  recordRun,
  saveLeaderboard,
  today,
} from "./leaderboard"
import { LocalRunner } from "./local-runner"
import { NpcPack, npcLook } from "./npc-pack"
import { PartyLink } from "./party-link"
import type { PartyPorts } from "./party-wiring"
import { partyEvents } from "./party-wiring"
import type { PodiumPlace } from "./podium"
import { Podium } from "./podium"
import {
  applyQuality,
  defaultQuality,
  isSoftwareRendererName,
  lowerQuality,
  QUALITY_PRESETS,
  RENDER_SCALES,
  rendererName,
} from "./quality"
import { RaceClock } from "./race-clock"
import type { SoloField, SoloKind } from "./race-director"
import { NO_RIVALS, RaceDirector } from "./race-director"
import type { FeedbackPorts } from "./race-feedback"
import { applyEvents } from "./race-feedback"
import { localFinisherId, placementLabel, rankFinishers } from "./race-results"
import { RemoteRunners } from "./remote-runners"
import type { SceneKit } from "./scene-kit"
import { chooseAntialias, createSceneKit } from "./scene-kit"
import { invitedRoomCode, multiplayerEnabled } from "./server-config"
import type { Profile, QualityLevel, Settings } from "./storage"
import { loadProfile, loadSettings, saveProfile, saveSettings } from "./storage"
import type { RoundSummary } from "./survival-run"
import { SurvivalRun } from "./survival-run"
import { TouchControls } from "./touch-controls"
import type { FinishView, RecordsView, ResultRow, RoundView } from "./ui"
import { formatTime, Ui } from "./ui"
import type { Screen } from "./ui-template"
import { bindViewport } from "./viewport"
import { ScreenWakeLock } from "./wake-lock"

/** The benchmark measures the full field the plan targets: you plus 7. */
const BENCH_NPC_COUNT = 7
/** Solo races and tournaments: you plus seven (規劃書 5.3). */
const SOLO_RIVALS = 7
/** The full-screen word stays up this long before the round table appears. */
const ROUND_SCREEN_DELAY_MS = 1900
/** Esc may arrive twice (keydown and the lost pointer lock); count it once. */
const ESCAPE_DEDUPE_MS = 500
/**
 * A tap that starts a race on a phone also goes full screen and turns
 * landscape where the browser allows it (Android Chrome; iPhone Safari has
 * neither, and the call is skipped). Full screen hides the address bar and
 * stops edge swipes from navigating away mid-race.
 */
function enterPhoneFullscreen(): void {
  const root = document.documentElement
  if (document.fullscreenElement !== null || typeof root.requestFullscreen !== "function") return
  root
    .requestFullscreen({ navigationUI: "hide" })
    .then(() => {
      const orientation = screen.orientation as ScreenOrientation & {
        lock?: (orientation: string) => Promise<void>
      }
      return orientation.lock?.("landscape")
    })
    .catch(() => undefined)
}

/** Screens that play the menu music (the title screen onward, outside races). */
const MENU_MUSIC_SCREENS: ReadonlySet<Screen> = new Set<Screen>([
  "title",
  "start",
  "player",
  "courses",
  "outfit",
  "records",
  "settings",
  "share",
  "lobby",
])

/** Phones draw at most this often (see FrameLoop). */
const PHONE_MAX_FPS = 60
/** After the player crosses the line, watch the others after this long. */
const WATCH_OTHERS_AFTER_MS = 2200
/** A spectator camera re-picks the leader at most this often. */
const WATCH_REPICK_MS = 2500

/** Extra fill light on the podium, so the winners read even on the night course. */
const PODIUM_FILL_BOOST = 2.6

/** Top of the highest platform under (x, z) that is no higher than `below`. */
function floorAt(course: CourseDefinition, x: number, z: number, below: number): number {
  let best = Number.NEGATIVE_INFINITY
  for (const platform of course.platforms) {
    const { center, halfExtents } = platform.box
    if (Math.abs(x - center.x) > halfExtents.x || Math.abs(z - center.z) > halfExtents.z) continue
    const top = center.y + halfExtents.y
    if (top <= below && top > best) best = top
  }
  return Number.isFinite(best) ? best : course.finish.center.y - course.finish.halfExtents.y
}

const randomSeed = (): number => Math.floor(Math.random() * 1_000_000)

export class Game {
  private readonly ui: Ui
  private readonly unbindViewport: () => void
  private readonly kit: SceneKit
  private readonly camera: CameraRig
  private readonly effects = new Effects()
  private readonly audio = new AudioKit()
  private readonly finishCountdownAudio = new FinishCountdownAudio()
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
  /** Set when the game itself releases the pointer lock, so the change is not read as Esc. */
  private releasingLock = false
  /** ?mode=… demo shortcut (規劃書 9.3), used once by the first 開始遊戲. */
  private shortcut: Shortcut | null = null
  /** Rival strength from a shortcut URL; never saved. */
  private rivalsOverride: RivalStrength | null = null
  /** Index into RENDER_SCALES: how far below the low preset a slow phone has gone. */
  private renderScaleStep = 0
  private readonly wakeLock = new ScreenWakeLock()
  private touch!: TouchControls
  /** When Esc last reached us (keydown or a lost pointer lock), to count one press once. */
  private lastEscapeMs = Number.NEGATIVE_INFINITY
  /**
   * Shader warm-up in flight. Compiling on first use stalls a frame for tens to
   * hundreds of ms per program on Windows (ANGLE → D3D), which reads as a
   * stutter right after the start and used to trip the auto-quality drop. While
   * this is set a solo countdown waits and the canvas keeps its last frame.
   */
  private warming: Promise<void> | null = null
  /** Fly-over before a solo countdown; the countdown waits while it plays. */
  private intro: CourseIntro | null = null
  /** The survival tournament in progress, if that is the mode being played. */
  private survival: SurvivalRun | null = null
  private tournamentSeed = 0
  private roundTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  /** What the pending round timer will do; Esc runs it at once. */
  private roundNext: (() => void) | null = null
  private board: Leaderboard = loadLeaderboard()
  /** The racer a spectating camera follows, and when it was picked. */
  private watching: RunnerSim | null = null
  private watchPickAtMs = 0
  private watchAfterMs = 0
  /** The champion ceremony after a tournament final, and the summary it leads to. */
  private podium: Podium | null = null
  private podiumSummary: RoundSummary | null = null
  private partyPodiumView: FinishView | null = null
  private partyCeremonyKey: string | null = null
  private podiumNames: readonly string[] = []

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
        onPlaySolo: (name, colorIndex, courseId, mode) =>
          this.playSolo(name, colorIndex, courseId, mode),
        onPlaySurvival: (name, colorIndex) => this.startSurvival(name, colorIndex),
        onPlayShortcut: (name, colorIndex) => {
          this.unlockAudio()
          this.playShortcut(name, colorIndex)
        },
        onTitleEnter: () => {
          this.unlockAudio()
          // An invitation link (?room=1234) goes straight to joining that room.
          if (invitedRoomCode(globalThis.location.search) !== null) this.ui.openPlayer("online")
          else this.ui.show("start")
        },
        onRivalsChange: (rivals) => this.updateSettings({ rivals }),
        onRoundNext: () => this.nextRound(),
        onRoundRetry: () =>
          this.startSurvival(this.director.playerName, this.director.currentColorIndex),
        onPlayOnline: (name, colorIndex, code, settings) => {
          this.leaveSolo()
          this.switchCourse(SUNRISE_SCRAMBLE.id)
          this.npcs.spawn(0, 0)
          void this.director.startParty(name, colorIndex, code, settings)
        },
        onPartyStart: () => this.party.start(),
        onPartyClose: () => this.party.closeRoom(),
        onPartyAI: (count) => this.party.setAI(count),
        onCancelOnline: () => {
          this.party.cancel()
          this.ui.setPartyStatus("已停止連線。", false)
        },
        onReady: (ready) => this.party.send({ type: "ready", ready }),
        onLeaveLobby: () => {
          this.party.leave()
          this.remotes.clear()
          this.director.backToMenu()
        },
        onRestart: () => {
          this.paused = false
          this.clearRoundTimer()
          if (this.survival !== null) {
            this.startSurvival(this.director.playerName, this.director.currentColorIndex)
            return
          }
          this.director.restart(
            this.fieldFor(this.director.soloKind, this.director.currentColorIndex),
          )
          this.updateHudNote()
        },
        onBackToMenu: () => {
          this.paused = false
          this.leaveSolo()
          this.director.backToMenu()
          this.refreshCourseBadges()
        },
        onToggleSound: (muted) => {
          this.audio.setMuted(muted)
          this.updateSettings({ muted })
        },
        onMusicVolumeChange: (musicVolume) => {
          this.audio.setMusicVolume(musicVolume)
          this.updateSettings({ musicVolume })
        },
        onSfxVolumeChange: (sfxVolume) => {
          this.audio.setSfxVolume(sfxVolume)
          this.updateSettings({ sfxVolume })
        },
        onProfileChange: (profile) => {
          saveProfile(profile)
          this.wear(profile)
        },
        onOpenRecords: () => this.ui.showRecords(this.recordsView()),
        onClearRecords: () => {
          clearLeaderboard()
          this.board = EMPTY_BOARD
          this.refreshCourseBadges()
        },
        onQualityChange: (level) => {
          this.updateSettings({ quality: level })
          this.renderScaleStep = 0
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
    this.audio.setMusicVolume(this.settings.musicVolume)
    this.audio.setSfxVolume(this.settings.sfxVolume)

    this.kit = createSceneKit(
      this.ui.canvas,
      chooseAntialias(globalThis.location.search, this.coarsePointer),
    )
    // Phones reclaim the GPU under memory pressure or after a long time in
    // the background; say so plainly instead of leaving a frozen picture.
    this.ui.canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault()
      this.loop.stop()
      this.wakeLock.want(false)
      this.ui.showError(
        "手機收回了遊戲的繪圖資源（常見於切換 App 太久或記憶體不足）。按「重新載入」就能繼續，造型和紀錄都還在。",
      )
    })
    this.camera = new CameraRig(this.kit.camera)
    const theme = themeOrDefault(this.course.id)
    this.courseView = new CourseView(this.course, theme)
    this.kit.applyTheme(theme)
    this.ambient = new Ambient(theme.ambient)
    if (this.ambient.points !== null) this.kit.scene.add(this.ambient.points)
    this.remotes = new RemoteRunners(this.kit.scene)
    this.npcs = new NpcPack(this.kit.scene, this.course)
    this.party = new PartyLink(partyEvents(this.partyPorts()))
    this.ui.setRecoveryCode(invitedRoomCode(globalThis.location.search) ?? this.party.savedCode)
    this.runner = new LocalRunner(this.kit.scene, this.course, RUNNER_COLORS[0] ?? "#FF7A5C")
    this.wear(loadProfile())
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
    applyQuality(this.kit, this.quality, this.renderScale)
    this.ambient.setQuality(this.quality, this.kit.renderer.getPixelRatio())
    this.checkRenderer()
    void this.warmUp()

    this.unbindViewport = bindViewport(root, () => this.kit.resize())
    globalThis.addEventListener("keydown", this.onKeyDown)
    this.input.attach(this.ui.canvas)
    this.ui.canvas.addEventListener("pointerdown", () => {
      this.intro?.skip()
      this.podium?.skip()
    })
    // Any click that leaves the player racing (a start button, 繼續, the
    // canvas itself) is the user gesture the pointer lock needs.
    this.touch = new TouchControls(this.ui.rootElement, this.ui.touchLayer, this.input, {
      onPause: () => this.escape(),
      onTap: () => this.intro?.skip(),
    })
    document.addEventListener("click", this.onClick)
    document.addEventListener("pointerlockchange", this.onPointerLockChange)
    this.ui.show("title")
    // Any later click or key keeps the sound running (e.g. after ?share=1
    // skipped the title screen, or a phone suspended the audio).
    document.addEventListener("click", this.onAudioGesture, { capture: true })
    globalThis.addEventListener("keydown", this.onAudioGesture, { capture: true })
    this.shortcut = parseShortcut(
      globalThis.location.search,
      this.courses.map((course) => course.id),
    )
    if (this.shortcut !== null)
      this.ui.setShortcut(
        shortcutLabel(
          this.shortcut,
          (id) => this.courses.find((course) => course.id === id)?.name ?? id,
        ),
      )
    // ?share=1 opens straight on the projection page (for the projector).
    if (new URLSearchParams(globalThis.location.search).has("share")) this.ui.showShare()
    this.refreshCourseBadges()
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
        screen: this.ui.currentScreen,
        mode: this.director.currentMode === "party" ? "party" : this.director.soloKind,
        course: this.course.id,
        podium: this.podiumNames,
        tournament:
          this.survival === null
            ? null
            : {
                round: this.survival.roundNumber,
                over: this.survival.over,
                playerRacing: this.survival.playerRacing,
                verdict: this.survival.lastSummary?.verdict ?? null,
                champion: this.survival.champion,
              },
      }),
      autopilot: (enabled) => this.runner.setAutopilot(enabled),
    })

    this.loop = new FrameLoop(
      (dt) => this.stepSimulation(dt),
      (dt, nowMs) => this.render(dt, nowMs),
      this.coarsePointer ? PHONE_MAX_FPS : null,
    )
    document.addEventListener("visibilitychange", this.onVisibilityChange)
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
      identify: (you, snapshot, seed, sync) => {
        this.switchCourse(sync?.context.course ?? SUNRISE_SCRAMBLE.id)
        this.selfId = you
        this.roomCode = snapshot.code
        this.ui.setRoom(snapshot, this.director.playerName)
        this.npcs.spawn(seed, 0)
        if (sync !== undefined) {
          const state = sync.selfState
          if (state !== null && sync.resumed) {
            Object.assign(this.runner.sim.position, { x: state.p[0], y: state.p[1], z: state.p[2] })
            Object.assign(this.runner.sim.velocity, { x: state.v[0], y: state.v[1], z: state.v[2] })
            this.runner.sim.yaw = state.yaw
            this.runner.sim.state = state.st
            this.runner.sim.checkpoint = asCheckpointIndex(state.cp)
          } else if (!sync.resumed || this.clock.phase === "idle") {
            this.runner.reset(asCheckpointIndex(0))
            Object.assign(
              this.runner.sim.position,
              partySpawn(sync.context.grid, you, this.course.spawn),
            )
          }
          this.director.restoreParty(
            snapshot.phase,
            sync.context,
            snapshot.players.find((p) => p.id === you)?.finishedMs != null,
          )
        }
      },
      roster: (snapshot) => {
        this.roomCode = snapshot.code
        this.ui.setRoom(snapshot, this.director.playerName)
        this.remotes.sync(snapshot, this.selfId)
      },
      phase: (phase, endsAtMs, serverNowMs, context) => {
        if (phase === "lobby" || phase === "countdown") {
          this.clearRoundTimer()
          this.endPodium()
          this.runner.setActive(true)
        }
        if (context !== undefined) this.switchCourse(context.course)
        this.director.onPhase(phase, endsAtMs, serverNowMs, context)
      },
      authority: (authority) => this.ui.setPartyAuthority(authority),
      status: (text, connected) => this.ui.setPartyStatus(text, connected),
      states: (players) => this.remotes.push(players, this.selfId, performance.now()),
      results: (results) => {
        this.director.setResults(results)
        this.clock.finish()
        this.ui.setPartyStatus("比賽結束。", this.party.connected)
        this.showFinishScreen()
      },
      failure: (message) => {
        if (this.director.currentMode === "party") {
          this.ui.setPartyStatus(message, this.party.connected)
          this.clock.startRacing()
        } else this.ui.showError(message)
      },
      closed: (reason) => {
        if (this.director.currentMode === "party") {
          this.clearRoundTimer()
          this.endPodium()
          this.clock.idle()
          this.ui.show("lobby")
          this.ui.setPartyStatus(reason, false)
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
    applyQuality(this.kit, this.quality, this.renderScale)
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
    applyQuality(this.kit, level, this.renderScale)
    this.ambient.setQuality(level, this.kit.renderer.getPixelRatio())
    this.fpsMeter.resetStreak()
    void this.warmUp()
  }

  /** Solo races open with a fly-over of the course (skipped with reduced motion). */
  private startIntro(title: string): void {
    this.ui.toast(title)
    if (this.reducedMotion) return
    this.intro = new CourseIntro(this.course)
  }

  private courseTitle(): string {
    const number = this.courses.findIndex((course) => course.id === this.course.id) + 1
    return number > 0 ? `第 ${number} 關　${this.course.name}` : this.course.name
  }

  // ---- solo modes (規劃書 5.3) --------------------------------------------------

  /** Seven rivals of the chosen strength for a race; nobody for a time trial. */
  private fieldFor(kind: SoloKind, playerColor: number): SoloField {
    if (kind === "trial") return NO_RIVALS
    const seed = randomSeed()
    return { seed, rivals: this.rivals(seed, playerColor) }
  }

  /** Seven rivals of the chosen strength, none wearing the player's colour. */
  private rivals(seed: number, playerColor: number): NpcEntrant[] {
    const colors = rivalColorSlots(playerColor, SOLO_RIVALS)
    return createNpcEntrants(
      seed,
      SOLO_RIVALS,
      RIVAL_FIELDS[this.rivalsOverride ?? this.settings.rivals],
    ).map((entrant, index) => ({ ...entrant, colorIndex: colors[index] ?? entrant.colorIndex }))
  }

  /** Puts the saved outfit on the player's runner. */
  private wear(profile: Profile): void {
    this.runner.setLook({
      color: RUNNER_COLORS[profile.colorIndex % RUNNER_COLORS.length] ?? "#FF7A5C",
      hat: profile.hat,
      pattern: profile.pattern,
    })
  }

  private recordsView(): RecordsView {
    return {
      championships: this.board.championships,
      tabs: this.courses
        .filter((course) => targetsFor(course.id) !== null)
        .map((course) => {
          const medal = this.board.medals[course.id]
          return {
            id: course.id,
            name: course.name,
            medal: medal === undefined ? "還沒有獎牌" : `最佳獎牌：${MEDAL_LABELS[medal]}`,
            rows: (this.board.courses[course.id] ?? []).map((record, index) => ({
              place: index + 1,
              name: formatTime(record.timeMs),
              detail: record.date,
              ...(record.medal === null
                ? {}
                : { tag: { text: MEDAL_LABELS[record.medal], tone: record.medal } }),
            })),
          }
        }),
    }
  }

  private playSolo(name: string, colorIndex: number, courseId: string, kind: SoloKind): void {
    this.leaveSolo()
    this.switchCourse(courseId)
    this.director.startSolo(name, colorIndex, kind, this.fieldFor(kind, colorIndex))
    // NPCs, labels and the course are all in the scene now.
    void this.warmUp()
    const targets = kind === "trial" ? targetsFor(this.course.id) : null
    this.startIntro(
      targets === null
        ? this.courseTitle()
        : `限時挑戰　${this.course.name}　金牌 ${formatTime(targets.gold)}`,
    )
    this.updateHudNote()
  }

  /** Drops any tournament and spectating state (menu, another mode). */
  private leaveSolo(): void {
    this.clearRoundTimer()
    this.endPodium()
    this.ui.hideBanner()
    this.survival = null
    this.watching = null
    this.runner.setActive(true)
    this.ui.setHudNote(null)
  }

  private clearRoundTimer(): void {
    if (this.roundTimer !== null) globalThis.clearTimeout(this.roundTimer)
    this.roundTimer = null
    this.roundNext = null
  }

  /** Runs `next` after the full-screen word has had its moment (or at once on Esc). */
  private afterBanner(next: () => void): void {
    this.clearRoundTimer()
    this.roundNext = next
    this.roundTimer = globalThis.setTimeout(() => this.flushBanner(), ROUND_SCREEN_DELAY_MS)
  }

  private flushBanner(): void {
    const next = this.roundNext
    this.clearRoundTimer()
    next?.()
  }

  private startSurvival(
    name: string,
    colorIndex: number,
    skip: { readonly rounds: number; readonly outInLast: boolean } | null = null,
  ): void {
    this.leaveSolo()
    this.tournamentSeed = randomSeed()
    const rivals = this.rivals(this.tournamentSeed, colorIndex)
    this.survival = new SurvivalRun({ name, colorIndex }, rivals)
    if (skip !== null) this.survival.skipRounds(skip.rounds, skip.outInLast)
    this.beginRound()
  }

  /**
   * The demo shortcut behind 開始遊戲. It runs once: afterwards the button,
   * 重新開始 and 再挑戰 all behave normally again.
   */
  private playShortcut(name: string, colorIndex: number): void {
    const shortcut = this.shortcut
    this.shortcut = null
    this.ui.setShortcut(null)
    if (shortcut === null) return
    this.rivalsOverride = shortcut.rivals
    if (shortcut.kind === "survival") {
      this.startSurvival(name, colorIndex, {
        rounds: shortcut.round - 1,
        outInLast: shortcut.watch,
      })
      return
    }
    this.playSolo(name, colorIndex, shortcut.courseId, shortcut.kind)
  }

  private beginRound(): void {
    const run = this.survival
    const round = run?.round ?? null
    if (run === null || round === null) return
    this.clearRoundTimer()
    this.endPodium()
    this.ui.hideBanner()
    run.beginRound()
    this.watching = null
    this.runner.setActive(run.playerRacing)
    this.switchCourse(round.courseId)
    this.director.startSolo(this.director.playerName, this.director.currentColorIndex, "survival", {
      seed: this.tournamentSeed + run.roundNumber,
      rivals: run.rivals(),
    })
    void this.warmUp()
    const goal = run.isFinal ? "第一名奪冠" : `前 ${round.qualify} 名晉級`
    this.startIntro(`${round.label}　${this.course.name}　${goal}`)
    this.updateHudNote()
  }

  private nextRound(): void {
    const run = this.survival
    if (run === null) return
    if (run.over) {
      this.startSurvival(this.director.playerName, this.director.currentColorIndex)
      return
    }
    this.beginRound()
  }

  /** The player crossed the line in a tournament: the round goes on for the others. */
  private playerFinishedRound(run: SurvivalRun): void {
    const through = run.playerFinish(this.clock.raceMs, this.npcs.finishedCount)
    this.effects.finish(this.runner.sim.position)
    this.audio.play("finish")
    this.recordFinish(null)
    this.watchAfterMs = performance.now() + WATCH_OTHERS_AFTER_MS
    if (through && !run.isFinal) this.ui.banner("晉級！", "good")
  }

  /** Every step of a tournament round: HUD places, and the end of the round. */
  private checkRound(run: SurvivalRun): void {
    this.ui.setHudNote(run.hudNote(this.npcs.finishedCount, this.clock.raceMs))
    const progress = routeProgress(this.course, this.runner.sim.position)
    const summary = run.check(this.npcs.standings(), progress, this.clock.raceMs)
    if (summary === null) return
    this.clock.finish()
    this.audio.stopMusic()
    run.advance()
    if (run.playerWon) {
      this.board = recordChampion(this.board)
      saveLeaderboard(this.board)
    }
    const { text, tone } = roundBanner(summary)
    this.ui.banner(text, tone)
    this.audio.play(summary.verdict === "eliminated" ? "hit" : "finish")
    if (summary.verdict === "champion") this.effects.finish(this.runner.sim.position)
    this.afterBanner(() => {
      if (summary.final) this.startPodium(summary, run)
      else this.ui.showRound(this.roundView(summary, run))
    })
  }

  /** The final is over: the top three take the podium (規劃書 4.3, F-11). */
  private startPodium(summary: RoundSummary, run: SurvivalRun): void {
    this.endPodium()
    const profile = loadProfile()
    const places: PodiumPlace[] = summary.standings.slice(0, 3).map((standing, index) => {
      const { entrant } = standing
      const look = isPlayer(entrant)
        ? {
            color: RUNNER_COLORS[profile.colorIndex % RUNNER_COLORS.length] ?? "#FF7A5C",
            hat: profile.hat,
            pattern: profile.pattern,
          }
        : npcLook(entrant.name, entrant.colorIndex)
      // The champion is crowned (規劃書 4.2).
      return { name: entrant.name, look: index === 0 ? { ...look, hat: "crown" } : look }
    })
    this.presentPodium(places, run.champion ?? "")
    this.podiumSummary = summary
  }

  /** Both multiplayer scores and solo elimination use the original ceremony. */
  private presentPodium(places: readonly PodiumPlace[], champion: string): void {
    this.endPodium()
    const finish = this.course.finish
    const x = finish.center.x
    const z = finish.center.z + 3
    const anchor = { x, y: floorAt(this.course, x, z, finish.center.y + 1), z }
    this.podium = new Podium(places, anchor, this.reducedMotion)
    this.podiumNames = places.map((p) => p.name)
    this.kit.scene.add(this.podium.group)
    this.kit.setFillBoost(PODIUM_FILL_BOOST)
    this.npcs.setVisible(false)
    this.remotes.setVisible(false)
    this.runner.setActive(false)
    this.ui.show(null)
    this.ui.toast(`冠軍：${champion}　（按 Esc 或點畫面跳過）`)
    this.audio.play("finish")
  }

  /** Removes the ceremony (next tournament, back to the menu). */
  private endPodium(): void {
    if (this.podium !== null) this.kit.setFillBoost(1)
    this.podium?.dispose()
    this.podium = null
    this.podiumSummary = null
    this.partyPodiumView = null
    this.podiumNames = []
    this.npcs.setVisible(true)
    this.remotes.setVisible(true)
  }

  /** Camera pose for the ceremony; shows the final results once its arc has played. */
  private flyPodium(dt: number): THREE.Vector3 | null {
    const podium = this.podium
    if (podium === null) return null
    const pose = podium.advance(dt)
    this.kit.camera.position.copy(pose.position)
    this.kit.camera.lookAt(pose.target)
    // Show the final results once, whether the arc played out or was skipped
    // (a skip lands between frames, so "just finished" cannot be detected here).
    const summary = this.podiumSummary
    if (podium.finished && summary !== null && this.survival !== null) {
      this.podiumSummary = null
      this.ui.showRound(this.roundView(summary, this.survival))
    }
    if (podium.finished && this.partyPodiumView !== null) {
      const view = this.partyPodiumView
      this.partyPodiumView = null
      this.ui.showFinish(view)
      this.ui.showPartyMatch(this.party.context?.match)
    }
    return pose.target
  }

  private roundView(summary: RoundSummary, run: SurvivalRun): RoundView {
    const courseName = (id: string): string =>
      this.courses.find((course) => course.id === id)?.name ?? id
    const rows: ResultRow[] = summary.standings.map((standing) => ({
      place: standing.place,
      name: isPlayer(standing.entrant) ? `${standing.entrant.name}（你）` : standing.entrant.name,
      detail: standing.timeMs === null ? "未完成" : formatTime(standing.timeMs),
      self: isPlayer(standing.entrant),
      ...roundTag(standing.place, standing.qualified, summary.final),
    }))
    const { round, playerPlace } = summary
    const kicker = `${round.label}・${courseName(round.courseId)}`
    const timeout = summary.timedOut ? "時間到，依目前位置排名。" : ""
    const next = TOURNAMENT_ROUNDS[TOURNAMENT_ROUNDS.indexOf(round) + 1]
    const nextLine =
      next === undefined
        ? ""
        : next.qualify === 1
          ? `決賽「${courseName(next.courseId)}」，第一個到終點的人奪冠。`
          : `下一回合「${courseName(next.courseId)}」，前 ${next.qualify} 名晉級。`
    const champion = run.champion ?? ""
    switch (summary.verdict) {
      case "qualified":
        return {
          kicker,
          title: "晉級！",
          note: `${timeout}你拿到第 ${playerPlace} 名。${nextLine}`,
          rows,
          next: next?.qualify === 1 ? "進入決賽" : "下一回合",
          retry: false,
          escToMenu: summary.final,
        }
      case "eliminated":
        return {
          kicker,
          title: "淘汰",
          note: `${timeout}你拿到第 ${playerPlace} 名，前 ${round.qualify} 名才能晉級。可以觀戰到最後，或重新挑戰。`,
          rows,
          next: "觀戰到最後",
          retry: true,
          escToMenu: summary.final,
        }
      case "champion":
        return {
          kicker,
          title: "你是冠軍！",
          note: `${timeout}連闖三關拿下冠軍！這是你第 ${this.board.championships} 次奪冠。`,
          rows,
          next: "再玩一次",
          retry: false,
          escToMenu: summary.final,
        }
      case "finalist":
        return {
          kicker,
          title: `冠軍：${champion}`,
          note: `${timeout}你在決賽拿到第 ${playerPlace} 名，差一點就奪冠了！`,
          rows,
          next: "再玩一次",
          retry: false,
          escToMenu: summary.final,
        }
      case "spectator":
        return summary.final
          ? {
              kicker,
              title: `冠軍：${champion}`,
              note: `${timeout}淘汰賽結束。`,
              rows,
              next: "再玩一次",
              retry: false,
              escToMenu: summary.final,
            }
          : {
              kicker,
              title: `${round.label}結束`,
              note: `${timeout}${nextLine}`,
              rows,
              next: "觀看下一回合",
              retry: true,
              escToMenu: summary.final,
            }
      default:
        return summary.verdict
    }
  }

  /** The line under the timer: tournament places, or the medal still in reach. */
  private updateHudNote(): void {
    if (this.survival !== null) {
      this.ui.setHudNote(this.survival.hudNote(this.npcs.finishedCount, this.clock.raceMs))
      return
    }
    if (this.director.currentMode !== "solo" || this.director.soloKind !== "trial") {
      this.ui.setHudNote(null)
      return
    }
    const reach = medalInReach(this.course.id, this.clock.raceMs)
    this.ui.setHudNote(
      reach === null
        ? "衝向終點！"
        : `${MEDAL_LABELS[reach.medal]}目標 ${formatTime(reach.targetMs)}`,
    )
  }

  /** Writes a finished run to the leaderboard. */
  private recordFinish(medal: Medal | null): RunOutcome {
    const outcome = recordRun(this.board, this.course.id, {
      timeMs: Math.round(this.clock.raceMs),
      date: today(),
      medal,
    })
    this.board = outcome.board
    saveLeaderboard(this.board)
    return outcome
  }

  /** Time-trial cards show the best medal and time on each course. */
  private refreshCourseBadges(): void {
    const badges: Record<string, string> = {}
    for (const course of this.courses) {
      const best = this.board.courses[course.id]?.[0]
      const medal = this.board.medals[course.id]
      if (best === undefined) continue
      badges[course.id] =
        `${medal === undefined ? "" : `${MEDAL_LABELS[medal]} `}${formatTime(best.timeMs)}`
    }
    this.ui.setCourseBadges(badges)
  }

  /**
   * Whom the camera follows: the player, or — once they are out of the
   * tournament or home for this round — whoever leads the racers still running.
   */
  private followTarget(nowMs: number): RunnerSim {
    const run = this.survival
    const watchOthers =
      run !== null &&
      this.npcs.size > 0 &&
      (!this.runner.active || (run.playerFinished && nowMs >= this.watchAfterMs))
    if (!watchOthers) {
      this.watching = null
      return this.runner.sim
    }
    if (this.watching === null || nowMs >= this.watchPickAtMs) {
      this.watching = this.npcs.leader() ?? this.runner.sim
      this.watchPickAtMs = nowMs + WATCH_REPICK_MS
    }
    return this.watching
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
    // The tip is about a desktop browser setting; phones have nothing to switch on.
    this.ui.showGpuWarning(software && !this.coarsePointer)
    if (software && this.settings.quality === null) this.setQuality("low")
  }

  /** Esc pauses a solo race and resumes it again. Party races cannot pause. */
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.code === "Escape") {
      if (!event.repeat) this.escape()
      return
    }
    // Any other key skips the course fly-over or the ceremony.
    this.intro?.skip()
    if (this.podium !== null && !this.podium.finished) this.podium.skip()
  }

  /**
   * One Esc press. With the pointer locked the browser spends Esc on
   * releasing the lock and may or may not pass the key on, so both paths end
   * here and a second report of the same press within half a second is dropped.
   */
  private escape(): void {
    const now = performance.now()
    if (now - this.lastEscapeMs < ESCAPE_DEDUPE_MS) return
    this.lastEscapeMs = now
    if (this.intro !== null) {
      this.intro.skip()
      return
    }
    if (this.podium !== null && !this.podium.finished) {
      this.podium.skip()
      return
    }
    if (this.ui.currentScreen === "share") {
      this.ui.closeShare()
      return
    }
    if (this.tournamentEscape()) return
    if (this.paused) {
      this.resume()
      return
    }
    this.pauseRace()
  }

  /** Pauses a running solo race (no-op otherwise: menus, results, party races). */
  private pauseRace(): void {
    if (this.paused) return
    const phase = this.clock.phase
    const running = phase === "countdown" || phase === "racing"
    if (!running || this.director.currentMode !== "solo" || this.ui.currentScreen !== "hud") return
    this.paused = true
    this.audio.stopMusic()
    this.ui.show("pause")
  }

  // ---- mouse look (pointer lock) --------------------------------------------------

  /** The mouse steers the camera (cursor hidden) only while racing on the HUD. */
  private wantsPointerLock(): boolean {
    if (this.coarsePointer || this.touch.active) return false
    if (this.paused || this.ui.currentScreen !== "hud") return false
    const phase = this.clock.phase
    return phase === "countdown" || phase === "racing"
  }

  private readonly onClick = (): void => {
    if (this.wantsPointerLock()) this.input.requestPointerLock()
    if (this.touch.active && this.ui.currentScreen === "hud") enterPhoneFullscreen()
  }

  private readonly onPointerLockChange = (): void => {
    const released = this.releasingLock
    this.releasingLock = false
    // Losing the lock mid-race without the game asking means the player hit Esc.
    if (!this.input.pointerLocked && !released && this.wantsPointerLock()) this.escape()
  }

  /** Every frame: let go of the mouse as soon as a menu or results panel is up. */
  private syncPointerLock(): void {
    const wanted = this.wantsPointerLock()
    if (!wanted && this.input.pointerLocked) {
      this.releasingLock = true
      this.input.exitPointerLock()
    }
    this.ui.setLockHint(wanted && !this.input.pointerLocked)
    const screen = this.ui.currentScreen
    this.audio.setMenuMusic(screen !== null && MENU_MUSIC_SCREENS.has(screen))
    const phase = this.clock.phase
    this.wakeLock.want(
      !this.paused &&
        this.ui.currentScreen === "hud" &&
        (phase === "countdown" || phase === "racing"),
    )
    // A thumb still on the stick when a menu opens must not keep running.
    if (this.touch.active && (this.paused || this.ui.currentScreen !== "hud")) this.touch.release()
  }

  /**
   * Esc between tournament rounds: skips the full-screen word, and once the
   * tournament is over takes the final results straight back to the menu.
   */
  private tournamentEscape(): boolean {
    if (this.survival === null) return false
    if (this.roundNext !== null) {
      this.ui.hideBanner()
      this.flushBanner()
      return true
    }
    if (this.survival.over && this.ui.currentScreen === "round") {
      this.leaveSolo()
      this.director.backToMenu()
      this.refreshCourseBadges()
      return true
    }
    return false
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
    if (this.director.currentMode === "party" && !this.party.connected) return
    // A party clock follows the server, so only a solo countdown waits.
    if ((this.warming !== null || this.intro !== null) && this.director.currentMode === "solo")
      return
    // Advance the clock first: it owns the world time every obstacle and NPC is
    // sampled at, so the snapshot below must be taken after the step.
    const tick = this.clock.tick(dt, this.director.currentMode === "solo")
    const world = createWorldSnapshot(this.course, this.clock.worldTimeSec, this.tiles)
    if (this.clock.phase === "countdown" || tick.started) this.ui.setCountdown(tick.label)
    if (tick.started) {
      this.ui.resetControlsHint(5000)
      this.audio.play("go")
      globalThis.setTimeout(() => this.ui.setCountdown(null), 450)
    }
    const run = this.survival
    const playerHome = run?.playerFinished === true
    if (this.clock.phase === "racing" && !playerHome) this.ui.setTimer(this.clock.raceMs)
    if (this.director.currentMode === "party")
      this.ui.setPartyRoomTime(this.party.context?.roomExpiresAtMs, this.clock.serverNowMs)

    const locked = this.clock.locked
    // A player who is home stands still while the rest of the field races on.
    const playerLocked = locked || playerHome
    const manual = this.input.sample(this.orbit.yaw, playerLocked)
    const active = this.runner.active
    // The QA autopilot obeys the same lock, so its times are real race times.
    if (active && !playerLocked) {
      const events = this.runner.step(world, this.clock.worldTimeSec, dt, manual)
      this.animatePads(events)
      if (applyEvents(events, this.ports, true).finished && this.clock.phase === "racing") {
        if (run === null) this.finishRace()
        else this.playerFinishedRound(run)
      }
    }

    if (this.input.consumeRespawn() && this.clock.phase === "racing" && active && !playerHome) {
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
      this.touchTiles(world, active ? [this.runner.sim, ...this.npcs.sims()] : this.npcs.sims())

    const finishedParty = this.director.currentMode === "party" && this.clock.phase === "finished"
    runCrowdPass(
      active && !finishedParty ? this.runner.sim : null,
      this.npcs,
      this.remotes,
      this.ports,
    )

    if (this.clock.phase === "racing") {
      if (run !== null) this.checkRound(run)
      else if (this.director.soloKind === "trial") this.updateHudNote()
    }
  }

  private finishRace(): void {
    if (this.director.currentMode === "party") {
      const sim = this.runner.sim
      this.party.send({
        type: "state",
        p: [sim.position.x, sim.position.y, sim.position.z],
        v: [sim.velocity.x, sim.velocity.y, sim.velocity.z],
        yaw: sim.yaw,
        st: sim.state,
        cp: sim.checkpoint,
      })
    }
    this.clock.finish()
    this.effects.finish(this.runner.sim.position)
    this.audio.play("finish")
    this.audio.stopMusic()
    this.party.send({ type: "finish", timeMs: Math.round(this.clock.raceMs) })
    if (this.director.currentMode === "solo") this.showFinishScreen()
    else this.ui.setPartyStatus("已完成，等待其他玩家…", true)
  }

  private showFinishScreen(): void {
    if (this.director.currentMode === "party") {
      const results = this.director.raceResults
      if (results.length === 0) return
      const own = results.find((r) => r.id === this.selfId)
      const match = this.party.context?.match
      const standings = match === undefined ? [] : matchStandings(match)
      const final = match?.rounds.length === 3
      const view: FinishView = {
        title: final ? "三關總結算" : `第 ${(match?.roundIndex ?? 0) + 1} 關結算`,
        timeMs: own?.timeMs ?? 0,
        note: final
          ? "同分依序比較冠軍次數、亞軍次數、有效完賽總時間，再依加入順序。未完賽不得分。"
          : "第一名完賽後限 10 秒；時間到未完賽不得分。所有玩家繼續下一關。",
        medal: null,
        listTitle: final ? "最終積分排名" : "本關排名與累積積分",
        rows: final
          ? standings.map((r) => ({
              place: r.place,
              name: `${r.name}${r.bot ? " [AI]" : ""}`,
              detail: `${r.points} 分`,
              self: r.id === this.selfId,
            }))
          : results.map((r) => ({
              place: r.place,
              name: r.name,
              detail: `${r.timeMs === null ? "未完賽" : formatTime(r.timeMs)} · +${pointsFor(r.place, r.timeMs)} 分 · 總計 ${standings.find((s) => s.id === r.id)?.points ?? 0} 分`,
              self: r.id === this.selfId,
            })),
      }
      this.ui.showPartyMatch(match)
      if (final && match !== undefined) {
        const key = `${this.party.context?.roomInstanceId}:${this.party.context?.raceId}`
        if (this.partyCeremonyKey !== key) {
          this.partyCeremonyKey = key
          const places: PodiumPlace[] = standings.slice(0, 3).map((row, index) => {
            const entrant = match.entrants.find((p) => p.id === row.id)
            const color = entrant?.colorIndex ?? match.entrants.findIndex((p) => p.id === row.id)
            const look =
              row.id === this.selfId
                ? {
                    ...loadProfile(),
                    color: RUNNER_COLORS[color % RUNNER_COLORS.length] ?? RUNNER_COLORS[0],
                  }
                : npcLook(row.name, color)
            return {
              name: `${row.name}${row.bot ? " [AI]" : ""}`,
              look: index === 0 ? { ...look, hat: "crown" } : look,
            }
          })
          // Give round three its own score sheet before the original ceremony.
          this.ui.showFinish({
            ...view,
            title: "第三關結算",
            listTitle: "本關排名與累積積分",
            rows: results.map((r) => ({
              place: r.place,
              name: r.name,
              detail: `${r.timeMs === null ? "未完賽" : formatTime(r.timeMs)} · +${pointsFor(r.place, r.timeMs)} 分 · 總計 ${standings.find((s) => s.id === r.id)?.points ?? 0} 分`,
              self: r.id === this.selfId,
            })),
          })
          this.afterBanner(() => {
            this.presentPodium(places, standings[0]?.name ?? "")
            this.partyPodiumView = view
          })
          return
        }
        if (this.partyPodiumView !== null) return
      }
      this.ui.showFinish(view)
      return
    }
    const timeMs = Math.round(this.clock.raceMs)
    const trial = this.director.currentMode === "solo" && this.director.soloKind === "trial"
    const medal = trial ? medalFor(this.course.id, timeMs) : null
    const outcome = this.recordFinish(medal)
    this.refreshCourseBadges()
    if (trial) {
      const runs = this.board.courses[this.course.id] ?? []
      this.ui.showFinish({
        title: medal === null ? "抵達終點！" : `拿到${MEDAL_LABELS[medal]}！`,
        timeMs,
        note: medalHint(this.course.id, timeMs, medal, outcome),
        medal,
        listTitle: `${this.course.name}　最佳紀錄`,
        rows: runs.map((record, index) => ({
          place: index + 1,
          name: formatTime(record.timeMs),
          detail: record.date,
          self: index + 1 === outcome.rank,
          ...(record.medal === null
            ? {}
            : { tag: { text: MEDAL_LABELS[record.medal], tone: record.medal } }),
        })),
      })
      return
    }
    const results =
      this.director.raceResults.length > 0
        ? this.director.raceResults
        : rankFinishers([
            { id: localFinisherId(0), name: this.director.playerName, timeMs },
            ...this.npcs.finishers(1),
          ])
    const selfIds = new Set<string>([String(localFinisherId(0)), String(this.selfId ?? "")])
    this.ui.showFinish({
      title: "抵達終點！",
      timeMs,
      note: bestNote(timeMs, outcome),
      medal: null,
      listTitle: null,
      rows: results.map((result) => ({
        place: result.place,
        name: result.name,
        detail: result.timeMs === null ? "—" : formatTime(result.timeMs),
        self: selfIds.has(String(result.id)),
      })),
    })
  }

  private get renderScale(): number {
    return RENDER_SCALES[this.renderScaleStep] ?? 1
  }

  /** A phone call, a notification, switching apps: a solo race waits on the pause screen. */
  private readonly onVisibilityChange = (): void => {
    this.audio.setHidden(document.hidden)
    if (document.hidden) this.pauseRace()
  }

  /** Starts (or resumes) the sound; harmless to call on every click. */
  private readonly onAudioGesture = (): void => this.unlockAudio()

  private unlockAudio(): void {
    try {
      this.audio.unlock()
    } catch {
      // No WebAudio in this browser: the game runs silent.
    }
  }

  private trackFrameRate(dt: number): void {
    const racing = this.clock.phase === "racing" && !this.paused
    const autoQuality = this.settings.quality === null
    if (this.fpsMeter.frame(dt, racing && autoQuality)) {
      const next = lowerQuality(this.quality)
      if (next !== null) {
        this.setQuality(next)
        this.ui.toast(`畫面較卡，畫質已自動調為「${QUALITY_PRESETS[next].label}」`)
      } else if (this.renderScaleStep < RENDER_SCALES.length - 1) {
        // Already on low: draw fewer pixels rather than let a weak phone stutter.
        this.renderScaleStep += 1
        this.setQuality(this.quality)
        this.ui.toast("畫面較卡，已自動降低解析度")
      }
    }
    const show = this.fpsFromUrl || this.settings.showFps
    if (show)
      this.ui.setFps(
        `${Math.round(this.fpsMeter.fps)} FPS · 畫質${QUALITY_PRESETS[this.quality].label}`,
      )
  }

  private render(dt: number, nowMs: number): void {
    const finishView =
      this.director.currentMode === "party"
        ? this.ui.setPartyFinishCountdown(
            this.party.connected ? this.party.context?.match : undefined,
            this.clock.serverNowMs,
          )
        : null
    const finishCue = this.finishCountdownAudio.update(finishView)
    if (finishCue !== null) this.audio.play(finishCue)
    this.trackFrameRate(dt)
    this.syncPointerLock()
    this.courseView.update(this.clock.worldTimeSec, this.reducedMotion, this.tiles)
    this.ambient.update(nowMs / 1000, this.kit.camera.position, this.reducedMotion)
    this.runner.render(dt)
    this.npcs.render(dt)
    this.remotes.render(nowMs, dt)
    this.effects.update(dt)

    const sim = this.followTarget(nowMs)
    this.orbit = updateOrbit(this.orbit, this.input.takeOrbitDelta(), sim.velocity, dt)
    const pose = this.flyPodium(dt) ?? (this.warming === null ? this.flyIntro(dt) : null)
    const focus = pose ?? sim.position
    if (pose === null) {
      this.camera.update(sim.position, sim.velocity, this.orbit, dt, this.reducedMotion)
    }
    // The shadow-casting sun follows whatever the camera is looking at.
    this.kit.sun.position.set(focus.x + 28, 46, focus.z - 18)
    this.kit.sun.target.position.set(focus.x, 0, focus.z)
    this.kit.sun.target.updateMatrixWorld()

    if (this.clock.phase === "racing") this.updatePlace()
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

  /** "第 3 名 / 8" by distance along the route; hidden while only watching. */
  private updatePlace(): void {
    if (this.survival?.playerFinished === true) return
    if (!this.runner.active) {
      this.ui.setPlace("")
      return
    }
    if (this.director.currentMode === "party") {
      this.ui.setPlace(
        placementLabel(this.runner.sim.position.z, [
          ...this.npcs.progress(),
          ...this.remotes.progress(),
        ]),
      )
      return
    }
    this.ui.setPlace(
      placementLabel(
        routeProgress(this.course, this.runner.sim.position),
        this.npcs.routeProgress(),
      ),
    )
  }

  dispose(): void {
    this.ui.dispose()
    this.unbindViewport()
    this.clearRoundTimer()
    this.loop.stop()
    globalThis.removeEventListener("keydown", this.onKeyDown)
    document.removeEventListener("click", this.onClick)
    document.removeEventListener("click", this.onAudioGesture, true)
    globalThis.removeEventListener("keydown", this.onAudioGesture, true)
    document.removeEventListener("visibilitychange", this.onVisibilityChange)
    this.wakeLock.want(false)
    document.removeEventListener("pointerlockchange", this.onPointerLockChange)
    this.input.exitPointerLock()
    this.input.detach(this.ui.canvas)
    this.party.suspend()
    this.audio.dispose()
    this.effects.dispose()
    this.runner.dispose()
    this.npcs.dispose()
    this.remotes.clear()
    this.courseView.dispose()
    this.kit.dispose()
  }
}

/** The full-screen word when a tournament round ends (規劃書 4.3). */
function roundBanner(summary: RoundSummary): {
  readonly text: string
  readonly tone: "good" | "bad" | "gold" | "plain"
} {
  switch (summary.verdict) {
    case "qualified":
      return { text: "晉級！", tone: "good" }
    case "eliminated":
      return { text: "淘汰", tone: "bad" }
    case "champion":
      return { text: "冠軍！", tone: "gold" }
    case "finalist":
      return { text: "比賽結束", tone: "plain" }
    case "spectator":
      return summary.timedOut
        ? { text: "時間到！", tone: "plain" }
        : { text: summary.final ? "比賽結束" : "名額已滿", tone: "plain" }
    default:
      return summary.verdict
  }
}

/** 晉級 / 淘汰 in the early rounds; the final names its top three instead. */
function roundTag(place: number, qualified: boolean, final: boolean): Pick<ResultRow, "tag"> {
  if (!final)
    return { tag: qualified ? { text: "晉級", tone: "good" } : { text: "淘汰", tone: "bad" } }
  if (place === 1) return { tag: { text: "冠軍", tone: "gold" } }
  if (place === 2) return { tag: { text: "亞軍", tone: "silver" } }
  if (place === 3) return { tag: { text: "季軍", tone: "bronze" } }
  return {}
}

/** Race finish note: how the time compares with this course's records. */
function bestNote(timeMs: number, outcome: RunOutcome): string {
  const previous = outcome.previousBestMs
  if (previous === null) return "已記錄這張關卡的第一筆成績，下次挑戰更快吧！"
  if (outcome.rank === 1) return `刷新這關的最佳紀錄，快了 ${formatTime(previous - timeMs)}！`
  const rank = outcome.rank === null ? "" : `（這次排第 ${outcome.rank}）`
  return `這關的最佳紀錄：${formatTime(previous)}${rank}`
}

/** Time-trial note: the medal earned and how far off the next one was. */
function medalHint(
  courseId: string,
  timeMs: number,
  medal: Medal | null,
  outcome: RunOutcome,
): string {
  const targets = targetsFor(courseId)
  const best = outcome.rank === 1 && outcome.previousBestMs !== null ? "刷新最佳紀錄！" : ""
  if (medal === "gold") return `${best}最高等級的金牌，太厲害了！`
  const better = MEDALS[medal === null ? MEDALS.length - 1 : MEDALS.indexOf(medal) - 1]
  if (targets === null || better === undefined) return best
  const gap = ((timeMs - targets[better]) / 1000).toFixed(1)
  const first = outcome.newMedal && medal !== null ? `第一次在這關拿到${MEDAL_LABELS[medal]}！` : ""
  return `${best}${first}再快 ${gap} 秒就能拿到${MEDAL_LABELS[better]}。`
}
