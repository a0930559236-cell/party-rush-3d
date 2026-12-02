/** Local instrumentation only. Never imported by the production Worker entrypoint. */
import { createApp } from "../../src/server/app"
import { RoomDirectoryDurableObject as Directory } from "../../src/server/room-directory-do"
import { RoomDurableObject as Room } from "../../src/server/room-do"

function instrument(Base) {
  return class extends Base {
    constructor(ctx, env) {
      const counters = { get: 0, put: 0, setAlarm: 0, getAlarm: 0, deleteAll: 0 }
      for (const name of Object.keys(counters)) {
        const original = ctx.storage[name].bind(ctx.storage)
        Object.defineProperty(ctx.storage, name, {
          configurable: true,
          value: (...args) => {
            counters[name]++
            return original(...args)
          },
        })
      }
      super(ctx, env)
      this.testMetrics = {
        counters,
        fetches: 0,
        messages: 0,
        bytesIn: 0,
        alarms: 0,
        handlerWallMs: 0,
        instanceSince: Date.now(),
        rejectedStates: [],
      }
    }
    async fetch(request) {
      if (new URL(request.url).pathname === "/__test/metrics")
        return Response.json({
          ...this.testMetrics,
          sqliteBytes: this.ctx.storage.sql.databaseSize,
          sqliteConnectionChanges: this.ctx.storage.sql
            .exec("SELECT total_changes() AS changes")
            .one().changes,
        })
      this.testMetrics.fetches++
      const start = performance.now()
      try {
        return await super.fetch(request)
      } finally {
        this.testMetrics.handlerWallMs += performance.now() - start
      }
    }
    async webSocketMessage(socket, message) {
      this.testMetrics.messages++
      this.testMetrics.bytesIn +=
        typeof message === "string" ? new TextEncoder().encode(message).length : message.byteLength
      const start = performance.now()
      const before = socket.deserializeAttachment()?.transport
      const type = typeof message === "string" ? JSON.parse(message)?.payload?.type : null
      try {
        return await super.webSocketMessage(socket, message)
      } finally {
        this.testMetrics.handlerWallMs += performance.now() - start
        if (type === "state" && !before?.closed && socket.deserializeAttachment()?.closed)
          this.testMetrics.rejectedStates.push({
            at: Date.now(),
            tokensBefore: before?.stateBucket?.tokens,
            bucketAtMs: before?.stateBucket?.atMs,
            receivedBefore: before?.received,
          })
      }
    }
    async alarm() {
      this.testMetrics.alarms++
      const start = performance.now()
      try {
        return await super.alarm()
      } finally {
        this.testMetrics.handlerWallMs += performance.now() - start
      }
    }
  }
}
export const RoomDurableObject = instrument(Room)
export const RoomDirectoryDurableObject = instrument(Directory)
const app = createApp({
  siteverifyFetch: async (_url, init) => {
    const body = JSON.parse(String(init.body))
    if (!body.response.startsWith("local-fixture-")) return Response.json({ success: false })
    return Response.json({
      ...JSON.parse(atob(body.response.slice("local-fixture-".length))),
      success: true,
    })
  },
})
// biome-ignore lint/style/noDefaultExport: test-only Worker entrypoint
export default { fetch: app.fetch }
