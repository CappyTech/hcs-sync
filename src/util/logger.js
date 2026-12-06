import pino from 'pino';

/** Redaction applied to every log line. Exported so tests can prove it. */
export const redact = {
  paths: [
    'password',
    'Password',
    'USERNAME',
    'username',
    'MEMORABLE_WORD',
    'memorableWord',
    'Authorization',
    'headers.Authorization',
    'config.headers.Authorization',
    'config.data',
    'err.config.data',
    'data.password',
    'data.Password',
    'data.MemorableWordList',
    'MemorableWordList',
    'TemporaryToken',
    'SessionToken',
    'token',
    'Token',
  ],
  censor: '[REDACTED]',
};

/**
 * Build a logger with the service's options. With a destination stream the
 * pretty transport is skipped (pino cannot take both); without one this is
 * exactly the default logger below.
 */
export function createLogger(destination) {
  const options = {
    level: process.env.LOG_LEVEL || 'info',
    base: undefined,
    redact,
  };
  if (destination) return pino(options, destination);
  return pino({
    ...options,
    transport: process.env.PINO_PRETTY ? {
      target: 'pino-pretty',
      options: { colorize: true }
    } : undefined,
  });
}

const logger = createLogger();

export default logger;
