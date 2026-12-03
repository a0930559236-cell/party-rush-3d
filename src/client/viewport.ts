/** Keep canvas and overlays in the visible browser area, including iOS scanner sheets. */
export type ViewportRect = {
  readonly width: number
  readonly height: number
  readonly left: number
  readonly top: number
}
type VisualArea = Pick<VisualViewport, "width" | "height" | "offsetLeft" | "offsetTop" | "scale">

export function viewportRect(
  width: number,
  height: number,
  visual: VisualArea | null,
): ViewportRect {
  const size = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.max(1, Math.round(n)) : 1)
  const layout = { width: size(width), height: size(height), left: 0, top: 0 }
  // Do not turn an accessibility pinch zoom into a new, smaller game layout.
  if (visual === null || !Number.isFinite(visual.scale) || Math.abs(visual.scale - 1) > 0.01)
    return layout
  if (
    !Number.isFinite(visual.width) ||
    !Number.isFinite(visual.height) ||
    visual.width <= 0 ||
    visual.height <= 0
  )
    return layout
  return {
    width: Math.min(layout.width, size(visual.width)),
    height: Math.min(layout.height, size(visual.height)),
    left: Number.isFinite(visual.offsetLeft) ? Math.max(0, visual.offsetLeft) : 0,
    top: Number.isFinite(visual.offsetTop) ? Math.max(0, visual.offsetTop) : 0,
  }
}

export function bindViewport(root: HTMLElement, resize: () => void): () => void {
  const visual = globalThis.visualViewport ?? null
  let pending: number | null = null
  let previous = ""
  const apply = (): void => {
    pending = null
    const rect = viewportRect(globalThis.innerWidth, globalThis.innerHeight, visual)
    const key = JSON.stringify(rect)
    if (key === previous) return
    previous = key
    root.style.setProperty("--game-width", `${rect.width}px`)
    root.style.setProperty("--game-height", `${rect.height}px`)
    root.style.setProperty("--game-left", `${rect.left}px`)
    root.style.setProperty("--game-top", `${rect.top}px`)
    resize()
  }
  const schedule = (): void => {
    if (pending === null) pending = requestAnimationFrame(apply)
  }
  globalThis.addEventListener("resize", schedule)
  globalThis.addEventListener("orientationchange", schedule)
  visual?.addEventListener("resize", schedule)
  visual?.addEventListener("scroll", schedule)
  apply()
  return () => {
    if (pending !== null) cancelAnimationFrame(pending)
    globalThis.removeEventListener("resize", schedule)
    globalThis.removeEventListener("orientationchange", schedule)
    visual?.removeEventListener("resize", schedule)
    visual?.removeEventListener("scroll", schedule)
  }
}
