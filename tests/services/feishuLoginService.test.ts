import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cancelFeishuLogin,
  extractPlatformToken,
  getFeishuLoginStatus,
  isConsentPath,
  isFeishuLoginSupported,
  mapPlatformIdentity,
  resolveChromeExecutable,
  startFeishuLogin,
  FeishuLoginError,
} from '../../src/services/feishuLoginService.js';
import type { ServerConfigWithName } from '../../src/dao/index.js';

const withServer = (name: string): ServerConfigWithName =>
  ({
    name,
    type: 'stdio',
    command: 'node',
    owner: 'admin',
    visibility: 'public',
  }) as ServerConfigWithName;

describe('feishuLoginService', () => {
  afterEach(() => {
    delete process.env.MCPHUB_FEISHU_LOGIN_CHROME;
    delete process.env.MCPHUB_FEISHU_LOGIN_ENABLED;
    delete process.env.MCPHUB_FEISHU_LOGIN_SERVER;
  });

  describe('chrome resolution', () => {
    it('returns the explicit override when it exists', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-login-'));
      const fakeChrome = path.join(dir, 'chrome');
      fs.writeFileSync(fakeChrome, '');
      process.env.MCPHUB_FEISHU_LOGIN_CHROME = fakeChrome;
      expect(resolveChromeExecutable()).toBe(fakeChrome);
    });

    it('falls back to a known candidate and never returns a missing path', () => {
      process.env.MCPHUB_FEISHU_LOGIN_CHROME = path.join(os.tmpdir(), 'definitely-missing-chrome');
      const resolved = resolveChromeExecutable();
      if (resolved) expect(fs.existsSync(resolved)).toBe(true);
      else expect(resolved).toBeNull();
    });
  });

  describe('platform token extraction', () => {
    it('reads access_token from the localStorage JSON envelope', () => {
      expect(extractPlatformToken(JSON.stringify({ access_token: 'abc', token_type: 'Bearer' }))).toBe('abc');
    });
    it('reads token and value envelopes', () => {
      expect(extractPlatformToken(JSON.stringify({ token: 'x' }))).toBe('x');
      expect(extractPlatformToken(JSON.stringify({ value: 'y' }))).toBe('y');
    });
    it('accepts a raw string value', () => {
      expect(extractPlatformToken('raw-token')).toBe('raw-token');
    });
    it('returns null for empty or missing values', () => {
      expect(extractPlatformToken(null)).toBeNull();
      expect(extractPlatformToken('')).toBeNull();
      expect(extractPlatformToken(JSON.stringify({}))).toBeNull();
    });
  });

  describe('identity mapping', () => {
    it('maps the platform /me payload fields', () => {
      expect(mapPlatformIdentity({ userName: '张三', userCode: '007' })).toEqual({
        userName: '张三',
        userCode: '007',
      });
    });
    it('falls back to alternative field names', () => {
      expect(mapPlatformIdentity({ name: '李四', username: '008' })).toEqual({
        userName: '李四',
        userCode: '008',
      });
    });
    it('tolerates missing data', () => {
      expect(mapPlatformIdentity(undefined)).toEqual({ userName: undefined, userCode: undefined });
    });
  });

  describe('feature gating', () => {
    it('targets the coverage-flow server by default', () => {
      expect(isFeishuLoginSupported('coverage-flow')).toBe(true);
      expect(isFeishuLoginSupported('walkin-mcp')).toBe(false);
    });
    it('honors the enable flag and server override', () => {
      process.env.MCPHUB_FEISHU_LOGIN_ENABLED = 'false';
      expect(isFeishuLoginSupported('coverage-flow')).toBe(false);
      delete process.env.MCPHUB_FEISHU_LOGIN_ENABLED;
      process.env.MCPHUB_FEISHU_LOGIN_SERVER = 'other-server';
      expect(isFeishuLoginSupported('coverage-flow')).toBe(false);
      expect(isFeishuLoginSupported('other-server')).toBe(true);
    });
  });

  describe('consent path detection', () => {
    it('matches the OAuth authorize page', () => {
      expect(isConsentPath('https://accounts.feishu.cn/open-apis/authen/v1/authorize?app_id=cli_x')).toBe(true);
    });
    it('ignores consent hints embedded in query parameters of the QR login page', () => {
      expect(
        isConsentPath(
          'https://accounts.feishu.cn/accounts/page/login?redirect_uri=https%3A%2F%2Faccounts.feishu.cn%2Fopen-apis%2Fauthen%2Fv1%2Fauthorize%3Fapp_id%3Dcli_x',
        ),
      ).toBe(false);
    });
    it('returns false for non-URLs', () => {
      expect(isConsentPath('about:blank')).toBe(false);
      expect(isConsentPath('not a url')).toBe(false);
    });
  });

  describe('session registry', () => {
    it('reports no status when idle', () => {
      expect(getFeishuLoginStatus('nobody-here')).toBeNull();
      expect(cancelFeishuLogin('nobody-here')).toBe(false);
    });

    it('rejects unsupported servers before launching anything', () => {
      expect(() => startFeishuLogin(withServer('walkin-mcp'), 'alice')).toThrow(FeishuLoginError);
      try {
        startFeishuLogin(withServer('walkin-mcp'), 'alice');
      } catch (error) {
        expect((error as FeishuLoginError).code).toBe('unsupported');
      }
      expect(getFeishuLoginStatus('alice')).toBeNull();
    });

    it('reports missing Chrome before launching anything', () => {
      // Point the override at a path that does not exist and hope the machine has no candidates.
      process.env.MCPHUB_FEISHU_LOGIN_CHROME = path.join(os.tmpdir(), 'definitely-missing-chrome');
      const resolved = resolveChromeExecutable();
      if (resolved) return; // A real Chrome exists on this machine; the error path cannot be exercised.
      expect(() => startFeishuLogin(withServer('coverage-flow'), 'bob')).toThrow(FeishuLoginError);
    });
  });
});
