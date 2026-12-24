# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run build      # tsc → dist/ (ESM + .d.ts + source maps)
```

To test the SDK interactively, open `scripts/consume-test.html` in a browser after building. It imports from `../dist/index.js`.

There is no test runner configured — verification is done manually via the HTML playground.

## Architecture

**ESM-only browser SDK** (`"type": "module"`, target ES2017 + DOM lib, `module: NodeNext`). No Node.js APIs anywhere. All relative imports use explicit `.js` extensions (required by `moduleResolution: NodeNext`).

### Source layout

- `src/types.ts` — `LogLevel`, `LogEntry`, `LoggerConfig` interfaces
- `src/logger.ts` — `Logger` class (all logic lives here)
- `src/index.ts` — re-exports `Logger` and types

### Types

**`LogLevel`** — `'info' | 'warn' | 'error' | 'debug'`. Exported for consumers; not used internally in `logger.ts`.

**`LogEntry`**
- `level: LogLevel | (string & {})` — the union preserves autocomplete for standard levels while accepting arbitrary strings. `string & {}` prevents the union from collapsing to plain `string`.
- `created_at: string` — **required**, ISO 8601, stamped at enqueue time by `_enqueue`. Represents the client-side event time, not the server ingest time. Must match the API's `CreateLogDto.created_at` field name.
- `metadata?: Record<string, unknown>` — passed as-is to `JSON.stringify`; no sanitisation.

**`LoggerConfig`** — `apiKey` (required), `endpoint`, `batchSize`, `flushInterval`, `service`, `environment`, `hostname`.

### Logger internals

The SDK batches log entries in a private `queue: LogEntry[]` and flushes via three paths:

1. **Periodic timer** — `setInterval` at `flushInterval` (default 5 s), calls `flush()` → `_sendBatch()`
2. **Batch size trigger** — `_enqueue()` calls `flush()` immediately when `queue.length >= batchSize` (default 20)
3. **Page lifecycle** — `beforeunload`, `pagehide` (not persisted), and `visibilitychange` (tab hidden) all call `_beaconFlush()`

`visibilitychange` must call `_beaconFlush()`, not `flush()` — browsers cancel plain fetches when a tab is hidden or backgrounded.

### In-flight tracking (`_inFlightControllers`)

Every active fetch — both regular batches from `_sendBatch` and the keepalive fetch from `_beaconFlush` — is registered in `protected _inFlightControllers: Map<AbortController, { entries: LogEntry[]; timeoutId: ReturnType<typeof setTimeout> | null }>`. This map is the mechanism by which `_beaconFlush` can atomically abort all pending network work, cancel their timeout handles, and reclaim every entry before issuing the final beacon. Entries are reclaimed in **insertion order** (Map preserves it) so chronological ordering is maintained.

`timeoutId` is `null` for keepalive fetches (no timeout on the unload path). `_beaconFlush` calls `clearTimeout(timeoutId)` for each entry it aborts, preventing dangling timer handles.

`_inFlightControllers` is `protected` to allow test subclasses to inspect it. Any subclass code that reads it must destructure `{ entries }` from the value.

### `_sendBatch(entries)` — `protected`

- Guards against empty arrays (safety net for direct subclass calls; internal paths never pass empty batches).
- **Serialises to JSON first** — `JSON.stringify` runs before the `AbortController` is created. If metadata contains circular references it throws; the batch is dropped via `_onBatchDropped` and the method returns early. This prevents a stale controller from being stranded in `_inFlightControllers` with no fetch ever started.
- Creates an `AbortController`, registers it in `_inFlightControllers`, sets a `REQUEST_TIMEOUT_MS` (10 s) timer that calls `controller.abort()` if the server stalls, then fires the fetch.
- `.then(res)` — clears the timeout, deletes controller from map, calls `_entryRetries.delete` + `_onBatchDelivered` on `res.ok`; calls `_requeueOrDrop` on 429 / 5xx; calls `_onBatchDropped` on other 4xx (permanent failures).
- `.catch()` — clears the timeout, checks `_inFlightControllers.has(controller)` **before** deleting to distinguish beacon-abort from timeout/network failure. When `_beaconFlush` aborts a controller it immediately calls `.clear()` on the map, so by the time the microtask runs `has()` returns false → beacon already reclaimed entries, do not re-queue. When a timeout or network error fires, the map still contains the controller → re-queue via `_requeueOrDrop`.

### `_beaconFlush()` — `protected`

- Early return if `_destroyed`.
- Iterates `_inFlightControllers`, cancels each `timeoutId` (if non-null), aborts every controller, collects all entries into `reclaimed[]` in insertion order, then calls `.clear()`.
- Prepends `reclaimed` to `this.queue`. After prepending, applies the `MAX_QUEUE_SIZE` cap — drops oldest entries via `splice(0, overage)` and calls `_onBatchDropped(overage)` if the merged size exceeds the cap.
- Reclaimed entries retain their existing `_entryRetries` counts — an entry that already failed N times has `MAX_RETRIES - N` beacon retries remaining.
- Drains queue into chunks, serialises each to `body`.
- Each chunk is serialised with a try/catch — un-serialisable chunks (circular metadata) call `_onBatchDropped` and `continue` to the next chunk rather than aborting the whole flush.
- **Size check uses `TextEncoder.encode(body).length` (bytes)** — not `body.length` (UTF-16 code units). Emoji and CJK characters are 2–4 bytes each; using code-unit length would let oversized bodies through the keepalive limit.
- **Small body (`< KEEPALIVE_SIZE_LIMIT` = 60 000 bytes):** issues `fetch(..., { keepalive: true, signal: controller })` — the new keepalive controller is **also** registered in `_inFlightControllers`. `.then(res)` checks `res.ok` and mirrors `_sendBatch`'s full response-status branching (ok → `_onBatchDelivered`; 429/5xx → `_requeueOrDrop`; other 4xx → `_onBatchDropped`). The keepalive `.catch()` uses `_inFlightControllers.has(controller)` (checked before delete) to distinguish a second `_beaconFlush` abort from a genuine network failure — only the latter falls back to `sendBeacon`. `sendBeacon`'s boolean return value is checked and `_onBatchDropped` is called on `false`.
- **Large body (`>= KEEPALIVE_SIZE_LIMIT`):** uses `sendBeacon` directly. API key goes in `?api_key=` query param because `sendBeacon` cannot set headers. `sendBeacon`'s return value is checked; `_onBatchDropped` is called on `false`.
- On double-failure (keepalive fails, `sendBeacon` also fails), entries are permanently lost — accepted limitation of unload flushing.

### `flush()` — public

Guards `_destroyed` before doing anything. Splices the queue and calls `_sendBatch`.

### `destroy()` — public

Guards `_destroyed` at the top — safe to call multiple times. Order of operations matters:

1. Early return if already destroyed.
2. Clear the interval timer.
3. Remove `beforeunload`, `pagehide`, and `visibilitychange` listeners.
4. Remove `onerror` / `unhandledrejection` listeners (if `captureErrors()` was called).
5. `_captureEnabled = false`.
6. **`_beaconFlush()`** — must run before `_destroyed` is set; otherwise the `_destroyed` guard inside `_beaconFlush` would block the final flush.
7. **`_destroyed = true`** — all subsequent calls to `flush()`, `_beaconFlush()`, and `_enqueue()` become no-ops.

### `captureErrors()` — public

- Idempotent: guarded by `_captureEnabled`. No-op if already called or if `_destroyed`.
- Stores listener function references in `_onError` / `_onUnhandledRejection` so they can be removed by `destroy()`.
- Returns `this` for chaining.

### `queueSize` — public getter

Returns `this.queue.length`. Use this instead of accessing `queue` directly (which is `private`).

### API key validation

The constructor trims `config.apiKey` first (`trimmedKey = (config.apiKey || '').trim()`), then validates and stores that single trimmed value. This means validation and storage are always consistent — a space-padded valid key does not produce a false "invalid" warning. The key itself is never included in any warning message. Validation is advisory — the logger is still created with whatever trimmed value results.

### Constructor config validation summary

| Field | Rule | Fallback |
|-------|------|---------|
| `apiKey` | trimmed; warns if empty or fails `/^lgr_(sandbox\|live)_[0-9a-f]{64}$/` | stored as `''` |
| `batchSize` | must be a finite **integer** in [1, 100]; warns on float, out-of-range, or non-finite | clamped via `Math.trunc(Math.max(1, Math.min(v, 100)))` or `DEFAULT_BATCH_SIZE` |
| `flushInterval` | must be finite and > 0; warns otherwise | `DEFAULT_FLUSH_INTERVAL` (5 000 ms) |
| `endpoint` | trailing slashes stripped; warns if empty (falls back to default), if non-localhost HTTP (key transmitted unencrypted), or if it ends with `/v1` (would double the path) | `'https://api.logirasdk.com'` |

### Key constraints

- `endpoint` defaults to `https://api.logirasdk.com`; batch URL is `{endpoint}/v1/logs/batch`. **Do not include `/v1` in `endpoint`** — the SDK appends it automatically, producing `/v1/v1/logs/batch` and silent 404s if you do.
- `beaconUrl` embeds the API key as `?api_key=<encoded>` — it appears in browser network logs and server access logs. This is a known, accepted trade-off of the `sendBeacon` fallback path.
- `sendBeacon` cannot set headers — API key must go in the query param on that path.
- On network failure in `_sendBatch`, entries are prepended to the front of the queue (not appended) to preserve relative ordering with any entries enqueued while the batch was in-flight.

### Build output

`dist/` contains `.js`, `.d.ts`, and `.d.ts.map` + `.js.map` source map files for `index`, `logger`, and `types`. The `types.js` file is empty — TypeScript types compile away.

`package.json` exports map has `"types"` listed **before** `"import"` within the conditions object — TypeScript 5.x `"moduleResolution": "bundler"` consumers evaluate conditions in declaration order and must find `"types"` first. A `"default"` fallback is also present for non-ESM-aware consumers. There is no `"main"` field — modern bundlers and Node.js ESM use `"exports"` exclusively.

`"sideEffects": false` is set in `package.json` to enable tree-shaking in downstream bundler builds.

`tsconfig.json` enables `"noUncheckedIndexedAccess"` and `"isolatedModules"` in addition to `"strict": true`. `noUncheckedIndexedAccess` closes the type-safety gap on array element access; `isolatedModules` prevents use of `const enum` or ambient re-exports that would silently break esbuild/Babel transpilation of downstream consumers.

## Subclassing for instrumentation

`_sendBatch` and `_beaconFlush` are both `protected`. Override both to fully instrument all send paths:

```js
class InstrumentedLogger extends Logger {
  _sendBatch(entries) {
    super._sendBatch(entries);
    // entries have been registered in _inFlightControllers and fetch fired
  }
  _beaconFlush() {
    // Read _inFlightControllers BEFORE calling super — super aborts and clears it.
    // Destructure { entries } from each map value (value is { entries, timeoutId }).
    // Do NOT credit a "sent" counter here — _onBatchDelivered handles confirmed
    // deliveries from both _sendBatch and keepalive paths. Crediting before network
    // confirmation double-counts entries that the keepalive later drops.
    let inFlight = 0;
    for (const { entries } of this._inFlightControllers.values()) inFlight += entries.length;
    const total = this.queueSize + inFlight;
    super._beaconFlush();
    // total is the number of entries that were attempted — not necessarily delivered
  }
}
```

Overriding only `_sendBatch` misses entries flushed via the beacon path — always override both.

## Gotchas

- **`visibilitychange` must call `_beaconFlush`, not `flush()`** — browsers cancel in-flight plain fetches when a tab is hidden. Using `flush()` on `visibilitychange` silently drops logs on tab-switch.
- **`_destroyed` is set after `_beaconFlush` in `destroy()`** — this is intentional. Moving `_destroyed = true` before `_beaconFlush()` would block the final flush via the guard inside `_beaconFlush`.
- **`destroy()` is idempotent** — it checks `_destroyed` as its first statement and returns early on subsequent calls. Safe to call multiple times.
- **`_sendBatch` beacon-abort vs. timeout/network** — the `.catch()` block checks `_inFlightControllers.has(controller)` **before** deleting it. When `_beaconFlush` aborts a controller it calls `.clear()` on the map synchronously; by the time the microtask runs, `has()` is false → beacon already reclaimed entries, do not re-queue. A timeout abort or network failure leaves the controller in the map → `has()` is true → re-queue. Do not revert to the old `!controller.signal.aborted` check — it cannot distinguish beacon from timeout or external abort.
- **Keepalive `.catch()` also uses map-presence, not `signal.aborted`** — the keepalive fetch's `.catch()` applies the same `_inFlightControllers.has(controller)` check (before delete) to decide whether to fall back to `sendBeacon`. Using `!controller.signal.aborted` is wrong there too: an external abort or request interceptor also sets `signal.aborted = true` but should still attempt the `sendBeacon` fallback.
- **Keepalive fetch tracked in `_inFlightControllers`** — unlike a plain `_sendBatch` fetch, the keepalive in `_beaconFlush` also registers its controller. This allows a second `_beaconFlush` call (e.g. `visibilitychange` then `beforeunload`) to abort the first keepalive and re-send its payload via `sendBeacon` rather than letting both deliver independently.
- **Keepalive `.then()` checks `res.ok`** — the keepalive path performs the same full response-status branching as `_sendBatch`. Do not simplify it to `() =>` (no `res` parameter) — that would treat every response including 4xx/5xx as a successful delivery and silently discard failed batches without retry.
- **`sendBeacon` return value must be checked** — `navigator.sendBeacon()` returns `false` when the browser fails to queue the data. Both call sites (keepalive fallback and oversized-chunk path) check the return value and call `_onBatchDropped` on `false`. Do not drop the return-value check.
- **`_beaconFlush` reclaim caps at `MAX_QUEUE_SIZE`** — after prepending reclaimed in-flight entries to `this.queue`, the merged length may exceed `MAX_QUEUE_SIZE`. The oldest entries are dropped via `splice(0, overage)` and `_onBatchDropped(overage)` is called. Do not remove this cap — without it, heavy in-flight traffic at unload time can silently exceed the memory limit.
- **Re-queue uses spread into a new array, not `unshift`** — `Array.unshift(...entries)` spreads all entries as individual arguments. V8's argument limit (~65 536) makes this unsafe for large batches. Always use `this.queue = [...entries, ...this.queue]`.
- **`LogLevel | (string & {})` not `LogLevel | string`** — `LogLevel | string` collapses to plain `string`, defeating autocomplete. The `string & {}` trick preserves the literal-type hints while still accepting arbitrary level strings at runtime.
- **`LogEntry.created_at` is required** — `_enqueue` always stamps it. Any manual construction of a `LogEntry` object outside of `_enqueue` must include a `created_at` field. This matches the API's `CreateLogDto.created_at` — never rename it to `timestamp`.
- **`captureErrors()` after `destroy()` is a no-op** — the `_destroyed` guard prevents re-attaching listeners that can never be removed.
- **`flush()` and `_beaconFlush()` are no-ops after `destroy()`** — both check `_destroyed` as their first statement.
- **`batchSize` must be a finite integer in [1, `MAX_BATCH_ENTRIES`]** — non-integer values (e.g. `2.7`) warn and are truncated via `Math.trunc`, not rounded. `0`, negative, or `NaN` would cause an infinite loop in `flush()` because `splice(0, 0|NaN)` is a no-op. Never relax the `isFinite` + `isInteger` checks. The same `isFinite` guard applies to `flushInterval`.
- **`flushInterval` must be > 0** — the constructor warns and falls back to the 5 s default for non-positive values. Browsers silently clamp `setInterval` delays ≤ 0 to ~1 ms, flooding the network.
- **API key is trimmed before validation and storage** — `trimmedKey = (config.apiKey || '').trim()` is computed once and used for both. Do not validate the raw `config.apiKey` and store a differently-trimmed value — this causes false "invalid" warnings for space-padded valid keys.
- **`endpoint` must not include `/v1`** — the SDK always appends `/v1/logs/batch`. Passing `endpoint: 'https://api.logirasdk.com/v1'` produces `batchUrl = '.../v1/v1/logs/batch'` → silent 404 on every request. The constructor warns on `base.endsWith('/v1')` but does not strip it automatically.
- **Empty `endpoint` falls back to the default** — `endpoint: ''` or `endpoint: '///'` resolves to an empty base after trailing-slash stripping and falls back to `'https://api.logirasdk.com'` with a warning. The `??` operator alone does not cover empty string; the fallback uses `rawBase || 'https://api.logirasdk.com'`.
- **HTTP endpoint warning excludes common loopback addresses** — `localhost`, `127.0.0.1`, `[::1]`, and `0.0.0.0` are excluded from the "unencrypted" warning. Any other HTTP endpoint triggers it.
- **Queue is capped at `MAX_QUEUE_SIZE` (10 000)** — `_enqueue` drops the oldest entry and calls `_onBatchDropped(1)` when the cap is reached, then explicitly calls `flush()` and returns early. `_requeueOrDrop` and the `_beaconFlush` reclaim path both apply the same cap. Callers must not rely on unbounded accumulation.
- **`pagehide` is required for mobile** — `beforeunload` is not fired on iOS Safari, Chrome for Android, or any bfcache navigation. The `pagehide` listener calls `_beaconFlush()` only when `!ev.persisted` (true page unload, not bfcache suspension). Both listeners must be registered and removed by `destroy()`.
- **`JSON.stringify` failures drop the batch** — if `metadata` contains circular references or other un-serialisable values, the entire batch is dropped and `_onBatchDropped` is called. There is no per-entry fallback. In `_beaconFlush`, the loop uses `continue` so remaining chunks are still sent.
- **`hostname` on `LogEntry`** — both `LoggerConfig` and `LogEntry` have an optional `hostname` field. It is stamped by `_enqueue` and can be changed after construction via `setContext({ hostname })`. Useful for distinguishing CDN edge workers or iframe origins.
- **`TextEncoder` for keepalive size check** — `body.length` returns UTF-16 code units, not bytes. Always use `new TextEncoder().encode(body).length` to compare against `KEEPALIVE_SIZE_LIMIT`. Never revert to `body.length`.
- **`_onBatchDelivered` is called on the keepalive path too** — the keepalive `.then()` mirrors `_sendBatch`'s delivery cleanup: deletes `_entryRetries` entries and calls `_onBatchDelivered`. Subclass delivery counts are consistent regardless of which send path was used.
- **`_inFlightControllers` stores `{ entries, timeoutId }`** — the map value is `{ entries: LogEntry[]; timeoutId: ReturnType<typeof setTimeout> | null }`. `timeoutId` is `null` for keepalive fetches. Any subclass code that reads `_inFlightControllers` must destructure `{ entries }` from the value — accessing `.length` directly on the map value will be `undefined`.
- **`_requeueOrDrop` drops the OLDEST queue entries when merged size exceeds `MAX_QUEUE_SIZE`** — consistent with `_enqueue`'s drop-oldest policy. Implemented via `this.queue.slice(-slots)` to keep the newest entries. Do not revert to `merged.splice(MAX_QUEUE_SIZE)` which drops from the END (newest entries). The `slots === 0` case is guarded explicitly before `slice(-slots)` because `slice(-0) === slice(0)` returns the full array in JavaScript — without this guard, no entries would be dropped when `toRetry.length >= MAX_QUEUE_SIZE`.
- **`_onBatchDropped` is called for all permanent drops** — including queue capacity overflows in `_enqueue`, `_requeueOrDrop`, and the `_beaconFlush` reclaim path; `sendBeacon` returning `false`; and oversized chunks in `_beaconFlush` when `sendBeacon` is unavailable. It is not limited to MAX_RETRIES exhaustion.
- **Do not credit `sentCount` in a `_beaconFlush` subclass override** — `_onBatchDelivered` is called on confirmed delivery from both `_sendBatch` and keepalive paths. Crediting a sent counter in `_beaconFlush` before network confirmation double-counts entries that the keepalive later drops (429, network failure) in both sent and error stats.
- **`exports` map condition order matters** — `"types"` must appear before `"import"` in the `package.json` exports conditions object. TypeScript 5.x `"moduleResolution": "bundler"` consumers resolve conditions in declaration order; placing `"types"` after `"import"` causes type resolution to silently fail for those consumers.
- **`parseInt` calls in `scripts/consume-test.html` use radix 10** — always pass the explicit radix argument (`parseInt(value, 10)`) to prevent hexadecimal mis-parsing from `0x`-prefixed inputs.
- **`parseInt(...) || fallback` coerces `0` to the fallback** — `0` is falsy, so `parseInt('0', 10) || 20` evaluates to `20` rather than `0`. Use `Number.isNaN(result) ? fallback : result` when the intent is to fall back only on non-numeric input, not on `0`.
- **`setFilter` does not hide `system`-level console entries** — the filter condition is `filter !== 'all' && lv !== filter && lv !== 'system'`. System entries (SDK dispatch/beacon messages) are always visible regardless of the active level filter. Do not remove the `lv !== 'system'` guard.
- **`throwError` and `rejectPromise` test functions must use async dispatch** — both playground test buttons fire via `setTimeout(() => { throw ... }, 0)` and `Promise.reject(...)` respectively so the browser emits them as `window.error` / `unhandledrejection` global events. Throwing synchronously inside a click handler produces a catchable exception that never reaches `captureErrors()` listeners.
