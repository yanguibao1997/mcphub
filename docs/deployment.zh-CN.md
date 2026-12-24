# MCPHub 部署与运维指南（ygb/二次开发 分支）

本文档描述本机（Deepin 25）上 MCPHub 的生产部署、开发调试、数据文件布局与常见故障排查。
最后更新：2026-12-23。

## 1. 架构总览

```
同事浏览器 / MCP 客户端
        │  http://<本机IP>:3000
        ▼
MCPHub（systemd 用户服务，生产模式，端口 3000）
   ├─ 管理界面 + REST API（JWT 登录，per-user 凭据绑定）
   ├─ /mcp 聚合端点（Bearer API Key 鉴权）
   └─ 按需拉起 5 个自研 stdio MCP 子进程
        ylops-mcp / walkin-mcp / dbops-mcp / coverage-flow / archery-mcp
        （均位于 ~/data/soft/yl-jis-ai-summary/mcp/，无需各自自启）
```

- 自研 MCP 全部为 stdio 传输，由 Hub 作为子进程按需拉起，用户无需单独部署。
- MCPHub 托管模式：Hub 给子进程注入 `MCP_HUB_MODE=true` + `MCPHUB_CACHE_DIR`（按用户隔离缓存）+ `MCPHUB_CREDENTIAL_VERSION`；凭据只从环境变量读（`WALKIN_*` / `YLOPS_*` / `DBOPS_*` / `ARCHERY_*` / `COVERAGE_FLOW_TOKEN`），缺失时 MCP 会提示去「凭据」页绑定。

## 2. 生产服务（systemd user service）

服务单元：`~/.config/systemd/user/mcphub.service`

```ini
[Unit]
Description=MCPHub - multi-user MCP hub (localhost:3000)
After=network.target

[Service]
Type=simple
WorkingDirectory=/home/yanguibao/data/study_home/mcphub
ExecStart=/home/yanguibao/.config/nvm/versions/node/v24.13.0/bin/node dist/index.js
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=PATH=/home/yanguibao/.config/nvm/versions/node/v24.13.0/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=%h/.config/mcphub/mcphub.env
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

- `~/.config/mcphub/mcphub.env`（0600）：存放固定的 `JWT_SECRET`（`openssl rand -hex 32` 生成）。
  **不设固定 JWT_SECRET 时每次重启全员掉登录态。**
- 开机自启依赖 linger（已开启）：`loginctl enable-linger yanguibao`。

### 常用命令

```bash
systemctl --user status mcphub        # 状态
journalctl --user -u mcphub -f        # 跟日志
systemctl --user restart mcphub       # 重启（改代码后：先 pnpm build）
systemctl --user stop mcphub          # 停服务（跑 dev 前必须停，抢 3000 端口）
```

### 更新发布流程

```bash
cd ~/data/study_home/mcphub
pnpm build                            # 后端 tsc + 前端 vite 构建
systemctl --user restart mcphub
```

## 3. 端口与访问

| 入口 | 端口 | 状态 | 说明 |
|---|---|---|---|
| 生产 UI / API | **3000** | systemd 常驻 | `http://localhost:3000`；同事用 `http://<本机IP>:3000` |
| MCP 聚合端点 | 3000 `/mcp` | 同上 | `Authorization: Bearer mcphub_…`（管理界面「API Key」页生成） |
| 前端 dev server | 5173 | 仅 `pnpm dev` 时存在 | vite 热更新；**需先 `systemctl --user stop mcphub`**（dev 的 API 代理指向 3000） |

客户端接入示例（`~/.claude.json` 的 mcpServers 节点）：

```json
{
  "type": "http",
  "url": "http://<host>:3000/mcp",
  "headers": { "authorization": "Bearer mcphub_……" }
}
```

## 4. 数据文件布局（重要）

生产配置在**仓库根目录**（`WorkingDirectory`），不是 `data/` 下：

```
~/data/study_home/mcphub/
├── mcp_settings.json                     # 遗留快照：用户/服务/bearerKeys/systemConfig（库模式只读不写）
├── mcp_settings.json.credentials.json    # 凭据绑定密文快照（AES-GCM；现役在库 credential_bindings 表）
├── mcp_settings.json.bearer-key-usage.json  # 文件模式运行时产物（库模式已退役）
└── data/mcp_settings.dev.json(+credentials 两件)   # dev 模式独立数据
```

**凭据加密主密钥在 `~/.config/mcphub/mcphub.env` 的 `MCPHUB_CREDENTIAL_ENCRYPTION_KEY`**（2026-12-24
从仓库根 `mcp_settings.json.credentials.key` 迁入 env，env 优先级最高，旧文件已删、备份留存）。
密钥永不入库（同库存储=拖库即解密）；丢失则全部已绑凭据解不开，库模式还禁止自动补建。

- **两套数据已分叉**：生产读仓库根三件套；dev 由 `scripts/dev-backend.js` 注入
  `MCPHUB_SETTING_PATH=data/mcp_settings.dev.json`。在管理界面改配置，改的是生产那份。
- 配置文件搜索顺序（`src/utils/path.ts getConfigFilePath`）：`MCPHUB_SETTING_PATH`（若设）→
  `cwd/mcp_settings.json` → `rootDir/` → `packageRoot/`。**不含 `data/`** ——
  历史坑：仓库根曾躺着一个上游示例 `mcp_settings.json`（amap/slack、0 个 key）抢先被读，
  造成全部 Bearer 401。已备份至 `mcp_settings.json.bak.stale-20261223`。

### 数据库模式（2026-12-24 起生产已启用）

生产已切到 PostgreSQL（本机 16.4，`127.0.0.1:5432`，库名/角色名均为 `mcphub`）。
开关在 `~/.config/mcphub/mcphub.env`（0600）：`USE_DB=true` + `DB_URL=postgresql://…`。

- 首启自动把 `mcp_settings.json` 全量迁入（5 用户/7 服务器/2 分组/16 绑定/4 bearerKey 实测对账无误），
  之后**以库为准**，UI 改配置写数据库；JSON 三件套退化为遗留文件（未删除，用于回档）。
- **回档方式**：注释掉 `USE_DB`/`DB_URL` 两行 + `systemctl --user restart mcphub`，即回到文件模式
  （回档期间 UI 的变更会留在库里，文件不含它们）。
- 迁移日志：`Imported 16 personal credential binding(s)… Source credential files were retained`。
  **凭据加密主密钥仍在库外**（`mcphub.env` 的 `MCPHUB_CREDENTIAL_ENCRYPTION_KEY`）——丢了它库里密文一样解不开，
  备份时它和 `mcphub.env`（JWT_SECRET+DB_URL）是最关键两件，备份目录 `~/.config/mcphub/backup/`。
- pgvector 未装：智能路由/向量检索相关表建不出来（启动只 warn 不阻断）；要启用需
  `sudo apt install postgresql-16-pgvector` 后重启服务。
- **智能路由已显式关闭**（env `SMART_ROUTING_ENABLED=false`，同在 `mcphub.env`）：切库后
  embedding 调度器被激活，而库里的 `smartRouting.enabled=true` 指向中转站上不存在的
  `glm-5.3-flash`（404 model_not_found）+ 无 vector 表 → 每个服务器反复报
  「Embedding synchronization failed」。env 优先级最高；日后要用智能路由：装 pgvector +
  在设置页换可用的 embedding 模型 + 去掉这行 env。
- 库连接参数可调项（连接池/超时/健康检查）见 `src/db/connection.ts` `CONNECTION_CONFIG`（`DB_*` 环境变量）。

### Git 安全约定

- 上游仓库把 `mcp_settings.json` 当**示例文件**跟踪；本分支已将其 `git rm --cached`
  退出跟踪，并在 `.gitignore` 加入 `/mcp_settings.json`、`/mcp_settings.json.bak*`、
  `/mcp_settings.json.*.tmp`、`/mcp_settings.json.bearer-key-usage.json`。
  `*.credentials.json` / `*.credentials.key` 上游已默认忽略。
- ⚠️ 该文件含用户名、bcrypt 密码哈希、API Key 哈希——**任何情况下不要把它推回 git**。
  如需向上游贡献代码，用 `git show HEAD:mcp_settings.json` 取出上游示例内容覆盖本地文件再提交
  （提交后记得还原本地生产文件，或干脆不碰这个文件）。

## 5. 自研 MCP 一览

| 服务 | 用途 | 凭据槽位（凭据页绑定） |
|---|---|---|
| ylops-mcp | ylops DevOps（UAT 构建/Arthas/发布） | 用户名+密码+TOTP |
| walkin-mcp | Walkin/MeterSphere 测试平台 | 用户名+密码+TOTP |
| dbops-mcp | 天睿查询平台（生产 Oracle 只读） | 登录方式+用户名+密码+TOTP |
| archery-mcp | Archery SQL 平台 | 用户名+密码+TOTP |
| coverage-flow | 覆盖率平台（任务/复位/报告） | `COVERAGE_FLOW_TOKEN` |

⚠️ dbops / archery 是**生产数据通道**，扩大共享范围前需逐人授权确认。

## 6. 飞书一键授权（coverage-flow 专用）

功能：用户在「凭据」页点「飞书扫码授权」→ Hub 起一次性无头 Chrome → 打开覆盖率平台登录页
→ 点「飞书一键登录」→ 用户手机扫码确认 → 平台回跳写 `localStorage.SOY_token` → Hub 读取、
校验并保存到该用户的 `COVERAGE_FLOW_TOKEN` 凭据槽位。

安全红线（实现已遵循）：

- 无头浏览器会话**纯内存、一次性**，结束/取消/超时即销毁，绝不落盘保存飞书登录态；
- 不收集飞书密码；token 只回显长度/掩码，不进日志和文档。

环境变量（服务 env 文件或 unit 中配置，均有默认值）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MCPHUB_FEISHU_LOGIN_ENABLED` | `true`（非 `false` 即开） | 功能总开关 |
| `MCPHUB_FEISHU_LOGIN_SERVER` | `coverage-flow` | 允许一键授权的服务名 |
| `MCPHUB_FEISHU_LOGIN_PLATFORM_URL` | `https://demo-coverage-rate-inner.yunlu-tech.cn/login` | 平台登录页 |
| `MCPHUB_FEISHU_LOGIN_CHROME` | 自动探测 `/usr/bin/google-chrome` 等 | Chrome 路径 |
| `MCPHUB_FEISHU_LOGIN_WARM_TTL_MS` | `300000` | 预热池页面有效期（毫秒），过期后重建 |

**卡点已修复（2026-12-23，探针 E2E 全流程验证通过）**：此前扫码后点「授权」会新开
`apply_authorization`（应用授权管理列表页）标签页、主页面不动导致卡死，根因是选择器误命中——
飞书授权页按钮 DOM 顺序为 `[使用其他账号, 应用授权管理, 拒绝, 授权]`，Playwright
`has-text("授权")` 是子串匹配，`.first()` 命中的是「应用授权管理」。现已改为
`text-is("授权")` 精确匹配（`CONSENT_SELECTORS`），扫码→授权→拿到 token 约 3 秒。
已修复的其他坑：页面预渲染可见的「扫码成功」文案导致扫码状态误报（改为二维码元素消失判定）、
`redirect_uri` 参数含平台域名导致提前跳出循环（改为 host 精确比较）、token 读取改为遍历
全部标签页、飞书登录页加载期约 4 秒 doubao.com IdP 跳转（URL 稳定判定改为"自上次变化起
静默"且要求处于登录页 URL）、**二维码过期 UI 是 canvas 上的「刷新二维码」覆盖层而非
「二维码已失效」文本**（已改为匹配覆盖层自动点击刷新，用户超 60 秒再扫也能续码）、
飞书 SDK 数秒后才往 canvas 画二维码（加空白检测，避免把空图推给用户）、token 读取失败时
自动回传无头页面最终截图（SPA 错误 toast 直接可见）并记录各标签页 localStorage/sessionStorage
键的诊断日志。
**换 token 晚到问题（12-23 实测）**：平台 `/coverage-auth/login` 偶发首次失败，SPA 内部
重试成功后 token 落地可晚至 ~29 秒，早先 30 秒的读取窗口刚好错过（诊断日志显示 SOY_token
已在页面里却读不到即此症状）。读取窗口已加长到 90 秒
（`MCPHUB_FEISHU_LOGIN_TOKEN_WAIT_MS`），诊断同时记录 token 长度。
后续改为**直接监听 `/coverage-auth/login` 的响应体**抓 token（响应一到即取，不等 SPA 写
localStorage），localStorage 轮询降级为兜底；失败响应（非成功码）会记入 journalctl。
**API 域名坑（12-23 实测）**：前端在 `demo-coverage-rate-inner.yunlu-tech.cn`，但
coverage API 在 **`demo-process-flow-inner.yunlu-tech.cn/processflow`**（axios 对
isCoverage 请求切换 baseURL；SPA 用 `x-access-token`+`authtoken` 双 header 带 token）。
校验/刷新若打到前端域名会得到 HTTP 405。可用 `MCPHUB_FEISHU_LOGIN_API_BASE` 覆盖。

**体验优化（同日上线）**：

1. **refresh 探测**：绑定成功后调用平台 `POST /auth/refreshToken?keyToken=<token>` 探测
   token 可否续期，结果只记日志（`Platform token refresh probe … refreshable`），不改绑定值；
   为后续"扫码一次长期续期"提供依据。
2. **预热池**：凭据页一打开即预起一个**无登录态**的浏览器页停在飞书登录页（不点登录、
   不保留任何用户会话，用完即毁、内存态不落盘），下次授权省去 10-15 秒浏览器冷启动，
   约 5 秒出二维码；TTL 默认 5 分钟（`MCPHUB_FEISHU_LOGIN_WARM_TTL_MS`）。

**仍需平台侧配合（未解决）**：复用同事现有浏览器会话、免扫码直通的纯弹窗 OAuth 会被飞书
`redirect_uri` 白名单拦截（错误 20029「重定向 URL 有误」），需应用 `cli_a69c873672f9100b`
的管理员在开发者后台把 MCPHub 回调地址（形如
`http://<mcphub-host>:3000/api/credentials/coverage-flow/feishu-login/callback`）加入白名单。

## 7. 故障排查速查

| 症状 | 原因 | 处理 |
|---|---|---|
| Bearer 全部 401，日志出现 amap/slack 等示例服务 | 根目录 `mcp_settings.json` 被示例文件顶替 | 核对仓库根三件套；见 §4 |
| MCP 服务 spawn npx ENOENT | systemd 环境 PATH 缺 nvm | unit 中 `Environment=PATH=…`（见 §2），重启服务 |
| 重启后全员掉登录 | JWT_SECRET 未固定 | `~/.config/mcphub/mcphub.env` 设置固定值 |
| 已绑凭据解不开 | `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` 丢失/不一致 | 从备份恢复（`~/.config/mcphub/backup/` 有旧文件版，或把值写回 `mcphub.env`） |
| 已绑凭据修改后不生效 | MCP 子进程缓存旧凭据 | Hub 会在重新保存绑定时失效缓存；仍异常则重启 Hub |
| 5173 打不开 | dev 栈未启动（生产部署会停掉它） | `systemctl --user stop mcphub && pnpm dev` |
| 服务没随开机启动 | linger 未开 | `sudo loginctl enable-linger yanguibao` |

## 8. 相关分支与提交约定

- Hub：`~/data/study_home/mcphub`，分支 `ygb/二次开发`
- 自研 MCP：`~/data/soft/yl-jis-ai-summary/mcp`，分支 `main`
- 提交由仓库所有者本人完成；本仓库（home 目录）内的探针脚本
  `~/probe/feishu-qr-probe/`（probe.mjs / probe2-4.mjs）为诊断工具，不需要提交。
