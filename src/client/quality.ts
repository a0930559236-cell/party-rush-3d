/**
 * Graphics quality presets and the hardware-acceleration check (規劃書 6.6, F-14).
 *
 * Lesson from 11/24: with browser hardware acceleration off, WebGL falls back to a
 * CPU rasteriser and the game drops to ~15 FPS. We detect that and tell the
 * player how to fix it, and let them trade looks for speed with three presets.
 */

import * as THREE from "three"
import type { SceneKit } from "./scene-kit"
import type { QualityLevel } from "./storage"

export type QualityPreset = {
  readonly label: string
  /** Upper bound for devicePixelRatio. */
  readonly pixelRatioCap: number
  /** 0 = shadows off. */
  readonly shadowMapSize: number
  /** Glossy clearcoat layer on the vinyl materials. */
  readonly clearcoat: boolean
  /** Studio reflection map (scene.environment); off lifts the fill light instead. */
  readonly reflections: boolean
}

export const QUALITY_PRESETS: Readonly<Record<QualityLevel, QualityPreset>> = {
  high: { label: "高", pixelRatioCap: 2, shadowMapSize: 2048, clearcoat: true, reflections: true },
  medium: {
    label: "中",
    pixelRatioCap: 1.5,
    shadowMapSize: 1024,
    clearcoat: true,
    reflections: true,
  },
  low: { label: "低", pixelRatioCap: 1, shadowMapSize: 0, clearcoat: false, reflections: false },
}

/** One step down, or null when already at the bottom. */
export function lowerQuality(level: QualityLevel): QualityLevel | null {
  if (level === "high") return "medium"
  if (level === "medium") return "low"
  return null
}

/** Phones and tablets start on low; everything else on medium. */
export function defaultQuality(coarsePointer: boolean): QualityLevel {
  return coarsePointer ? "low" : "medium"
}

const CLEARCOAT_KEY = "partyRushClearcoat"

/**
 * Below the low preset: when even low stays slow (a weak phone), the game
 * renders fewer pixels, one step at a time, down to this fraction.
 */
export const RENDER_SCALES = [1, 0.85, 0.7] as const

export function applyQuality(kit: SceneKit, level: QualityLevel, renderScale = 1): void {
  const preset = QUALITY_PRESETS[level]
  kit.setPixelRatioCap(preset.pixelRatioCap * renderScale)
  kit.setReflections(preset.reflections)

  const shadows = preset.shadowMapSize > 0
  kit.renderer.shadowMap.enabled = shadows
  kit.sun.castShadow = shadows
  if (shadows && kit.sun.shadow.mapSize.x !== preset.shadowMapSize) {
    kit.sun.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize)
    kit.sun.shadow.map?.dispose()
    kit.sun.shadow.map = null
  }

  kit.scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return
    const materials = Array.isArray(object.material) ? object.material : [object.material]
    for (const material of materials) {
      if (material instanceof THREE.MeshStandardMaterial) material.needsUpdate = true
      if (!(material instanceof THREE.MeshPhysicalMaterial)) continue
      if (material.userData[CLEARCOAT_KEY] === undefined)
        material.userData[CLEARCOAT_KEY] = material.clearcoat
      const authored = material.userData[CLEARCOAT_KEY] as number
      material.clearcoat = preset.clearcoat ? authored : 0
    }
  })
}

const SOFTWARE_RENDERERS = /swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/i

/** Pure classifier for the unmasked WebGL renderer string. */
export const isSoftwareRendererName = (name: string): boolean => SOFTWARE_RENDERERS.test(name)

/** The GPU name the browser reports, or null when the browser hides it. */
export function rendererName(renderer: THREE.WebGLRenderer): string | null {
  const gl = renderer.getContext()
  const info = gl.getExtension("WEBGL_debug_renderer_info")
  if (info === null) return null
  const name: unknown = gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
  return typeof name === "string" ? name : null
}
