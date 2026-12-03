/**
 * Background music: one looping track on the title screen and menus, another
 * during races (CC0 tracks, see src/client/music/README.md). The files are
 * plain <audio> elements, streamed rather than decoded into memory, so a
 * phone holds a few hundred kilobytes instead of tens of megabytes.
 *
 * When the page is served (http/https) each element is routed through the
 * game's WebAudio bus, so the sound toggle and volume reach it on every
 * platform (an iPhone ignores element.volume). The offline copy (file://)
 * cannot route a file element through WebAudio — Chrome treats it as
 * cross-origin and outputs silence — so there it plays the element directly.
 */

import { audioVolume, DEFAULT_MUSIC_VOLUME } from "./audio-settings"

export type Track = "menu" | "race"

const TRACK_URLS: Readonly<Record<Track, string>> = {
  menu: "./assets/music/menu.mp3",
  race: "./assets/music/race.mp3",
}

/** Seconds for a track to fade in or out. */
const FADE_SEC = 0.6
/** Level of the music under the sound effects (the bus already halves everything). */
const MUSIC_LEVEL = 0.55

export type MusicWish = {
  /** A menu screen is showing. */
  readonly menu: boolean
  /** A race is running (startMusic … stopMusic). */
  readonly race: boolean
  readonly muted: boolean
  /** The page is hidden (another tab, another app, the phone locked). */
  readonly hidden: boolean
}

/** Which track should be heard: the race beats the menu; nothing when muted or hidden. */
export function wantedTrack(wish: MusicWish): Track | null {
  if (wish.muted || wish.hidden) return null
  if (wish.race) return "race"
  if (wish.menu) return "menu"
  return null
}

type Voice = {
  readonly element: HTMLAudioElement
  /** null when the element plays directly (offline copy). */
  readonly gain: GainNode | null
  stopTimer: ReturnType<typeof globalThis.setTimeout> | null
}

export class MusicPlayer {
  private readonly voices = new Map<Track, Voice>()
  private current: Track | null = null
  private volume = DEFAULT_MUSIC_VOLUME

  constructor(private readonly routable = globalThis.location?.protocol !== "file:") {}

  /** Independent from effects, including the direct-element offline fallback. */
  setVolume(volume: number, context: AudioContext | null): void {
    this.volume = audioVolume(volume, DEFAULT_MUSIC_VOLUME)
    for (const [track, voice] of this.voices) this.setLevel(voice, track === this.current, context)
  }

  private setLevel(voice: Voice, on: boolean, context: AudioContext | null): void {
    const target = on ? MUSIC_LEVEL * this.volume : 0
    if (voice.gain !== null && context !== null) {
      voice.gain.gain.cancelScheduledValues(context.currentTime)
      voice.gain.gain.setTargetAtTime(target, context.currentTime, FADE_SEC / 3)
    } else {
      voice.element.volume = target * 0.5
    }
  }

  /**
   * Called inside a user gesture once the WebAudio bus exists: creates both
   * elements and plays them silently for a moment, which is what lets an
   * iPhone start them later outside a gesture.
   */
  prime(context: AudioContext, bus: AudioNode): void {
    for (const track of ["menu", "race"] as const) {
      if (this.voices.has(track)) continue
      const voice = this.create(track, context, bus)
      if (voice === null) continue
      this.voices.set(track, voice)
      if (track !== this.current) {
        voice.element
          .play()
          .then(() => {
            if (this.current !== track) voice.element.pause()
          })
          .catch(() => undefined)
      }
    }
  }

  /** Fades to `track` (or to silence); repeated calls with the same track do nothing. */
  play(track: Track | null, context: AudioContext | null): void {
    if (track === this.current) {
      // A track the browser paused (backgrounded tab) is resumed.
      const voice = track === null ? undefined : this.voices.get(track)
      if (voice?.element.paused === true) voice.element.play().catch(() => undefined)
      return
    }
    const previous = this.current
    this.current = track
    if (previous !== null) this.fade(previous, false, context)
    if (track !== null) this.fade(track, true, context)
  }

  dispose(): void {
    for (const voice of this.voices.values()) {
      if (voice.stopTimer !== null) globalThis.clearTimeout(voice.stopTimer)
      voice.element.pause()
      voice.element.removeAttribute("src")
      voice.gain?.disconnect()
    }
    this.voices.clear()
    this.current = null
  }

  private create(track: Track, context: AudioContext, bus: AudioNode): Voice | null {
    if (typeof Audio !== "function") return null
    const element = new Audio(TRACK_URLS[track])
    element.loop = true
    element.preload = "auto"
    if (!this.routable) {
      element.volume = 0
      return { element, gain: null, stopTimer: null }
    }
    const gain = context.createGain()
    gain.gain.value = 0
    context.createMediaElementSource(element).connect(gain)
    gain.connect(bus)
    return { element, gain, stopTimer: null }
  }

  private fade(track: Track, on: boolean, context: AudioContext | null): void {
    const voice = this.voices.get(track)
    if (voice === undefined) return
    if (voice.stopTimer !== null) {
      globalThis.clearTimeout(voice.stopTimer)
      voice.stopTimer = null
    }
    this.setLevel(voice, on, context)
    if (on) {
      // The race track starts from the top each race; the menu track carries on.
      if (track === "race") voice.element.currentTime = 0
      voice.element.play().catch(() => undefined)
      return
    }
    voice.stopTimer = globalThis.setTimeout(
      () => {
        voice.stopTimer = null
        if (this.current !== track) voice.element.pause()
      },
      FADE_SEC * 1000 + 100,
    )
  }
}
