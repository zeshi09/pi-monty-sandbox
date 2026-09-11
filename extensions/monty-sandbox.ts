import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  Monty,
  CollectString,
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

  // Ленивая инициализация пула воркеров (не запускаем при загрузке фабрики)
  async function getMontyPool(): Promise<Monty> {
    if (montyPool) return montyPool;
    if (!montyPoolPromise) {
      montyPoolPromise = Monty.create({
        minProcesses: 1,
        // Жесткий таймаут ответа протокола воркера (сек)
        requestTimeout: 30,
      }).then((pool) => {
        montyPool = pool;
        return pool;
      });
    }
    return montyPoolPromise;
  }

  // Получение или сброс REPL-сессии
  async function getOrCreateSession(reset = false, timeoutMs = 5000): Promise<MontySession> {
    const pool = await getMontyPool();

    if (reset && currentSession) {
      try {
        await currentSession.close();
      } catch {
        // игнорируем ошибку закрытия
      }
      currentSession = null;
    }

    if (!currentSession) {
      const maxDurationSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
      currentSession = await pool.checkout({
        typeCheck: true,
        limits: {
          maxDurationSecs,
          maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
        },
      });
    }
    return currentSession;
  }

  // Корректное освобождение ресурсов при завершении сессии Pi
  pi.on("session_shutdown", async () => {
    if (currentSession) {
      try {
        await currentSession.close();
      } catch {
        // игнорируем
      }
      currentSession = null;
    }
    if (montyPool) {
      try {
        await montyPool.close();
      } catch {
        // игнорируем
      }
      montyPool = null;
      montyPoolPromise = null;
    }
  });

  // Пользовательская команда /pyreset в TUI
  pi.registerCommand("pyreset", {
    description: "Reset Python Monty sandbox session (clears variables and state)",
    handler: async (_args, ctx) => {
      if (currentSession) {
        try {
          await currentSession.close();
        } catch {
          // игнорируем
        }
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
      "Execute Python code safely in a high-performance Rust sandbox (Pydantic Monty). " +
      "Variables and functions persist across calls in the current session. " +
      "Use reset_session=true to start with a fresh environment. " +
      "Code executed here has NO direct access to host network, environment variables, or host filesystem.",
    promptSnippet: "Execute Python code safely in a sandboxed Rust VM (Monty)",
    promptGuidelines: [
      "Use python_sandbox for data transformations, math calculations, regex parsing, and algorithmic reasoning.",
      "Use python_sandbox instead of bash when executing pure Python code without host filesystem or external network dependencies.",
    ],
    executionMode: "sequential",
    parameters: Type.Object({
      code: Type.String({ description: "Python code to execute" }),
      timeout_ms: Type.Optional(
        Type.Integer({
          description: "Execution timeout in milliseconds (default 5000)",
          default: 5000,
        })
      ),
      reset_session: Type.Optional(
        Type.Boolean({
          description: "Reset sandbox state before execution (default false)",
          default: false,
        })
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      const timeoutMs = params.timeout_ms || 5000;
      let session: MontySession;

      try {
        session = await getOrCreateSession(params.reset_session, timeoutMs);
      } catch (err: any) {
        throw new Error(`Failed to initialize Monty sandbox: ${err?.message || String(err)}`);
      }

      const stdout = new CollectString();
      let timer: NodeJS.Timeout | null = null;

      try {
        // Защитный таймер со стороны хоста Node.js
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Execution timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        });

        // Обработка прерывания пользователем
        const cancelPromise = new Promise<never>((_, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(new Error("Execution aborted by user"));
            } else {
              signal.addEventListener(
                "abort",
                () => reject(new Error("Execution aborted by user")),
                { once: true }
              );
            }
          }
        });

        // Запуск кода с перехватом вывода print и стримингом через onUpdate
        const executionPromise = session.feedRun(params.code, {
          printCallback: (stream, text) => {
            stdout.write(stream, text);
            if (onUpdate) {
              onUpdate({
                content: [{ type: "text", text: stdout.output }],
                details: { status: "running" },
              });
            }
          },
        });

        const result = await Promise.race([
          executionPromise,
          timeoutPromise,
          cancelPromise,
        ]);

        let output = stdout.output;
        if (result !== undefined) {
          const resultStr = String(result);
          output = output ? `${output}\n--> ${resultStr}` : resultStr;
        }

        output = output.trim();
        if (!output) {
          output = "Execution completed successfully (no output).";
        }

        return {
          content: [{ type: "text", text: output }],
          details: { status: "success", hasValue: result !== undefined },
        };
      } catch (err: any) {
        // При сбое воркера, таймауте или прерывании сбрасываем сессию
        if (
          err instanceof MontyCrashedError ||
          err?.message?.includes("timed out") ||
          err?.message?.includes("aborted")
        ) {
          try {
            await session.close();
          } catch {
            // игнорируем
          }
          currentSession = null;
        }

        let errorMessage = "";
        if (err instanceof MontyTypingError) {
          errorMessage = `Python Typing Error:\n${err.display()}`;
        } else if (err instanceof MontyRuntimeError || err instanceof MontySyntaxError) {
          errorMessage = `Python Error:\n${err.display("traceback")}`;
        } else if (err instanceof MontyError) {
          errorMessage = `Python Error:\n${err.display("type-msg")}`;
        } else {
          errorMessage = `Sandbox Execution Error: ${err?.message || String(err)}`;
        }

        if (stdout.output.trim()) {
          errorMessage = `Standard Output:\n${stdout.output}\n\n${errorMessage}`;
        }

        // По контракту Pi бросаем исключение для отметки isError: true
        throw new Error(errorMessage);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    // Кастомный рендеринг заголовка вызова инструмента в TUI
    renderCall(args, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const code = (args.code || "").trim();
      const firstLine = code.split("\n")[0] || "";
      const preview = firstLine.length > 50 ? firstLine.slice(0, 47) + "..." : firstLine;
      text.setText(
        theme.fg("toolTitle", theme.bold("python_sandbox ")) +
        theme.fg("dim", preview)
      );
      return text;
    },

    // Кастомный рендеринг результата в TUI
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "⏳ Executing Python in Monty sandbox..."), 0, 0);
      }
      const firstContent = result.content[0];
      const textVal = firstContent?.type === "text" ? firstContent.text : "";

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
