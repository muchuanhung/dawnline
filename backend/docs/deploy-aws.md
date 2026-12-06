# 部署到 AWS：單台 EC2（Nginx + Docker：API + MySQL）

> **現況（2026-10-27）**：已上線。API 在 `https://dawnline-api.message-board.bid`，跑在東京區（`ap-northeast-1`）一台 EC2 上，與留言板共用同一台機器與 Nginx。2026-10-17 起經 Vercel rewrite 對外服務（GPX 上傳 PR #56），2026-10-19 起資料庫從 RDS 改成同機的 MySQL 容器，RDS 已刪除。repo 內沒有 IaC，以下是實際設定的紀錄與重建步驟。
>
> **主機連不到 github.com**：主機只能走 IPv6 對外，github.com 不支援 IPv6，所以主機上的 `~/dawnline` 不能 `git pull`。`raw.githubusercontent.com` 走 IPv6 連得到，本文件要在主機上用 repo 檔案的步驟，都改成用 `curl -6` 下載單一檔案（12/6 實測可用）。
>
> **2026-12-06 起**：主機換成 Spot 執行個體 `dawnline-spot`，沒有公有 IPv4，對外改走 Cloudflare Tunnel，主機對外連線走 IPv6。切換步驟與實際紀錄在 [`deploy-spot-ipv6.md`](deploy-spot-ipv6.md)。本文件的架構、第 1、9、10、11、12 節已更新；第 4 節（Let's Encrypt）只在退回 Elastic IP 架構時用得到。

## 架構

```
瀏覽器 ──HTTPS──> Vercel（Next.js，dawnline-tw.vercel.app）
                    │  next.config.js rewrites：/api/v1/* → BACKEND_API_URL
                    │  （rc_session 因此是 Vercel 網域上的同站 cookie）
                    ▼ HTTPS（dawnline-api.message-board.bid，Cloudflare 終止 TLS）
               Cloudflare ──Tunnel（主機主動連出，IPv6）──┐
                                                          ▼
   EC2 Spot（Ubuntu，ap-northeast-1，沒有公有 IPv4，Security Group 沒有 inbound）
   ├─ cloudflared ──> Nginx 127.0.0.1:8080 ──> 127.0.0.1:8001
   │                    └─ velorder-api 容器（uvicorn :8000，--proxy-headers）
   │                          │ docker network "dawnline"（IPv6 開啟）
   │                          ▼
   │                    dawnline-mysql 容器（MySQL 8.4，不對外開 port）
   └─ dawnline-ipv4-egress：對外 IPv4 立即 REJECT，程式改走 IPv6

瀏覽器 ──HTTPS（presigned POST / GET，s3.dualstack 網域）──> S3 dawnline-gpx（私有）
EC2 instance role ──IPv6 dual-stack──> S3（GPX 讀寫刪、每日 DB 備份）、ECR（拉映像）、SSM
                  └──> S3 dawnline-gpx-osaka（ap-northeast-3，每日異地備份：DB 備份＋users/）

GitHub Actions ──OIDC──> IAM role dawnline-gha-deploy
   ├─ build 映像 → ECR dawnline-api:<commit SHA>
   ├─ SSM Run Command → EC2 執行 deploy.sh（換容器、健康檢查、失敗回滾）
   └─ 每 15 分鐘監控：/health、憑證、主機資源、備份新鮮度 → ALERT_WEBHOOK_URL
```

- **不用 ALB**：成本考量。TLS 由 Cloudflare 終止（免費），Tunnel 讓主機不必開任何 inbound port。
- 8000、8001、3306 都不對外；主機沒有公有 IPv4，也沒有 inbound 規則，維護一律用 SSM Session Manager。
- Nginx 設定檔在 repo 的 [`backend/deploy/nginx.conf`](../deploy/nginx.conf)，主機上的位置是 `/etc/nginx/conf.d/dawnline-api.conf`。兩邊不一致時以主機為準，再把 repo 補回來。

## 1. EC2 與 Security Group

| 項目 | 設定 |
| --- | --- |
| 區域 | `ap-northeast-1`（東京） |
| OS | Ubuntu（帳號 `ubuntu`；Session Manager 登入後 `sudo su - ubuntu`） |
| 規格 | t3.micro（1 GB）＋1 GB swap，**Spot**：Request type Persistent、中斷時 Stop |
| IP | 沒有公有 IPv4；subnet 有 IPv6 /64，主機自動取得 IPv6。DNS `dawnline-api.message-board.bid` 是 Cloudflare 上指向 Tunnel 的 CNAME |
| IAM role | `dawnline-ec2-role`：`AmazonSSMManagedInstanceCore` + `AmazonEC2ContainerRegistryReadOnly` + inline policy `dawnline-gpx-s3`、`dawnline-osaka-backup`（見第 5 節） |
| Metadata | hop limit **2**（容器內才拿得到 role 憑證） |

Security Group `dawnline-tunnel`：**沒有任何 inbound 規則**；outbound `0.0.0.0/0` 與 `::/0` 全開。外部流量經 Cloudflare Tunnel 進來，管理經 SSM，兩者都是主機主動連出。

**8000、8001、3306 不要加進 Security Group。** 退回 Elastic IP 架構時才需要重新開 80、443，步驟見第 4 節「12/6 之後退回 Elastic IP」。

## 2. MySQL 容器

```bash
# --ipv6：容器才能在沒有公有 IPv4 的主機上對外連線（deploy-spot-ipv6.md 階段 2）
sudo docker network create --ipv6 --subnet fd00:da:1::/64 dawnline

sudo mkdir -p /opt/velorder/mysql
sudo tee /opt/velorder/mysql/low-mem.cnf >/dev/null <<'EOF'
[mysqld]
character-set-server=utf8mb4
collation-server=utf8mb4_0900_ai_ci
default-time-zone=+00:00
innodb_buffer_pool_size=128M
performance_schema=OFF
max_connections=30
EOF

# /opt/velorder/mysql.env（chmod 600，不進 git）
#   MYSQL_ROOT_PASSWORD=...  MYSQL_DATABASE=velorder  MYSQL_USER=velorder  MYSQL_PASSWORD=...

sudo docker run -d --name dawnline-mysql --restart unless-stopped \
  --stop-timeout 60 \
  --network dawnline \
  --env-file /opt/velorder/mysql.env \
  -v dawnline-mysql-data:/var/lib/mysql \
  -v /opt/velorder/mysql/low-mem.cnf:/etc/mysql/conf.d/low-mem.cnf:ro \
  mysql:8.4
```

- 前三行設定與 `backend/docker-compose.yml` 本機開發一致；`time_zone` 為 UTC，與應用端 naive UTC 一致（`app/core/db.py` 連線時也會送 `SET time_zone = '+00:00'`）。
- 不加 `-p`：3306 只在 `dawnline` network 內可見。
- 資料在 named volume `dawnline-mysql-data`，重建容器資料仍在。
- `--stop-timeout 60`：關機時給 MySQL 60 秒正常關閉（Docker 預設 10 秒就強制結束）。Spot 被收回時只有 2 分鐘預告，這段時間要夠 MySQL 寫完。

## 3. API 容器

`/opt/velorder/api.env`（chmod 600，不進 git）：

| 變數 | 正式環境值 | 備註 |
| --- | --- | --- |
| `DATABASE_URL` | `mysql+pymysql://velorder:<密碼>@dawnline-mysql:3306/velorder?charset=utf8mb4` | 主機寫容器名稱，不能寫 `127.0.0.1` |
| `FIREBASE_PROJECT_ID` | Firebase 專案 ID | 只驗 ID token，不需要服務帳號金鑰 |
| `SESSION_COOKIE_SECURE` | `true` | **必須**是 true，前面一定要有 HTTPS（第 4 節） |
| `SESSION_TTL_DAYS` | `7` | |
| `S3_BUCKET` | `dawnline-gpx` | |
| `S3_REGION` | `ap-northeast-1` | |
| `GPX_MAX_BYTES` | `5242880` | 每檔 5 MB |
| `GPX_MAX_ROUTES_PER_USER` | `10` | |
| `ADMIN_FIREBASE_UIDS` | 你的 Firebase UID | 逗號分隔；可在網站上新增／下架公開路線（§7a） |
| `API_DOCS_ENABLED` | 不設（預設 `false`） | `/docs`、`/openapi.json` 正式站關閉；本機開發要看 API 文件時設 `true` |

不要放 `AWS_ACCESS_KEY_ID`：有的話 boto3 會改用那把 key，不走 instance role。

平常由 GitHub Actions 部署（第 8 節）：main 的 Backend CI 通過後自動 build、推 ECR，再經 SSM 在 EC2 執行 [`backend/deploy/deploy.sh`](../deploy/deploy.sh)。容器參數與下面相同。

GitHub Actions 不能用時的手動備援：在自己的電腦 build、推到 ECR，再到主機上執行 `deploy.sh`。主機抓不到原始碼，不能在主機上 build。

自己的電腦（要有 Docker，AWS CLI 用自己的帳號登入，權限要能推 ECR `dawnline-api`）：

```bash
cd dawnline && git checkout main && git pull
SHA=$(git rev-parse HEAD)
REG=<帳號 ID>.dkr.ecr.ap-northeast-1.amazonaws.com
aws ecr get-login-password --region ap-northeast-1 | docker login -u AWS --password-stdin $REG
docker build --platform linux/amd64 -t $REG/dawnline-api:$SHA backend   # 主機是 t3（x86）
docker push $REG/dawnline-api:$SHA
echo $SHA
```

Actions 正常、只是想部署這個映像時，到 Actions → Backend deploy → Run workflow，`image_tag` 填上面的 SHA。Actions 也不能用時，Session Manager 登入主機（先 `sudo su - ubuntu`）：

```bash
curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/main/backend/deploy/deploy.sh -o /tmp/deploy.sh
sudo IMAGE=<帳號 ID>.dkr.ecr.ap-northeast-1.amazonaws.com/dawnline-api:<SHA> bash /tmp/deploy.sh
curl -s http://127.0.0.1:8001/health   # {"status":"ok","database":"ok"}
```

`deploy.sh` 會經 ECR dual-stack 拉映像、換容器、打 `/health`，失敗就換回舊映像。

- 只綁 `127.0.0.1:8001`，外部只能經 Nginx 進來。
- 容器 CMD 先跑 `alembic upgrade head`，成功才啟動 uvicorn；失敗容器直接退出，`sudo docker logs velorder-api` 看原因。
- 回滾：Actions → Backend deploy → Run workflow，`image_tag` 填上一版 commit SHA（ECR 保留最近 10 版，主機保留最近 3 版）。
- 新映像不健康時 deploy.sh 會自動換回舊映像，但新映像已跑過的 migration 不會退回，所以 migration 要維持「只加不刪」，舊程式碼才能在新 schema 上跑。
- 部署後對外 `/health` 連續 5 次（約 30 秒）失敗時，workflow 會再跑一次 deploy.sh 換回部署前的映像（deploy.sh 印出的 `previous image`，只接受 `dawnline-api:<40 碼 SHA>`），再檢查對外 `/health`，然後仍把這次部署標紅並推 Discord。只回滾一次。回滾結果有四種：
  - `rolled-back`：回滾後恢復，問題在新映像。
  - `rolled-back-still-failing`：回滾後仍失敗，問題多半在 Cloudflare Tunnel、Nginx、DNS 或網路，換映像沒有用，要看主機（`systemctl status cloudflared nginx`）。
  - `rollback-deploy-failed`：舊映像也起不來，要人工處理。
  - 未觸發：沒有可回滾的上一版（第一次部署、上一版是舊的本機映像，或重新部署同一版）。
  `/health` 在資料庫連不上時回 503，主機內的健康檢查本來就會抓到並自動回滾；這一步補的是「主機內正常、經 Nginx 對外不正常」的情況。
- 驗證自動回滾：Actions → Backend deploy → Run workflow，`image_tag` 填一個和線上不同的舊 SHA，勾選 `simulate_smoke_failure`。預期：先部署該舊版、對外檢查模擬失敗、回滾到原本的版本、`/health` 恢復、workflow 標紅、Discord 收到「自動回滾：rolled-back」。

## 4. Nginx 與 HTTPS（Let's Encrypt）

> 2026-12-06 起 TLS 由 Cloudflare 終止，Nginx 只聽 `127.0.0.1:8080`，這一節只在退回 Elastic IP 架構時用得到。主機沒有直接安裝 certbot，下面的指令都是用 `certbot/certbot` 容器執行。
>
> repo 的 `nginx.conf` 從 #110 起沒有 80／443 server block；主機照 `deploy-spot-ipv6.md` 3-5 套用後，`/etc/cron.weekly/dawnline-certbot` 也會刪除。退回時取回 `c01c587`（#109 合併時）的 `nginx.conf`，它同時有 80／443 與 Tunnel 入口。主機連不到 github.com，要用 `curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/c01c587658b6519230ededd9e14f6473dd41aa60/backend/deploy/nginx.conf` 下載，步驟見本節最後的「12/6 之後退回 Elastic IP」。

### 第一次申請憑證

憑證還不存在時，`nginx -t` 會因為找不到 `fullchain.pem` 失敗，所以先只放 80 的 server 區塊（`c01c587` 版 `nginx.conf` 的 port 80 那段），申請完再放完整檔案：

```bash
sudo mkdir -p /var/www/certbot
# 先放只有 port 80 server 區塊的版本，reload 後：
sudo docker run --rm \
  -v /etc/letsencrypt:/etc/letsencrypt \
  -v /var/www/certbot:/var/www/certbot \
  certbot/certbot certonly --webroot -w /var/www/certbot \
  -d dawnline-api.message-board.bid \
  --email <聯絡信箱> --agree-tos --no-eff-email -n

curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/c01c587658b6519230ededd9e14f6473dd41aa60/backend/deploy/nginx.conf | sudo tee /etc/nginx/conf.d/dawnline-api.conf >/dev/null
sudo nginx -t && sudo systemctl reload nginx
```

### 自動續期

Let's Encrypt 憑證 90 天到期；certbot 只會在剩不到 30 天時真的續期，所以每週跑一次即可：

```bash
sudo tee /etc/cron.weekly/dawnline-certbot >/dev/null <<'EOF'
#!/bin/sh
docker run --rm -v /etc/letsencrypt:/etc/letsencrypt -v /var/www/certbot:/var/www/certbot \
  certbot/certbot renew --webroot -w /var/www/certbot -q && systemctl reload nginx
EOF
sudo chmod +x /etc/cron.weekly/dawnline-certbot

# 不真的續期，只確認流程可行
sudo docker run --rm -v /etc/letsencrypt:/etc/letsencrypt -v /var/www/certbot:/var/www/certbot \
  certbot/certbot renew --webroot -w /var/www/certbot --dry-run
```

### 私鑰保管

憑證私鑰只在主機的 `/etc/letsencrypt`，不進 repo，也不進任何備份（每日備份只有 mysqldump 與 S3 上的 `users/`）。檢查方式（萬用字元要在 root 的 shell 裡展開，因為 `ubuntu` 讀不到 archive 目錄）：

```bash
sudo sh -c 'ls -l /etc/letsencrypt/archive/*/privkey*.pem; stat -c "%a %U %n" /etc/letsencrypt/archive /etc/letsencrypt/live'
cd ~/dawnline && git ls-files | grep -iE 'privkey|\.pem$' ; echo "exit=$?"
```

2026-11-07 檢查結果：`privkey1.pem` 是 `-rw------- root root`；`archive`、`live` 都是 `700 root`；repo 內沒有私鑰或 `.pem` 檔（`exit=1`）。

### 12/6 之後退回 Elastic IP

舊主機已終止、原本的 Elastic IP 已釋放，退回要重新建立這些資源。照順序做：

1. EC2 → Elastic IPs → Allocate，Associate 到 `dawnline-spot`。
2. Security Group `dawnline-tunnel` 加 inbound：TCP 80、443，來源 `0.0.0.0/0`。
3. Cloudflare DNS：刪掉 `dawnline-api` 指向 Tunnel 的 CNAME，建一筆 A 記錄指向新的 Elastic IP，設成 **DNS only**（灰雲）。等 `dig +short dawnline-api.message-board.bid` 回新 IP。
4. 只放 port 80 的 server 區塊，續期（或申請）憑證：

   ```bash
   sudo cp /etc/nginx/conf.d/dawnline-api.conf ~/dawnline-api.conf.tunnel
   { curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/main/backend/deploy/nginx.conf; curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/c01c587658b6519230ededd9e14f6473dd41aa60/backend/deploy/nginx.conf \
       | awk '/^# Port 80/{f=1} f{print} f&&/^}/{exit}'; } | sudo tee /etc/nginx/conf.d/dawnline-api.conf >/dev/null
   sudo nginx -t && sudo systemctl reload nginx
   sudo mkdir -p /var/www/certbot
   sudo docker run --rm -v /etc/letsencrypt:/etc/letsencrypt -v /var/www/certbot:/var/www/certbot \
     certbot/certbot renew --webroot -w /var/www/certbot --force-renewal
   ```

   `/etc/letsencrypt` 是從 AMI 帶過來的，憑證可能已經過期；`nginx -t` 不檢查有效期，所以一定要先續期。整台重建、沒有舊憑證時，把 `renew … --force-renewal` 換成上面「第一次申請憑證」的 `certonly` 指令。
5. 放完整設定，並照「自動續期」重建 cron：

   ```bash
   curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/c01c587658b6519230ededd9e14f6473dd41aa60/backend/deploy/nginx.conf | sudo tee /etc/nginx/conf.d/dawnline-api.conf >/dev/null
   sudo nginx -t && sudo systemctl reload nginx
   curl -si https://dawnline-api.message-board.bid/health | head -1   # 從自己的電腦跑，要 HTTP/2 200
   ```
6. 確認直連正常後，`sudo systemctl disable --now cloudflared`，主機的 `dawnline-ipv4-egress` 也要停掉（`sudo systemctl disable --now dawnline-ipv4-egress`），讓主機恢復用 IPv4 對外。

### 為什麼 HTTPS 是必要條件

- `rc_session` 設了 `Secure`（`SESSION_COOKIE_SECURE=true`），只在 HTTPS 下送出。
- Vercel rewrite 打的是 `https://` 的 `BACKEND_API_URL`；uvicorn 開 `--proxy-headers`，靠 Nginx 送的 `X-Forwarded-Proto: https` 知道原始請求是 HTTPS。
- S3 presigned URL 一律是 HTTPS，頁面也是 HTTPS，不會有混合內容問題。
- 443 回應帶 `Strict-Transport-Security`，瀏覽器之後不會再走 HTTP。

## 5. S3 與 IAM

Bucket `dawnline-gpx`（`ap-northeast-1`）：Block Public Access 四項全開、ACL 停用（Bucket owner enforced）、SSE-S3。物件 key：

- `users/{user_id}/routes/{route_id}.gpx`：使用者上傳的 GPX
- `users/{user_id}/avatar/{upload_id}.jpg`：自訂頭像
- `tmp-uploads/{user_id}/{upload_id}.gpx|jpg`：presigned POST 的暫存區。瀏覽器先傳到這裡，API 驗證通過才寫到 `users/...` 並刪掉暫存檔；沒完成的上傳由 lifecycle rule `expire-tmp-uploads`（prefix `tmp-uploads/`）1 天後刪除，不會一直累積，也不在每日同步到大阪的 `users/` 裡
- `backups/velorder-YYYY-MM-DD.sql.gz`：每日 DB 備份，lifecycle rule `expire-backups` 30 天後刪除

CORS：

```json
[
  {
    "AllowedOrigins": ["https://dawnline-tw.vercel.app", "http://localhost:3000"],
    "AllowedMethods": ["POST", "GET"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }
]
```

要在 Vercel preview 網域測上傳時，把該網域加進 `AllowedOrigins`。

`dawnline-ec2-role` 的 inline policy `dawnline-gpx-s3`：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": [
        "arn:aws:s3:::dawnline-gpx/users/*",
        "arn:aws:s3:::dawnline-gpx/tmp-uploads/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::dawnline-gpx"
    },
    {
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::dawnline-gpx/backups/*"
    }
  ]
}
```

- `s3:PutObject` 給 presigned POST 用（URL 以 role 的身分簽名）；`tmp-uploads/*` 是上傳暫存區（2026-11-08 加入，review ① PR）。
- `s3:ListBucket` 讓檔案不存在時 HEAD 回 404 而不是 403，API 才能回「找不到這次上傳」。

### 異地備份 bucket（大阪）

Bucket `dawnline-gpx-osaka`（`ap-northeast-3`）：Block Public Access 四項全開、ACL 停用、SSE-S3、**不開版本控制**；lifecycle rule `expire-backups`（prefix `backups/`）30 天後刪除。不用 S3 跨區複製（CRR），因為 CRR 必須開版本控制，舊版本會一直累積費用；改由第 6 節的備份腳本每天複製。只備份資料，不做 EBS 跨區快照：主機可以照這份文件重建，救不回來的只有 MySQL 資料與使用者上傳的檔案。

`dawnline-ec2-role` 的 inline policy `dawnline-osaka-backup`：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": ["arn:aws:s3:::dawnline-gpx-osaka/backups/*", "arn:aws:s3:::dawnline-gpx-osaka/users/*"]
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::dawnline-gpx-osaka"
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::dawnline-gpx-osaka/backups/*"
    }
  ]
}
```

- 刻意不給大阪的 `s3:DeleteObject`：主機被入侵或腳本出錯時，也刪不掉異地那一份。
- `users/` 的同步要讀東京的 `users/*`，用的是上面 `dawnline-gpx-s3` 已有的 `GetObject` 與 `ListBucket`。

## 6. 每日 DB 備份

腳本在 repo 的 [`backend/deploy/mysql-backup.sh`](../deploy/mysql-backup.sh)：mysqldump 失敗、gzip 壞掉或缺少 `-- Dump completed` 結尾都會中止，不會上傳半截檔案。檢查通過後依序：

1. 上傳到東京 `dawnline-gpx/backups/`。
2. 同一個檔案上傳到大阪 `dawnline-gpx-osaka/backups/`。
3. `aws s3 sync` 把東京的 `users/`（GPX、頭像）複製到大阪的 `users/`，只複製新增或變更的檔案，S3 之間直接複製、不經過主機。

每一步都會寫一行 `journalctl -t dawnline-backup`。安裝或更新（檔名不能有 `.sh`，run-parts 會跳過有點的檔名）：

```bash
curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/main/backend/deploy/mysql-backup.sh -o /tmp/mysql-backup.sh
sudo install -m 755 /tmp/mysql-backup.sh /etc/cron.daily/dawnline-mysql-backup
sudo /etc/cron.daily/dawnline-mysql-backup && journalctl -t dawnline-backup -n 1   # 立刻跑一次
```

- 主機上的是手動安裝的副本，PR 合併不會自動更新：每次改了 `mysql-backup.sh`（例如改成 `--defaults-extra-file` 不再把密碼放命令列），都要在 EC2 重跑上面三行（下載、`install`、手動跑一次），並手動跑一次確認沒有 `Using a password on the command line` 警告、`journalctl` 有新的 uploaded 紀錄。
- cron.daily 由 `/etc/crontab` 每天 06:25（主機時區，Ubuntu 預設 UTC）觸發。
- 監控每 15 分鐘檢查最新備份是否在 26 小時內、大於 1 KB；每週一把最新備份還原到 GitHub Actions 裡的暫時 MySQL，確認 `alembic_version` 與各表筆數（第 9 節）。

- `users/` 同步不帶 `--delete`（EC2 role 沒有大阪的刪除權限）：使用者在東京刪掉的檔案，大阪那份會留著。要清掉時由本人在 console 手動刪。

還原（密碼一樣經暫時 option file 交給 `mysql`，不放命令列；含雙引號或換行的密碼會中止。東京整區出事時把 `dawnline-gpx` 換成 `dawnline-gpx-osaka`、region 換成 `ap-northeast-3`）：

```bash
sudo docker run --rm amazon/aws-cli s3 cp s3://dawnline-gpx/backups/velorder-<日期>.sql.gz - --region ap-northeast-1 \
  | gunzip | sudo docker exec -i dawnline-mysql sh -c '
    set -eu
    case "$MYSQL_PASSWORD" in *\"* | *"
"*) echo "MYSQL_PASSWORD contains a double quote or newline" >&2; exit 1 ;; esac
    umask 077; cnf=$(mktemp); trap "rm -f \"\$cnf\"" EXIT
    esc=$(printf "%s" "$MYSQL_PASSWORD" | sed "s/\\\\/\\\\\\\\/g")
    printf "[client]\nuser=velorder\npassword=\"%s\"\n" "$esc" >"$cnf"
    mysql --defaults-extra-file="$cnf" velorder'
```

`users/` 在新區域重建時，把大阪的 `users/` 整個 `aws s3 sync` 到新 bucket，並把 `api.env` 的 `S3_BUCKET`、`S3_REGION` 指到新 bucket。

## 7a. 公開路線匯入（T6）

> 日常新增、覆寫、下架單條公開路線，請直接在網站上操作：`/api/v1/admin/public-routes`，只有管理員可以用。
> 管理員名單是 `api.env` 的 `ADMIN_FIREBASE_UIDS`，用逗號分隔 Firebase UID；改完要重啟容器。
> 下面的腳本只用在第一次大量匯入，或網站無法使用時的備援。

公開路線（原 Firebase Storage `gpx/routes/`）存在同一張 `routes` 表（`visibility='public'`），
GPX 放在匯入者的 `users/{id}/routes/` 底下，所以 §5 的 instance role 權限不用改。檔名（去掉 `.gpx`）就是前端的路線 id。
前端只讀後端，沒有 Firebase 備援：T6 合併、部署完成後要馬上匯入，否則公開路線頁是空的。匯入並確認正式站正常後，Firebase Storage 的 `gpx/routes/` 可以刪除。

1. 從 Firebase Console → Storage → `gpx/routes/` 下載全部 GPX，放到本機資料夾（例如 `public-gpx/`），檔名不要改。
2. 用要掛名的帳號在網站登入一次（`users` 才有這筆），到 Firebase Console → Authentication 抄下 UID。
3. Session Manager 不能上傳檔案，先借 S3 中轉：AWS Console → S3 → `dawnline-gpx` → 上傳到 `users/import/public-gpx/`
   （GPX 直接放在這層，不要多一層資料夾；instance role 只能讀 `users/*`）。
4. 在 EC2 拉下來、放進 API 容器、匯入（先 `--dry-run` 看結果）：

```bash
mkdir -p ~/public-gpx
sudo docker run --rm -v ~/public-gpx:/out amazon/aws-cli s3 cp s3://dawnline-gpx/users/import/public-gpx/ /out --recursive --region ap-northeast-1
ls ~/public-gpx                                        # 要看到 .gpx 檔
sudo docker exec velorder-api rm -rf /tmp/public-gpx   # 目的地已存在時 docker cp 會多包一層
sudo docker cp ~/public-gpx velorder-api:/tmp/public-gpx
sudo docker exec velorder-api python -m app.scripts.import_public_routes /tmp/public-gpx --owner-uid <UID> --dry-run
sudo docker exec velorder-api python -m app.scripts.import_public_routes /tmp/public-gpx --owner-uid <UID>
curl -s https://dawnline-api.message-board.bid/api/v1/public-routes | head -c 400
```

5. 確認後刪掉 S3 的 `users/import/`。

輸出每行是 `created`／`updated`／`unchanged`＋slug；資料夾沒有 `.gpx`（副檔名不分大小寫，子資料夾不讀）時會報錯並結束，不會下架任何路線。之後新增或修改公開路線：把檔案放進同一個資料夾重跑即可；
加 `--prune` 會把資料夾裡沒有的公開路線下架（軟刪除、刪 S3 檔、清收藏）。
容器重建後 `/tmp/public-gpx` 會消失，資料已在 S3 與 MySQL，不影響服務。

## 7. Vercel

- 環境變數 `BACKEND_API_URL=https://dawnline-api.message-board.bid`（Production 與 Preview，不含結尾斜線）。
- rewrite 在 build 時讀這個變數，改了要 Redeploy 才生效。
- 前端一律經 Vercel 的 `/api/v1/*` 呼叫後端，不直接打 API 網域：`rc_session` 是 `SameSite=Lax`，跨站 fetch 不會帶上。

## 8. 自動部署：GitHub Actions + ECR + SSM

Workflow：[`.github/workflows/backend-deploy.yml`](../../.github/workflows/backend-deploy.yml)。GitHub 不存任何 AWS 長期金鑰，用 OIDC 換臨時憑證；EC2 不開新 port，也不需要 SSH，指令走 SSM。

以下在 AWS Console（東京區）做一次。`<ACCOUNT_ID>` 是右上角帳號 ID，`<INSTANCE_ID>` 是 EC2 的 `i-...`。

1. **確認 EC2 已接上 SSM**：Systems Manager → Fleet Manager，看得到這台且 Ping status 為 Online。看不到時在 EC2 上 `sudo snap services amazon-ssm-agent`，沒裝就 `sudo snap install amazon-ssm-agent --classic`。role 已有 `AmazonSSMManagedInstanceCore`。
2. **EC2 role 加 ECR 讀取**：IAM → Roles → `dawnline-ec2-role` → Add permissions → Attach `AmazonEC2ContainerRegistryReadOnly`。
3. **建 ECR repository**：ECR → Create repository，名稱 `dawnline-api`，Private，Tag immutability 關閉，加密 AES-256。建好後 Lifecycle policy → Create rule，填：Rule priority `1`、Image tag status **Any**、Match criteria **Image count**、Count `10`、Rule action **Expire**（只保留最新 10 版；設定內容同 [`backend/deploy/ecr-lifecycle.json`](../deploy/ecr-lifecycle.json)）。不要選 Days since image created，那會把超過天數的映像全部刪掉，連正在跑的那版也是。
4. **GitHub OIDC provider**：IAM → Identity providers → Add provider → OpenID Connect，URL `https://token.actions.githubusercontent.com`，Audience `sts.amazonaws.com`。
5. **部署用 role**：IAM → Roles → Create role → Custom trust policy，貼 [`backend/deploy/iam/gha-trust-policy.json`](../deploy/iam/gha-trust-policy.json)（換掉 `<ACCOUNT_ID>`），不加 managed policy，名稱 `dawnline-gha-deploy`。建好後 Add permissions → Create inline policy → JSON，貼 [`backend/deploy/iam/gha-deploy-policy.json`](../deploy/iam/gha-deploy-policy.json)（換掉 `<ACCOUNT_ID>`、`<INSTANCE_ID>`），名稱 `dawnline-gha-deploy`。再建第二條 inline policy，貼 [`backend/deploy/iam/gha-osaka-backup-policy.json`](../deploy/iam/gha-osaka-backup-policy.json)，名稱 `dawnline-gha-osaka-backup`（監控讀大阪備份用）。
6. **GitHub 設定**（repo → Settings）：
   - Environments：用既有的 `Production`（Vercel 建的；GitHub 環境名稱不分大小寫，workflow 寫 `production` 就是它），沒有就 New environment。Deployment branches and tags 選 Selected branches and tags，只加 `main`。
   - 下面的 Variables 與 Secret 都建在 **Repository** 層級（不是 Environment），因為監控 job 不走 environment。
   - Secrets and variables → Actions → Variables：`AWS_DEPLOY_ROLE_ARN`＝`arn:aws:iam::<ACCOUNT_ID>:role/dawnline-gha-deploy`、`EC2_INSTANCE_ID`＝`<INSTANCE_ID>`；EC2 是 Graviton（`t4g`）時再加 `EC2_PLATFORM`＝`linux/arm64`（預設 `linux/amd64`）。
   - Secrets：`ALERT_WEBHOOK_URL`，與 Vercel 同一個值（Discord webhook 加 `/slack` 結尾）。
7. **第一次部署**：Actions → Backend deploy → Run workflow（`image_tag` 留空）。成功後 `sudo docker ps` 會看到 `velorder-api` 的映像變成 `<ACCOUNT_ID>.dkr.ecr...dawnline-api:<SHA>`；舊的本機 `velorder-api:latest` 保留作手動回滾。

### 部署方式比較

T5 之前是在 EC2 上 `git pull` 後直接 build；T5 起改成 GitHub Actions build、推 ECR、EC2 只拉映像。

| | 在 EC2 上 build（T5 前） | GitHub Actions build → ECR → EC2 拉取（現在） |
| --- | --- | --- |
| 在哪裡 build | EC2 本機 | GitHub 的機器 |
| EC2 負擔 | build 時吃 CPU 與記憶體；EC2 只有 1 GB，還跑 MySQL 與另一個網站，可能被拖垮 | 只拉映像、啟動 |
| 一致性 | 依 EC2 當下環境 build | CI 測過的同一個 commit build 出的映像直接上線 |
| 退版 | 要在 EC2 自己保留舊映像 | ECR 保留最近 10 版（tag＝commit SHA），Run workflow 填舊 SHA 即可；不健康時 deploy.sh 自動換回舊容器 |
| 成本與複雜度 | 免費、簡單 | ECR 500 MB 免費額度內；要設 IAM role 與 GitHub OIDC |

選 ECR 的主要理由：EC2 只有 1 GB 記憶體，在上面 build 有風險；上線的也一定是 CI 測過的那個 commit。

流程：push main → Backend CI（pytest、ruff、MySQL 驗證）通過 → build（GHA cache）→ 推 `dawnline-api:<SHA>` → SSM 執行 deploy.sh（ECR 登入、pull、換容器、等 HEALTHCHECK healthy、清舊映像；不健康就換回舊映像並讓 workflow 失敗）→ 對外 HTTPS `/health` 煙霧測試。失敗會推一則告警。

## 9. 監控

Workflow：[`.github/workflows/backend-monitor.yml`](../../.github/workflows/backend-monitor.yml)，每 15 分鐘（公開 repo，Actions 分鐘數不計費；GitHub 排程尖峰時段可能延遲幾分鐘）。

| 檢查 | 失敗條件 |
| --- | --- |
| 對外 `/health` | 重試 3 次仍非 200 或 `database` 不是 ok |
| TLS 憑證 | 剩不到 14 天。量到的是 Cloudflare 的邊緣憑證，由 Cloudflare 自動續期；真的告警時查 Cloudflare → SSL/TLS → Edge Certificates |
| 主機（SSM 執行 [`host-check.sh`](../deploy/host-check.sh)） | 根目錄磁碟 ≥ 85%、可用記憶體＋swap < 100 MB、`velorder-api` 不是 healthy、`dawnline-mysql` 沒在跑、nginx 或 cloudflared 不是 active |
| 備份新鮮度 | 東京 `dawnline-gpx` 或大阪 `dawnline-gpx-osaka` 的 `backups/` 最新物件超過 26 小時或 ≤ 1 KB |
| 還原測試（每週一） | 大阪的最新備份還原失敗，或 `users` 是空的 |

告警只在狀態改變時送出（正常→異常、異常→恢復），送到 `ALERT_WEBHOOK_URL`，格式與前端 `lib/observability/report.ts` 相同（`{ text }`）。手動檢查：Actions → Backend monitor → Run workflow。

- repo 超過 60 天沒有任何 commit，GitHub 會自動停用排程 workflow，要到 Actions 頁面重新啟用。
- 選配（免費）：EC2 → 這台 → Actions → Monitor and troubleshoot → Manage CloudWatch alarms，對 `StatusCheckFailed_System` 建 Recover 動作，硬體故障時 AWS 會自動搬到新主機。Spot 執行個體能不能選 Recover 沒有確認過，建立 alarm 時選項是灰的就代表不支援；Spot 被收回後的自動開機不靠這個。

## 10. 驗證

自己的電腦（`/health` 只接受 GET，`curl -I` 送 HEAD 會得到 405，所以用 `-si`）：

```bash
curl -si https://dawnline-api.message-board.bid/health | head -12                            # HTTP/2 200，帶 strict-transport-security
curl -s https://dawnline-api.message-board.bid/health                                        # {"status":"ok","database":"ok"}
curl -s -o /dev/null -w '%{http_code}\n' https://dawnline-api.message-board.bid/api/v1/me    # 401（沒登入）
echo | openssl s_client -connect dawnline-api.message-board.bid:443 \
  -servername dawnline-api.message-board.bid 2>/dev/null | openssl x509 -noout -issuer -enddate   # Cloudflare 簽發的 CA、到期日
```

EC2 上：

```bash
sudo docker ps --format '{{.Names}} {{.Status}}'   # velorder-api (healthy)、dawnline-mysql Up
sudo nginx -t
free -m
```

線上網站（`https://dawnline-tw.vercel.app`）：登入 →「我的路線」→ 上傳 GPX → 清單出現距離與爬升 → 下載 → 刪除；刪除後 S3 `dawnline-gpx/users/...` 裡的檔案應該不見。

## 11. 費用告警（AWS Budgets）

Billing and Cost Management → Budgets：`dawnline-monthly`，Monthly cost budget，US$8（12/6 換成 Spot 後的實際月費約 US$6–7，從原本的 US$1 調高），實際花費達 85%、100% 與預測超過 100% 時寄信（前兩個 budget 免費）。大阪 bucket 的儲存與每日跨區複製量都很小，預估每月不到 NT$1。

## 12. 限流（Nginx `limit_req`）

設定在 [`nginx.conf`](../deploy/nginx.conf) 開頭與 `127.0.0.1:8080` 的 `server` 區塊。只用 Nginx，不改 FastAPI。

| zone | 套用路徑 | 每個使用者 | 用途 |
|---|---|---|---|
| `dawnline_auth` | `/api/v1/auth/session`（登入、登出） | 每分鐘 10 次，可瞬間多 10 次 | 擋大量換 session |
| `dawnline_upload` | `/api/v1/{routes,me/avatar,admin/public-routes}/uploads` | 每分鐘 30 次，可瞬間多 20 次 | 擋大量發 S3 presigned 上傳 |
| `dawnline_api` | 其他所有路徑 | 每秒 10 次，可瞬間多 50 次 | 一般防護 |
| `dawnline_cf_peer` | 全部 | 每個連到 Cloudflare 的 IP（`CF-Connecting-IP`）每秒 50 次，可瞬間多 100 次 | 偽造 `X-Forwarded-For` 時的上限 |

超過回 `429`，`error.log` 記一筆 `limiting requests`。

**為什麼不能直接用來源 IP**：所有請求都由主機上的 cloudflared 轉進來，Nginx 看到的 `$remote_addr` 一律是 `127.0.0.1`。使用者的 key 取 `X-Forwarded-For` 的第一個 IP，沒有這個標頭才用 `$remote_addr`。這個標頭可以偽造，所以再用 `dawnline_cf_peer` 依 `CF-Connecting-IP` 設一個總上限；Cloudflare 會覆寫這個標頭，Nginx 又只聽本機，所以它偽造不了。

**12/6 的檢查結果**：Tunnel 前後的 access log，`client=` 都是 Vercel 伺服器的 IP（`43.207.130.233`、`13.230.22.143`），`xff=` 沒有使用者 IP。Vercel rewrite 沒有把使用者 IP 帶到後端，所以三個依使用者計算的 zone 目前把所有人算成同一個來源。正式開啟前要先讓 Vercel 端轉發使用者 IP。

### 第一次套用：先 dry-run

repo 裡的設定是 `limit_req_dry_run on;`：**只記錄會被擋的請求，不真的擋**。

```bash
curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/main/backend/deploy/nginx.conf -o /tmp/dawnline-api.conf
sudo cp /etc/nginx/conf.d/dawnline-api.conf ~/dawnline-api.conf.bak
sudo cp /tmp/dawnline-api.conf /etc/nginx/conf.d/dawnline-api.conf
if sudo nginx -t && sudo systemctl reload nginx; then
  curl -s -H 'Host: dawnline-api.message-board.bid' http://127.0.0.1:8080/health
else
  sudo cp ~/dawnline-api.conf.bak /etc/nginx/conf.d/dawnline-api.conf && echo "已還原舊設定，nginx 沒有 reload"
fi
```

`nginx -t` 失敗時一定要還原：設定檔留著壞的版本，現在跑的 Nginx 不受影響，但 Spot 被收回、重開機時 Nginx 會起不來。

套用後到正式站正常操作一輪（登入、上傳、刪除、今日判讀），再檢查：

```bash
# 1) key 是不是真的使用者 IP：client= 應該是你自己的 IP，不是每筆都一樣
sudo tail -n 20 /var/log/nginx/dawnline-api.access.log

# 2) 正常使用有沒有撞到上限：應該是 0
sudo grep -c 'limiting requests, dry run' /var/log/nginx/error.log
```

- `client=` 每筆都一樣、或都是 Vercel 的 IP：Vercel 沒帶 `X-Forwarded-For`，先不要關 dry-run，回報給執行者調整。
- dry run 筆數不是 0：看 `by zone "..."` 是哪個 zone，回報給執行者放寬。

### 正式開啟

確認正常後，把主機上的 `limit_req_dry_run on;` 改成 `off`，並同步改 repo：

```bash
sudo sed -i 's/limit_req_dry_run   on;/limit_req_dry_run   off;/' /etc/nginx/conf.d/dawnline-api.conf
sudo nginx -t && sudo systemctl reload nginx
```

**退回**：改回 `on`（只記錄）再 reload，或把 `limit_req` 那幾行刪掉。不需要重啟容器。

## 常見問題

- **（退回 Elastic IP 架構時）certbot 失敗，提到 unauthorized 或 connection**：DNS 沒指到 Elastic IP，或 Security Group 沒對外開 80。
- **（退回 Elastic IP 架構時）`nginx -t` 說找不到 fullchain.pem**：憑證還沒申請成功就放了 443 的區塊，照第 4 節先只放 80。
- **`/health` 回 502 或 Cloudflare 錯誤頁 1033**：1033 代表 Tunnel 沒連上，看 `systemctl status cloudflared`；502 代表 Nginx 到不了 API，往下一條查。
- **502 Bad Gateway**：`velorder-api` 沒起來，`curl http://127.0.0.1:8001/health` 與 `sudo docker logs --tail 50 velorder-api`。
- **登入後立刻被登出**：`SESSION_COOKIE_SECURE=true` 但請求不是 HTTPS，或 `BACKEND_API_URL` 寫成 `http://`。
- **上傳時 CORS 錯誤**：S3 CORS 的 `AllowedOrigins` 沒有目前的網址。
- **上傳回 500，log 有 NoCredentialsError**：metadata hop limit 還是 1，或 `api.env` 放了 access key。
- **`/api/v1/...` 回 404**：Vercel 沒設 `BACKEND_API_URL`，或設了沒重新部署。
- **Backend deploy 在 configure-aws-credentials 失敗（Not authorized to perform sts:AssumeRoleWithWebIdentity）**：trust policy 的 `sub` 與實際不符。GitHub 的 sub 帶帳號與 repo 的數字 ID：部署 job 是 `repo:muchuanhung@61078091/dawnline@1098354055:environment:production`，監控是 `...:ref:refs/heads/main`。實際值看 CloudTrail（東京）Event history → `AssumeRoleWithWebIdentity` → `userIdentity.userName`。
- **錯誤是 The web identity token provided could not be validated**：IAM Identity providers 裡沒有 `token.actions.githubusercontent.com`（第 8 節步驟 4）。
- **SSM 回 InvalidInstanceId**：Fleet Manager 看不到這台（agent 沒跑，或 role 缺 `AmazonSSMManagedInstanceCore`），或 `EC2_INSTANCE_ID` 填錯。
- **deploy.sh 在 ECR 登入失敗**：`dawnline-ec2-role` 沒掛 `AmazonEC2ContainerRegistryReadOnly`，或 metadata hop limit 不是 2。
- **映像在 EC2 上 `exec format error`**：EC2 是 arm64（Graviton），要設 `EC2_PLATFORM=linux/arm64`。
