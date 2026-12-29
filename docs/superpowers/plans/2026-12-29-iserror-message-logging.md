# isError 报错文本写入活动日志错误信息字段 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 工具调用返回 `isError` 结果时，把报错文本（脱敏 + 2000 字符截断）写入活动日志 `errorMessage`，取代常量 `'Tool returned error response'`。

**Architecture:** 提取函数 `extractErrorTextFromResult` 放在 `src/utils/serialization.ts`（纯工具模块，可无 mock 单测；spec 中"新增于 mcpTools.ts"的意图是行为而非落点，此处为实现细节优化）；mcpTools.ts 两处 isError 记录点改为调用它、空值回落原常量；日志管线（脱敏/开关掩码）零改动。

**Tech Stack:** TypeScript (jest)。Spec：`docs/superpowers/specs/2026-12-29-iserror-message-logging-design.md`。

## Global Constraints

- 只用 `pnpm`；不手改 `dist/`、`servers.json`。
- 截断上限 **2000 字符**；取不到文本回落 `'Tool returned error response'`。
- activityLoggingService 既有 13 用例不得回归；catch 分支（`formatErrorForLogging`）不动。
- 提交信息：`类型(范围): 中文描述`。

---

### Task 1: 提取函数 + 两处记录点替换 + 测试

**Files:**
- Modify: `src/utils/serialization.ts`（文件末尾追加提取函数）
- Modify: `src/services/mcpTools.ts:44`（import）、`:1650`、`:2021`（两处 errorMessage）
- Create: `tests/utils/extractErrorTextFromResult.test.ts`
- Modify: `tests/services/mcpService-source-ip.test.ts:258`（断言更新）

**Interfaces:**
- Produces: `extractErrorTextFromResult(result: unknown): string | undefined`（serialization.ts 导出）；mcpTools.ts 两处记录点使用。

- [ ] **Step 1: 写失败测试**

新建 `tests/utils/extractErrorTextFromResult.test.ts`：

```ts
import { describe, expect, it } from '@jest/globals';
import { extractErrorTextFromResult } from '../../src/utils/serialization.js';

describe('extractErrorTextFromResult', () => {
  it('joins text blocks with newlines', () => {
    const result = {
      content: [
        { type: 'text', text: '查询失败' },
        { type: 'image', data: 'x' },
        { type: 'text', text: 'ORA-00904' },
      ],
      isError: true,
    };
    expect(extractErrorTextFromResult(result)).toBe('查询失败\nORA-00904');
  });

  it('truncates to 2000 characters', () => {
    const result = { content: [{ type: 'text', text: 'a'.repeat(2500) }], isError: true };
    expect(extractErrorTextFromResult(result)).toHaveLength(2000);
  });

  it('returns undefined when there is no text content', () => {
    expect(extractErrorTextFromResult({ content: [] })).toBeUndefined();
    expect(extractErrorTextFromResult({ content: [{ type: 'image' }] })).toBeUndefined();
    expect(extractErrorTextFromResult(undefined)).toBeUndefined();
    expect(extractErrorTextFromResult(null)).toBeUndefined();
  });
});
```

并在 `tests/services/mcpService-source-ip.test.ts:258` 把断言改为提取后的文本（先改，实现后才会通过）：

```ts
        errorMessage: '{"message":"tool failed for test"}',
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm test tests/utils/extractErrorTextFromResult.test.ts tests/services/mcpService-source-ip.test.ts 2>&1 | tail -8`
Expected: FAIL —— 新文件报 `extractErrorTextFromResult` 未导出（或 undefined）；source-ip 报 expected `{"message":"tool failed for test"}` received `Tool returned error response`。

- [ ] **Step 3: 实现**

3a. `src/utils/serialization.ts` 文件末尾追加：

```ts
export const extractErrorTextFromResult = (result: unknown): string | undefined => {
  const content = (
    result as { content?: Array<{ text?: unknown }> } | null | undefined
  )?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts = content
    .map((block) => (typeof block?.text === 'string' ? block.text : undefined))
    .filter((text): text is string => typeof text === 'string');
  if (texts.length === 0) {
    return undefined;
  }
  return texts.join('\n').slice(0, 2000);
};
```

3b. `src/services/mcpTools.ts:44` import 改为：

```ts
import {
  extractErrorTextFromResult,
  formatErrorForLogging,
  summarizeErrorForLogging,
} from '../utils/serialization.js';
```

3c. `:1650` 与 `:2021` 两处（内容相同）`errorMessage: result.isError ? 'Tool returned error response' : undefined,` 各替换为：

```ts
          errorMessage: result.isError
            ? (extractErrorTextFromResult(result) ?? 'Tool returned error response')
            : undefined,
```

（两处缩进不同：`:1650` 处为 10 空格缩进如上，`:2021` 处为 8 空格缩进，替换时保持各自原缩进。）

- [ ] **Step 4: 跑测试确认通过（含回归）**

Run: `pnpm test tests/utils/extractErrorTextFromResult.test.ts tests/services/mcpService-source-ip.test.ts tests/services/activityLoggingService.test.ts 2>&1 | tail -6`
Expected: PASS —— 3 + 4 + 13 = 20 个用例全绿。

- [ ] **Step 5: 构建验证 + 提交**

Run: `pnpm backend:build`（Expected: exit 0）

```bash
git add src/utils/serialization.ts src/services/mcpTools.ts tests/utils/extractErrorTextFromResult.test.ts tests/services/mcpService-source-ip.test.ts
git commit -m "feat(activity): isError 结果的真实报错文本写入错误信息字段"
```

---

## Self-Review 记录

- **Spec 覆盖**：提取/截断/回落 → Task 1 Step 3；两处记录点 → Step 3c；source-ip 断言 → Step 1；提取函数单测 → Step 1；管线零改动、catch 分支不动 → 未触碰 activityLoggingService；2000 上限 → Global Constraints + 测试。
- **占位符扫描**：全部代码步骤含完整代码，无 TBD。
- **类型一致性**：`extractErrorTextFromResult` 在测试与实现中同名同签名。
