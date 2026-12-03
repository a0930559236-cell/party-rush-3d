/** Local built-site regression. Chromium device emulation is NOT physical iOS/Android. */
const fs = require("node:fs")
const path = require("node:path")
const http = require("node:http")
const assert = require("node:assert/strict")
const { pathToFileURL } = require("node:url")
const { chromium, devices } = require("@playwright/test")
const root = process.cwd()
const site = path.resolve(process.argv[2] || "dist")
const offline = process.argv[3] && path.resolve(process.argv[3])
const work = fs.mkdtempSync(path.join(root, "node_modules/.party-tools/title-audio-"))
let browser, diagnosticPage
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://local.invalid")
  const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1)
  const file = path.resolve(site, relative)
  if (!file.startsWith(site + path.sep) || !types[path.extname(file)] || !fs.existsSync(file))
    return res.writeHead(404).end()
  res.setHeader("Content-Type", types[path.extname(file)])
  res.end(fs.readFileSync(file))
})
const probe = () => {
  const NativeContext = window.AudioContext,
    NativeAudio = window.Audio
  const gains = [],
    elements = [],
    contexts = []
  window.AudioContext = class extends NativeContext {
    constructor() {
      super()
      contexts.push(this)
    }
    createGain() {
      const node = super.createGain()
      gains.push(node)
      return node
    }
  }
  window.Audio = class extends NativeAudio {
    constructor(...args) {
      super(...args)
      elements.push(this)
    }
  }
  window.audioProbe = () => ({
    contexts: contexts.length,
    state: contexts[0]?.state,
    gains: gains.slice(0, 5).map((node) => node.gain.value),
    tracks: elements.map((element) => ({
      src: element.src,
      paused: element.paused,
      ready: element.readyState,
      time: element.currentTime,
      volume: element.volume,
    })),
  })
}
async function slider(page, kind, value) {
  const range = page.locator(`#${kind}-volume`)
  await range.scrollIntoViewIfNeeded()
  await range.fill(String(value))
  assert.equal(await page.locator(`#${kind}-volume-value`).textContent(), `${value}%`)
}
async function main() {
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const executablePath = fs.existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : path.join(process.env.LOCALAPPDATA, "ms-playwright/chromium-1255/chrome-win64/chrome.exe")
  assert(fs.existsSync(executablePath), "Use already installed Chromium")
  browser = await chromium.launch({ headless: true, executablePath })
  for (const [name, options] of [
    ["desktop", { viewport: { width: 1280, height: 720 } }],
    [
      "iphone-landscape-emulation",
      { ...devices["iPhone 13"], viewport: { width: 844, height: 390 } },
    ],
    ["android-emulation", { ...devices["Pixel 7"], viewport: { width: 915, height: 412 } }],
  ]) {
    const context = await browser.newContext(options)
    await context.addInitScript(probe)
    const page = await context.newPage(),
      errors = [],
      failed = []
    diagnosticPage = page
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("response", (response) => {
      if (response.url().startsWith(origin) && response.status() >= 400)
        failed.push(`${response.status()} ${new URL(response.url()).pathname}`)
    })
    await page.goto(origin)
    await page.waitForFunction(() => !!window.wobble)
    assert.equal(
      (await page.evaluate(() => window.audioProbe())).contexts,
      0,
      "Audio must wait for a gesture",
    )
    if (name === "desktop") await page.keyboard.press("Enter")
    else await page.locator("#title-prompt").click()
    await page.waitForFunction(() =>
      window
        .audioProbe()
        .tracks.some((t) => t.src.endsWith("menu.mp3") && !t.paused && t.ready >= 2),
    )
    await page.locator("#open-settings").click()
    assert.equal(await page.locator("#music-volume").inputValue(), "25")
    assert.equal(await page.locator("#sfx-volume").inputValue(), "100")
    await slider(page, "music", 0)
    await page.waitForFunction(() => window.audioProbe().gains[3] < 0.001)
    assert.equal(
      (await page.evaluate(() => window.audioProbe())).gains[1],
      1,
      "Music slider must not affect countdown effects bus",
    )
    await slider(page, "music", 100)
    await slider(page, "sfx", 0)
    await page.waitForFunction(
      () => window.audioProbe().gains[3] > 0.54 && window.audioProbe().gains[1] < 0.001,
    )
    await slider(page, "music", 40)
    await slider(page, "sfx", 70)
    await page.waitForFunction(
      () =>
        Math.abs(window.audioProbe().gains[3] - 0.22) < 0.001 &&
        Math.abs(window.audioProbe().gains[1] - 0.7) < 0.001,
    )
    // Use native keyboard on desktop and a real touch gesture on the range on mobile.
    if (name === "desktop") {
      await page.locator("#music-volume").focus()
      await page.keyboard.press("Home")
      assert.equal(await page.locator("#music-volume").inputValue(), "0")
      await page.keyboard.press("End")
      assert.equal(await page.locator("#music-volume").inputValue(), "100")
    } else {
      const range = await page.locator("#music-volume").boundingBox()
      await page.touchscreen.tap(range.x + range.width / 2, range.y + range.height / 2)
      const value = Number(await page.locator("#music-volume").inputValue())
      assert(value >= 45 && value <= 55, "Touch must adjust native range")
    }
    await slider(page, "music", 40)
    await page.screenshot({ path: path.join(work, `${name}-settings.png`) })
    await page.locator("#settings-back").click()
    await page.locator("#sound-toggle").click()
    await page.waitForFunction(() => window.audioProbe().gains[0] < 0.001)
    await page.reload()
    await page.waitForFunction(() => !!window.wobble)
    await page.locator("#title-prompt").click()
    assert.equal(await page.locator("#sound-toggle").getAttribute("aria-pressed"), "true")
    await page.locator("#open-settings").click()
    assert.equal(await page.locator("#music-volume").inputValue(), "40")
    assert.equal(await page.locator("#sfx-volume").inputValue(), "70")
    await page.locator("#settings-back").click()
    await page.locator("#sound-toggle").click()
    await page.waitForFunction(
      () =>
        Math.abs(window.audioProbe().gains[0] - 0.5) < 0.001 &&
        Math.abs(window.audioProbe().gains[3] - 0.22) < 0.001,
    )
    assert.equal(
      name === "desktop" ? true : !(await page.locator("#gpu-warning").isVisible()),
      true,
      "No desktop GPU tip on phones",
    )
    await page.locator('[data-mode="race"]').click()
    await page.locator("#play-solo").click()
    await page.locator('[data-course="sunrise-scramble"]').click()
    await page.waitForFunction(() => window.wobble.state().phase === "racing")
    await page.waitForFunction(() =>
      window
        .audioProbe()
        .tracks.some((t) => t.src.endsWith("race.mp3") && !t.paused && t.ready >= 2),
    )
    await page.waitForFunction(() => Math.abs(window.audioProbe().gains[4] - 0.22) < 0.001)
    assert.equal(errors.length, 0, errors.join(" | "))
    assert.deepEqual(failed, [], "Built CSS/font/music assets must load")
    console.log(
      JSON.stringify({
        device: name,
        titleGesture: true,
        menuAndRacePlayback: true,
        independentVolumes: true,
        liveNativeInput: true,
        persistedReloadAndMute: true,
        realDevice: false,
      }),
    )
    await context.close()
  }
  if (offline) {
    const context = await browser.newContext()
    await context.addInitScript(probe)
    const page = await context.newPage(),
      errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.goto(pathToFileURL(path.join(offline, "index.html")).href)
    await page.waitForFunction(() => !!window.wobble)
    await page.locator("#title-prompt").click()
    await page.waitForFunction(() =>
      window.audioProbe().tracks.some((t) => !t.paused && t.ready >= 2),
    )
    await page.locator("#open-settings").click()
    await slider(page, "music", 0)
    assert.equal((await page.evaluate(() => window.audioProbe())).tracks[0].volume, 0)
    await slider(page, "music", 100)
    assert(
      Math.abs((await page.evaluate(() => window.audioProbe())).tracks[0].volume - 0.275) < 0.001,
    )
    assert.equal(errors.length, 0)
    console.log(
      JSON.stringify({ offlineFilePlayback: true, directMusicVolume: true, cloud: false }),
    )
    await context.close()
  }
  console.log(JSON.stringify({ status: "PASS", cloud: false, work }))
}
main()
  .catch(async (error) => {
    if (diagnosticPage && !diagnosticPage.isClosed())
      console.error(
        "Audio failure state:",
        await diagnosticPage
          .evaluate(() => ({ audio: window.audioProbe?.(), screen: window.wobble?.state().screen }))
          .catch(() => null),
      )
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    if (browser) await browser.close()
    await new Promise((done) => server.close(done))
  })
