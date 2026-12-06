# 改用 Spot＋拿掉公有 IPv4（Cloudflare Tunnel）

> 2026-12-05 起草。目標：EC2 月費從約 NT$530 降到約 NT$200，服務照常常駐，接受 Spot 偶爾中斷幾分鐘。
>
> **進度（2026-12-06）**：階段 0–3-4 已完成。新主機 `dawnline-spot`（`i-012f9b0cb59501a2e`，Spot、沒有公有 IPv4）在 12/6 01:30 前後接手；舊主機 `taipei-day-trip`（`i-01fc24214a752b012`）已終止，Elastic IP 已釋放，Budgets 已改成 US$8。3-5 剩主機套用新版 `nginx.conf`、刪 certbot cron，以及 2027-01-06 刪除 AMI。實際執行時遇到的狀況整理在文末「實際執行紀錄」一節。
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

起草時 EBS 以 30 GiB 估算；實際硬碟是 15 GiB（約 NT$45），機器、硬碟兩項合計約 NT$145–175，加上 S3、ECR、大阪備份的數十元，切換後每月約 NT$170–220（明細見 `docs/cloud-architecture.md`「費用」）。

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
  - 主機上更新 repo 並重裝備份腳本（cron.daily 裡的是手動安裝的副本，merge 不會自動更新）。這時主機還有 IPv4，可以 `git pull`；階段 3 之後主機連不到 github.com，要改用 `deploy-aws.md` 第 6 節的 `curl -6` 版本：

    ```bash
    cd ~/dawnline && git pull
    sudo install -m 755 backend/deploy/mysql-backup.sh /etc/cron.daily/dawnline-mysql-backup
    sudo /etc/cron.daily/dawnline-mysql-backup && journalctl -t dawnline-backup -n 1
    ```
- [ ] 記下憑證到期日。主機沒有直接安裝 certbot，要用容器跑：`sudo docker run --rm -v /etc/letsencrypt:/etc/letsencrypt certbot/certbot certificates`。階段 1 之後 HTTP-01 驗證打不到這台主機，Let's Encrypt 不會再續期；**階段 1 到階段 3 要在憑證到期前做完**，否則階段 1 的退回方式會拿到過期憑證。

## 階段 1：在現有主機加上 Cloudflare Tunnel（不中斷服務）

**1-1. 更新 Nginx**（這時主機還有 IPv4，可以 `git pull`）

```bash
cd ~/dawnline && git pull
ss -ltn | grep -E ':(8080|8081) ' || echo "8080、8081 沒被占用"   # nginx -t 抓不到 port 衝突
sudo cp backend/deploy/nginx.conf /etc/nginx/conf.d/dawnline-api.conf
sudo nginx -t && sudo systemctl reload nginx
curl -s -H 'Host: dawnline-api.message-board.bid' http://127.0.0.1:8080/health
```

**留言板（選用，12/6 實際執行時跳過）：** 留言板的 Nginx 設定不在這個 repo。在它的 443 server block 裡加一行 `listen 127.0.0.1:8081;`，讓 Tunnel 也經過它的 Nginx（static、header、body size 設定照舊），不要讓 Tunnel 直接打 `127.0.0.1:8000`：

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
| 留言板的網域（選用） | `http://127.0.0.1:8081` | 經留言板自己的 Nginx 設定 |

原本的 A 記錄要先刪掉，Cloudflare 才能建立指向 Tunnel 的 CNAME。刪掉到路由建好之間 API 會斷線，兩步要接著做。

新版 Cloudflare 介面（Networks → Tunnels → 點 Tunnel → Routes → Add route → Published application）：**Path 留白**（這欄是路徑 regex），**Service URL 要寫完整的 `http://127.0.0.1:8080`**（沒有另外選協定的欄位）。

安裝指令裡的 token 等同 Tunnel 的密碼，不要貼進截圖或 repo；外流時到 Tunnel 的設定頁更換，再在主機上 `sudo cloudflared service uninstall`、用新 token 重跑 `service install`（中間 API 會斷線）。

**1-3. Cloudflare 設定**

- Security → Bots：**關閉 Bot Fight Mode**，或對 `dawnline-api` 加一條 WAF skip 規則。Vercel 伺服器端打 API 的請求可能被當成機器人擋下來。

**1-4. 驗證**

- [ ] `curl https://dawnline-api.message-board.bid/health` 回 `"database":"ok"`
- [ ] 網站登入、上傳 GPX、看私人路線（走 Vercel rewrite）
- [ ] 手動觸發 `backend-monitor.yml`，全部通過
- [ ] `tail /var/log/nginx/dawnline-api.access.log`：每行開頭是 `127.0.0.1`（來自 cloudflared）並帶 `cf=`，代表流量經 Tunnel 進來。`client=`、`cf=` 都會是 Vercel 的 IP，因為 Vercel rewrite 沒有轉發使用者 IP（見已知限制），這不算失敗

**退回：** Cloudflare DNS 把 CNAME 改回 A 記錄，指向 Elastic IP（DNS only）。DNS 生效後補續 Tunnel 期間沒續到的憑證：

```bash
sudo docker run --rm -v /etc/letsencrypt:/etc/letsencrypt -v /var/www/certbot:/var/www/certbot \
  certbot/certbot renew --webroot -w /var/www/certbot --force-renewal && sudo systemctl reload nginx
```

`--force-renewal` 每週有次數上限，只在退回時跑。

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
sudo mkdir -p /etc/amazon/ssm
sudo python3 - <<'PY'
import json, os
p = '/etc/amazon/ssm/amazon-ssm-agent.json'
for src in (p, p + '.template', '/snap/amazon-ssm-agent/current/amazon-ssm-agent.json.template'):
    if os.path.exists(src):
        break
d = json.load(open(src))
d.setdefault('Agent', {}).update(Region='ap-northeast-1', UseDualStackEndpoint=True)
json.dump(d, open(p, 'w'), indent=2)
print(d['Agent'])
PY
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
- [ ] 留言板正常（選用）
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

EC2 → 舊主機 → Actions → Image and templates → Create image（勾選重新開機）。15 GiB 的硬碟第一次建快照約 15–20 分鐘；AMI 還是 `pending` 時啟動會失敗（`AMI … is pending, and cannot be run`），等 AMIs 頁面變成 **Available** 再做 3-2。

**3-2. 用 AMI 開 Spot**

| 設定 | 值 |
|---|---|
| AMI | 剛建立的 |
| 類型 | t3.micro（先到 Spot Instance Advisor 確認東京的中斷頻率） |
| VPC／Subnet | 跟舊主機相同（舊主機 Networking 分頁查）。安全群組必須在同一個 VPC，否則頁面會出現「Security groups is invalid for the selected VPC」 |
| Auto-assign public IP | **Disable** |
| Auto-assign IPv6 IP | **Enable** |
| Security Group | 新建 `dawnline-tunnel`：**沒有任何 inbound**；outbound `0.0.0.0/0`、`::/0` 全開 |
| IAM instance profile | `dawnline-ec2-role` |
| Advanced → Purchasing option | Spot；Request type **Persistent**；Interruption behavior **Stop**；Maximum price 留空 |
| Advanced → Metadata response hop limit | **2** |

**3-3. 在新主機上啟動**

用 Session Manager 登入（EC2 → Connect → 選 **SSM Session Manager**；預設的 EC2 Instance Connect 需要 22 port，新主機沒有開）。登入後先單獨執行 `sudo su - ubuntu`，再貼下面的指令；和 `sudo su` 一起貼的話，後面幾行會被新開的 shell 吃掉：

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

- [x] 終止舊主機；**釋放 Elastic IP**（沒有釋放就照樣收費）
- [ ] AMI `dawnline-spot-20261206` 保留到 2027-01-06 後 Deregister，並勾選刪除快照（AMIs → Actions → Deregister AMI → Delete associated snapshots）
- [x] repo：刪掉 `nginx.conf` 的 80／443 兩個 server block（#110）
- [x] 主機：套用 #110 的 `nginx.conf`，並刪掉 `/etc/cron.weekly/dawnline-certbot`（12/6 完成）。主機連不到 github.com，`git pull` 會失敗，實際是從 raw.githubusercontent.com 下載：

  ```bash
  curl -6 -fsSL https://raw.githubusercontent.com/muchuanhung/dawnline/main/backend/deploy/nginx.conf -o /tmp/dawnline-api.conf
  sudo cp /etc/nginx/conf.d/dawnline-api.conf ~/dawnline-api.conf.bak
  sudo cp /tmp/dawnline-api.conf /etc/nginx/conf.d/dawnline-api.conf
  if sudo nginx -t && sudo systemctl reload nginx; then
    curl -s -H 'Host: dawnline-api.message-board.bid' http://127.0.0.1:8080/health && sudo rm -f /etc/cron.weekly/dawnline-certbot
  else
    sudo cp ~/dawnline-api.conf.bak /etc/nginx/conf.d/dawnline-api.conf && echo "已還原舊設定，nginx 沒有 reload"
  fi
  ```

  `nginx -t` 失敗時一定要還原：設定檔留著壞的版本，現在跑的 Nginx 不受影響，但 Spot 被收回、重開機時 Nginx 會起不來。
- [x] 更新 `deploy-aws.md` §1、§4、§12 與 `docs/cloud-architecture.md`（#110）
- [x] AWS Budgets 改成 US$8

**退回（3-5 之前，12/6 已不適用）：** 舊主機已終止、Elastic IP 已釋放，下面的步驟只留作紀錄；現在要退回 Elastic IP 架構，照 `deploy-aws.md` 第 4 節「12/6 之後退回 Elastic IP」。當時的步驟：切換之後的寫入（新帳號、路線、session）只在新主機的 MySQL 裡，直接開回舊主機會遺失這些資料，S3 上也會留下沒有 DB 紀錄的 GPX。照這個順序把資料帶回去：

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

## 實際執行紀錄（2026-12-05～06）

| 階段 | 結果 | 備註 |
|---|---|---|
| 0 | 通過 | Docker 29.1.3、SSM agent 3.3.4793.0；nameserver 換到 Cloudflare（`dakota`／`khloe.ns.cloudflare.com`） |
| 1 | 通過 | access log 每行來自 `127.0.0.1` 並帶 `cf=`，流量確實經 Tunnel；Bot Fight Mode 原本就是關閉 |
| 2 | 通過 | 開啟 ipv4-egress 後，部署（ECR dual-stack）、monitor、備份、Session Manager、登入、上傳與刪除 GPX、Docker Hub、apt 都通過；Docker 重啟 30 分鐘後 IPv6 預設路由 `expires` 仍在 1798 秒，RA 有持續更新，不需要 `accept_ra = 2` |
| 3-1～3-4 | 通過 | 第一次啟動因 AMI 還在 pending 失敗；第二次離開啟動精靈後設定不會保留，要重填，且 VPC 被重設造成安全群組不符。新主機 Session Manager 只靠 IPv6 就連得上 |

| 3-5 | 部分完成 | 舊主機已終止、Elastic IP 已釋放、Budgets 改成 US$8、主機套用 #110 的 `nginx.conf`。套用時 `git pull` 失敗（`Failed to connect to github.com port 443`）：github.com 不支援 IPv6，改從 raw.githubusercontent.com 下載才成功 |

觀察到但不在這次範圍的事：

- **後端拿不到使用者 IP。** Tunnel 之前的 access log 是 `client=43.207.130.233 xff="-"`，Tunnel 之後是 `client=13.230.22.143 … cf="13.230.22.143"`，兩者都是 Vercel 伺服器的 IP。Vercel rewrite 本來就沒有把使用者 IP 帶到後端，所以「依使用者 IP 限流」目前會把所有人算成同一個來源。限流還是 dry-run，正式開啟前要處理（`docs/cloud-architecture.md` 已知限制有寫）。
- **留言板在新主機上連不到。** 新主機沒有公有 IPv4，留言板也沒有接上 Tunnel。它是課程練習作業，這次刻意不處理。

## 已知限制

- **Cloudflare 成為新的依賴**：Cloudflare 出事時 API 也連不到。好處是 DDoS 防護和限流可以交給 Cloudflare 處理。
- **沒有 SSH**：維護改用 Session Manager，而它依賴 SSM agent 的 dual-stack 連線。SSM 出問題時，要用 EC2 Serial Console 或掛載磁碟到別台救援。
- Spot 價格會浮動，最高價留空代表上限是隨需價格，不會多付；但價格高的時候比較容易被收回。
