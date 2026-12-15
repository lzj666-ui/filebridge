# FileBridge · 文件快传

一个可以直接部署的网页文件传输服务：浏览器打开就能**发送**和**接收**文件，支持 **10GB 以上大文件**、分块断点续传、SHA-256 完整性校验和 HTTP Range 断点下载。

服务零第三方依赖，只有一个 `server.js`，用 Node.js 18+ 直接跑；也提供 Docker / docker-compose 部署文件。

---

## 一、为什么能传 10GB+

普通网页上传把整个文件读进内存或用一个 HTTP 请求发完，遇到大文件必然失败。FileBridge 的做法：

1. 浏览器按 **16MB（可调 8–64MB）** 把文件切成若干块，逐块上传；
2. 服务端**流式写入磁盘**，不把文件读进内存，单块最多 64MB；
3. 每块写入后服务端记录状态，**刷新页面、断网、关浏览器再回来会自动跳过已传块**；
4. 全部到齐后服务端顺序拼装，逐块比对 SHA-256，并计算整文件 SHA-256；
5. 下载支持标准 `Range` 请求，中断后可从断点继续，或直接用下载工具续传。

> 实际能否达到 10GB/100GB 还取决于：磁盘剩余空间、浏览器稳定性、网络质量。单个 HTTP 请求只承载一个小块，所以不受常见网关 5 分钟超时限制。

---

## 二、本地局域网试用（最快）

### 方式 A：Windows 双击

1. 安装 [Node.js](https://nodejs.org/) 18 或更高版本；
2. 双击 `start.bat`；
3. 控制台会打印类似下面的地址：

```
  FileBridge 文件快传 已启动
  本机访问:   http://localhost:8080
  局域网访问: http://192.168.1.23:8080
```

4. 同一 Wi-Fi / 网线下，用手机或其他电脑打开「局域网访问」地址即可。

> Windows 首次运行若弹出防火墙提示，勾选「专用网络」允许访问，否则其他设备连不上。

### 方式 B：命令行

```bash
cd 本项目目录
node server.js
```

或

```bash
npm start
```

macOS / Linux 可执行 `chmod +x start.sh && ./start.sh`。

停止服务：在控制台按 `Ctrl + C`。

---

## 三、部署

### 1. Docker Compose（推荐）

```bash
# 在项目目录执行
docker compose up -d --build
```

打开 `http://服务器IP:8080`。上传的文件保存在宿主机 `./data` 目录，容器重建不会丢。

常用环境变量（在 `docker-compose.yml` 的 `environment` 中修改）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8080` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；`0.0.0.0` 允许局域网/公网访问 |
| `AUTH_TOKEN` | 空 | 访问口令；非空时所有接口和下载都需要口令 |
| `DATA_DIR` | `./data` | 存储目录 |
| `MAX_CHUNK` | `67108864` | 单块上限（字节），默认 64MB |
| `MAX_FILE` | `107374182400` | 单文件上限（字节），默认 100GB |
| `DEBUG` | 空 | 设为 `1` 打印完成日志 |

### 2. 直接部署 Node 服务

用 systemd 托管（Linux）：

```ini
# /etc/systemd/system/filebridge.service
[Unit]
Description=FileBridge
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/filebridge
Environment=PORT=8080
Environment=AUTH_TOKEN=换成一个长随机口令
ExecStart=/usr/bin/node /opt/filebridge/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now filebridge
```

### 3. Nginx 反向代理 / HTTPS

对外部署时建议放 Nginx 并启用 HTTPS。仓库中的 `nginx.conf.example` 已包含关键配置，尤其是：

```nginx
client_max_body_size 0;          # 不限制请求体
proxy_request_buffering off;     # 不缓冲整个请求，避免吃满内存
proxy_buffering off;
proxy_read_timeout 3600s;
```

---

## 四、怎么用

**发送文件**

- 在「发送文件」页把文件/文件夹拖进虚线框，或点「选择文件 / 选择文件夹」；
- 多文件会排队上传，每个文件可单独暂停、继续、重试、移除；
- 传完点「复制链接」把接收地址发给对方（同一网络内可直接打开）；
- 刷新页面不会丢进度：只要没点「移除」，重新选中同一个文件就会从已传分块继续。

**接收文件**

- 打开同一地址，切到「接收文件」；
- 搜索文件名，点「下载」；下载支持断点续传；
- 点「复制链接」可把直链发给别人。

**可调设置**

- 分块大小：局域网/稳定网络用 32–64MB 更快；不稳定网络用 8–16MB 重传代价更小；
- 并发分块：1–4，默认 2。磁盘/网络较弱时降到 1–2 更稳。

---

## 五、安全说明

- **默认没有口令**。仅建议在可信局域网内这样用。只要 `AUTH_TOKEN` 非空，所有 `/api/*`、下载直链`/d/*` 都需要口令，网页会先弹出登录框。
- Basic 风格的 token 在明文 HTTP 下可被抓包。**公网部署务必配 HTTPS**（见 Nginx 示例）。
- 服务监听 `0.0.0.0` 意味着同网段所有人可访问；不需要外网时用系统防火墙限制来源 IP。
- 上传的文件以随机 ID 存到 `data/files/`，原始文件名只保存在元数据里，避免路径穿越；删除接口只接受随机 ID。
- 请定期备份 `data/` 目录；里面有已完成文件、元数据与未完成的续传块。
- 生产环境建议同时限制可访问人群（口令 + HTTPS + 防火墙），不要把不带口令的服务直接暴露公网。

---

## 六、备选工具（不同场景怎么选）

本项目附带两个技能参考，适合不同场景，**不是必须安装**：

| 场景 | 推荐 |
|---|---|
| 需要网页界面、手机/浏览器直接传、大文件断点续传 | **本方案 FileBridge** |
| 临时在局域网分享一个现成目录/文件， copy 一条命令即用 | **miniserve** |
| 跨公网、两台命令行机器之间加密传文件 | **croc** |

### miniserve 一条命令临时分享

> 注意它的安全默认值：**默认监听所有网卡且无认证**。本机试用务必加 `-i 127.0.0.1`；给局域网访问才改成 `-i <网卡IP>` 或 `-i 0.0.0.0`，并尽量配 `-a user:pass`。

```bash
# 只在本机访问
miniserve "/path/to/share" -i 127.0.0.1 -p 8080

# 局域网访问 + 允许上传 + Basic 认证（明文 HTTP，仅可信内网）
miniserve "/path/to/share" -i 0.0.0.0 -p 8080 -u -a user:password

# Docker 方式
docker run -v /path/to/share:/data -p 8080:8080 --rm \
  docker.io/svenstaro/miniserve /data -i 0.0.0.0 -u
```

上传：`curl -F "path=@big.zip" "http://127.0.0.1:8080/upload?path=/"`，目录需已存在，默认同名返回 409。

### croc 命令行加密传输（跨公网）

```bash
# 发送方
croc send --code "K7mP2xL9vQ" /path/to/big.zip

# 接收方（口令必须与发送方完全一致，至少 8 位）
croc recv --code "K7mP2xL9vQ"
```

croc 用 PAKE 从口令派生密钥做端到端加密，支持中继/NAT 穿透与 IPv6；但**没有网页界面，也不是真正的断点续传**（中断后需用相同口令重传，建议大文件分卷）。所以网页场景仍以 FileBridge 为主。

---

## 七、常见问题

**Q：上传到一半断了怎么办？**
A：重新打开页面、重新选同一个文件（文件名、大小、修改时间一致），会自动从已完成分块继续。若服务端已重启，未完成的分块仍保留在 `data/uploads/`，可以续传。

**Q：提示 413 / 请求体过大？**
A：若在 Nginx 后面，检查 `client_max_body_size 0` 和 `proxy_request_buffering off`；若直接访问，检查 `MAX_CHUNK`。

**Q：浏览器里能看到速度吗？**
A：每个任务行会显示实时速度、百分比和预计剩余时间。

**Q：删除文件能恢复吗？**
A：不能。删除会同时移除 `data/files/` 中的实体文件和元数据，请先备份。

**Q：如何验证文件完整？**
A：上传完成后接口返回整文件 SHA-256；接收方下载后可本地计算 `sha256sum 文件名` 对比。

**Q：支持中文文件名吗？**
A：支持。下载时使用标准 `filename*=UTF-8''...` 编码，中文名不会乱码。

---

## 八、自测脚本

启动服务后另开一个终端，可以跑端到端验证：

```bash
node test-e2e.js      # 分块上传 / 续传 / 校验 / Range 下载 / 删除
node test-large.js    # 10GB 上传 + 下载完整校验（约 1 分钟，需约 20GB 临时磁盘）
```

## 九、目录结构

```
.
├── server.js              # 服务端（零依赖）
├── public/
│   ├── index.html         # 网页
│   ├── styles.css         # 样式
│   └── app.js             # 前端上传/下载逻辑
├── data/                  # 运行时自动生成
│   ├── uploads/           # 未完成的分块与任务元数据
│   └── files/             # 已完成文件（.bin）与元数据（.json）
├── start.bat / start.sh   # 一键启动
├── Dockerfile
├── docker-compose.yml
├── nginx.conf.example
├── test-e2e.js / test-large.js   # 端到端自测脚本
└── README.md
```
