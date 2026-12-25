# pi-monty-sandbox

**English** | [Русский](./README.ru.md)

Safe, high-performance Python 3.15 execution sandbox extension for [Pi Coding Agent](https://pi.dev) powered by [Pydantic Monty](https://github.com/pydantic/monty) (`@pydantic/monty@^1.7.0`, a memory-safe sandboxed Python VM written in Rust).

Available on the [Pi Package Catalog](https://pi.dev/packages).

> **Requirements**: Node.js `>= 22.19` (required by `@earendil-works/pi-coding-agent@^0.85.1` and `@pydantic/monty@^1.7.0`).

## Features

- **Strict Isolation**: Code executes inside a crash-isolated subprocess sandbox with no direct access to host network, host environment variables, or host filesystem.
- **Stateful REPL**: Variables, functions, classes, dataclasses, and imports persist across tool calls within a session.
- **Sub-millisecond Speed**: Near-instant cold start (~1–5ms from a warm worker pool) compared to seconds for Docker or micro-VMs.
- **Rich Python 3.15 Subset**: Classes with inheritance, `@dataclass`, `with` context managers, `match`/`case`, `eval`/`exec`, `Decimal`, `complex`, `csv`, `tomllib`, `hashlib`, `bisect`, `statistics`, `fnmatch`, `random`, `time`, `copy`, and `asyncio`.
- **Self-Healing Guidance**: Clear actionable `[Monty Hint]` diagnostics when code hits real sandbox boundaries (unsupported modules, `async for`/`async with`, exception groups, native subclassing), steering the LLM to the right workaround.
- **Resource Limits**: Configurable execution timeouts and memory limits enforced inside the Rust VM (128 MB memory cap, per-call execution backstop + 1 s grace, session budgets for cumulative sleep time and host-call suspensions).
- **Type Checking**: Automatic static syntax and type checking diagnostics via Monty's bundled [`ty`](https://docs.astral.sh/ty/) before execution.
- **Live Output Streaming & Custom TUI**: Streams `print()` stdout/stderr and `[bridge]` calls to the Pi TUI with styled headers, execution telemetry (`[4ms]`, `[18ms · 3 bridge · 12KB]`), progress indicators, and Python tracebacks.
- **Structured Input Passing (`data` → `DATA`)**: Pass JSON objects, arrays, or raw strings via the `data` parameter without fragile string escaping inside Python code.
- **Concurrent Read-only Bridge (opt-in)**: Exposes pi's `read`/`grep`/`find`/`ls` tools as `async` Python functions (`await grep("TODO")`, `await asyncio.gather(...)`) with streamed async dispatch (`streamAsyncCalls: true`) and typed Python exceptions (`FileNotFoundError`, `PermissionError`, `TypeError`).
- **Workspace Mounts (`read-only` or `overlay`, opt-in)**: Mounts the project workspace at `/workspace` (default `cwd`) so `open()`, `pathlib.Path`, `os.listdir()`, and local `.py` module imports work directly — with `overlay` keeping all writes strictly in memory.
- **Session Snapshots & Reset**: Save and restore REPL checkpoints anytime via `/pysnap [name]` and `/pyrestore [name]`, or reset state (and any in-memory `overlay` writes) via `/pyreset` or `reset_session: true`.

## Installation

Install globally into Pi:

```bash
pi install npm:pi-monty-sandbox
```

Or install project-locally:

```bash
pi install npm:pi-monty-sandbox -l
```

Or test instantly without installing:

```bash
pi -e npm:pi-monty-sandbox
```

## When to Use: `python_sandbox` vs `bash`

| Task | Recommended Tool | Why |
| --- | --- | --- |
| Math, `Decimal` finance, statistics & combinatorics | `python_sandbox` | Sub-millisecond execution, exact decimal arithmetic, zero side effects |
| Algorithmic reasoning, OOP & logic verification | `python_sandbox` | Safe scratchpad, stateful across multi-turn prompts |
| JSON / CSV / TOML / Regex parsing & transformations | `python_sandbox` | Instant in-memory processing with `json`, `csv`, `tomllib`, `fnmatch`, `re` |
| Hashing & binary encoding | `python_sandbox` | Built-in `hashlib`, `base64`, `binascii` |
| Multi-file search & aggregation across many files | `python_sandbox` (with bridge) | Concurrent `asyncio.gather` over `grep`/`read`/`find`/`ls` in one snippet; only what you `print()` enters model context |
| Safe dry-run scripts transforming project files | `python_sandbox` (`overlay` mount) | Read/write files under `/workspace` entirely in memory without modifying the host repo |
| Async logic verification (`asyncio.run`, `gather`, `create_task`, `wait`) | `python_sandbox` | Built-in async coroutine support |
| Scripts requiring third-party packages (`numpy`, `pandas`, `requests`) | `bash` | Monty sandbox has no pip / site-packages access |
| Persistent workspace file edits or Git operations | `bash` | Monty sandbox never writes to the host filesystem |
| Network requests / API scraping | `bash` | Monty sandbox has no network access |

## Supported Python Subset

Monty implements a CPython 3.15-compatible subset designed for AI-generated code:

- **Supported Language Features**:
  - Functions, closures, `lambda`, `async`/`await`, `asyncio.run` / `gather` / `create_task` / `wait` / `sleep`
  - Classes with inheritance and `@dataclass`
  - `with` context managers (`__enter__`/`__exit__`, files), `match`/`case` (PEP 634)
  - Comprehensions, f-strings, `eval()`/`exec()`, `complex` (`1 + 2j`), `Decimal`, `Ellipsis`
- **Supported Standard Library Modules**:
  `math`, `decimal`, `statistics`, `re`, `json`, `csv`, `tomllib`, `fnmatch`, `hashlib`, `base64`, `binascii`, `itertools`, `collections` (`deque`, `Counter`, `defaultdict`, `namedtuple`), `bisect`, `dataclasses`, `datetime`, `time`, `functools`, `pathlib`, `os` (path operations), `sys`, `typing`, `unicodedata`, `random`, `copy`, `asyncio`, `colorsys`, `keyword`, `stat`, `annotationlib`.
- **Unsupported Modules**:
  Third-party pip packages (`numpy`, `pandas`, `requests`, etc.) and unavailable stdlib modules such as `io`, `heapq`, `string`, `textwrap`, `difflib`, `html`, `enum`, `uuid`, `urllib`, `contextlib`, `struct`, `logging`, `inspect`, `traceback`, `fractions`, `http`, `pickle`, `socket`, `subprocess`, `threading`, `zipfile`, `zlib` (use `bash` if needed).
- **Unsupported Syntax**:
  Generators (`yield`), `del` statement (use `dict.pop()`), method decorators (`@property`, `@classmethod`, `@staticmethod`), `super()` (call `Base.method(self, ...)`), `globals()`/`dir()` (use `locals()`), `bytearray`, `async for`, `async with`, `try*`/`except*` exception groups, PEP 695 `type` aliases, and subclassing built-in exceptions or native types (e.g. `class MyError(Exception)`).
- **Sleeps are capped**:
  A single `time.sleep()` / `asyncio.sleep()` blocks for at most 5 seconds and then returns early (`time.sleep(10)` resumes after ~5 s). Use `bash` for real waits.

## Configuration

Optional features are controlled by environment variables set where pi runs (e.g. in your shell profile or `~/.pi/agent/.env`):

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_MONTY_BRIDGE` | `1` / `true` / `yes` | off | Bridges pi's read-only tools (`read`, `grep`, `find`, `ls`) into the sandbox as `async` Python functions. Calls execute concurrently via `streamAsyncCalls: true`, raise typed Python exceptions (`FileNotFoundError`, `PermissionError`, `TypeError`), and log `[bridge] name(args)` lines in streamed output. Default `timeout_ms` rises to `15000`. |
| `PI_MONTY_MOUNT_WORKSPACE` | `1` / `true` / `yes` / `ro` / `read-only` | off | Mounts the project workspace read-only at `/workspace` (default `cwd`). `open()`, `pathlib.Path`, `os.listdir()`, and local `.py` imports work directly; writes raise `PermissionError`. |
| `PI_MONTY_MOUNT_WORKSPACE` | `overlay` | off | Mounts the project workspace at `/workspace` in **in-memory overlay** mode: reads see the real workspace, writes stay strictly in sandbox memory (never touching host disk), and overlay writes are cleared on `/pyreset` or `reset_session: true`. |

> Any other value for `PI_MONTY_MOUNT_WORKSPACE` (including `read-write`) is intentionally ignored to keep the host filesystem immutable.

## Scenarios & Examples

### 1. Exact Financial (`Decimal`) & Statistical Calculations

```python
from decimal import Decimal
import statistics

prices = [Decimal("19.99"), Decimal("4.50"), Decimal("12.75")]
tax = Decimal("0.0825")
total = sum(prices) * (1 + tax)
print(f"Total with tax: {total:.2f}")
print("Median price:", statistics.median([float(p) for p in prices]))
total.quantize(Decimal("0.01"))  # --> Decimal('40.31')
```

### 2. Parsing CSV / TOML & Computing Hashes

```python
import csv, hashlib, tomllib

cfg = tomllib.loads('[service]\nname = "billing"\nretries = 3\n')
rows = list(csv.DictReader(["id,amount", "1,100", "2,250"]))
digest = hashlib.sha256(cfg["service"]["name"].encode()).hexdigest()[:12]
print(cfg["service"]["name"], sum(int(r["amount"]) for r in rows), digest)
```

### 3. Concurrent Multi-file Aggregation with the Bridge (`PI_MONTY_BRIDGE=1`)

Instead of ~30 separate tool round-trips that bloat the LLM context, run a single snippet that fans out concurrently with `asyncio.gather` and handles missing files with standard Python exceptions:

```python
import asyncio

todo_hits, fixme_hits = await asyncio.gather(
    grep("TODO", path="src"),
    grep("FIXME", path="src"),
)

counts = {}
for line in (todo_hits + "\n" + fixme_hits).splitlines():
    if ":" in line:
        file = line.split(":")[0]
        counts[file] = counts.get(file, 0) + 1

for f, n in sorted(counts.items(), key=lambda kv: -kv[1])[:10]:
    print(f"{n:3} {f}")

try:
    extra = await read("OPTIONAL_NOTES.md")
except FileNotFoundError:
    extra = ""
```

### 4. Safe In-Memory Dry-Run with Overlay Mount (`PI_MONTY_MOUNT_WORKSPACE=overlay`)

Test file transformations, code generators, or report builders against the real project tree without risking any changes to host files:

```python
from pathlib import Path

readme = Path("/workspace/README.md").read_text()
Path("/workspace/preview_summary.txt").write_text(f"Lines: {len(readme.splitlines())}\n")
print(Path("/workspace/preview_summary.txt").read_text())
# Host disk is untouched; /pyreset or reset_session=True wipes the overlay.
```

### 5. Stateful Multi-Turn REPL

1. *"Define a function `calc_fib(n)` and a class `Tracker` in `python_sandbox`."*
2. *"Call `calc_fib(20)` and update `Tracker` state in the next turn."*
3. Run `/pyreset` (or pass `reset_session: true`) whenever you want a clean slate.

## Tool Specification: `python_sandbox`

### Parameters

| Parameter | Type | Description | Default |
| --- | --- | --- | --- |
| `code` | `string` | Pure Python 3.15 code snippet to execute | *Required* |
| `data` | `any` | Optional JSON/structured data or raw string injected as global `DATA` before execution | *Optional* |
| `timeout_ms` | `integer` | Execution timeout in milliseconds (`100`–`30000`) | `5000` (`15000` with bridge) |
| `reset_session` | `boolean` | Clear variables, state, and overlay writes to start a fresh REPL session | `false` |

### Commands

- `/pyreset`: Resets the Python REPL sandbox session (clearing all defined variables, imported modules, and in-memory `overlay` writes).
- `/pysnap [name]`: Saves a binary snapshot of the current REPL session (default slot: `default`). Note: in-memory `overlay` filesystem writes are not included in REPL snapshots.
- `/pyrestore [name]`: Restores a previously saved REPL snapshot into a fresh worker (with tab-completion for saved slot names), rolling back Python variables and type-check state made after `/pysnap`.

## Security Model

Pi by design has no built-in sandboxing (built-in bash and file tools run with host user privileges). `pi-monty-sandbox` provides a dedicated safe computing layer for calculations, data parsing, algorithmic problem solving, and untrusted Python execution.

- **Read-only Bridge (`PI_MONTY_BRIDGE=1`)**: Exposes only the read-only tools the agent can already invoke directly (`read`/`grep`/`find`/`ls`), with concurrency (max 8) and per-snippet call (max 100) limits. Note that pi's built-in read tools have the same filesystem read scope as direct tool calls (including paths outside `cwd` or secret files such as `.env` / `.git/config` readable by the host user). Mutating tools (`bash`, `edit`, `write`), environment variables, and network are never bridged.
- **Workspace Mount (`PI_MONTY_MOUNT_WORKSPACE`)**: Supports only `read-only` and in-memory `overlay` modes enforced by Monty's Rust VM (`cap-std` directory capabilities). `read-write` is intentionally disabled so sandboxed code can never modify host files. Be aware that files inside the mounted `cwd` (such as `.env`) are readable when workspace mounting is enabled.

## License

MIT
