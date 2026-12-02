/**
 * Where the multiplayer server lives (規劃書 6.8, F-21).
 *
 * The game is published on GitHub Pages while the multiplayer server runs on
 * Cloudflare Workers (owned by a teammate), so the two usually sit on different
 * origins. The build injects `PARTY_SERVER_URL` (see scripts/build.ts):
 *
 *   ""             → no server: the online button is hidden, solo play only
 *   "same-origin"  → server shares the page origin (wrangler dev / Workers assets)
 *   "https://…"    → a separate server, e.g. https://party-rush.<name>.workers.dev
 */

declare const PARTY_SERVER_URL: string | undefined

export type ServerTarget =
  | { readonly kind: "none" }
  | { readonly kind: "same-origin" }
  | { readonly kind: "remote"; readonly base: string }

/** Parses the build-time setting. Pure so it can be unit tested. */
export function parseServerTarget(raw: string | undefined): ServerTarget {
  const value = (raw ?? "").trim()
  if (value === "") return { kind: "none" }
  if (value === "same-origin") return { kind: "same-origin" }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`PARTY_SERVER_URL is not a valid URL: ${value}`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`PARTY_SERVER_URL must start with http:// or https://: ${value}`)
  }
  return { kind: "remote", base: url.origin }
}

// `typeof` keeps this safe when the identifier was not injected (bun test, tools).
export const SERVER_TARGET: ServerTarget = parseServerTarget(
  typeof PARTY_SERVER_URL === "string" ? PARTY_SERVER_URL : "",
)

/** True when the build knows where a multiplayer server is. */
export const multiplayerEnabled = (target: ServerTarget = SERVER_TARGET): boolean =>
  target.kind !== "none"

/** Invitation codes remain strings; duplicate/invalid parameters never auto-join. */
export function invitedRoomCode(search: string): string | null {
  const values = new URLSearchParams(search).getAll("room")
  return values.length === 1 && /^[0-9]{4}$/.test(values[0] ?? "") ? (values[0] ?? null) : null
}

/** URL for an HTTP endpoint such as `/api/rooms`. Same-origin keeps the relative path. */
export function apiUrl(path: string, target: ServerTarget = SERVER_TARGET): string {
  return target.kind === "remote" ? `${target.base}${path}` : path
}

/** WebSocket URL for a room. */
export function roomSocketUrl(
  code: string,
  target: ServerTarget = SERVER_TARGET,
  page: { readonly protocol: string; readonly host: string } = globalThis.location,
): string {
  if (target.kind === "remote") {
    const url = new URL(target.base)
    const protocol = url.protocol === "https:" ? "wss:" : "ws:"
    return `${protocol}//${url.host}/ws/${code}`
  }
  const protocol = page.protocol === "https:" ? "wss:" : "ws:"
  return `${protocol}//${page.host}/ws/${code}`
}
