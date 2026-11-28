/**
 * Per-course presentation data (規劃書 4.1). P1 only carries what the
 * course-select screen needs; P3 adds sky, palette and ambient effects.
 */

export type CourseTheme = {
  readonly courseId: string
  readonly blurb: string
  /** Two colours for the course card's preview gradient. */
  readonly cardColors: readonly [string, string]
}

export const COURSE_THEMES: readonly CourseTheme[] = [
  {
    courseId: "sunrise-scramble",
    blurb: "入門關卡：旋轉橫桿、移動平台、彈力球",
    cardColors: ["#7FA8FF", "#FFE0C0"],
  },
  {
    courseId: "test-yard",
    blurb: "開發用：擺錘、冰面、彈跳墊、消失地板",
    cardColors: ["#2FD9B6", "#CFEFFF"],
  },
]

export function themeFor(courseId: string): CourseTheme | null {
  return COURSE_THEMES.find((theme) => theme.courseId === courseId) ?? null
}
