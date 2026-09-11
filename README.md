# pi-monty-sandbox

Safe, high-performance Python execution sandbox extension for [Pi Coding Agent](https://pi.dev) powered by [Pydantic Monty](https://github.com/pydantic/monty) (a memory-safe sandboxed Python VM written in Rust).

Available on the [Pi Package Catalog](https://pi.dev/packages).

## Features

- **Strict Isolation**: Code executes inside a crash-isolated subprocess sandbox with no direct access to host network, host environment variables, or host filesystem.
- **Stateful REPL**: Variables, functions, and imports persist across tool calls within a session.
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

## Tool Specification: `python_sandbox`

### Parameters

| Parameter | Type | Description | Default |
|---|---|---|---|
| `code` | `string` | Python code to execute safely | *Required* |
| `timeout_ms` | `integer` | Execution timeout in milliseconds | `5000` |
| `reset_session` | `boolean` | Clear variables and state before running | `false` |

### Commands

- `/pyreset`: Resets the Python REPL sandbox session (clearing all defined variables and imported modules).

## Example Usage in Pi

Ask the agent:

> *"Calculate the first 20 Fibonacci numbers using python_sandbox."*

Or maintain state across turns:

1. *"Define a function `calc_pi(n)` in python_sandbox."*
2. *"Call `calc_pi(1000)` and print the result."*

## Security Model

Pi by design has no built-in sandboxing (built-in bash and file tools run with host user privileges). `pi-monty-sandbox` provides a dedicated safe computing layer for mathematical calculations, data parsing, algorithmic problem solving, and untrusted Python execution.

## License

MIT
