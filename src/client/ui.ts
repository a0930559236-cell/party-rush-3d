/**
 * DOM overlay: every screen in DESIGN.md section 8.
 * The renderer owns the canvas; this owns everything drawn on top of it.
 */

import type { Hat, Pattern } from "../shared/cosmetics"
import { HAT_LABELS, HATS, PATTERN_LABELS, PATTERNS } from "../shared/cosmetics"
import { RUNNER_COLORS } from "../shared/course"
import type { Medal } from "../shared/medals"
import { MEDAL_LABELS } from "../shared/medals"
import type { RivalStrength } from "../shared/npc"
import { RIVAL_STRENGTHS } from "../shared/npc"
import { type MatchSettings, matchStandings, type PartyMatch } from "../shared/party-match"
import type { RoomPhase, RoomSnapshot } from "../shared/room"
import { type FinishCountdownView, finishCountdownView } from "./finish-countdown"
import { OutfitPreview } from "./outfit-preview"
import type { PartyAuthority } from "./party-link"
import { displayUrl, qrSvg, shareUrl } from "./share-screen"
import type { Profile, QualityLevel, Settings } from "./storage"
import type { Screen } from "./ui-template"
import { escapeHtml, formatTime, query, SCREENS, TEMPLATE } from "./ui-template"

export { formatTime, MissingElementError } from "./ui-template"

/** The modes that start from the course-select screen. */
export type CourseMode = "race" | "trial"

/** What the main menu's mode cards lead to; the name screen adapts to it. */
export type PlayerMode = "survival" | CourseMode | "online"

const isTypingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement

const PLAYER_MODE_LABELS: Readonly<Record<PlayerMode, string>> = {
  survival: "生存淘汰",
  race: "競速闖關",
  trial: "限時挑戰",
  online: "線上多人",
}

export type UiHandlers = {
  /** The title screen was clicked or a key pressed: the first user gesture (sound, music). */
  onTitleEnter(): void
  onPlaySolo(name: string, colorIndex: number, courseId: string, mode: CourseMode): void
  onPlaySurvival(name: string, colorIndex: number): void
  /** The title screen's click when the page was opened with a demo shortcut (?mode=…). */
  onPlayShortcut(name: string, colorIndex: number): void
  onRivalsChange(strength: RivalStrength): void
  onRoundNext(): void
  onRoundRetry(): void
  onOpenRecords(): void
  onClearRecords(): void
  onPlayOnline(
    name: string,
    colorIndex: number,
    code: string | null,
    settings?: MatchSettings,
  ): void
  onReady(ready: boolean): void
  onPartyStart?(): void
  onPartyClose?(): void
  onPartyAI?(count: number): void
  onCancelOnline?(): void
  onLeaveLobby(): void
  onRestart(): void
  onBackToMenu(): void
  onToggleSound(muted: boolean): void
  onMusicVolumeChange(volume: number): void
  onSfxVolumeChange(volume: number): void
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

/** One line of a results table. */
export type ResultRow = {
  readonly place: number
  readonly name: string
  /** Right-hand column: a time, a date… */
  readonly detail: string
  readonly self?: boolean
  /** Small label after the name, e.g. 晉級 / 淘汰. */
  readonly tag?: {
    readonly text: string
    readonly tone: "good" | "bad" | "gold" | "silver" | "bronze"
  }
}

export type FinishView = {
  readonly title: string
  readonly timeMs: number
  readonly note: string
  readonly medal: Medal | null
  /** Heading over the table; null hides it. */
  readonly listTitle: string | null
  readonly rows: readonly ResultRow[]
}

export type RoundView = {
  readonly kicker: string
  readonly title: string
  readonly note: string
  readonly rows: readonly ResultRow[]
  /** Label of the main button (下一回合、觀戰下一回合、再玩一次…). */
  readonly next: string
  /** Offer 「重新挑戰」 as well (the player was knocked out). */
  readonly retry: boolean
  /** The tournament is over: Esc goes back to the menu, and the button says so. */
  readonly escToMenu: boolean
}

export type BannerTone = "good" | "bad" | "gold" | "plain"

/** One course's tab on the leaderboard screen. */
export type RecordsTab = {
  readonly id: string
  readonly name: string
  /** "最佳獎牌：金牌", or "" when none yet. */
  readonly medal: string
  readonly rows: readonly ResultRow[]
}

export type RecordsView = {
  readonly championships: number
  readonly tabs: readonly RecordsTab[]
}

const COURSE_TITLES: Readonly<Record<CourseMode, string>> = {
  race: "競速闖關：選擇關卡",
  trial: "限時挑戰：選擇關卡",
}

const DEFAULT_NAME = "玩家"

/** Scrolls a results table so the player's own row is in view (needs layout: call after show). */
function revealSelf(list: HTMLElement): void {
  const row = list.querySelector<HTMLElement>(".results__row--self")
  if (row === null) {
    list.scrollTop = 0
    return
  }
  list.scrollTop = Math.max(0, row.offsetTop - (list.clientHeight - row.offsetHeight) / 2)
}

export class Ui {
  readonly canvas: HTMLCanvasElement
  private readonly root: HTMLElement
  private readonly handlers: UiHandlers
  private colorIndex: number
  private hintTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  /** 開始遊戲 runs a demo shortcut instead of opening the mode list. */
  private shortcut = false
  /** The template opens on the title screen. */
  private screen: Screen | null = "title"
  private playerMode: PlayerMode = "race"
  /** Where 完成 on the outfit screen goes back to. */
  private outfitReturn: "start" | "player" = "start"
  private toastTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private bannerTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private courseMode: CourseMode = "race"
  private hat: Hat
  private pattern: Pattern
  private preview: OutfitPreview | null = null
  private records: RecordsView = { championships: 0, tabs: [] }
  private recordsTab = 0
  private clearTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private partyMode = false
  private authority: PartyAuthority | null = null
  private partyOnline = false
  private roomSnapshot: RoomSnapshot | null = null
  private partyLabel = ""

  constructor(root: HTMLElement, handlers: UiHandlers, options: UiOptions) {
    this.root = root
    this.handlers = handlers
    root.innerHTML = TEMPLATE
    this.canvas = query<HTMLCanvasElement>(root, "#stage")
    this.colorIndex = options.profile.colorIndex % RUNNER_COLORS.length
    this.hat = options.profile.hat
    this.pattern = options.profile.pattern
    query<HTMLInputElement>(root, "#name-input").value = options.profile.name
    query<HTMLElement>(root, "#mode-online").hidden = !options.online
    query<HTMLElement>(root, "#party-settings").hidden = !options.online
    this.buildColorRow()
    this.buildChoices("#hat-row", HATS, HAT_LABELS, this.hat, (hat) => {
      this.hat = hat
    })
    this.buildChoices("#pattern-row", PATTERNS, PATTERN_LABELS, this.pattern, (pattern) => {
      this.pattern = pattern
    })
    this.buildCourseList(options.courses)
    this.setQualitySelection(options.settings.quality)
    this.setRivalSelection(options.settings.rivals)
    query<HTMLInputElement>(root, "#fps-toggle").checked = options.settings.showFps
    this.setSoundLabel(options.settings.muted)
    this.setVolumeValue("music", options.settings.musicVolume)
    this.setVolumeValue("sfx", options.settings.sfxVolume)
    this.wire()
    const bar = query<HTMLElement>(root, "#party-bar")
    const observer = new ResizeObserver(() => {
      if (!bar.isConnected) {
        observer.disconnect()
        return
      }
      root.style.setProperty(
        "--party-bar-height",
        `${Math.ceil(bar.getBoundingClientRect().height)}px`,
      )
    })
    observer.observe(bar)
  }

  private get playerName(): string {
    const raw = query<HTMLInputElement>(this.root, "#name-input").value.trim()
    return raw === "" ? DEFAULT_NAME : raw
  }

  private emitProfile(): void {
    const raw = query<HTMLInputElement>(this.root, "#name-input").value.trim()
    this.handlers.onProfileChange({
      name: raw,
      colorIndex: this.colorIndex,
      hat: this.hat,
      pattern: this.pattern,
    })
    this.preview?.setLook(this.look)
  }

  /** The outfit currently chosen on the outfit screen. */
  get look(): { readonly color: string; readonly hat: Hat; readonly pattern: Pattern } {
    return {
      color: RUNNER_COLORS[this.colorIndex] ?? RUNNER_COLORS[0],
      hat: this.hat,
      pattern: this.pattern,
    }
  }

  /** A row of toggle chips (hats, patterns); exactly one is pressed. */
  private buildChoices<T extends string>(
    selector: string,
    values: readonly T[],
    labels: Readonly<Record<T, string>>,
    chosen: T,
    pick: (value: T) => void,
  ): void {
    const row = query<HTMLDivElement>(this.root, selector)
    for (const value of values) {
      const chip = document.createElement("button")
      chip.type = "button"
      chip.className = "chip"
      chip.textContent = labels[value]
      chip.setAttribute("aria-pressed", String(value === chosen))
      chip.addEventListener("click", () => {
        for (const other of row.querySelectorAll(".chip"))
          other.setAttribute("aria-pressed", "false")
        chip.setAttribute("aria-pressed", "true")
        pick(value)
        this.emitProfile()
      })
      row.append(chip)
    }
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
      card.dataset.course = course.id
      card.innerHTML = `<span class="course-card__preview"><span class="course-card__index">${index + 1}</span><span class="course-card__badge" hidden></span></span><span class="course-card__name">${escapeHtml(course.name)}</span><span class="course-card__blurb">${escapeHtml(course.blurb)}</span>`
      card.addEventListener("click", () => {
        this.handlers.onPlaySolo(this.playerName, this.colorIndex, course.id, this.courseMode)
      })
      list.append(card)
    })
  }

  private wire(): void {
    const nameInput = query<HTMLInputElement>(this.root, "#name-input")
    const roomInput = query<HTMLInputElement>(this.root, "#room-input")
    const name = (): string => this.playerName
    nameInput.addEventListener("change", () => this.emitProfile())

    // Title screen: any click, tap or key is the gesture that lets sound start.
    const title = query<HTMLElement>(this.root, '[data-screen="title"]')
    title.addEventListener("click", () => this.enterFromTitle())
    globalThis.addEventListener("keydown", this.onTitleKey)

    // Name screen: solo modes start here (survival) or go on to the course list.
    query<HTMLButtonElement>(this.root, "#play-solo").addEventListener("click", () => {
      this.emitProfile()
      if (this.playerMode === "survival") {
        this.handlers.onPlaySurvival(this.playerName, this.colorIndex)
        return
      }
      this.courseMode = this.playerMode === "trial" ? "trial" : "race"
      query<HTMLElement>(this.root, "#courses-title").textContent = COURSE_TITLES[this.courseMode]
      this.root
        .querySelector(".course-list")
        ?.classList.toggle("course-list--trial", this.courseMode === "trial")
      this.show("courses")
    })
    query<HTMLButtonElement>(this.root, "#player-back").addEventListener("click", () => {
      this.emitProfile()
      this.show("start")
    })
    query<HTMLButtonElement>(this.root, "#player-outfit").addEventListener("click", () => {
      this.emitProfile()
      this.outfitReturn = "player"
      this.show("outfit")
    })
    for (const card of this.root.querySelectorAll<HTMLButtonElement>("[data-mode]")) {
      card.addEventListener("click", () => {
        const mode = card.dataset.mode
        if (mode === "survival" || mode === "race" || mode === "trial" || mode === "online")
          this.openPlayer(mode)
      })
    }
    for (const option of this.root.querySelectorAll<HTMLButtonElement>("[data-rivals]")) {
      option.addEventListener("click", () => {
        const strength = RIVAL_STRENGTHS.find((s) => s === option.dataset.rivals) ?? "mixed"
        this.setRivalSelection(strength)
        this.handlers.onRivalsChange(strength)
      })
    }
    query<HTMLButtonElement>(this.root, "#courses-back").addEventListener("click", () =>
      this.show("player"),
    )
    query<HTMLButtonElement>(this.root, "#round-next").addEventListener("click", () =>
      this.handlers.onRoundNext(),
    )
    query<HTMLButtonElement>(this.root, "#round-retry").addEventListener("click", () =>
      this.handlers.onRoundRetry(),
    )
    query<HTMLButtonElement>(this.root, "#round-menu").addEventListener("click", () =>
      this.handlers.onBackToMenu(),
    )
    query<HTMLButtonElement>(this.root, "#open-settings").addEventListener("click", () =>
      this.show("settings"),
    )
    query<HTMLButtonElement>(this.root, "#open-outfit").addEventListener("click", () => {
      this.outfitReturn = "start"
      this.show("outfit")
    })
    query<HTMLButtonElement>(this.root, "#outfit-done").addEventListener("click", () => {
      this.emitProfile()
      this.show(this.outfitReturn)
    })
    query<HTMLButtonElement>(this.root, "#open-records").addEventListener("click", () =>
      this.handlers.onOpenRecords(),
    )
    query<HTMLButtonElement>(this.root, "#records-back").addEventListener("click", () =>
      this.show("start"),
    )
    query<HTMLButtonElement>(this.root, "#open-share").addEventListener("click", () =>
      this.showShare(),
    )
    query<HTMLButtonElement>(this.root, "#share-back").addEventListener("click", () =>
      this.closeShare(),
    )
    query<HTMLButtonElement>(this.root, "#party-invite").addEventListener("click", () =>
      this.showShare(),
    )
    const clear = query<HTMLButtonElement>(this.root, "#clear-records")
    clear.addEventListener("click", () => {
      // Two presses: the first only arms the button.
      if (this.clearTimer === null) {
        clear.textContent = "再按一次確認清除"
        this.clearTimer = globalThis.setTimeout(() => {
          this.clearTimer = null
          clear.textContent = "清除紀錄"
        }, 3000)
        return
      }
      globalThis.clearTimeout(this.clearTimer)
      this.clearTimer = null
      clear.textContent = "已清除"
      this.handlers.onClearRecords()
      globalThis.setTimeout(() => {
        clear.textContent = "清除紀錄"
      }, 1500)
    })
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
      this.handlers.onPlayOnline(name(), this.colorIndex, null)
    })
    query<HTMLButtonElement>(this.root, "#join-room").addEventListener("click", () => {
      const code = roomInput.value.trim().toUpperCase()
      if (!/^[0-9]{4}$/.test(code)) {
        this.setPartyStatus("請填四位數字房號。", false)
        return
      }
      this.handlers.onPlayOnline(name(), this.colorIndex, code)
    })
    query<HTMLButtonElement>(this.root, "#party-start").addEventListener("click", () =>
      this.handlers.onPartyStart?.(),
    )
    query<HTMLButtonElement>(this.root, "#party-close").addEventListener("click", () =>
      this.handlers.onPartyClose?.(),
    )
    query<HTMLSelectElement>(this.root, "#party-ai-count").addEventListener("change", (event) => {
      if (event.currentTarget instanceof HTMLSelectElement)
        this.handlers.onPartyAI?.(Number(event.currentTarget.value))
    })
    query<HTMLButtonElement>(this.root, "#party-cancel").addEventListener("click", () =>
      this.handlers.onCancelOnline?.(),
    )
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

    for (const kind of ["music", "sfx"] as const) {
      const slider = query<HTMLInputElement>(this.root, `#${kind}-volume`)
      slider.addEventListener("input", () => {
        const volume = Number(slider.value) / 100
        this.setVolumeValue(kind, volume)
        if (kind === "music") this.handlers.onMusicVolumeChange(volume)
        else this.handlers.onSfxVolumeChange(volume)
      })
    }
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
    sound.textContent = muted ? "聲音：關" : "聲音：開"
  }

  private setVolumeValue(kind: "music" | "sfx", volume: number): void {
    const percent = Math.round(volume * 100)
    query<HTMLInputElement>(this.root, `#${kind}-volume`).value = String(percent)
    query<HTMLOutputElement>(this.root, `#${kind}-volume-value`).value = `${percent}%`
  }

  /** Highlights the chosen preset; null = automatic. */
  setQualitySelection(level: QualityLevel | null): void {
    const chosen = level ?? "auto"
    for (const option of this.root.querySelectorAll<HTMLButtonElement>("[data-quality]")) {
      option.setAttribute("aria-pressed", String(option.dataset.quality === chosen))
    }
  }

  setRivalSelection(strength: RivalStrength): void {
    for (const option of this.root.querySelectorAll<HTMLButtonElement>("[data-rivals]")) {
      option.setAttribute("aria-pressed", String(option.dataset.rivals === strength))
    }
  }

  /** Small text on a course card's preview (best medal and time); empty hides it. */
  setCourseBadges(badges: Readonly<Record<string, string>>): void {
    for (const card of this.root.querySelectorAll<HTMLElement>("[data-course]")) {
      const badge = card.querySelector<HTMLElement>(".course-card__badge")
      if (badge === null) continue
      const text = badges[card.dataset.course ?? ""] ?? ""
      badge.textContent = text
      badge.hidden = text === ""
    }
  }

  /** The 3D preview exists only once the outfit screen has been opened, and draws only while it shows. */
  private togglePreview(visible: boolean): void {
    if (!visible) {
      this.preview?.stop()
      return
    }
    if (this.preview === null) {
      const reduced = globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches
      try {
        this.preview = new OutfitPreview(
          query<HTMLCanvasElement>(this.root, "#outfit-preview"),
          reduced,
        )
      } catch {
        // No second WebGL context available: the options still work without a preview.
        query<HTMLElement>(this.root, "#outfit-preview").hidden = true
        return
      }
      this.preview.setLook(this.look)
    }
    this.preview.start()
  }

  showRecords(view: RecordsView): void {
    this.records = view
    this.recordsTab = Math.min(this.recordsTab, Math.max(0, view.tabs.length - 1))
    query<HTMLElement>(this.root, "#records-wins").textContent =
      `淘汰賽奪冠 ${view.championships} 次`
    const tabs = query<HTMLElement>(this.root, "#records-tabs")
    tabs.replaceChildren()
    view.tabs.forEach((tab, index) => {
      const button = document.createElement("button")
      button.type = "button"
      button.className = "tab"
      button.setAttribute("role", "tab")
      button.textContent = tab.name
      button.addEventListener("click", () => {
        this.recordsTab = index
        this.renderRecordsTab()
      })
      tabs.append(button)
    })
    this.renderRecordsTab()
    this.show("records")
  }

  private renderRecordsTab(): void {
    const tab = this.records.tabs[this.recordsTab]
    this.root.querySelectorAll("#records-tabs .tab").forEach((button, index) => {
      button.setAttribute("aria-selected", String(index === this.recordsTab))
    })
    query<HTMLElement>(this.root, "#records-medal").textContent = tab?.medal ?? ""
    this.fillRows(query<HTMLElement>(this.root, "#records-list"), tab?.rows ?? [])
    query<HTMLElement>(this.root, "#records-empty").hidden = (tab?.rows.length ?? 0) > 0
  }

  /** The full-screen word for a big moment: 晉級！、淘汰、冠軍！ */
  banner(text: string, tone: BannerTone, durationMs = 1800): void {
    const element = query<HTMLElement>(this.root, "#banner")
    element.textContent = text
    element.dataset.tone = tone
    element.hidden = false
    element.classList.remove("banner--pop")
    void element.offsetWidth
    element.classList.add("banner--pop")
    if (this.bannerTimer !== null) globalThis.clearTimeout(this.bannerTimer)
    this.bannerTimer = globalThis.setTimeout(() => {
      element.hidden = true
    }, durationMs)
    this.announce(text)
  }

  hideBanner(): void {
    if (this.bannerTimer !== null) globalThis.clearTimeout(this.bannerTimer)
    query<HTMLElement>(this.root, "#banner").hidden = true
  }

  /** The line under the timer: tournament places, the medal in reach. */
  setHudNote(text: string | null): void {
    const element = query<HTMLElement>(this.root, "#hud-note")
    element.hidden = text === null || text === ""
    if (text !== null && element.textContent !== text) element.textContent = text
  }

  /** Shows the software-rendering warning on the start screen. */
  showGpuWarning(show: boolean): void {
    query<HTMLElement>(this.root, "#gpu-warning").hidden = !show
  }

  setGpuName(text: string): void {
    query<HTMLElement>(this.root, "#gpu-name").textContent = text
  }

  /** null hides the counter. */
  /** Turns the title screen's click into a demo shortcut (規劃書 9.3); null restores it. */
  setShortcut(label: string | null): void {
    this.shortcut = label !== null
    query<HTMLElement>(this.root, "#title-prompt").textContent =
      label === null ? "點擊開始遊戲" : `點擊${label}`
  }

  private readonly onTitleKey = (event: Event): void => {
    if (!(event instanceof KeyboardEvent)) return
    if (this.screen !== "title" || event.repeat || isTypingTarget(event.target)) return
    event.preventDefault()
    this.enterFromTitle()
  }

  dispose(): void {
    globalThis.removeEventListener("keydown", this.onTitleKey)
  }

  private enterFromTitle(): void {
    if (this.screen !== "title") return
    if (this.shortcut) {
      this.handlers.onPlayShortcut(this.playerName, this.colorIndex)
      return
    }
    this.handlers.onTitleEnter()
  }

  /**
   * The name screen for a mode picked on the main menu: solo modes get one
   * button (start, or on to the course list), online gets 開房間 and the room
   * code field.
   */
  openPlayer(mode: PlayerMode): void {
    this.playerMode = mode
    const online = mode === "online"
    query<HTMLElement>(this.root, "#player-mode").textContent = PLAYER_MODE_LABELS[mode]
    query<HTMLElement>(this.root, "#player-title").textContent = online
      ? "輸入名字，開房間或加入房間"
      : "輸入你的名字"
    query<HTMLElement>(this.root, "#solo-actions").hidden = online
    query<HTMLElement>(this.root, "#online-actions").hidden = !online
    query<HTMLButtonElement>(this.root, "#play-solo").textContent =
      mode === "survival" ? "開始比賽" : "下一步：選擇關卡"
    this.show("player")
  }

  /** The projection page: the QR code is drawn the first time it opens. */
  showShare(): void {
    const holder = query<HTMLElement>(this.root, "#share-code")
    const url = shareUrl(globalThis.location, this.partyMode ? this.roomSnapshot?.code : undefined)
    if (holder.dataset.url !== url) {
      holder.replaceChildren(qrSvg(url))
      holder.dataset.url = url
      query<HTMLElement>(this.root, "#share-url").textContent = displayUrl(url)
    }
    this.show("share")
  }

  closeShare(): void {
    this.show(this.partyMode ? "lobby" : "start")
  }

  /** "Click to steer with the mouse", while racing without the pointer lock. */
  setLockHint(visible: boolean): void {
    const element = query<HTMLElement>(this.root, "#lock-hint")
    if (element.hidden === !visible) return
    element.hidden = !visible
  }

  /** The HUD's touch layer (touch-controls.ts wires it). */
  get touchLayer(): HTMLElement {
    return query<HTMLElement>(this.root, "#touch")
  }

  get rootElement(): HTMLElement {
    return this.root
  }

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

  /** Read every frame (pointer lock, wake lock, touch), so it is tracked rather than queried. */
  get currentScreen(): Screen | null {
    return this.screen
  }

  /** null hides every screen (the podium ceremony plays on a bare canvas). */
  show(screen: Screen | null): void {
    this.screen = screen
    this.root.dataset.view = screen ?? "none"
    for (const name of SCREENS) {
      const section = query<HTMLElement>(this.root, `[data-screen="${name}"]`)
      section.hidden = name !== screen
    }
    this.togglePreview(screen === "outfit")
    if (screen === "hud") this.resetControlsHint()
  }

  /** The HUD and the countdown overlay live together; the countdown can be shown over it. */
  /**
   * Shows the controls hint (and the touch help) again, fading it out
   * `fadeMs` later. Called when the HUD opens and again on GO, so the hint is
   * still up for the first seconds of racing after a long course fly-over.
   */
  resetControlsHint(fadeMs = 6000): void {
    const hint = query<HTMLElement>(this.root, "#controls-hint")
    const touch = query<HTMLElement>(this.root, "#touch")
    hint.classList.remove("controls-hint--faded")
    touch.classList.remove("touch--quiet")
    if (this.hintTimer !== null) globalThis.clearTimeout(this.hintTimer)
    this.hintTimer = globalThis.setTimeout(() => {
      hint.classList.add("controls-hint--faded")
      touch.classList.add("touch--quiet")
    }, fadeMs)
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
    // Called every simulation step during the countdown: only a new number
    // may restart the pop animation, or the digit flickers 60 times a second.
    if (!element.hidden && element.textContent === value) return
    element.hidden = false
    element.textContent = value
    element.classList.remove("countdown--pop")
    void element.offsetWidth
    element.classList.add("countdown--pop")
    this.announce(value)
  }

  setRoom(snapshot: RoomSnapshot, selfName: string): void {
    this.roomSnapshot = snapshot
    query<HTMLElement>(this.root, "#room-code").textContent = snapshot.code
    const list = query<HTMLElement>(this.root, "#player-list")
    list.replaceChildren()
    for (const player of snapshot.players) {
      const item = document.createElement("li")
      item.className = `player${player.ready ? " player--ready" : ""}`
      const color = RUNNER_COLORS[player.colorIndex % RUNNER_COLORS.length] ?? RUNNER_COLORS[0]
      item.dataset.playerId = player.id
      const self =
        this.authority === null ? player.name === selfName : player.id === this.authority.you
      const host = this.authority?.context.hostId === player.id ? " 房主" : ""
      const offline =
        !player.bot && this.authority?.members.find((m) => m.id === player.id)?.connected === false
      item.innerHTML = `<span class="player__dot" style="--dot:${color}"></span><span class="player__name">${escapeHtml(player.name)}${self ? "（你）" : ""}${host} ${player.bot ? "[AI]" : "[真人]"}</span><span class="player__state">${offline ? "重新連線中" : player.ready ? "已準備" : "等待中"}</span>`
      list.append(item)
    }
    query<HTMLElement>(this.root, "#party-count").textContent =
      `${snapshot.players.length} / ${this.authority?.maxPlayers ?? 8}`
    const own = snapshot.players.find((p) => p.id === this.authority?.you)
    if (own !== undefined) {
      const ready = query<HTMLButtonElement>(this.root, "#ready-btn")
      ready.dataset.ready = String(own.ready)
      ready.textContent = own.ready ? "等待其他人…" : "我準備好了"
    }
    this.updatePartyControls()
  }

  setRecoveryCode(code: string | null): void {
    if (code !== null) query<HTMLInputElement>(this.root, "#room-input").value = code
  }
  setPartyMode(enabled: boolean): void {
    this.partyMode = enabled
    this.root.dataset.party = String(enabled)
    if (!enabled) this.showPartyMatch(undefined)
    if (!enabled) {
      this.setPartyFinishCountdown(undefined, 0)
      this.authority = null
      this.roomSnapshot = null
      query<HTMLElement>(this.root, "#party-bar").hidden = true
    }
    this.updatePartyControls()
  }
  setPartyAuthority(authority: PartyAuthority): void {
    this.authority = authority
    query<HTMLElement>(this.root, "#party-role").textContent =
      authority.context.hostId === authority.you ? "你是房主" : "等待房主開始"
    if (this.roomSnapshot !== null) this.setRoom(this.roomSnapshot, "")
    this.showPartyMatch(authority.context.match)
    this.updatePartyControls()
  }
  setPartyStatus(text: string, connected: boolean): void {
    this.partyOnline = connected
    this.root.dataset.partySteady = String(connected && text === "已連線")
    this.root.dataset.partyOnline = String(connected)
    query<HTMLElement>(this.root, "#party-bar").hidden = text === ""
    query<HTMLElement>(this.root, "#party-connection").textContent = text
    query<HTMLElement>(this.root, "#party-cancel").hidden =
      connected || text === "" || text.startsWith("已停止")
    this.updatePartyControls()
  }
  private updatePartyControls(): void {
    const host = this.authority !== null && this.authority.context.hostId === this.authority.you
    const humans = this.roomSnapshot?.players.filter((p) => !p.bot) ?? []
    const onlineHumans = humans.filter((p) =>
      this.authority?.members.some((m) => m.id === p.id && m.connected),
    ).length
    const match = this.authority?.context.match
    const selector = query<HTMLSelectElement>(this.root, "#party-ai-count")
    const maximum = Math.min(6, Math.max(0, (this.authority?.maxPlayers ?? 8) - humans.length))
    const count = Math.min(
      maximum,
      match?.settings.aiCount ??
        (match?.settings.fillBots ? Math.max(0, match.settings.targetPlayers - humans.length) : 0),
    )
    const values = Array.from(
      { length: maximum + 1 },
      (_, n) => `<option value="${n}">${n} 個</option>`,
    ).join("")
    if (selector.innerHTML !== values) selector.innerHTML = values
    selector.value = String(count)
    selector.disabled =
      !host ||
      !this.partyOnline ||
      this.roomSnapshot?.phase !== "lobby" ||
      (match?.rounds.length ?? 0) > 0
    query<HTMLElement>(this.root, "#party-settings").hidden = !this.partyMode
    query<HTMLElement>(this.root, "#party-start-requirement").textContent =
      onlineHumans < 2
        ? "至少需要 2 名真人玩家才能開始比賽"
        : `真人 ${onlineHumans} 人，AI ${count} 個。${host ? "所有真人準備後開始。" : "由房主設定 AI。"}`
    const start = query<HTMLButtonElement>(this.root, "#party-start")
    start.hidden = !this.partyMode || !host
    start.disabled =
      !this.partyOnline ||
      this.roomSnapshot?.phase !== "lobby" ||
      onlineHumans < 2 ||
      !this.roomSnapshot?.players.every(
        (p) =>
          p.ready && (p.bot || this.authority?.members.some((m) => m.id === p.id && m.connected)),
      )
    query<HTMLButtonElement>(this.root, "#ready-btn").disabled = this.partyMode && !this.partyOnline
    query<HTMLButtonElement>(this.root, "#restart-btn").disabled =
      this.partyMode && (!host || !this.partyOnline)
    const close = query<HTMLButtonElement>(this.root, "#party-close")
    query<HTMLButtonElement>(this.root, "#party-invite").hidden = !this.partyMode
    close.hidden = !this.partyMode || !host
    close.disabled = !this.partyOnline
  }

  setPhaseHint(phase: RoomPhase): void {
    if (this.roomSnapshot !== null) this.roomSnapshot = { ...this.roomSnapshot, phase }
    this.updatePartyControls()
    const hint = query<HTMLElement>(this.root, "#party-hint")
    hint.textContent =
      phase === "countdown"
        ? "所有人都準備好了，比賽即將開始！"
        : "把房號告訴朋友。所有人準備後，房主開始比賽。"
  }

  showFinish(view: FinishView): void {
    query<HTMLElement>(this.root, "#finish-title").textContent = view.title
    query<HTMLElement>(this.root, "#finish-time").textContent = formatTime(view.timeMs)
    query<HTMLElement>(this.root, "#finish-note").textContent = view.note
    const medal = query<HTMLElement>(this.root, "#finish-medal")
    medal.hidden = view.medal === null
    if (view.medal !== null) {
      medal.dataset.medal = view.medal
      medal.textContent = MEDAL_LABELS[view.medal]
    }
    const listTitle = query<HTMLElement>(this.root, "#results-title")
    listTitle.hidden = view.listTitle === null
    listTitle.textContent = view.listTitle ?? ""
    const list = query<HTMLElement>(this.root, "#results")
    this.fillRows(list, view.rows)
    this.show("finish")
    revealSelf(list)
    this.announce(
      `${view.title} 完成時間 ${formatTime(view.timeMs)}${view.medal === null ? "" : `，${MEDAL_LABELS[view.medal]}`}`,
    )
  }

  showPartyMatch(match: PartyMatch | undefined): void {
    const board = query<HTMLElement>(this.root, "#party-scoreboard"),
      label = query<HTMLElement>(this.root, "#party-round")
    const final = match?.rounds.length === 3
    this.root.dataset.partyFinal = String(final)
    board.hidden = match === undefined
    label.hidden = match === undefined
    if (match === undefined) {
      query<HTMLButtonElement>(this.root, "#restart-btn").textContent = "再玩一次"
      board.textContent = ""
      return
    }
    const rows = matchStandings(match)
    const humans = this.roomSnapshot?.players.filter((p) => !p.bot).length ?? 0
    const bots =
      this.roomSnapshot?.phase === "lobby" && match.entrants.length === 0
        ? (match.settings.aiCount ??
          (match.settings.fillBots ? Math.max(0, match.settings.targetPlayers - humans) : 0))
        : (this.roomSnapshot?.players.filter((p) => p.bot).length ?? 0)
    const ownPoints = rows.find((r) => r.id === this.authority?.you)?.points ?? 0
    this.partyLabel = `房號 ${this.roomSnapshot?.code ?? ""} · 第 ${match.roundIndex + 1}/3 關 · 真人 ${humans} / AI ${bots} · 積分 ${ownPoints}`
    query<HTMLElement>(this.root, "#party-round-detail").textContent = this.partyLabel
    query<HTMLElement>(this.root, "#party-code-short").textContent =
      `房 ${this.roomSnapshot?.code ?? ""}`
    query<HTMLElement>(this.root, "#party-course-short").textContent =
      `${match.roundIndex + 1}/3 關`
    query<HTMLElement>(this.root, "#party-players-short").textContent =
      `真人 ${humans} / AI ${bots}`
    query<HTMLElement>(this.root, "#party-points-short").textContent = `積分 ${ownPoints}`
    board.textContent =
      rows.length === 0
        ? `三關積分賽，不淘汰。AI ${match.settings.aiCount ?? (match.settings.fillBots ? Math.max(0, match.settings.targetPlayers - humans) : 0)} 個，至少需要 2 名真人。`
        : `累積積分：${rows.map((r) => `${r.name}${r.bot ? " [AI]" : ""} ${r.points} 分`).join("、")}`
    query<HTMLButtonElement>(this.root, "#restart-btn").textContent = final ? "再玩三關" : "下一關"
  }

  setPartyFinishCountdown(match: PartyMatch | undefined, serverNowMs: number): FinishCountdownView {
    const label = query<HTMLElement>(this.root, "#party-finish-window")
    const center = query<HTMLElement>(this.root, "#party-finish-countdown")
    const view = this.partyMode ? finishCountdownView(match, serverNowMs) : null
    label.hidden = view === null
    center.hidden = view === null || view.remaining === 0
    this.root.dataset.partyDeadline = String(!label.hidden)
    if (view === null) return null
    const remaining = view.remaining
    center.classList.toggle("finish-countdown--urgent", remaining <= 3)
    const number = query<HTMLElement>(center, "#party-finish-seconds")
    if (number.textContent !== String(remaining)) number.textContent = String(remaining)
    const text = remaining > 0 ? `第一名已完賽！剩餘 ${remaining} 秒` : "時間到，等待伺服器結算…"
    if (label.textContent !== text) label.textContent = text
    return view
  }

  setPartyRoomTime(expiresAtMs: number | undefined, serverNowMs: number): void {
    if (expiresAtMs === undefined || !this.partyMode) return
    const minutes = Math.max(0, Math.ceil((expiresAtMs - serverNowMs) / 60000))
    const label = query<HTMLElement>(this.root, "#party-round-detail")
    const notice =
      minutes === 0
        ? "期限已到，本輪完成後關閉，無法再玩新一輪"
        : minutes <= 5
          ? "，即將到期，無法再玩新一輪"
          : ""
    const text = `${this.partyLabel} · 房間剩餘 ${minutes} 分${notice}`
    if (label.textContent !== text) label.textContent = text
    const short = query<HTMLElement>(this.root, "#party-time-short")
    short.textContent =
      minutes === 0 ? "期限已到" : `剩 ${minutes} 分${minutes <= 5 ? "，即將到期" : ""}`
    short.title = `房間剩餘 ${minutes} 分${notice}`
  }

  showRound(view: RoundView): void {
    query<HTMLElement>(this.root, "#round-kicker").textContent = view.kicker
    query<HTMLElement>(this.root, "#round-title").textContent = view.title
    query<HTMLElement>(this.root, "#round-note").textContent = view.note
    query<HTMLElement>(this.root, "#round-next").textContent = view.next
    query<HTMLElement>(this.root, "#round-retry").hidden = !view.retry
    query<HTMLElement>(this.root, "#round-menu").textContent = view.escToMenu
      ? "回主選單（Esc）"
      : "回主選單"
    const list = query<HTMLElement>(this.root, "#round-results")
    this.fillRows(list, view.rows)
    this.show("round")
    revealSelf(list)
    this.announce(`${view.title}。${view.note}`)
  }

  private fillRows(list: HTMLElement, rows: readonly ResultRow[]): void {
    list.replaceChildren()
    for (const row of rows) {
      const item = document.createElement("li")
      item.className = `results__row${row.self === true ? " results__row--self" : ""}`
      const tag =
        row.tag === undefined
          ? ""
          : `<span class="tag tag--${row.tag.tone}">${escapeHtml(row.tag.text)}</span>`
      item.innerHTML = `<span class="results__place">${row.place === 0 ? "未完賽" : row.place}</span><span class="results__name">${escapeHtml(row.name)}${tag}</span><span class="results__time">${escapeHtml(row.detail)}</span>`
      list.append(item)
    }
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
