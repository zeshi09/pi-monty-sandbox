import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  formatSize,
  keyHint,
  truncateHead,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  MontyError,
  MontyRuntimeError,
  MontySyntaxError,
  MontyTypingError,
  MontyCrashedError,
  MontyConfigurationError,
  ProtocolError,
  type MontySession,
} from "@pydantic/monty";

import {
  formatResult,
  formatTelemetry,
  type TelemetryDetails,
} from "./monty/format.ts";
import {
  BRIDGE_TOOL_SIGNATURES,
  buildTypeCheckStubs,
  createBridgeTools,
  describeBridgeCall,
  envFlag,
  getErrorMessage,
  mapHostErrorToPythonName,
  parseMountMode,
  wrapPiTool,
  type BridgeBytesFn,
  type BridgeLogFn,
  type BridgeTool,
  type WorkspaceMountMode,
} from "./monty/bridge.ts";
import {
  MontySessionManager,
  SandboxTimeoutError,
  SandboxUserAbortError,
} from "./monty/session-manager.ts";

// Re-export helpers for unit tests and consumers
export {
  BRIDGE_TOOL_SIGNATURES,
  buildTypeCheckStubs,
  createBridgeTools,
  describeBridgeCall,
  envFlag,
  formatResult,
  formatTelemetry,
  mapHostErrorToPythonName,
  parseMountMode,
  SandboxTimeoutError,
  SandboxUserAbortError,
  wrapPiTool,
  type BridgeBytesFn,
  type BridgeLogFn,
  type BridgeTool,
  type TelemetryDetails,
  type WorkspaceMountMode,
};

const MAX_STDOUT_BYTES = 512 * 1024; // 512 KB hard cap in Node.js host memory
const STREAM_THROTTLE_MS = 75;
const COLLAPSED_MAX_CHARS = 200;
const COLLAPSED_MAX_LINES = 5;

function collapseText(textVal: string): { text: string; truncated: boolean } {
  const lines = textVal.split("\n");
  if (lines.length > COLLAPSED_MAX_LINES) {
    return {
      text: `${lines.slice(0, COLLAPSED_MAX_LINES).join("\n")}…`,
      truncated: true,
    };
  }
  if (textVal.length > COLLAPSED_MAX_CHARS) {
    return {
      text: `${textVal.slice(0, COLLAPSED_MAX_CHARS - 3)}...`,
      truncated: true,
    };
  }
  return { text: textVal, truncated: false };
}

function buildActionableHint(
  err: unknown,
  errTypeName: string,
  innerMsg: string,
): string {
  if (err instanceof SandboxTimeoutError) {
    return "\n[Monty Hint]: Execution exceeded timeout_ms. Optimize loops, reduce input size, or pass a higher timeout_ms (up to 30000).";
  }
  if (
    errTypeName === "ModuleNotFoundError" ||
    innerMsg.includes("No module named") ||
    innerMsg.includes("unresolved-import") ||
    innerMsg.includes("import-not-found")
  ) {
    return "\n[Monty Hint]: External packages (numpy, pandas, requests) and unsupported stdlib modules (io, heapq, string, textwrap, difflib, html, enum, uuid, urllib, contextlib, struct, logging, inspect, socket, subprocess, threading, zipfile, zlib) are not available in python_sandbox. Supported stdlib includes math, decimal, statistics, re, json, csv, tomllib, fnmatch, hashlib, base64, binascii, bisect, itertools, collections, dataclasses, datetime, time, functools, pathlib, asyncio, random, copy, colorsys, keyword, stat. Use the 'bash' tool if you need anything else.";
  }
  if (innerMsg.includes("Name `super` used when not defined")) {
    return "\n[Monty Hint]: super() is not available in Monty 1.7. Call the parent method directly, e.g. Base.__init__(self, ...).";
  }
  if (
    /Name `(globals|dir|vars|compile|__import__)` used when not defined/.test(
      innerMsg,
    )
  ) {
    return "\n[Monty Hint]: globals(), dir(), vars(), compile(), and __import__() are not available in Monty. Use locals() to inspect defined variables in the current scope (e.g. `'var' in locals()`).";
  }
  if (
    innerMsg.includes("method decorators") ||
    /Name `(classmethod|staticmethod|property)` used when not defined/.test(
      innerMsg,
    )
  ) {
    return "\n[Monty Hint]: Method decorators (@property, @classmethod, @staticmethod) are not supported in Monty 1.7. Use standard methods or functions.";
  }
  if (innerMsg.includes("Name `bytearray` used when not defined")) {
    return "\n[Monty Hint]: bytearray is not available in Monty 1.7. Use bytes or a list of ints instead.";
  }
  if (innerMsg.includes("yield expressions")) {
    return "\n[Monty Hint]: Generator functions ('yield') are not supported in Monty 1.7. Return a materialized list or iterate with for/while.";
  }
  if (innerMsg.includes("does not yet support the 'del' statement")) {
    return "\n[Monty Hint]: The 'del' statement is not supported in Monty 1.7. Use dict.pop(key) or reassign variables.";
  }
  if (
    errTypeName === "NotImplementedError" &&
    /async\s+(for|with|comprehension|generator)/i.test(innerMsg)
  ) {
    return "\n[Monty Hint]: Async iterators/context managers ('async for', 'async with', async generators/comprehensions) are not supported in Monty. Use standard 'await' with 'asyncio.gather' or regular loops.";
  }
  if (
    errTypeName === "NotImplementedError" &&
    /except\*|exception group/i.test(innerMsg)
  ) {
    return "\n[Monty Hint]: Exception groups ('try*' / 'except*') are not supported in Monty. Use standard 'try' / 'except' blocks.";
  }
  if (/cannot subclass|subclass.*native|builtin.*subclass/i.test(innerMsg)) {
    return "\n[Monty Hint]: Subclassing built-in exceptions or native types is not supported in Monty. Raise built-in exceptions (ValueError, RuntimeError, etc.) or inherit from Python-defined classes.";
  }
  if (/coroutine|was never awaited/i.test(innerMsg)) {
    return "\n[Monty Hint]: Bridged tools (read/grep/find/ls) and async functions return coroutines — call them with 'await' (e.g. 'await read(\"README.md\")').";
  }
  if (
    innerMsg.includes("invalid-argument-type") &&
    innerMsg.includes("Decimal") &&
    innerMsg.includes("float")
  ) {
    return "\n[Monty Hint]: Monty's type stubs for math/statistics expect float rather than Decimal. Convert with float(x) before passing to math/statistics functions.";
  }
  if (
    err instanceof MontyTypingError &&
    innerMsg.includes("unresolved-reference")
  ) {
    return "\n[Monty Hint]: Static type checking runs before execution, so referencing an undefined variable (even inside try/except NameError) fails. Check variable existence with `'name' in locals()`.";
  }
  return "";
}

function buildMountDocs(mountMode: WorkspaceMountMode | null): string {
  if (mountMode === "overlay") {
    return "\nWORKSPACE MOUNT (OVERLAY): Project workspace is mounted at /workspace (default cwd) in in-memory overlay mode — open(), pathlib.Path, os.listdir(), and local .py module imports work directly; writes stay in memory and never touch host files (cleared on session reset or terminal error). ";
  }
  if (mountMode === "read-only") {
    return "\nWORKSPACE MOUNT (READ-ONLY): Project workspace is mounted read-only at /workspace (default cwd) — open(), pathlib.Path, os.listdir(), and local .py module imports work directly; writes raise PermissionError. ";
  }
  return "";
}

function extractInnerErrorMessage(err: unknown): string {
  if (err instanceof MontyTypingError) {
    return err.display();
  }
  if (err instanceof MontyError && err.exception?.message) {
    return err.exception.message;
  }
  return getErrorMessage(err);
}

export default function montySandboxExtension(pi: ExtensionAPI) {
  const bridgeEnabled = envFlag("PI_MONTY_BRIDGE");
  const mountMode = parseMountMode(process.env.PI_MONTY_MOUNT_WORKSPACE);
  const defaultTimeoutMs = bridgeEnabled ? 15000 : 5000;

  const manager = new MontySessionManager({ bridgeEnabled, mountMode });

  pi.on("session_shutdown", async () => {
    await manager.shutdown();
  });

  // /pyreset
  pi.registerCommand("pyreset", {
    description:
      "Reset Python Monty sandbox session (clears variables, state, and overlay writes)",
    handler: async (_args, ctx) => {
      try {
        await manager.resetSession();
        ctx.ui.notify("Python Monty sandbox session reset.", "info");
      } catch (err: unknown) {
        ctx.ui.notify(
          `Failed to reset Python sandbox: ${getErrorMessage(err)}`,
          "error",
        );
      }
    },
  });

  // /pysnap [name]
  pi.registerCommand("pysnap", {
    description:
      "Save a snapshot of the current Python Monty REPL session (/pysnap [name])",
    handler: async (args, ctx) => {
      const name = (typeof args === "string" ? args.trim() : "") || "default";
      try {
        const res = await manager.saveSnapshot(name);
        if (!res) {
          ctx.ui.notify(
            "No active Python sandbox session to snapshot.",
            "warning",
          );
          return;
        }
        const overlayNote =
          mountMode === "overlay"
            ? " (note: overlay filesystem writes are not included in REPL snapshots)"
            : "";
        ctx.ui.notify(
          `Saved Python sandbox snapshot '${name}' (${formatSize(res.bytes)}).${overlayNote}`,
          "info",
        );
      } catch (err: unknown) {
        ctx.ui.notify(
          `Failed to save snapshot '${name}': ${getErrorMessage(err)}`,
          "error",
        );
      }
    },
  });

  // /pyrestore [name]
  pi.registerCommand("pyrestore", {
    description:
      "Restore a previously saved Python Monty REPL snapshot (/pyrestore [name])",
    getArgumentCompletions: (prefix: string) => {
      const names = manager.listSnapshotNames();
      const filtered = names.filter((n) => n.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((n) => ({ value: n, label: n }))
        : null;
    },
    handler: async (args, ctx) => {
      const name = (typeof args === "string" ? args.trim() : "") || "default";
      try {
        const restored = await manager.restoreSnapshot(name);
        if (!restored) {
          const available = manager.listSnapshotNames();
          const hint =
            available.length > 0
              ? ` Available: ${available.join(", ")}.`
              : " Use /pysnap first.";
          ctx.ui.notify(
            `No Python sandbox snapshot named '${name}'.${hint}`,
            "warning",
          );
          return;
        }
        const overlayNote =
          mountMode === "overlay"
            ? " (overlay filesystem writes were not modified)"
            : "";
        ctx.ui.notify(
          `Restored Python sandbox snapshot '${name}'.${overlayNote}`,
          "info",
        );
      } catch (err: unknown) {
        ctx.ui.notify(
          `Failed to restore snapshot '${name}': ${getErrorMessage(err)}`,
          "error",
        );
      }
    },
  });

  const bridgeDocs = bridgeEnabled
    ? "\nBRIDGED READ-ONLY HOST TOOLS (pi's own tools; call with 'await', e.g. 'await read(...)', or concurrently via 'await asyncio.gather(...)'): " +
      BRIDGE_TOOL_SIGNATURES +
      '. They return text, accept positional args first and keyword args after (e.g. await grep("TODO", path="src")), and raise typed Python exceptions (FileNotFoundError, PermissionError, TypeError) on failure. ' +
      "USE THEM to loop/filter/aggregate workspace data inside one snippet — intermediate results stay out of context, " +
      "only what you print() returns to the model. Single direct grep/read calls outside the sandbox are still preferable for one-off lookups. "
    : "";

  const mountDocs = buildMountDocs(mountMode);

  pi.registerTool({
    name: "python_sandbox",
    label: "Safe Python Sandbox (Monty)",
    description:
      "Stateful Python 3.15 scratchpad running in a sub-millisecond isolated Rust sandbox (Pydantic Monty). " +
      "Variables, functions, classes, and imports persist across calls in the same session.\n" +
      "WHEN TO USE: " +
      "exact math & financial Decimal arithmetic (no JS float drift), statistics, date/time calculations, combinatorics, " +
      "verifying algorithms or Python snippets, testing regexes, hashing, parsing/transforming JSON/CSV/TOML/strings, " +
      "async logic (asyncio.run/gather/create_task/wait), or any multi-step calculation that benefits from a persistent REPL. " +
      "Pass large JSON/strings via the `data` parameter (bound as global `DATA`) to avoid escaping issues.\n" +
      "CAPABILITIES: " +
      "functions, closures, classes with inheritance (call Base.method(self, ...) instead of super()), @dataclass, with, match/case, f-strings, eval/exec, complex, Decimal, locals(). " +
      "Stdlib: math, decimal, statistics, re, json, csv, tomllib, fnmatch, hashlib, base64, binascii, itertools, collections (deque, Counter, defaultdict, namedtuple), bisect, dataclasses, datetime, time, functools, pathlib, os (path ops), sys, typing, unicodedata, random, copy, asyncio, colorsys, keyword, stat, annotationlib." +
      bridgeDocs +
      mountDocs +
      "\nAVOID (USE 'bash' INSTEAD): " +
      "1) Third-party packages (numpy, pandas, requests, matplotlib). " +
      "2) Unavailable stdlib: io, heapq, string, textwrap, difflib, html, enum, uuid, urllib, contextlib, struct, logging, inspect, socket, subprocess, threading, zipfile, zlib. " +
      "3) Unsupported syntax: yield generators, del (use dict.pop()), @property/@classmethod/@staticmethod, super(), globals()/dir() (use locals()), bytearray, async for/with, try*/except*, or subclassing built-in exceptions. " +
      "4) Real waits: single sleep is capped at 5 s and returns early. " +
      (bridgeEnabled || mountMode
        ? "5) Persistent host filesystem edits (bash/edit/write) or network access."
        : "5) Host filesystem or network access."),
    promptSnippet:
      "Stateful Python 3.15 scratchpad (~1ms, isolated): use for exact math/Decimal, statistics, date/time, regex & Python code verification, CSV/TOML/JSON parsing, and multi-turn calculations instead of mental math or bash",
    promptGuidelines: [
      "Prefer python_sandbox over mental math for any non-trivial calculation, financial Decimal arithmetic, statistics, date/time math, combinatorics, or regex/algorithm verification.",
      "Prefer python_sandbox over bash (and over stateless JS scripts) for pure Python logic, exact Decimal math, CSV/TOML parsing, verifying Python code, or multi-turn stateful REPL work; pass large JSON/text via `data` (bound as `DATA`).",
      "Use bash instead of python_sandbox when you need third-party packages (numpy/pandas/requests), unavailable stdlib (io/heapq/uuid/enum/urllib/zipfile), network access, real sleeps > 5 s, or persistent host file edits.",
      "Inside python_sandbox, remember key Monty 1.7 quirks: use Base.method(self, ...) instead of super(), locals() instead of globals()/dir(), dict.pop() instead of del, and no yield/@property/bytearray.",
      ...(bridgeEnabled
        ? [
            "Inside python_sandbox, bridge read-only pi tools (read/grep/find/ls) are callable with 'await' (including concurrently via 'await asyncio.gather(...)') — use python_sandbox loops to aggregate results across many files; intermediate output never enters context, only what the code prints.",
            "For single one-off lookups prefer direct grep/read tools; prefer python_sandbox bridged tools when you need to filter, count, or combine results from many calls.",
          ]
        : []),
      ...(mountMode
        ? [
            mountMode === "overlay"
              ? "Inside python_sandbox, /workspace is mounted in overlay mode (default cwd): you can read/import project files and write temporary files in-memory without touching host disk."
              : "Inside python_sandbox, /workspace is mounted read-only (default cwd): you can read/import project files via open()/pathlib directly.",
          ]
        : []),
    ],
    executionMode: "sequential",
    parameters: Type.Object({
      code: Type.String({
        description:
          "Pure Python 3.15 snippet. Supports classes/inheritance, with, match/case, and stdlib: math, decimal, statistics, re, json, csv, tomllib, fnmatch, hashlib, bisect, itertools, collections, dataclasses, datetime, time, functools, pathlib, asyncio, random, copy. " +
          "No third-party packages, no io/heapq/uuid/enum/urllib/struct/zipfile, no yield/del/@property/super()/async for. Single sleeps are capped at 5 s.",
      }),
      data: Type.Optional(
        Type.Unknown({
          description:
            "Optional JSON/structured data or raw string injected into the sandbox as the global variable `DATA` before running `code` (avoids string escaping issues).",
        }),
      ),
      timeout_ms: Type.Optional(
        Type.Integer({
          description: `Execution timeout for this snippet in milliseconds (max 30000, default ${defaultTimeoutMs})`,
          default: defaultTimeoutMs,
          minimum: 100,
          maximum: 30000,
        }),
      ),
      reset_session: Type.Optional(
        Type.Boolean({
          description:
            "Set true to clear all defined variables and start a fresh REPL session",
          default: false,
        }),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      // Ранняя проверка отмены ДО создания/убийства REPL-сессии
      if (signal?.aborted) {
        throw new SandboxUserAbortError();
      }

      const cwd = ctx?.cwd || process.cwd();
      const rawTimeout = params.timeout_ms ?? defaultTimeoutMs;
      const timeoutMs = Math.max(100, Math.min(rawTimeout, 30000));
      let session: MontySession;

      try {
        session = await manager.getOrCreateSession(params.reset_session);
      } catch (err: unknown) {
        throw new Error(
          `Failed to initialize Monty sandbox: ${getErrorMessage(err)}`,
        );
      }

      // Запоминаем workerPid ПОКА сессия в idle-состоянии (во время in-flight хода native.workerPid вернёт undefined)
      const workerPid = session.workerPid;

      let stdout = "";
      let stdoutBytes = 0;
      let stdoutCapped = false;
      let timer: NodeJS.Timeout | null = null;
      let emitTimer: NodeJS.Timeout | null = null;
      let lastEmitAt = 0;
      const startTime = performance.now();

      const execAbort = new AbortController();
      let onExternalAbort: (() => void) | null = null;

      let bridgeCalls = 0;
      let bridgeOutputBytes = 0;

      const pushStdout = (chunk: string) => {
        if (stdoutCapped) return;
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        if (stdoutBytes + chunkBytes > MAX_STDOUT_BYTES) {
          const remaining = Math.max(0, MAX_STDOUT_BYTES - stdoutBytes);
          if (remaining > 0) {
            stdout += Buffer.from(chunk, "utf8")
              .subarray(0, remaining)
              .toString("utf8");
          }
          stdout += `\n[Output buffer limit reached (${formatSize(MAX_STDOUT_BYTES)}); further output suppressed]\n`;
          stdoutBytes = MAX_STDOUT_BYTES;
          stdoutCapped = true;
          return;
        }
        stdout += chunk;
        stdoutBytes += chunkBytes;
      };

      const flushUpdate = () => {
        if (!onUpdate) return;
        lastEmitAt = Date.now();
        onUpdate({
          content: [{ type: "text", text: truncateTail(stdout).content }],
          details: { status: "running" },
        });
      };

      const emitRunning = () => {
        if (!onUpdate) return;
        const elapsed = Date.now() - lastEmitAt;
        if (elapsed >= STREAM_THROTTLE_MS) {
          if (emitTimer) {
            clearTimeout(emitTimer);
            emitTimer = null;
          }
          flushUpdate();
        } else if (!emitTimer) {
          emitTimer = setTimeout(() => {
            emitTimer = null;
            flushUpdate();
          }, STREAM_THROTTLE_MS - elapsed);
        }
      };

      const externalLookup = bridgeEnabled
        ? createBridgeTools(cwd, {
            signal: execAbort.signal,
            onCall: (line) => {
              bridgeCalls++;
              const prefix = stdout && !stdout.endsWith("\n") ? "\n" : "";
              pushStdout(`${prefix}${line}\n`);
              emitRunning();
            },
            onResultBytes: (bytes) => {
              bridgeOutputBytes += bytes;
            },
          })
        : undefined;
      const mount = manager.getWorkspaceMount(cwd);
      const inputs =
        params.data !== undefined ? { DATA: params.data } : undefined;

      let executionPromise: Promise<unknown> | null = null;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            execAbort.abort();
            reject(
              new SandboxTimeoutError(
                `Execution timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        });

        const cancelPromise = new Promise<never>((_, reject) => {
          if (signal) {
            onExternalAbort = () => {
              execAbort.abort();
              reject(new SandboxUserAbortError());
            };
            if (signal.aborted) {
              onExternalAbort();
            } else {
              signal.addEventListener("abort", onExternalAbort, { once: true });
            }
          }
        });

        executionPromise = session.feedRun(params.code, {
          printCallback: (stream, text) => {
            const chunk = stream === "stderr" ? `[stderr] ${text}` : text;
            pushStdout(chunk);
            emitRunning();
          },
          ...(inputs ? { inputs } : {}),
          ...(externalLookup ? { externalLookup } : {}),
          ...(mount ? { mount } : {}),
        });

        const result = await Promise.race([
          executionPromise,
          timeoutPromise,
          cancelPromise,
        ]);

        let output = stdout;
        // В Python None транслируется в JS как null. Выводим --> только если есть реальное возвращенное значение!
        if (result !== undefined && result !== null) {
          const resultStr = formatResult(result);
          if (output) {
            output = output.endsWith("\n")
              ? `${output}--> ${resultStr}`
              : `${output}\n--> ${resultStr}`;
          } else {
            output = `--> ${resultStr}`;
          }
        }

        output = output.trim();
        if (output) {
          const trunc = truncateHead(output);
          if (trunc.truncated) {
            output = `${trunc.content}\n\n[Output truncated: showing ${trunc.outputLines}/${trunc.totalLines} lines (${formatSize(trunc.outputBytes)} / ${formatSize(trunc.totalBytes)})]`;
          }
        } else {
          output = "Execution completed successfully (no output).";
        }

        const durationMs = Math.max(
          0,
          Math.round(performance.now() - startTime),
        );
        return {
          content: [{ type: "text", text: output }],
          details: {
            status: "success",
            hasValue: result !== undefined && result !== null,
            durationMs,
            ...(bridgeEnabled ? { bridgeCalls, bridgeOutputBytes } : {}),
          },
        };
      } catch (err: unknown) {
        // Подавляем возможный поздний reject от executionPromise после таймаута/отмены
        executionPromise?.catch(() => {});

        const isTerminalError =
          err instanceof SandboxTimeoutError ||
          err instanceof SandboxUserAbortError ||
          err instanceof MontyCrashedError ||
          err instanceof MontyConfigurationError ||
          err instanceof ProtocolError ||
          (err instanceof MontyRuntimeError &&
            (err.exception?.typeName === "MemoryError" ||
              err.exception?.typeName === "TimeoutError"));

        if (isTerminalError) {
          manager.handleTerminalError(workerPid, session);
        }

        let errorMessage = "";
        if (err instanceof MontyTypingError) {
          errorMessage = `Python Typing Diagnostic:\n${err.display()}`;
        } else if (
          err instanceof MontyRuntimeError ||
          err instanceof MontySyntaxError
        ) {
          errorMessage = `Python Error:\n${err.display("traceback")}`;
        } else if (err instanceof MontyError) {
          errorMessage = `Python Error:\n${err.display("type-msg")}`;
        } else {
          errorMessage = `Sandbox Execution Error: ${getErrorMessage(err)}`;
        }

        const innerMsg = extractInnerErrorMessage(err);
        const errTypeName =
          (err instanceof MontyError ? err.exception?.typeName : "") || "";

        const actionableHint = buildActionableHint(err, errTypeName, innerMsg);
        if (actionableHint) {
          errorMessage += actionableHint;
        }
        if (isTerminalError) {
          errorMessage +=
            "\n[Session reset]: Sandbox worker was restarted and REPL state was cleared.";
        }

        if (stdout.trim()) {
          const truncStdout = truncateHead(stdout);
          const stdoutContent = truncStdout.truncated
            ? `${truncStdout.content}\n[Stdout truncated: showing ${truncStdout.outputLines}/${truncStdout.totalLines} lines]`
            : truncStdout.content;
          errorMessage = `Standard Output:\n${stdoutContent}\n\n${errorMessage}`;
        }

        throw new Error(errorMessage);
      } finally {
        if (timer) clearTimeout(timer);
        if (emitTimer) clearTimeout(emitTimer);
        if (signal && onExternalAbort) {
          signal.removeEventListener("abort", onExternalAbort);
        }
        execAbort.abort();
      }
    },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const code = (args.code || "").trim();
      const firstLine = code.split("\n")[0] || "";
      const preview =
        firstLine.length > 50 ? firstLine.slice(0, 47) + "..." : firstLine;
      text.setText(
        theme.fg("toolTitle", theme.bold("python_sandbox ")) +
          theme.fg("dim", preview),
      );
      return text;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const firstContent = result.content[0];
      const textVal = firstContent?.type === "text" ? firstContent.text : "";

      if (isPartial) {
        if (textVal) {
          const lines = textVal.trim().split("\n");
          const lastLine = lines[lines.length - 1];
          text.setText(
            theme.fg("warning", "⏳ Running: ") +
              theme.fg("dim", lastLine.slice(0, 60)),
          );
          return text;
        }
        text.setText(
          theme.fg("warning", "⏳ Executing Python in Monty sandbox..."),
        );
        return text;
      }

      if (context.isError) {
        const rawErr = textVal || "Execution error";
        if (!expanded) {
          const { text: collapsed, truncated } = collapseText(rawErr);
          const hint = truncated
            ? " " + theme.fg("dim", keyHint("app.tools.expand", "to expand"))
            : "";
          text.setText(theme.fg("error", `✗ ${collapsed}`) + hint);
          return text;
        }
        text.setText(theme.fg("error", `✗ ${rawErr}`));
        return text;
      }

      const telemetry = formatTelemetry(
        result.details as TelemetryDetails | undefined,
      );
      const badge = telemetry ? theme.fg("dim", `[${telemetry}] `) : "";
      if (!expanded) {
        const { text: collapsed, truncated } = collapseText(textVal);
        if (truncated) {
          text.setText(
            theme.fg("success", "✓ ") +
              badge +
              theme.fg("dim", collapsed) +
              " " +
              theme.fg("dim", keyHint("app.tools.expand", "to expand")),
          );
          return text;
        }
      }
      text.setText(
        theme.fg("success", "✓ ") + badge + theme.fg("muted", textVal),
      );
      return text;
    },
  });
}
