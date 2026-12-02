/** Node hosts Miniflare; outbound requests are intercepted locally, with no external network. */
const fs = require("node:fs"),
  path = require("node:path"),
  cp = require("node:child_process"),
  assert = require("node:assert/strict")
const { Log, LogLevel, Miniflare } = require("miniflare")
const root = path.resolve(__dirname, "../..")
async function main() {
  const scratch = fs.mkdtempSync(path.join(root, "node_modules/.party-tools/siteverify-runtime-"))
  const outfile = path.join(scratch, "worker.js")
  const build = cp.spawnSync(
    path.join(root, "node_modules/.party-tools/bun-windows-x64/bun.exe"),
    [
      "-e",
      "const r=await Bun.build(" +
        JSON.stringify({
          entrypoints: [path.join(__dirname, "server-turnstile-runtime-worker.ts")],
          target: "browser",
          format: "esm",
        }) +
        ');if(!r.success)throw Error("Fixture build failed");await Bun.write(' +
        JSON.stringify(outfile) +
        ",await r.outputs[0].text());",
    ],
    { encoding: "utf8" },
  )
  assert.equal(build.status, 0, "Runtime fixture build failed")
  const received = [],
    valid = {
      success: true,
      hostname: "party-rush-3d-playtest.pages.dev",
      action: "room_create_staging",
      cdata: "a".repeat(64),
      challenge_ts: new Date().toISOString(),
    }
  let forwarded = 0
  const outbound = async (request) => {
    const url = new URL(request.url)
    if (url.hostname === "unapproved.invalid") {
      forwarded++
      return Response.json(valid)
    }
    assert.equal(url.href, "https://challenges.cloudflare.com/turnstile/v0/siteverify")
    assert.equal(request.method, "POST")
    const body = await request.json()
    received.push(body.response)
    assert.equal(body.secret, secret)
    assert.match(body.idempotency_key, /^[a-f0-9-]{36}$/)
    if (body.response === "redirect")
      return new Response(null, {
        status: 302,
        headers: { Location: "https://unapproved.invalid/collect" },
      })
    if (body.response === "http") return new Response(null, { status: 503 })
    if (body.response === "json") return new Response("not-json")
    return Response.json({
      ...valid,
      ...(body.response === "forged" ? { hostname: "evil.example" } : {}),
    })
  }
  const secret = `synthetic-runtime-${crypto.randomUUID()}`,
    runtime = new Miniflare({
      modules: true,
      compatibilityDate: "2026-07-01",
      compatibilityFlags: ["nodejs_compat"],
      script: fs.readFileSync(outfile, "utf8"),
      bindings: { TEST_SECRET: secret },
      outboundService: outbound,
      log: new Log(LogLevel.NONE),
    })
  try {
    for (const [mode, verdict] of [
      ["valid", "verified"],
      ["forged", "turnstile_rejected"],
      ["redirect", "turnstile_unavailable"],
      ["http", "turnstile_unavailable"],
      ["json", "turnstile_unavailable"],
    ]) {
      const response = await runtime.dispatchFetch(`http://runtime.test/${mode}`)
      assert.deepEqual(await response.json(), { verdict })
    }
    assert.deepEqual(received, ["valid", "forged", "redirect", "http", "json"])
    assert.equal(forwarded, 0)
  } finally {
    await runtime.dispose()
  }

  console.log(
    JSON.stringify({
      status: "PASS",
      runtime: "workerd",
      outboundNetwork: false,
      scenarios: 5,
      redirectForwarding: false,
    }),
  )
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
