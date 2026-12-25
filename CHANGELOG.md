# Changelog

## 0.5.3

- Hardened `formatResult()` fallback for null-prototype objects containing non-JSON values (e.g., `BigInt`), preventing `TypeError` on `String(val)`.
- Filtered Python `None` (`null`/`undefined`) for optional keyword arguments in `wrapPiTool` so calls like `await read("README.md", limit=None)` omit the optional field instead of passing `null`.
- Code quality cleanup from OpenCodeReview audit: removed all `any` casts in `extensions/`, eliminated nested ternaries, removed unused `FormatBudget.truncated`, and deduplicated error message extraction and worker `SIGKILL` helper.

## 0.5.2

- Fixed keyword argument handling for bridged host tools (`read`/`grep`/`find`/`ls`) with `@pydantic/monty@^1.7.0`, which passes `kwargs` as null-prototype objects (`Object.create(null)`) instead of `Object.prototype` objects ([#1](https://github.com/zeshi09/pi-monty-sandbox/pull/1) by @cuamckuu).

## 0.5.1

- Expanded `[Monty Hint]` self-healing diagnostics for `globals()`/`dir()`/`vars()` (suggesting `locals()`), static `unresolved-reference` variable checks (`'name' in locals()`), `Decimal` vs `float` in `math`/`statistics`, `classmethod`/`staticmethod`/`property`, and `bytearray`.
- Reworked `promptSnippet`, `promptGuidelines`, and `description` to be trigger-first and concise so LLMs naturally pick `python_sandbox` for exact `Decimal` math, statistics, CSV/TOML/regex parsing, Python verification, and stateful multi-turn work over mental math, `bash`, or stateless JS scripts.

## 0.5.0

- **Security & Stability (P0)**:
  - Added a 512 KB host-side cap on `stdout` buffer and throttled live `onUpdate` streaming (`75ms`, using `truncateTail`) to prevent Node.js host OOM and O(N²) CPU spikes.
  - Hardened `formatResult()`: fixed nested `None` rendering (`[1, None, 2]`, `{"a": None}`), added `WeakSet` cycle detection, max recursion depth (16), total character budget (64 KB), and safe 4 KB `Uint8Array` preview with proper quote escaping.
  - Wired a unified `AbortController` to both external `AbortSignal` and execution timeout so bridged host tools abort on timeout; added pre-abort check before session checkout, `removeEventListener` cleanup, and late-rejection suppression on `executionPromise`.
  - Hardened `wrapPiTool`: added concurrency semaphore (max 8 concurrent calls), per-snippet call budget (max 100 calls), unique `toolCallId`, `Object.create(null)` argument map, strict trailing non-marker `kwargs` parsing, and unknown keyword argument validation (`TypeError`).
- **Pi 0.85+ API Alignment**:
  - Respect dynamic `ctx.cwd` per tool call (re-mounting `/workspace` if `cwd` changes).
  - Reused Pi's `formatSize`, `truncateTail`, `keyHint("app.tools.expand", "to expand")`, and `context.lastComponent` in `renderResult`.
  - Added tab-completion (`getArgumentCompletions`) to `/pyrestore`, plus `try/catch` error notifications and snapshot slot/memory caps.
  - Aligned `engines.node` to `>=22.19.0`, added `prepublishOnly`, and registered `pi.changelogPath`.
- **Architecture & DX**:
  - Modularized extension into `extensions/monty/{format,bridge,session-manager}.ts` with a thin `extensions/monty-sandbox.ts` Pi/TUI adapter.
  - Reset `overlay` mount on terminal errors (OOM/timeout) and notify the LLM with `[Session reset]`.
  - Fixed `[bridge]` stream newline glue, aligned `timeout_ms` schema default with `execute()`, and expanded `[Monty Hint]` coverage (`super()`, forgotten `await`, timeout, full `MontyTypingError.display()`).

## 0.4.0

- Upgraded to `@pydantic/monty@^1.7.0` with `Decimal` formatting, `streamAsyncCalls: true`, `feedDurationLimitGrace`, `PI_MONTY_MOUNT_WORKSPACE=overlay`, typed Python exceptions from bridge tools, `data` (`DATA`) input injection, TUI telemetry, `/pysnap` & `/pyrestore`, bilingual README (`EN` / `RU`), and cross-platform GitHub Actions CI.

## 0.3.0

- Migrated to `@pydantic/monty@1.1.0` (`random`, `time`, `copy`, `complex`, `Ellipsis`, `osPolicy`, new type markers).

## 0.2.0

- Added opt-in read-only bridge (`PI_MONTY_BRIDGE=1`) and read-only workspace mount (`PI_MONTY_MOUNT_WORKSPACE=1`).
