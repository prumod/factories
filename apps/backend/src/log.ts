/** Minimal leveled logging to stderr, in the format of cli.py's logging.basicConfig. */

const LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 } as const;
type Level = keyof typeof LEVELS;

/** Always INFO, as cli.py sets it. No environment variable: code reads only deployment secrets and paths. */
function threshold(): number {
  return LEVELS.INFO;
}

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warning(msg: string): void;
  error(msg: string): void;
  /** log.exception: the message and the error's stack. */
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
