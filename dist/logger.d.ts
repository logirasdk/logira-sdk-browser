import type { LogEntry, LoggerConfig } from './types.js';
export declare class Logger {
    private readonly apiKey;
    private readonly batchUrl;
    private readonly beaconUrl;
    private readonly batchSize;
    private service?;
    private environment?;
    private hostname?;
    private queue;
    private timer;
    private readonly onBeforeUnload;
    private readonly onVisibilityChange;
    private readonly onPageHide;
    protected _inFlightControllers: Map<AbortController, {
        entries: LogEntry[];
        timeoutId: ReturnType<typeof setTimeout> | null;
    }>;
    private _entryRetries;
    private _captureEnabled;
    private _onError;
    private _onUnhandledRejection;
    private _destroyed;
    constructor(config: LoggerConfig);
    info(message: string, metadata?: Record<string, unknown>, traceId?: string): void;
    warn(message: string, metadata?: Record<string, unknown>, traceId?: string): void;
    error(message: string, metadata?: Record<string, unknown>, traceId?: string): void;
    debug(message: string, metadata?: Record<string, unknown>, traceId?: string): void;
    log(level: string, message: string, metadata?: Record<string, unknown>, traceId?: string): void;
    custom(level: string, message: string, metadata?: Record<string, unknown>, traceId?: string): void;
    /**
     * Update the service, environment, and/or hostname stamped on future log entries.
     * Has no effect on entries already in the queue or in-flight.
     * No-op after `destroy()`.
     *
     * Passing a key with an explicit `undefined` value clears that field on future entries
     * (e.g. `setContext({ service: undefined })` stops tagging logs with a service name).
     */
    setContext(opts: {
        service?: string;
        environment?: string;
        hostname?: string;
    }): void;
    /** Number of entries currently buffered and not yet dispatched. */
    get queueSize(): number;
    /**
     * Attaches global handlers for uncaught JS errors and unhandled promise
     * rejections and ships them as `error` log entries automatically.
     * Safe to call multiple times — only the first call has effect.
     * No-op if called after `destroy()`.
     */
    captureErrors(): this;
    flush(): void;
    destroy(): void;
    /** Called after a batch is confirmed delivered (2xx). Override to track successful sends. */
    protected _onBatchDelivered(_n: number): void;
    /** Called when entries are permanently dropped — either after MAX_RETRIES failures or due to queue capacity overflow. */
    protected _onBatchDropped(_n: number): void;
    private _enqueue;
    protected _sendBatch(entries: LogEntry[]): void;
    private _requeueOrDrop;
    protected _beaconFlush(): void;
}
//# sourceMappingURL=logger.d.ts.map