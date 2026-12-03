/** Local real renderer/Ui/touch tests. Simulated browser chrome/safe areas, NOT physical iOS. */
const fs = require("node:fs")
const path = require("node:path")
const http = require("node:http")
const cp = require("node:child_process")
const assert = require("node:assert/strict")
const { chromium } = require("@playwright/test")
const root = process.cwd()
const work = fs.mkdtempSync(path.join(root, "node_modules/.party-tools/iphone-layout-"))
const baselineCommit = "fdfa35ad002348e5645acca2d9d7c6e277b20483"
const archive = path.join(work, "baseline.zip")
cp.execFileSync("git", ["archive", "--format=zip", `--output=${archive}`, baselineCommit, "src"])
const literal = (value) => `'${value.replace(/'/g, "''")}'`
cp.execFileSync("powershell", [
  "-NoProfile",
  "-Command",
  `Expand-Archive -LiteralPath ${literal(archive)} -DestinationPath ${literal(path.join(work, "baseline"))}`,
])
const assets = new Map()
const server = http.createServer((req, res) => {
  const a = assets.get(new URL(req.url, "http://local.invalid").pathname)
  if (!a) return res.writeHead(404).end()
  res.setHeader("Content-Type", a.type)
  res.end(a.bytes)
})
let browser
function fixture(source, baseline) {
  return `
import {Ui} from ${JSON.stringify(path.join(source, "client/ui.ts"))};
import {loadProfile,loadSettings} from ${JSON.stringify(path.join(source, "client/storage.ts"))};
import {newPartyMatch} from ${JSON.stringify(path.join(source, "shared/party-match.ts"))};
import {AudioKit} from ${JSON.stringify(path.join(source, "client/audio.ts"))};
${baseline ? "" : `import {createSceneKit} from ${JSON.stringify(path.join(source, "client/scene-kit.ts"))};import {bindViewport} from ${JSON.stringify(path.join(source, "client/viewport.ts"))};import {InputSource} from ${JSON.stringify(path.join(source, "client/input.ts"))};import {TouchControls} from ${JSON.stringify(path.join(source, "client/touch-controls.ts"))};`}
const root=document.getElementById('app');let pauses=0;
const ui=new Ui(root,new Proxy({}, {get:()=>()=>{}}),{online:true,profile:loadProfile(null),settings:loadSettings(null),courses:[]});
const players=Array.from({length:8},(_,i)=>({id:String(i),name:'Player '+i,colorIndex:i,ready:true,bot:i>1,finishedMs:null,lastSeenMs:100000,state:null}));
const match={...newPartyMatch({fillBots:true,targetPlayers:8,aiCount:6}),entrants:players};
const snapshot={code:'0482',phase:'racing',seed:1,players,phaseEndsAtMs:null};
const authority={you:'0',maxPlayers:8,members:players.slice(0,2).map(p=>({id:p.id,connected:true})),context:{version:3,environment:'local',roomInstanceId:'layout-only',raceId:1,hostVersion:1,hostId:'0',match}};
${baseline ? `root.classList.add('touch-mode');ui.touchLayer.hidden=false;let resizes=0;const kit=null,input=null,dispose=()=>{};` : `const kit=createSceneKit(ui.canvas,false);kit.setReflections(false);kit.setPixelRatioCap(1);let resizes=0;const dispose=bindViewport(root,()=>{kit.resize();kit.render();resizes++;});const input=new InputSource();const touch=new TouchControls(root,ui.touchLayer,input,{onPause:()=>pauses++,onTap:()=>{}});`}
function racing(){ui.setPartyMode(true);ui.setRoom(snapshot,'Player 0');ui.setPartyAuthority(authority);ui.setPartyRoomTime(3700000,100000);ui.setPartyStatus('已連線',true);ui.show('hud');document.getElementById('timer').textContent='00:50.000';document.getElementById('place').textContent='2 / 8';}
function box(selector){const r=root.querySelector(selector).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};}
window.audioGesture=()=>{const Native=window.AudioContext;let context;window.AudioContext=class extends Native{constructor(){super();context=this}};const button=document.createElement('button');button.textContent='Audio test';button.style.cssText='position:fixed;top:0;left:0;z-index:9999';button.onclick=()=>{const audio=new AudioKit();audio.unlock();audio.play('deadline-start');window.audioGestureState=context.state;window.AudioContext=Native;button.remove();setTimeout(()=>audio.dispose(),400)};document.body.append(button)};
window.fixture={racing,deadline(on){ui.setPartyStatus('已完成，等待其他玩家…',true);ui.setPartyFinishCountdown(on?{...match,finishDeadlineMs:110000}:undefined,100000);},roomTime(ms){ui.setPartyRoomTime(100000+ms,100000)},countdown(now){ui.setPartyFinishCountdown({...match,finishDeadlineMs:110000},now)},lobby(){ui.setRoom({...snapshot,phase:'lobby'},'Player 0');ui.show('lobby');},solo(){ui.setPartyMode(false);ui.show('hud');},newCode(){ui.setRoom({...snapshot,code:'0000',phase:'lobby'},'Player 0');},dispose,sample(){return input?.sample(0,false)},orbit(){return input?.takeOrbitDelta()},respawn(){return input?.consumeRespawn()},async sound(cue,muted=false){const Native=window.AudioContext,NativeAudio=window.Audio;window.Audio=undefined;let context;window.AudioContext=class extends OfflineAudioContext{constructor(){super(1,44100,44100);context=this}};try{const audio=new AudioKit();audio.setMuted(muted);audio.unlock();audio.play(cue);const buffer=await context.startRendering(),data=buffer.getChannelData(0);let power=0,peak=0,crossings=0,last=0;for(let i=0;i<data.length;i++){const value=data[i];power+=value*value;peak=Math.max(peak,Math.abs(value));if(Math.abs(value)>0.0001){last=i;if(i>0&&data[i-1]<0&&value>=0)crossings++}}return {rms:Math.sqrt(power/data.length),peak,crossings,duration:last/44100}}finally{window.AudioContext=Native;window.Audio=NativeAudio}},metrics(){return {root:box('#stage'),canvasWidth:ui.canvas.width,canvasHeight:ui.canvas.height,cameraAspect:kit?.camera.aspect,resizes,pauses,bar:box('#party-bar'),hud:box('.hud'),timer:box('#timer'),pause:box('#touch-pause'),jump:box('#touch-jump'),dive:box('#touch-dive'),respawn:box('#touch-respawn'),scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight};}};racing();
`
}
async function bundle(source, baseline) {
  const entry = path.join(work, baseline ? "baseline-entry.js" : "current-entry.js")
  const out = path.join(work, baseline ? "baseline.js" : "current.js")
  fs.writeFileSync(entry, fixture(source, baseline))
  const build = cp.spawnSync(
    path.join(root, "node_modules/.party-tools/bun-windows-x64/bun.exe"),
    [
      "-e",
      `const r=await Bun.build(${JSON.stringify({ entrypoints: [entry], target: "browser", format: "esm" })});if(!r.success)throw Error(String(r.logs));await Bun.write(${JSON.stringify(out)},await r.outputs[0].text())`,
    ],
    { encoding: "utf8" },
  )
  assert.equal(build.status, 0, build.stderr)
  const prefix = baseline ? "/baseline" : "/current"
  assets.set(`${prefix}.js`, { type: "application/javascript", bytes: fs.readFileSync(out) })
  assets.set(`${prefix}.css`, {
    type: "text/css",
    bytes: Buffer.from(
      [
        "fonts",
        "base",
        "lobby",
        "hud",
        "finish",
        "menus",
        "modes",
        "touch",
        ...(baseline ? [] : ["title"]),
      ]
        .map((p) => fs.readFileSync(path.join(source, "client/styles", `${p}.css`), "utf8"))
        .join("\n"),
    ),
  })
  assets.set(prefix, {
    type: "text/html",
    bytes: Buffer.from(
      `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><link rel="stylesheet" href="${prefix}.css"><div id="app"></div><script type="module" src="${prefix}.js"></script>`,
    ),
  })
}
const settle = (page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
function overlaps(a, b) {
  return a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y
}
async function main() {
  await bundle(path.join(root, "src"), false)
  await bundle(path.join(work, "baseline/src"), true)
  for (const f of fs.readdirSync("src/client/fonts").filter((f) => f.endsWith(".woff2")))
    assets.set(`/fonts/${f}`, {
      type: "font/woff2",
      bytes: fs.readFileSync(`src/client/fonts/${f}`),
    })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const executable = fs.existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : path.join(process.env.LOCALAPPDATA, "ms-playwright/chromium-1255/chrome-win64/chrome.exe")
  assert(fs.existsSync(executable), "Use an installed browser; do not download")
  browser = await chromium.launch({ headless: true, executablePath: executable })
  const reports = []
  for (const scenario of [
    {
      name: "iphone-small-landscape",
      width: 667,
      height: 375,
      visible: 275,
      left: 44,
      right: 44,
      bottom: 21,
    },
    {
      name: "iphone-landscape",
      width: 844,
      height: 390,
      visible: 300,
      left: 47,
      right: 47,
      bottom: 21,
    },
    {
      name: "iphone-large-landscape",
      width: 956,
      height: 440,
      visible: 330,
      left: 59,
      right: 59,
      bottom: 21,
    },
    { name: "iphone-portrait", width: 390, height: 844, visible: 650, top: 47, bottom: 34 },
    { name: "android-landscape", width: 844, height: 390, visible: 390 },
    { name: "desktop", width: 1280, height: 720, visible: 720, desktop: true },
  ]) {
    const context = await browser.newContext({
      viewport: { width: scenario.width, height: scenario.height },
      isMobile: !scenario.desktop,
      hasTouch: !scenario.desktop,
    })
    await context.addInitScript(
      ({ height }) => {
        const state = { height, scale: 1, offsetTop: 0, offsetLeft: 0, width: null }
        const vv = new EventTarget()
        for (const [key, get] of Object.entries({
          width: () => state.width ?? innerWidth,
          height: () => state.height,
          offsetLeft: () => state.offsetLeft,
          offsetTop: () => state.offsetTop,
          scale: () => state.scale,
        }))
          Object.defineProperty(vv, key, { get })
        Object.defineProperty(window, "visualViewport", { configurable: true, value: vv })
        window.simulateViewport = (changes) => {
          Object.assign(state, changes)
          vv.dispatchEvent(new Event("resize"))
          vv.dispatchEvent(new Event("scroll"))
        }
      },
      { height: scenario.visible },
    )
    const page = await context.newPage(),
      errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    await page.goto(`${origin}/current`)
    await page.waitForFunction(() => !!window.fixture)
    await page.evaluate((s) => {
      for (const edge of ["top", "right", "bottom", "left"])
        document.documentElement.style.setProperty(`--safe-${edge}`, `${s[edge] ?? 0}px`)
    }, scenario)
    await settle(page)
    const metrics = await page.evaluate(() => window.fixture.metrics())
    assert.equal(metrics.root.height, scenario.visible)
    assert.equal(metrics.root.width, scenario.width)
    assert.equal(metrics.canvasWidth, scenario.width)
    assert.equal(metrics.canvasHeight, scenario.visible)
    assert(Math.abs(metrics.cameraAspect - scenario.width / scenario.visible) < 1e-6)
    assert(
      metrics.scrollWidth <= scenario.width && metrics.scrollHeight <= scenario.height,
      "Body overflow",
    )
    assert(
      metrics.bar.bottom <= metrics.hud.y,
      JSON.stringify({ scenario: scenario.name, bar: metrics.bar, hud: metrics.hud }),
    )
    if (!scenario.desktop) {
      assert(metrics.bar.height <= 78, "Mobile bar not compact")
      assert(!overlaps(metrics.timer, metrics.pause), "Pause covers timer")
      for (const name of ["pause", "jump", "dive", "respawn"]) {
        const b = metrics[name]
        assert(
          b.x >= (scenario.left ?? 0) &&
            b.right <= scenario.width - (scenario.right ?? 0) &&
            b.bottom <= scenario.visible - (scenario.bottom ?? 0) &&
            b.y >= (scenario.top ?? 0),
          `${name} outside safe visible area`,
        )
      }
      assert(
        !overlaps(metrics.jump, metrics.dive) && !overlaps(metrics.jump, metrics.respawn),
        "Action buttons overlap",
      )
    }
    await page.evaluate(() => window.fixture.deadline(true))
    await settle(page)
    const countdown = await page.evaluate(() => window.fixture.metrics())
    if (!scenario.desktop)
      assert.equal(countdown.bar.height, metrics.bar.height, "Deadline grew the mobile HUD")
    assert(await page.locator("#party-finish-window").isVisible())
    assert.match(await page.locator("#party-finish-window").innerText(), /10 秒/)
    const center = page.locator("#party-finish-countdown")
    assert(await center.isVisible())
    assert.equal(await page.locator("#party-finish-seconds").innerText(), "10")
    const centerBox = await center.boundingBox()
    assert(
      centerBox.y >= countdown.hud.bottom,
      JSON.stringify({ scenario: scenario.name, centerBox, hud: countdown.hud }),
    )
    assert(centerBox.y + centerBox.height <= scenario.visible - (scenario.bottom ?? 0))
    assert(
      !overlaps(
        {
          ...centerBox,
          right: centerBox.x + centerBox.width,
          bottom: centerBox.y + centerBox.height,
        },
        metrics.jump,
      ),
    )
    assert.equal(await center.evaluate((el) => getComputedStyle(el).pointerEvents), "none")
    await page.evaluate(() => window.fixture.countdown(107000))
    assert.equal(await page.locator("#party-finish-seconds").innerText(), "3")
    assert((await center.getAttribute("class")).includes("finish-countdown--urgent"))
    if (!scenario.desktop) assert(await page.locator(".party-round__compact").isVisible())
    await page.screenshot({
      path: path.join(work, `${scenario.name}.png`),
      clip: { x: 0, y: 0, width: scenario.width, height: scenario.visible },
    })
    await page.evaluate(() => window.fixture.countdown(110000))
    assert.equal(await center.isVisible(), false)
    await page.evaluate(() => window.fixture.roomTime(300000))
    assert((await page.locator("#party-time-short").textContent()).includes("即將到期"))
    await page.evaluate(() => window.fixture.roomTime(300001))
    assert(!(await page.locator("#party-time-short").textContent()).includes("即將到期"))
    await page.evaluate(() => window.fixture.roomTime(3600000))
    await page.evaluate(() => window.fixture.deadline(true))
    if (scenario.desktop) {
      const sounds = {}
      for (const cue of ["deadline-start", "deadline-tick", "deadline-urgent", "deadline-end"]) {
        const sound = await page.evaluate((c) => window.fixture.sound(c), cue)
        assert(
          sound.rms > 0.001 && sound.peak < 1 && sound.duration < 0.5,
          `Invalid ${cue} waveform`,
        )
        sounds[cue] = sound
      }
      assert(sounds["deadline-urgent"].rms > sounds["deadline-tick"].rms)
      assert(
        sounds["deadline-urgent"].crossings / sounds["deadline-urgent"].duration >
          sounds["deadline-tick"].crossings / sounds["deadline-tick"].duration,
      )
      assert.equal(
        (await page.evaluate(() => window.fixture.sound("deadline-urgent", true))).rms,
        0,
      )
      fs.writeFileSync(
        path.join(work, "audio-results.json"),
        JSON.stringify(
          { realWebAudioOfflineRender: true, realDeviceAudibility: false, muted: true, sounds },
          null,
          2,
        ),
      )
      await page.evaluate(() => window.audioGesture())
      await page.getByRole("button", { name: "Audio test", exact: true }).click()
      assert.equal(await page.evaluate(() => window.audioGestureState), "running")
    }
    await page.evaluate(() => window.fixture.lobby())
    await page.locator("#ready-btn").scrollIntoViewIfNeeded()
    const ready = await page.locator("#ready-btn").boundingBox()
    assert(
      ready && ready.y >= 0 && ready.y + ready.height <= scenario.visible,
      "Ready inaccessible",
    )
    await page.locator("#party-invite").click()
    assert.equal(
      await page.locator("#share-code").getAttribute("data-url"),
      `${origin}/current?room=0482`,
    )
    assert.equal(await page.locator("#share-code svg").count(), 1)
    const oldQr = await page.locator("#share-code").innerHTML()
    await page.screenshot({
      path: path.join(work, `${scenario.name}-qr.png`),
      clip: { x: 0, y: 0, width: scenario.width, height: scenario.visible },
    })
    await page.locator("#share-back").click()
    assert(await page.locator('[data-screen="lobby"]').isVisible())
    await page.evaluate(() => window.fixture.newCode())
    await page.locator("#party-invite").click()
    assert.equal(
      await page.locator("#share-code").getAttribute("data-url"),
      `${origin}/current?room=0000`,
    )
    assert.notEqual(await page.locator("#share-code").innerHTML(), oldQr, "Stale QR")
    await page.locator("#share-back").click()
    await page.evaluate(() => window.fixture.racing())
    await settle(page)
    if (scenario.name === "iphone-landscape") {
      for (const height of [350, 290, 390]) {
        await page.evaluate((h) => window.simulateViewport({ height: h }), height)
        await settle(page)
        const v = await page.evaluate(() => window.fixture.metrics())
        assert.equal(v.root.height, height)
        assert(Math.abs(v.cameraAspect - 844 / height) < 1e-6)
      }
      await page.setViewportSize({ width: 390, height: 844 })
      await page.evaluate(() => window.simulateViewport({ height: 700 }))
      await settle(page)
      let v = await page.evaluate(() => window.fixture.metrics())
      assert.equal(v.root.width, 390)
      assert.equal(v.root.height, 700)
      assert(Math.abs(v.cameraAspect - 390 / 700) < 1e-6)
      await page.setViewportSize({ width: 844, height: 390 })
      await page.evaluate(() =>
        window.simulateViewport({ width: 600, height: 280, offsetLeft: 20, offsetTop: 10 }),
      )
      await settle(page)
      v = await page.evaluate(() => window.fixture.metrics())
      const originDebug = await page.evaluate(() => ({
        appY: document.getElementById("app").getBoundingClientRect().y,
        appScroll: document.getElementById("app").scrollTop,
        canvasOffset: document.getElementById("stage").offsetTop,
      }))
      assert.equal(v.root.x, 20)
      assert.equal(v.root.y, 10, JSON.stringify(originDebug))
      assert(v.bar.bottom <= v.hud.y, "Offset counted twice")
      // Real multi-touch events exercise movement, camera, jump and dive together.
      const cdp = await context.newCDPSession(page),
        p1 = { id: 1, x: 120, y: 210 },
        p2 = { id: 2, x: 360, y: 180 }
      const dispatch = async (type, points) => {
        await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points })
        await settle(page)
      }
      await dispatch("touchStart", [p1])
      p1.x += 30
      p1.y -= 20
      await dispatch("touchMove", [p1])
      assert((await page.evaluate(() => window.fixture.sample())).forward > 0)
      await dispatch("touchStart", [p1, p2])
      p2.x += 20
      await dispatch("touchMove", [p1, p2])
      assert.notEqual(
        (await page.evaluate(() => window.fixture.orbit())).yaw,
        0,
        "Right-half drag lost",
      )
      const jump = v.jump,
        p3 = { id: 3, x: jump.x + jump.width / 2, y: jump.y + jump.height / 2 }
      await dispatch("touchStart", [p1, p2, p3])
      const sample = await page.evaluate(() => window.fixture.sample())
      assert(sample.jumpHeld && sample.forward > 0)
      await dispatch("touchEnd", [])
      assert.equal((await page.evaluate(() => window.fixture.sample())).jumpHeld, false)
      const dive = v.dive,
        p4 = { id: 4, x: dive.x + dive.width / 2, y: dive.y + dive.height / 2 }
      await dispatch("touchStart", [p1, p2, p4])
      assert.equal((await page.evaluate(() => window.fixture.sample())).divePressed, true)
      assert.equal((await page.evaluate(() => window.fixture.sample())).divePressed, false)
      await dispatch("touchCancel", [])
      assert.equal((await page.evaluate(() => window.fixture.sample())).forward, 0)
      await page.locator("#touch-respawn").tap()
      assert.equal(await page.evaluate(() => window.fixture.respawn()), true)
      await page.locator("#touch-pause").tap()
      assert.equal((await page.evaluate(() => window.fixture.metrics())).pauses, 1)
      const count = (await page.evaluate(() => window.fixture.metrics())).resizes
      await page.evaluate(() => window.fixture.dispose())
      await page.evaluate(() => window.simulateViewport({ height: 250 }))
      await settle(page)
      assert.equal(
        (await page.evaluate(() => window.fixture.metrics())).resizes,
        count,
        "Viewport listeners leaked",
      )
    }
    assert.deepEqual(errors, [])
    reports.push({
      name: scenario.name,
      visibleHeight: scenario.visible,
      barHeight: metrics.bar.height,
      raceOverlayBottom: metrics.hud.bottom,
      canvasCameraAligned: true,
      deadlineHeightStable: countdown.bar.height === metrics.bar.height,
      qrRoomPreserved: true,
    })
    await context.close()
  }
  const context = await browser.newContext({
      viewport: { width: 844, height: 300 },
      isMobile: true,
      hasTouch: true,
    }),
    page = await context.newPage()
  await page.goto(`${origin}/baseline`)
  await page.waitForFunction(() => !!window.fixture)
  await page.evaluate(() => window.fixture.deadline(true))
  await settle(page)
  const baseline = await page.evaluate(() => window.fixture.metrics())
  await page.screenshot({ path: path.join(work, "baseline-844x300.png") })
  await context.close()
  const result = {
    status: "PASS",
    realIPhone: false,
    engine: "Chromium",
    browserChromeSimulated: true,
    safeAreasSimulated: true,
    baseline: { barHeight: baseline.bar.height, raceOverlayBottom: baseline.hud.bottom },
    reports,
    work,
  }
  fs.writeFileSync(path.join(work, "results.json"), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
}
main()
  .catch((e) => {
    console.error(e.stack)
    process.exitCode = 1
  })
  .finally(async () => {
    await browser?.close()
    await new Promise((r) => server.close(r))
  })
