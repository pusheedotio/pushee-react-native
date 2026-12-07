import type { PusheeLogLevel } from './types';

const ORDER: Record<PusheeLogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  setLevel(level: PusheeLogLevel): void;
}

export type LogSink = (level: Exclude<PusheeLogLevel, 'silent'>, message: string) => void;

const consoleSink: LogSink = (level, message) => {
  // eslint-disable-next-line no-console
  const fn = level === 'debug' ? console.log : console[level];
  fn(`[Pushee] ${message}`);
};

/**
 * The logger only ever receives messages the SDK composed itself: status codes, error codes,
 * field names. Callers must never pass the device secret, the push token, the app key, an
 * identity hash or a server response body into a message.
 */
export function createLogger(level: PusheeLogLevel = 'warn', sink: LogSink = consoleSink): Logger {
  let current = level;
  const at = (l: Exclude<PusheeLogLevel, 'silent'>) => (message: string) => {
    if (ORDER[l] >= ORDER[current]) sink(l, message);
  };
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    setLevel(l) {
      current = l;
    },
  };
}
