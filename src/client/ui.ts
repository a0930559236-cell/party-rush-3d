/**
 * DOM overlay: every screen in DESIGN.md section 8.
 * The renderer owns the canvas; this owns everything drawn on top of it.
 */

import { RUNNER_COLORS } from "../shared/course"
import type { RaceResult, RoomPhase, RoomSnapshot } from "../shared/room"
import type { Profile, QualityLevel, Settings } from "./storage"
import type { Screen } from "./ui-template"
import { escapeHtml, formatTime, query, SCREENS, TEMPLATE } from "./ui-template"

export { formatTime, MissingElementError } from "./ui-template"

export type UiHandlers = {
  onPlaySolo(name: string, colorIndex: number, courseId: string): void
  onPlayOnline(name: string, colorIndex: number, code: string | null): void
  onReady(ready: boolean): void
  onLeaveLobby(): void
  onRestart(): void
  onBackToMenu(): void
  onToggleSound(muted: boolean): void
  onProfileChange(profile: Profile): void
  onQualityChange(level: QualityLevel | null): void
  onShowFpsChange(show: boolean): void
  onResume(): void
}

/** One card on the course-select screen. */
export type CourseCard = {
  readonly id: string
  readonly name: string
  readonly blurb: string
  /** Two colours for the card's preview gradient. */
  readonly colors: readonly [string, string]
}

export type UiOptions = {
  /** Show the online button and room-code field (a multiplayer server is configured). */
  readonly online: boolean
  readonly profile: Profile
  readonly settings: Settings
  readonly courses: readonly CourseCard[]
}

const DEFAULT_NAME = "玩家"

export class Ui {
  readonly canvas: HTMLCanvasElement
  private readonly root: HTMLElement
  private readonly handlers: UiHandlers
  private colorIndex: number
  private hintTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private toastTimer: ReturnType<typeof globalThis.setTimeout> | null = null

  constructor(root: HTMLElement, handlers: UiHandlers, options: UiOptions) {
    this.root = root
    this.handlers = handlers
    root.innerHTML = TEMPLATE
    this.canvas = query<HTMLCanvasElement>(root, "#stage")
    this.colorIndex = options.profile.colorIndex % RUNNER_COLORS.length
    query<HTMLInputElement>(root, "#name-input").value = options.profile.name
    query<HTMLElement>(root, "#play-online").hidden = !options.online
    query<HTMLElement>(root, "#room-field").hidden = !options.online
    this.buildColorRow()
    this.buildCourseList(options.courses)
    this.setQualitySelection(options.settings.quality)
    query<HTMLInputElement>(root, "#fps-toggle").checked = options.settings.showFps
    this.setSoundLabel(options.settings.muted)
    this.wire()
  }

  private get playerName(): string {
    const raw = query<HTMLInputElement>(this.root, "#name-input").value.trim()
    return raw === "" ? DEFAULT_NAME : raw
  }

  private emitProfile(): void {
    const raw = query<HTMLInputElement>(this.root, "#name-input").value.trim()
    this.handlers.onProfileChange({ name: raw, colorIndex: this.colorIndex })
  }

  private buildColorRow(): void {
    const row = query<HTMLDivElement>(this.root, "#color-row")
    RUNNER_COLORS.forEach((color, index) => {
      const swatch = document.createElement("button")
      swatch.type = "button"
      swatch.className = "swatch"
      swatch.style.setProperty("--swatch", color)
      swatch.setAttribute("aria-label", `顏色 ${index + 1}`)
      swatch.setAttribute("aria-pressed", String(index === this.colorIndex))
      swatch.addEventListener("click", () => {
        this.colorIndex = index
        for (const other of row.querySelectorAll(".swatch"))
          other.setAttribute("aria-pressed", "false")
        swatch.setAttribute("aria-pressed", "true")
        this.emitProfile()
      })
      row.append(swatch)
    })
  }

  private buildCourseList(courses: readonly CourseCard[]): void {
    const list = query<HTMLDivElement>(this.root, "#course-list")
    courses.forEach((course, index) => {
      const card = document.createElement("button")
      card.type = "button"
      card.className = "course-card"
      card.style.setProperty("--card-a", course.colors[0])
      card.style.setProperty("--card-b", course.colors[1])
      card.innerHTML = `<span class="course-card__preview"><span class="course-card__index">${index + 1}</span></span><span class="course-card__name">${escapeHtml(course.name)}</span><span class="course-card__blurb">${escapeHtml(course.blurb)}</span>`
      card.addEventListener("click", () => {
        this.handlers.onPlaySolo(this.playerName, this.colorIndex, course.id)
      })
      list.append(card)
    })
  }

  private wire(): void {
    const nameInput = query<HTMLInputElement>(this.root, "#name-input")
    const roomInput = query<HTMLInputElement>(this.root, "#room-input")
    const name = (): string => this.playerName
    nameInput.addEventListener("change", () => this.emitProfile())

    query<HTMLButtonElement>(this.root, "#play-solo").addEventListener("click", () => {
      this.emitProfile()
      this.show("courses")
    })
    query<HTMLButtonElement>(this.root, "#courses-back").addEventListener("click", () =>
      this.show("start"),
    )
    query<HTMLButtonElement>(this.root, "#open-settings").addEventListener("click", () =>
      this.show("settings"),
    )
    query<HTMLButtonElement>(this.root, "#settings-back").addEventListener("click", () =>
      this.show("start"),
    )
    for (const option of this.root.querySelectorAll<HTMLButtonElement>("[data-quality]")) {
      option.addEventListener("click", () => {
        const value = option.dataset.quality
        const level = value === "high" || value === "medium" || value === "low" ? value : null
        this.setQualitySelection(level)
        this.handlers.onQualityChange(level)
      })
    }
    const fpsToggle = query<HTMLInputElement>(this.root, "#fps-toggle")
    fpsToggle.addEventListener("change", () => this.handlers.onShowFpsChange(fpsToggle.checked))
    query<HTMLButtonElement>(this.root, "#resume-btn").addEventListener("click", () =>
      this.handlers.onResume(),
    )
    query<HTMLButtonElement>(this.root, "#pause-restart-btn").addEventListener("click", () =>
      this.handlers.onRestart(),
    )
    query<HTMLButtonElement>(this.root, "#pause-menu-btn").addEventListener("click", () =>
      this.handlers.onBackToMenu(),
    )
    query<HTMLButtonElement>(this.root, "#play-online").addEventListener("click", () => {
      const code = roomInput.value.trim().toUpperCase()
      this.handlers.onPlayOnline(name(), this.colorIndex, code === "" ? null : code)
    })
    query<HTMLButtonElement>(this.root, "#ready-btn").addEventListener("click", (event) => {
      const button = event.currentTarget
      if (!(button instanceof HTMLButtonElement)) return
      const next = button.dataset.ready !== "true"
      button.dataset.ready = String(next)
      button.textContent = next ? "等待其他人…" : "我準備好了"
      this.handlers.onReady(next)
    })
    query<HTMLButtonElement>(this.root, "#leave-btn").addEventListener("click", () =>
      this.handlers.onLeaveLobby(),
    )
    query<HTMLButtonElement>(this.root, "#restart-btn").addEventListener("click", () =>
      this.handlers.onRestart(),
    )
    query<HTMLButtonElement>(this.root, "#menu-btn").addEventListener("click", () =>
      this.handlers.onBackToMenu(),
    )
    query<HTMLButtonElement>(this.root, "#error-reload").addEventListener("click", () =>
      globalThis.location.reload(),
    )

    const sound = query<HTMLButtonElement>(this.root, "#sound-toggle")
    sound.addEventListener("click", () => {
      const muted = sound.getAttribute("aria-pressed") !== "true"
      this.setSoundLabel(muted)
      this.handlers.onToggleSound(muted)
    })
  }

  private setSoundLabel(muted: boolean): void {
    const sound = query<HTMLButtonElement>(this.root, "#sound-toggle")
    sound.setAttribute("aria-pressed", String(muted))
    sound.textContent = muted ? "音效：關" : "音效：開"
  }

  /** Highlights the chosen preset; null = automatic. */
  setQualitySelection(level: QualityLevel | null): void {
    const chosen = level ?? "auto"
    for (const option of this.root.querySelectorAll<HTMLButtonElement>("[data-quality]")) {
      option.setAttribute("aria-pressed", String(option.dataset.quality === chosen))
    }
  }

  /** Shows the software-rendering warning on the start screen. */
  showGpuWarning(show: boolean): void {
    query<HTMLElement>(this.root, "#gpu-warning").hidden = !show
  }

  setGpuName(text: string): void {
    query<HTMLElement>(this.root, "#gpu-name").textContent = text
  }

  /** null hides the counter. */
  setFps(text: string | null): void {
    const element = query<HTMLElement>(this.root, "#fps")
    element.hidden = text === null
    if (text !== null) element.textContent = text
  }

  toast(message: string): void {
    const element = query<HTMLElement>(this.root, "#toast")
    element.textContent = message
    element.hidden = false
    if (this.toastTimer !== null) globalThis.clearTimeout(this.toastTimer)
    this.toastTimer = globalThis.setTimeout(() => {
      element.hidden = true
    }, 4000)
    this.announce(message)
  }

  get currentScreen(): Screen | null {
    for (const name of SCREENS) {
      if (!query<HTMLElement>(this.root, `[data-screen="${name}"]`).hidden) return name
    }
    return null
  }

  show(screen: Screen): void {
    for (const name of SCREENS) {
      const section = query<HTMLElement>(this.root, `[data-screen="${name}"]`)
      section.hidden = name !== screen
    }
    if (screen === "hud") this.resetControlsHint()
  }

  /** The HUD and the countdown overlay live together; the countdown can be shown over it. */
  private resetControlsHint(): void {
    const hint = query<HTMLElement>(this.root, "#controls-hint")
    hint.classList.remove("controls-hint--faded")
    if (this.hintTimer !== null) globalThis.clearTimeout(this.hintTimer)
    this.hintTimer = globalThis.setTimeout(() => hint.classList.add("controls-hint--faded"), 6000)
  }

  setTimer(milliseconds: number): void {
    query<HTMLElement>(this.root, "#timer").textContent = formatTime(milliseconds)
  }

  setCheckpoints(current: number, total: number): void {
    const pips = query<HTMLElement>(this.root, "#pips")
    if (pips.childElementCount !== total) {
      pips.replaceChildren()
      for (let index = 0; index < total; index += 1) {
        const pip = document.createElement("span")
        pip.className = "pip"
        pips.append(pip)
      }
    }
    pips.querySelectorAll(".pip").forEach((pip, index) => {
      pip.classList.toggle("pip--on", index < current)
    })
  }

  setPlace(text: string): void {
    query<HTMLElement>(this.root, "#place").textContent = text
  }

  setCountdown(value: string | null): void {
    const element = query<HTMLElement>(this.root, "#countdown")
    if (value === null) {
      element.hidden = true
      return
    }
    element.hidden = false
    element.textContent = value
    element.classList.remove("countdown--pop")
    void element.offsetWidth
    element.classList.add("countdown--pop")
    this.announce(value)
  }

  setRoom(snapshot: RoomSnapshot, selfName: string): void {
    query<HTMLElement>(this.root, "#room-code").textContent = snapshot.code
    const list = query<HTMLElement>(this.root, "#player-list")
    list.replaceChildren()
    for (const player of snapshot.players) {
      const item = document.createElement("li")
      item.className = `player${player.ready ? " player--ready" : ""}`
      const color = RUNNER_COLORS[player.colorIndex % RUNNER_COLORS.length] ?? RUNNER_COLORS[0]
      item.innerHTML = `<span class="player__dot" style="--dot:${color}"></span><span class="player__name">${escapeHtml(player.name)}${player.name === selfName ? "（你）" : ""}</span><span class="player__state">${player.ready ? "已準備" : "等待中"}</span>`
      list.append(item)
    }
  }

  setPhaseHint(phase: RoomPhase): void {
    const hint = query<HTMLElement>(this.root, ".screen--lobby .panel__hint")
    hint.textContent =
      phase === "countdown"
        ? "所有人都準備好了，比賽即將開始！"
        : "把房號告訴朋友。所有人都按下準備後，比賽就會開始。"
  }

  showFinish(timeMs: number, note: string, results: readonly RaceResult[]): void {
    query<HTMLElement>(this.root, "#finish-time").textContent = formatTime(timeMs)
    query<HTMLElement>(this.root, "#finish-note").textContent = note
    const list = query<HTMLElement>(this.root, "#results")
    list.replaceChildren()
    for (const result of results) {
      const item = document.createElement("li")
      item.className = "results__row"
      item.innerHTML = `<span class="results__place">${result.place}</span><span class="results__name">${escapeHtml(result.name)}</span><span class="results__time">${result.timeMs === null ? "—" : formatTime(result.timeMs)}</span>`
      list.append(item)
    }
    this.show("finish")
    this.announce(`完成時間 ${formatTime(timeMs)}`)
  }

  showError(message: string): void {
    query<HTMLElement>(this.root, "#error-message").textContent = message
    this.show("error")
  }

  announce(message: string): void {
    query<HTMLElement>(this.root, "#live").textContent = message
  }

  resetReadyButton(): void {
    const button = query<HTMLButtonElement>(this.root, "#ready-btn")
    button.dataset.ready = "false"
    button.textContent = "我準備好了"
  }
}
