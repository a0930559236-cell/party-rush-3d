/**
 * The "現場試玩" projection page (規劃書 F-18): a QR code big enough to scan
 * from the back row, the address under it and three lines of how to play.
 * The QR code is drawn locally (qrcode-generator, MIT) so it also works from
 * the offline copy with no network.
 */

import qrcode from "qrcode-generator"

/** Where the public game lives; used when this copy is local (file://, localhost). */
export const PUBLIC_URL = "https://a0930559236-cell.github.io/party-rush-3d/"

const SVG_NS = "http://www.w3.org/2000/svg"
/** Quiet zone around the code, in modules (the standard asks for 4). */
const MARGIN = 4

const isLocalHost = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "::1" ||
  hostname === "[::1]" ||
  hostname.startsWith("127.") ||
  hostname.endsWith(".local")

/**
 * The address other people should open: this page itself when it is served
 * from a real host, otherwise the public GitHub Pages copy.
 */
export function shareUrl(
  location: Pick<Location, "protocol" | "hostname" | "origin" | "pathname">,
  roomCode?: string,
): string {
  const served = location.protocol === "https:" || location.protocol === "http:"
  const room = roomCode !== undefined && /^[0-9]{4}$/.test(roomCode)
  if (!served || (isLocalHost(location.hostname) && !room)) return PUBLIC_URL
  const base = `${location.origin}${location.pathname}`
  return room ? `${base}?room=${roomCode}` : base
}

/** The address without the scheme, for printing under the code. */
export const displayUrl = (url: string): string =>
  url.replace(/^https?:\/\//, "").replace(/\/$/, "")

/** A crisp, scalable SVG QR code: one path of dark modules on a white square. */
export function qrSvg(text: string): SVGSVGElement {
  const code = qrcode(0, "M")
  code.addData(text)
  code.make()
  const count = code.getModuleCount()
  const size = count + MARGIN * 2
  let path = ""
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < count; column += 1) {
      if (code.isDark(row, column)) path += `M${column + MARGIN} ${row + MARGIN}h1v1h-1z`
    }
  }
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`)
  svg.setAttribute("shape-rendering", "crispEdges")
  svg.setAttribute("role", "img")
  const background = document.createElementNS(SVG_NS, "rect")
  background.setAttribute("width", String(size))
  background.setAttribute("height", String(size))
  background.setAttribute("fill", "#ffffff")
  const modules = document.createElementNS(SVG_NS, "path")
  modules.setAttribute("d", path)
  modules.setAttribute("fill", "#2A2440")
  svg.append(background, modules)
  return svg
}
