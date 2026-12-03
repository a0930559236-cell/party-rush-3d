import { expect, test } from "bun:test"
import { FinishCountdownAudio, finishCountdownView } from "../src/client/finish-countdown"
import { newPartyMatch, PARTY_FINISH_WINDOW_MS } from "../src/shared/party-match"

const match = { ...newPartyMatch({ fillBots: false, targetPlayers: 8 }), finishDeadlineMs: 110000 }

test("presentation follows the server deadline, including the exact 10 second boundary", () => {
  expect(PARTY_FINISH_WINDOW_MS).toBe(10000)
  expect(finishCountdownView(match, 100000)?.remaining).toBe(10)
  expect(finishCountdownView(match, 100001)?.remaining).toBe(10)
  expect(finishCountdownView(match, 101000)?.remaining).toBe(9)
  expect(finishCountdownView(match, 109999)?.remaining).toBe(1)
  expect(finishCountdownView(match, 110000)?.remaining).toBe(0)
  expect(finishCountdownView(match, 111000)?.remaining).toBe(0)
  expect(finishCountdownView(undefined, 100000)).toBeNull()
  expect(finishCountdownView({ ...match, finishDeadlineMs: null }, 100000)).toBeNull()
  expect(
    finishCountdownView(
      { ...match, rounds: [{ course: "sunrise-scramble", results: [] }] },
      100000,
    ),
  ).toBeNull()
})

test("audio starts once, ticks once per second and emphasizes 3, 2, 1", () => {
  const feedback = new FinishCountdownAudio()
  expect(feedback.update(finishCountdownView(match, 100000))).toBe("deadline-start")
  expect(feedback.update(finishCountdownView(match, 100010))).toBeNull()
  for (let second = 9; second >= 1; second--) {
    const view = finishCountdownView(match, 110000 - second * 1000)
    expect(feedback.update(view)).toBe(second <= 3 ? "deadline-urgent" : "deadline-tick")
    expect(feedback.update(view)).toBeNull()
  }
  expect(feedback.update(finishCountdownView(match, 110000))).toBe("deadline-end")
  expect(feedback.update(finishCountdownView(match, 110500))).toBeNull()
})

test("clock corrections and background gaps cannot cause repeated or catch-up beep bursts", () => {
  const feedback = new FinishCountdownAudio()
  feedback.update(finishCountdownView(match, 100000))
  expect(feedback.update(finishCountdownView(match, 104000))).toBe("deadline-tick")
  expect(feedback.update(finishCountdownView(match, 103000))).toBeNull()
  expect(feedback.update(finishCountdownView(match, 104000))).toBeNull()
  expect(feedback.update(finishCountdownView(match, 109000))).toBe("deadline-urgent")
  expect(feedback.update(finishCountdownView(match, 110001))).toBe("deadline-end")
})

test("next round, replay and leaving party reset feedback without keeping the prior countdown", () => {
  const feedback = new FinishCountdownAudio()
  feedback.update(finishCountdownView(match, 100000))
  expect(feedback.update(null)).toBeNull()
  expect(
    feedback.update(
      finishCountdownView({ ...match, roundIndex: 1, finishDeadlineMs: 210000 }, 200000),
    ),
  ).toBe("deadline-start")
  expect(feedback.update(finishCountdownView({ ...match, finishDeadlineMs: 310000 }, 300000))).toBe(
    "deadline-start",
  )
  expect(feedback.update(finishCountdownView({ ...match, finishDeadlineMs: 0 }, 100000))).toBeNull()
})
