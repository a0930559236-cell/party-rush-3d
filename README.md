# Party Rush 3D

Three.js、TypeScript 與 Bun 製作的 3D 派對障礙競速遊戲，支援單人遊玩、生存淘汰賽及**正式線上多人三關積分賽**。

**[開啟正式遊戲](https://party-rush-3d.pages.dev)**：電腦與手機直接用瀏覽器遊玩，不必安裝。多人需要網路、WebGL、Web Crypto 與 HTTPS。

本專題以 [code-yeongyu/wobble-rush-3d](https://github.com/code-yeongyu/wobble-rush-3d) 為 MIT 基礎改作，保留原作者 Git 歷史與 [LICENSE](LICENSE)。隊友的單人、關卡、造型與演出，以及本分支新增的線上多人整合，分工如下，並非全部由多人開發者從零製作。

## 開始遊戲

### 單人及原生存淘汰賽

開啟網站後先看到標題畫面，**點一下（或按任意鍵）進入**，背景音樂從這裡開始。接著在主選單選模式：生存淘汰、競速闖關、限時挑戰或線上多人，再輸入名字開始（競速與限時挑戰會再選關卡）。晨光樂園、冰晶雪嶺、霓虹夜城三張地圖，包含旋轉橫桿、擺錘、冰面、彈跳墊、消失地板及檢查點。原有角色造型、AI 難度、本機排行榜、音效與 3D 頒獎台均保留；背景音樂為 CC0 曲目，來源見 `src/client/music/README.md`。

單人生存淘汰採原本晉級／淘汰規則；**線上多人累積積分，不逐關淘汰**。離線建置只提供單人內容。

### 線上多人：開房 → 掃碼 → 三關

1. 在正式網站點標題畫面進入，主選單選「線上多人」，輸入暱稱後點「開房間」，完成 Cloudflare Turnstile 真人驗證。
2. 取得四位數字房號；前導零有效。從大廳開啟**房間 QR Code**，或分享房號／邀請連結。
3. 朋友可輸入房號加入；手機掃房間 QR 後帶入同房房號，再完成加入。一般加入不需要管理密鑰。
4. 房主在**大廳**選 AI 數量，預設 0；真人加入時會自動縮減 AI。至少 **2 名有效在線真人**且符合全部準備條件後，由房主開始；AI 不能代替第二名真人。
5. 依序跑晨光樂園 → 冰晶雪嶺 → 霓虹夜城，每關顯示當關結果與累積分數，最後進入原版 3D 頒獎台與總結算。
6. 房主可「再玩三關」回大廳重新準備，保留房號並清空上一輪積分／倒數；也可關房。

iPhone 可保留 Safari／掃碼瀏覽器的系統控制列，遊戲適配實際可視高度，不要求加入主畫面、PWA 或 Fullscreen 成功。建議手機橫向；先點擊遊戲，並確認系統音量及遊戲靜音設定。首頁「現場試玩」通用 QR 與大廳房間 QR 不同；加入同房請掃大廳 QR。

## 多人主要功能

| 功能 | 現行實作 |
|---|---|
| 房間／邀請 | 四位數字字串、前導零、原子保留及碰撞重試；QR 與 `?room=` 邀請，手機數字鍵盤 |
| 安全開房 | Turnstile＋伺服器 Siteverify；檢查 hostname、action、cData、有效時間，冪等重送、防重放與初始化失敗補償 |
| 雲端連線 | Cloudflare Workers、SQLite Durable Objects、WebSocket；獨立房間、15Hz 玩家狀態與遠端插值 |
| 權限／恢復 | v3 認證，房主開始／重賽／關房；玩家準備、約 30 秒重連、恢復原身分及安全房主移交 |
| 三關積分 | 有效第 1／2／3 名為 3／2／1 分，其餘 0 分；兩名玩家仍為 3／2 分；AI 同規則 |
| 完賽截止 | 首位真人或 AI 完賽後，**伺服器權威 10 秒**截止；全員提早完成可提早結算 |
| 提示／音效 | 精簡 HUD＋中央半透明大字倒數；逐秒短音，最後 3 秒強化；沿用音量與靜音 |
| 未完賽 | 截止瞬間及之後未完成者顯示「未完賽」、0 分，不列有效名次，仍可跑下一關；內部 DNF 狀態不變 |
| AI 補位 | 大廳選 `0..min(6, 8－真人席位)`，預設 0；真人優先，開局鎖名單；沿用原 NPC／物理，由伺服器統一同步，不占真人 WebSocket 名額 |
| 最終同分 | 總積分 → 第一名次數 → 第二名次數 → 有效完賽時間總和較少 → 鎖定參賽名單的穩定順序 |
| 頒獎／重賽 | 前三名帶入既有生存淘汰模式 3D Podium、鏡頭、動畫與特效；AI 可上台，少於三名按實際人數；同房返回大廳、重新準備 |
| 手機體驗 | iPhone `visualViewport`、旋轉／resize、Canvas／Camera 尺寸、安全區、緊湊 HUD 與多點觸控，保留 Android／桌面操作 |
| 正式容量 | **5 房並行、每房 8 名角色（含 AI）**，不是每天只能開五房 |
| 房間生命週期 | 建立起 30 分鐘、最後 5 分鐘提醒；到期禁止新一輪，同一輪有限寬限，絕對最長 40 分鐘 |
| 回收／成本 | 未開賽大廳 3 分鐘無有效活動回收、安全釋放、閒置及重連處理；每日 7,200 **等效秒**軟體預算、限流與緊急停用 |

真人移動仍用原有用戶端物理；伺服器管理權限、時序、終點核准、AI、積分與結果，不是完整伺服器物理防作弊。免費方案房位／預算有限，用盡會顯示原因，不保證全天滿載或隨時有空位。

## 操作

| 操作 | 電腦 | 手機 |
|---|---|---|
| 移動 | WASD／方向鍵 | 左側浮動搖桿 |
| 視角 | 鎖定滑鼠後移動；未鎖定可拖曳 | 右側拖曳 |
| 跳躍 | Space，按住較高 | 「跳」 |
| 飛撲 | 左／右 Shift，相同冷卻且不重複觸發 | 「撲」 |
| 回檢查點 | R | 對應觸控按鈕 |
| 暫停／選單 | Esc | 暫停按鈕 |

多人開啟選單不會暫停伺服器上的其他玩家。

## 開發內容與分工

| 來源／開發者 | 工作與重用關係 |
|---|---|
| 上游 `code-yeongyu/wobble-rush-3d` | 初始遊戲、物理／NPC、原始房間及 WebSocket 骨架、視覺設計；保留 MIT 和歷史，不把原始連線概念算成新創作 |
| 隊友 `a0930559236-cell`，main 至 `ca03404` | P0～P6：中文化、三張關卡及障礙、AI 難度、單人三模式、造型、排行榜、原版頒獎台、原始手機觸控／QR 投影及 GitHub Pages |
| Jerry（本次需求提出者／multiplayer 分支） | 獨立雲端房間、安全公開開房／Turnstile、v3 房主與重連、數字房號／房間 QR、三關積分及伺服器 AI 整合、多人 Podium 接線、iPhone 適配、10 秒提示／音效、成本保護、正式發布及真人驗收 |
| 重用與整合 | 原關卡、角色／NPC 物理、Three.js 視覺及 Podium 並非重寫；透過多人條件分支接入，保留單人及淘汰回歸 |

歸屬依 `ca03404..41c62b7` 的 17 個多人 Commit 及實際程式核對，不以共用檔案最後修改者取代原作者。[CHANGELOG](CHANGELOG.md) 列多人發布里程碑，[開發紀錄](docs/開發紀錄.md) 保留隊友專題歷史。

## 程式架構

- `src/client/`：Three.js、遊戲／UI／觸控、公開開房、v3 認證、重連與遠端插值。
- `src/shared/`：原物理、NPC 與關卡；`party-match.ts` 管三關計分，`party-protocol.ts` 管 v3。
- `src/server/`：Hono Worker；Directory DO 管房號／原子容量／預算／控制，Room DO 管各房連線、場次、AI、截止及結算。
- 正式前端用 **Cloudflare Pages Direct Upload**，Worker 只提供 API／WSS，沒有同站靜態資產 binding。Production／Staging 的 Worker、DO 資料、Origin 與驗證設定分開。
- 隊友的 [GitHub Pages 原網站](https://a0930559236-cell.github.io/party-rush-3d/) 不是本分支正式多人發布入口，本次沒有覆蓋它。

詳細見 [技術與本機交接](docs/多人連線交接.md)、[部署與環境](docs/正式多人上線準備.md)。公開網站不需要管理密鑰；取得原始碼不代表取得既有 Production 的管理權。

## 本機開發

使用 Bun 1.4.5、Node.js 與 lockfile；目前驗證環境 Node 24.19.0、專案 Wrangler 4.114.0。不要因 package.json 使用 `latest` 就更新鎖定依賴。

```powershell
# multiplayer 獲准上傳後，隊友可取得該分支。
git clone --branch multiplayer --single-branch https://github.com/a0930559236-cell/party-rush-3d.git
cd party-rush-3d
bun install --frozen-lockfile

# 純單人靜態預覽，不連正式後端
$env:PARTY_SERVER_URL = ""
bun run build
bun run preview
```

開 `http://localhost:4173`。完整 `bun test` 及瀏覽器工具另有 Windows 便攜 Bun 路徑前置要求，見 [本機開發與測試](docs/多人連線交接.md#本機開發與測試)。把正式 Worker URL 填到 localhost 不會繞過 Origin，也不會取得管理權。

既有 `bun run dev`／`bun run deploy` 沿用舊同站假設，**不是目前獨立前後端的一鍵開發／發布流程**；不要直接對既有帳號執行。自行部署需自己的資源、Turnstile 與 Secret，見部署文件。

## 驗收與限制

- 程式 `41c62b7` 最近完整測試：**814 通過、0 失敗**，不是本次文件更新重新跑出的結果。
- Server／Client 原始碼 typecheck、相關 lint、Build、Production dry-run 通過；完整專案仍有 `tests/p6-demo.test.ts:66` 型別問題及 133 項既有 lint 問題，不宣稱全部通過。
- 正式版 **8／8 真人功能驗收 PASS**，來源為使用者電腦＋iPhone 回報，含真實 Turnstile、QR、三關、10 秒提示音、未完賽、頒獎及重賽。
- **不同對外網路連線、Production 30 分鐘到期、40 分鐘硬期限仍待實測**。本機五房／八人和裝置模擬不能替代。

見 [正式驗收](docs/Production正式發布驗收.md)、[容量與風險](docs/正式版容量與驗收.md)、[五房測試](docs/五房與大廳規則驗收.md)、[手機](docs/手機視窗適配驗收.md)、[倒數／生命週期](docs/倒數與房間生命週期驗收.md)。

## 授權

[MIT](LICENSE)。Three.js、[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 使用 MIT；內建 Baloo 2／jf open 粉圓子集採 SIL OFL，見 [字型](scripts/fonts/README.md)。[DESIGN.md](DESIGN.md) 保留上游視覺契約及整合註記，不使用 Fall Guys 角色、資產或商標。
