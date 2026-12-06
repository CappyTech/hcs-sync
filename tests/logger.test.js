import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';

describe('src/util/logger.js', () => {
  it('exports a pino logger with expected methods', async () => {
    const { default: logger } = await import('../src/util/logger.js');
    expect(typeof logger.info).toBe('function');
    expect(typeof logger.warn).toBe('function');
    expect(typeof logger.error).toBe('function');
    expect(typeof logger.debug).toBe('function');
  });

  it('redacts credentials, tokens and auth headers from log lines', async () => {
    const { createLogger, redact } = await import('../src/util/logger.js');
    const lines = [];
    const sink = new Writable({
      write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); },
    });
    const logger = createLogger(sink);

    // error level so a LOG_LEVEL in the environment cannot silence it.
    logger.error({
      password: 'pw-value',
      token: 'token-value',
      headers: { Authorization: 'Bearer header-value', Accept: 'application/json' },
      memorableWord: 'mw-value',
      keep: 'visible',
    }, 'redaction check');

    expect(lines).toHaveLength(1);
    const out = JSON.parse(lines[0]);
    expect(redact.censor).toBe('[REDACTED]');
    expect(out.password).toBe('[REDACTED]');
    expect(out.token).toBe('[REDACTED]');
    expect(out.headers.Authorization).toBe('[REDACTED]');
    expect(out.memorableWord).toBe('[REDACTED]');
    // Only the listed paths are censored.
    expect(out.headers.Accept).toBe('application/json');
    expect(out.keep).toBe('visible');
    for (const secret of ['pw-value', 'token-value', 'header-value', 'mw-value']) {
      expect(lines[0]).not.toContain(secret);
    }
  });
});
