import { describe, expect, test } from "bun:test"
import { FpsMeter, LOW_FPS_SECONDS } from "../src/client/fps-meter"
import { defaultQuality, isSoftwareRendererName, lowerQuality } from "../src/client/quality"
import type { KeyValueStore } from "../src/client/storage"
import {
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  loadProfile,
  loadSettings,
  saveProfile,
  saveSettings,
} from "../src/client/storage"

function memoryStore(): KeyValueStore & { readonly data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  }
}

describe("storage", () => {
  test("round-trips settings and profile", () => {
    const store = memoryStore()
    saveSettings(
      {
        quality: "low",
        muted: true,
        showFps: true,
        rivals: "easy",
        musicVolume: 0.4,
        sfxVolume: 0,
      },
      store,
    )
    saveProfile({ name: "小明", colorIndex: 3, hat: "crown", pattern: "star" }, store)
    expect(loadSettings(store)).toEqual({
      quality: "low",
      muted: true,
      showFps: true,
      rivals: "easy",
      musicVolume: 0.4,
      sfxVolume: 0,
    })
    expect(loadProfile(store)).toEqual({
      name: "小明",
      colorIndex: 3,
      hat: "crown",
      pattern: "star",
    })
  })

  test("falls back to defaults on missing, broken or hostile data", () => {
    const store = memoryStore()
    expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS)
    store.data.set("party-rush-3d:settings", "{not json")
    expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS)
    store.data.set("party-rush-3d:settings", JSON.stringify({ quality: "ultra", muted: "yes" }))
    expect(loadSettings(store)).toEqual({
      quality: null,
      muted: false,
      showFps: false,
      rivals: "mixed",
      musicVolume: 0.25,
      sfxVolume: 1,
    })
    store.data.set("party-rush-3d:profile", JSON.stringify({ name: 42, colorIndex: -1 }))
    expect(loadProfile(store)).toEqual(DEFAULT_PROFILE)
  })

  test("a throwing or missing store never breaks the game", () => {
    const throwing: KeyValueStore = {
      getItem: () => {
        throw new Error("blocked")
      },
      setItem: () => {
        throw new Error("quota")
      },
      removeItem: () => {
        throw new Error("blocked")
      },
    }
    expect(loadSettings(throwing)).toEqual(DEFAULT_SETTINGS)
    expect(() => saveSettings(DEFAULT_SETTINGS, throwing)).not.toThrow()
    expect(loadProfile(null)).toEqual(DEFAULT_PROFILE)
  })
})

describe("quality", () => {
  test("steps down one level at a time", () => {
    expect(lowerQuality("high")).toBe("medium")
    expect(lowerQuality("medium")).toBe("low")
    expect(lowerQuality("low")).toBeNull()
  })

  test("touch devices start on low", () => {
    expect(defaultQuality(true)).toBe("low")
    expect(defaultQuality(false)).toBe("medium")
  })

  test("recognises software renderers", () => {
    expect(
      isSoftwareRendererName(
        "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)",
      ),
    ).toBe(true)
    expect(isSoftwareRendererName("llvmpipe (LLVM 17.0.6, 256 bits)")).toBe(true)
    expect(
      isSoftwareRendererName("ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11)"),
    ).toBe(true)
    expect(
      isSoftwareRendererName(
        "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      ),
    ).toBe(false)
  })
})

describe("FpsMeter", () => {
  const run = (meter: FpsMeter, fps: number, seconds: number, watching = true): boolean => {
    let fired = false
    for (let index = 0; index < Math.round(fps * seconds); index += 1) {
      if (meter.frame(1 / fps, watching)) fired = true
    }
    return fired
  }

  test("reports the frame rate", () => {
    const meter = new FpsMeter()
    run(meter, 60, 1)
    expect(Math.round(meter.fps)).toBe(60)
  })

  test("fires only after a sustained low frame rate while watching", () => {
    const meter = new FpsMeter()
    expect(run(meter, 30, LOW_FPS_SECONDS - 1)).toBe(false)
    expect(run(meter, 30, 2)).toBe(true)
    expect(run(new FpsMeter(), 30, LOW_FPS_SECONDS + 2, false)).toBe(false)
    expect(run(new FpsMeter(), 55, LOW_FPS_SECONDS + 2)).toBe(false)
  })

  test("a good stretch resets the streak", () => {
    const meter = new FpsMeter()
    run(meter, 30, LOW_FPS_SECONDS - 1)
    run(meter, 60, 1)
    expect(run(meter, 30, LOW_FPS_SECONDS - 1)).toBe(false)
  })
})
