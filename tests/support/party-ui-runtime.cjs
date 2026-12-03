/** Local layout fixture using the real Ui; no network, credentials or challenge bypass. */
const fs = require("node:fs")
const path = require("node:path")
const cp = require("node:child_process")
const http = require("node:http")
const assert = require("node:assert/strict")
const { chromium } = require("@playwright/test")
const root = process.cwd()
const work = fs.mkdtempSync(path.join(root, "node_modules/.party-tools/party-ui-"))
const assets = new Map()
const server = http.createServer((req, res) => {
  const asset = assets.get(req.url)
  if (!asset) return res.writeHead(404).end()
  res.setHeader("Content-Type", asset.type)
  res.end(asset.bytes)
})
let browser
async function main() {
  const entry = path.join(work, "fixture.js")
  fs.writeFileSync(
    entry,
    `
import {Ui} from ${JSON.stringify(path.join(root, "src/client/ui.ts"))};
import {loadProfile,loadSettings} from ${JSON.stringify(path.join(root, "src/client/storage.ts"))};
import {newPartyMatch,scorePartyRound,matchStandings} from ${JSON.stringify(path.join(root, "src/shared/party-match.ts"))};
const ui=new Ui(document.getElementById('app'),new Proxy({}, {get:()=>()=>{}}),{online:true,profile:loadProfile(null),settings:loadSettings(null),courses:[]});
const players=['甲','乙','AI 小豆'].map((name,i)=>({id:String(i),name,colorIndex:i,ready:true,bot:i===2,finishedMs:50000+i*100,lastSeenMs:0,state:null}));
let match={...newPartyMatch({fillBots:true,targetPlayers:4}),entrants:players};
for(let roundIndex=0;roundIndex<3;roundIndex++) match=scorePartyRound({...match,roundIndex},players.map((p,i)=>({id:p.id,name:p.name,timeMs:p.finishedMs,place:i+1})));
const snapshot={code:'0482',phase:'finished',seed:1,players,phaseEndsAtMs:null};
const authority={you:'0',maxPlayers:8,members:players.filter(p=>!p.bot).map(p=>({id:p.id,connected:true})),context:{version:3,hostId:'0',match}};
const finish=()=>{ui.setPartyMode(true);ui.setRoom(snapshot,'甲');ui.setPartyAuthority(authority);ui.setPartyStatus('比賽結束。',true);ui.showFinish({title:'三關總結算',timeMs:50000,note:'同分依序比較冠軍次數、亞軍次數、有效完賽總時間，再依加入順序。未完賽不得分。',medal:null,listTitle:'最終積分排名',rows:matchStandings(match).map(r=>({place:r.place,name:r.name,detail:r.points+' 分'}))});ui.showPartyMatch(match);};
window.fixture={finish,unfinished(){ui.showFinish({title:'本關結算',timeMs:0,note:'未完賽不得分。所有玩家繼續下一關。',medal:null,listTitle:'本關排名與累積積分',rows:[{place:0,name:'Guest',detail:'未完賽 · +0 分 · 總計 0 分'}]})}, race(){ui.show('hud');ui.setPartyRoomTime(3700000,100000);ui.setPartyStatus('已完成，等待其他玩家…',true);ui.setPartyFinishCountdown({...match,rounds:match.rounds.slice(0,2),finishDeadlineMs:110000},100000)},expire(){ui.setPartyFinishCountdown({...match,rounds:match.rounds.slice(0,2),finishDeadlineMs:110000},110000)},solo(){ui.setPartyMode(false);ui.showFinish({title:'抵達終點！',timeMs:50000,note:'',medal:null,listTitle:null,rows:[]})}};finish();
`,
  )
  const outfile = path.join(work, "fixture.bundle.js")
  const build = cp.spawnSync(
    path.join(root, "node_modules/.party-tools/bun-windows-x64/bun.exe"),
    [
      "-e",
      `const r=await Bun.build(${JSON.stringify({ entrypoints: [entry], target: "browser", format: "esm" })});if(!r.success)throw Error('Build failed');await Bun.write(${JSON.stringify(outfile)},await r.outputs[0].text())`,
    ],
    { encoding: "utf8" },
  )
  assert.equal(build.status, 0, build.stderr)
  assets.set("/", {
    type: "text/html;charset=utf-8",
    bytes: Buffer.from(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="app"></div><script type="module" src="/fixture.js"></script>',
    ),
  })
  assets.set("/fixture.js", { type: "application/javascript", bytes: fs.readFileSync(outfile) })
  assets.set("/style.css", {
    type: "text/css",
    bytes: Buffer.from(
      ["fonts", "base", "lobby", "hud", "finish", "menus", "modes", "touch", "title"]
        .map((p) => fs.readFileSync(`src/client/styles/${p}.css`, "utf8"))
        .join("\n"),
    ),
  })
  for (const font of fs.readdirSync("src/client/fonts").filter((f) => f.endsWith(".woff2")))
    assets.set(`/assets/fonts/${font}`, {
      type: "font/woff2",
      bytes: fs.readFileSync(`src/client/fonts/${font}`),
    })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  const executablePath = fs.existsSync(chromium.executablePath())
    ? chromium.executablePath()
    : path.join(process.env.LOCALAPPDATA, "ms-playwright/chromium-1255/chrome-win64/chrome.exe")
  browser = await chromium.launch({ headless: true, executablePath })
  for (const [width, height] of [
    [640, 400],
    [390, 844],
    [844, 390],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height },
      isMobile: width !== 640,
      hasTouch: width !== 640,
    })
    const page = await context.newPage(),
      errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.waitForFunction(() => !!window.fixture)
    assert.equal(
      await page.locator("#party-podium").count(),
      0,
      "Must reuse 3D ceremony rather than add a second podium",
    )
    await page.locator("#restart-btn").scrollIntoViewIfNeeded()
    const button = await page.locator("#restart-btn").boundingBox()
    assert(button && button.y >= 0 && button.y + button.height <= height, "Restart unreachable")
    await page.screenshot({ path: path.join(work, `final-${width}x${height}.png`) })
    assert(!(await page.locator('[data-screen="finish"]').innerText()).includes("DNF"))
    await page.evaluate(() => window.fixture.unfinished())
    assert.equal(await page.locator("#results .results__place").innerText(), "未完賽")
    assert((await page.locator("#results").innerText()).includes("+0 分"))
    assert(!(await page.locator('[data-screen="finish"]').innerText()).includes("DNF"))
    const placeBox = await page.locator("#results .results__place").boundingBox()
    const nameBox = await page.locator("#results .results__name").boundingBox()
    assert(placeBox.x + placeBox.width <= nameBox.x, "Translated status covers player name")
    await page.evaluate(() => window.fixture.race())
    assert.match(await page.locator("#party-finish-window").innerText(), /10 秒/)
    const bar = await page.locator("#party-bar").boundingBox(),
      hud = await page.locator(".hud").boundingBox()
    assert(bar && hud && bar.y + bar.height <= hud.y, "Status overlaps race HUD")
    await page.screenshot({ path: path.join(work, `race-${width}x${height}.png`) })
    await page.evaluate(() => window.fixture.expire())
    assert.match(await page.locator("#party-finish-window").innerText(), /等待伺服器/)
    await page.evaluate(() => window.fixture.solo())
    assert.equal(await page.locator("#party-bar").isVisible(), false)
    assert.equal(await page.locator("#finish-time").isVisible(), true)
    assert.equal(await page.locator("#restart-btn").innerText(), "再玩一次")
    assert.deepEqual(errors, [])
    await context.close()
  }
  console.log(
    JSON.stringify({
      status: "PASS",
      desktop: true,
      phonePortrait: true,
      phoneLandscape: true,
      serverCountdownDisplay: true,
      soloReset: true,
      work,
    }),
  )
}
main()
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
  .finally(async () => {
    await browser?.close()
    await new Promise((done) => server.close(done))
  })
