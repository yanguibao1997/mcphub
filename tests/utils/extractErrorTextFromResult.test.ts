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
