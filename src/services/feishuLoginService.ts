import fs from 'node:fs';
import { logger } from '../utils/logger.js';
import { withServerConfigLock } from './serverConfigLock.js';
import { credentialSlotId, validateCredentialTemplate } from '../utils/credentialTemplate.js';
import { saveCredentialBinding } from './credentialBindingService.js';
import type {
  FeishuLoginIdentity,
  FeishuLoginPhase,
  FeishuLoginStatus,
} from '../types/index.js';
import type { ServerConfigWithName } from '../dao/index.js';

// One-click Feishu authorization: a server-side headless browser walks the
// coverage platform login (QR relay), captures the platform token and stores it
// as the acting user's credential binding. The browser context is ephemeral and
// memory-only: it is destroyed on completion, cancellation or timeout and is
// never persisted to disk. Collected Feishu passwords are not supported by
// design - the user always scans the QR with their own device.

const PLATFORM_LOGIN_URL =
  process.env.MCPHUB_FEISHU_LOGIN_PLATFORM_URL ??
  'https://demo-coverage-rate-inner.yunlu-tech.cn/login';
const PLATFORM_ORIGIN = new URL(PLATFORM_LOGIN_URL).origin;
const SERVER_NAME = process.env.MCPHUB_FEISHU_LOGIN_SERVER ?? 'coverage-flow';
const TOKEN_SLOT_NAME = process.env.MCPHUB_FEISHU_LOGIN_TOKEN_SLOT ?? 'COVERAGE_FLOW_TOKEN';
const TOKEN_STORAGE_KEY = process.env.MCPHUB_FEISHU_LOGIN_STORAGE_KEY ?? 'SOY_token';
const MAX_CONCURRENT = Number(process.env.MCPHUB_FEISHU_LOGIN_MAX_CONCURRENT ?? 3);
const OVERALL_TIMEOUT_MS = Number(process.env.MCPHUB_FEISHU_LOGIN_TIMEOUT_MS ?? 240_000);
// The SPA retries a failed exchange internally (a transient /coverage-auth/login
// failure landed the token ~29s after the redirect), so keep polling well past
// the 30s first-attempt window.
const TOKEN_WAIT_MS = Number(process.env.MCPHUB_FEISHU_LOGIN_TOKEN_WAIT_MS ?? 90_000);
const QR_REFRESH_MS = 8_000;
const FEISHU_HOST_RE = /feishu\.cn|larksuite\.com|larksuite\.cn/;
const QR_SELECTORS = [
  'canvas',
  'img[src^="data:"]',
  'img[src*="qrcode"]',
  '[class*="qrcode"] img',
  '[class*="qr"] canvas',
];
// Consent may only be clicked on the OAuth authorize page. The QR login page also
// contains 授权 wording elsewhere, so text matching alone would click the wrong
// element and stall the flow.
const CONSENT_PATH_HINT = '/authen/v1/authorize';
// The consent page also contains 「应用授权管理」, which contains the substring
// 授权 and precedes the real button in DOM order — substring has-text() picks it
// and the flow stalls forever. Match exact text only.
const CONSENT_SELECTORS = [
  'button:text-is("授权")',
  'button:text-is("同意")',
  'button:text-is("授权并登录")',
  '[role="button"]:text-is("授权")',
  'a:text-is("授权")',
];
// The expiry UI is a 「刷新二维码」 overlay painted over the dimmed canvas — there is
// no 「二维码已失效」 text element to wait for (verified against the live page).
const QR_EXPIRED_TEXTS = ['text=刷新二维码', 'text=二维码已失效', 'text=点击刷新'];
const QR_REFRESH_LINK_TEXTS = ['text=刷新二维码', 'text=点击刷新', 'text=刷新'];
// The login page is a slow SPA (~30s cold) and networkidle never settles, so the
// warm pool pre-opens the page (holding no user session) and flows reuse it.
const LOGIN_BUTTON_SELECTORS = [
  'text=飞书一键登录',
  'text=飞书登录',
  'button:has-text("飞书")',
  'a:has-text("飞书")',
];
const WARM_TTL_MS = Number(process.env.MCPHUB_FEISHU_LOGIN_WARM_TTL_MS ?? 300_000);
// Platform returns one of these codes on success (mirrors the coverage-flow MCP client).
const SUCCESS_CODES = new Set(['1', '0', 1, 0]);

const TERMINAL_PHASES: ReadonlySet<FeishuLoginPhase> = new Set([
  'done',
  'error',
  'cancelled',
  'timeout',
]);

export class FeishuLoginError extends Error {
  constructor(
    readonly code: 'unsupported' | 'conflict' | 'limit' | 'unavailable' | 'cancelled' | 'timeout',
    message: string,
  ) {
    super(message);
  }
}

interface FeishuLoginSession {
  username: string;
  serverName: string;
  phase: FeishuLoginPhase;
  message: string;
  qrImage: string | null;
  identity: FeishuLoginIdentity | null;
  error?: string;
  startedAt: string;
  updatedAt: string;
  deadlineAt: number;
  cancel: AbortController;
  browser?: { close: () => Promise<void> };
}

const sessions = new Map<string, FeishuLoginSession>();

export const isFeishuLoginSupported = (serverName: string): boolean =>
  process.env.MCPHUB_FEISHU_LOGIN_ENABLED !== 'false' &&
  serverName === (process.env.MCPHUB_FEISHU_LOGIN_SERVER ?? SERVER_NAME);

const CHROME_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
];

export const resolveChromeExecutable = (): string | null => {
  const override = process.env.MCPHUB_FEISHU_LOGIN_CHROME;
  for (const candidate of [override, ...CHROME_CANDIDATES]) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
};

// The localStorage entry holds a JSON string such as {"access_token":"..."} or a raw token.
export const extractPlatformToken = (localStorageValue: string | null): string | null => {
  if (!localStorageValue) return null;
  try {
    const parsed = JSON.parse(localStorageValue) as Record<string, unknown>;
    const value = parsed.access_token ?? parsed.token ?? parsed.value;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return localStorageValue.trim() || null;
  }
};

export const mapPlatformIdentity = (data: unknown): FeishuLoginIdentity => {
  const record = (data ?? {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
  };
  return { userName: pick('userName', 'name', 'nickname'), userCode: pick('userCode', 'username', 'userId') };
};

const setPhase = (session: FeishuLoginSession, phase: FeishuLoginPhase, message?: string) => {
  session.phase = phase;
  if (message !== undefined) session.message = message;
  session.updatedAt = new Date().toISOString();
  logger.info('Feishu login phase advanced', {
    username: session.username,
    serverName: session.serverName,
    phase,
  });
};

const ensureActive = (session: FeishuLoginSession): void => {
  if (session.cancel.signal.aborted)
    throw new FeishuLoginError('cancelled', 'Feishu authorization cancelled');
  if (Date.now() > session.deadlineAt)
    throw new FeishuLoginError('timeout', 'Feishu authorization timed out');
};

// Minimal structural typing keeps playwright-core out of the public surface and testable.
interface FlowPage {
  url: () => string;
  goto: (
    url: string,
    options?: { waitUntil?: 'load' | 'domcontentloaded' | 'commit'; timeout?: number },
  ) => Promise<unknown>;
  locator: (selector: string) => {
    first: () => {
      isVisible: () => Promise<boolean>;
      click: () => Promise<void>;
      screenshot: () => Promise<Buffer>;
      evaluate: (fn: (element: unknown) => boolean) => Promise<boolean>;
    };
  };
  screenshot: (options?: { fullPage?: boolean }) => Promise<Buffer>;
  waitForURL: (pattern: RegExp, options?: { timeout?: number }) => Promise<unknown>;
  waitForTimeout: (ms: number) => Promise<void>;
  evaluate: <T>(fn: (key: string) => T, key: string) => Promise<T>;
  on: (
    event: 'response',
    handler: (response: { url: () => string; status: () => number; text: () => Promise<string> }) => void,
  ) => void;
}

interface FlowContext {
  pages: () => FlowPage[];
  newPage: () => Promise<FlowPage>;
}

export const isConsentPath = (url: string): boolean => {
  try {
    return new URL(url).pathname.includes(CONSENT_PATH_HINT);
  } catch {
    return false;
  }
};

// The authorize/login URLs embed the platform origin inside redirect_uri query
// params, so the platform check must compare hosts, not substrings.
export const isPlatformUrl = (url: string): boolean => {
  try {
    return new URL(url).host === new URL(PLATFORM_ORIGIN).host;
  } catch {
    return false;
  }
};

// A freshly mounted QR canvas is visible but blank (the feishu SDK paints it a
// few seconds later), so only capture elements that actually hold an image.
const qrElementPainted = (element: {
  evaluate: (fn: (element: unknown) => boolean) => Promise<boolean>;
}): Promise<boolean> =>
  element
    .evaluate((raw) => {
      const n = raw as {
        width?: number;
        height?: number;
        naturalWidth?: number;
        naturalHeight?: number;
        toDataURL?: () => string;
      };
      const w = n.width ?? n.naturalWidth ?? 0;
      const h = n.height ?? n.naturalHeight ?? 0;
      if (w < 40 || h < 40) return false;
      try {
        return n.toDataURL ? n.toDataURL().length > 1500 : true;
      } catch {
        return true;
      }
    })
    .catch(() => false);

const captureQr = async (session: FeishuLoginSession, page: FlowPage): Promise<void> => {
  for (const selector of QR_SELECTORS) {
    try {
      const element = page.locator(selector).first();
      if (!(await element.isVisible())) continue;
      if (!(await qrElementPainted(element))) continue;
      const buffer = await element.screenshot();
      session.qrImage = buffer.toString('base64');
      return;
    } catch {
      // Try the next selector; a missing QR element is not fatal.
    }
  }
  try {
    const buffer = await page.screenshot({ fullPage: true });
    session.qrImage = buffer.toString('base64');
  } catch (error) {
    logger.warn('Feishu login QR capture failed', {
      username: session.username,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

// Wait for the QR element to render, then capture just that element quickly.
const waitAndCaptureQr = async (session: FeishuLoginSession, page: FlowPage): Promise<void> => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    ensureActive(session);
    for (const selector of QR_SELECTORS) {
      const element = page.locator(selector).first();
      if (!(await element.isVisible().catch(() => false))) continue;
      if (!(await qrElementPainted(element))) continue;
      try {
        session.qrImage = (await element.screenshot()).toString('base64');
        return;
      } catch {
        // Fall through to the next selector.
      }
    }
    await page.waitForTimeout(300);
  }
  await captureQr(session, page);
};

// ---- Warm pool -------------------------------------------------------------
// Pre-opened login page holding NO user session (never clicked), so consuming
// it skips the ~30s SPA cold load. Destroyed when stale or consumed-then-closed.

interface WarmSlot {
  browser: { close: () => Promise<void> };
  context: FlowContext;
  page: FlowPage;
  createdAt: number;
}

let warmSlot: WarmSlot | null = null;
let warming = false;

const discardWarmSlot = async (): Promise<void> => {
  const slot = warmSlot;
  warmSlot = null;
  await slot?.browser.close().catch(() => {});
};

export const warmUpFeishuLoginPage = async (): Promise<void> => {
  if (process.env.MCPHUB_FEISHU_LOGIN_ENABLED === 'false') return;
  if (!resolveChromeExecutable()) return;
  if (warmSlot) {
    if (Date.now() - warmSlot.createdAt <= WARM_TTL_MS) return;
    await discardWarmSlot();
  }
  if (warming) return;
  warming = true;
  try {
    const { chromium } = await import('playwright-core');
    const executablePath = resolveChromeExecutable();
    if (!executablePath) return;
    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      viewport: { width: 1366, height: 850 },
      deviceScaleFactor: 2,
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    await page.goto(PLATFORM_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const deadline = Date.now() + 40_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (await findFirstVisible(page, LOGIN_BUTTON_SELECTORS)) {
        ready = true;
        break;
      }
      await page.waitForTimeout(500);
    }
    if (!ready) throw new Error('预热页面未出现「飞书一键登录」按钮');
    warmSlot = { browser, context, page, createdAt: Date.now() };
    logger.info('Feishu login warm page ready');
  } catch (error) {
    logger.warn('Feishu login warm-up failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    warming = false;
  }
};

const takeWarmSlot = (): WarmSlot | null => {
  const slot = warmSlot;
  if (!slot) return null;
  warmSlot = null;
  if (
    Date.now() - slot.createdAt > WARM_TTL_MS ||
    !/\/login/.test(slot.page.url())
  ) {
    void slot.browser.close().catch(() => {});
    return null;
  }
  return slot;
};

// Coverage API lives on a DIFFERENT host than the frontend SPA (the axios layer
// switches baseURL for isCoverage requests): /processflow/… on the API host.
// Using the frontend origin for /coverage-auth/me returns HTTP 405.
const PLATFORM_API_BASE =
  process.env.MCPHUB_FEISHU_LOGIN_API_BASE ??
  'https://demo-process-flow-inner.yunlu-tech.cn/processflow';
const platformApiUrl = (path: string): URL =>
  new URL(`${PLATFORM_API_BASE.replace(/\/$/, '')}${path}`);

// Coverage-feishu mode stores the token itself as the refresh key
// (POST /auth/refreshToken?keyToken=<token>). Probe-only here: rotation
// semantics are unverified, so callers decide whether to adopt the new token.
export const tryPlatformTokenRefresh = async (token: string): Promise<string | null> => {
  try {
    const url = platformApiUrl('/auth/refreshToken');
    url.searchParams.set('keyToken', token);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: token }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await response.json().catch(() => null)) as
      | { code?: string | number; status?: string | number; data?: { token?: unknown } }
      | null;
    const code = json?.code ?? json?.status;
    const success =
      response.ok && (code === undefined || SUCCESS_CODES.has(code as string | number));
    const next = json?.data?.token;
    if (!success || typeof next !== 'string' || !next.trim()) return null;
    return next.trim();
  } catch {
    return null;
  }
};

const validatePlatformToken = async (token: string): Promise<FeishuLoginIdentity> => {
  const response = await fetch(platformApiUrl('/coverage-auth/me'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      authtoken: token,
      'x-access-token': token,
    },
    // The SPA posts {"unused":0}; mirror it so any body validation matches.
    body: JSON.stringify({ unused: 0 }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await response.json().catch(() => null)) as
    | { code?: string | number; status?: string | number; data?: unknown; msg?: string }
    | null;
  const code = json?.code ?? json?.status;
  const success =
    response.ok && (code === undefined || SUCCESS_CODES.has(code as string | number));
  if (!success)
    throw new Error(`平台 token 校验失败（${code !== undefined ? `code=${code}` : `HTTP ${response.status}`}）`);
  return mapPlatformIdentity(json?.data ?? json);
};

const runFlow = async (session: FeishuLoginSession, server: ServerConfigWithName): Promise<void> => {
  const { chromium } = await import('playwright-core');
  const executablePath = resolveChromeExecutable();
  if (!executablePath)
    throw new FeishuLoginError('unavailable', '未找到可用的 Chrome/Chromium（可设置 MCPHUB_FEISHU_LOGIN_CHROME）');
  const warm = takeWarmSlot();
  void warmUpFeishuLoginPage(); // Pre-warm for the next user.
  const launchedBrowser = warm
    ? null
    : await chromium.launch({
        headless: true,
        executablePath,
        args: ['--disable-blink-features=AutomationControlled'],
      });
  const browser = launchedBrowser ?? warm!.browser;
  session.browser = browser;
  let flowPage: FlowPage | undefined;
  let flowContext: FlowContext | undefined;
  try {
    let context: FlowContext;
    let page: FlowPage;
    if (launchedBrowser) {
      context = await launchedBrowser.newContext({
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        viewport: { width: 1366, height: 850 },
        deviceScaleFactor: 2,
        ignoreHTTPSErrors: true,
      });
      page = await context.newPage();
    } else {
      context = warm!.context;
      page = warm!.page;
    }
    flowContext = context;
    flowPage = page;

    // Capture the exchange token straight from the SPA's /coverage-auth/login
    // response. Reading localStorage alone only works after the SPA's own write,
    // which can lag (internal retries took ~29s once) or fail entirely.
    let capturedToken: string | null = null;
    page.on('response', (response) => {
      if (!response.url().includes('/coverage-auth/login')) return;
      void response
        .text()
        .then((body) => {
          try {
            const json = JSON.parse(body) as { code?: string | number; msg?: string; data?: unknown } | null;
            const code = json?.code;
            const data = json?.data;
            if (
              typeof data === 'string' &&
              data.trim().length > 20 &&
              (code === undefined || SUCCESS_CODES.has(code as string | number))
            ) {
              capturedToken = data.trim();
              return;
            }
            logger.warn('Feishu exchange response not usable', {
              username: session.username,
              status: response.status(),
              code: code ?? null,
              msg: typeof json?.msg === 'string' ? json.msg.slice(0, 80) : null,
            });
          } catch {
            // Non-JSON body — not the exchange response payload.
          }
        })
        .catch(() => {});
    });

    ensureActive(session);
    if (warm) {
      setPhase(session, 'opening', '已复用预热页面，正在定位登录按钮…');
    } else {
      setPhase(session, 'opening', '正在打开覆盖率平台登录页…');
      await page.goto(PLATFORM_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }

    // The login page is a slow SPA: poll for the button instead of waiting for network idle.
    let button: Awaited<ReturnType<typeof findFirstVisible>> | null = null;
    const buttonDeadline = Date.now() + 40_000;
    while (Date.now() < buttonDeadline) {
      ensureActive(session);
      button = await findFirstVisible(page, LOGIN_BUTTON_SELECTORS);
      if (button) break;
      await page.waitForTimeout(500);
    }
    if (!button) throw new Error('登录页上未找到「飞书一键登录」按钮（页面结构可能已变更）');

    ensureActive(session);
    setPhase(session, 'authorizing', '已点击「飞书一键登录」，等待飞书页面…');
    await button.click();
    await page.waitForURL(FEISHU_HOST_RE, { timeout: 45_000 });

    ensureActive(session);
    setPhase(session, 'qr', '请用手机飞书扫描二维码');
    await waitAndCaptureQr(session, page);
    let lastQrCapture = Date.now();
    let lastUrl = page.url();
    let confirmStage = '';
    while (Date.now() < session.deadlineAt) {
      ensureActive(session);
      const url = page.url();
      if (url !== lastUrl) {
        logger.info('Feishu login page navigated', { username: session.username, url });
        lastUrl = url;
      }
      if (isPlatformUrl(url)) {
        setPhase(session, 'confirming', '飞书授权完成，正在返回平台…');
        break;
      }
      if (isConsentPath(url)) {
        // OAuth authorize page: click the real consent button here, and nowhere else.
        const consent = await findFirstVisible(page, CONSENT_SELECTORS);
        if (consent) {
          if (confirmStage !== 'authorize') {
            confirmStage = 'authorize';
            setPhase(session, 'confirming', '已扫码，正在自动确认授权…');
          }
          await consent.click().catch((error: unknown) => {
            logger.warn('Feishu consent click failed', {
              username: session.username,
              error: error instanceof Error ? error.message : String(error),
            });
          });
          await page.waitForTimeout(1200);
          continue;
        }
      } else {
        // The page pre-renders a visible “扫码成功” element from the start, so
        // text matching alone false-positives; only trust it once the QR is gone.
        if (confirmStage !== 'scanned' && confirmStage !== 'authorize') {
          const qrGone = !(await findFirstVisible(page, QR_SELECTORS));
          if (qrGone) {
            confirmStage = 'scanned';
            setPhase(session, 'confirming', '已扫码，请在手机上确认…');
          }
        }
        const expired = (await findFirstVisible(page, QR_EXPIRED_TEXTS)) !== null;
        if (expired) {
          const refresh = await findFirstVisible(page, QR_REFRESH_LINK_TEXTS);
          if (refresh) {
            await refresh.click().catch(() => {});
            await page.waitForTimeout(800);
          }
        }
      }
      // Keep a fresh frame in the dialog: QR snapshot or, on the consent page,
      // a full-page screenshot so the user can see what the browser sees.
      if (Date.now() - lastQrCapture >= QR_REFRESH_MS) {
        await captureQr(session, page);
        lastQrCapture = Date.now();
      }
      await page.waitForTimeout(800);
    }
    ensureActive(session);

    setPhase(session, 'exchanging', '授权成功，正在获取平台 token…');
    const tokenDeadline = Date.now() + TOKEN_WAIT_MS;
    let token: string | null = null;
    while (Date.now() < tokenDeadline) {
      ensureActive(session);
      // The platform redirect may land in another tab, so scan every page.
      const pages = flowContext ? flowContext.pages() : [page];
      for (const candidate of pages) {
        const raw = await candidate
          .evaluate((key: string) => localStorage.getItem(key), TOKEN_STORAGE_KEY)
          .catch(() => null);
        token = capturedToken ?? extractPlatformToken(raw);
        if (token) break;
      }
      if (token) break;
      await page.waitForTimeout(500);
    }
    if (!token) {
      // Surface what the headless browser actually shows (SPA error toasts like
      // 「飞书登录状态无效」 render here) plus per-page storage diagnostics.
      const diagPages = flowContext ? flowContext.pages() : [page];
      for (const candidate of diagPages) {
        const keys = await candidate
          .evaluate(
            () => ({
              local: Object.keys(localStorage),
              session: Object.keys(sessionStorage),
              tokenLength: (localStorage.getItem('SOY_token') ?? '').length,
            }),
            '',
          )
          .catch(() => null);
        logger.warn('Feishu token read failed diagnostics', {
          username: session.username,
          url: candidate.url(),
          keys,
        });
      }
      const shot = await page.screenshot({ fullPage: false }).catch(() => null);
      if (shot) session.qrImage = shot.toString('base64');
      throw new Error('登录成功但未能从页面读取平台 token（localStorage SOY_token）');
    }

    setPhase(session, 'validating', '正在校验 token…');
    const identity = await validatePlatformToken(token);

    // Probe refresh availability (coverage-feishu mode renews with the token
    // itself). Binding keeps the login token until token rotation is proven safe.
    const refreshed = await tryPlatformTokenRefresh(token);
    let refreshable = false;
    if (refreshed) {
      refreshable = await validatePlatformToken(refreshed)
        .then(() => true)
        .catch(() => false);
    }
    logger.info('Platform token refresh probe', {
      username: session.username,
      refreshable,
    });

    setPhase(session, 'saving', '正在保存到你自己的凭据…');
    const slot = (validateCredentialTemplate(server) ?? []).find(
      (candidate) => candidate.name === TOKEN_SLOT_NAME,
    );
    if (!slot)
      throw new Error(`服务器 ${server.name} 的凭据模板缺少 ${TOKEN_SLOT_NAME} 插槽，无法自动保存`);
    await withServerConfigLock(server.name, undefined, () =>
      saveCredentialBinding(server.name, session.username, server, {
        [credentialSlotId(slot)]: token,
      }),
    );

    setPhase(
      session,
      'done',
      identity.userName ? `授权完成：${identity.userName}` : '授权完成',
    );
    session.identity = identity;
  } catch (error) {
    // Surface what the browser saw before closing, so failures are diagnosable in the dialog.
    if (flowPage && !session.cancel.signal.aborted) {
      try {
        session.qrImage = (await flowPage.screenshot()).toString('base64');
      } catch {
        // Best effort only; the original error matters more.
      }
    }
    throw error;
  } finally {
    await session.browser?.close().catch(() => {});
    session.browser = undefined;
  }
};

const findFirstVisible = async (
  page: {
    locator: (selector: string) => {
      first: () => { isVisible: () => Promise<boolean>; click: () => Promise<void> };
    };
  },
  selectors: string[],
): Promise<{ click: () => Promise<void> } | null> => {
  for (const selector of selectors) {
    const element = page.locator(selector).first();
    if (await element.isVisible().catch(() => false)) return element;
  }
  return null;
};

const activeSessionCount = (): number =>
  [...sessions.values()].filter((session) => !TERMINAL_PHASES.has(session.phase)).length;

export const startFeishuLogin = (server: ServerConfigWithName, username: string): void => {
  if (!isFeishuLoginSupported(server.name))
    throw new FeishuLoginError('unsupported', `服务器 ${server.name} 不支持飞书一键授权`);
  const existing = sessions.get(username);
  if (existing && !TERMINAL_PHASES.has(existing.phase))
    throw new FeishuLoginError('conflict', '已有进行中的飞书授权会话，请等待其完成或取消');
  if (activeSessionCount() >= MAX_CONCURRENT)
    throw new FeishuLoginError('limit', '授权并发已达上限，请稍后再试');
  if (!resolveChromeExecutable())
    throw new FeishuLoginError(
      'unavailable',
      '服务器未安装 Chrome/Chromium，无法执行飞书一键授权（可设置 MCPHUB_FEISHU_LOGIN_CHROME）',
    );

  const now = new Date().toISOString();
  const session: FeishuLoginSession = {
    username,
    serverName: server.name,
    phase: 'starting',
    message: '正在启动授权浏览器…',
    qrImage: null,
    identity: null,
    startedAt: now,
    updatedAt: now,
    deadlineAt: Date.now() + OVERALL_TIMEOUT_MS,
    cancel: new AbortController(),
  };
  sessions.set(username, session);
  void runFlow(session, server).catch((error: unknown) => {
    if (error instanceof FeishuLoginError && error.code === 'cancelled') {
      setPhase(session, 'cancelled', '已取消');
      return;
    }
    if (error instanceof FeishuLoginError && error.code === 'timeout') {
      setPhase(session, 'timeout', '等待扫码超时，请重试');
      return;
    }
    logger.warn('Feishu login flow failed', {
      username,
      serverName: server.name,
      error: error instanceof Error ? error.message : String(error),
    });
    setPhase(session, 'error', error instanceof Error ? error.message : '授权失败');
  });
};

export const getFeishuLoginStatus = (username: string): FeishuLoginStatus | null => {
  const session = sessions.get(username);
  if (!session) return null;
  return {
    phase: session.phase,
    message: session.message,
    qrImage: session.qrImage,
    identity: session.identity,
    ...(session.error ? { error: session.error } : {}),
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
  };
};

export const cancelFeishuLogin = (username: string): boolean => {
  const session = sessions.get(username);
  if (!session || TERMINAL_PHASES.has(session.phase)) return false;
  session.cancel.abort();
  setPhase(session, 'cancelled', '已取消');
  void session.browser?.close().catch(() => {});
  session.browser = undefined;
  return true;
};
