import { describe, expect, it } from 'vitest';
import { REDACTED, redactString, redactValue, registerSecret } from '../../src/util/redact.js';

describe('redaction', () => {
  it('masks well-known secret formats', () => {
    const s = redactString(
      'key sk-ant-api03-abcdefghijk ghp_abcdefghijklmnopqrstuvwxyz0123 AKIAABCDEFGHIJKLMNOP Authorization: Bearer abc.def.ghi-jkl_mno',
    );
    expect(s).not.toMatch(/sk-ant-api03-abc|ghp_abc|AKIAABC|abc\.def/);
    expect(s).toContain('Bearer [REDACTED]');
  });

  it('masks registered literal values', () => {
    registerSecret('my-very-private-value');
    expect(redactString('x=my-very-private-value;')).toBe(`x=${REDACTED};`);
  });

  it('masks secret-named string fields but keeps token counters', () => {
    const out = redactValue({
      password: 'hunter22',
      apiKey: 'plain',
      nested: { client_secret: 's', Authorization: 'Basic xyz' },
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
      estimated_tokens: 3,
      text: 'harmless',
    });
    expect(out).toEqual({
      password: REDACTED,
      apiKey: REDACTED,
      nested: { client_secret: REDACTED, Authorization: REDACTED },
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
      estimated_tokens: 3,
      text: 'harmless',
    });
  });
});
