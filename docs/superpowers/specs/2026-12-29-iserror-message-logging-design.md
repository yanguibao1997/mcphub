# isError 结果的真实报错文本写入活动日志「错误信息」字段

日期：2026-12-29
分支：`ygb/二次开发`
前置：`storeCredentialToolPayload` 功能（见 2026-12-29-credential-tool-payload-logging-design.md）
状态：设计已口头批准

## 背景

工具调用返回 `isError` 结果时（协议层成功、结果里标错误，如 dbops-mcp query_sql 的 ORA-00904），mcpTools.ts 的两个活动日志记录点（`src/services/mcpTools.ts:1650`、`:2021`）给 errorMessage 传常量 `'Tool returned error response'`。真实报错文本只存在于出参 `content[]` 里，而凭据类服务器的出参按安全设计永不落库——于是活动日志里这类失败只有一句常量，无法排查。

## 目标

`isError` 时把报错文本提取出来写入活动日志的 `errorMessage` 字段（界面「错误信息」列）。例：`查询失败：接口返回失败 (code=0): ORA-00904: "CREATE_TIME": invalid identifier`。

### 非目标

- 不落完整出参（安全约束不变）；
- 不动 activityLoggingService 的掩码/开关逻辑。

## 行为定义

- 新增 `extractErrorTextFromResult(result)`：按顺序拼接 `result.content[]` 中 `type === 'text'` 块的 `text`（换行连接），截断到 **2000 字符**；结果为空则返回 `undefined`。
- 两个记录点的 `errorMessage` 改为：
  `result.isError ? (extractErrorTextFromResult(result) ?? 'Tool returned error response') : undefined`
- 文本流经现有 activityLoggingService 管线：
  - 过 `sanitizeStringForLogging` 脱敏（token/cookie/URL 凭据）；
  - 凭据类调用 + `storeCredentialToolPayload` 关 → 仍掩码为通用文案；
  - 开关开 → 落库真实文本。
- 非凭据服务器同样受益（错误信息从常量变真实文本；其出参本来就落库，无新增暴露面）。
- 异常/抛错路径（catch 分支的 `formatErrorForLogging`）不变。

## 改动点

1. `src/services/mcpTools.ts` — 新增 `extractErrorTextFromResult`；替换 `:1650`、`:2021` 两处 errorMessage。
2. `tests/services/mcpService-source-ip.test.ts:258` — 常量断言改为提取后的文本（mock 的 text 即 `{"message":"tool failed for test"}`）。
3. `tests/services/activityLoggingService.test.ts` 或新增服务级用例：验证管线（开关关→掩码；开→真实文本；出参仍省略）——现有用例已覆盖 errorMessage 流经逻辑，补充提取函数单测即可。

## 兼容性

- 无配置变更、无 DB 迁移；errorMessage 语义从「常量」变「真实文本（脱敏+截断）」，属日志质量改进，不影响任何 API 消费方逻辑（活动日志展示字段）。

## 测试

- 提取函数单测：多 text 块拼接、截断 2000、空 content 回落 undefined。
- mcpService-source-ip 用例更新断言。
- 现有 activityLoggingService 13 用例不回归。

## 风险

错误文本可能含上游回显内容——由 sanitize 脱敏 + 2000 字符截断兜底，且凭据类受开关控制（默认关仍掩码）。
