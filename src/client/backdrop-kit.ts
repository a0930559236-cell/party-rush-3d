/**
 * Shared pieces for the per-theme backdrops (規劃書 4.1): the common shape every
 * backdrop has, a seeded random source so layouts never change between visits,
 * and disposal of everything a backdrop built.
 */

import * as THREE from "three"

export type BackdropSet = {
  readonly group: THREE.Group
  update(timeSec: number, reducedMotion: boolean): void
  dispose(): void
}

/** Small deterministic PRNG (mulberry32) for decoration layouts. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Frees every geometry, material and texture under `group`. */
export function disposeGroup(group: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()
  group.traverse((object) => {
    if (
      object instanceof THREE.Mesh ||
      object instanceof THREE.Points ||
      object instanceof THREE.Sprite
    ) {
      geometries.add(object.geometry)
      const material = object.material
      for (const entry of Array.isArray(material) ? material : [material]) materials.add(entry)
    }
  })
  for (const geometry of geometries) geometry.dispose()
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof THREE.Texture) value.dispose()
    }
    if (material instanceof THREE.ShaderMaterial) {
      for (const uniform of Object.values(material.uniforms)) {
        if (uniform.value instanceof THREE.Texture) uniform.value.dispose()
      }
    }
    material.dispose()
  }
}
