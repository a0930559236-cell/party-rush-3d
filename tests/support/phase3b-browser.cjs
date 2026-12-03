/** Local browser/Workers acceptance. Turnstile is mocked only by this test and its test Worker. */
const fs = require("node:fs")
const path = require("node:path")
const http = require("node:http")
const cp = require("node:child_process")
const assert = require("node:assert/strict")
const { randomUUID } = require("node:crypto")
const { Miniflare, Log, LogLevel } = require("miniflare")
const { chromium, devices } = require("@playwright/test")
const project = process.cwd()
const scratch = fs.mkdtempSync(path.join(project, "node_modules/.party-tools/p3b-"))
const bun = path.join(project, "node_modules/.party-tools/bun-windows-x64/bun.exe")
const secret = randomUUID() + randomUUID()
const files = new Map()
const summaries = []
let runtime, browser
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost")
  const file = files.get(url.pathname === "/" ? "/index.html" : url.pathname)
  if (!file || !["GET", "HEAD"].includes(req.method)) {
    res.writeHead(404).end()
    return
  }
  res.setHeader("Content-Type", file.type)
  res.setHeader("Cache-Control", "no-store")
  if (req.method === "HEAD") res.end()
  else res.end(file.bytes)
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function build(entry, outfile, define = {}) {
  const script =
    "const r=await Bun.build(" +
    JSON.stringify({
      entrypoints: [entry],
      target: "browser",
      format: "esm",
      minify: true,
      external: entry.includes("worker") ? ["cloudflare:workers"] : [],
      define,
    }) +
    ");if(!r.success)throw Error('Local build failed');await Bun.write(" +
    JSON.stringify(outfile) +
    ",await r.outputs[0].text());"
  const result = cp.spawnSync(bun, ["-e", script], { encoding: "utf8" })
  assert.equal(result.status, 0, `Local build failed: ${result.stderr}`)
}
const widgetMock = `window.turnstile={ready:f=>f(),remove:()=>{},render:(element,o)=>{
 const mode=window.__fixtureTurnstile||'success';
 setTimeout(()=>{if(mode==='failure')o['error-callback']();else if(mode==='expired')o['expired-callback']();else if(mode!=='wait')o.callback('local-fixture-'+btoa(JSON.stringify({hostname:location.hostname,action:o.action,cdata:o.cData,challenge_ts:new Date().toISOString()})))},100);
 return 'local-widget';}};`
async function pageFor(index, mobile = false) {
  const context = await browser.newContext(
    mobile
      ? {
          ...devices["iPhone 13"],
          viewport: process.argv.includes("--portrait")
            ? { width: 390, height: 844 }
            : { width: 844, height: 390 },
        }
      : { viewport: { width: 640, height: 400 } },
  )
  await context.addInitScript(() => {
    localStorage.setItem(
      "party-rush-3d:settings",
      JSON.stringify({ quality: "low", muted: true, showFps: false, rivals: "normal" }),
    )
  })
  await context.route(
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    (route) => route.fulfill({ contentType: "application/javascript", body: widgetMock }),
  )
  const page = await context.newPage(),
    states = new Set(),
    deadlines = new Map(),
    roundResults = new Map(),
    codes = [],
    errors = []
  page.on("pageerror", (error) =>
    errors.push(String(error.message).replace(/[A-Za-z0-9_-]{43,}/g, "[redacted]")),
  )
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      try {
        const m = JSON.parse(payload.toString())
        if (m.type === "states") for (const p of m.players) states.add(p.st)
        if (m.type === "error") codes.push(m.code)
        if (m.match?.finishDeadlineMs != null) deadlines.set(m.raceId, m.match.finishDeadlineMs)
        if (m.type === "results")
          roundResults.set(
            m.raceId,
            m.results.map((r) => ({ id: r.id, timeMs: r.timeMs, place: r.place })),
          )
      } catch {
        /* Never record raw frames. */
      }
    }),
  )
  await page.goto(origin, { waitUntil: "networkidle" })
  await page.waitForFunction(() => !!window.wobble)
  await page.locator("#title-prompt").click()
  await page.locator(`[data-mode="${process.argv.includes("--solo") ? "race" : "online"}"]`).click()
  await page.locator("#name-input").fill(`Runner${index}`)
  page.fixtureCodes = codes
  return { page, context, states, errors, codes, deadlines, roundResults }
}
let origin
async function main() {
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  origin = `http://127.0.0.1:${server.address().port}`
  const config = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""))
  const workerPath = path.join(scratch, "worker.mjs")
  await build("tests/support/phase3b-worker.js", workerPath)
  runtime = new Miniflare({
    name: "phase3b-local",
    rootPath: project,
    host: "127.0.0.1",
    port: 0,
    modules: true,
    script: fs.readFileSync(workerPath, "utf8"),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings: {
      ...config.env.local.vars,
      ENVIRONMENT: "local",
      MULTIPLAYER_ENABLED: "true",
      ADMIN_CONTROL_ENABLED: "true",
      ADMIN_API_TOKEN: secret,
      PUBLIC_ROOM_CREATION_ENABLED: "true",
      TURNSTILE_SITE_KEY: "local-public-site-key",
      TURNSTILE_SECRET_KEY: `local-verifier-${randomUUID()}`,
      TURNSTILE_EXPECTED_HOSTNAME: "127.0.0.1",
      LOCAL_ORIGINS: origin,
      ROOM_MAX_PLAYERS: "8",
      INGRESS_IP_BURST: "24",
    },
    durableObjects: {
      ROOMS: { className: "RoomDurableObject", useSQLite: true },
      DIRECTORY: { className: "RoomDirectoryDurableObject", useSQLite: true },
    },
    durableObjectsPersist: path.join(scratch, "do"),
    defaultPersistRoot: scratch,
    unsafeInspectDurableObjects: true,
    log: new Log(LogLevel.NONE),
  })
  const backend = await runtime.ready
  assert.equal(backend.hostname, "127.0.0.1")
  const site = path.join(scratch, "site")
  fs.mkdirSync(path.join(site, "assets"), { recursive: true })
  await build("src/client/main.ts", path.join(site, "assets/main.js"), {
    PARTY_SERVER_URL: JSON.stringify(process.argv.includes("--solo") ? "" : backend.origin),
  })
  const parts = ["fonts", "base", "lobby", "hud", "finish", "menus", "modes", "touch", "title"]
  files.set("/index.html", {
    type: "text/html; charset=utf-8",
    bytes: fs.readFileSync("src/client/index.html"),
  })
  files.set("/assets/main.js", {
    type: "application/javascript",
    bytes: fs.readFileSync(path.join(site, "assets/main.js")),
  })
  files.set("/assets/style.css", {
    type: "text/css",
    bytes: Buffer.from(
      parts.map((p) => fs.readFileSync(`src/client/styles/${p}.css`, "utf8")).join("\n"),
    ),
  })
  for (const file of fs.readdirSync("src/client/fonts").filter((p) => p.endsWith(".woff2")))
    files.set(`/assets/fonts/${file}`, {
      type: "font/woff2",
      bytes: fs.readFileSync(`src/client/fonts/${file}`),
    })
  assert(
    !files.get("/assets/main.js").bytes.includes(Buffer.from(secret)),
    "Admin credential leaked into assets",
  )
  for (const url of ["/src/client/game.ts", "/wrangler.jsonc", "/.env", "/worker.mjs"])
    assert.equal((await fetch(origin + url)).status, 404)
  const installed = chromium.executablePath()
  const fallback = path.join(
    process.env.LOCALAPPDATA,
    "ms-playwright/chromium-1255/chrome-win64/chrome.exe",
  )
  for (const track of ["menu", "race"])
    files.set(`/assets/music/${track}.mp3`, {
      type: "audio/mpeg",
      bytes: fs.readFileSync(`src/client/music/${track}.mp3`),
    })
  const executablePath = fs.existsSync(installed) ? installed : fallback
  assert(fs.existsSync(executablePath), "No installed Chromium; do not download automatically")
  browser = await chromium.launch({
    headless: true,
    executablePath,
    args: [
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  })
  if (process.argv.includes("--solo")) {
    const client = await pageFor(0),
      page = client.page
    assert.equal(await page.locator("#play-online").isVisible(), false)
    assert.equal(await page.locator("#room-field").isVisible(), false)
    await page.locator("#play-solo").click()
    await page.locator('[data-course="sunrise-scramble"]').click()
    await page.waitForFunction(() => window.wobble.state().phase === "racing")
    const before = await page.evaluate(() => window.wobble.state())
    await page.keyboard.down("w")
    await page.keyboard.press("Space")
    await sleep(200)
    await page.keyboard.press("ShiftLeft")
    await sleep(1100)
    await page.keyboard.press("ShiftRight")
    await sleep(500)
    await page.keyboard.up("w")
    const after = await page.evaluate(() => window.wobble.state())
    assert(after.position.z > before.position.z + 1, "Solo movement regressed")
    assert(after.npcs > 0 && after.mode === "race", "Solo NPCs or mode regressed")
    await page.keyboard.press("Escape")
    await page.locator("#pause-restart-btn").waitFor({ state: "visible" })
    await page.locator("#pause-restart-btn").click()
    await page.waitForFunction(() => window.wobble.state().phase === "countdown")
    assert(client.errors.length === 0, "Solo browser exception")
    await page.screenshot({ path: path.join(scratch, "solo-regression.png") })
    if (process.argv.includes("--survival")) {
      await page.goto(`${origin}/?mode=survival&round=3&watch=1&rivals=hard`)
      await page.waitForFunction(() => !!window.wobble)
      await page.locator("#title-prompt").click()
      await page.waitForFunction(
        () => {
          const state = window.wobble.state()
          return state.tournament?.over && state.podium?.length === 3 && state.screen === "round"
        },
        undefined,
        { timeout: 150000 },
      )
      const survival = await page.evaluate(() => window.wobble.state())
      assert.equal(survival.mode, "survival")
      assert.equal(survival.course, "neon-city")
      assert(survival.tournament.champion, "Original survival champion missing")
      assert.equal(client.errors.length, 0)
      await page.screenshot({ path: path.join(scratch, "survival-podium.png") })
      console.log("Original solo survival final, original 3D podium, champion and summary PASS")
    }
    console.log(
      JSON.stringify({
        status: "PASS",
        solo: true,
        stockBuildWithoutServer: true,
        movement: true,
        jumpAndShift: true,
        npcs: after.npcs,
        restart: true,
        cloud: false,
        scratch,
      }),
    )
    await client.context.close()
    return
  }
  const selected = process.argv.find((arg) => arg.startsWith("--players="))
  for (const count of selected ? [Number(selected.split("=")[1])] : [2, 4, 8]) {
    const clients = [await pageFor(0)]
    const host = clients[0].page
    if (count === 2) {
      for (const mode of ["failure", "expired"]) {
        await host.evaluate((m) => {
          window.__fixtureTurnstile = m
        }, mode)
        await host.locator("#play-online").click()
        await host.waitForFunction(
          (m) =>
            document
              .getElementById("party-connection")
              .textContent.includes(m === "failure" ? "Turnstile 失敗" : "Turnstile 已過期"),
          mode,
        )
      }
      await host.evaluate(() => {
        window.__fixtureTurnstile = "wait"
      })
      await host.locator("#play-online").click()
      await host.waitForFunction(
        () => document.getElementById("party-connection").textContent === "請完成 Turnstile。",
      )
      await host.locator("#party-cancel").click()
      await host.waitForFunction(() =>
        document.getElementById("party-connection").textContent.includes("停止"),
      )
      await host.evaluate(() => {
        window.__fixtureTurnstile = "success"
      })
    }
    const botTarget = Number(
      process.argv.find((arg) => arg.startsWith("--bots="))?.split("=")[1] ?? 0,
    )
    assert.equal(await host.locator("#party-fill-bots").count(), 0)
    assert.equal(await host.locator("#party-target").count(), 0)
    await host.locator("#play-online").click()
    await host.waitForFunction(
      () =>
        document.querySelector('[data-screen="lobby"]').hidden === false &&
        document.getElementById("party-role").textContent.includes("房主"),
      undefined,
      { timeout: 20000 },
    )
    const code = await host.locator("#room-code").textContent()
    assert.equal(await host.locator("#party-ai-count").inputValue(), "0")
    await host.locator("#party-ai-count").selectOption("6")
    await host.waitForFunction(() =>
      document.getElementById("party-scoreboard").textContent.includes("AI 6 個"),
    )
    assert.equal(await host.locator("#party-start").isDisabled(), true)
    assert(
      (await host.locator("#party-start-requirement").textContent()).includes("至少需要 2 名真人"),
    )
    await host.locator("#ready-btn").click()
    assert.equal(await host.locator("#party-start").isDisabled(), true)
    await host.locator("#ready-btn").click()
    for (let i = 1; i < count; i++) {
      const client = await pageFor(i, count === 2 && i === 1)
      clients.push(client)
      if (i === 1) {
        await host.locator("#party-invite").click()
        const invitation = await host.locator("#share-code").getAttribute("data-url")
        const url = new URL(invitation)
        assert.equal(url.origin, origin)
        assert.deepEqual([...url.searchParams.keys()], ["room"])
        assert.equal(url.searchParams.get("room"), code)
        await host.locator("#share-back").click()
        await client.page.goto(invitation)
        await client.page.waitForFunction(() => !!window.wobble)
        await client.page.locator("#title-prompt").click()
        assert.equal(await client.page.locator("#room-input").inputValue(), code)
        await client.page.locator("#name-input").fill(`Runner${i}`)
      } else {
        await client.page.locator("#room-input").fill(code)
      }
      await client.page.locator("#join-room").click()
      await client.page.waitForFunction(
        () => document.getElementById("party-connection").textContent === "已連線",
      )
    }
    for (const c of clients)
      await c.page.waitForFunction(
        (n) => document.querySelectorAll("#player-list li").length === n,
        count,
      )
    const guest = clients[1]
    assert.equal(await guest.page.locator("#party-start").isVisible(), false)
    assert.equal(await guest.page.locator("#party-ai-count").isDisabled(), true)
    const aiCount = Math.max(0, botTarget - count)
    await host.waitForFunction(
      (n) => document.getElementById("party-ai-count").value === String(n),
      Math.min(6, 8 - count),
    )
    await host.locator("#party-ai-count").selectOption(String(aiCount))
    await guest.page.waitForFunction(
      (n) => document.getElementById("party-ai-count").value === String(n),
      aiCount,
    )
    if (process.argv.includes("--lobby-only")) {
      for (const c of clients) {
        await c.page.locator("#ready-btn").scrollIntoViewIfNeeded()
        const bounds = await c.page.locator("#ready-btn").boundingBox()
        const size = c.page.viewportSize()
        assert(
          bounds && size && bounds.y >= 0 && bounds.y + bounds.height <= size.height,
          "Lobby actions clipped",
        )
      }
      await clients[0].context.close()
      await clients[1].page.waitForFunction(
        () => document.getElementById("party-role").textContent.includes("你是房主"),
        undefined,
        { timeout: 40000 },
      )
      await clients[1].page.locator("#party-ai-count").selectOption("1")
      await clients[2].page.waitForFunction(
        () => document.getElementById("party-ai-count").value === "1",
      )
      await clients[1].page.locator("#party-close").click()
      console.log(
        JSON.stringify({
          status: "PASS",
          localOnly: true,
          players: count,
          lobbyOnly: true,
          hostTransferAI: true,
          lobbyControlsAccessible: true,
          realHumanDevices: false,
          scratch,
        }),
      )
      return
    }
    if (count === 8) {
      const ninth = await pageFor(9)
      await ninth.page.locator("#room-input").fill(code)
      await ninth.page.locator("#join-room").click()
      await ninth.page.waitForFunction(() =>
        document.getElementById("party-connection").textContent.includes("已滿"),
      )
      await ninth.context.close()
    }
    if (count === 2) {
      const id = await guest.page
        .locator("#player-list li")
        .filter({ hasText: "Runner1" })
        .getAttribute("data-player-id")
      await guest.page.reload({ waitUntil: "networkidle" })
      await guest.page.locator("#title-prompt").click()
      if (await guest.page.locator('[data-mode="online"]').isVisible())
        await guest.page.locator('[data-mode="online"]').click()
      await guest.page.locator("#join-room").click()
      await guest.page.waitForFunction(
        () => document.getElementById("party-connection").textContent === "已連線",
      )
      const restored = await guest.page
        .locator("#player-list li")
        .filter({ hasText: "Runner1" })
        .getAttribute("data-player-id")
      assert.equal(restored, id, "Reload must restore playerId")
      const hostId = await host
        .locator("#player-list li")
        .filter({ hasText: "Runner0" })
        .getAttribute("data-player-id")
      await host.reload({ waitUntil: "networkidle" })
      await host.locator("#title-prompt").click()
      if (await host.locator('[data-mode="online"]').isVisible())
        await host.locator('[data-mode="online"]').click()
      await host.locator("#join-room").click()
      await host.waitForFunction(
        () => document.getElementById("party-connection").textContent === "已連線",
      )
      const restoredHostId = await host
        .locator("#player-list li")
        .filter({ hasText: "Runner0" })
        .getAttribute("data-player-id")
      assert.equal(
        restoredHostId,
        hostId,
        "Host reload must restore original identity and authority",
      )
      await host.waitForFunction(() =>
        document.getElementById("party-role").textContent.includes("你是房主"),
      )
    }
    const rounds = Number(
      process.argv.find((arg) => arg.startsWith("--rounds="))?.split("=")[1] ?? 1,
    )
    assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 3, "Invalid acceptance round count")
    for (let round = 1; round <= rounds; round++) {
      for (const c of clients) await c.page.locator("#ready-btn").click()
      await host.waitForFunction(() => !document.getElementById("party-start").disabled)
      await host.locator("#party-start").click()
      const snapshots = await Promise.all(
        clients.map(async (c) => {
          await c.page.waitForFunction(() =>
            ["countdown", "racing"].includes(window.wobble.state().phase),
          )
          return c.page.evaluate(() => window.wobble.state())
        }),
      )
      assert(
        snapshots.every(
          (s) =>
            s.course === ["sunrise-scramble", "frost-peaks", "neon-city"][round - 1] &&
            s.npcs === 0,
        ),
        "All clients must use the authoritative round course without duplicate local NPCs",
      )
      for (let i = 0; i < count; i++)
        for (let j = i + 1; j < count; j++)
          assert(
            Math.hypot(
              snapshots[i].position.x - snapshots[j].position.x,
              snapshots[i].position.z - snapshots[j].position.z,
            ) > 1.2,
            "Spawn slots overlap",
          )
      if (count === 2) {
        await host.waitForFunction(() => window.wobble.state().phase === "racing")
        await host.keyboard.down("w")
        await host.keyboard.press("Space")
        await sleep(300)
        await host.keyboard.press("ShiftRight")
        await sleep(400)
        await host.keyboard.up("w")
        await guest.page.locator("#touch-jump").tap()
        await sleep(300)
        await guest.page.locator("#touch-dive").tap()
      }
      await Promise.all(
        clients.map((c, i) =>
          c.page.evaluate(
            (active) => window.wobble.autopilot(active),
            !(process.argv.includes("--force-dnf") && i === clients.length - 1),
          ),
        ),
      )
      console.log(
        "Local browser " +
          count +
          " players: secure public create/join, host UI, fixed course and unique spawn grid PASS; racing with existing physics",
      )
      // The stock pilot resets its route when re-enabled. Once past the last checkpoint,
      // finish using ordinary keyboard input instead of repeatedly resetting its waypoint.
      // Never teleport, skip checkpoints, change AI/physics, or fabricate finish frames.
      const finishDeadline = Date.now() + 180000
      const manualDrivers = new Map()
      let allFinished = false
      let checkedWindow = false
      while (Date.now() < finishDeadline) {
        const current = await Promise.all(
          clients.map((c) => c.page.evaluate(() => window.wobble.state())),
        )
        if (current.every((s) => s.screen === "finish" && (round !== 3 || s.podium?.length > 0))) {
          allFinished = true
          break
        }
        if (!checkedWindow && (await host.locator("#party-finish-window").isVisible())) {
          let measured = false
          for (const c of clients) {
            // Results can arrive between browser calls. Measure visibility and both
            // rectangles atomically; a hidden race HUD is not an overlapping HUD.
            const layout = await c.page.evaluate(() => {
              const hud = document.querySelector(".hud"),
                bar = document.getElementById("party-bar")
              if (!hud?.getClientRects().length || !bar?.getClientRects().length) return null
              return {
                bottom: bar.getBoundingClientRect().bottom,
                top: hud.getBoundingClientRect().top,
              }
            })
            if (layout !== null) {
              measured = true
              assert(layout.bottom <= layout.top, "Party status/deadline overlaps race HUD")
            }
          }
          checkedWindow = measured
        }
        // Real tabs clear held input on blur. Drive one focused tab at a time;
        // parallel Playwright keyboard calls otherwise cancel each other's keys.
        for (const [index, client] of clients.entries()) {
          const state = current[index]
          if (state.phase === "racing" && state.checkpoint >= 5 && state.raceMs > 45000) {
            await client.page.bringToFront()
            for (const key of ["w", "a", "s", "d"]) await client.page.keyboard.up(key)
            let driver = manualDrivers.get(index)
            if (!driver || state.position.y < -2) {
              await client.page.evaluate(() => window.wobble.autopilot(false))
              for (const key of ["w", "a", "s", "d"]) await client.page.keyboard.up(key)
              await client.page.keyboard.press("r")
              await client.page.waitForFunction(
                () => {
                  const p = window.wobble.state().position
                  return Math.abs(p.x - 7.5) < 0.2 && Math.abs(p.z - 130) < 0.2
                },
                undefined,
                { timeout: 3000 },
              )
              const before = await client.page.evaluate(() => window.wobble.state())
              await client.page.keyboard.down("w")
              await sleep(300)
              const after = await client.page.evaluate(() => window.wobble.state())
              driver = {
                yaw: Math.atan2(
                  after.position.x - before.position.x,
                  after.position.z - before.position.z,
                ),
                previous: after.position,
                forward: 1,
                strafe: 0,
              }
              manualDrivers.set(index, driver)
              await client.page.keyboard.up("w")
              continue
            }
            // Keep the unobstructed probe heading: collision deflections are not camera rotation.
            // Verified finishers are visible but no longer obstruct an unfinished racer.
            const targetX = 7.5,
              targetZ =
                Math.abs(state.position.x - targetX) > 0.6 && state.position.z < 133 ? 131 : 145,
              angle =
                Math.atan2(targetX - state.position.x, targetZ - state.position.z) - driver.yaw,
              forward = Math.cos(angle),
              strafe = -Math.sin(angle)
            driver.forward = Math.abs(forward) > 0.38 ? Math.sign(forward) : 0
            driver.strafe = Math.abs(strafe) > 0.38 ? Math.sign(strafe) : 0
            for (const [key, down] of [
              ["w", driver.forward > 0],
              ["s", driver.forward < 0],
              ["d", driver.strafe > 0],
              ["a", driver.strafe < 0],
            ])
              await client.page.keyboard[down ? "down" : "up"](key)
            driver.previous = state.position
            await client.page.keyboard.down("Space")
            await sleep(200)
            await client.page.keyboard.up("Space")
            for (const key of ["w", "a", "s", "d"]) await client.page.keyboard.up(key)
          }
        }
        await sleep(500)
      }
      assert(allFinished, "Browser race did not finish inside the unchanged acceptance deadline")
      const results = await Promise.all(clients.map((c) => c.page.locator("#results").innerText()))
      assert(
        results.every((r) => r === results[0]),
        "Clients must show identical official results",
      )
      assert.equal(await guest.page.locator("#restart-btn").isEnabled(), false)
      const roundId = [...clients[0].roundResults.keys()].at(-1)
      const official = clients[0].roundResults.get(roundId)
      if (process.argv.includes("--force-dnf"))
        assert(
          official.some((r) => r.timeMs === null && r.place === 0),
          "Held racer must be DNF when the server window closes",
        )
      assert(
        official?.filter((r) => r.timeMs === null).every((r) => r.place === 0),
        "DNF must have no valid finishing rank",
      )
      assert(
        clients.every((c) => c.deadlines.get(roundId) === clients[0].deadlines.get(roundId)),
        "Deadline differs between clients",
      )
      if (round === 3) {
        for (const c of clients) {
          const state = await c.page.evaluate(() => window.wobble.state())
          assert.equal(state.podium.length, Math.min(3, Math.max(count, botTarget)))
          assert.deepEqual(state.podium, (await host.evaluate(() => window.wobble.state())).podium)
        }
      }
      await host.screenshot({
        path: path.join(scratch, `race-${count}-round-${round}-results.png`),
      })
      await host.locator("#restart-btn").click()
      await Promise.all(
        clients.map((c) => c.page.waitForFunction(() => window.wobble.state().screen === "lobby")),
      )
      assert(
        clients.every((c) => c.errors.length === 0),
        "Browser exceptions detected",
      )
      summaries.push({
        players: count,
        round,
        create: true,
        join: true,
        course: snapshots[0].course,
        serverBots: Math.max(0, botTarget - count),
        npcs: 0,
        uniqueSpawns: true,
        resultsConsistent: true,
        synchronizedFinishWindow: true,
        dnf: official.filter((r) => r.timeMs === null).length,
        restart: true,
        states: [...new Set(clients.flatMap((c) => [...c.states]))],
      })
      console.log(
        `Local browser ${count} players round ${round}: identical official results and restart PASS`,
      )
    }
    if (count === 8) {
      await clients[0].context.close()
      console.log("Local browser host disconnected: waiting for the real 30-second transfer alarm")
      await clients[1].page.waitForFunction(
        () => document.getElementById("party-role").textContent.includes("你是房主"),
        undefined,
        { timeout: 40000 },
      )
      await clients[1].page.locator("#party-close").click()
    } else await host.locator("#party-close").click()
    await guest.page.waitForFunction(() =>
      document.getElementById("party-connection").textContent.includes("關閉"),
    )
    for (const c of clients) await c.context.close()
    console.log(
      `Local browser ${count} players: official finish table, restart and host close PASS`,
    )
  }
  console.log(
    JSON.stringify({
      status: "PASS",
      local: true,
      realHumanDevices: false,
      cloud: false,
      scenarios: summaries,
      scratch,
    }),
  )
}
main()
  .catch(async (error) => {
    console.error(String(error.stack || error).replaceAll(secret, "[redacted]"))
    if (browser)
      for (const context of browser.contexts())
        for (const page of context.pages()) {
          await page.screenshot({ path: path.join(scratch, "failure.png") }).catch(() => {})
          const body = await page
            .locator("body")
            .innerText()
            .catch(() => "")
          console.error(body.replace(/[A-Za-z0-9_-]{43,}/g, "[redacted]").slice(0, 1200))
          console.error(`Public server error codes: ${JSON.stringify(page.fixtureCodes ?? [])}`)
          console.error(
            "Public race state: " +
              JSON.stringify(await page.evaluate(() => window.wobble?.state()).catch(() => null)),
          )
        }
    console.error(`Local failure artifact: ${scratch}`)
    process.exitCode = 1
  })
  .finally(async () => {
    if (browser) await browser.close()
    if (runtime) await runtime.dispose()
    await new Promise((done) => server.close(done))
  })
