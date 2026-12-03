/**
 * Bundles the browser client into ./dist, which wrangler serves as static assets.
 * Any failure aborts with a non-zero exit code — the build never half-succeeds.
 *
 * The output is staged in a temp directory and swapped in file by file. Deleting
 * ./dist outright would yank the directory out from under a running `wrangler dev`,
 * which then serves 500s from a stale asset manifest until it is restarted.
 */

import { cp, mkdir, readdir, rm, unlink } from "node:fs/promises"
import { join } from "node:path"

class BuildFailedError extends Error {
  readonly logs: readonly string[]
  constructor(logs: readonly string[]) {
    super(`Client bundle failed:\n${logs.join("\n")}`)
    this.name = "BuildFailedError"
    this.logs = logs
  }
}

/**
 * `--offline` builds a copy that opens by double-clicking index.html (file://):
 * a classic script instead of an ES module, fonts inlined into the stylesheet,
 * and no multiplayer server (規劃書 6.7).
 */
const OFFLINE = process.argv.includes("--offline")
const OUT_DIR = OFFLINE ? "dist-offline" : "dist"
const STAGE_DIR = OFFLINE ? ".build-stage-offline" : ".build-stage"
const CSS_PARTS = [
  "fonts",
  "base",
  "lobby",
  "hud",
  "finish",
  "menus",
  "modes",
  "touch",
  "title",
] as const
const FONT_DIR = "src/client/fonts"
const MUSIC_DIR = "src/client/music"
const CHARSET_FILE = `${FONT_DIR}/charset.txt`

/** Multiplayer server for this build (src/client/server-config.ts). Offline never has one. */
const PARTY_SERVER_URL = OFFLINE ? "" : (process.env.PARTY_SERVER_URL ?? "")

class MissingGlyphsError extends Error {
  constructor(missing: string) {
    super(
      `These characters are used in src/ but are not in the bundled font subset: ${missing}\n` +
        "Re-run: python3 scripts/fonts/subset.py <fonts dir> (see scripts/fonts/README.md)",
    )
    this.name = "MissingGlyphsError"
  }
}

/** Every non-ASCII character the UI can show must exist in the subset font. */
async function assertGlyphCoverage(): Promise<void> {
  const charset = new Set(await Bun.file(CHARSET_FILE).text())
  const used = new Set<string>()
  const glob = new Bun.Glob("src/{client,shared}/**/*.{ts,html,css}")
  for await (const file of glob.scan(".")) {
    for (const character of await Bun.file(file).text()) {
      const code = character.codePointAt(0) ?? 0
      // CJK, fullwidth forms and CJK punctuation are the ranges the subset covers.
      const cjk =
        (code >= 0x3000 && code <= 0x303f) ||
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0xff00 && code <= 0xffef)
      if (cjk && !charset.has(character)) used.add(character)
    }
  }
  if (used.size > 0) throw new MissingGlyphsError([...used].join(""))
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const found: string[] = []
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...(await listFiles(join(dir, entry.name), relative)))
    else found.push(relative)
  }
  return found
}

async function build(): Promise<void> {
  await rm(STAGE_DIR, { recursive: true, force: true })
  await mkdir(`${STAGE_DIR}/assets`, { recursive: true })

  await assertGlyphCoverage()
  const result = await Bun.build({
    entrypoints: ["src/client/main.ts"],
    outdir: `${STAGE_DIR}/assets`,
    target: "browser",
    format: OFFLINE ? "iife" : "esm",
    minify: true,
    sourcemap: OFFLINE ? "none" : "linked",
    define: { PARTY_SERVER_URL: JSON.stringify(PARTY_SERVER_URL) },
    naming: { entry: "[dir]/main.[ext]", chunk: "[name]-[hash].[ext]" },
  })
  if (!result.success) throw new BuildFailedError(result.logs.map((log) => String(log)))

  const html = await Bun.file("src/client/index.html").text()
  await Bun.write(
    `${STAGE_DIR}/index.html`,
    OFFLINE ? html.replace('type="module"', "defer") : html,
  )
  const css = (
    await Promise.all(CSS_PARTS.map((part) => Bun.file(`src/client/styles/${part}.css`).text()))
  ).join("\n")
  const fonts = (await readdir(FONT_DIR)).filter((file) => file.endsWith(".woff2"))
  if (OFFLINE) {
    // file:// pages cannot fetch font files, so embed them in the stylesheet.
    let inlined = css
    for (const font of fonts) {
      const data = Buffer.from(await Bun.file(join(FONT_DIR, font)).arrayBuffer()).toString(
        "base64",
      )
      inlined = inlined.replaceAll(`./fonts/${font}`, `data:font/woff2;base64,${data}`)
    }
    await Bun.write(`${STAGE_DIR}/assets/style.css`, inlined)
  } else {
    await Bun.write(`${STAGE_DIR}/assets/style.css`, css)
    await mkdir(`${STAGE_DIR}/assets/fonts`, { recursive: true })
    for (const font of fonts) await cp(join(FONT_DIR, font), `${STAGE_DIR}/assets/fonts/${font}`)
  }

  // Background music (src/client/music/README.md): plain files beside the
  // page in both builds; <audio> elements can load them even from file://.
  await mkdir(`${STAGE_DIR}/assets/music`, { recursive: true })
  for (const track of (await readdir(MUSIC_DIR)).filter((file) => file.endsWith(".mp3")))
    await cp(join(MUSIC_DIR, track), `${STAGE_DIR}/assets/music/${track}`)

  // Swap into place without ever removing OUT_DIR itself.
  await mkdir(`${OUT_DIR}/assets`, { recursive: true })
  const staged = await listFiles(STAGE_DIR)
  for (const file of staged) {
    await cp(join(STAGE_DIR, file), join(OUT_DIR, file), { force: true })
  }
  const stale = (await listFiles(OUT_DIR)).filter((file) => !staged.includes(file))
  for (const file of stale) await unlink(join(OUT_DIR, file))
  await rm(STAGE_DIR, { recursive: true, force: true })

  const sizes = await Promise.all(staged.map((file) => Bun.file(join(OUT_DIR, file)).size))
  const bytes = sizes.reduce((total, size) => total + size, 0)
  console.log(
    `built ${staged.length} files, ${(bytes / 1024).toFixed(0)} kB → ${OUT_DIR}/` +
      (stale.length > 0 ? ` (removed ${stale.length} stale)` : ""),
  )
}

// no-excuse-ok: catch — top-level CLI boundary
try {
  await build()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
