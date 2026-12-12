/**
 * Structured JSON logger.
 *
 * Every line is a single JSON object containing the service name, the
 * correlation id and an event name, so logs from both services can be joined
 * in Application Insights with:
 *   traces | extend d = parse_json(message) | where d.correlationId == "<id>"
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogSink {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface Logger {
  readonly correlationId: string;
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  /** Emit a numeric metric as a structured log line (queried with KQL, alertable). */
  metric(name: string, value: number, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export function createLogger(
  service: string,
  correlationId: string,
  sink: LogSink = console,
  base: Record<string, unknown> = {},
): Logger {
  const write = (level: LogLevel, event: string, fields: Record<string, unknown> = {}) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      service,
      correlationId,
      event,
      ...base,
      ...fields,
    });
    if (level === "error") sink.error(line);
    else if (level === "warn") sink.warn(line);
    else sink.log(line);
  };

  return {
    correlationId,
    debug: (e, f) => write("debug", e, f),
    info: (e, f) => write("info", e, f),
    warn: (e, f) => write("warn", e, f),
    error: (e, f) => write("error", e, f),
    metric: (name, value, f) => write("info", "metric", { metric: name, value, ...f }),
    child: (fields) => createLogger(service, correlationId, sink, { ...base, ...fields }),
  };
}

/** Logger that discards everything - handy in unit tests. */
export const silentLogger = (correlationId = "test"): Logger =>
  createLogger("test", correlationId, { log() {}, warn() {}, error() {} });
