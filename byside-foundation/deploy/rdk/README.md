# RDK 芽团部署

RDK 负责运行基座、采集 USB 摄像头和驱动 HDMI 投影。局域网里的调试电脑通过网页查看桌面画面、控制桌游和跟随、输入文字及播放百炼原声。

## 在板端安装

准备 Ubuntu 图形桌面、当前 RDK 架构的 Node.js 22.12 或更高版本、Git、npm、SQLite、FFmpeg 和 Firefox。板端 USB 摄像头需要支持 1280×720、30 帧每秒的 MJPEG 输出。

在新设备上创建服务账号并检出仓库。联调 PR 时将 `--branch main` 改为 PR 分支名。

```bash
getent passwd byside >/dev/null || sudo useradd --system --user-group --create-home byside
sudo install -d -o byside -g byside /opt/byside
sudo -u byside git clone --branch main https://github.com/wangxiaoxi716/bySide.git /opt/byside/bySide
cd /opt/byside/bySide/byside-foundation
sudo -u byside env PATH="/opt/byside/node/bin:$PATH" npm ci
sudo -u byside env PATH="/opt/byside/node/bin:$PATH" npm run db:setup
sudo -u byside env PATH="/opt/byside/node/bin:$PATH" npm run build
```

模板从 `/opt/byside/bySide/byside-foundation` 启动。如果复用已有安装，按实际目录调整两个服务模板的 `WorkingDirectory`。在 RDK 本机安装依赖和初始化数据库，让 Prisma 使用板端架构的引擎。

### 升级已安装的 RDK

先备份该设备正在使用的 SQLite 数据库。用默认路径 `server/prisma/byside.db` 时，在新版目录按上面的命令执行 `npm run db:setup`，再启动新版服务。若服务设置了 `BYSIDE_DATABASE_URL`，请用指向同一数据库的临时 Prisma schema 执行 `prisma db push --schema <临时 schema 路径>`。新版服务启动时会读取新增的联机房间和棋盘标定表。

## 配置摄像头和百炼

用 `ls -l /dev/v4l/by-id/` 查看摄像头，选择实际可采集视频的设备路径。创建配置目录后，通过 `sudoedit /etc/byside/foundation.env` 填入设备路径和各自工作空间的百炼配置，再运行 `sudo chmod 600 /etc/byside/foundation.env`。

```bash
sudo install -d -m 0755 /etc/byside
```

```dotenv
BYSIDE_DESK_CAMERA_DEVICE=/dev/v4l/by-id/填写实际视频设备
BYSIDE_DESK_CAMERA_LABEL=T25
YATUAN_CHAT_VISION_PROVIDER=bailian
YATUAN_REALTIME_PROVIDER=bailian
BAILIAN_REALTIME_HOST=填写百炼业务空间的API域名
BAILIAN_API_KEY=填写该业务空间的Key
```

`byside-foundation.service` 以 `byside` 账号运行，并通过 `SupplementaryGroups=video` 读取摄像头。每台板的设备路径、密钥和 SQLite 数据保存在各自设备上。

## 开放局域网调试台

用 `ip -br -4 addr` 确认板端网口地址。在 `sudoedit /etc/byside/lan-debug.env` 中填写该地址和实际网段。以下是示例配置。

```dotenv
BYSIDE_LAN_ADDRESS=192.168.10.50
BYSIDE_DEBUG_SUBNET=192.168.10.0/24
```

代理仅绑定指定 IPv4 地址，在该网段内转发 HTTP、实时状态和 WebSocket。基座在板端回环地址监听 4173。把调试入口接到团队使用的局域网。

```bash
sudo install -m 0644 deploy/rdk/byside-foundation.service /etc/systemd/system/byside-foundation.service
sudo install -m 0644 deploy/rdk/byside-lan-debug.service /etc/systemd/system/byside-lan-debug.service
sudo systemctl daemon-reload
sudo systemctl enable --now byside-foundation.service byside-lan-debug.service
systemctl is-active byside-foundation.service byside-lan-debug.service
```

修改板端模型或设备配置后重启 `byside-foundation.service`。改网口地址或网段后重启 `byside-lan-debug.service`。从同一网段访问 `http://板端IPv4地址:4173/`。

## 启动 HDMI 纯投影

在连接投影仪的 RDK 图形会话中执行以下命令。使用独立 Firefox 配置目录，便于保留投影校准。

```bash
mkdir -p "$HOME/.local/share/byside-projector"
firefox --no-remote --profile "$HOME/.local/share/byside-projector" --kiosk 'http://127.0.0.1:4173/projection.html?display=1'
```

在调试台确认「板端投影已同步」和实时摄像头画面。首次跟随时选择目标并执行「校准角色跟随」。重新启动基座后，如果调试台仍显示等待投影同步，刷新 RDK 上的纯投影窗口。

## 联调检查

1. 打开 `/api/v1/health` 核实板端语音供应商。使用百炼时确认板端时间、DNS 和到业务空间域名的 HTTPS 连通。
2. 在调试台输入「我想玩五子棋」和 `H8`，确认棋盘与 HDMI 一起更新。用「退出桌游」回到陪伴画面。
3. 选择「本机播报 → 百炼原声」，输入一句普通问候，确认控制电脑发出声音且页面显示播放完成。切换「系统语音」可以检查电脑自身的语音输出。
4. 双机井字棋可在调试台创建和加入房间。若要使用「一键开始双机对弈」，在发起端的基座配置里填写 `BYSIDE_TTT_PEER=http://192.168.10.51:4173`，地址换成另一台 RDK 的调试入口。两端各自完成棋盘标定并核尺后，再用实体棋子测试。
5. 在基座配置里设置 `BYSIDE_GAME_AUDIO_OUTPUT=browser` 后，可在调试台试播百炼棋局语音。点「退出桌游」或「退出房间」回到陪伴画面后，自我介绍由调试台电脑播放，播完每隔 30 秒继续。开新局或点击「停止自我介绍」会结束循环。
6. 如摄像头或代理未启动，使用 `journalctl -u byside-foundation.service -u byside-lan-debug.service -n 50` 查看板端进程日志。
