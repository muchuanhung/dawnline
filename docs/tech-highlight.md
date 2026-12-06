# D7 標準訓練以外的技術重點

> 依 main `b7f936d` 的程式碼整理，11/9 依 main `9ad8417` 補上「凍結前 review」一節。主推一項（離線 PWA 與「安全會過期」），備一項（地理運算），再來是凍結前怎麼用規則找自己的漏洞，最後列其他可以提的點。

## 主推：離線 PWA 與「安全會過期」

### 要解決的問題

騎車上山時常收不到訊號。路況判讀如果在離線時顯示一片空白，使用者在最需要的時候什麼都看不到；但如果直接顯示上一次的「安全」，又可能是一小時前的資料，雨早就下了。一般 CRUD 專案只要處理「有網路／沒網路」，這裡多了一層：**快取資料本身會變得不可信**。

### 做法

**1. Service Worker 依資源類型用不同快取策略**（`public/sw.js`）

| 資源 | 策略 | 理由 |
|---|---|---|
| `/_next/static/*` | cache-first，最多 300 筆 | 檔名含 hash，內容永遠不會變 |
| 首頁、登入頁、圖示 | 安裝時預快取，平常走網路，離線才回快取 | 離線也打得開 App 外殼 |
| `/routes` 頁、路線 GPX、沿線鏡頭、判讀 API | **network-first**，成功才寫入快照，最多 40 筆 | 有網路一定拿最新的；失敗才退回快照 |
| 私人路線頁與它用的 API | network-first，但存在**獨立的** `dawnline-private-v1` | 登出時整個 cache 刪掉，換人登入看不到上一位的路線 |

細節：

- 寫入快照時在回應加上 `x-dawnline-snapshot-at`（存檔時間）。原回應的 header 不能改，所以複製 body 重建 `Response`。
- 判讀的快取鍵**去掉 `from` 參數**：途中模式每 0.5 km 就換一次 `from`，不去掉會把 40 筆額度塞滿同一條路線。
- 錯誤回應不寫入，避免一次 500 蓋掉可用的舊快照。
- 先刪再寫，讓剛看過的路線排在最後，裁切時刪的是最久沒看的。
- 只快取看過的路線，不主動下載，不吃使用者流量。

**2. 「安全」會過期，「危險」不會**（`src/lib/routes/snapshot.ts`，純函式）

判讀超過 30 分鐘（`SNAPSHOT_MAX_AGE_MS`）時：

| 原判定 | 過期後 | 理由 |
|---|---|---|
| 安全 | **改為未判定**，顯示「離線資料過期，無法確認安全」 | 「30 分鐘前沒有示警」不等於「現在沒事」 |
| 注意、危險 | 保留等級，加註「離線資料可能已變化」 | 已知的危險比什麼都不顯示有用；危險變安全的代價遠小於安全變危險 |
| 未判定 | 不變，補上過期原因 | — |

這條規則同時套在兩種情境，用 `offline` 參數區分文案：

- **離線快照**：SW 回的快照，從 `x-dawnline-snapshot-at` 算年齡。
- **線上但太久沒更新**：頁面開著放在口袋、從背景切回來。`useRouteBriefing` 每 30 秒重算一次年齡，`visibilitychange` 回前景時立刻重抓；重抓期間保留畫面上的判讀，但照樣套過期規則。
- **伺服器渲染的頁面**（今日判讀、首頁精選路線，#98 補上）：伺服器先把「正常」與「過期」兩種版本都渲染好，用戶端的 `ExpiryGate`（`components/verdict/expiry-gate.tsx`）依 `isBriefingExpired(generatedAt, now)` 超過 30 分鐘就換成過期版本；回前景時判讀已超過 10 分鐘就 `router.refresh()` 重新判讀。

**3. 登出時清掉私人資料**（`src/contexts/AuthContext.tsx`）

登出時 `caches.delete("dawnline-private-v1")`。名稱在 `sw.js` 與 `snapshot.ts` 各寫一次，兩邊有註解互相提醒必須一致。

### 為什麼這不是標準訓練會碰到的

- 一般快取只問「新不新」，這裡要問「**這份資料過期後還能說什麼**」，而且答案依判定等級不同。
- 是產品鐵律「未判定 ≠ 安全」在離線情境的延伸：資料缺失、過期、超出預報時段一律回 unknown。
- 規則寫成純函式並有單元測試（`tests/unit/snapshot.spec.ts`），之後可以 1:1 移植到 Python。

### Demo 建議

1. 打開一條路線，等判讀出現「安全」。
2. DevTools → Network 切成 Offline，重新整理：畫面照樣出來，標示「N 分鐘前」。
3. DevTools → Application → Cache Storage 把快照的 `x-dawnline-snapshot-at` 改成 31 分鐘前（或直接等），重新整理：「安全」變成「離線資料過期，無法確認安全」，危險路段仍保留。

---

## 備選：地理運算（不靠付費地圖 API）

全部是前端純函式，沒有呼叫 Google Maps 等外部服務：

| 功能 | 程式 | 做法 |
|---|---|---|
| 路線經過哪些鄉鎮 | `lib/routes/geocode-districts.ts`、`lib/maps/taiwan-towns-topojson.ts` | 內建台灣鄉鎮 TopoJSON，沿軌跡每 0.5 km 取樣做 point-in-polygon（鄉鎮最窄處約 1 km，0.5 km 才不會漏掉短暫穿越的區），連續同區合併成一段 |
| 鏡頭、路況事件在路線第幾公里 | `lib/routes/recon-geo.ts` 的 `mapLatLonToKm` | 對 polyline **每一段**做垂足投影，取距離最小的；只看附近窗口在路線後段彎回來時會投錯里程 |
| 「你」在路線上的位置 | `recon-geo.ts` 的 `locateOnRoute` | GPS 精度超過 200 m 不換算，離路線超過 300 m 視為不在路線上；畫面顯示里程範圍而不是假精確的一個點 |
| 階梯狀海拔修正 | `lib/routes/elevation.ts` | 有些 GPX 只在海拔變化時才更新 `<ele>`，直接算坡度會出現 30% 以上的假陡坡；把連續等值的一段取中點當錨點，錨點之間線性內插 |
| 鏡頭清單地理索引 | `lib/geo/geohash.ts` | 同步時算 7 碼 geohash；目前讀取端用 bbox 篩選，geohash 留給資料量變大時的範圍查詢 |
| 雷達格點裁切 | `lib/cwb/radar.ts` | 9 MB 的全台格點只裁路線周圍、上色成透明 PNG，沿線 1 小時降雨量也從同一份格點取 |

---

## 凍結前 review：用產品鐵律找自己的漏洞

功能做完後（11/8），在凍結前把 main 的現況依模組分四輪 review，而不是逐一回頭看舊 PR（很多檔案後來又被改過）。每輪由 AI 列出可疑處，**我逐條判斷是不是真問題**，只修確認過的，一輪一個 PR；風格類建議只記錄不動。判讀那一輪的檢查標準就是產品鐵律：**任何資料缺失、過期、超出預報時段，都不能讓結果變成「安全」。**

| 輪次 | 範圍 | 找到並修正的真問題 | PR |
|---|---|---|---|
| ① 後端權限與資料 | session、私人路線、收藏、管理員、排序、頭像 | 核心權限沒有漏洞。修了：上傳先進暫存區 `tmp-uploads/`（1 天 lifecycle）驗證後才搬正式路徑；S3 檔案改在 DB commit 成功後才刪（避免 DB 回滾但檔案已刪）；完成上傳鎖使用者列防重複；session 剩不到一半效期才延長；API 文件預設關閉 | #95 |
| ② 判讀規則 | `briefing.ts`、`road-events.ts`、`recon-geo.ts`、雨量站 | **8 個可能把未判定誤判成安全的地方**：降雨機率／風速缺值被當成 0；風速預報只到 09:00 時，之後的路段拿現在的風速頂替；雷雨只看第一個時段（下午才有雷雨時，下午出發也判安全）；線狀坍方只取起點，終點在路線上卻對不到；不認得的路況類型當成不影響；已有示警時沒說哪些路段超出預報；沒有天氣現象文字仍降級；雨量站觀測超過 70 分鐘仍採用。合併前比對 preview 與正式站，未判定數量沒有明顯增加 | #96 |
| ③ 部署與維運 | 部署、備份、監控 workflow、IAM | OIDC 只信任 `production` environment（原本這個 repo 的任何 environment 都能換到部署權限）；SSM 腳本改用獨立暫存檔；監控被取消或逾時也算失敗、會告警；部署輸入先檢查是 40 碼 SHA 才進 shell | #97 |
| ④ 前端頁面與 hooks | 今日判讀、首頁、登入狀態、收藏、我的路線 | 今日判讀與首頁精選路線原本**不會過期**，補上 30 分鐘過期（見上一節）；換帳號時晚到的回應不會套到新帳號；登出先清伺服器 cookie；收藏讀取失敗會提示 | #98 |

每一項都補了回歸測試（`tests/unit/verdict-review.spec.ts` 等），單元測試 389 → 410、後端 pytest 47 → 98。

同一天另外做了三項唯讀檢查：

- **相依套件**：後端 `pip-audit` 沒有已知漏洞；前端 Next.js 16.1.6 有 18 個 high／critical 公告，升到 16.4.3（#99）。
- **金鑰**：掃過 main 全部 commit 歷史，沒有真正的金鑰進過 repo。
- **Lighthouse**：無障礙扣分的標籤對比與觸控範圍已修（#100），完整結果見 [lighthouse.md](lighthouse.md)。

人和 AI 的分工：AI 負責大範圍掃過程式碼、列出可疑處；**判斷是不是真問題、哪些不修**由我決定。例如第 ① 輪建議前端 session 加「剛登入」時間檢查，我判斷會讓回訪使用者被當成登出，留到凍結後再評估；外部健康檢查自動回滾、監控拆 IAM role 等也記錄下來不在凍結前動。

---

## 其他可以提的點

- **無金鑰部署**：GitHub Actions 用 OIDC 換 AWS 暫時憑證，推映像到 ECR，再用 SSM Run Command 在 EC2 上換容器，**部署不經過 SSH、repo 沒有任何 AWS 金鑰**（12/6 起主機沒有公有 IPv4、Security Group 沒有任何 inbound，手動維護也走 SSM Session Manager）；部署後打 `/health`，失敗自動換回舊容器（`backend/deploy/deploy.sh`、`.github/workflows/backend-deploy.yml`）。
- **備份會被驗證**：每日 mysqldump 上傳 S3，monitor 每 15 分鐘檢查最新備份是否在 26 小時內，每週把最新備份還原到暫時的 MySQL 跑一次（`backend-monitor.yml`）。沒有還原過的備份等於沒有備份。
- **排程與失敗告警**：Inngest 每 10 分鐘更新判讀輸入，`onFailure` 與失敗率門檻推 Discord；單一行政區失敗不吵人，整批失敗才告警（見 [D5](data-pipeline.md)）。
- **對外部 API 限流的防禦**：TDX 連續 6 次就 429，改成排程統一抓、縣市依序請求、間隔 500 ms、429 等 5 秒重試一次就停，使用者請求不直接打 TDX。
- **索引用數據說話**：灌 6 萬條路線的假資料，在 CI 用 optimizer hint 產生「沒有索引」的對照，查詢沒用上預期索引 CI 就轉紅（`backend/docs/db-tuning.md`）。
- **測試雙軌**：純函式單元測試（Playwright test runner，410 個案例，11/9）＋ Playwright E2E 跑桌機與手機兩種視窗；後端 pytest（98 個）＋ruff，CI 另跑真實 MySQL 8.4。
- **GPX 安全解析**：後端用 defusedxml 擋 XXE 與實體展開攻擊；S3 key 由後端推得、presigned POST 限檔案大小，前端無法指定路徑。
