import { describe, expect, test } from "bun:test"
import type { KeyValueStore } from "../src/client/storage"
import { DEFAULT_PROFILE, loadProfile, saveProfile } from "../src/client/storage"
import {
  DEFAULT_COSMETICS,
  HATS,
  npcCosmetics,
  PATTERNS,
  parseCosmetics,
  rivalColorSlots,
} from "../src/shared/cosmetics"
import { RUNNER_COLORS } from "../src/shared/course"

function memoryStore(): KeyValueStore & { readonly data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  }
}

describe("cosmetics (規劃書 4.2, F-09)", () => {
  test("six hats and four belly patterns, as planned", () => {
    expect(HATS).toEqual(["none", "party", "crown", "bunny", "chef", "halo"])
    expect(PATTERNS).toEqual(["plain", "stripes", "dots", "star"])
    expect(RUNNER_COLORS).toHaveLength(8)
  })

  test("untrusted data is cleaned field by field (it may arrive over the network)", () => {
    expect(parseCosmetics({ color: 3, hat: "crown", pattern: "star" })).toEqual({
      color: 3,
      hat: "crown",
      pattern: "star",
    })
    expect(parseCosmetics({ color: 99, hat: "tophat", pattern: 1 })).toEqual(DEFAULT_COSMETICS)
    expect(parseCosmetics([1, 2])).toBeNull()
  })

  test("a computer racer always wears the same outfit", () => {
    const a = npcCosmetics("襪子先生", 4)
    expect(npcCosmetics("襪子先生", 4)).toEqual(a)
    expect(a.color).toBe(4)
    expect(HATS).toContain(a.hat)
    expect(PATTERNS).toContain(a.pattern)
  })

  test("the seven rivals never share the player's colour or each other's", () => {
    for (let player = 0; player < RUNNER_COLORS.length; player += 1) {
      const slots = rivalColorSlots(player, 7)
      expect(slots).toHaveLength(7)
      expect(slots).not.toContain(player)
      expect(new Set(slots).size).toBe(7)
    }
  })

  test("the outfit is remembered with the profile", () => {
    const store = memoryStore()
    saveProfile({ name: "小美", colorIndex: 5, hat: "bunny", pattern: "dots" }, store)
    expect(loadProfile(store)).toEqual({
      name: "小美",
      colorIndex: 5,
      hat: "bunny",
      pattern: "dots",
    })
    store.data.set("party-rush-3d:profile", JSON.stringify({ name: "舊版", colorIndex: 2 }))
    expect(loadProfile(store)).toEqual({ ...DEFAULT_PROFILE, name: "舊版", colorIndex: 2 })
  })
})
