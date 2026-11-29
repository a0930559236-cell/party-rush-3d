/**
 * The character preview on the outfit screen (規劃書 4.2), updated the moment
 * an option changes. It stands still (play-test 11/29: the turning was not
 * wanted) and hops once when something changes.
 *
 * A small renderer of its own on the panel's canvas, created the first time
 * the screen opens and drawing only while the screen is visible — so it costs
 * nothing during a race.
 */

import * as THREE from "three"
import { SUNRISE_THEME } from "../shared/course-themes"
import { createRunner } from "../shared/player"
import type { RunnerLook } from "./runner-view"
import { RunnerView } from "./runner-view"
import { createStudioEnvironment } from "./scene-kit"

export class OutfitPreview {
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera(30, 1, 0.1, 50)
  /** Turned a little to the side so hats read in depth; it does not spin. */
  private readonly sim = createRunner({ x: 0, y: 0.45, z: 0 }, 0.3)
  private view: RunnerView | null = null
  private handle = 0
  private lastMs = 0
  private hop = 0

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly reducedMotion: boolean,
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    this.renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 0.95
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    const studio = createStudioEnvironment(SUNRISE_THEME)
    this.scene.environment = pmrem.fromScene(studio, 0.04).texture
    pmrem.dispose()
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#c9b8ff", 1.2))
    const key = new THREE.DirectionalLight("#fff4e0", 2.2)
    key.position.set(2, 4, 3)
    this.scene.add(key)
    this.camera.position.set(0, 1.5, 6.2)
    this.camera.lookAt(0, 1.0, 0)
  }

  setLook(look: RunnerLook): void {
    if (this.view !== null) {
      this.scene.remove(this.view.group)
      this.view.dispose()
    }
    this.view = new RunnerView(look)
    this.scene.add(this.view.group)
    // A little hop so the change is noticed.
    this.hop = this.reducedMotion ? 0 : 1
  }

  start(): void {
    if (this.handle !== 0) return
    this.lastMs = performance.now()
    const frame = (nowMs: number): void => {
      this.handle = globalThis.requestAnimationFrame(frame)
      const dt = Math.min(0.1, (nowMs - this.lastMs) / 1000)
      this.lastMs = nowMs
      this.draw(dt)
    }
    this.handle = globalThis.requestAnimationFrame(frame)
  }

  stop(): void {
    globalThis.cancelAnimationFrame(this.handle)
    this.handle = 0
  }

  private draw(dt: number): void {
    const width = this.canvas.clientWidth
    const height = this.canvas.clientHeight
    if (width === 0 || height === 0) return
    if (this.canvas.width !== Math.round(width * this.renderer.getPixelRatio())) {
      this.renderer.setSize(width, height, false)
      this.camera.aspect = width / height
      this.camera.updateProjectionMatrix()
    }
    this.hop = Math.max(0, this.hop - dt * 2.6)
    const lift = Math.sin(this.hop * Math.PI) * 0.35
    this.sim.position.y = 0.45 + lift
    this.sim.grounded = lift < 0.01
    this.sim.velocity.y = this.hop > 0.5 ? 3 : -3
    this.view?.update(this.sim, dt)
    this.renderer.render(this.scene, this.camera)
  }

  dispose(): void {
    this.stop()
    this.view?.dispose()
    this.renderer.dispose()
  }
}
