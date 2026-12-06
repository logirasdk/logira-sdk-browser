const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL = 5000;
const KEEPALIVE_SIZE_LIMIT = 60000; // fetch keepalive body cap ~64 KB (checked in bytes)
const MAX_RETRIES = 5; // drop a batch after this many failed send attempts
const MAX_BATCH_ENTRIES = 100; // hard API limit — POST /v1/logs/batch rejects > 100 entries
const MAX_QUEUE_SIZE = 10000; // cap in-memory queue to prevent memory exhaustion during outages
const REQUEST_TIMEOUT_MS = 10000; // abort stalled fetches after 10 s to prevent connection pile-up
export class Logger {
    // NOTE: TypeScript `private` is compile-time only. Any code holding a Logger
    // reference can read `logger['apiKey']` at runtime. Use sandbox-environment
    // API keys for browser deployments — never live keys from sensitive projects.
    constructor(config) {
        var _a, _b, _c;
        this.queue = [];
        this.timer = null;
        // Tracks every in-flight fetch (both _sendBatch and keepalive in _beaconFlush)
        // so a subsequent _beaconFlush can abort them all, cancel their timeout handles,
        // and reclaim their entries in insertion order, preventing data loss and re-ordering.
        // timeoutId is null for keepalive fetches (no timeout set on the unload path).
        this._inFlightControllers = new Map();
        // Tracks how many times each LogEntry has been re-queued after a failed send.
        // LogEntry objects are re-queued by reference (spread, not cloned) so WeakMap
        // identity is stable across retry cycles. Entries are cleaned up on delivery or drop.
        this._entryRetries = new WeakMap();
        this._captureEnabled = false;
        this._onError = null;
        this._onUnhandledRejection = null;
        this._destroyed = false;
        // Trim first so validation and storage operate on the same value — otherwise
        // a space-padded valid key fails the regex and logs a false "invalid" warning
        // even though the trimmed key would work correctly.
        const trimmedKey = (config.apiKey || '').trim();
        if (!trimmedKey) {
            console.warn('[Logira] API key is missing or empty. Expected: lgr_(sandbox|live)_<64 hex chars>');
        }
        else if (!/^lgr_(sandbox|live)_[0-9a-f]{64}$/.test(trimmedKey)) {
            console.warn('[Logira] API key looks invalid. Expected: lgr_(sandbox|live)_<64 hex chars>');
        }
        this.apiKey = trimmedKey;
        this.service = config.service;
        this.environment = config.environment;
        this.hostname = config.hostname;
        // Clamp batchSize to [1, MAX_BATCH_ENTRIES] — 0, negative, or NaN causes an infinite
        // loop in flush() because splice(0, NaN|0) is a no-op that never drains the queue.
        const rawBatch = (_a = config.batchSize) !== null && _a !== void 0 ? _a : DEFAULT_BATCH_SIZE;
        if (!Number.isFinite(rawBatch) || rawBatch < 1 || rawBatch > MAX_BATCH_ENTRIES || !Number.isInteger(rawBatch)) {
            console.warn(`[Logira] batchSize must be an integer between 1 and ${MAX_BATCH_ENTRIES}; clamping.`);
        }
        // Math.trunc ensures a float like 2.7 doesn't silently become 2 via Array.splice truncation.
        this.batchSize = Number.isFinite(rawBatch) ? Math.trunc(Math.max(1, Math.min(rawBatch, MAX_BATCH_ENTRIES))) : DEFAULT_BATCH_SIZE;
        // Reject non-positive/non-finite flushInterval — 0 or negative degrades to the browser
        // minimum (~1 ms); Infinity causes setInterval to fire approximately never; NaN silently
        // disables periodic flushing. Mirror the same isFinite guard used for batchSize.
        const rawInterval = (_b = config.flushInterval) !== null && _b !== void 0 ? _b : DEFAULT_FLUSH_INTERVAL;
        if (!Number.isFinite(rawInterval) || rawInterval <= 0) {
            console.warn(`[Logira] flushInterval must be a finite number > 0; using default of ${DEFAULT_FLUSH_INTERVAL} ms.`);
        }
        const flushInterval = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : DEFAULT_FLUSH_INTERVAL;
        // Strip trailing slashes first, then fall back to the default if the result
        // is empty (covers endpoint: '' and endpoint: '///').
        const rawBase = ((_c = config.endpoint) !== null && _c !== void 0 ? _c : 'https://api.logira.com').replace(/\/+$/, '');
        if (config.endpoint !== undefined && rawBase === '') {
            console.warn('[Logira] endpoint is empty — falling back to https://api.logira.com.');
        }
        const base = rawBase || 'https://api.logira.com';
        // Warn when a custom HTTP endpoint is used outside localhost — the API key
        // would be transmitted in plain text in both the x-api-key header and the
        // sendBeacon query param, allowing interception by any network observer.
        if (base.startsWith('http:') && !base.includes('localhost') && !base.includes('127.0.0.1') && !base.includes('[::1]') && !base.includes('0.0.0.0')) {
            console.warn('[Logira] endpoint is using HTTP — API key will be transmitted unencrypted. Use HTTPS.');
        }
        // Warn if /v1 is already in the endpoint — the SDK always appends /v1/logs/batch,
        // so including it produces a doubled path: /v1/v1/logs/batch → silent 404.
        if (base.endsWith('/v1')) {
            console.warn('[Logira] endpoint should not include /v1 — the SDK appends it automatically.');
        }
        this.batchUrl = `${base}/v1/logs/batch`;
        this.beaconUrl = `${base}/v1/logs/batch?api_key=${encodeURIComponent(this.apiKey)}`;
        this.timer = setInterval(() => this.flush(), flushInterval);
        this.onBeforeUnload = () => this._beaconFlush();
        // visibilitychange must use _beaconFlush, not flush() — browsers cancel
        // plain fetches when a tab is hidden.
        this.onVisibilityChange = () => { if (document.visibilityState === 'hidden')
            this._beaconFlush(); };
        this.onPageHide = (ev) => { if (!ev.persisted)
            this._beaconFlush(); };
        window.addEventListener('beforeunload', this.onBeforeUnload);
        window.addEventListener('pagehide', this.onPageHide);
        document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    // ── Public logging methods ─────────────────────────────────────────────────
    info(message, metadata, traceId) {
        this._enqueue('info', message, metadata, traceId);
    }
    warn(message, metadata, traceId) {
        this._enqueue('warn', message, metadata, traceId);
    }
    error(message, metadata, traceId) {
        this._enqueue('error', message, metadata, traceId);
    }
    debug(message, metadata, traceId) {
        this._enqueue('debug', message, metadata, traceId);
    }
    log(level, message, metadata, traceId) {
        this._enqueue(level, message, metadata, traceId);
    }
    custom(level, message, metadata, traceId) {
        this.log(level, message, metadata, traceId);
    }
    /**
     * Update the service, environment, and/or hostname stamped on future log entries.
     * Has no effect on entries already in the queue or in-flight.
     * No-op after `destroy()`.
     *
     * Passing a key with an explicit `undefined` value clears that field on future entries
     * (e.g. `setContext({ service: undefined })` stops tagging logs with a service name).
     */
    setContext(opts) {
        if (this._destroyed)
            return;
        if ('service' in opts)
            this.service = opts.service;
        if ('environment' in opts)
            this.environment = opts.environment;
        if ('hostname' in opts)
            this.hostname = opts.hostname;
    }
    /** Number of entries currently buffered and not yet dispatched. */
    get queueSize() {
        return this.queue.length;
    }
    // ── Error capture ──────────────────────────────────────────────────────────
    /**
     * Attaches global handlers for uncaught JS errors and unhandled promise
     * rejections and ships them as `error` log entries automatically.
     * Safe to call multiple times — only the first call has effect.
     * No-op if called after `destroy()`.
     */
    captureErrors() {
        if (this._destroyed || this._captureEnabled)
            return this;
        this._captureEnabled = true;
        this._onError = (ev) => {
            var _a;
            this._enqueue('error', ev.message || 'Uncaught error', {
                filename: ev.filename,
                lineno: ev.lineno,
                colno: ev.colno,
                stack: (_a = ev.error) === null || _a === void 0 ? void 0 : _a.stack,
            });
        };
        this._onUnhandledRejection = (ev) => {
            var _a;
            const reason = ev.reason;
            const message = (_a = reason === null || reason === void 0 ? void 0 : reason.message) !== null && _a !== void 0 ? _a : String(reason !== null && reason !== void 0 ? reason : 'Unhandled promise rejection');
            this._enqueue('error', message, {
                stack: reason === null || reason === void 0 ? void 0 : reason.stack,
                type: 'unhandledrejection',
            });
        };
        window.addEventListener('error', this._onError);
        window.addEventListener('unhandledrejection', this._onUnhandledRejection);
        return this;
    }
    // ── Lifecycle ──────────────────────────────────────────────────────────────
    flush() {
        if (this._destroyed)
            return;
        // Send in capped chunks — the API rejects batches over MAX_BATCH_ENTRIES.
        // In normal operation the queue is at most batchSize entries (auto-flush fires
        // earlier), but retry re-queuing can accumulate multiple batches worth.
        const chunkSize = Math.min(this.batchSize, MAX_BATCH_ENTRIES);
        while (this.queue.length > 0) {
            const batch = this.queue.splice(0, chunkSize);
            this._sendBatch(batch);
        }
    }
    destroy() {
        if (this._destroyed)
            return;
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
        window.removeEventListener('beforeunload', this.onBeforeUnload);
        window.removeEventListener('pagehide', this.onPageHide);
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        if (this._onError) {
            window.removeEventListener('error', this._onError);
            this._onError = null;
        }
        if (this._onUnhandledRejection) {
            window.removeEventListener('unhandledrejection', this._onUnhandledRejection);
            this._onUnhandledRejection = null;
        }
        this._captureEnabled = false;
        // Flush before marking destroyed so _beaconFlush itself is not blocked.
        // _destroyed is set after so that any subclass override of _beaconFlush
        // can also rely on the guard for subsequent external calls.
        this._beaconFlush();
        this._destroyed = true;
    }
    // ── Subclass hooks ────────────────────────────────────────────────────────
    /** Called after a batch is confirmed delivered (2xx). Override to track successful sends. */
    _onBatchDelivered(_n) { }
    /** Called when entries are permanently dropped — either after MAX_RETRIES failures or due to queue capacity overflow. */
    _onBatchDropped(_n) { }
    // ── Internal ───────────────────────────────────────────────────────────────
    _enqueue(level, message, metadata, traceId) {
        if (this._destroyed)
            return;
        const entry = {
            level,
            message,
            metadata,
            service: this.service,
            environment: this.environment,
            hostname: this.hostname,
            trace_id: traceId,
            created_at: new Date().toISOString(),
        };
        if (this.queue.length >= MAX_QUEUE_SIZE) {
            // Queue is at capacity — drop the oldest entry, push the new one, and flush
            // immediately. Separating this path makes the forced flush explicit rather
            // than relying on the batchSize check below (which always fires here since
            // MAX_QUEUE_SIZE >> batchSize, but obscures the intent).
            this.queue.splice(0, 1);
            this._onBatchDropped(1);
            this.queue.push(entry);
            this.flush();
            return;
        }
        this.queue.push(entry);
        if (this.queue.length >= this.batchSize)
            this.flush();
    }
    _sendBatch(entries) {
        // Guard for direct subclass calls — internal paths always pass non-empty batches.
        if (entries.length === 0)
            return;
        // Serialize before registering the controller. If metadata contains circular
        // references JSON.stringify throws — doing this after set() would strand a
        // stale controller in _inFlightControllers with no fetch ever started.
        let body;
        try {
            body = JSON.stringify({ logs: entries });
        }
        catch (_a) {
            // Un-serialisable payload (e.g. circular metadata) — drop permanently.
            this._onBatchDropped(entries.length);
            return;
        }
        const controller = new AbortController();
        // Abort stalled requests so in-flight connections don't pile up under a slow server.
        // Store timeoutId alongside entries so _beaconFlush can cancel it when aborting,
        // preventing dangling timers that fire harmlessly but hold references for 10 s each.
        const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        this._inFlightControllers.set(controller, { entries, timeoutId });
        fetch(this.batchUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
            body,
            signal: controller.signal,
        }).then((res) => {
            clearTimeout(timeoutId);
            this._inFlightControllers.delete(controller);
            if (res.ok) {
                // Successful delivery — clear retry counts and notify subclasses.
                entries.forEach(e => this._entryRetries.delete(e));
                this._onBatchDelivered(entries.length);
            }
            else if (res.status === 429 || res.status >= 500) {
                // Retryable HTTP error — re-queue up to MAX_RETRIES, then drop.
                this._requeueOrDrop(entries);
            }
            // 4xx (other than 429) are permanent failures (bad key, bad payload) — drop with notification.
            else {
                this._onBatchDropped(entries.length);
            }
        }).catch(() => {
            clearTimeout(timeoutId);
            // Distinguish beacon-abort from timeout / network failure before removing
            // the controller from the map.
            //
            // When _beaconFlush aborts this controller it immediately calls .clear() on
            // _inFlightControllers, so by the time this microtask runs has(controller)
            // is false → beacon already reclaimed the entries, do NOT re-queue.
            //
            // When a REQUEST_TIMEOUT_MS timeout fires or a network error occurs, the map
            // still contains the controller → re-queue for retry.
            const beaconAborted = !this._inFlightControllers.has(controller);
            this._inFlightControllers.delete(controller);
            if (!beaconAborted) {
                this._requeueOrDrop(entries);
            }
        });
    }
    _requeueOrDrop(entries) {
        var _a;
        // Increment per-entry retry count and re-queue only those under the limit.
        // Entries that share the same LogEntry reference across retries are tracked
        // by the WeakMap — object identity is preserved by the spread re-queue.
        const toRetry = [];
        const toDrop = [];
        for (const entry of entries) {
            const retries = ((_a = this._entryRetries.get(entry)) !== null && _a !== void 0 ? _a : 0) + 1;
            if (retries <= MAX_RETRIES) {
                this._entryRetries.set(entry, retries);
                toRetry.push(entry);
            }
            else {
                this._entryRetries.delete(entry);
                toDrop.push(entry);
            }
        }
        if (toRetry.length > 0) {
            // Prepend retry entries and keep only the NEWEST queue entries that fit —
            // consistent with _enqueue's drop-oldest policy. splice(MAX_QUEUE_SIZE) would
            // drop from the END (newest), so we slice the queue instead.
            const slots = Math.max(0, MAX_QUEUE_SIZE - toRetry.length);
            // slice(-0) === slice(0) returns the full array — guard slots === 0 explicitly.
            const keptQueue = slots === 0 ? [] : slots < this.queue.length ? this.queue.slice(-slots) : this.queue;
            const dropped = this.queue.length - keptQueue.length;
            if (dropped > 0)
                this._onBatchDropped(dropped);
            this.queue = [...toRetry, ...keptQueue];
        }
        if (toDrop.length > 0)
            this._onBatchDropped(toDrop.length);
    }
    // Protected so subclasses can observe beacon flushes (e.g. test instrumentation).
    // Called by beforeunload, pagehide (not persisted), and visibilitychange → hidden.
    // A second call aborts the keepalive issued by the first and re-sends via sendBeacon — safe.
    // No-op after destroy() — _destroyed is set at the end of destroy(), after this runs.
    _beaconFlush() {
        if (this._destroyed)
            return;
        // Collect in-flight entries in insertion order to preserve chronological
        // ordering, then abort all controllers (including any prior keepalive).
        // Reclaimed entries retain their existing _entryRetries counts — an entry
        // that already failed N times has MAX_RETRIES - N beacon retries remaining.
        // Cancel their timeout handles here — after .clear() the .catch() microtasks
        // will find has(controller) === false and skip re-queue, so the timeouts
        // would fire harmlessly but still hold references for REQUEST_TIMEOUT_MS.
        const reclaimed = [];
        for (const [controller, { entries, timeoutId }] of this._inFlightControllers) {
            if (timeoutId !== null)
                clearTimeout(timeoutId);
            controller.abort();
            reclaimed.push(...entries);
        }
        this._inFlightControllers.clear();
        if (reclaimed.length > 0) {
            this.queue = [...reclaimed, ...this.queue];
            // Apply the same cap-and-drop-oldest policy as _requeueOrDrop so the
            // reclaim path cannot silently exceed MAX_QUEUE_SIZE under heavy load.
            const overage = this.queue.length - MAX_QUEUE_SIZE;
            if (overage > 0) {
                this.queue.splice(0, overage);
                this._onBatchDropped(overage);
            }
        }
        if (this.queue.length === 0)
            return;
        // Send all queued entries in capped chunks — the API rejects batches over
        // MAX_BATCH_ENTRIES. Multiple keepalive fetches on unload are valid; browsers
        // hold the page alive until all keepalive requests complete or time out.
        const encoder = new TextEncoder();
        const chunkSize = Math.min(this.batchSize, MAX_BATCH_ENTRIES);
        while (this.queue.length > 0) {
            const chunk = this.queue.splice(0, chunkSize);
            let body;
            try {
                body = JSON.stringify({ logs: chunk });
            }
            catch (_a) {
                // Un-serialisable chunk (circular metadata) — drop and continue with the rest.
                this._onBatchDropped(chunk.length);
                continue;
            }
            // Use byte length for the keepalive size check — String.length counts UTF-16
            // code units, not bytes, and emoji/CJK characters can be 2–4 bytes each.
            const bodyBytes = encoder.encode(body).length;
            // Prefer fetch with keepalive: true — supports custom headers (x-api-key)
            // and the browser guarantees delivery through page unload.
            // Track the controller so a subsequent _beaconFlush (e.g. visibilitychange
            // then beforeunload) can abort it and reclaim the payload via sendBeacon.
            if (bodyBytes < KEEPALIVE_SIZE_LIMIT) {
                const controller = new AbortController();
                // Keepalive fetches have no REQUEST_TIMEOUT_MS timer — the browser manages
                // their lifecycle on unload. Store timeoutId as null so _beaconFlush
                // destructor skips clearTimeout for these entries.
                this._inFlightControllers.set(controller, { entries: chunk, timeoutId: null });
                fetch(this.batchUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
                    body,
                    keepalive: true,
                    signal: controller.signal,
                }).then((res) => {
                    this._inFlightControllers.delete(controller);
                    if (res.ok) {
                        // Mirror _sendBatch delivery cleanup so subclass hooks and retry state
                        // are consistent regardless of which send path was used.
                        chunk.forEach(e => this._entryRetries.delete(e));
                        this._onBatchDelivered(chunk.length);
                    }
                    else if (res.status === 429 || res.status >= 500) {
                        // Retryable server error — re-queue up to MAX_RETRIES, then drop.
                        this._requeueOrDrop(chunk);
                    }
                    else {
                        // Permanent 4xx failure (bad key, bad payload) — drop with notification.
                        this._onBatchDropped(chunk.length);
                    }
                }).catch(() => {
                    // Mirror _sendBatch's beacon-abort detection: check map presence BEFORE
                    // deleting. When _beaconFlush aborts this controller it calls .clear(),
                    // so has() is false → beacon already reclaimed entries, skip sendBeacon.
                    // When a genuine network error fires, the controller is still in the map
                    // → has() is true → fall back to sendBeacon.
                    // Using controller.signal.aborted here is wrong: a timeout-or-external
                    // abort also sets aborted=true but should still attempt sendBeacon.
                    const beaconAborted = !this._inFlightControllers.has(controller);
                    this._inFlightControllers.delete(controller);
                    // Fall back to sendBeacon on genuine network failure.
                    // Note: this .catch() is async and best-effort — may not run before
                    // the page fully unloads. The keepalive fetch is the primary guarantee.
                    // On double-failure (keepalive + sendBeacon both fail), entries are lost;
                    // this is an accepted limitation of unload flushing.
                    if (!beaconAborted) {
                        if (typeof navigator.sendBeacon === 'function') {
                            const queued = navigator.sendBeacon(this.beaconUrl, new Blob([body], { type: 'application/json' }));
                            if (!queued)
                                this._onBatchDropped(chunk.length);
                        }
                        else {
                            this._onBatchDropped(chunk.length);
                        }
                    }
                });
            }
            else {
                // Chunk body exceeds keepalive byte limit — send via sendBeacon directly.
                if (typeof navigator.sendBeacon === 'function') {
                    const queued = navigator.sendBeacon(this.beaconUrl, new Blob([body], { type: 'application/json' }));
                    if (!queued)
                        this._onBatchDropped(chunk.length);
                }
                else {
                    // No send path available for this oversized chunk — notify subclasses.
                    this._onBatchDropped(chunk.length);
                }
            }
        }
    }
}
//# sourceMappingURL=logger.js.map