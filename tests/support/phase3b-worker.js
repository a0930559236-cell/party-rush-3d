/** Test-only entrypoint. Production src/server/index.ts never imports this module. */
import { createApp } from "../../src/server/app"

export { RoomDirectoryDurableObject } from "../../src/server/room-directory-do"
export { RoomDurableObject } from "../../src/server/room-do"

const localApp = createApp({
  siteverifyFetch: async (_url, init) => {
    const body = JSON.parse(String(init.body))
    if (!body.response.startsWith("local-fixture-")) return Response.json({ success: false })
    try {
      return Response.json({
        ...JSON.parse(atob(body.response.slice("local-fixture-".length))),
        success: true,
      })
    } catch {
      return Response.json({ success: false })
    }
  },
})
export const localWorker = { fetch: localApp.fetch }
// biome-ignore lint/style/noDefaultExport: Workers test entrypoint requires a default handler
export default localWorker
