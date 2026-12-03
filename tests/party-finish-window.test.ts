import { expect, test } from "bun:test"
import type { RoomRecord } from "../src/server/room-session"
import { matchStandings } from "../src/shared/party-match"
import { authenticatedFixture } from "./support/authenticated-room-fixtures"
import { TEST_NOW } from "./support/server-fixtures"

async function race(count = 3) {
  const f = await authenticatedFixture(8, 120000, 900000, { fillBots: false, targetPlayers: 8 })
  const host = await f.join(true),
    peers = [host]
  for (let i = 1; i < count; i++) peers.push(await f.join())
  for (const p of peers) await f.command(p, { type: "ready", ready: true })
  await f.command(host, { type: "start" })
  await f.session.alarm(TEST_NOW + 3000)
  return {
    ...f,
    host,
    peers,
    async recoverNow() {
      await f.recover()
      return f.session
    },
  }
}

test("first finisher broadcasts one server deadline; exact boundary is DNF, before boundary scores", async () => {
  const f = await race(),
    a = f.peers[1],
    b = f.peers[2]
  if (!a || !b) throw new Error("Missing peers")
  await f.finish(f.host, TEST_NOW + 5000)
  const deadline = a.last("roster").match?.finishDeadlineMs
  expect(deadline).toBe(TEST_NOW + 15000)
  expect(b.last("roster").match?.finishDeadlineMs).toBe(deadline)
  await f.finish(a, TEST_NOW + 14999)
  await f.finish(b, TEST_NOW + 15000)
  const results = f.host.last("results")
  expect(results.results.map((r) => [r.place, r.timeMs === null])).toEqual([
    [1, false],
    [2, false],
    [0, true],
  ])
  if (!results.match) throw new Error("Missing series state")
  expect(matchStandings(results.match).map((r) => r.points)).toEqual([3, 2, 0])
  await f.command(f.host, { type: "restart" }, TEST_NOW + 16000)
  expect(f.host.last("phase").match?.finishDeadlineMs).toBeNull()
  expect(f.host.last("phase").match?.roundIndex).toBe(1)
})

test("winner disconnect and Hibernation preserve deadline; alarm closes remaining racers as DNF", async () => {
  const f = await race(),
    guest = f.peers[1]
  if (!guest) throw new Error("Missing guest")
  await f.finish(f.host, TEST_NOW + 6000)
  await f.session.leave(f.host, TEST_NOW + 6001)
  f.host.close()
  const session = await f.recoverNow()
  await session.alarm(TEST_NOW + 16000)
  const result = guest.last("results")
  expect(result.match?.finishDeadlineMs).toBe(TEST_NOW + 16000)
  expect(String(result.results[0]?.id)).toBe(f.host.last("session").you)
  expect(result.results.filter((r) => r.timeMs === null).every((r) => r.place === 0)).toBe(true)
  expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("finished")
})

test("same server timestamp orders finishes by serialized arrival rather than initial roster", async () => {
  const f = await race(),
    a = f.peers[1],
    b = f.peers[2]
  if (!a || !b) throw new Error("Missing peers")
  await f.finish(b, TEST_NOW + 7000)
  await f.finish(a, TEST_NOW + 7000)
  await f.finish(f.host, TEST_NOW + 7000)
  expect(f.host.last("results").results.map((r) => String(r.id))).toEqual([
    b.last("session").you,
    a.last("session").you,
    f.host.last("session").you,
  ])
})

test("a late first finisher still receives the full 10 seconds rather than the no-finisher safety cap", async () => {
  const f = await race(2),
    guest = f.peers[1]
  if (!guest) throw new Error("Missing guest")
  for (let elapsed = 10000; elapsed <= 180000; elapsed += 10000)
    for (const player of f.peers)
      await f.command(
        player,
        { type: "state", p: [0, 1, 0], v: [0, 0, 0], yaw: 0, st: "idle", cp: 0 },
        TEST_NOW + elapsed,
      )
  await f.finish(f.host, TEST_NOW + 182000)
  expect(guest.last("roster").match?.finishDeadlineMs).toBe(TEST_NOW + 192000)
  await f.session.alarm(TEST_NOW + 183000)
  expect((await f.storage.get<RoomRecord>("room"))?.room.phase).toBe("racing")
  await f.finish(guest, TEST_NOW + 191999)
  expect(f.host.last("results").results.every((r) => r.timeMs !== null)).toBe(true)
})
