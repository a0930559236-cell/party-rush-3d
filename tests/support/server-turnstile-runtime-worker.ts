/** Local runtime regression only; the deployed entrypoint never imports this fixture. */
import { verifyTurnstile } from "../../src/server/turnstile"

export const runtimeVerifier = {
  async fetch(request: Request, env: { TEST_SECRET: string }): Promise<Response> {
    const verdict = await verifyTurnstile(
      {
        secret: env.TEST_SECRET,
        hostname: "party-rush-3d-playtest.pages.dev",
        action: "room_create_staging",
        environment: "staging",
      },
      new URL(request.url).pathname.slice(1),
      "a".repeat(64),
      crypto.randomUUID(),
      Date.now,
    )
    return Response.json({ verdict })
  },
}

// biome-ignore lint/style/noDefaultExport: Miniflare test entrypoint requires a default handler
export default runtimeVerifier
