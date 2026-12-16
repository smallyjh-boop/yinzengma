/** 结构化 JSON 日志（trace 贯穿），零依赖。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  ts: string;
  level: LogLevel;
  msg: string;
  traceId?: string;
  site?: string;
  tenant?: string;
  slot?: string;
  engine?: string;
  durMs?: number;
  [k: string]: unknown;
}

export class Logger {
  private level: LogLevel;
  private sink: (rec: LogRecord) => void;
  private base: Record<string, unknown>;

  constructor(level: LogLevel = 'info', sink?: (rec: LogRecord) => void, base: Record<string, unknown> = {}) {
    this.level = level;
    this.base = base;
    this.sink =
      sink ??
      ((rec) => {
        process.stdout.write(JSON.stringify(rec) + '\n');
      });
  }

  child(extra: Record<string, unknown>): Logger {
    const l = new Logger(this.level, this.sink, { ...this.base, ...extra });
    return l;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  private write(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const rec: LogRecord = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...this.base,
      ...fields,
    } as LogRecord;
    this.sink(rec);
  }

  debug(msg: string, f?: Record<string, unknown>): void {
    this.write('debug', msg, f);
  }
  info(msg: string, f?: Record<string, unknown>): void {
    this.write('info', msg, f);
  }
  warn(msg: string, f?: Record<string, unknown>): void {
    this.write('warn', msg, f);
  }
  error(msg: string, f?: Record<string, unknown>): void {
    this.write('error', msg, f);
  }
}

export function silentLogger(): Logger {
  return new Logger('error', () => {});
}
