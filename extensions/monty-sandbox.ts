import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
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
import { MountDir } from "@pydantic/monty/node";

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

/** CPython-repr-подобный хвост часов: H, M[, S[, us]] — до последнего ненулевого. */
function fmtClockTail(
  hour: number,
  minute: number,
  second = 0,
  microsecond = 0,
): string {
  const parts = [String(hour), String(minute)];
  if (second !== 0 || microsecond !== 0) {
    parts.push(String(second));
    if (microsecond !== 0) parts.push(String(microsecond));
  }
  return parts.join(", ");
}

/** ", tzinfo=..." — только если смещение присутствует. */
function fmtTzInfo(offsetSeconds?: number, name?: string): string {
  if (offsetSeconds === undefined) return "";
  if (offsetSeconds === 0 && !name) return ", tzinfo=timezone.utc";
  const n = name ? `, ${JSON.stringify(name)}` : "";
  return `, tzinfo=timezone(timedelta(seconds=${offsetSeconds})${n})`;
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
    // Маркеры типов Monty 1.1.0 ({ __monty_type__: ... }) — раньше generic-веток:
    // маркеры сами приходят plain-объектами и иначе провалятся в JSON.stringify.
    switch (obj.__monty_type__) {
      case "Complex": {
        const real = obj.real ?? 0;
        const imag = obj.imag ?? 0;
        if (real === 0) return `${imag}j`;
        return `(${real}${imag >= 0 ? "+" : ""}${imag}j)`;
      }
      case "Ellipsis":
        return "...";
      case "NotImplemented":
        return "NotImplemented";
      case "Date":
        return `datetime.date(${obj.year}, ${obj.month}, ${obj.day})`;
      case "DateTime":
        return (
          `datetime.datetime(${obj.year}, ${obj.month}, ${obj.day}, ` +
          `${fmtClockTail(obj.hour, obj.minute, obj.second, obj.microsecond)}` +
          `${fmtTzInfo(obj.offsetSeconds, obj.timezoneName)})`
        );
      case "Time":
        return (
          `datetime.time(${fmtClockTail(obj.hour, obj.minute, obj.second, obj.microsecond)}` +
          `${fmtTzInfo(obj.offsetSeconds, obj.timezoneName)})`
        );
      case "TimeDelta": {
        const fields: Array<[string, number]> = [
          ["days", obj.days ?? 0],
          ["seconds", obj.seconds ?? 0],
          ["microseconds", obj.microseconds ?? 0],
        ];
        const shown = fields.filter(([, v]) => v !== 0);
        return shown.length === 0
          ? "datetime.timedelta(0)"
          : `datetime.timedelta(${shown.map(([k, v]) => `${k}=${v}`).join(", ")})`;
      }
      case "TimeZone": {
        const off = obj.offsetSeconds ?? 0;
        if (off === 0 && !obj.name) return "datetime.timezone.utc";
        const n = obj.name ? `, ${JSON.stringify(obj.name)}` : "";
        return `datetime.timezone(timedelta(seconds=${off})${n})`;
      }
      case "Exception":
        return `${obj.excType}(${JSON.stringify(obj.message ?? "")})`;
      case "Type":
        return `<class '${obj.value ?? obj.classType?.name ?? "?"}'>`;
      case "BuiltinFunction":
        return `<built-in function ${obj.value}>`;
      case "FileHandle":
        return `<file '${obj.path}' mode='${obj.mode}'>`;
      case undefined:
        break; // не маркер — generic-ветки ниже (dataclass/классы/JSON)
      default:
        return `<${String(obj.__monty_type__)}>`; // неизвестный маркер будущих версий
    }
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

// ============================== Read-only bridge ==============================

/** Проверка включения фичи через env-переменную: "1" / "true" / "yes" (регистронезависимо). */
export function envFlag(name: string): boolean {
  const v = process.env[name];
  return v !== undefined && ["1", "true", "yes"].includes(v.toLowerCase());
}

/** Срез pi-тула, на который опирается мост (см. pi-code-tool src/pi/bridge.ts). */
export interface BridgeTool {
  name: string;
  description: string;
  parameters: {
    properties?: Record<string, { description?: string }>;
    required?: string[];
  };
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
}

export type BridgeLogFn = (line: string) => void;

/** Компактное описание вызова для стрима: [bridge] read(path="x", limit=3) */
export function describeBridgeCall(
  name: string,
  positional: unknown[],
  kwargs: Record<string, unknown>,
): string {
  const fmt = (v: unknown): string => {
    let s: string;
    try {
      s = typeof v === "string" ? JSON.stringify(v) : String(v);
    } catch {
      s = "<unserializable>";
    }
    return s.length > 60 ? s.slice(0, 57) + "…" : s;
  };
  const parts = positional.map(fmt);
  for (const [k, v] of Object.entries(kwargs)) parts.push(`${k}=${fmt(v)}`);
  return `[bridge] ${name}(${parts.join(", ")})`;
}

/**
 * Оборачивает pi-тул в host-функцию для `externalLookup` monty.
 *
 * Конвенция вызова monty 0.0.23 (проверена spike-ом):
 * - positional-аргументы приходят по порядку;
 * - kwargs приходят ПОСЛЕДНИМ аргументом как plain-object;
 * - Python-дик как позиционный аргумент приходит как JS Map, поэтому
 *   распознаём kwargs строго по `constructor === Object`.
 */
export function wrapPiTool(
  tool: BridgeTool,
  options: { signal?: AbortSignal; onCall?: BridgeLogFn } = {},
): (...args: unknown[]) => Promise<string> {
  const positional = Object.keys(tool.parameters.properties ?? {});
  return async (...args: unknown[]): Promise<string> => {
    const positionalArgs: unknown[] = [];
    let kwargs: Record<string, unknown> = {};
    for (const a of args) {
      if (
        a !== null &&
        typeof a === "object" &&
        (a as object).constructor === Object
      ) {
        kwargs = { ...kwargs, ...(a as Record<string, unknown>) };
      } else {
        positionalArgs.push(a);
      }
    }

    const input: Record<string, unknown> = {};
    positionalArgs.forEach((v, i) => {
      const name = positional[i];
      if (!name) {
        throw new Error(
          `${tool.name}() takes at most ${positional.length} argument(s)`,
        );
      }
      input[name] = v;
    });
    for (const [k, v] of Object.entries(kwargs)) {
      if (k in input) {
        throw new Error(
          `${tool.name}() got multiple values for argument '${k}'`,
        );
      }
      input[k] = v;
    }

    if (options.onCall) {
      options.onCall(describeBridgeCall(tool.name, positionalArgs, kwargs));
    }

    let result;
    try {
      result = await tool.execute(`bridge-${tool.name}`, input, options.signal);
    } catch (e) {
      const raw = (e as Error)?.message || String(e);
      throw new Error(`${tool.name}() failed: ${raw}`);
    }
    return result.content
      .map((b) => (b.type === "text" ? String(b.text ?? "") : `[${b.type}]`))
      .join("\n");
  };
}

/** Мост read-only тулов pi: read/grep/find/ls как Python-функции. */
export function createBridgeTools(
  cwd: string,
  options: { signal?: AbortSignal; onCall?: BridgeLogFn } = {},
): Record<string, (...args: unknown[]) => Promise<string>> {
  const factories = [
    createReadTool,
    createGrepTool,
    createFindTool,
    createLsTool,
  ];
  const lookup: Record<string, (...args: unknown[]) => Promise<string>> = {};
  for (const factory of factories) {
    // SAFETY: factory возвращает AgentTool, чья сигнатура (name/description/parameters/execute)
    // является надмножеством BridgeTool; эти built-in read-only тулы pi гарантированно ей
    // соответствуют — параметры приходят из Type.Object-схем, execute возвращает content-блоки.
    const tool = factory(cwd) as unknown as BridgeTool;
    lookup[tool.name] = wrapPiTool(tool, options);
  }
  return lookup;
}

/** Сигнатуры бридж-тулов для описания инструмента (по схемам pi-тулов). */
export const BRIDGE_TOOL_SIGNATURES =
  "read(path, offset=..., limit=...), " +
  "grep(pattern, path=..., glob=..., ignoreCase=..., literal=..., context=..., limit=...), " +
  "find(pattern, path=..., limit=...), " +
  "ls(path=..., limit=...)";

/**
 * Стабы для typeCheckStubs. ВАЖНО: кастомные стабы ЗАМЕНЯЮТ встроенный набор ty,
 * поэтому собираем только нужное по флагам:
 * - маунт воркспейса: стаб open() возвращающего файл-хендл (в рантайме MontyFileHandle);
 * - бридж: async def стабы read/grep/find/ls по схемам pi-тулов (бриджнутые тулы —
 *   асинхронные host-функции, вызываются как `await read(...)`).
 */
export function buildTypeCheckStubs(opts: {
  bridge: boolean;
  mount: boolean;
}): string {
  const parts: string[] = [];
  if (opts.mount) {
    parts.push(
      "class _SandboxFile:",
      "    def read(self) -> str: ...",
      "    def write(self, data: str) -> int: ...",
      "    def close(self) -> None: ...",
      'def open(path: str, mode: str = "r", buffering: int = -1) -> _SandboxFile: ...',
    );
  }
  if (opts.bridge) {
    parts.push(
      "async def read(path: str, offset: int = 0, limit: int = 0) -> str: ...",
      'async def grep(pattern: str, path: str = "", glob: str = "", ignoreCase: bool = False, literal: bool = False, context: int = 0, limit: int = 0) -> str: ...',
      'async def find(pattern: str, path: str = "", limit: int = 0) -> str: ...',
      'async def ls(path: str = "", limit: int = 0) -> str: ...',
    );
  }
  return parts.join("\n");
}

export default function montySandboxExtension(pi: ExtensionAPI) {
  let montyPool: Monty | null = null;
  let montyPoolPromise: Promise<Monty> | null = null;
  let currentSession: MontySession | null = null;

  // Read-only bridge (opt-in через env-переменные, см. README «Configuration»)
  const cwd = process.cwd();
  const bridgeEnabled = envFlag("PI_MONTY_BRIDGE");
  const mountWorkspace = envFlag("PI_MONTY_MOUNT_WORKSPACE");
  let workspaceMount: MountDir | null = null;

  function getWorkspaceMount(): MountDir {
    if (!workspaceMount) {
      workspaceMount = new MountDir({
        hostPath: cwd,
        virtualPath: "/workspace",
        mode: "read-only",
      });
    }
    return workspaceMount;
  }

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
  async function closeSessionGracefully(
    session: MontySession | null,
  ): Promise<void> {
    if (!session) return;
    try {
      await session.close();
    } catch {
      // Мягкое закрытие не удалось — жёстко убиваем воркер, ошибка не важна
      try {
        if (session.workerPid) {
          process.kill(session.workerPid, "SIGKILL");
        }
      } catch {
        // Процесс уже мог завершиться — ничего не делаем
      }
    }
  }

  // Принудительное мгновенное уничтожение зависшего воркера
  function killHungWorker(
    workerPid: number | undefined,
    session: MontySession,
  ): void {
    if (workerPid) {
      try {
        process.kill(workerPid, "SIGKILL");
      } catch {
        // Процесс уже мог завершиться — ничего не делаем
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
        // STUBS: кастомные стабы заменяют встроенный набор ty — при бридже даём ty
        // async-сигнатуры бриджа, при маунте — стаб open(); иначе unresolved-reference ДО исполнения.
        ...(bridgeEnabled || mountWorkspace
          ? {
              typeCheckStubs: buildTypeCheckStubs({
                bridge: bridgeEnabled,
                mount: mountWorkspace,
              }),
            }
          : {}),
        limits: {
          maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
          maxFeedDurationSecs: 35, // D2: backstop на один feed (≈ один вызов тула)
          maxTotalSleepSecs: 300, // D3: суммарный бюджет сна на сессию
          maxSuspensions: 100_000, // D4: бюджет host-вызовов (бридж) + сонов на checkout
        },
        osPolicy: {
          sleep: "system",
          sleepSystemMax: 5, // D5: один sleep — не дольше 5 с (дальше ранний возврат)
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
    const pool =
      montyPool ||
      (montyPoolPromise ? await montyPoolPromise.catch(() => null) : null);
    if (pool) {
      try {
        await pool.close();
      } catch {
        // Пул уже закрыт или воркер умер — считаем освобождение выполненным
      }
      montyPool = null;
      montyPoolPromise = null;
    }
  });

  // Пользовательская команда /pyreset в TUI
  pi.registerCommand("pyreset", {
    description:
      "Reset Python Monty sandbox session (clears variables and state)",
    handler: async (_args, ctx) => {
      if (currentSession) {
        await closeSessionGracefully(currentSession);
        currentSession = null;
      }
      ctx.ui.notify("Python Monty sandbox session reset.", "info");
    },
  });

  // Сигнатуры бридж-тулов включаются в описание только при PI_MONTY_BRIDGE=1
  const bridgeDocs = bridgeEnabled
    ? "\nBRIDGED READ-ONLY HOST TOOLS (pi's own tools; call with 'await', e.g. 'await read(...)'): " +
      BRIDGE_TOOL_SIGNATURES +
      '. They return text and accept positional args first, keyword args after (e.g. grep("TODO", path="src")). ' +
      "USE THEM to loop/filter/aggregate workspace data inside one snippet — intermediate results stay out of context, " +
      "only what you print() returns to the model. Single direct grep/read calls outside the sandbox are still preferable for one-off lookups. "
    : "";

  // Регистрация инструмента для агента
  pi.registerTool({
    name: "python_sandbox",
    label: "Safe Python Sandbox (Monty)",
    description:
      "Execute pure Python code in a safe, sub-millisecond Rust sandbox (Pydantic Monty). " +
      "Variables, functions, dataclasses, and imports persist across calls in the current session (stateful REPL). " +
      "USE THIS TOOL FOR: mathematical calculations, combinatorial reasoning, algorithmic problem solving, " +
      "data parsing/formatting (JSON, strings), regex testing, and async logic verification (asyncio.run / gather). " +
      "SUPPORTED STDLIB: math, re, json, itertools (all but tee), collections (deque, Counter, defaultdict, namedtuple), " +
      "dataclasses (@dataclass), datetime, functools (reduce, partial), pathlib, asyncio (run, gather, sleep), " +
      "base64, binascii, os (path operations), sys, typing, unicodedata, random (seed, randint, choice, sample, shuffle, " +
      "distributions), time (time, monotonic, sleep, strftime, strptime), copy (copy, deepcopy). " +
      "Native values include complex numbers (1+2j) and Ellipsis. " +
      bridgeDocs +
      "DO NOT USE THIS TOOL (USE 'bash' INSTEAD) FOR: " +
      "1) Third-party packages (numpy, pandas, requests, matplotlib, etc.). " +
      "2) Unsupported stdlib modules: csv, string, heapq, hashlib, uuid, io, urllib, enum. " +
      "3) Unsupported Python syntax: class inheritance (class Child(Parent)), method decorators (@property, @classmethod), " +
      "generators ('yield'), 'match/case', or 'del' statement (use dict.pop() instead). " +
      "4) Long waits: a single time.sleep()/asyncio.sleep() is capped at 5 s and returns early; use bash 'sleep' for real waits. " +
      (bridgeEnabled
        ? "5) Mutating host access (bash/edit/write) or network access."
        : "5) Host filesystem or network access."),
    promptSnippet:
      "Execute pure Python in a sub-millisecond isolated Rust sandbox (math, algorithms, regex, json, dataclasses, random, time, copy, asyncio)",
    promptGuidelines: [
      "Use python_sandbox as your instant scratchpad for mathematical calculations, combinatorial reasoning, string processing, and regex testing instead of mental calculations.",
      "Use python_sandbox instead of bash when executing pure Python algorithms without external dependencies (sub-millisecond execution, zero side effects, stateful REPL).",
      "Use python_sandbox for asyncio, dataclasses, pathlib, json, itertools, collections, math, and re.",
      "Do NOT use python_sandbox when you need third-party packages (numpy, pandas, requests) or host filesystem/network; use bash instead.",
      "Use python_sandbox for random simulations, shuffling, and probability calculations (random), time/date conversions and formatting (time, datetime), and object cloning (copy.deepcopy).",
      "In python_sandbox, remember: no class inheritance, no 'yield' generators, and no 'del' statement (use .pop() for dicts). Single sleeps are capped at 5 s and return early.",
      ...(bridgeEnabled
        ? [
            "Inside python_sandbox, bridge read-only pi tools (read/grep/find/ls) are callable with 'await' (e.g. 'await grep(\"TODO\")') — use python_sandbox loops to aggregate results across many files; intermediate output never enters context, only what the code prints.",
            "For single one-off lookups prefer direct grep/read tools; prefer python_sandbox bridged tools when you need to filter, count, or combine results from many calls.",
          ]
        : []),
    ],
    executionMode: "sequential",
    parameters: Type.Object({
      code: Type.String({
        description:
          "Pure Python snippet. Supported stdlib: math, re, json, itertools, collections, dataclasses, datetime, functools, pathlib, asyncio, base64, binascii, sys, typing, unicodedata, random, time, copy. " +
          "No external packages (no numpy/pandas), no csv/heapq/hashlib/uuid/io/urllib/enum, no class inheritance, no yield, no del. Single sleeps are capped at 5 s.",
      }),
      timeout_ms: Type.Optional(
        Type.Integer({
          description:
            "Execution timeout for this snippet in milliseconds (max 30000, default 5000)",
          default: 5000,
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

    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      // Латентность host-тулов бриджа идёт в wall-clock feedRun — дефолт выше при бридже
      const rawTimeout = params.timeout_ms ?? (bridgeEnabled ? 15000 : 5000);
      const timeoutMs = Math.max(100, Math.min(rawTimeout, 30000));
      let session: MontySession;

      try {
        session = await getOrCreateSession(params.reset_session);
      } catch (err: any) {
        throw new Error(
          `Failed to initialize Monty sandbox: ${err?.message || String(err)}`,
        );
      }

      // Запоминаем workerPid ПОКА сессия в idle-состоянии (во время in-flight хода native.workerPid вернет undefined)
      const workerPid = session.workerPid;

      let stdout = "";
      let timer: NodeJS.Timeout | null = null;

      // Read-only bridge: pi-тулы как Python-функции + опциональный /workspace маунт.
      // Каждый бридж-вызов виден в стриме как [bridge]-строка — TUI показывает, что трогал код.
      let bridgeCalls = 0;
      const emitRunning = () => {
        if (onUpdate) {
          onUpdate({
            content: [{ type: "text", text: truncateHead(stdout).content }],
            details: { status: "running" },
          });
        }
      };
      const externalLookup = bridgeEnabled
        ? createBridgeTools(cwd, {
            signal,
            onCall: (line) => {
              bridgeCalls++;
              stdout += `\n${line}`;
              emitRunning();
            },
          })
        : undefined;
      const mount = mountWorkspace ? getWorkspaceMount() : undefined;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new SandboxTimeoutError(
                `Execution timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        });

        const cancelPromise = new Promise<never>((_, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(new SandboxUserAbortError());
            } else {
              signal.addEventListener(
                "abort",
                () => reject(new SandboxUserAbortError()),
                { once: true },
              );
            }
          }
        });

        const executionPromise = session.feedRun(params.code, {
          printCallback: (stream, text) => {
            const chunk = stream === "stderr" ? `[stderr] ${text}` : text;
            stdout += chunk;
            emitRunning();
          },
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
            output = `${trunc.content}\n\n[Output truncated: showing ${trunc.outputLines}/${trunc.totalLines} lines (${Math.round(trunc.outputBytes / 1024)}KB / ${Math.round(trunc.totalBytes / 1024)}KB)]`;
          }
        } else {
          output = "Execution completed successfully (no output).";
        }

        return {
          content: [{ type: "text", text: output }],
          details: {
            status: "success",
            hasValue: result !== undefined && result !== null,
            ...(bridgeEnabled ? { bridgeCalls } : {}),
          },
        };
      } catch (err: any) {
        const isTerminalError =
          err instanceof SandboxTimeoutError ||
          err instanceof SandboxUserAbortError ||
          err instanceof MontyCrashedError ||
          (err instanceof MontyRuntimeError &&
            (err.exception?.typeName === "MemoryError" ||
              err.exception?.typeName === "TimeoutError"));

        if (isTerminalError) {
          killHungWorker(workerPid, session);
          currentSession = null;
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
          errorMessage = `Sandbox Execution Error: ${err?.message || String(err)}`;
        }

        // Self-Healing Interceptor: таргетированные подсказки модели при столкновении со спецификой Monty
        let actionableHint = "";
        const innerMsg =
          (err instanceof MontyError ? err.exception?.message : "") ||
          err?.message ||
          "";
        const errTypeName =
          (err instanceof MontyError ? err.exception?.typeName : "") || "";

        if (
          errTypeName === "ModuleNotFoundError" ||
          innerMsg.includes("No module named") ||
          innerMsg.includes("unresolved-import")
        ) {
          actionableHint =
            "\n[Monty Hint]: External packages (numpy, pandas, requests) and unsupported stdlib modules (csv, string, heapq, hashlib, uuid, io, urllib, enum) are not available in python_sandbox. Supported stdlib includes random, time, copy, math, re, json, itertools, collections, datetime, functools, pathlib, asyncio. Use the 'bash' tool if you need anything else.";
        } else if (
          innerMsg.includes("class inheritance and metaclasses") ||
          innerMsg.includes("Class inheritance is not supported")
        ) {
          actionableHint =
            "\n[Monty Hint]: Class inheritance (class Child(Parent)) is not supported in Monty. Use flat classes, dataclasses, or plain functions.";
        } else if (innerMsg.includes("yield expressions")) {
          actionableHint =
            "\n[Monty Hint]: Generator functions ('yield') are not supported in Monty. Return a materialized list or iterate with for/while.";
        } else if (
          innerMsg.includes("does not yet support the 'del' statement")
        ) {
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
      const firstContent = result.content[0];
      const textVal = firstContent?.type === "text" ? firstContent.text : "";

      if (isPartial) {
        if (textVal) {
          const lines = textVal.trim().split("\n");
          const lastLine = lines[lines.length - 1];
          return new Text(
            theme.fg("warning", "⏳ Running: ") +
              theme.fg("dim", lastLine.slice(0, 60)),
            0,
            0,
          );
        }
        return new Text(
          theme.fg("warning", "⏳ Executing Python in Monty sandbox..."),
          0,
          0,
        );
      }

      if (context.isError) {
        return new Text(
          theme.fg("error", `✗ ${textVal || "Execution error"}`),
          0,
          0,
        );
      }
      if (!expanded && textVal.length > 200) {
        return new Text(
          theme.fg("success", "✓ ") +
            theme.fg("dim", `${textVal.slice(0, 197)}...`),
          0,
          0,
        );
      }
      return new Text(
        theme.fg("success", "✓ ") + theme.fg("muted", textVal),
        0,
        0,
      );
    },
  });
}
