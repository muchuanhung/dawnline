# D2 雲端系統架構

> 依 `backend/docs/deploy-aws.md`、`backend/deploy/`、`.github/workflows/` 與 `next.config.js` 實際設定整理（T5b 異地備份完成後定稿，2026-11-07；11/9 依 main `c22ad2a` 補上 #95 上傳暫存區、#97 OIDC 限 production、#102 Nginx 限流）。
> 2026-12-06 主機換成 Spot、拿掉公有 IPv4、對外改走 Cloudflare Tunnel（#109，步驟與紀錄見 [`backend/docs/deploy-spot-ipv6.md`](../backend/docs/deploy-spot-ipv6.md)），本文件已同步更新。
> 重建步驟與每一條指令在 [`backend/docs/deploy-aws.md`](../backend/docs/deploy-aws.md)，這份只說明架構與理由。

## 結論

- **前端留在 Vercel**，**後端在 AWS 東京一台 EC2 Spot**：Cloudflare 終止 TLS，經 Tunnel 轉到主機上的 Nginx，FastAPI 與 MySQL 各跑一個 Docker 容器，GPX 與備份放 S3。
- 瀏覽器只連兩個地方：Vercel（頁面與 `/api/*`）和 S3（presigned 直傳 GPX）。FastAPI 由 Vercel rewrite `/api/v1/*` 轉過去，所以登入 cookie 是 Vercel 網域上的同站 cookie。
- **主機沒有公有 IPv4，也沒有任何 inbound port**：外部流量由主機上的 cloudflared 主動連到 Cloudflare 取回；主機對外連線（ECR、S3、SSM、Docker Hub）全走 IPv6 dual-stack 端點。8000、8001、3306 只綁 127.0.0.1 或 Docker 內網。
- **月費約 NT$170–220**：12/6 前是隨需 t3.micro＋Elastic IP，約 NT$530（見下方「費用」）。
- **資料每天異地備份到大阪**：DB 備份與使用者上傳的檔案，連東京整區出事都救得回來；機器本身不備份，照文件重建。
- 部署與監控全在 GitHub Actions：OIDC 換暫時憑證、SSM 下指令，**repo 與 Actions 都沒有長期 AWS 金鑰，也不需要 SSH**。

## 架構圖

```mermaid
flowchart LR
    U["使用者瀏覽器<br/>React + Service Worker"]

    subgraph Vercel["Vercel（東京 hnd1）"]
        N["Next.js 16<br/>頁面＋/api/* Route Handlers"]
        I["Inngest 函式<br/>/api/inngest"]
    end

    subgraph AWS["AWS ap-northeast-1（東京）"]
        subgraph EC2["EC2 Spot t3.micro Ubuntu（1 GB＋1 GB swap）<br/>沒有公有 IPv4、沒有 inbound"]
            CFD["cloudflared<br/>主動連出（IPv6）"]
            NG["Nginx 127.0.0.1:8080<br/>限流、access log"]
            API["velorder-api 容器<br/>FastAPI / uvicorn<br/>127.0.0.1:8001"]
            DB[("dawnline-mysql 容器<br/>MySQL 8.4<br/>不對外開 port")]
        end
        S3[("S3 dawnline-gpx（私有）<br/>users/…/routes/*.gpx<br/>users/…/avatar/*.jpg<br/>backups/*.sql.gz（30 天）")]
        ECR[("ECR dawnline-api<br/>映像 tag = commit SHA")]
        SSM["SSM Run Command"]
    end

    subgraph Osaka["AWS ap-northeast-3（大阪）"]
        S3DR[("S3 dawnline-gpx-osaka（私有）<br/>backups/*.sql.gz（30 天）<br/>users/ 每日同步")]
    end

    subgraph Google["Google Cloud"]
        FA["Firebase Auth"]
        FS[("Firestore asia-east1<br/>briefing-inputs、cctv")]
    end

    subgraph Ext["外部資料"]
        CWA["CWA 開放資料 API"]
        CWAS3["CWA 公開 S3（雷達）"]
        TDX["TDX 路況、CCTV"]
    end

    CF["Cloudflare<br/>TLS、DNS、Tunnel 入口"]
    GHA["GitHub Actions<br/>backend-ci / deploy / monitor"]
    DC["Discord 告警"]

    U -- "HTTPS" --> N
    U -- "HTTPS presigned POST/GET" --> S3
    U -- "Google 登入" --> FA
    N -- "rewrite /api/v1/* HTTPS" --> CF
    CFD -- "Tunnel（IPv6）" --> CF
    CF -. "請求經 Tunnel 送回" .-> CFD
    CFD --> NG
    NG --> API
    API -- "docker network dawnline" --> DB
    API -- "instance role" --> S3
    API -- "驗證 ID token" --> FA
    N --> FS
    I --> FS
    I --> CWA
    I --> TDX
    N --> CWAS3
    EC2 -- "cron.daily mysqldump" --> S3
    EC2 -- "同一份備份＋users/ 同步" --> S3DR
    GHA -- "OIDC → push" --> ECR
    GHA -- "OIDC → send-command" --> SSM
    SSM -- "deploy.sh：換容器、/health、失敗回滾" --> EC2
    EC2 -. "pull" .-> ECR
    GHA -- "每 15 分鐘監控" --> CF
    GHA --> DC
    N -- "ALERT_WEBHOOK_URL" --> DC
```

## 每條連線

| 從 → 到 | 協定／port | 認證 |
|---|---|---|
| 瀏覽器 → Vercel | HTTPS 443 | Next.js session cookie（Firebase，5 天）＋ FastAPI `rc_session`（HttpOnly） |
| 瀏覽器 → S3 | HTTPS 443 | presigned POST／GET，5 分鐘有效，限檔案大小，key 由後端決定；上傳先進暫存區 `tmp-uploads/`（1 天 lifecycle），驗證通過才搬到 `users/` |
| Vercel → Cloudflare | HTTPS 443（`dawnline-api.message-board.bid`） | 轉發使用者的 cookie；TLS 在 Cloudflare 終止 |
| cloudflared → Cloudflare | QUIC／HTTP2，主機主動連出，IPv6 | Tunnel token（只在主機的 systemd unit 裡，不進 repo） |
| cloudflared → Nginx | HTTP 127.0.0.1:8080 | 只在本機；Nginx 依 `CF-Connecting-IP` 做每來源限流，目前 dry-run（#102、#109） |
| Nginx → FastAPI | HTTP 127.0.0.1:8001 → 容器 :8000 | 只在本機，uvicorn `--proxy-headers` |
| FastAPI → MySQL | TCP 3306，Docker 內網 `dawnline` | 帳號密碼在 `/opt/velorder/api.env`（不進 repo） |
| FastAPI → S3 | HTTPS，dual-stack 端點（IPv6） | EC2 instance role（metadata hop limit 2，容器內才拿得到） |
| GitHub Actions → AWS | HTTPS | OIDC → IAM role `dawnline-gha-deploy`，只限本 repo 的 main 與 `production` environment（#97） |
| EC2 → ECR | HTTPS，`<id>.dkr-ecr.<region>.on.aws`（IPv6） | instance role `AmazonEC2ContainerRegistryReadOnly` |
| EC2 → SSM | HTTPS，dual-stack（`UseDualStackEndpoint`） | instance role `AmazonSSMManagedInstanceCore`；部署與 Session Manager 登入都走這條 |
| EC2 → S3 大阪 | HTTPS | instance role，只能寫入與讀取，**沒有刪除權限** |

## Security Group

`dawnline-tunnel`：**沒有任何 inbound 規則**，outbound 全開。外部請求經 Tunnel、管理經 SSM，都是主機主動連出，所以不需要開 80、443、22。

主機上另有 `dawnline-ipv4-egress`：對外 IPv4 一律回 ICMP unreachable。沒有公有 IPv4 時，VPC 會直接丟掉送往外部 IPv4 的封包，容器裡的 Python 會等到逾時；這條規則讓連線立刻失敗、改走 IPv6。

## 部署與監控

```mermaid
sequenceDiagram
    participant Dev as PR merge 到 main
    participant GHA as GitHub Actions
    participant ECR
    participant SSM
    participant EC2
    Dev->>GHA: backend/** 有變動
    GHA->>GHA: pytest＋ruff＋真實 MySQL 8.4 migration
    GHA->>ECR: OIDC 登入，push dawnline-api:<SHA>
    GHA->>SSM: send-command deploy.sh <SHA>
    SSM->>EC2: 換容器（啟動時先跑 alembic upgrade head）
    EC2->>EC2: 打 /health
    alt 健康檢查失敗
        EC2->>EC2: 換回上一個映像
        EC2-->>GHA: 失敗（Actions 轉紅）
    else 成功
        EC2-->>GHA: 成功
    end
```

| 工作 | 頻率 | 內容 |
|---|---|---|
| `backend-ci.yml` | 每個 PR | pytest、ruff、真實 MySQL 跑 migration 與 EXPLAIN 報告（T7） |
| `backend-deploy.yml` | merge 到 main | 如上圖；migration 只加不刪，回滾不必退 schema |
| `backend-monitor.yml` | 每 15 分鐘 | `/health`、Cloudflare 邊緣憑證剩不到 14 天、主機資源、東京與大阪的 `backups/` 超過 26 小時或小於 1 KB |
| `backend-monitor.yml` 還原測試 | 每週一 07:40 UTC | 把大阪的最新備份還原到暫時的 MySQL 驗證 |
| AWS Budgets | 每月 | 月預算 US$8（12/6 從 US$1 調高），達 85%、100% 或預測超過時寄信 |
| 前端 `ci.yml` | 每個 PR | `tsc --noEmit`＋單元測試；Vercel 另產生預覽網址 |

## 技術選擇的理由

| 決定 | 理由 | 放棄的選項 |
|---|---|---|
| 前端留 Vercel，後端搬 AWS | 前端已經穩定上線，Next.js 在 Vercel 零設定；課程重點是後端雲端架構 | 前端也搬 AWS（Amplify／CloudFront）：多花時間但報告沒有加分 |
| EC2 改用 Spot（12/6） | 同樣的 t3.micro 約隨需價的 3 成；資料靠每日備份、機器設定在 repo，偶爾被收回幾分鐘可以接受；中斷時設成 Stop，有容量會自動開回來 | 隨需＋1 年 Savings Plan：約 NT$380，不會被中斷但要綁約；Lightsail：約 NT$225，但不能掛 IAM instance role，S3／ECR 得改用長期金鑰 |
| 拿掉公有 IPv4，改用 Cloudflare Tunnel（12/6） | Elastic IP 每月約 NT$115；Tunnel 免費，主機不必開任何 inbound port，也省掉 Let's Encrypt 續期 | 保留 Elastic IP＋Let's Encrypt：多付 IPv4 費用，還要對全網路開 80、443 |
| 單台 EC2＋Docker，不用 ECS／ALB | 使用者少、預算有限；ALB 一個月的固定費用比 EC2 本身還貴 | ECS Fargate、ALB：架構漂亮但成本與設定量不成比例 |
| MySQL 跑在同一台 EC2 容器，不用 RDS | 10/19 估算 RDS micro 每月約 15–18 美元，是帳單最大一項；資料量小，每日備份＋每週還原測試補足可靠度 | RDS：自動備份、維運省事，但成本比 EC2 本身還高 |
| ~~Nginx＋Let's Encrypt 終止 TLS~~（12/6 改由 Cloudflare 終止） | 免費、自動續期，與同機另一個網站共用；換成 Tunnel 後不再需要 | ACM：只能掛在 ALB／CloudFront 上 |
| ECR＋SSM 部署 | 映像 tag 用 commit SHA，回滾就是換回上一個 tag；SSM 不需要開 SSH、不需要金鑰 | SSH＋`git pull`：要在 Actions 放私鑰，主機上還要能 build |
| 異地備份只備資料，由備份腳本每天複製到大阪 | S3 本身跨 3 個可用區，扛得住單一資料中心故障；再複製到大阪，連東京整區出事都救得回來。機器設定都在 repo 與文件裡，可以重建 | S3 跨區複製（CRR）：要開版本控制，舊版本累積費用；EBS 跨區快照：每月約 NT$30–60，救的是可以重建的東西 |
| 監控用 GitHub Actions 排程 | 不用另外付費或架服務，結果與部署紀錄在同一個地方 | CloudWatch Alarms：需要另外裝 agent 才看得到記憶體與磁碟 |
| 判讀輸入存 Firestore，使用者資料存 MySQL | 判讀管線跑在 Vercel，只活 15 分鐘、不需要關聯；路線、收藏需要權限、配額與外鍵（見 [D1](erd.md)、[D5](data-pipeline.md)） | 全部放 MySQL：Vercel 每次都要跨網路連到 EC2 |

## 費用

依東京區定價估算，1 美元 ≈ 32 台幣。換機前後的實際帳單見 [費用改善報告](cost-optimization.md)：正常運作時每天從 $0.51 降到 $0.14（約 NT$490 → 約 NT$135／月）。

| 項目 | 12/6 前 | 12/6 後 |
|---|---|---|
| EC2 t3.micro | 隨需，約 NT$320 | Spot，約 NT$100–130（價格浮動） |
| EBS（15 GiB gp3） | 約 NT$45 | 約 NT$45 |
| Elastic IP／公有 IPv4 | 約 NT$115 | 0（12/6 已釋放） |
| Cloudflare（DNS、Tunnel） | — | 0（Free 方案） |
| S3、ECR、大阪備份 | 數十元 | 數十元 |
| **合計** | **約 NT$530** | **約 NT$170–220** |

## 已知限制與未完成事項

- **單點**：EC2 掛掉時 API 停止；前端公開頁仍可看，已看過的路線有離線快照（見 [D7](tech-highlight.md)）。
- **Spot 會被收回**：AWS 提前 2 分鐘通知後關機（Docker 給 MySQL 60 秒正常關閉），有容量時自動開回；長時間搶不到容量時改開隨需執行個體（`deploy-spot-ipv6.md`「Spot 中斷時會發生什麼」）。
- **Cloudflare 是新的依賴**：Cloudflare 出事時 API 連不到。
- **沒有 SSH**：維護只能用 SSM Session Manager；SSM 出問題時要用 EC2 Serial Console，或把磁碟掛到別台救援。
- **主機連不到 github.com**：github.com 不支援 IPv6，主機上的 repo 不能 `git pull`，也不能在主機上 build。部署走 ECR 不受影響；更新主機上的單一設定檔要從 raw.githubusercontent.com 用 `curl -6` 下載；手動備援 build 改在自己的電腦做（`deploy-aws.md` 第 3 節）。
- **記憶體**：1 GB（實際可用 909 MB）＋1 GB swap 上同時跑 Nginx、另一個網站、API、MySQL。11/7 實測（`free -m`、`docker stats`）：記憶體已用 528 MB、可用 381 MB，swap 已用 576 MB；`velorder-api` 容器 152 MiB、`dawnline-mysql` 容器 41 MiB，其餘是 Nginx、另一個網站與系統。swap 長期用掉一半以上，是升級規格前最先會撞到的限制。
- **異地備份的範圍**：只有 MySQL 備份與 `users/`。東京整區出事時，要在別的區域照 `deploy-aws.md` 重建主機、重新接上 Tunnel，再從大阪還原；這段期間 API 停止。
- **刪除不會同步到大阪**：EC2 沒有大阪的刪除權限（防止誤刪或入侵時連異地一起刪掉），使用者在東京刪掉的檔案大阪會留著，要手動清。
- **Tunnel token**：只在主機的 cloudflared systemd unit 裡，不進 repo、不進備份；外流時到 Cloudflare 更換，再在主機上重新安裝服務。舊的 Let's Encrypt 私鑰仍在主機 `/etc/letsencrypt`，只供退回 Elastic IP 架構時使用。
- **限流仍是 dry-run，而且後端拿不到使用者 IP**：Nginx `limit_req` 已上線但只記錄不擋（#102）。12/6 檢查 access log，Tunnel 前後的 `client=` 都是 Vercel 伺服器的 IP（例如 `43.207.130.233`、`13.230.22.143`），`X-Forwarded-For` 也沒有使用者 IP，代表 Vercel rewrite 沒有把使用者 IP 帶到後端。依使用者 IP 的限流目前會把所有人算成同一個來源，正式開啟前要先讓 Vercel 端轉發使用者 IP。
- **留言板在新主機上連不到**：新主機沒有公有 IPv4，留言板沒有接上 Tunnel（課程練習作業，刻意不處理）。
- 沒有 IaC：所有設定以 `deploy-aws.md` 文字紀錄，主機與 repo 不一致時以主機為準再補回 repo。
