/** Minimal leveled logging to stderr, in the format of cli.py's logging.basicConfig. */

const LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 } as const;
type Level = keyof typeof LEVELS;

const LOG_REDACTED = "[REDACTED]";

/** Remove credential-like values before a message or exception reaches stderr. */
function redactLogText(input: string): string {
  let text = input;
  // Request bodies can contain arbitrary nested fields and should not be logged at all.
  text = text.replaceAll(/(\b(?:request\s+)?body\s*[:=]\s*)(?:\{[\s\S]*\}|\[[\s\S]*\])/gi, `$1${LOG_REDACTED}`);
  // Headers and credential fields are retained by name for diagnosis, with their values removed.
  text = text.replaceAll(
    /(\b(?:authorization|proxy-authorization|cookie|set-cookie|(?:api[-_ ]?)?key|token|password|passwd|secret)\s*[:=]\s*)(?:Bearer\s+|Basic\s+)?[^\s,;}\]]+/gi,
    `$1${LOG_REDACTED}`,
  );
  // Cover JSON fields whose quoted value includes spaces.
  text = text.replaceAll(
    /(["'](?:authorization|proxy-authorization|cookie|set-cookie|(?:api[-_ ]?)?key|token|password|passwd|secret)["']\s*:\s*)["'][^"']*["']/gi,
    `$1"${LOG_REDACTED}"`,
  );
  // Common bearer/API-key forms may be logged without a field name.
  text = text.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${LOG_REDACTED}`);
  text = text.replaceAll(/\b(?:gh[pousr]|sk|xox[baprs])-[-_A-Za-z0-9]+\b/g, LOG_REDACTED);
  text = text.replaceAll(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, LOG_REDACTED);
  // Email addresses are personal data and add no useful detail to operational logs.
  return text.replaceAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, LOG_REDACTED);
}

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
    process.stderr.write(`${new Date().toISOString()} ${level} ${name} ${redactLogText(msg)}\n`);
  };
  return {
    debug: (m) => emit("DEBUG", m),
    info: (m) => emit("INFO", m),
    warning: (m) => emit("WARNING", m),
    error: (m) => emit("ERROR", m),
    exception: (m, e) => emit("ERROR", `${m}\n${e instanceof Error ? (e.stack ?? e.message) : String(e)}`),
  };
}
