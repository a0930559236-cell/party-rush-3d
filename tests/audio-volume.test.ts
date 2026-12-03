import { afterEach, describe, expect, test } from "bun:test"
import { AudioKit } from "../src/client/audio"
import { audioVolume } from "../src/client/audio-settings"
import { MusicPlayer } from "../src/client/music"
import { parseSettings } from "../src/client/storage"

class Param {
  value = 1
  cancelScheduledValues() {}
  setTargetAtTime(value: number) {
    this.value = value
  }
  setValueAtTime(value: number) {
    this.value = value
  }
  exponentialRampToValueAtTime(value: number) {
    this.value = value
  }
}
class Node {
  gain = new Param()
  frequency = new Param()
  connections: Node[] = []
  connect(node: Node) {
    this.connections.push(node)
    return node
  }
  disconnect() {}
  start() {}
  stop() {}
}
class Context {
  static latest: Context
  currentTime = 1
  state = "running"
  sampleRate = 44100
  destination = new Node()
  gains: Node[] = []
  media: Node[] = []
  constructor() {
    Context.latest = this
  }
  createGain() {
    const node = new Node()
    this.gains.push(node)
    return node
  }
  createMediaElementSource() {
    const node = new Node()
    this.media.push(node)
    return node
  }
  createDynamicsCompressor() {
    return Object.assign(new Node(), {
      threshold: new Param(),
      knee: new Param(),
      ratio: new Param(),
      attack: new Param(),
      release: new Param(),
    })
  }
  createOscillator() {
    return new Node()
  }
  createBuffer(_channels: number, length: number) {
    return { getChannelData: () => new Float32Array(length) }
  }
  createBufferSource() {
    return new Node()
  }
  createBiquadFilter() {
    return new Node()
  }
  close() {
    return Promise.resolve()
  }
}
class Media {
  static all: Media[] = []
  volume = 1
  paused = true
  currentTime = 0
  constructor(readonly src: string) {
    Media.all.push(this)
  }
  play() {
    this.paused = false
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
  removeAttribute() {}
}
const originalContext = globalThis.AudioContext
const originalAudio = globalThis.Audio
const kits: AudioKit[] = []
afterEach(() => {
  for (const kit of kits.splice(0)) kit.dispose()
  globalThis.AudioContext = originalContext
  globalThis.Audio = originalAudio
})
function kit() {
  Media.all = []
  globalThis.AudioContext = Context as unknown as typeof AudioContext
  globalThis.Audio = Media as unknown as typeof Audio
  const audio = new AudioKit()
  kits.push(audio)
  return audio
}

describe("independent persisted volume levels", () => {
  test("legacy settings retain all choices and migrate to 25% music / 100% effects", () => {
    expect(parseSettings({ quality: "low", muted: true, showFps: true, rivals: "hard" })).toEqual({
      quality: "low",
      muted: true,
      showFps: true,
      rivals: "hard",
      musicVolume: 0.25,
      sfxVolume: 1,
    })
  })
  test("endpoints and independent choices persist", () => {
    expect(parseSettings({ musicVolume: 0, sfxVolume: 1 })).toMatchObject({
      musicVolume: 0,
      sfxVolume: 1,
    })
    expect(parseSettings({ musicVolume: 1, sfxVolume: 0 })).toMatchObject({
      musicVolume: 1,
      sfxVolume: 0,
    })
  })
  test("hostile levels cannot become invalid audio gains", () => {
    for (const value of [NaN, Infinity, -Infinity, "0.6", undefined, null])
      expect(audioVolume(value, 0.25)).toBe(0.25)
    expect(audioVolume(-4, 0.25)).toBe(0)
    expect(audioVolume(4, 0.25)).toBe(1)
  })
  test("pre-unlock settings apply to separate music/effects buses", () => {
    const audio = kit()
    audio.setMusicVolume(0.8)
    audio.setSfxVolume(0.3)
    audio.setMenuMusic(true)
    audio.unlock()
    const c = Context.latest
    expect(c.gains[0]?.gain.value).toBe(0.5)
    expect(c.gains[1]?.gain.value).toBe(0.3)
    expect(c.media[0]?.connections[0]?.gain.value).toBeCloseTo(0.55 * 0.8)
    expect(c.gains[1]?.connections[0]).toBe(c.gains[0])
    expect(c.media[0]?.connections[0]?.connections[0]).toBe(c.gains[2])
  })
  test("music silence leaves countdown and impact effects routed through the effects slider", () => {
    const audio = kit()
    audio.setMenuMusic(true)
    audio.unlock()
    const c = Context.latest
    audio.setMusicVolume(0)
    expect(c.media[0]?.connections[0]?.gain.value).toBe(0)
    expect(c.gains[1]?.gain.value).toBe(1)
    audio.play("deadline-tick")
    audio.play("land")
    for (const voice of c.gains.slice(5)) expect(voice.connections[0]).toBe(c.gains[1])
    expect(c.gains.length).toBeGreaterThan(7)
  })
  test("effects silence leaves background music intact; global mute silences both", () => {
    const audio = kit()
    audio.setMenuMusic(true)
    audio.unlock()
    const c = Context.latest
    audio.setSfxVolume(0)
    expect(c.gains[1]?.gain.value).toBe(0)
    expect(c.media[0]?.connections[0]?.gain.value).toBeCloseTo(0.55 * 0.25)
    audio.setMuted(true)
    expect(c.gains[0]?.gain.value).toBe(0)
    expect(c.media[0]?.connections[0]?.gain.value).toBe(0)
    audio.setMuted(false)
    expect(c.gains[0]?.gain.value).toBe(0.5)
    expect(c.gains[1]?.gain.value).toBe(0)
    expect(c.media[0]?.connections[0]?.gain.value).toBeCloseTo(0.55 * 0.25)
  })
  test("race/menu transitions and hidden-page recovery preserve music level", () => {
    const audio = kit()
    audio.setMusicVolume(0.6)
    audio.setMenuMusic(true)
    audio.unlock()
    const c = Context.latest
    audio.startMusic()
    expect(c.media[1]?.connections[0]?.gain.value).toBeCloseTo(0.55 * 0.6)
    audio.setHidden(true)
    expect(c.media.every((node) => node.connections[0]?.gain.value === 0)).toBe(true)
    audio.setHidden(false)
    expect(c.media[1]?.connections[0]?.gain.value).toBeCloseTo(0.55 * 0.6)
    audio.stopMusic()
    expect(c.media[0]?.connections[0]?.gain.value).toBeCloseTo(0.55 * 0.6)
  })
  test("offline direct media also responds to music volume and mute", () => {
    kit()
    const player = new MusicPlayer(false)
    try {
      player.prime(new Context() as unknown as AudioContext, new Node() as unknown as AudioNode)
      player.play("menu", null)
      player.setVolume(0.4, null)
      expect(Media.all[0]?.volume).toBeCloseTo(0.55 * 0.4 * 0.5)
      player.setVolume(0, null)
      expect(Media.all[0]?.volume).toBe(0)
      player.setVolume(1, null)
      player.play(null, null)
      expect(Media.all[0]?.volume).toBe(0)
    } finally {
      player.dispose()
    }
  })
})
