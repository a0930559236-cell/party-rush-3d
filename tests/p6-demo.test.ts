import { describe, expect, test } from "bun:test"
import { parseShortcut, shortcutLabel } from "../src/client/demo-shortcut"
import { SurvivalRun } from "../src/client/survival-run"
import { createNpcEntrants, RIVAL_FIELDS } from "../src/shared/npc"
import { isPlayer, skipRound, startTournament, TOURNAMENT_ROUNDS } from "../src/shared/tournament"

const COURSES = ["sunrise-scramble", "frost-peaks", "neon-city"]
const rivals = () => createNpcEntrants(7, 7, RIVAL_FIELDS.mixed)

describe("demo shortcut URLs", () => {
  test("no mode means no shortcut", () => {
    expect(parseShortcut("", COURSES)).toBeNull()
    expect(parseShortcut("?fps=1", COURSES)).toBeNull()
    expect(parseShortcut("?mode=party", COURSES)).toBeNull()
  })

  test("survival rounds are clamped and watching needs an earlier round", () => {
    expect(parseShortcut("?mode=survival&round=3", COURSES)).toEqual({
      kind: "survival",
      round: 3,
      watch: false,
      rivals: null,
    })
    expect(parseShortcut("?mode=tournament&round=9&watch=1", COURSES)).toMatchObject({
      round: TOURNAMENT_ROUNDS.length,
      watch: true,
    })
    expect(parseShortcut("?mode=survival&watch=1", COURSES)).toMatchObject({
      round: 1,
      watch: false,
    })
    expect(parseShortcut("?mode=survival&round=abc", COURSES)).toMatchObject({ round: 1 })
  })

  test("race and trial pick a course by number; rivals only if valid", () => {
    expect(parseShortcut("?mode=trial&course=3&rivals=hard", COURSES)).toEqual({
      kind: "trial",
      courseId: "neon-city",
      rivals: "hard",
    })
    expect(parseShortcut("?mode=race&course=7&rivals=nope", COURSES)).toEqual({
      kind: "race",
      courseId: "neon-city",
      rivals: null,
    })
  })

  test("the button says where it goes", () => {
    const name = (id: string) => (id === "frost-peaks" ? "冰晶雪嶺" : id)
    expect(shortcutLabel({ kind: "survival", round: 3, watch: false, rivals: null }, name)).toBe(
      "開始：淘汰賽決賽",
    )
    expect(shortcutLabel({ kind: "survival", round: 3, watch: true, rivals: null }, name)).toBe(
      "開始：決賽（觀戰）",
    )
    expect(shortcutLabel({ kind: "race", courseId: "frost-peaks", rivals: null }, name)).toBe(
      "開始：競速闖關　冰晶雪嶺",
    )
  })
})

describe("skipping tournament rounds", () => {
  test("a skipped round keeps the qualify count and the player", () => {
    const state = skipRound(startTournament({ name: "我", colorIndex: 0 }, rivals()), true)
    expect(state.roundIndex).toBe(1)
    expect(state.alive.length).toBe(TOURNAMENT_ROUNDS[0]?.qualify ?? -1)
    expect(state.alive.some(isPlayer)).toBe(true)
  })

  test("the stronger rivals go through first", () => {
    const field = rivals()
    const state = skipRound(startTournament({ name: "我", colorIndex: 0 }, field), true)
    const strength = { hard: 0, normal: 1, easy: 2 } as const
    const kept = state.alive.filter((entrant) => !isPlayer(entrant))
    const dropped = field.filter(
      (rival) => !kept.some((entrant) => entrant.id === String(rival.id)),
    )
    const worstKept = Math.max(...kept.map((entrant) => strength[entrant.difficulty ?? "normal"]))
    for (const rival of dropped)
      expect(strength[rival.difficulty]).toBeGreaterThanOrEqual(worstKept)
  })

  test("jumping to the final: racing it, or already out and watching", () => {
    const racing = new SurvivalRun({ name: "我", colorIndex: 0 }, rivals())
    racing.skipRounds(2, false)
    expect(racing.isFinal).toBe(true)
    expect(racing.playerRacing).toBe(true)
    expect(racing.rivals().length).toBe(3)

    const watching = new SurvivalRun({ name: "我", colorIndex: 0 }, rivals())
    watching.skipRounds(2, true)
    expect(watching.isFinal).toBe(true)
    expect(watching.playerRacing).toBe(false)
    expect(watching.rivals().length).toBe(4)
  })

  test("skipping never runs past the final", () => {
    const run = new SurvivalRun({ name: "我", colorIndex: 0 }, rivals())
    run.skipRounds(10, false)
    expect(run.isFinal).toBe(true)
    expect(run.over).toBe(false)
  })
})
