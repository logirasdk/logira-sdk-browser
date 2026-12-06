export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface LoggerConfig {
  apiKey: string;
  endpoint?: string;
  batchSize?: number;
  flushInterval?: number;
  service?: string;
  environment?: string;
  hostname?: string;
}

export interface LogEntry {
  // LogLevel | (string & {}) preserves literal autocomplete while allowing
  // arbitrary custom level strings (plain `LogLevel | string` collapses to string).
  level: LogLevel | (string & {});
  message: string;
  metadata?: Record<string, unknown>;
  service?: string;
  environment?: string;
  hostname?: string;
  trace_id?: string;
  // ISO 8601 timestamp stamped at enqueue time (client-side event time, not server ingest time).
  created_at: string;
}
