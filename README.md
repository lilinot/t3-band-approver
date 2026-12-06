<img src="assets/icon.svg" width="64" height="64" alt="">

# T3 批阅（小米手环 10 Pro 快应用 + 安卓 AstroBox 插件）

通过 **安卓手机版 AstroBox** 直接连通 **T3 Connect**（官方云端中继）与 **小米手环 10 Pro**，在不连接电脑蓝牙的情况下，在手腕上接收焦点通知提醒并远程批阅 T3 Code Agent 的操作（批准 / 本次会话放行 / 拒绝），与你手机上的官方 T3 软件状态实时同步。

---

## 一、架构总览

```text
                       ┌──▶ 安卓手机：T3 官方软件（看完整 diff / 对话）
T3 Code 服务端 ────────┤
(T3 Connect WSS RPC)   └──▶ 安卓手机：AstroBox + T3 Band Approver 插件 (.abp)
                                   ⇅  [蓝牙 Interconnect + 小米焦点通知]
                            小米手环 10 Pro：T3 批阅快应用 (.rpk)
```

* **安全分级保护**：自动识别破坏性命令（如 `rm -rf`、`git push --force`、`DROP TABLE`、`sudo`、密钥/凭据文件）与 `userOnly` 卡片，默认禁止在手环端单点批准，只允许直接拒绝或提示前往手机 T3 软件审核。
* **焦点通知联动**：新审批到达时自动向手环推小米焦点通知；在手环或手机 T3 任意一端批完后，焦点通知自动消除。
* **最小权限原则**：通过 T3 标准 RFC 8693 `POST /oauth/token` 仅申请 `orchestration:read orchestration:operate` 范围。

---

## 二、目录结构

| 目录 / 文件 | 用途 |
| :--- | :--- |
| `watch-app/` | **小米手环 10 Pro Xiaomi Vela JS 快应用**（`designWidth: 336`，包名 `com.t3band.approver`） |
| `astrobox-plugin/` | **安卓手机 AstroBox API Level 4 插件**（`psys-world-v4`，支持编译为 `.abp`） |
| `shared/protocol.mjs` | 手环 ⇄ 手机插件 轻量 JSON 协议编解码 |
| `shared/safety.mjs` | 高危命令/敏感文件拦截与风险分级规则 |
| `scripts/pair-t3.mjs` | 命令行一键用 T3 Connect 地址 + 配对码换取最小权限 Bearer Token |
| `dev-sim/simulator.mjs` | 本地 `336×480` 小米手环 10 Pro 交互仿真器 + Mock T3 服务端 |
| `tests/bridge.test.mjs` | 端到端自动化测试（协议、安全拦截、T3 Effect RPC 状态机、焦点通知） |
| `.github/workflows/build-astrobox-plugin.yml` | GitHub Actions 自动构建 `.abp` 插件包（无需本机安装 Rust） |

---

## 三、立刻体验（无需任何额外依赖）

### 1. 运行自动化测试
```powershell
npm test
```

### 2. 测试插件源码打包（验证单文件捆绑）
```powershell
npm run bundle:plugin
```

### 3. 启动本地手环 10 Pro 仿真器
```powershell
npm run sim
```
浏览器打开 `http://127.0.0.1:4173`，即可在 `336×480` 拟真小米手环 10 Pro 屏幕上体验：
* 派发普通命令 / 改文件 / 高危命令审批
* 实时查看焦点通知与事件日志
* 验证高危命令被拦截禁止手环直批

---

## 四、真机编译与安装到小米手环 10 Pro + 安卓手机

### 步骤 1：编译并安装手环快应用（`.rpk`）

**方式 A：本地一条命令直接构建（免装 AIoT-IDE，仅需 Node.js + OpenSSL）**
```powershell
cd watch-app
npm install
# 首次打包需生成自签名证书（Git Bash 自带 openssl，私钥已被 .gitignore 忽略）
mkdir -p sign/release sign/debug
openssl req -newkey rsa:2048 -nodes -keyout sign/release/private.pem -x509 -days 3650 -out sign/release/certificate.pem
cp sign/release/*.pem sign/debug/
npm run release
```
构建产物位于 `watch-app/dist/com.t3band.approver.release.0.1.0.rpk`（约 12 KB）。

**方式 B：直接从 GitHub Actions 下载现成 `.rpk` / 或使用 AIoT-IDE 打开 `watch-app/` 发布**
* 将 `.rpk` 发送到安卓手机，使用手机版 **AstroBox** 一键安装到 **小米手环 10 Pro**。

### 步骤 2：构建并安装手机端 AstroBox 插件（`.abp`）

**方式 A：从 GitHub Actions 直接下载双产物（推荐，本机免装 Rust）**
* 进入仓库 **Actions → Build Deliverables (.abp & .rpk)** 下载 `T3-Band-Approver-abp`（手机插件 `.abp`）和 `T3-Band-Approver-rpk`（手环快应用 `.rpk`）。

**方式 B：在本地电脑打包（需要 Node.js 20+ 和 Rust `wasm32-wasip1`）**
```powershell
rustup target add wasm32-wasip1
git init astrobox-plugin/wit
git -C astrobox-plugin/wit fetch --depth 1 https://github.com/AstralSightStudios/AstroBox-Plugin-WIT 61d8681e2708f95fb8c403aeb8147d416dbfe03a
git -C astrobox-plugin/wit checkout --detach FETCH_HEAD
cd astrobox-plugin
npm install
npm run package
```
这里固定了兼容 AstroBox 2.2.6 的 WIT 版本。将生成的 `astrobox-plugin/T3-Band-Approver-0.1.0.abp` 传到安卓手机，在手机版 **AstroBox → 插件** 中导入并启用。按提示允许读取设备、收发快应用互联消息及发送通知。

### 步骤 3：连接你的 T3 Connect 环境
1. 在 T3 桌面端 / 手机端 / CLI 查看你的 **T3 Connect 隧道地址**（如 `https://xxxx.connect.t3.codes`），并生成一个一次性 **配对码（Pairing Code）**。
2. 在安卓手机 AstroBox 中打开 **T3 Band Approver** 插件页：
   * 确认已选中你的 **小米手环 10 Pro**；
   * 填入 T3 Connect 地址与配对码，点击 **「用配对码换取 Token」**（也可以在电脑执行 `npm run pair -- https://xxxx.connect.t3.codes <配对码>` 换出 Token 后粘贴进去）；
   * 点击 **「连接 T3 并监听」**。
3. 在 Android 的 **设置 → 应用 → AstroBox → 电池用量** 中允许后台运行，并选择「不限制」或关闭电池优化。不同系统的菜单名称可能不同。
4. 现在打开小米手环 10 Pro 上的 **「T3 批阅」** 应用，即可实时同步并批阅！

### 日常切换 AstroBox 和小米运动健康

- 编码时用 AstroBox 连接手环，打开插件，点 **「连接 T3 并监听」**。如果手环尚未显示，先确认 AstroBox 已连上手环，再点 **「刷新已连接手环」**。
- 结束批阅时，在 AstroBox 的设备页断开手环，然后打开小米运动健康并等待回连。手环本机保留的步数、心率和睡眠等记录会在回连后同步，必要时在小米运动健康手动触发同步。[小米手环 10 Pro 常见问题](https://www.mi.com/global/support/faq/details/KA-703579/)
- 插件会在 AstroBox 的插件目录保存服务地址、Token、手环地址和两个开关。重开应用可直接连接。**「清空已保存 Token」** 会断开 T3 并删除本地保存的 Token。若需要撤销服务端授权，请在 T3 的 **设置 → 共享与访问** 中撤销对应连接。Token 以 JSON 文本保存在插件目录，覆盖导入新版插件会重建该目录，需要重新配对。

### 使用局域网或 Tailscale，日常连接免 ADB

- **同一可信局域网**：在电脑执行 `t3 up --lan`，用 `t3 status` 确认服务端口。手机和电脑连同一局域网，在插件填入电脑的 LAN 地址，例如 `http://192.168.1.50:3773`。在电脑运行 `t3 pair --scope orchestration:read --scope orchestration:operate`，把输出中的 `Token:` 值填到插件的「配对码」栏。
- **跨网络**：手机与电脑加入同一 Tailscale 网络，启用 MagicDNS 和 HTTPS 证书。T3 服务运行后，在电脑执行 `t3 pair --tailscale --scope orchestration:read --scope orchestration:operate`，将输出里的 `https://…ts.net` 服务根地址和一次性配对码分别填进插件。[T3 官方远程访问文档](https://t3.codes/docs/remote-access)
- 点击 **「用配对码换取 Token」**，再点 **「连接 T3 并监听」**。通过真实网络地址连通后，日常使用便可脱离 ADB 转发。

---

## 五、小米运动健康互联探针

在同一次 [GitHub Actions 构建](https://github.com/lilinot/t3-band-approver/actions/workflows/build-astrobox-plugin.yml)中下载 `T3-Band-Approver-mi-fitness-probe`。APK 与 RPK 共用包名和临时证书，`cert-sha256.txt` 记录构建时核验的证书指纹。每次构建都会使用新证书，请成对安装。

1. 在手机手动安装探针 APK。用 AstroBox 将配套 RPK 装到手环。如果手环拒绝同包名异签名覆盖，保留原 AstroBox RPK 作恢复用，确认后先卸载旧手环应用再装探针 RPK。
2. 在 AstroBox 断开手环，打开原版小米运动健康（`com.mi.health` 3.62.0）并确认手环已连接。打开手环上的「T3 批阅」，再打开手机「T3 手环互联探针」，点「1. 查询已连接手环」。
3. 点「2. 检查/申请互联权限」，按小米运动健康的提示确认授权，查看日志中的 `DEVICE_MANAGER` 结果。
4. 点「3. 开启监听 + 发送 PING」。手环显示 `探针 PING #n` 并短振，手机收到带相同 `n` 和 `app` 为 `com.t3band.approver` 的 `pong` 即双向互联通过。若失败，保留节点、权限、发送和接收日志，便于定位失败阶段。

探针使用小米官方示例包中的 Wearable SDK 1.4，CI 下载时核验 AAR 的 SHA-256。[小米 Vela 互联文档](https://iot.mi.com/vela/quickapp/zh/features/network/interconnect.html)

## 六、当前进度（v0.1.0）

- [x] 小米手环 10 Pro（`336×480`）Xiaomi Vela JS 快应用界面与互联协议
- [x] 官方 `aiot-toolkit` 真机签名 `.rpk` 打包打通（12.6 KB）
- [x] 安卓 AstroBox API Level 4 插件（T3 Connect WSS Effect RPC + 小米焦点通知 + 高危拦截）
- [x] 本地 `336×480` 仿真器、T3 Connect 实测探针（`scripts/live-probe.mjs`）与 5 项端到端测试
- [x] GitHub Actions 云端全自动构建 `.abp` + `.rpk` 双安装包
- [ ] 小米手环 10 Pro 真机安装 `.rpk` 与 `.abp` 联调验证
- [ ] 根据真机实测微调字体字号、按钮手感和重连体验

---

## 作者与许可

* **Author**: [@lilinot](https://github.com/lilinot)
* **License**: [MIT](./LICENSE) © 2026 lilinot


