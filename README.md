# pi-monty-sandbox

Safe, high-performance Python execution sandbox extension for [Pi Coding Agent](https://pi.dev) powered by [Pydantic Monty](https://github.com/pydantic/monty) (a memory-safe sandboxed Python VM written in Rust).

Available on the [Pi Package Catalog](https://pi.dev/packages).

## Features

- **Strict Isolation**: Code executes inside a crash-isolated subprocess sandbox with no direct access to host network, host environment variables, or host filesystem.
- **Stateful REPL**: Variables, functions, and imports persist across tool calls within a session.
- **Sub-millisecond Speed**: Near-instant cold start (~5ms) compared to seconds for Docker or micro-VMs.
- **Self-Healing Guidance**: Clear actionable hints when code exceeds sandbox capabilities, steering the LLM to the right solution.
- **Resource Limits**: Configurable execution timeouts and memory limits enforced inside the Rust VM.
- **Type Checking**: Automatic syntax and type checking diagnostics via Monty (`ty`).
- **Live Output Streaming**: Captures `print()` stdout/stderr and streams it to the Pi TUI.
- **Custom TUI Rendering**: Styled execution headers, progress indicators, and traceback rendering.
- **Convenient Controls**: Reset the REPL session anytime via the `/pyreset` slash command or `reset_session: true` argument.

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
|---|---|---|
| Math calculations & combinatorics | `python_sandbox` | Sub-millisecond execution, zero side effects, no subprocess overhead |
| Algorithmic reasoning & logic verification | `python_sandbox` | Safe scratchpad, stateful across multi-turn prompts |
| JSON / String parsing & transformations | `python_sandbox` | Instant in-memory data processing |
| Regex testing & text manipulation | `python_sandbox` | Isolated, no risk of runaway processes |
| Async logic verification (`asyncio.run`, `gather`) | `python_sandbox` | Built-in async coroutine support |
| Scripts requiring external packages (`numpy`, `pandas`, `requests`) | `bash` | Monty sandbox has no pip package access |
| Workspace file edits / Git operations | `bash` | Monty sandbox has no host filesystem access |
| Network requests / API scraping | `bash` | Monty sandbox has no network access |

## Supported Python Subset

Monty is a custom, memory-safe Python interpreter written in Rust. It supports Python core syntax with the following subset:

- **Supported Standard Library Modules**:
  `math`, `re`, `json`, `itertools`, `collections` (`deque`, `Counter`, `defaultdict`, `namedtuple`), `dataclasses` (`@dataclass`), `datetime`, `functools` (`reduce`, `partial`), `pathlib`, `asyncio` (`run`, `gather`), `base64`, `binascii`, `os` (path functions), `sys`, `typing`, `unicodedata`.
- **Unsupported Modules**:
  `random`, `time`, `string`, `csv`, `copy`, `heapq`, `hashlib`, `uuid`, `io`, `urllib`, `enum` (use `bash` if needed).
- **Unsupported Syntax**:
  No class inheritance (`class A(B)`), no method decorators (`@property`, `@classmethod`), no generators (`yield`), no `del` keyword (use `.pop()`).

## Tool Specification: `python_sandbox`

### Parameters

| Parameter | Type | Description | Default |
|---|---|---|---|
| `code` | `string` | Pure Python code snippet to execute | *Required* |
| `timeout_ms` | `integer` | Execution timeout in milliseconds (max `30000`) | `5000` |
| `reset_session` | `boolean` | Clear variables and start a fresh REPL session | `false` |

### Commands

- `/pyreset`: Resets the Python REPL sandbox session (clearing all defined variables and imported modules).

## Example Usage in Pi

Ask the agent:

> *"Calculate 2^256 mod 1000000007 using python_sandbox."*

Or maintain state across turns:

1. *"Define a function `calc_pi(n)` in python_sandbox."*
2. *"Call `calc_pi(1000)` and print the result."*

## Security Model

Pi by design has no built-in sandboxing (built-in bash and file tools run with host user privileges). `pi-monty-sandbox` provides a dedicated safe computing layer for mathematical calculations, data parsing, algorithmic problem solving, and untrusted Python execution.

## License

MIT
