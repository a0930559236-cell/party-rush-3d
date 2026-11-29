/**
 * `?bench=1` — GPU benchmark run on the demo laptop (規劃書 6.6, N-01).
 *
 * The dev machine has no usable GPU, so frame rate there says nothing about the
 * laptop. This page renders the same views under each graphics option and times
 * every frame on the real GPU: render, then a 1-pixel readPixels that waits for
 * the GPU to finish, so the number is GPU time and not capped by vsync.
 *
 * Antialiasing can only be chosen when the WebGL context is created, so the run
 * has two passes: this page with antialiasing on, then a reload with `aa=0`.
 * Pass one's numbers wait in sessionStorage for pass two to print the table.
 */

import * as THREE from "three"
import type { CourseDefinition, Vec3 } from "../shared/types"
import { applyQuality } from "./quality"
import { antialiasFromUrl, type SceneKit } from "./scene-kit"
import type { QualityLevel } from "./storage"

export type BenchHost = {
  readonly kit: SceneKit
  readonly course: CourseDefinition
  /** Puts the follow camera (and the sun) where it would be for a runner here. */
  placeCamera(position: Vec3, yaw: number): void
}

type Surfaces = "all" | "simple-large" | "none"

type Variant = {
  readonly id: string
  readonly label: string
  readonly base: QualityLevel
  readonly pixelRatioCap: number
  readonly shadows: boolean
  /** Which meshes keep the studio reflections (the PBR image lighting). */
  readonly surfaces: Surfaces
}

const VARIANTS: readonly Variant[] = [
  {
    id: "high",
    label: "高（目前）",
    base: "high",
    pixelRatioCap: 2,
    shadows: true,
    surfaces: "all",
  },
  {
    id: "med",
    label: "中（目前）",
    base: "medium",
    pixelRatioCap: 1.5,
    shadows: true,
    surfaces: "all",
  },
  {
    id: "med-1x",
    label: "中＋解析度 1 倍",
    base: "medium",
    pixelRatioCap: 1,
    shadows: true,
    surfaces: "all",
  },
  {
    id: "med-1x-large",
    label: "中＋1 倍＋大面積簡化",
    base: "medium",
    pixelRatioCap: 1,
    shadows: true,
    surfaces: "simple-large",
  },
  {
    id: "med-1x-none",
    label: "中＋1 倍＋無反射",
    base: "medium",
    pixelRatioCap: 1,
    shadows: true,
    surfaces: "none",
  },
  {
    id: "low",
    label: "低（目前）",
    base: "low",
    pixelRatioCap: 1,
    shadows: false,
    surfaces: "all",
  },
  {
    id: "low-large",
    label: "低＋大面積簡化",
    base: "low",
    pixelRatioCap: 1,
    shadows: false,
    surfaces: "simple-large",
  },
  {
    id: "low-none",
    label: "低＋無反射",
    base: "low",
    pixelRatioCap: 1,
    shadows: false,
    surfaces: "none",
  },
]

const SAMPLES_PER_VIEW = 15
const WARMUP_FRAMES = 4
/** A mesh covering more floor than this (m², world space) counts as "large". */
const LARGE_AREA = 12
const STORE_KEY = "party-rush-3d:bench-pass1"

/** Median GPU ms per view, per variant id. */
type PassResult = Record<string, readonly number[]>

export const benchRequested = (search: string): boolean =>
  new URLSearchParams(search).get("bench") === "1"

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => globalThis.requestAnimationFrame(() => resolve()))

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

/** Swaps big meshes (decks, ground, hills) to Lambert and back. */
class SurfaceSwap {
  private readonly originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>()
  private readonly cheap = new Map<THREE.Material, THREE.MeshLambertMaterial>()
  constructor(
    private readonly scene: THREE.Scene,
    private readonly kit: SceneKit,
  ) {}

  apply(mode: Surfaces): void {
    this.restore()
    // The variant decides reflections, whatever the base preset says.
    this.kit.setReflections(mode !== "none")
    if (mode !== "simple-large") return
    const box = new THREE.Box3()
    const size = new THREE.Vector3()
    this.scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh) || Array.isArray(object.material)) return
      const material = object.material
      if (!(material instanceof THREE.MeshStandardMaterial)) return
      box.setFromObject(object).getSize(size)
      if (size.x * size.z < LARGE_AREA) return
      this.originals.set(object, material)
      object.material = this.lambertFor(material)
    })
  }

  restore(): void {
    for (const [mesh, material] of this.originals) mesh.material = material
    this.originals.clear()
  }

  private lambertFor(material: THREE.MeshStandardMaterial): THREE.MeshLambertMaterial {
    const known = this.cheap.get(material)
    if (known !== undefined) return known
    const made = new THREE.MeshLambertMaterial({
      color: material.color,
      map: material.map,
      vertexColors: material.vertexColors,
      transparent: material.transparent,
      opacity: material.opacity,
    })
    this.cheap.set(material, made)
    return made
  }
}

async function measureVariant(
  host: BenchHost,
  swap: SurfaceSwap,
  variant: Variant,
  views: readonly Vec3[],
) {
  const { kit } = host
  applyQuality(kit, variant.base)
  kit.setPixelRatioCap(variant.pixelRatioCap)
  kit.renderer.shadowMap.enabled = variant.shadows
  kit.sun.castShadow = variant.shadows
  swap.apply(variant.surfaces)
  kit.scene.traverse((object) => {
    if (object instanceof THREE.Mesh && !Array.isArray(object.material))
      object.material.needsUpdate = true
  })

  const gl = kit.renderer.getContext()
  const pixel = new Uint8Array(4)
  const finish = (): void => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
  const perView: number[] = []
  for (const view of views) {
    host.placeCamera(view, host.course.spawnYaw)
    await kit.renderer.compileAsync(kit.scene, kit.camera)
    for (let i = 0; i < WARMUP_FRAMES; i++) {
      kit.render()
      finish()
      await nextFrame()
    }
    const times: number[] = []
    for (let i = 0; i < SAMPLES_PER_VIEW; i++) {
      finish()
      const start = performance.now()
      kit.render()
      finish()
      times.push(performance.now() - start)
      await nextFrame()
    }
    perView.push(median(times))
  }
  return perView
}

const cell = (ms: number | undefined): string =>
  ms === undefined ? "—" : `${ms.toFixed(1)} ms（${Math.min(999, Math.round(1000 / ms))} 幀）`

function overlay(): HTMLDivElement {
  const box = document.createElement("div")
  box.id = "bench"
  box.style.cssText =
    "position:fixed;inset:0;z-index:50;overflow:auto;padding:24px 16px;background:rgba(255,248,240,.94);color:#2a2440;font:16px/1.5 var(--font, system-ui)"
  document.body.append(box)
  return box
}

function status(box: HTMLElement, text: string): void {
  box.innerHTML = `<div style="max-width:760px;margin:0 auto"><h1 style="margin:0 0 8px">效能測試</h1><p>${text}</p></div>`
}

function report(box: HTMLElement, gpu: string, withAa: PassResult, withoutAa: PassResult): void {
  const screen = `${globalThis.innerWidth}×${globalThis.innerHeight}，縮放 ${globalThis.devicePixelRatio}`
  const worst = (values: readonly number[] | undefined): number | undefined =>
    values === undefined ? undefined : Math.max(...values)
  const rows = VARIANTS.map((v) => ({
    label: v.label,
    on: worst(withAa[v.id]),
    off: worst(withoutAa[v.id]),
    detail: `${v.id}: aa=[${(withAa[v.id] ?? []).map((n) => n.toFixed(1)).join(",")}] noaa=[${(withoutAa[v.id] ?? []).map((n) => n.toFixed(1)).join(",")}]`,
  }))
  const text = [
    `GPU: ${gpu}`,
    `screen: ${screen}`,
    ...rows.map((r) => `${r.label}\t抗鋸齒開 ${cell(r.on)}\t抗鋸齒關 ${cell(r.off)}`),
    ...rows.map((r) => r.detail),
  ].join("\n")
  const table = rows
    .map(
      (r) =>
        `<tr><td style="padding:6px 10px">${r.label}</td><td style="padding:6px 10px">${cell(r.on)}</td><td style="padding:6px 10px">${cell(r.off)}</td></tr>`,
    )
    .join("")
  box.innerHTML = `<div style="max-width:760px;margin:0 auto">
    <h1 style="margin:0 0 8px">效能測試結果</h1>
    <p style="margin:0 0 12px">每一格是三個視角中最慢的那個，每畫一張的時間；括號是換算的幀數，60 以上就是順暢。</p>
    <table style="border-collapse:collapse;background:#fff;border-radius:12px">
      <tr><th style="padding:6px 10px;text-align:left">設定</th><th style="padding:6px 10px;text-align:left">抗鋸齒開</th><th style="padding:6px 10px;text-align:left">抗鋸齒關</th></tr>
      ${table}
    </table>
    <p style="margin:12px 0 4px">繪圖裝置：${gpu}<br>畫面：${screen}</p>
    <textarea id="bench-text" readonly style="width:100%;height:140px;font:12px monospace">${text}</textarea>
    <p><button type="button" id="bench-copy" style="padding:10px 18px;font:inherit;font-weight:700;border:3px solid #2a2440;border-radius:14px;background:#ffd25e;cursor:pointer">複製結果</button>
    <a href="./" style="margin-left:12px">回到遊戲</a></p>
  </div>`
  document.getElementById("bench-copy")?.addEventListener("click", () => {
    const area = document.getElementById("bench-text")
    if (area instanceof HTMLTextAreaElement) {
      area.select()
      void navigator.clipboard?.writeText(area.value).catch(() => document.execCommand("copy"))
    }
  })
}

function readPassOne(): PassResult | null {
  try {
    const raw = globalThis.sessionStorage.getItem(STORE_KEY)
    return raw === null ? null : (JSON.parse(raw) as PassResult)
  } catch {
    return null
  }
}

/** Runs one pass; the antialiased pass reloads into the second one. */
export async function runBench(host: BenchHost, gpuName: string): Promise<void> {
  const box = overlay()
  const antialias = antialiasFromUrl(globalThis.location.search)
  status(
    box,
    `測試中，請不要操作（約 1 分鐘，中途會自動重新整理一次）……第 ${antialias ? 1 : 2} 輪，共 2 輪`,
  )
  const course = host.course
  const views: Vec3[] = [
    course.spawn,
    ...course.checkpoints.slice(1, 3).map((checkpoint) => checkpoint.respawn),
  ]
  const swap = new SurfaceSwap(host.kit.scene, host.kit)
  const result: Record<string, readonly number[]> = {}
  for (const [index, variant] of VARIANTS.entries()) {
    status(
      box,
      `測試中，請不要操作……第 ${antialias ? 1 : 2} 輪，共 2 輪：${index + 1} / ${VARIANTS.length}`,
    )
    result[variant.id] = await measureVariant(host, swap, variant, views)
  }
  swap.restore()

  if (antialias) {
    try {
      globalThis.sessionStorage.setItem(STORE_KEY, JSON.stringify(result))
    } catch {
      // No storage: report this pass alone below.
      report(box, gpuName, result, {})
      return
    }
    const url = new URL(globalThis.location.href)
    url.searchParams.set("aa", "0")
    globalThis.location.replace(url.toString())
    return
  }
  report(box, gpuName, readPassOne() ?? {}, result)
}
