# Production 正式發布驗收

記錄日期：2026-12-03（台灣時間）。程式版本 `41c62b764350de809f577a9e92a58cde2f07df96`，分支 multiplayer。此公開紀錄不含管理密鑰、私有工具、帳號識別碼或特定回滾操作材料。

## 真人功能驗收：8／8 PASS

**證據來源是使用者在對話中明確回報的電腦及真實 iPhone 操作，不是 Codex 親自觀察或瀏覽器模擬。** 未提供逐項錄影／截圖、操作時間或網路拓樸，不補造證據。

| 項目 | 實際回報 | 結果 |
|---|---|---|
| 1 | 電腦完成真實 Turnstile，建立四位數房間 | PASS（使用者真人回報） |
| 2 | iPhone 掃描 QR Code，加入同一房間 | PASS（使用者真人回報） |
| 3 | 兩名真人準備後開始三關競速 | PASS（使用者真人回報） |
| 4 | 第一名完賽後中央出現 10 秒倒數 | PASS（使用者真人回報） |
| 5 | 逐秒音效及最後 3 秒強化提示 | PASS（使用者真人回報） |
| 6 | 超時顯示「未完賽」，0 分 | PASS（使用者真人回報） |
| 7 | 三關積分、原版 3D 頒獎台及重賽正常 | PASS（使用者真人回報） |
| 8 | iPhone 畫面與觸控操作正常 | PASS（使用者真人回報） |

不將以上結果擴張成所有裝置、網路、負載、音訊路由或長時間條件都已驗證。

## 保留待驗收

| 項目 | 狀態／缺少證據 |
|---|---|
| 不同對外網路的真人連線 | 待驗收；只證實跨裝置，未明確確認兩台分屬不同網路 |
| Production 30 分鐘到期 | 待驗收；需實際時間、5 分鐘提醒、禁止新輪、有限寬限及回收紀錄 |
| Production 最多 40 分鐘硬期限 | 待驗收；需真實關房通知、斷線及容量釋放紀錄 |

期限已有本機模擬時鐘／Alarm 測試，不能替代 Production 真實等待。五房／八人本機負載也不是正式雲端五房 SLA。

## 正式發布版本

| 項目 | 實際值 |
|---|---|
| 遊戲 | https://party-rush-3d.pages.dev |
| Worker | `party-rush-3d-multiplayer-production` |
| HTTPS | https://party-rush-3d-multiplayer-production.jerrychang48730887.workers.dev |
| WSS | 同 Worker 主機的 `wss://…/ws/{四位數房號}` |
| 協定 | v3 |
| Worker Version | `603a01c4-1971-4b65-b039-dcf42a7807d4` |
| Worker Deployment | `db084c79-9871-4eda-98bd-58cf12c753a6` |
| Pages Deployment | `e6a15c3b-f40c-4156-9c64-1424533b4498` |

Pages 為獨立 Direct Upload，未覆蓋隊友 GitHub Pages。遊玩應用正式 hostname，部署雜湊網址不在 Turnstile 允許範圍。

## 發布後唯讀證據

- 已核對首頁／JS／CSS／字型 HTTP 200、雜湊一致、Worker 程式與核准 dry-run 一致；前後端相容 v3。
- 正式 `/api/config` 為 200，公開功能啟用；精確 Origin、Turnstile widget／Site Key／action 與原設定一致。Secret 只核對 Binding 名稱，不讀值。
- 使用者遮蔽終端的恢復回執 HTTP 200，allowCreate／allowStart=true、terminateEpoch=0、pending 空。驗收時實際開房／開賽成功，正常運作不需每日 Resume。
- 沒有管理 Secret 的自動檢查不能重新查私有即時狀態；不把恢復時 0 房當成遊玩後即時活躍數。
- Production 五房、八角色、每日 7,200 等效秒，沒有 Staging 每日四房限制；Turnstile、限流、回收、期限及管理保護未更動。
- Staging 保持停用：workers.dev／Preview 關閉、Routes／Domains 0、三旗標 false，公開 API 為 404；保留原 Secret、SQLite 與配額。
- 使用者先前明確確認 Workers Free；訂閱 API 權限不足，無法獨立重新讀取方案名稱。本次未變更帳務或升級。聚合用量與剩餘風險見 [容量文件](正式版容量與驗收.md)。

## 回復與資料保護

維護者已在公開 Git 以外保存更新前成對前端／後端資產、雜湊、停用基準及回退流程。公開文件只記錄原則，不列私有管理工具、停用版本 ID 或可直接操作現有 Production 的指令。

新版寬限資料可能不相容舊程式。回退前必須暫停新開房、讓玩家安全結束、確認房間及待處理通知清空、驗證資料相容，再成對回復；Worker 回滾不回復 DO 資料。不能清配額或刪資料來通過驗收。

正式公開後維持服務，不因本次文件更新停止玩家或重新部署。後續原始碼上傳／協作不等同發布授權；GitHub main、隊友網站及其他服務須保持獨立。[部署說明](正式多人上線準備.md) 列環境與安全前提。
