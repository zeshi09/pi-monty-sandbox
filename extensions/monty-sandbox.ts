import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  Monty,
  MontyError,
  MontyRuntimeError,
  MontySyntaxError,
  MontyTypingError,
  MontyCrashedError,
  type MontySession,
} from "@pydantic/monty";

// Specific error classes to avoid false positives on user exception messages
export class SandboxTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxTimeoutError";
  }
}

export class SandboxUserAbortError extends Error {
  constructor(message = "Execution aborted by user") {
    super(message);
    this.name = "SandboxUserAbortError";
  }
}

/**
 * Custom serializer for Monty Python values.
 * In Monty:
 * - dict is converted to JS Map
 * - set is converted to JS Set
 * - bytes is converted to Uint8Array/Buffer
 * - tuple is converted to Array with __tuple__ = true
 * - dataclass is converted to MontyClassProxy with isDataclass = true
 */
export function formatResult(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "boolean") return val ? "True" : "False";
  if (typeof val === "number" || typeof val === "bigint") return String(val);
  if (typeof val === "string") return JSON.stringify(val);
  if (val instanceof Uint8Array) {
    const str = Buffer.from(val).toString("binary");
    const isAscii = /^[\x20-\x7E]*$/.test(str);
    return isAscii ? `b"${str}"` : `<bytes len=${val.length}>`;
  }
  if (val instanceof Set) {
    if (val.size === 0) return "set()";
    const items = Array.from(val).map(formatResult).join(", ");
    return `{${items}}`;
  }
  if (val instanceof Map) {
    const items: string[] = [];
    for (const [k, v] of val) {
      items.push(`${formatResult(k)}: ${formatResult(v)}`);
    }
    return `{${items.join(", ")}}`;
  }
  if (Array.isArray(val)) {
    const isTuple = (val as any).__tuple__ === true;
    const items = val.map(formatResult);
    if (isTuple) {
      if (items.length === 1) return `(${items[0]},)`;
      return `(${items.join(", ")})`;
    }
    return `[${items.join(", ")}]`;
  }
  if (typeof val === "object") {
    const obj = val as any;
    if (obj.isDataclass && obj.name && obj.attributes) {
      const attrs = Object.entries(obj.attributes)
        .map(([k, v]) => `${k}=${formatResult(v)}`)
        .join(", ");
      return `${obj.name}(${attrs})`;
    }
    if (obj.name && obj.attributes && obj.classType) {
      const attrs = Object.entries(obj.attributes)
        .map(([k, v]) => `${k}=${formatResult(v)}`)
        .join(", ");
      return `<${obj.name}${attrs ? " " + attrs : ""}>`;
    }
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

export default function montySandboxExtension(pi: ExtensionAPI) {
  let montyPool: Monty | null = null;
  let montyPoolPromise: Promise<Monty> | null = null;
  let currentSession: MontySession | null = null;

  // Ленивая инициализация пула воркеров с защитой от залипания rejected promise
  async function getMontyPool(): Promise<Monty> {
    if (montyPool) return montyPool;
    if (!montyPoolPromise) {
      montyPoolPromise = Monty.create({
        minProcesses: 1,
        requestTimeout: 35, // Watchdog с запасом выше максимального таймаута execute (30с)
      })
        .then((pool) => {
          montyPool = pool;
          return pool;
        })
        .catch((err) => {
          montyPoolPromise = null;
          throw err;
        });
    }
    return montyPoolPromise;
  }

  // Мягкое закрытие сессии для здоровых воркеров (возврат в пул за ~3-5мс)
  async function closeSessionGracefully(session: MontySession | null): Promise<void> {
    if (!session) return;
    try {
      await session.close();
    } catch {
      try {
        if (session.workerPid) {
          process.kill(session.workerPid, "SIGKILL");
        }
      } catch {}
    }
  }

  // Принудительное мгновенное уничтожение зависшего воркера
  function killHungWorker(workerPid: number | undefined, session: MontySession): void {
    if (workerPid) {
      try {
        process.kill(workerPid, "SIGKILL");
      } catch {
        // процесс уже мог завершиться
      }
    }
    // Fire-and-forget close: не блокируемся на finish() и lock-ожидании висящего хода
    session.close().catch(() => {});
  }

  // Получение или сброс REPL-сессии
  async function getOrCreateSession(reset = false): Promise<MontySession> {
    const pool = await getMontyPool();

    if (reset && currentSession) {
      await closeSessionGracefully(currentSession);
      currentSession = null;
    }

    if (!currentSession) {
      currentSession = await pool.checkout({
        typeCheck: true,
        typeCheckFormat: "concise", // Компактные диагностические сообщения для экономии контекста LLM
        limits: {
          maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
          maxDurationSecs: 300, // 300 сек суммарный потолок сессии (защита от утечек)
        },
      });
    }
    return currentSession;
  }

  // Освобождение ресурсов при завершении сессии Pi
  pi.on("session_shutdown", async () => {
    if (currentSession) {
      await closeSessionGracefully(currentSession);
      currentSession = null;
    }
    const pool = montyPool || (montyPoolPromise ? await montyPoolPromise.catch(() => null) : null);
    if (pool) {
      try {
        await pool.close();
      } catch {}
      montyPool = null;
      montyPoolPromise = null;
    }
  });

  // Пользовательская команда /pyreset в TUI
  pi.registerCommand("pyreset", {
    description: "Reset Python Monty sandbox session (clears variables and state)",
    handler: async (_args, ctx) => {
      if (currentSession) {
        await closeSessionGracefully(currentSession);
        currentSession = null;
      }
      ctx.ui.notify("Python Monty sandbox session reset.", "info");
    },
  });

  // Регистрация инструмента для агента
  pi.registerTool({
    name: "python_sandbox",
    label: "Safe Python Sandbox (Monty)",
    description:
      "Execute pure Python code in a safe, sub-millisecond Rust sandbox (Pydantic Monty). " +
      "Variables, functions, dataclasses, and imports persist across calls in the current session (stateful REPL). " +
      "USE THIS TOOL FOR: mathematical calculations, combinatorial reasoning, algorithmic problem solving, " +
      "data parsing/formatting (JSON, strings), regex testing, and async logic verification (asyncio.run / gather). " +
      "SUPPORTED STDLIB: math, re, json, itertools, collections (deque, Counter, defaultdict, namedtuple), " +
      "dataclasses (@dataclass), datetime, functools (reduce, partial), pathlib, asyncio (run, gather), " +
      "base64, binascii, os (path operations), sys, typing, unicodedata. " +
      "DO NOT USE THIS TOOL (USE 'bash' INSTEAD) FOR: " +
      "1) Third-party packages (numpy, pandas, requests, matplotlib, etc.). " +
      "2) Unsupported stdlib modules: random, time, csv, copy, heapq, hashlib, uuid, io, urllib, enum. " +
      "3) Unsupported Python syntax: class inheritance (class Child(Parent)), method decorators (@property, @classmethod), " +
      "generators ('yield'), 'match/case', or 'del' statement (use dict.pop() instead). " +
      "4) Host filesystem or network access.",
    promptSnippet:
      "Execute pure Python in a sub-millisecond isolated Rust sandbox (math, algorithms, regex, json, dataclasses, asyncio)",
    promptGuidelines: [
      "Use python_sandbox as your instant scratchpad for mathematical calculations, combinatorial reasoning, string processing, and regex testing instead of mental calculations.",
      "Use python_sandbox instead of bash when executing pure Python algorithms without external dependencies (sub-millisecond execution, zero side effects, stateful REPL).",
      "Use python_sandbox for asyncio, dataclasses, pathlib, json, itertools, collections, math, and re.",
      "Do NOT use python_sandbox when you need third-party packages (numpy, pandas, requests) or host filesystem/network; use bash instead.",
      "In python_sandbox, remember: no 'random' or 'time' modules, no class inheritance, no 'yield' generators, and no 'del' statement (use .pop() for dicts).",
    ],
    executionMode: "sequential",
    parameters: Type.Object({
      code: Type.String({
        description:
          "Pure Python snippet. Supported stdlib: math, re, json, itertools, collections, dataclasses, datetime, functools, pathlib, asyncio, base64, binascii, sys, typing, unicodedata. " +
          "No external packages (no numpy/pandas), no random/time/csv, no class inheritance, no yield, no del.",
      }),
      timeout_ms: Type.Optional(
        Type.Integer({
          description: "Execution timeout for this snippet in milliseconds (max 30000, default 5000)",
          default: 5000,
          minimum: 100,
          maximum: 30000,
        })
      ),
      reset_session: Type.Optional(
        Type.Boolean({
          description: "Set true to clear all defined variables and start a fresh REPL session",
          default: false,
        })
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      const rawTimeout = params.timeout_ms ?? 5000;
      const timeoutMs = Math.max(100, Math.min(rawTimeout, 30000));
      let session: MontySession;

      try {
        session = await getOrCreateSession(params.reset_session);
      } catch (err: any) {
        throw new Error(`Failed to initialize Monty sandbox: ${err?.message || String(err)}`);
      }

      // Запоминаем workerPid ПОКА сессия в idle-состоянии (во время in-flight хода native.workerPid вернет undefined)
      const workerPid = session.workerPid;

      let stdout = "";
      let timer: NodeJS.Timeout | null = null;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new SandboxTimeoutError(`Execution timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        });

        const cancelPromise = new Promise<never>((_, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(new SandboxUserAbortError());
            } else {
              signal.addEventListener("abort", () => reject(new SandboxUserAbortError()), { once: true });
            }
          }
        });

        const executionPromise = session.feedRun(params.code, {
          printCallback: (stream, text) => {
            const chunk = stream === "stderr" ? `[stderr] ${text}` : text;
            stdout += chunk;
            if (onUpdate) {
              onUpdate({
                content: [{ type: "text", text: truncateHead(stdout).content }],
                details: { status: "running" },
              });
            }
          },
        });

        const result = await Promise.race([executionPromise, timeoutPromise, cancelPromise]);

        let output = stdout;
        // В Python None транслируется в JS как null. Выводим --> только если есть реальное возвращенное значение!
        if (result !== undefined && result !== null) {
          const resultStr = formatResult(result);
          if (output) {
            output = output.endsWith("\n") ? `${output}--> ${resultStr}` : `${output}\n--> ${resultStr}`;
          } else {
            output = `--> ${resultStr}`;
          }
        }

        output = output.trim();
        if (!output) {
          output = "Execution completed successfully (no output).";
        } else {
          const trunc = truncateHead(output);
          if (trunc.truncated) {
            output = `${trunc.content}\n\n[Output truncated: showing ${trunc.outputLines}/${trunc.totalLines} lines (${Math.round(trunc.outputBytes / 1024)}KB / ${Math.round(trunc.totalBytes / 1024)}KB)]`;
          }
        }

        return {
          content: [{ type: "text", text: output }],
          details: { status: "success", hasValue: result !== undefined && result !== null },
        };
      } catch (err: any) {
        const isTerminalError =
          err instanceof SandboxTimeoutError ||
          err instanceof SandboxUserAbortError ||
          err instanceof MontyCrashedError ||
          (err instanceof MontyRuntimeError &&
            (err.exception?.typeName === "MemoryError" || err.exception?.typeName === "TimeoutError"));

        if (isTerminalError) {
          killHungWorker(workerPid, session);
          currentSession = null;
        }

        let errorMessage = "";
        if (err instanceof MontyTypingError) {
          errorMessage = `Python Typing Diagnostic:\n${err.display()}`;
        } else if (err instanceof MontyRuntimeError || err instanceof MontySyntaxError) {
          errorMessage = `Python Error:\n${err.display("traceback")}`;
        } else if (err instanceof MontyError) {
          errorMessage = `Python Error:\n${err.display("type-msg")}`;
        } else {
          errorMessage = `Sandbox Execution Error: ${err?.message || String(err)}`;
        }

        // Self-Healing Interceptor: таргетированные подсказки модели при столкновении со спецификой Monty
        let actionableHint = "";
        const innerMsg = (err instanceof MontyError ? err.exception?.message : "") || err?.message || "";
        const errTypeName = (err instanceof MontyError ? err.exception?.typeName : "") || "";

        if (
          errTypeName === "ModuleNotFoundError" ||
          innerMsg.includes("No module named") ||
          innerMsg.includes("unresolved-import")
        ) {
          actionableHint =
            "\n[Monty Hint]: External packages (numpy, pandas, requests) and unsupported stdlib modules (random, time, csv, copy, heapq, hashlib, uuid, io, urllib) are not available in python_sandbox. Use the 'bash' tool if you need them.";
        } else if (
          innerMsg.includes("class inheritance and metaclasses") ||
          innerMsg.includes("Class inheritance is not supported")
        ) {
          actionableHint =
            "\n[Monty Hint]: Class inheritance (class Child(Parent)) is not supported in Monty. Use flat classes, dataclasses, or plain functions.";
        } else if (innerMsg.includes("yield expressions")) {
          actionableHint =
            "\n[Monty Hint]: Generator functions ('yield') are not supported in Monty. Return a materialized list or iterate with for/while.";
        } else if (innerMsg.includes("does not yet support the 'del' statement")) {
          actionableHint =
            "\n[Monty Hint]: The 'del' statement is not supported in Monty. Use dict.pop(key) or reassign variables.";
        } else if (innerMsg.includes("method decorators")) {
          actionableHint =
            "\n[Monty Hint]: Method decorators (@property, @classmethod, @staticmethod) are not supported in Monty. Use standard methods or functions.";
        }

        if (actionableHint) {
          errorMessage += actionableHint;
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
      }
    },

    renderCall(args, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const code = (args.code || "").trim();
      const firstLine = code.split("\n")[0] || "";
      const preview = firstLine.length > 50 ? firstLine.slice(0, 47) + "..." : firstLine;
      text.setText(theme.fg("toolTitle", theme.bold("python_sandbox ")) + theme.fg("dim", preview));
      return text;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const firstContent = result.content[0];
      const textVal = firstContent?.type === "text" ? firstContent.text : "";

      if (isPartial) {
        if (textVal) {
          const lines = textVal.trim().split("\n");
          const lastLine = lines[lines.length - 1];
          return new Text(
            theme.fg("warning", "⏳ Running: ") + theme.fg("dim", lastLine.slice(0, 60)),
            0,
            0
          );
        }
        return new Text(theme.fg("warning", "⏳ Executing Python in Monty sandbox..."), 0, 0);
      }

      if (context.isError) {
        return new Text(theme.fg("error", `✗ ${textVal || "Execution error"}`), 0, 0);
      }
      if (!expanded && textVal.length > 200) {
        return new Text(theme.fg("success", "✓ ") + theme.fg("dim", `${textVal.slice(0, 197)}...`), 0, 0);
      }
      return new Text(theme.fg("success", "✓ ") + theme.fg("muted", textVal), 0, 0);
    },
  });
}
