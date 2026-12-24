# logira-sdk-browser

Official Browser SDK for [Logira](https://logirasdk.com) — structured, per-project log ingestion for web applications.

## Installation

```bash
npm install logira-sdk-browser
```

ESM-only package. Requires a bundler (Vite, webpack, Rollup, etc.) or a browser environment that supports native ES modules. There is no CommonJS build — do not use `require()`.

## Quick start

```typescript
import { Logger } from 'logira-sdk-browser';

const logger = new Logger({ apiKey: 'lgr_live_...' });

logger.info('App initialized', { version: '1.0.0' });
logger.warn('Slow response detected', { duration_ms: 1500 });
logger.error('Payment failed', { code: 'CARD_DECLINED' });
```

## Configuration

Pass a configuration object to the `Logger` constructor.

```typescript
const logger = new Logger({
  apiKey: 'lgr_live_...',
  service: 'checkout',
  batchSize: 10,
  flushInterval: 3000,
});
```

| Option | Type | Default | Description |
|---|---|---|---|
| `apiKey` | `string` | — | **Required.** Your Logira API key. Must match `lgr_(sandbox\|live)_[0-9a-f]{64}`. |
| `service` | `string` | `undefined` | Service name attached to every log entry (e.g. `'frontend'`, `'checkout'`). |
| `batchSize` | `number` | `20` | Number of entries to accumulate before an automatic flush. Integer in [1, 100]. |
| `flushInterval` | `number` | `5000` | Milliseconds between periodic flushes. Must be greater than `0`. |
| `endpoint` | `string` | `'https://api.logirasdk.com'` | Base URL of the Logira API. Do **not** include `/v1` — the SDK appends it automatically. |

> **Note:** `endpoint` exists for self-hosted or staging deployments. The vast majority of users should omit it.

## Log levels

Four named helpers cover the standard levels:

```typescript
logger.info('User signed in', { userId: 'u_123' });
logger.warn('Retry attempt', { attempt: 2 });
logger.error('Unhandled exception', { stack: err.stack });
logger.debug('Cache miss', { key: 'product:42' });
```

For arbitrary levels, use `custom`:

```typescript
logger.custom('trace', 'Render started', { component: 'ProductCard' });
logger.custom('audit', 'Permission granted', { resource: 'orders' });
```

### Method signatures

```typescript
logger.info(message: string, metadata?: Record<string, unknown>, traceId?: string): void
logger.warn(message: string, metadata?: Record<string, unknown>, traceId?: string): void
logger.error(message: string, metadata?: Record<string, unknown>, traceId?: string): void
logger.debug(message: string, metadata?: Record<string, unknown>, traceId?: string): void
logger.custom(level: string, message: string, metadata?: Record<string, unknown>, traceId?: string): void
```

Use `traceId` to correlate log entries across a request or user flow:

```typescript
const traceId = crypto.randomUUID();
logger.info('Checkout started', { cartItems: 3 }, traceId);
logger.info('Payment submitted', { gateway: 'stripe' }, traceId);
```

## Error capture

Call `captureErrors()` to automatically log uncaught JavaScript errors and unhandled promise rejections:

```typescript
const logger = new Logger({ apiKey: 'lgr_live_...' });
logger.captureErrors();
```

This hooks `window.onerror` and `window.onunhandledrejection`. Both are cleaned up when you call `destroy()`.

`captureErrors()` returns `this` and is idempotent — calling it multiple times has no effect.

```typescript
// Chaining
const logger = new Logger({ apiKey: 'lgr_live_...' }).captureErrors();
```

## Batching and flushing

Logs are buffered locally and sent in batches to `POST /v1/logs/batch`. This minimises network requests and ensures delivery even during rapid bursts.

### Automatic flush triggers

| Trigger | Behaviour |
|---|---|
| **Batch size** | Flushes immediately when the queue reaches `batchSize` entries. |
| **Flush interval** | Flushes every `flushInterval` milliseconds (default 5 s). |
| **`beforeunload`** | Fires when the page is about to close. |
| **`pagehide`** | Fires on mobile browsers and bfcache navigations where `beforeunload` is unreliable. |
| **`visibilitychange`** | Flushes when the tab is hidden (e.g. user switches tabs). |

### Unload flushing

When the page is unloading, the SDK cannot rely on regular `fetch` calls completing. The unload path works as follows:

1. Any in-flight regular fetches are aborted and their entries are reclaimed.
2. The queue is drained in chunks.
3. Small chunks (under 60 KB) are sent via `fetch` with `keepalive: true`.
4. Larger chunks, or when keepalive fails, fall back to `navigator.sendBeacon`. Because `sendBeacon` cannot set custom headers, the API key is passed as the `?api_key=` query parameter on that path.

### Manual flush

```typescript
await logger.flush();
```

Calling `flush()` drains the current queue immediately. Useful before a known navigation or on a form submit.

## Cleanup

Call `destroy()` when the logger is no longer needed (e.g. during SPA route teardown or component unmount):

```typescript
logger.destroy();
```

`destroy()` will:

1. Clear the periodic flush timer.
2. Remove all page lifecycle listeners (`beforeunload`, `pagehide`, `visibilitychange`).
3. Remove error capture listeners if `captureErrors()` was called.
4. Flush all remaining queued entries.

`destroy()` is idempotent and safe to call multiple times.

## Raw HTTP API

If you prefer to send logs without the SDK, use the batch endpoint directly:

```bash
curl -X POST https://api.logirasdk.com/v1/logs/batch \
  -H "Content-Type: application/json" \
  -H "x-api-key: lgr_live_..." \
  -d '{
    "logs": [
      {
        "level": "info",
        "message": "User signed in",
        "service": "frontend",
        "created_at": "2026-12-24T10:00:00.000Z",
        "metadata": { "userId": "u_123" }
      }
    ]
  }'
```

> **Note:** `sendBeacon` cannot set the `x-api-key` header. When using `sendBeacon` from the browser directly, pass the key as `?api_key=lgr_live_...` in the URL instead.

See the [API reference](https://logirasdk.com/api-reference) for the full log schema and error codes.
