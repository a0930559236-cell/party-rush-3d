/** Local-only browser regression. Never contacts the deployed Worker or solves a real challenge. */
const fs = require("node:fs")
const path = require("node:path")
const http = require("node:http")
const cp = require("node:child_process")
const assert = require("node:assert/strict")
const { randomUUID, createHash } = require("node:crypto")
const { chromium, devices } = require("@playwright/test")
const root = process.cwd()
const work = fs.mkdtempSync(path.join(root, "node_modules/.party-tools/startup-hotfix-"))
const bun = path.join(root, "node_modules/.party-tools/bun-windows-x64/bun.exe")
let browser
let posts = 0
const assets = new Map()
const server = http.createServer((req, res) => {
  if (req.url === "/api/config") {
    res.setHeader("Content-Type", "application/json")
    res.end(
      JSON.stringify({
        version: 3,
        enabled: true,
        creationEnabled: true,
        siteKey: "local-public-site-key",
        environment: "staging",
        maxPlayers: 8,
        course: "sunrise-scramble",
      }),
    )
    return
  }
  if (req.url === "/api/rooms" && req.method === "POST") {
    posts++
    req.resume()
    res.setHeader("Content-Type", "application/json")
    res.end(
      JSON.stringify({
        code: "4827",
        roomInstanceId: randomUUID(),
        environment: "staging",
        expiresAtMs: Date.now() + 60000,
      }),
    )
    return
  }
  const pathname = new URL(req.url, "http://localhost").pathname
  const file = assets.get(pathname === "/" ? "/index.html" : pathname)
  if (!file) {
    res.writeHead(404).end()
    return
  }
  res.setHeader("Content-Type", file.type)
  res.end(file.bytes)
})
const fixture = `window.__readyCalls=0;window.turnstile={
 ready(){window.__readyCalls++;throw new Error("Remove async/defer from the Turnstile api.js script tag before using turnstile.ready().")},
 render(element,options){window.__widgetOptions={action:options.action,cData:options.cData};setTimeout(()=>{
 if(window.__widgetFailure) options["error-callback"]();
 else options.callback("synthetic-local-token");
 },10);return "local-widget"},
 remove(){}
};`
async function main() {
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const script =
    "const r=await Bun.build(" +
    JSON.stringify({
      entrypoints: ["src/client/main.ts"],
      target: "browser",
      format: "esm",
      minify: true,
      define: { PARTY_SERVER_URL: JSON.stringify(origin) },
    }) +
    ");if(!r.success)throw Error('Build failed');await Bun.write(" +
    JSON.stringify(path.join(work, "main.js")) +
    ",await r.outputs[0].text());"
  const build = cp.spawnSync(bun, ["-e", script], { encoding: "utf8" })
  assert.equal(build.status, 0, "Build failed")
  assets.set("/index.html", { type: "text/html", bytes: fs.readFileSync("src/client/index.html") })
  assets.set("/assets/main.js", {
    type: "application/javascript",
    bytes: fs.readFileSync(path.join(work, "main.js")),
  })
  const css = ["fonts", "base", "lobby", "hud", "finish", "menus", "modes", "touch", "title"]
    .map((p) => fs.readFileSync(`src/client/styles/${p}.css`, "utf8"))
    .join("\n")
  assets.set("/assets/style.css", { type: "text/css", bytes: Buffer.from(css) })
  for (const font of fs.readdirSync("src/client/fonts").filter((f) => f.endsWith(".woff2")))
    assets.set(`/assets/fonts/${font}`, {
      type: "font/woff2",
      bytes: fs.readFileSync(`src/client/fonts/${font}`),
    })
  for (const track of ["menu", "race"])
    assets.set(`/assets/music/${track}.mp3`, {
      type: "audio/mpeg",
      bytes: fs.readFileSync(`src/client/music/${track}.mp3`),
    })
  const executablePath = fs.existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : path.join(process.env.LOCALAPPDATA, "ms-playwright/chromium-1255/chrome-win64/chrome.exe")
  assert(fs.existsSync(executablePath), "Use installed Chromium only")
  browser = await chromium.launch({ headless: true, executablePath })
  for (const mobile of [false, true]) {
    const context = await browser.newContext(
      mobile
        ? { ...devices["iPhone 13"], viewport: { width: 844, height: 390 } }
        : { viewport: { width: 1000, height: 700 } },
    )
    await context.route(
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
      (r) => r.fulfill({ contentType: "application/javascript", body: fixture }),
    )
    await context.addInitScript(() =>
      localStorage.setItem(
        "party-rush-3d:settings",
        JSON.stringify({ quality: "low", muted: true }),
      ),
    )
    const page = await context.newPage(),
      errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    await page.goto(origin)
    await page.waitForFunction(() => !!window.wobble)
    await page.locator("#title-prompt").click()
    await page.locator('[data-mode="online"]').click()
    const input = page.locator("#room-input")
    assert.equal(await input.inputValue(), "")
    assert.equal(await input.getAttribute("placeholder"), "請輸入 4 位數字房號")
    assert.equal(await input.getAttribute("inputmode"), "numeric")
    await input.fill("0482")
    assert.equal(await input.inputValue(), "0482")
    await input.clear()
    await page.screenshot({
      path: path.join(work, `room-input-${mobile ? "mobile" : "desktop"}.png`),
    })
    await page.goto(`${origin}/?room=0482`)
    await page.waitForFunction(() => !!window.wobble)
    assert.equal(await page.locator("#room-input").inputValue(), "0482")
    await page.goto(origin)
    await page.waitForFunction(() => !!window.wobble)
    // Every literal required selector, including lookups outside Ui's constructor.
    const source = fs.readFileSync("src/client/ui.ts", "utf8")
    const selectors = [...source.matchAll(/query<[^>]+>\([^,]+,\s*"([^"]+)"/g)].map((m) => m[1])
    for (const selector of new Set(selectors))
      assert((await page.locator(selector).count()) > 0, `Missing required selector ${selector}`)
    assert.equal(await page.locator("#lock-hint").count(), 1)
    await page.locator("#title-prompt").click()
    await page.locator('[data-mode="race"]').click()
    await page.locator("#play-solo").click()
    await page.locator('[data-course="sunrise-scramble"]').click()
    await page.waitForFunction(() => window.wobble.state().phase === "racing")
    assert.equal(await page.locator("#boot-error").count(), 0)
    await page.reload()
    await page.waitForFunction(() => !!window.wobble)
    await page.locator("#title-prompt").click()
    await page.locator('[data-mode="online"]').click()
    await page.evaluate(() => {
      window.__widgetFailure = true
    })
    await page.locator("#play-online").click()
    await page.waitForFunction(
      () =>
        document.getElementById("party-connection")?.textContent.includes("Turnstile 失敗") ||
        !!document.getElementById("boot-error"),
    )
    assert.equal(
      await page.locator("#boot-error").count(),
      0,
      `First errors: ${errors.slice(0, 3).join(" | ")}`,
    )
    assert.equal(
      await page.evaluate(() => window.__readyCalls),
      0,
      "Async loading must not call ready()",
    )
    const before = posts
    await page.evaluate(() => {
      window.__widgetFailure = false
    })
    await page.locator("#play-online").click()
    await page.waitForFunction(() => !!window.__widgetOptions)
    await page.waitForTimeout(300)
    assert.equal(posts, before + 1, "Create button must reach local room API")
    assert.equal(await page.locator("#boot-error").count(), 0)
    assert.equal(await page.evaluate(() => window.__widgetOptions.action), "room_create_staging")
    assert.match(await page.evaluate(() => window.__widgetOptions.cData), /^[a-f0-9]{64}$/)
    assert.equal(errors.length, 0)
    await page.screenshot({ path: path.join(work, mobile ? "mobile.png" : "desktop.png") })
    await page.reload()
    await page.waitForFunction(() => !!window.wobble)
    await page.evaluate(() =>
      setTimeout(() => {
        throw new Error("startup-regression-original")
      }, 0),
    )
    await page.waitForSelector("#boot-error")
    await page.waitForTimeout(300)
    assert((await page.locator("#boot-error").innerText()).includes("startup-regression-original"))
    assert(!errors.some((e) => e.includes("MissingElementError")))
    await page.reload()
    await page.waitForFunction(() => !!window.wobble)
    const previousErrors = errors.length
    await page.locator("#lock-hint").evaluate((element) => element.remove())
    await page.waitForSelector("#boot-error")
    await page.waitForTimeout(300)
    assert.equal(
      errors.length,
      previousErrors + 1,
      "A genuine missing element must remain a single fatal error",
    )
    assert((await page.locator("#boot-error").innerText()).includes("#lock-hint"))
    await page.keyboard.press("Enter")
    await page.waitForTimeout(100)
    assert.equal(errors.length, previousErrors + 1, "Disposed title handlers must not run again")
    console.log(
      JSON.stringify({
        device: mobile ? "mobile-emulation" : "desktop",
        homepage: true,
        solo: true,
        allRequiredSelectors: true,
        createFlow: true,
        widgetFailureRetry: true,
        asyncLoader: true,
        strictDomIntegrity: true,
        fatalDisposal: true,
      }),
    )
    await context.close()
  }
  console.log(
    JSON.stringify({
      status: "PASS",
      work,
      cloud: false,
      realTurnstile: false,
      bundleSha256: createHash("sha256").update(assets.get("/assets/main.js").bytes).digest("hex"),
    }),
  )
}
main()
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
  .finally(async () => {
    if (browser) await browser.close()
    server.close()
  })
