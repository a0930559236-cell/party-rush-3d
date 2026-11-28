/**
 * Ambient particles (規劃書 4.1): falling snow on 冰晶雪嶺, rising light motes
 * on 霓虹夜城. One Points draw, animated entirely in the vertex shader: each
 * particle wraps inside a box that follows the camera, so a few hundred
 * points read as weather everywhere on the course and the CPU does nothing
 * per particle.
 */

import * as THREE from "three"
import type { AmbientKind } from "../shared/course-themes"
import { seeded } from "./backdrop-kit"
import type { QualityLevel } from "./storage"

const BOX = new THREE.Vector3(56, 26, 56)

const VERTEX = /* glsl */ `
  uniform float time;
  uniform vec3 focus;
  uniform vec3 box;
  uniform float rise;
  uniform float size;
  uniform float pixelRatio;
  attribute vec4 seed;
  attribute vec3 tint;
  varying vec3 vTint;
  varying float vFade;
  void main() {
    vTint = tint;
    float speed = mix(0.7, 1.6, seed.w);
    vec3 p = seed.xyz * box;
    p.y += rise * time * speed;
    p.x += sin(time * 0.7 + seed.w * 12.0) * 0.8;
    p.z += cos(time * 0.5 + seed.x * 9.0) * 0.8;
    // Wrap into a box centred on the camera focus.
    vec3 origin = focus - box * 0.5;
    p = origin + mod(p - origin, box);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = size * pixelRatio * (20.0 / -mv.z) * mix(0.6, 1.3, seed.y);
    // Fade near the top and bottom of the box so the wrap never pops.
    float h = (p.y - origin.y) / box.y;
    vFade = smoothstep(0.0, 0.15, h) * smoothstep(1.0, 0.85, h);
  }
`

const FRAGMENT = /* glsl */ `
  uniform float opacity;
  varying vec3 vTint;
  varying float vFade;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float alpha = smoothstep(0.5, 0.15, d) * opacity * vFade;
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(vTint, alpha);
  }
`

type Look = {
  readonly count: number
  readonly rise: number
  readonly size: number
  readonly opacity: number
  readonly additive: boolean
  readonly colors: readonly string[]
}

const LOOKS: Readonly<Record<Exclude<AmbientKind, "none">, Look>> = {
  snow: { count: 700, rise: -2.2, size: 5, opacity: 0.9, additive: false, colors: ["#FFFFFF"] },
  motes: {
    count: 320,
    rise: 1.4,
    size: 6,
    opacity: 0.85,
    additive: true,
    colors: ["#FF4FC8", "#3FE8FF", "#FFE14D"],
  },
}

/** Fewer particles on lower quality (規劃書 6.6). */
const DENSITY: Readonly<Record<QualityLevel, number>> = { high: 1, medium: 0.7, low: 0.4 }

export class Ambient {
  readonly points: THREE.Points | null
  private readonly material: THREE.ShaderMaterial | null
  private readonly full: number

  constructor(kind: AmbientKind) {
    if (kind === "none") {
      this.points = null
      this.material = null
      this.full = 0
      return
    }
    const look = LOOKS[kind]
    const random = seeded(kind === "snow" ? 3 : 9)
    const seeds = new Float32Array(look.count * 4)
    const tints = new Float32Array(look.count * 3)
    const color = new THREE.Color()
    for (let index = 0; index < look.count; index += 1) {
      for (let k = 0; k < 4; k += 1) seeds[index * 4 + k] = random()
      color.set(look.colors[index % look.colors.length] ?? "#FFFFFF")
      tints[index * 3] = color.r
      tints[index * 3 + 1] = color.g
      tints[index * 3 + 2] = color.b
    }
    const geometry = new THREE.BufferGeometry()
    // Positions are computed in the shader; this attribute only sets the count.
    geometry.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(look.count * 3), 3),
    )
    geometry.setAttribute("seed", new THREE.BufferAttribute(seeds, 4))
    geometry.setAttribute("tint", new THREE.BufferAttribute(tints, 3))
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        time: { value: 0 },
        focus: { value: new THREE.Vector3() },
        box: { value: BOX.clone() },
        rise: { value: look.rise },
        size: { value: look.size },
        opacity: { value: look.opacity },
        pixelRatio: { value: 1 },
      },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: look.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      toneMapped: false,
      fog: false,
    })
    this.points = new THREE.Points(geometry, this.material)
    this.points.frustumCulled = false
    this.full = look.count
  }

  setQuality(level: QualityLevel, pixelRatio: number): void {
    if (this.points === null || this.material === null) return
    this.points.geometry.setDrawRange(0, Math.round(this.full * DENSITY[level]))
    const uniform = this.material.uniforms.pixelRatio
    if (uniform !== undefined) uniform.value = pixelRatio
  }

  update(timeSec: number, focus: THREE.Vector3, reducedMotion: boolean): void {
    if (this.material === null) return
    const time = this.material.uniforms.time
    if (time !== undefined) time.value = reducedMotion ? timeSec * 0.25 : timeSec
    this.material.uniforms.focus?.value.copy(focus)
  }

  dispose(): void {
    this.points?.geometry.dispose()
    this.material?.dispose()
  }
}
