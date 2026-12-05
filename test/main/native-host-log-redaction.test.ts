import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { redactForLog, sanitizeLogPayload } from '../../src/main/native-messaging/host-runner';

describe('native-host log redaction', () => {
  it('redacts sensitive fields recursively while preserving diagnostic metadata', () => {
    const input = {
      status: 'SUCCESS',
      action: 'HANDSHAKE',
      port: 20130,
      activePartition: 'persist:profile-2',
      token: 'secret-master-token-abc',
      grantToken: 'grant-xyz-999',
      nonce: 'nonce-123',
      nested: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        cookies: [{ name: 'sid', value: 'cookie-val-secret' }],
      },
      upserted: [{ name: 'a', value: 'v1' }, { name: 'b', value: 'v2' }],
    };

    const redacted = redactForLog(input) as Record<string, unknown>;
    assert.equal(redacted.status, 'SUCCESS');
    assert.equal(redacted.action, 'HANDSHAKE');
    assert.equal(redacted.port, 20130);
    assert.equal(redacted.activePartition, 'persist:profile-2');
    assert.equal(redacted.token, '[REDACTED]');
    assert.equal(redacted.grantToken, '[REDACTED]');
    assert.equal(redacted.nonce, '[REDACTED]');
    assert.equal(redacted.upserted, '[REDACTED_ARRAY len=2]');

    const serialized = sanitizeLogPayload(input);
    assert.equal(serialized.includes('secret-master-token-abc'), false);
    assert.equal(serialized.includes('grant-xyz-999'), false);
    assert.equal(serialized.includes('nonce-123'), false);
    assert.equal(serialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(serialized.includes('cookie-val-secret'), false);
    assert.equal(serialized.includes('[REDACTED]'), true);
  });

  it('handles circular references, deep nesting, inline bearer tokens, and truncation safely', () => {
    const circular: Record<string, unknown> = { ok: true, token: 'top-secret' };
    circular.self = circular;
    const out = sanitizeLogPayload(circular);
    assert.equal(out.includes('[CIRCULAR]'), true);
    assert.equal(out.includes('top-secret'), false);

    const inline = sanitizeLogPayload('Authorization: Bearer super-secret-jwt-token and grantToken=abc12345');
    assert.equal(inline.includes('super-secret-jwt-token'), false);
    assert.equal(inline.includes('abc12345'), false);
    assert.equal(inline.includes('[REDACTED]'), true);

    const longText = 'x'.repeat(2500);
    const truncated = sanitizeLogPayload(longText, 128);
    assert.equal(truncated.endsWith('...[truncated]'), true);
    assert.equal(truncated.length <= 128 + '...[truncated]'.length, true);

    const shared = { label: 'same' };
    const dag = {
      first: shared,
      second: shared,
      api_key: 'ak_live_123',
      private_key: 'pk_secret',
      buf: Buffer.from('raw-secret'),
      inline: '{"password": "my secret pass", "cookie": "sid=xyz"}',
    };
    const dagOut = sanitizeLogPayload(dag);
    assert.equal(dagOut.includes('[CIRCULAR]'), false, 'shared DAG refs must not be marked circular');
    assert.equal(dagOut.includes('ak_live_123'), false);
    assert.equal(dagOut.includes('pk_secret'), false);
    assert.equal(dagOut.includes('[REDACTED_BINARY]'), true);
    assert.equal(dagOut.includes('my secret pass'), false);
    assert.equal(dagOut.includes('sid=xyz'), false);
  });
});
