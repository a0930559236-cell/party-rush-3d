/** Independent multiplayer API entrypoint. No assets, KV, analytics token or cron. */
import { app } from "./app"
import type { Env } from "./room-do"

export { RoomDirectoryDurableObject } from "./room-directory-do"
export { RoomDurableObject } from "./room-do"

// biome-ignore lint/style/noDefaultExport: the Workers runtime requires a default-exported handler
export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
}
