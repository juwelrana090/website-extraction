import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';

let instance: pino.Logger | undefined;

/** Structured JSON log goes to <logDir>/extraction.log; warnings/errors are mirrored to stderr. */
export function initLogger(logDir: string, level = process.env.LOG_LEVEL ?? 'info'): pino.Logger {
  fs.mkdirSync(logDir, { recursive: true });
  const file = pino.destination({ dest: path.join(logDir, 'extraction.log'), sync: true });
  instance = pino(
    { level, base: undefined, timestamp: pino.stdTimeFunctions.isoTime },
    pino.multistream([{ stream: file }, { level: 'warn', stream: process.stderr }]),
  );
  return instance;
}

export function getLogger(): pino.Logger {
  return instance ?? (instance = pino({ level: process.env.LOG_LEVEL ?? 'silent' }));
}
