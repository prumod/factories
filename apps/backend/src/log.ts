const LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 } as const;
type Level = keyof typeof LEVELS;

function threshold(): number {
  return LEVELS.INFO;
}

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warning(msg: string): void;
  error(msg: string): void;
  exception(msg: string, err: unknown): void;
}

export function getLogger(name: string): Logger {
  const emit = (level: Level, msg: string): void => {
    if (LEVELS[level] < threshold()) return;
    process.stderr.write(`${new Date().toISOString()} ${level} ${name} ${msg}\n`);
  };
  return {
    debug: (m) => emit("DEBUG", m),
    info: (m) => emit("INFO", m),
    warning: (m) => emit("WARNING", m),
    error: (m) => emit("ERROR", m),
    exception: (m, e) => emit("ERROR", `${m}\n${e instanceof Error ? (e.stack ?? e.message) : String(e)}`),
  };
}
