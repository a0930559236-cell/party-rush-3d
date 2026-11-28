/**
 * Serves ./dist on http://localhost:4173 for local play-testing of the static
 * (GitHub Pages) build. Run `bun run build` first.
 */

const ROOT = "dist"
const PORT = Number(process.env.PORT ?? 4173)

const server = Bun.serve({
  port: PORT,
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname)
    const file = Bun.file(`${ROOT}${path.endsWith("/") ? `${path}index.html` : path}`)
    if (path.includes("..") || !(await file.exists()))
      return new Response("Not found", { status: 404 })
    return new Response(file)
  },
})

console.log(`Party Rush 3D preview: http://localhost:${server.port}/`)
