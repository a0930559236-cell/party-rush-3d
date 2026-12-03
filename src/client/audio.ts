/**
 * Sound. Every cue is synthesised with WebAudio oscillators and noise
 * buffers; only the background music is a file (music.ts, CC0 tracks).
 */

import { audioVolume, DEFAULT_SFX_VOLUME } from "./audio-settings"
import { CueGuard } from "./impact-guard"
import { MusicPlayer, wantedTrack } from "./music"

/** Simultaneous cue voices allowed on the bus; extras drop instead of clipping. */
const MAX_VOICES = 12
/** Backstop retrigger window for identical cues, even for direct callers. */
const CUE_RETRIGGER_SEC = 0.09

export class AudioUnavailableError extends Error {
  constructor(cause: string) {
    super(`WebAudio is unavailable: ${cause}`)
    this.name = "AudioUnavailableError"
  }
}

const CUES = [
  "jump",
  "land",
  "dive",
  "hit",
  "bounce",
  "checkpoint",
  "respawn",
  "finish",
  "click",
  "countdown",
  "go",
  "deadline-start",
  "deadline-tick",
  "deadline-urgent",
  "deadline-end",
] as const
export type Cue = (typeof CUES)[number]

export class AudioKit {
  private context: AudioContext | null = null
  private master: GainNode | null = null
  private effects: GainNode | null = null
  private sfxVolume = DEFAULT_SFX_VOLUME
  private readonly music = new MusicPlayer()
  private menuMusic = false
  private raceMusic = false
  private hidden = false
  private activeVoices = 0
  private readonly cueGuard = new CueGuard(CUE_RETRIGGER_SEC)
  private enabled = true

  get muted(): boolean {
    return !this.enabled
  }

  /** Must be called from a user gesture — browsers refuse to start audio otherwise. */
  unlock(): void {
    if (this.context !== null) {
      if (this.context.state === "suspended") void this.context.resume()
      return
    }
    const Ctor = globalThis.AudioContext
    if (Ctor === undefined) throw new AudioUnavailableError("AudioContext constructor missing")
    const context = new Ctor()
    const master = context.createGain()
    master.gain.value = this.enabled ? 0.5 : 0
    // A gentle bus compressor keeps stacked cues from clipping, backed up by
    // the voice budget and the retrigger guard below.
    const compressor = context.createDynamicsCompressor()
    compressor.threshold.value = -12
    compressor.knee.value = 6
    compressor.ratio.value = 8
    compressor.attack.value = 0.003
    compressor.release.value = 0.18
    master.connect(compressor)
    compressor.connect(context.destination)
    const effects = context.createGain()
    effects.gain.value = this.sfxVolume
    effects.connect(master)
    const music = context.createGain()
    music.gain.value = 1
    music.connect(master)
    this.context = context
    this.master = master
    this.effects = effects
    this.music.prime(context, music)
    this.syncMusic()
  }

  setMuted(muted: boolean): void {
    this.enabled = !muted
    if (this.master !== null && this.context !== null) {
      this.master.gain.setTargetAtTime(muted ? 0 : 0.5, this.context.currentTime, 0.05)
    }
    this.syncMusic()
  }

  setMusicVolume(volume: number): void {
    this.music.setVolume(volume, this.context)
  }

  setSfxVolume(volume: number): void {
    this.sfxVolume = audioVolume(volume, DEFAULT_SFX_VOLUME)
    if (this.effects !== null && this.context !== null)
      this.effects.gain.setTargetAtTime(this.sfxVolume, this.context.currentTime, 0.02)
  }

  /** Menu music on or off (called every frame with whether a menu screen shows). */
  setMenuMusic(on: boolean): void {
    if (on === this.menuMusic) return
    this.menuMusic = on
    this.syncMusic()
  }

  /** The page went to the background (or came back): music pauses meanwhile. */
  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return
    this.hidden = hidden
    this.syncMusic()
  }

  private syncMusic(): void {
    if (this.context === null) return
    this.music.play(
      wantedTrack({
        menu: this.menuMusic,
        race: this.raceMusic,
        muted: !this.enabled,
        hidden: this.hidden,
      }),
      this.context,
    )
  }

  play(cue: Cue, intensity = 1): void {
    const context = this.context
    const master = this.master
    if (context === null || master === null || !this.enabled) return
    const now = context.currentTime
    // Backstop: identical cues retriggered inside the burst window drop here,
    // even for callers that bypass race-feedback's guard.
    if (!this.cueGuard.allow(cue, now)) return
    const level = Math.min(1, Math.max(0, intensity))

    switch (cue) {
      case "jump":
        this.blip(now, 330, 620, 0.16, "triangle", 0.28)
        break
      case "land":
        this.thud(now, 0.12 + 0.14 * level)
        break
      case "dive":
        this.sweep(now, 720, 180, 0.3, 0.22)
        break
      case "hit":
        // One solid thwack: a bright noise snap for the crack, a low sine
        // thump for body, and a quiet square tick for the attack transient.
        this.noise(now, 0.16, 1400, 0.45)
        this.blip(now, 150, 48, 0.2, "sine", 0.5)
        this.blip(now, 880, 240, 0.05, "square", 0.12)
        break
      case "bounce":
        this.blip(now, 240, 880, 0.22, "sine", 0.32)
        break
      case "checkpoint":
        this.arpeggio(now, [523.25, 659.25, 783.99], 0.1, 0.22)
        break
      case "respawn":
        this.sweep(now, 180, 640, 0.34, 0.2)
        break
      case "finish":
        this.arpeggio(now, [523.25, 659.25, 783.99, 1046.5, 1318.5], 0.13, 0.3)
        break
      case "click":
        this.blip(now, 620, 760, 0.07, "triangle", 0.18)
        break
      case "countdown":
        this.blip(now, 440, 440, 0.14, "square", 0.22)
        break
      case "go":
        this.arpeggio(now, [659.25, 987.77], 0.12, 0.34)
        break
      case "deadline-start":
        this.arpeggio(now, [659.25, 880], 0.07, 0.22)
        break
      case "deadline-tick":
        this.blip(now, 660, 660, 0.07, "sine", 0.2)
        break
      case "deadline-urgent":
        this.blip(now, 990, 990, 0.11, "triangle", 0.3)
        break
      case "deadline-end":
        this.blip(now, 440, 220, 0.16, "triangle", 0.2)
        break
      default:
        return
    }
  }

  /** The race track: from the countdown until the finish (or a pause). */
  startMusic(): void {
    if (this.raceMusic) return
    this.raceMusic = true
    this.syncMusic()
  }

  stopMusic(): void {
    if (!this.raceMusic) return
    this.raceMusic = false
    this.syncMusic()
  }

  dispose(): void {
    this.music.dispose()
    if (this.context !== null) void this.context.close()
    this.context = null
    this.master = null
    this.effects = null
    this.activeVoices = 0
  }

  /** Voice budget: once the bus is saturated, extra cue voices drop silently. */
  private acquireVoice(): boolean {
    if (this.activeVoices >= MAX_VOICES) return false
    this.activeVoices += 1
    return true
  }

  private releaseVoice(): void {
    this.activeVoices = Math.max(0, this.activeVoices - 1)
  }

  private blip(
    at: number,
    from: number,
    to: number,
    duration: number,
    type: OscillatorType,
    gainValue: number,
  ): void {
    const context = this.context
    const master = this.effects
    if (context === null || master === null) return
    if (!this.acquireVoice()) return
    const osc = context.createOscillator()
    const gain = context.createGain()
    osc.onended = () => this.releaseVoice()
    osc.type = type
    osc.frequency.setValueAtTime(from, at)
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), at + duration)
    gain.gain.setValueAtTime(gainValue, at)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration)
    osc.connect(gain)
    gain.connect(master)
    osc.start(at)
    osc.stop(at + duration + 0.02)
  }

  private sweep(at: number, from: number, to: number, duration: number, gainValue: number): void {
    this.blip(at, from, to, duration, "sawtooth", gainValue)
  }

  private arpeggio(
    at: number,
    frequencies: readonly number[],
    spacing: number,
    gainValue: number,
  ): void {
    frequencies.forEach((frequency, index) => {
      this.blip(at + index * spacing, frequency, frequency * 1.01, 0.24, "triangle", gainValue)
    })
  }

  private thud(at: number, gainValue: number): void {
    this.blip(at, 160, 60, 0.18, "sine", gainValue)
    this.noise(at, 0.12, 400, 0.16)
  }

  private noise(at: number, duration: number, cutoff: number, gainValue: number): void {
    const context = this.context
    const master = this.effects
    if (context === null || master === null) return
    if (!this.acquireVoice()) return
    const frames = Math.floor(context.sampleRate * duration)
    const buffer = context.createBuffer(1, frames, context.sampleRate)
    const data = buffer.getChannelData(0)
    for (let index = 0; index < frames; index += 1) {
      data[index] = (Math.random() * 2 - 1) * (1 - index / frames)
    }
    const source = context.createBufferSource()
    source.onended = () => this.releaseVoice()
    source.buffer = buffer
    const filter = context.createBiquadFilter()
    filter.type = "lowpass"
    filter.frequency.value = cutoff
    const gain = context.createGain()
    gain.gain.value = gainValue
    source.connect(filter)
    filter.connect(gain)
    gain.connect(master)
    source.start(at)
  }
}
