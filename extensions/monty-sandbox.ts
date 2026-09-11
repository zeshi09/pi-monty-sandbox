import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
        requestTimeout: 15,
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

  // Принудительное мгновенное уничтожение зависшего воркера
  async function forceKillSession(session: MontySession | null): Promise<void> {
    if (!session) return;
    try {
      if (session.workerPid) {
        try {
          process.kill(session.workerPid, "SIGKILL");
        } catch {
          // процесс уже мог завершиться
        }
      }
      await session.close();
    } catch {
      // игнорируем ошибки закрытия
    }
  }

  // Получение или сброс REPL-сессии
  async function getOrCreateSession(reset = false): Promise<MontySession> {
    const pool = await getMontyPool();

    if (reset && currentSession) {
      await forceKillSession(currentSession);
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
      await forceKillSession(currentSession);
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
        await forceKillSession(currentSession);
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
      "Variables, functions, and imports persist across calls in the current session (REPL). " +
      "USE THIS TOOL FOR: calculations, algorithmic reasoning, data parsing/formatting (JSON, strings), " +
      "combinatorics, logic verification, and regex testing. " +
      "RESTRICTIONS: NO third-party packages (no numpy, pandas, requests, matplotlib). " +
      "SUPPORTED STDLIB ONLY: math, re, json, itertools, collections (deque/Counter/defaultdict/namedtuple), " +
      "datetime, functools (reduce/partial), base64, binascii. " +
      "UNSUPPORTED STDLIB: random, time, string, csv, copy, heapq, hashlib, uuid, io, urllib. " +
      "LANGUAGE LIMITS: No class inheritance (class A(B)), no method decorators (@property/@classmethod), " +
      "no generator functions (yield), no 'match/case', no 'del' (use .pop()). " +
      "NO direct filesystem or network access. For external packages, disk files, or network, use 'bash' instead.",
    promptSnippet: "Execute pure Python in a fast isolated Rust sandbox (math, algorithms, regex, data transforms)",
    promptGuidelines: [
      "Use python_sandbox as your instant scratchpad for mathematical calculations, combinatorial reasoning, string processing, and regex testing instead of mental calculations.",
      "Use python_sandbox instead of bash when executing pure Python algorithms without external dependencies (5ms execution, zero side effects, stateful REPL).",
      "Do NOT use python_sandbox when you need external packages (numpy, pandas, requests) or host filesystem/network; use bash instead.",
      "In python_sandbox, remember: no 'random' or 'time' modules, no class inheritance, no 'yield', and no 'del' keyword (use .pop() for dicts).",
    ],
    executionMode: "sequential",
    parameters: Type.Object({
      code: Type.String({
        description:
          "Pure Python snippet. Supported stdlib: math, re, json, itertools, collections, datetime, functools, base64. " +
          "No external packages, no random/time/csv, no class inheritance, no yield, no del.",
      }),
      timeout_ms: Type.Optional(
        Type.Integer({
          description: "Execution timeout for this snippet in milliseconds (default 5000)",
          default: 5000,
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
      const timeoutMs = params.timeout_ms || 5000;
      let session: MontySession;

      try {
        session = await getOrCreateSession(params.reset_session);
      } catch (err: any) {
        throw new Error(`Failed to initialize Monty sandbox: ${err?.message || String(err)}`);
      }

      let stdout = "";
      let timer: NodeJS.Timeout | null = null;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Execution timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        });

        const cancelPromise = new Promise<never>((_, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(new Error("Execution aborted by user"));
            } else {
              signal.addEventListener("abort", () => reject(new Error("Execution aborted by user")), { once: true });
            }
          }
        });

        const executionPromise = session.feedRun(params.code, {
          printCallback: (_stream, text) => {
            stdout += text;
            if (onUpdate) {
              onUpdate({
                content: [{ type: "text", text: stdout }],
                details: { status: "running" },
              });
            }
          },
        });

        const result = await Promise.race([executionPromise, timeoutPromise, cancelPromise]);

        let output = stdout;
        // ВАЖНО: В Python None транслируется в JS как null. Выводим --> только если есть реальное возвращенное значение!
        if (result !== undefined && result !== null) {
          const resultStr = typeof result === "object" ? JSON.stringify(result) : String(result);
          output = output ? `${output}\n--> ${resultStr}` : resultStr;
        }

        output = output.trim();
        if (!output) {
          output = "Execution completed successfully (no output).";
        }

        return {
          content: [{ type: "text", text: output }],
          details: { status: "success", hasValue: result !== undefined && result !== null },
        };
      } catch (err: any) {
        const errType = (err as MontyRuntimeError)?.exception?.typeName || "";
        const isTerminalError =
          err instanceof MontyCrashedError ||
          errType === "MemoryError" ||
          errType === "TimeoutError" ||
          err?.message?.includes("timed out") ||
          err?.message?.includes("aborted") ||
          err?.message?.includes("time limit exceeded");

        if (isTerminalError) {
          await forceKillSession(session);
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

        // Self-Healing Interceptor: подсказки модели при столкновении со спецификой Monty
        let actionableHint = "";
        if (errorMessage.includes("No module named") || errorMessage.includes("unresolved-import")) {
          actionableHint =
            "\n[Monty Hint]: External packages (numpy, pandas, requests) and missing stdlib modules (random, time, csv) are not supported in python_sandbox. Use the 'bash' tool if you need them.";
        } else if (errorMessage.includes("Class inheritance is not supported")) {
          actionableHint =
            "\n[Monty Hint]: Class inheritance is not supported in Monty. Use flat classes, dataclasses, or plain functions.";
        } else if (errorMessage.includes("yield") || errorMessage.includes("generator")) {
          actionableHint =
            "\n[Monty Hint]: Generators ('yield') are not supported. Return a materialized list or iterate with for/while.";
        } else if (errorMessage.includes("del ")) {
          actionableHint =
            "\n[Monty Hint]: The 'del' statement is not supported in Monty. Use dict.pop(key) or reassign variables.";
        }

        if (actionableHint) {
          errorMessage += `\n${actionableHint}`;
        }

        if (stdout.trim()) {
          errorMessage = `Standard Output:\n${stdout}\n\n${errorMessage}`;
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
