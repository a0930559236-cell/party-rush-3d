/**
 * Per-course presentation data (規劃書 4.1): the course card, the sky, the
 * light, the backdrop set and the ambient effect. Pure data — the client turns
 * it into a scene in scene-kit.ts (applyTheme) and course-view.ts (backdrop).
 *
 * Rule that holds in every theme: hazards stay warm (red/orange with yellow
 * stripes) and helpers stay cool, so a night or snow palette never hides what
 * hurts.
 */

export const BACKDROP_KINDS = ["sunrise", "frost", "neon"] as const
export type BackdropKind = (typeof BACKDROP_KINDS)[number]

export const AMBIENT_KINDS = ["none", "snow", "motes"] as const
export type AmbientKind = (typeof AMBIENT_KINDS)[number]

export type CourseTheme = {
  readonly courseId: string
  readonly blurb: string
  /** Two colours for the course card's preview gradient. */
  readonly cardColors: readonly [string, string]
  readonly sky: { readonly top: string; readonly horizon: string }
  /** Distance fog; its colour is pre-brightened by the renderer to survive tone mapping. */
  readonly fog: { readonly color: string; readonly near: number; readonly far: number }
  readonly sun: { readonly color: string; readonly intensity: number }
  readonly fill: { readonly sky: string; readonly ground: string; readonly intensity: number }
  /** Tint of the light cards in the reflection studio (what gloss reflects). */
  readonly studio: { readonly key: string; readonly rim: string }
  readonly exposure: number
  readonly backdrop: BackdropKind
  readonly ambient: AmbientKind
  /** Glowing strips along deck edges (night course). */
  readonly deckGlow: readonly string[] | null
}

export const SUNRISE_THEME: CourseTheme = {
  courseId: "sunrise-scramble",
  blurb: "入門關卡：旋轉橫桿、移動平台、彈力球",
  cardColors: ["#7FA8FF", "#FFE0C0"],
  sky: { top: "#7FA8FF", horizon: "#FFE0C0" },
  fog: { color: "#FFE0C0", near: 120, far: 340 },
  sun: { color: "#FFF6E8", intensity: 1.45 },
  fill: { sky: "#BFD8FF", ground: "#FFD9B8", intensity: 0.25 },
  studio: { key: "#FFF5E6", rim: "#FFF5E6" },
  exposure: 0.86,
  backdrop: "sunrise",
  ambient: "none",
  deckGlow: null,
}

export const FROST_THEME: CourseTheme = {
  courseId: "frost-peaks",
  blurb: "第二關：冰面、擺錘、移動平台，地板會滑要提早轉向",
  cardColors: ["#8FD3FF", "#F4FBFF"],
  sky: { top: "#6FB8F0", horizon: "#EAF7FF" },
  fog: { color: "#EAF7FF", near: 110, far: 320 },
  sun: { color: "#F4FAFF", intensity: 1.5 },
  fill: { sky: "#D4ECFF", ground: "#C8F0E4", intensity: 0.3 },
  studio: { key: "#F2FAFF", rim: "#BDF5E4" },
  exposure: 0.84,
  backdrop: "frost",
  ambient: "snow",
  deckGlow: null,
}

export const NEON_THEME: CourseTheme = {
  courseId: "neon-city",
  blurb: "決賽：消失地板、彈跳墊、高速橫桿、擺錘，不能停留",
  cardColors: ["#2B1452", "#2C3E9E"],
  sky: { top: "#140A33", horizon: "#3A2A8C" },
  fog: { color: "#2A1E66", near: 90, far: 300 },
  sun: { color: "#C9B8FF", intensity: 1.05 },
  fill: { sky: "#7A5CFF", ground: "#FF4FB8", intensity: 0.55 },
  studio: { key: "#FF5FD2", rim: "#3FE6FF" },
  exposure: 0.95,
  backdrop: "neon",
  ambient: "motes",
  deckGlow: ["#FF3FB4", "#2FE8FF", "#FFE14D"],
}

export const TEST_YARD_THEME: CourseTheme = {
  ...SUNRISE_THEME,
  courseId: "test-yard",
  blurb: "開發用：擺錘、冰面、彈跳墊、消失地板",
  cardColors: ["#2FD9B6", "#CFEFFF"],
}

export const COURSE_THEMES: readonly CourseTheme[] = [
  SUNRISE_THEME,
  FROST_THEME,
  NEON_THEME,
  TEST_YARD_THEME,
]

export function themeFor(courseId: string): CourseTheme | null {
  return COURSE_THEMES.find((theme) => theme.courseId === courseId) ?? null
}

/** Every course has a look; unknown ids (a teammate's new course) fall back to sunrise. */
export function themeOrDefault(courseId: string): CourseTheme {
  return themeFor(courseId) ?? SUNRISE_THEME
}
