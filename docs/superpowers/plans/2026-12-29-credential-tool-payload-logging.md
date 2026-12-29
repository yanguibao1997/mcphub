# 凭据服务器调用入参记录（storeCredentialToolPayload）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增系统设置 `activityLog.storeCredentialToolPayload`（默认 false），开启后凭据模板/请求级凭据服务器的工具调用在活动日志中记录入参（原样）与真实错误信息（sanitize 后）；出参与 staged 调用永不记录。

**Architecture:** 后端在 `ActivityLoggingService.logToolCall` 中把 input/output 拆成独立 `storePayload` 标志并按新开关放行；设置保存路径（serverController）与 admin 投影同步支持新字段；前端仿照现有 `storeToolPayload` 开关在系统设置页加同级开关并接线 SettingsContext；10 个语言文件补齐 3 个新文案键。

**Tech Stack:** TypeScript (ESM, jest) + React (i18next)。设计文档：`docs/superpowers/specs/2026-12-29-credential-tool-payload-logging-design.md`。

## Global Constraints

- 包管理器只用 `pnpm`（仓库声明 `pnpm@10.34.9`）。
- 不手改 `dist/`、`frontend/dist/`、`coverage/`、`servers.json`。
- 新配置默认值必须是 false（未配置 = 现状），升级/回滚零步骤。
- i18n 三个新键必须在全部 10 个语言文件中出现：`ar, en, es, fr, pt-BR, ru, tr, uk, vi, zh`（目录 `locales/`，在仓库根，不在 frontend/ 下）。
- agent shell PATH 可能缺工具链，命令找不到时按 `docs/agents/development.md`（"Agent shell PATH"）导出 PATH；`npx` 缓存 EPERM 时同样见该文档（"Agent shell file sandbox"）。
- 提交信息用仓库惯例：`类型(范围): 中文描述`。

---

### Task 1: 后端核心 —— 开关生效逻辑（types + activityLoggingService）

**Files:**
- Modify: `src/types/index.ts:389-397`（`activityLog` 类型）
- Modify: `src/services/activityLoggingService.ts:82-100`（核心逻辑）+ `:126-132` 附近（新 helper）
- Test: `tests/services/activityLoggingService.test.ts`（文件末尾 `describe` 内追加）

**Interfaces:**
- Consumes: 现有 `getCachedSystemConfig()`（已 mock：`mockGetCachedSystemConfig`）、现有 `logToolCall` 参数结构（`hasCredentialTemplate` / `requestScoped` / `suppressPayload` 布尔）。
- Produces: `activityLog.storeCredentialToolPayload?: boolean`（后续 Task 2/3 依赖此名字）；`logToolCall` 行为变化：开关开启时凭据类调用 input 落库、真实错误落库。

- [ ] **Step 1: 写失败测试**

在 `tests/services/activityLoggingService.test.ts` 最后一个 `it(...)` 之后、`});`（第 179 行 `describe` 收尾）之前追加：

```ts
  describe('storeCredentialToolPayload', () => {
    it.each(['hasCredentialTemplate', 'requestScoped'] as const)(
      'stores input and real error for %s calls when enabled',
      async (credentialFlag) => {
        mockGetCachedSystemConfig.mockReturnValue({
          activityLog: { storeToolPayload: true, storeCredentialToolPayload: true },
        });
        await getActivityLoggingService().logToolCall({
          server: 'archery-mcp',
          tool: 'query_sql',
          duration: 60000,
          status: 'error',
          input: { sql: 'SELECT 1 FROM dual' },
          output: { rows: 'echo-must-stay-omitted' },
          errorMessage: 'MCP error -32001: TimeoutError: Request timed out',
          [credentialFlag]: true,
        });

        const persisted = mockCreate.mock.calls[0][0];
        expect(persisted.input).toContain('SELECT 1 FROM dual');
        expect(persisted.input).not.toContain('_omitted');
        expect(persisted.output).toContain('_omitted');
        expect(persisted.output).toContain('security policy');
        expect(persisted.errorMessage).toBe(
          'MCP error -32001: TimeoutError: Request timed out',
        );
        expect(JSON.stringify(persisted)).not.toContain('echo-must-stay-omitted');
      },
    );

    it('still omits staged payloads (suppressPayload) when enabled', async () => {
      mockGetCachedSystemConfig.mockReturnValue({
        activityLog: { storeToolPayload: true, storeCredentialToolPayload: true },
      });
      await getActivityLoggingService().logToolCall({
        server: 'staged-server',
        tool: 'stage',
        duration: 1,
        status: 'success',
        input: { ref: 'mcpfile://never-store-ref' },
        hasCredentialTemplate: true,
        suppressPayload: true,
      });

      const persisted = mockCreate.mock.calls[0][0];
      expect(persisted.input).toBe('[staged payload omitted]');
      expect(JSON.stringify(persisted)).not.toContain('mcpfile://never-store-ref');
    });

    it('still omits credential input when the master storeToolPayload switch is off', async () => {
      mockGetCachedSystemConfig.mockReturnValue({
        activityLog: { storeToolPayload: false, storeCredentialToolPayload: true },
      });
      await getActivityLoggingService().logToolCall({
        server: 'archery-mcp',
        tool: 'query_sql',
        duration: 1,
        status: 'error',
        input: { sql: 'master-off-must-not-store' },
        output: { ok: true },
        errorMessage: 'upstream failure detail',
        hasCredentialTemplate: true,
      });

      const persisted = mockCreate.mock.calls[0][0];
      expect(persisted.input).toContain('_omitted');
      expect(persisted.input).not.toContain('master-off-must-not-store');
      // 错误信息只受新开关约束，不受总开关约束（对齐非凭据调用的现有行为）。
      expect(persisted.errorMessage).toBe('upstream failure detail');
    });

    it('keeps masking when the switch is unset even with storeToolPayload true', async () => {
      mockGetCachedSystemConfig.mockReturnValue({ activityLog: { storeToolPayload: true } });
      await getActivityLoggingService().logToolCall({
        server: 'archery-mcp',
        tool: 'query_sql',
        duration: 1,
        status: 'error',
        input: { sql: 'unset-must-mask' },
        output: { ok: true },
        errorMessage: 'MCP error -32001: TimeoutError',
        hasCredentialTemplate: true,
      });

      const persisted = mockCreate.mock.calls[0][0];
      expect(persisted.input).toContain('_omitted');
      expect(persisted.input).toContain('security policy');
      expect(persisted.errorMessage).toBe('Credential-templated server tool call failed');
      expect(JSON.stringify(persisted)).not.toContain('unset-must-mask');
    });
  });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm test tests/services/activityLoggingService.test.ts`
Expected: FAIL —— 新增 7 个用例中，`stores input and real error...` 两条报 `expect(persisted.input).toContain('SELECT 1 FROM dual')` 失败（实际是 `_omitted`），其余两条 suppress/master-off 用例的 input 断言可能侥幸通过但 errorMessage 断言必失败。

- [ ] **Step 3: 实现最小改动**

3a. `src/types/index.ts` —— 在 `activityLog` 定义（约 393-395 行）`storeToolPayload?: boolean;` 之后加：

```ts
    // Whether to store the *input* payload and the real error message of
    // credential-templated / request-scoped tool calls in activity logs.
    // Output payloads stay omitted. Defaults to false (metadata only).
    storeCredentialToolPayload?: boolean;
```

3b. `src/services/activityLoggingService.ts` —— 把 `logToolCall` 中 `try {` 后的整段（原 82-100 行，从 `// Credential-protected calls are metadata-only...` 注释到 `errorMessage` 赋值结束）替换为：

```ts
      // Credential-protected calls are metadata-only because upstream responses can echo or
      // transform secrets in ways field-level redaction cannot reliably detect. The
      // activityLog.storeCredentialToolPayload switch explicitly opts a deployment into
      // storing the *input* of such calls (plus the real error text); output stays omitted.
      const sensitiveCredentials = params.hasCredentialTemplate || params.requestScoped;
      const suppress = params.suppressPayload === true;
      const masterStore = this.shouldStoreToolPayload() && !suppress;
      const credentialStore = this.shouldStoreCredentialToolPayload();
      const storeInput = masterStore && (!sensitiveCredentials || credentialStore);
      const storeOutput = masterStore && !sensitiveCredentials;
      const omittedPayload = sensitiveCredentials
        ? CREDENTIAL_TEMPLATE_PAYLOAD_OMITTED
        : suppress
          ? STAGING_PAYLOAD_OMITTED
          : PAYLOAD_OMITTED;
      const errorMessage = params.errorMessage
        ? sensitiveCredentials && !credentialStore
          ? params.requestScoped
            ? REQUEST_SCOPED_CREDENTIAL_ERROR
            : CREDENTIAL_TEMPLATE_ERROR
          : sanitizeStringForLogging(params.errorMessage)
        : undefined;
```

并把 `activity` 对象里两行 serialize 改为分别传标志：

```ts
        input: this.serializePayload(params.input, storeInput, omittedPayload),
        output: this.serializePayload(params.output, storeOutput, omittedPayload),
```

3c. 同文件，在 `shouldStoreToolPayload()` 方法之后加：

```ts
  /**
   * Whether to persist tool call inputs (and the real error text) for
   * credential-templated / request-scoped calls. Defaults to false: the
   * credential-omission policy stays on unless a deployment opts in.
   */
  private shouldStoreCredentialToolPayload(): boolean {
    return getCachedSystemConfig()?.activityLog?.storeCredentialToolPayload === true;
  }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm test tests/services/activityLoggingService.test.ts`
Expected: PASS —— 原有 6 个用例 + 新增 7 个用例全绿（原有用例验证开关关闭路径未回归）。

- [ ] **Step 5: 提交**

```bash
git add src/types/index.ts src/services/activityLoggingService.ts tests/services/activityLoggingService.test.ts
git commit -m "feat(activity): 活动日志支持记录凭据服务器的调用入参与真实错误"
```

---

### Task 2: 设置保存与 admin 投影（serverController + projections）

**Files:**
- Modify: `src/controllers/serverController.ts:3246`（有效性判断）、`:4097-4101`（写入 systemConfig）
- Modify: `src/services/adminMcp/projections.ts:241` 之后（投影新字段）
- Test: `tests/services/adminMcp/projections.test.ts`（`projectSystemConfig` describe 内追加）

**Interfaces:**
- Consumes: Task 1 定义的 `activityLog.storeCredentialToolPayload?: boolean`；现有 `projectSystemConfig(config)` 返回对象的扁平字段风格。
- Produces: 投影字段 `activityLogStoresCredentialToolPayload: boolean`；设置 API 接受 `activityLog.storeCredentialToolPayload` 布尔。

- [ ] **Step 1: 写失败测试**

在 `tests/services/adminMcp/projections.test.ts` 的 `projectSystemConfig` describe 内现有 `it` 之后追加：

```ts
  it('reports credential tool payload logging as off by default and on when set', () => {
    const off = projectSystemConfig({});
    expect(off.activityLogStoresToolPayload).toBe(true);
    expect(off.activityLogStoresCredentialToolPayload).toBe(false);

    const on = projectSystemConfig({
      activityLog: { storeToolPayload: true, storeCredentialToolPayload: true },
    });
    expect(on.activityLogStoresCredentialToolPayload).toBe(true);
  });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm test tests/services/adminMcp/projections.test.ts`
Expected: FAIL —— `expect(off.activityLogStoresCredentialToolPayload).toBe(false)` 得到 `undefined`。

- [ ] **Step 3: 实现**

3a. `src/services/adminMcp/projections.ts:241` 之后加一行：

```ts
    activityLogStoresCredentialToolPayload:
      systemConfig.activityLog?.storeCredentialToolPayload === true,
```

3b. `src/controllers/serverController.ts:3246` 替换为：

```ts
    const hasActivityLogUpdate =
      activityLog &&
      (typeof activityLog.storeToolPayload === 'boolean' ||
        typeof activityLog.storeCredentialToolPayload === 'boolean');
```

3c. 同文件 `:4097-4101` 的 `if (activityLog && typeof activityLog.storeToolPayload === 'boolean') {...}` 块之后加：

```ts
    if (activityLog && typeof activityLog.storeCredentialToolPayload === 'boolean') {
      systemConfig.activityLog = {
        ...systemConfig.activityLog,
        storeCredentialToolPayload: activityLog.storeCredentialToolPayload,
      };
    }
```

**关于 controller 测试的说明（有意偏离 spec 测试节）：** 不为设置保存路径新写 controller 测试 —— 该改动是与 `storeToolPayload` 完全相同的布尔接线（两处 typeof 判断 + 一处展开写入），现有 controller 测试脚手架需十几个 Dao mock，为此布尔字段搭建成本远高于其风险；行为正确性由 Task 1 的服务层用例（开关读取逻辑所在处）+ `pnpm backend:build` 类型检查覆盖。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm test tests/services/adminMcp/projections.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/controllers/serverController.ts src/services/adminMcp/projections.ts tests/services/adminMcp/projections.test.ts
git commit -m "feat(settings): 设置保存与 admin 投影支持 storeCredentialToolPayload"
```

---

### Task 3: 前端接线（settingsTypes + SettingsContext + GeneralSettingsSection）

**Files:**
- Modify: `frontend/src/contexts/settingsTypes.ts:21`、`:214-216`、`:259`
- Modify: `frontend/src/contexts/SettingsContext.tsx:317`、`:531-533` 之后、`:896-906` 之后、`:1071,1095`（RuntimeSettings 值+依赖）、`:1135,1173`（Actions 值+依赖）
- Modify: `frontend/src/components/settings/GeneralSettingsSection.tsx:38-46`、`:50` 附近、`:139-142`、`:309-317` 之后

**Interfaces:**
- Consumes: 后端设置 API 接受 `activityLog.storeCredentialToolPayload`（Task 2）；现有 `runSystemConfigUpdate(sectionKey, patch, optimistic, errorKey, fallback)` 签名。
- Produces: `useRuntimeSettings().storeCredentialToolPayload`（boolean）与 `useSettingsActions().updateStoreCredentialToolPayload(value: boolean)`；设置键 `'storeCredentialToolPayload'`（进入 section-saving 联合类型）。

- [ ] **Step 1: settingsTypes.ts 三处**

`frontend/src/contexts/settingsTypes.ts`:

21 行联合类型，`| 'storeToolPayload'` 后加：

```ts
  | 'storeCredentialToolPayload'
```

214-216 行 `activityLog` 接口加字段：

```ts
    activityLog?: {
      storeToolPayload?: boolean;
      storeCredentialToolPayload?: boolean;
    };
```

259 行 `RuntimeSettingsContextValue`（`storeToolPayload: boolean;` 后）加：

```ts
  storeCredentialToolPayload: boolean;
```

- [ ] **Step 2: SettingsContext.tsx 五处**

2a. 317 行 state 声明后加：

```tsx
  const [storeCredentialToolPayload, setStoreCredentialToolPayload] = useState<boolean>(false);
```

2b. 531-533 行加载块之后加：

```tsx
      if (
        data.success &&
        data.data?.systemConfig?.activityLog?.storeCredentialToolPayload !== undefined
      ) {
        setStoreCredentialToolPayload(data.data.systemConfig.activityLog.storeCredentialToolPayload);
      }
```

2c. `updateStoreToolPayload` useCallback（896-906 行）之后加：

```tsx
  const updateStoreCredentialToolPayload = useCallback(
    async (value: boolean) =>
      runSystemConfigUpdate(
        'storeCredentialToolPayload',
        { activityLog: { storeCredentialToolPayload: value } },
        () => setStoreCredentialToolPayload(value),
        'settings.storeCredentialToolPayloadUpdateFailed',
        'Failed to update credential tool payload logging setting',
      ),
    [runSystemConfigUpdate],
  );
```

2d. RuntimeSettings 值对象与依赖数组（`storeToolPayload,` 出现的 ~1071 和 ~1095 两处）都在其后加：

```tsx
      storeCredentialToolPayload,
```

2e. Actions 值对象与依赖数组（`updateStoreToolPayload,` 出现的 ~1135 和 ~1173 两处）都在其后加：

```tsx
      updateStoreCredentialToolPayload,
```

- [ ] **Step 3: GeneralSettingsSection.tsx 四处**

3a. `useRuntimeSettings()` 解构（38-46 行）`storeToolPayload,` 后加 `storeCredentialToolPayload,`；方法解构（~50 行）`updateStoreToolPayload,` 后加 `updateStoreCredentialToolPayload,`。
3b. `togglesBusy`（139-142 行）加一行：

```tsx
    isSectionSaving('storeCredentialToolPayload');
```

（即 `isSectionSaving('storeToolPayload') ||` 之后接它，句尾分号随原行。）
3c. `store-tool-payload` 的 `SettingsToggleRow`（309-316 行）之后加：

```tsx
            <SettingsToggleRow
              id="store-credential-tool-payload"
              label={t('settings.storeCredentialToolPayload')}
              description={t('settings.storeCredentialToolPayloadDescription')}
              checked={storeCredentialToolPayload}
              disabled={togglesBusy}
              onCheckedChange={(checked) => void updateStoreCredentialToolPayload(checked)}
            />
```

- [ ] **Step 4: 类型检查**

Run: `node node_modules/typescript/bin/tsc -p frontend/tsconfig.json --noEmit`
Expected: exit 0，无输出。（此步同时暴露 Step 1-3 的任何接线遗漏。）

- [ ] **Step 5: 提交**

```bash
git add frontend/src/contexts/settingsTypes.ts frontend/src/contexts/SettingsContext.tsx frontend/src/components/settings/GeneralSettingsSection.tsx
git commit -m "feat(frontend): 系统设置页新增凭据调用入参记录开关"
```

---

### Task 4: i18n —— 10 种语言补齐 3 个文案键

**Files:**
- Modify: `locales/ar.json`, `locales/en.json`, `locales/es.json`, `locales/fr.json`, `locales/pt-BR.json`, `locales/ru.json`, `locales/tr.json`, `locales/uk.json`, `locales/vi.json`, `locales/zh.json`

**Interfaces:**
- Consumes: 键名 `settings.storeCredentialToolPayload` / `settings.storeCredentialToolPayloadDescription` / `settings.storeCredentialToolPayloadUpdateFailed`（Task 3 组件与 Context 已引用）。
- Produces: 无（纯文案）。

- [ ] **Step 1: 定位锚点**

每个语言文件里都有 `"storeToolPayloadUpdateFailed"` 行（en.json 在 1584 行附近，`settings` 对象内）。用 `grep -n storeToolPayloadUpdateFailed locales/<lang>.json` 确认行号，然后在该行之后插入 3 个新键（注意保持 JSON 逗号合法：锚点行原有尾逗号保留，新键除最后一个外都带尾逗号；若锚点行是 settings 对象最后一个键无尾逗号，则给锚点行补逗号）。

- [ ] **Step 2: 逐语言插入**

en.json:

```json
    "storeCredentialToolPayload": "Log Credential Server Call Inputs",
    "storeCredentialToolPayloadDescription": "When enabled, tool call inputs to credential-templated or per-user credential servers are stored in activity logs together with the real error message, so you can audit what each call actually sent (e.g. the executed SQL). Outputs are never stored.",
    "storeCredentialToolPayloadUpdateFailed": "Failed to update credential tool payload logging setting",
```

zh.json:

```json
    "storeCredentialToolPayload": "记录凭据服务器调用入参",
    "storeCredentialToolPayloadDescription": "开启后，凭据模板或个人凭据服务器的工具调用会在活动日志中记录入参和真实错误信息，便于审计每次调用实际发送的内容（例如执行的 SQL）。出参仍不会记录。",
    "storeCredentialToolPayloadUpdateFailed": "更新凭据调用入参记录设置失败",
```

es.json:

```json
    "storeCredentialToolPayload": "Registrar entradas de llamadas de servidores con credenciales",
    "storeCredentialToolPayloadDescription": "Cuando está activado, se guardan en los registros de actividad las entradas de las llamadas a herramientas de servidores con plantillas de credenciales o credenciales por usuario, junto con el mensaje de error real, lo que permite auditar qué envió cada llamada (por ejemplo, el SQL ejecutado). Las salidas nunca se guardan.",
    "storeCredentialToolPayloadUpdateFailed": "Error al actualizar la configuración de registro de entradas de herramientas con credenciales",
```

fr.json:

```json
    "storeCredentialToolPayload": "Consigner les entrées des appels aux serveurs à identifiants",
    "storeCredentialToolPayloadDescription": "Une fois activé, ce paramètre enregistre dans le journal d'activité les entrées des appels d'outils vers les serveurs à modèles d'identifiants ou identifiants par utilisateur, ainsi que le véritable message d'erreur, afin de pouvoir auditer ce que chaque appel a réellement envoyé (par ex. le SQL exécuté). Les sorties ne sont jamais enregistrées.",
    "storeCredentialToolPayloadUpdateFailed": "Échec de la mise à jour du paramètre de consignation des entrées d'outils à identifiants",
```

pt-BR.json:

```json
    "storeCredentialToolPayload": "Registrar entradas de chamadas de servidores com credenciais",
    "storeCredentialToolPayloadDescription": "Quando ativado, as entradas das chamadas de ferramentas para servidores com modelos de credenciais ou credenciais por usuário são armazenadas nos logs de atividade, junto com a mensagem de erro real, permitindo auditar o que cada chamada enviou (ex.: o SQL executado). As saídas nunca são armazenadas.",
    "storeCredentialToolPayloadUpdateFailed": "Falha ao atualizar a configuração de registro de entradas de ferramentas com credenciais",
```

ru.json:

```json
    "storeCredentialToolPayload": "Записывать входные данные вызовов серверов с учётными данными",
    "storeCredentialToolPayloadDescription": "Если включено, входные данные вызовов инструментов к серверам с шаблонами учётных данных или персональными учётными данными сохраняются в журнале активности вместе с реальным сообщением об ошибке — можно проверить, что именно отправил каждый вызов (например, выполненный SQL). Выходные данные не сохраняются.",
    "storeCredentialToolPayloadUpdateFailed": "Не удалось обновить настройку записи входных данных вызовов инструментов",
```

tr.json:

```json
    "storeCredentialToolPayload": "Kimlik bilgili sunucu çağrı girdilerini kaydet",
    "storeCredentialToolPayloadDescription": "Etkinleştirildiğinde, kimlik bilgisi şablonlu veya kullanıcı başına kimlik bilgili sunuculara yapılan araç çağrılarının girdileri, gerçek hata mesajıyla birlikte etkinlik günlüklerine kaydedilir; böylece her çağrının gerçekte ne gönderdiğini (ör. çalıştırılan SQL) denetleyebilirsiniz. Çıktılar asla kaydedilmez.",
    "storeCredentialToolPayloadUpdateFailed": "Kimlik bilgili araç girdisi kaydetme ayarı güncellenemedi",
```

uk.json:

```json
    "storeCredentialToolPayload": "Записувати вхідні дані викликів серверів з обліковими даними",
    "storeCredentialToolPayloadDescription": "Якщо увімкнено, вхідні дані викликів інструментів до серверів із шаблонами облікових даних або персональними обліковими даними зберігаються в журналі активності разом із справжнім повідомленням про помилку — можна перевірити, що саме надіслав кожен виклик (наприклад, виконаний SQL). Вихідні дані не зберігаються.",
    "storeCredentialToolPayloadUpdateFailed": "Не вдалося оновити налаштування запису вхідних даних викликів інструментів",
```

vi.json:

```json
    "storeCredentialToolPayload": "Ghi lại dữ liệu đầu vào của lệnh gọi máy chủ có thông tin xác thực",
    "storeCredentialToolPayloadDescription": "Khi bật, dữ liệu đầu vào của các lệnh gọi công cụ đến máy chủ có mẫu thông tin xác thực hoặc thông tin xác thực theo người dùng sẽ được lưu vào nhật ký hoạt động cùng với thông báo lỗi thực tế, giúp kiểm toán mỗi lệnh gọi đã gửi gì (ví dụ: SQL đã thực thi). Dữ liệu đầu ra không bao giờ được lưu.",
    "storeCredentialToolPayloadUpdateFailed": "Không thể cập nhật cài đặt ghi dữ liệu đầu vào của công cụ có thông tin xác thực",
```

ar.json:

```json
    "storeCredentialToolPayload": "تسجيل مدخلات استدعاءات خوادم بيانات الاعتماد",
    "storeCredentialToolPayloadDescription": "عند التمكين، تُحفظ مدخلات استدعاءات الأدوات إلى الخوادم ذات قوالب بيانات الاعتماد أو بيانات الاعتماد لكل مستخدم في سجلات النشاط مع رسالة الخطأ الحقيقية، مما يتيح تدقيق ما أرسلته كل استدعاء فعليًا (مثل SQL المنفَّذ). المخرجات لا تُحفظ أبدًا.",
    "storeCredentialToolPayloadUpdateFailed": "فشل تحديث إعداد تسجيل مدخلات أدوات بيانات الاعتماد",
```

- [ ] **Step 3: 验证 10 文件键齐全且 JSON 合法**

Run: `grep -L "storeCredentialToolPayloadDescription" locales/*.json; for f in locales/*.json; do node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" || echo "INVALID: $f"; done`
Expected: 第一条命令无输出（没有缺键文件），第二条无 INVALID。

- [ ] **Step 4: 提交**

```bash
git add locales/*.json
git commit -m "fix(i18n): 为全部 10 种语言补齐凭据调用入参记录的 3 个文案键"
```

---

### Task 5: 全量验证

**Files:** 无新改动（只验证；发现问题则修复后重跑本任务）。

- [ ] **Step 1: 后端测试（目标文件 + 相关面）**

Run: `pnpm test tests/services/activityLoggingService.test.ts tests/services/adminMcp/projections.test.ts`
Expected: PASS（13 个服务层用例 + projections 用例）。

- [ ] **Step 2: 后端构建**

Run: `pnpm backend:build`
Expected: exit 0。

- [ ] **Step 3: 前端类型检查 + 构建**

Run: `node node_modules/typescript/bin/tsc -p frontend/tsconfig.json --noEmit && pnpm frontend:build`
Expected: 两条均 exit 0。

- [ ] **Step 4: git 状态干净确认**

Run: `git status --short && git log --oneline -5`
Expected: 工作区干净；历史含 Task 1-4 的 4 个提交。

---

## Self-Review 记录

- **Spec 覆盖**：行为表 5 行 → Task 1（input/output/error/suppress/requestScoped 全部有用例）；配置键+默认值 → Task 1/3；保存路径+投影 → Task 2；前端开关+接线 → Task 3；i18n → Task 4；兼容性（默认关、无迁移）→ Task 1 默认值断言 + 无 DB 改动。spec 测试节中"controller 保存往返用例"有意省略，理由已在 Task 2 Step 3 注明。
- **占位符扫描**：所有代码步骤含完整代码，无 TBD/TODO。
- **类型一致性**：`storeCredentialToolPayload` / `activityLogStoresCredentialToolPayload` / `updateStoreCredentialToolPayload` / `'storeCredentialToolPayload'`（section 键）在 Task 1-4 中拼写一致；投影断言 `activityLogStoresToolPayload` 默认 true 与实现 `!== false` 一致。
