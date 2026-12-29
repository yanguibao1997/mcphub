# 凭据服务器的活动日志记录入参与真实错误信息

日期：2026-12-29
分支：`ygb/二次开发`
状态：已评审通过（口头确认），待实施

## 背景

公司部署的 MCPHub 中，带凭据模板（`hasCredentialTemplate`）或请求级凭据（`requestScoped`）的服务器（如 `archery-mcp`）的工具调用在活动日志中**只存元数据**：入参/出参一律写 `_omitted` 占位符，错误信息统一替换为 `Credential-templated server tool call failed`。

这是上游的刻意安全设计（`src/services/activityLoggingService.ts:82-100`）：上游响应可能回显密钥，字段级脱敏不可靠，干脆整条 payload 不存。

实际痛点（2026-12-29 archery-mcp `query_sql` 失败排查）：

1. 无法审计"用户到底执行了什么 SQL"——入参不落库；
2. 无法判断失败原因——真实错误（如 60s 请求超时）被通用文案掩盖。

## 目标

新增系统设置开关，开启后活动日志对凭据类调用额外记录：

- **入参**（原样落库，如 SQL 文本）；
- **真实错误信息**（经 `sanitizeStringForLogging` 处理后落库）。

### 非目标

- 不存出参（密钥回显风险主要在出参，维持上游安全立场）；
- 不做字段级/启发式脱敏（与现有 `storeToolPayload` 的"原样存储"取舍一致）；
- 不做按服务器粒度控制（已评审否决）。

## 行为定义

配置键：`activityLog.storeCredentialToolPayload`（布尔，**默认 false**）。

| 数据 | 关（默认，= 现状） | 开 |
|---|---|---|
| 入参 | `_omitted` 占位 | 原样落库 |
| 出参 | 不存 | **仍不存**（维持 `_omitted` 占位） |
| 错误信息 | 通用文案替换 | 经 sanitize 后落库 |
| staged 调用（`suppressPayload`） | 不存 | **仍不存**（payload 是下载能力凭据，优先级最高） |
| `requestScoped` 调用 | 与凭据模板相同 | 同步生效，行为一致 |

## 开关交互

入参是否落库 = `storeToolPayload !== false`（全局总开关，默认 true）**且**（非凭据类调用 **或** `storeCredentialToolPayload === true`）**且**非 `suppressPayload`。

即新开关只解除"凭据类调用"这一层省略，全局总开关仍然生效；由于总开关默认开，实践中通常只拨新开关。错误信息不受总开关约束（现有代码在 `storeToolPayload=false` 时对非凭据调用本来就存 sanitize 后的错误文本，行为对齐）。

## 改动点

### 后端（4 处）

1. `src/types/index.ts:393` — `activityLog` 增加 `storeCredentialToolPayload?: boolean`，注释说明默认 false。
2. `src/services/activityLoggingService.ts:84-100` — 核心逻辑：
   - 新增 `shouldStoreCredentialToolPayload()`（仿 `shouldStoreToolPayload()`，返回 `=== true`，默认关）；
   - input 与 output **分别计算** `storePayload` 标志：凭据类调用在开关开启时 input 可存，output 永不存；
   - 错误信息：开关开启且 `hasCredentialTemplate`/`requestScoped` 时走 `sanitizeStringForLogging(params.errorMessage)`，否则维持通用文案；
   - `suppressPayload` 优先级不变（staged 一律省略）。
3. `src/controllers/serverController.ts:3246,4097` — 设置保存/读取路径接受并持久化新布尔字段（仿 `storeToolPayload` 的处理）。
4. `src/services/adminMcp/projections.ts:241` — admin 投影暴露 `activityLogStoresCredentialToolPayload`。

### 前端（4 处）

5. `frontend/src/contexts/settingsTypes.ts` — key 联合类型、config 类型、默认值各加一项。
6. `frontend/src/contexts/SettingsContext.tsx` — 接线（仿 `storeToolPayload`）。
7. `frontend/src/components/settings/GeneralSettingsSection.tsx` — 新增同级 Switch（i18n 键 `settings.storeCredentialToolPayload` / `settings.storeCredentialToolPayloadDescription`）。
8. i18n — 两个新键补齐全部语言文件（与 28ea49e5 凭据编辑文案同步做法一致）。

## 兼容性

- 默认 false：升级前后行为完全一致；回滚无需任何步骤。
- 无 DB 迁移：activities 表 input/output 本就是文本列。
- 前端旧版本 + 新后端：多出的配置字段被旧前端忽略，无影响。

## 测试

- `tests/services/activityLoggingService.test.ts` — 已覆盖现有掩码行为，新增用例：
  - 开关开启 + `hasCredentialTemplate`：input 原样落库、output 仍为 `_omitted`、错误信息为 sanitize 后的真实文案；
  - 开关开启 + `requestScoped`：同上；
  - 开关开启 + `suppressPayload`：仍省略（staged 优先级最高）；
  - 开关关闭（含未配置 undefined）：维持现状（占位 + 通用文案）。
- `tests/controllers/` 下 serverController 设置保存相关用例：新字段持久化往返。
- 构建检查：`pnpm backend:build`、前端 build。

## 风险声明

开关开启后入参原样落库，运维需自行评估凭据类工具入参中可能出现的敏感串（该取舍与现有 `storeToolPayload` 相同）。默认关闭保证不知情的部署不受影响。
