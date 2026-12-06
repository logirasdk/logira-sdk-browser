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
    level: LogLevel | (string & {});
    message: string;
    metadata?: Record<string, unknown>;
    service?: string;
    environment?: string;
    hostname?: string;
    trace_id?: string;
    created_at: string;
}
//# sourceMappingURL=types.d.ts.map