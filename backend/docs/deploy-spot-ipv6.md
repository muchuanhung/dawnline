# 改用 Spot＋拿掉公有 IPv4（Cloudflare Tunnel）

> 2026-12-05 起草。目標：EC2 月費從約 NT$530 降到約 NT$200，服務照常常駐，接受 Spot 偶爾中斷幾分鐘。
> 架構與理由見 [D2 雲端系統架構](../../docs/cloud-architecture.md)，原本的建置步驟見 [`deploy-aws.md`](deploy-aws.md)。

## 結論

- **執行個體改成 Spot**（t3.micro，中斷時「停止」不終止，有容量時自動開回來），省下約 6–7 成的機器費用。
- **釋放 Elastic IP，主機不再有公有 IPv4**（每月約 NT$115）。對外改走 **Cloudflare Tunnel**：主機上的 `cloudflared` 主動連到 Cloudflare，不必開任何 inbound port，也不再需要 Let's Encrypt。
- 主機對外連線（ECR、S3、SSM、Docker Hub、Firebase）全部改走 **IPv6**。AWS 端改用 dual-stack 端點；這些端點也能走 IPv4，所以第一步的程式修改可以先在現有主機上線。
- 分三個階段，**前兩個階段都在現有主機上做，隨時可以退回**；第三階段才換機器、拿掉 IPv4。

| 項目 | 現在 | 之後 |
|---|---|---|
| t3.micro | 約 NT$320（隨需） | 約 NT$100–130（Spot，價格浮動） |
| EBS | 約 NT$90 | 約 NT$90 |
| Elastic IP／公有 IPv4 | 約 NT$115 | 0 |
| **合計** | **約 NT$530** | **約 NT$190–220** |

價格以東京區估算，實際以 Cost Explorer 為準。

## 架構變化

```mermaid
flowchart LR
    V["Vercel<br/>rewrite /api/v1/*"] -- HTTPS --> CF["Cloudflare<br/>（TLS 在這裡終止）"]
    CF -- "Tunnel（主機主動連出，IPv6）" --> CFD
    subgraph EC2["EC2 Spot（沒有公有 IPv4）"]
        CFD["cloudflared"] --> NG["Nginx 127.0.0.1:8080"]
        NG --> API["velorder-api 127.0.0.1:8001"]
        API --> DB[("dawnline-mysql")]
    end
    EC2 -- "IPv6 dual-stack" --> AWS["ECR／S3／SSM"]
```

## repo 裡的變更（這個 PR）

| 檔案 | 內容 | 在現有主機上的影響 |
|---|---|---|
| `backend/app/services/storage.py` | S3 client 改用 dual-stack 端點（原本寫死只有 IPv4 的 `s3.<region>.amazonaws.com`）；presigned URL 網域變成 `<bucket>.s3.dualstack.<region>.amazonaws.com` | 無，dual-stack 也能走 IPv4 |
| `backend/deploy/deploy.sh` | 經 ECR dual-stack 主機名（`<id>.dkr-ecr.<region>.on.aws`）登入與拉映像，再標回原本的名稱，workflow 的回滾不受影響 | 無，dual-stack 也能走 IPv4 |
| `backend/deploy/mysql-backup.sh` | aws-cli 容器加上 `AWS_USE_DUALSTACK_ENDPOINT=true` | 要手動重裝到 `/etc/cron.daily` 才生效（階段 0） |
| `backend/deploy/nginx.conf` | 新增 `127.0.0.1:8080` 的 Tunnel 入口（限流依 `CF-Connecting-IP`）；原本的 80／443 先保留 | 新增一個只聽本機的 listener |
| `backend/deploy/host-check.sh` | 裝了 cloudflared 之後，監控會一併檢查它 | 還沒裝就不檢查 |
| `backend/deploy/ipv4-egress.sh`＋`dawnline-ipv4-egress.service` | 讓對外 IPv4 連線立刻失敗（見下方說明） | 要手動啟用才生效 |
| `backend/docs/deploy-aws.md` §2 | MySQL 加 `--stop-timeout 60`；`dawnline` network 開 IPv6 | 重建容器時才生效 |

**為什麼需要 `ipv4-egress`：** 沒有公有 IPv4 時，連到外部 IPv4 的封包會被 VPC 直接丟掉，不會回錯誤，程式只能等到逾時。容器裡只有私有的 IPv6 位址（ULA），Python 查到 IPv4 和 IPv6 兩個位址時會**先試 IPv4**，每次對外連線都會卡住。這條規則讓 IPv4 立刻回「網路無法連線」，程式就會馬上改走 IPv6。IMDS（instance role 憑證）、VPC DNS、Docker 內網都在放行範圍內。

它還有另一個用途：**在現有主機上啟用它，就等於模擬「沒有 IPv4」的狀態**，不用換機器就能把每項功能測過一次；出問題時停掉服務就恢復原狀。

---

## 階段 0：前置條件

- [ ] `message-board.bid` 的 DNS 改由 Cloudflare 管理（Free 方案即可）。Tunnel 只能接 Cloudflare 上的網域。順序：
  1. Cloudflare 加入網域，檢查匯入的記錄：`dawnline-api` 和留言板的記錄值要和現在的 A 記錄相同，而且**都設成 DNS only（灰雲）**。匯入時預設可能是 Proxied，若 SSL 模式是 Flexible，Cloudflare 會用 HTTP 回源，被 Nginx 的 80 → 443 轉回來，形成轉址迴圈。
  2. 到網域註冊商把 nameserver 換成 Cloudflare 給的兩組，等 `dig NS message-board.bid` 回 Cloudflare。
  3. 確認 API 和留言板都正常，再進入階段 1。
- [ ] 主機 Docker 版本 ≥ 27（`docker version`），容器 IPv6 需要。
- [ ] SSM agent ≥ 3.3270.0（`snap list amazon-ssm-agent`），dual-stack 設定需要。
- [ ] 這個 PR merge 後：
  - Backend deploy 自動跑完，確認經 dual-stack 主機名拉映像沒問題。
  - 上傳一次 GPX：presigned URL 的網域變成 `s3.dualstack.ap-northeast-1.amazonaws.com`，確認瀏覽器上傳成功。
  - 主機上更新 repo 並重裝備份腳本（cron.daily 裡的是手動安裝的副本，merge 不會自動更新）：

    ```bash
    cd ~/dawnline && git pull
    sudo install -m 755 backend/deploy/mysql-backup.sh /etc/cron.daily/dawnline-mysql-backup
    sudo /etc/cron.daily/dawnline-mysql-backup && journalctl -t dawnline-backup -n 1
    ```
- [ ] `sudo certbot certificates` 記下 API 與留言板憑證的到期日。階段 1 之後 HTTP-01 驗證打不到這台主機，Let's Encrypt 不會再續期；**階段 1 到階段 3 要在憑證到期前做完**，否則階段 1 的退回方式會拿到過期憑證。

## 階段 1：在現有主機加上 Cloudflare Tunnel（不中斷服務）

**1-1. 更新 Nginx**

```bash
cd ~/dawnline && git pull
ss -ltn | grep -E ':(8080|8081) ' || echo "8080、8081 沒被占用"   # nginx -t 抓不到 port 衝突
sudo cp backend/deploy/nginx.conf /etc/nginx/conf.d/dawnline-api.conf
sudo nginx -t && sudo systemctl reload nginx
curl -s -H 'Host: dawnline-api.message-board.bid' http://127.0.0.1:8080/health
```

留言板的 Nginx 設定不在這個 repo。在它的 443 server block 裡加一行 `listen 127.0.0.1:8081;`，讓 Tunnel 也經過它的 Nginx（static、header、body size 設定照舊），不要讓 Tunnel 直接打 `127.0.0.1:8000`：

```bash
sudo nginx -t && sudo systemctl reload nginx
curl -sI -H 'Host: message-board.bid' http://127.0.0.1:8081/ | head -1
```

留言板的 443 block 若有 `return 301 https://…` 之類只看 scheme 的轉址，8081 進來的請求也會被轉走；遇到時改成另開一個 `server { listen 127.0.0.1:8081; … }`，內容照抄 443 block 的 location。

**1-2. 建立 Tunnel**

Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel（Cloudflared）→ 複製 Debian 的安裝指令，在主機上執行。

Public hostnames：

| Hostname | Service | 說明 |
|---|---|---|
| `dawnline-api.message-board.bid` | `http://127.0.0.1:8080` | 經 Nginx（限流、access log） |
| 留言板的網域 | `http://127.0.0.1:8081` | 經留言板自己的 Nginx 設定 |

原本的 A 記錄要先刪掉，Cloudflare 才能建立指向 Tunnel 的 CNAME。

**1-3. Cloudflare 設定**

- Security → Bots：**關閉 Bot Fight Mode**，或對 `dawnline-api` 加一條 WAF skip 規則。Vercel 伺服器端打 API 的請求可能被當成機器人擋下來。

**1-4. 驗證**

- [ ] `curl https://dawnline-api.message-board.bid/health` 回 `"database":"ok"`
- [ ] 網站登入、上傳 GPX、看私人路線（走 Vercel rewrite）
- [ ] 手動觸發 `backend-monitor.yml`，全部通過
- [ ] `tail /var/log/nginx/dawnline-api.access.log`：`client=` 是使用者 IP，`cf=` 是 Vercel 的 IP

**退回：** Cloudflare DNS 把 CNAME 改回 A 記錄，指向 Elastic IP（DNS only）。DNS 生效後跑 `sudo certbot renew --force-renewal`，Tunnel 期間沒續到的憑證這時補續。

## 階段 2：讓主機能只靠 IPv6 對外（仍在現有主機上）

**2-1. VPC 與執行個體開 IPv6**（主控台）

- VPC → Actions → Edit CIDRs → Add new IPv6 CIDR（Amazon-provided）。
- 主機所在的 subnet → Edit IPv6 CIDRs → 加一段 /64；開啟 Auto-assign IPv6。
- 該 subnet 的 route table 加上 `::/0 → igw-…`（原本的 Internet Gateway）。
- Security Group outbound 確認有 `All traffic ::/0`（預設的規則可能只有 `0.0.0.0/0`）。
- subnet 的 Network ACL 若是自訂的（不是 VPC 預設那個），inbound 和 outbound 都要加 `::/0` 的規則；預設 NACL 會自動加。
- EC2 → 這台 → Networking → Manage IP addresses → Assign new IPv6 address。

```bash
ip -6 addr show scope global          # 有 2406:da14:… 之類的位址
curl -6 -sI https://www.google.com | head -1
```

**2-2. Docker 開 IPv6**（會中斷約 5 分鐘）

`/etc/docker/daemon.json`（已有內容就合併進去）：

```json
{ "ipv6": true, "fixed-cidr-v6": "fd00:da:0::/64", "ip6tables": true }
```

```bash
sudo docker stop -t 60 velorder-api dawnline-mysql   # 給 MySQL 60 秒正常關閉，rm -f 會直接強制終止
sudo docker rm velorder-api dawnline-mysql          # 資料在 volume dawnline-mysql-data，不會掉
sudo systemctl restart docker
sudo docker network rm dawnline
sudo docker network create --ipv6 --subnet fd00:da:1::/64 dawnline
# MySQL：照 deploy-aws.md §2 的 docker run（已含 --stop-timeout 60）
```

再到 Actions 跑一次 Backend deploy 把 API 開回來，上傳一次 GPX 確認正常。

**確認主機的 IPv6 預設路由不會消失。** Docker 開 ip6tables 後會把 `net.ipv6.conf.all.forwarding` 設成 1；Linux 核心在 forwarding=1 時會忽略路由公告（RA），IPv6 預設路由在期限到了之後就會消失，主機會完全失聯。Ubuntu 的 systemd-networkd 自己處理 RA，多半不受影響，但要實際確認：

```bash
ip -6 route show default        # 要看到 proto ra，記下 expires 秒數
# 隔一到兩小時再跑一次：expires 有被刷新（數字變大）就沒問題
```

expires 一直往下掉、沒有刷新時，讓核心在 forwarding=1 時仍接受 RA（介面名稱照 `ip -6 route` 顯示的，通常是 `ens5`）：

```bash
echo 'net.ipv6.conf.ens5.accept_ra = 2' | sudo tee /etc/sysctl.d/60-ipv6-accept-ra.conf
sudo sysctl --system
```

**2-3. SSM agent 改用 dual-stack**

```bash
cd /etc/amazon/ssm
[ -f amazon-ssm-agent.json ] || sudo cp amazon-ssm-agent.json.template amazon-ssm-agent.json
sudo nano amazon-ssm-agent.json   # "Agent": { "Region": "ap-northeast-1", "UseDualStackEndpoint": true, ... }
sudo snap restart amazon-ssm-agent
```

- [ ] 手動觸發 `backend-monitor.yml`（經 SSM 跑 host-check）通過。

**2-4. cloudflared 改走 IPv6**

```bash
sudo systemctl edit --full cloudflared
# ExecStart=/usr/bin/cloudflared --edge-ip-version 6 --no-autoupdate tunnel run --token …
sudo systemctl daemon-reload && sudo systemctl restart cloudflared
```

- [ ] Cloudflare 的 Tunnel 頁面顯示 HEALTHY。

**2-5. 彩排：在現有主機上模擬「沒有 IPv4」**

```bash
sudo install -m 755 backend/deploy/ipv4-egress.sh /usr/local/sbin/dawnline-ipv4-egress
sudo cp backend/deploy/dawnline-ipv4-egress.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now dawnline-ipv4-egress
```

啟用後主機對外只剩 IPv6。逐項確認：

- [ ] 部署一個**新的 commit**（例如勾選這份手冊後 push）：主機要從 ECR 下載本機沒有的 layer，這段走 S3，同一個 SHA 重新部署測不到
- [ ] Actions → Backend monitor：全部通過（測 SSM Run Command）
- [ ] EC2 主控台 → Connect → **Session Manager** 開得起 shell（換機後只剩這條路登入，它走 ssmmessages，和 Run Command 不同）
- [ ] `sudo docker rmi amazon/aws-cli && sudo /etc/cron.daily/dawnline-mysql-backup`：重新從 Docker Hub 拉 aws-cli，東京、大阪的 `backups/` 都有新檔
- [ ] 網站登入（API 容器向 Google 驗 token）、上傳 GPX、刪除路線
- [ ] 留言板正常
- [ ] `sudo apt-get update`、`sudo snap refresh --list` 不報錯
- [ ] `sudo docker pull alpine:3.20 && sudo docker rmi alpine:3.20`（從 Docker Hub 下載本機沒有的映像）

**有任何一項失敗：** `sudo systemctl stop dawnline-ipv4-egress`，立刻恢復 IPv4。

- apt 失敗：EC2 區域鏡像可能沒有 IPv6，把 `/etc/apt/sources.list.d/ubuntu.sources` 的 `URIs` 改成 `http://archive.ubuntu.com/ubuntu/`。
- SSM 失敗：**停在這裡，不要進入階段 3**。沒有 SSM 就無法部署，也無法登入主機。
- 留言板失敗：查它對外呼叫了哪個只有 IPv4 的服務。

全部通過後，讓規則開著跑 1–2 天，確認每日備份、監控、部署都正常。

## 階段 3：換成 Spot、拿掉 IPv4（中斷約 15–20 分鐘）

**3-1. 停止舊主機的 Tunnel 並建立 AMI**

```bash
# 舊主機：停掉並停用 Tunnel，AMI 裡的 cloudflared 也會是停用狀態，
# 新機器開機時就不會和舊機器同時接流量（兩台的資料庫是分開的）
sudo systemctl disable --now cloudflared
sudo /etc/cron.daily/dawnline-mysql-backup
```

EC2 → 舊主機 → Actions → Image and templates → Create image（勾選重新開機）。

**3-2. 用 AMI 開 Spot**

| 設定 | 值 |
|---|---|
| AMI | 剛建立的 |
| 類型 | t3.micro（先到 Spot Instance Advisor 確認東京的中斷頻率） |
| Subnet | 同一個（已有 IPv6） |
| Auto-assign public IP | **Disable** |
| Auto-assign IPv6 IP | **Enable** |
| Security Group | 新建 `dawnline-tunnel`：**沒有任何 inbound**；outbound `0.0.0.0/0`、`::/0` 全開 |
| IAM instance profile | `dawnline-ec2-role` |
| Advanced → Purchasing option | Spot；Request type **Persistent**；Interruption behavior **Stop**；Maximum price 留空 |
| Advanced → Metadata response hop limit | **2** |

**3-3. 在新主機上啟動**

用 Session Manager 登入（EC2 → Connect → Session Manager；沒有 SSH 了）：

```bash
systemctl is-active nginx dawnline-ipv4-egress
sudo docker ps            # velorder-api healthy、dawnline-mysql running
free -m                   # swap 有出現
sudo systemctl enable --now cloudflared
```

- GitHub → Settings → Variables：`EC2_INSTANCE_ID` 改成新主機的 ID。
- [ ] Actions → Backend deploy、Backend monitor 都通過
- [ ] 網站登入、上傳 GPX

**3-4. 停止舊主機**

EC2 → 舊主機 → **Stop**（先不要 terminate，保留退回的可能）。不停的話，舊主機的每日備份會用舊資料覆蓋同名的備份檔。

**3-5. 觀察 1–2 天後收尾**

- [ ] 終止舊主機；**釋放 Elastic IP**（沒有釋放就照樣收費）
- [ ] AMI 保留一個月後 Deregister，並刪除它的快照
- [ ] repo：刪掉 `nginx.conf` 的 80／443 兩個 server block；主機刪掉 `/etc/cron.weekly/dawnline-certbot`
- [ ] 更新 `deploy-aws.md` §1、§4 與 `docs/cloud-architecture.md`（架構圖、Security Group、每條連線）
- [ ] AWS Budgets 改成 US$8

**退回（3-5 之前）：** 切換之後的寫入（新帳號、路線、session）只在新主機的 MySQL 裡，直接開回舊主機會遺失這些資料，S3 上也會留下沒有 DB 紀錄的 GPX。照這個順序把資料帶回去：

1. 新主機：`sudo systemctl disable --now cloudflared`（停止接流量），再跑 `sudo /etc/cron.daily/dawnline-mysql-backup`，把最新資料備份到 S3。
2. 舊主機：Start。開機後先 `sudo chmod -x /etc/cron.daily/dawnline-mysql-backup`，避免它在還原前用舊資料覆蓋今天的備份。
3. 舊主機：照 [`deploy-aws.md`](deploy-aws.md) 的「還原」步驟，把第 1 步的備份還原進 MySQL，再 `sudo chmod +x /etc/cron.daily/dawnline-mysql-backup`。
4. 舊主機：`sudo systemctl enable --now cloudflared`；`EC2_INSTANCE_ID` 改回去；新主機 Stop。Elastic IP 還在，DNS 不用動。

## Spot 中斷時會發生什麼

1. AWS 提前 2 分鐘通知，接著作業系統關機。Docker 給 MySQL 60 秒正常關閉。
2. 執行個體進入 stopped，EBS 保留，**不收機器費用**。
3. 有容量時 AWS 自動開機：Nginx、cloudflared、容器（`--restart unless-stopped`）都會自己起來。
4. `backend-monitor.yml` 每 15 分鐘檢查一次，斷線與恢復都會推 Discord。前端公開頁照常可看，已看過的路線有離線快照。

**長時間搶不到容量（例如超過半天）：**

1. EC2 → Spot Requests → 取消這個 request（執行個體維持 stopped）。
2. 對它的根磁碟建快照 → 從快照建 AMI。
3. 用這個 AMI 開一台 **On-Demand**（設定同 3-2，購買選項改成隨需），`EC2_INSTANCE_ID` 改成新的 ID。
4. 容量恢復後，再照 3-1 的方式換回 Spot。

## 已知限制

- **Cloudflare 成為新的依賴**：Cloudflare 出事時 API 也連不到。好處是 DDoS 防護和限流可以交給 Cloudflare 處理。
- **沒有 SSH**：維護改用 Session Manager，而它依賴 SSM agent 的 dual-stack 連線。SSM 出問題時，要用 EC2 Serial Console 或掛載磁碟到別台救援。
- Spot 價格會浮動，最高價留空代表上限是隨需價格，不會多付；但價格高的時候比較容易被收回。
