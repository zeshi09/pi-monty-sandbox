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
  MontyConfigurationError,
  ProtocolError,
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
      case "Decimal":
        return `Decimal('${obj.value ?? ""}')`;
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

export type WorkspaceMountMode = "read-only" | "overlay";

/**
 * Разбор режима маунта воркспейса из `PI_MONTY_MOUNT_WORKSPACE`.
 * - "1" / "true" / "yes" / "ro" / "read-only" -> "read-only"
 * - "overlay" -> "overlay" (запись остаётся в памяти песочницы, диск хоста не трогается)
 * - всё остальное (включая "read-write") -> null (маунт выключен)
 */
export function parseMountMode(value?: string): WorkspaceMountMode | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "ro", "read-only"].includes(normalized)) {
    return "read-only";
  }
  if (normalized === "overlay") {
    return "overlay";
  }
  return null;
}

/**
 * Сопоставляет JS/Node-ошибку host-тула с именем встроенного Python-исключения,
 * чтобы песочница могла ловить её через `except FileNotFoundError:` и т.д.
 */
export function mapHostErrorToPythonName(err: unknown): string | undefined {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code.toUpperCase() : "";
  const msg = typeof e?.message === "string" ? e.message : String(err ?? "");

  if (code === "ENOENT" || /\bENOENT\b|no such file|not found/i.test(msg)) {
    return "FileNotFoundError";
  }
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    /\bE(?:ACCES|PERM)\b|permission denied/i.test(msg)
  ) {
    return "PermissionError";
  }
  if (code === "EISDIR" || /\bEISDIR\b|is a directory/i.test(msg)) {
    return "IsADirectoryError";
  }
  if (code === "ENOTDIR" || /\bENOTDIR\b|not a directory/i.test(msg)) {
    return "NotADirectoryError";
  }
  if (e?.name === "TypeError") return "TypeError";
  if (e?.name === "RangeError") return "ValueError";
  return undefined;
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
export type BridgeBytesFn = (bytes: number) => void;

export interface TelemetryDetails {
  durationMs?: number;
  bridgeCalls?: number;
  bridgeOutputBytes?: number;
}

/** Компактная строка телеметрии для TUI: "4ms" или "18ms · 3 bridge · 12KB". */
export function formatTelemetry(details?: TelemetryDetails): string {
  if (!details || details.durationMs === undefined) return "";
  const parts = [`${details.durationMs}ms`];
  if (details.bridgeCalls && details.bridgeCalls > 0) {
    parts.push(`${details.bridgeCalls} bridge`);
    if (details.bridgeOutputBytes !== undefined && details.bridgeOutputBytes > 0) {
      const b = details.bridgeOutputBytes;
      parts.push(b >= 1024 ? `${Math.round(b / 1024)}KB` : `${b}B`);
    }
  }
  return parts.join(" · ");
}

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
  options: {
    signal?: AbortSignal;
    onCall?: BridgeLogFn;
    onResultBytes?: BridgeBytesFn;
  } = {},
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
        const err = new Error(
          `${tool.name}() takes at most ${positional.length} argument(s)`,
        );
        err.name = "TypeError";
        throw err;
      }
      input[name] = v;
    });
    for (const [k, v] of Object.entries(kwargs)) {
      if (k in input) {
        const err = new Error(
          `${tool.name}() got multiple values for argument '${k}'`,
        );
        err.name = "TypeError";
        throw err;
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
      const wrapped = new Error(`${tool.name}() failed: ${raw}`);
      const pyName = mapHostErrorToPythonName(e);
      if (pyName) wrapped.name = pyName;
      throw wrapped;
    }
    const text = result.content
      .map((b) => (b.type === "text" ? String(b.text ?? "") : `[${b.type}]`))
      .join("\n");
    if (options.onResultBytes) {
      options.onResultBytes(Buffer.byteLength(text, "utf8"));
    }
    return text;
  };
}

/** Мост read-only тулов pi: read/grep/find/ls как Python-функции. */
export function createBridgeTools(
  cwd: string,
  options: {
    signal?: AbortSignal;
    onCall?: BridgeLogFn;
    onResultBytes?: BridgeBytesFn;
  } = {},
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
 * Стабы для typeCheckStubs.
 * - `DATA: Any` — опциональная входная переменная, пробрасываемая через `data` → `inputs: { DATA }`.
 * - При включённом бридже — `async def` стабы для read/grep/find/ls.
 * В Monty 1.7+ `open()` уже описан в встроенном `monty-typeshed`.
 */
export function buildTypeCheckStubs(opts: {
  bridge: boolean;
  mount?: boolean;
}): string {
  const parts: string[] = ["from typing import Any", "DATA: Any"];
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
  const snapshots = new Map<string, Buffer>();

  // Read-only bridge & workspace mount (opt-in через env-переменные, см. README «Configuration»)
  const cwd = process.cwd();
  const bridgeEnabled = envFlag("PI_MONTY_BRIDGE");
  const mountMode = parseMountMode(process.env.PI_MONTY_MOUNT_WORKSPACE);
  let workspaceMount: MountDir | null = null;

  function getWorkspaceMount(): MountDir | undefined {
    if (!mountMode) return undefined;
    if (!workspaceMount) {
      workspaceMount = new MountDir({
        hostPath: cwd,
        virtualPath: "/workspace",
        mode: mountMode,
      });
    }
    return workspaceMount;
  }

  function closeWorkspaceMount(): void {
    if (workspaceMount) {
      try {
        workspaceMount.close();
      } catch {
        // Идемпотентное закрытие — ошибка не критична
      }
      workspaceMount = null;
    }
  }

  // Ленивая инициализация пула воркеров с защитой от залипания rejected promise
  async function getMontyPool(): Promise<Monty> {
    if (montyPool) return montyPool;
    if (!montyPoolPromise) {
      montyPoolPromise = Monty.create({
        minProcesses: 1,
        requestTimeout: 35, // Watchdog с запасом выше максимального таймаута execute (30с)
        feedDurationLimitGrace: 1,
        streamAsyncCalls: true, // Конкурентный запуск async-вызовов бриджа (asyncio.gather за 1 round-trip)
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

  // Создание чистой REPL-сессии из пула
  async function createFreshSession(): Promise<MontySession> {
    const pool = await getMontyPool();
    const stubs = buildTypeCheckStubs({
      bridge: bridgeEnabled,
      mount: mountMode !== null,
    });
    return pool.checkout({
      typeCheck: true,
      typeCheckFormat: "concise", // Компактные диагностические сообщения для экономии контекста LLM
      ...(stubs ? { typeCheckStubs: stubs } : {}),
      limits: {
        maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
        maxFeedDurationSecs: 35, // D2: backstop на один feed (≈ один вызов тула)
        maxTotalSleepSecs: 300, // D3: суммарный бюджет сна на сессию
        maxSuspensions: 100_000, // D4: бюджет host-вызовов (бридж) + снов на checkout
      },
      osPolicy: {
        sleep: "system",
        sleepSystemMax: 5, // D5: один sleep — не дольше 5 с (дальше ранний возврат)
      },
    });
  }

  // Получение или сброс REPL-сессии
  async function getOrCreateSession(reset = false): Promise<MontySession> {
    if (reset && currentSession) {
      await closeSessionGracefully(currentSession);
      currentSession = null;
    }
    if (reset && mountMode === "overlay") {
      closeWorkspaceMount();
    }

    if (!currentSession) {
      currentSession = await createFreshSession();
    }
    return currentSession;
  }

  // Освобождение ресурсов при завершении сессии Pi
  pi.on("session_shutdown", async () => {
    snapshots.clear();
    if (currentSession) {
      await closeSessionGracefully(currentSession);
      currentSession = null;
    }
    closeWorkspaceMount();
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
      if (mountMode === "overlay") {
        closeWorkspaceMount();
      }
      ctx.ui.notify("Python Monty sandbox session reset.", "info");
    },
  });

  // Снапшот состояния REPL: /pysnap [name]
  pi.registerCommand("pysnap", {
    description:
      "Save a snapshot of the current Python Monty REPL session (/pysnap [name])",
    handler: async (args, ctx) => {
      const name = (typeof args === "string" ? args.trim() : "") || "default";
      if (!currentSession) {
        ctx.ui.notify(
          "No active Python sandbox session to snapshot.",
          "warning",
        );
        return;
      }
      const dump = await currentSession.dump();
      snapshots.set(name, dump);
      const sizeStr =
        dump.byteLength >= 1024
          ? `${(dump.byteLength / 1024).toFixed(1)} KB`
          : `${dump.byteLength} B`;
      ctx.ui.notify(
        `Saved Python sandbox snapshot '${name}' (${sizeStr}).`,
        "info",
      );
    },
  });

  // Восстановление снапшота REPL: /pyrestore [name]
  pi.registerCommand("pyrestore", {
    description:
      "Restore a previously saved Python Monty REPL snapshot (/pyrestore [name])",
    handler: async (args, ctx) => {
      const name = (typeof args === "string" ? args.trim() : "") || "default";
      const blob = snapshots.get(name);
      if (!blob) {
        ctx.ui.notify(
          `No Python sandbox snapshot named '${name}'. Use /pysnap first.`,
          "warning",
        );
        return;
      }
      const fresh = await createFreshSession();
      try {
        await fresh.loadSession(blob);
      } catch (err) {
        await closeSessionGracefully(fresh);
        throw err;
      }
      const prev = currentSession;
      currentSession = fresh;
      if (prev) {
        await closeSessionGracefully(prev);
      }
      ctx.ui.notify(`Restored Python sandbox snapshot '${name}'.`, "info");
    },
  });

  // Сигнатуры бридж-тулов включаются в описание только при PI_MONTY_BRIDGE=1
  const bridgeDocs = bridgeEnabled
    ? "\nBRIDGED READ-ONLY HOST TOOLS (pi's own tools; call with 'await', e.g. 'await read(...)', or concurrently via 'await asyncio.gather(...)'): " +
      BRIDGE_TOOL_SIGNATURES +
      '. They return text, accept positional args first and keyword args after (e.g. grep("TODO", path="src")), and raise typed Python exceptions (FileNotFoundError, PermissionError, TypeError) on failure. ' +
      "USE THEM to loop/filter/aggregate workspace data inside one snippet — intermediate results stay out of context, " +
      "only what you print() returns to the model. Single direct grep/read calls outside the sandbox are still preferable for one-off lookups. "
    : "";

  const mountDocs =
    mountMode === "overlay"
      ? "\nWORKSPACE MOUNT (OVERLAY): Project workspace is mounted at /workspace (default cwd) in in-memory overlay mode — open(), pathlib.Path, os.listdir(), and local .py module imports work directly; writes stay in memory and never touch host files (cleared on session reset). "
      : mountMode === "read-only"
        ? "\nWORKSPACE MOUNT (READ-ONLY): Project workspace is mounted read-only at /workspace (default cwd) — open(), pathlib.Path, os.listdir(), and local .py module imports work directly; writes raise PermissionError. "
        : "";

  // Регистрация инструмента для агента
  pi.registerTool({
    name: "python_sandbox",
    label: "Safe Python Sandbox (Monty)",
    description:
      "Execute pure Python 3.15 code in a safe, sub-millisecond Rust sandbox (Pydantic Monty). " +
      "Variables, functions, classes, dataclasses, and imports persist across calls in the current session (stateful REPL). " +
      "USE THIS TOOL FOR: mathematical & decimal calculations, statistics, combinatorial reasoning, algorithmic problem solving, " +
      "data parsing/formatting (JSON, CSV, TOML, strings), regex testing, hashing, and async logic verification (asyncio.run / gather / create_task / wait). " +
      "SUPPORTED SYNTAX: functions, closures, classes with inheritance, @dataclass, with context managers, match/case, f-strings, eval/exec, complex (1+2j), Decimal. " +
      "SUPPORTED STDLIB: math, decimal, statistics, re, json, csv, tomllib, fnmatch, hashlib, base64, binascii, itertools, collections (deque, Counter, defaultdict, namedtuple), bisect, dataclasses, datetime, time, functools, pathlib, os (path ops), sys, typing, unicodedata, random, copy, asyncio, colorsys, keyword, stat, annotationlib. " +
      bridgeDocs +
      mountDocs +
      "DO NOT USE THIS TOOL (USE 'bash' INSTEAD) FOR: " +
      "1) Third-party packages (numpy, pandas, requests, matplotlib, etc.). " +
      "2) Unsupported stdlib modules: io, heapq, string, textwrap, difflib, html, enum, uuid, urllib, contextlib, struct, logging, inspect, socket, subprocess, threading, zipfile, zlib. " +
      "3) Unsupported syntax: generators ('yield'), 'del' statement (use dict.pop()), method decorators (@property/@classmethod/@staticmethod), super(), async for / async with, try*/except*, or subclassing built-in exceptions/native types. " +
      "4) Long waits: a single time.sleep()/asyncio.sleep() is capped at 5 s and returns early; use bash 'sleep' for real waits. " +
      (bridgeEnabled || mountMode
        ? "5) Persistent host filesystem edits (bash/edit/write) or network access."
        : "5) Host filesystem or network access."),
    promptSnippet:
      "Execute pure Python in a sub-millisecond isolated Rust sandbox (math, decimal, statistics, csv, tomllib, json, hashlib, re, dataclasses, classes, match/case, with, asyncio)",
    promptGuidelines: [
      "Use python_sandbox as your instant scratchpad for mathematical/decimal calculations, statistics, combinatorial reasoning, string/CSV/TOML/JSON parsing, and regex testing instead of mental calculations.",
      "Use python_sandbox instead of bash when executing pure Python algorithms without external dependencies (sub-millisecond execution, zero side effects, stateful REPL).",
      "In python_sandbox, standard Python features work: classes with inheritance, match/case, with context managers, csv, hashlib, bisect, decimal, statistics, tomllib, and fnmatch.",
      "Do NOT use python_sandbox when you need third-party packages (numpy, pandas, requests), unsupported stdlib (io, heapq, uuid, enum, urllib, struct, zipfile), or persistent host filesystem/network; use bash instead.",
      "In python_sandbox, avoid 'yield' generators, 'del' (use dict.pop()), method decorators (@property/@classmethod/@staticmethod), super(), async for/with, and try*/except*. Single sleeps are capped at 5 s and return early.",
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
      const startTime = performance.now();

      // Read-only bridge: pi-тулы как Python-функции + опциональный /workspace маунт.
      // Каждый бридж-вызов виден в стриме как [bridge]-строка — TUI показывает, что трогал код.
      let bridgeCalls = 0;
      let bridgeOutputBytes = 0;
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
            onResultBytes: (bytes) => {
              bridgeOutputBytes += bytes;
            },
          })
        : undefined;
      const mount = getWorkspaceMount();
      const inputs = params.data !== undefined ? { DATA: params.data } : undefined;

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
            output = `${trunc.content}\n\n[Output truncated: showing ${trunc.outputLines}/${trunc.totalLines} lines (${Math.round(trunc.outputBytes / 1024)}KB / ${Math.round(trunc.totalBytes / 1024)}KB)]`;
          }
        } else {
          output = "Execution completed successfully (no output).";
        }

        const durationMs = Math.max(0, Math.round(performance.now() - startTime));
        return {
          content: [{ type: "text", text: output }],
          details: {
            status: "success",
            hasValue: result !== undefined && result !== null,
            durationMs,
            ...(bridgeEnabled ? { bridgeCalls, bridgeOutputBytes } : {}),
          },
        };
      } catch (err: any) {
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
          innerMsg.includes("unresolved-import") ||
          innerMsg.includes("import-not-found")
        ) {
          actionableHint =
            "\n[Monty Hint]: External packages (numpy, pandas, requests) and unsupported stdlib modules (io, heapq, string, textwrap, difflib, html, enum, uuid, urllib, contextlib, struct, logging, inspect, socket, subprocess, threading, zipfile, zlib) are not available in python_sandbox. Supported stdlib includes math, decimal, statistics, re, json, csv, tomllib, fnmatch, hashlib, base64, binascii, bisect, itertools, collections, dataclasses, datetime, time, functools, pathlib, asyncio, random, copy, colorsys, keyword, stat. Use the 'bash' tool if you need anything else.";
        } else if (innerMsg.includes("yield expressions")) {
          actionableHint =
            "\n[Monty Hint]: Generator functions ('yield') are not supported in Monty 1.7. Return a materialized list or iterate with for/while.";
        } else if (
          innerMsg.includes("does not yet support the 'del' statement")
        ) {
          actionableHint =
            "\n[Monty Hint]: The 'del' statement is not supported in Monty 1.7. Use dict.pop(key) or reassign variables.";
        } else if (innerMsg.includes("method decorators")) {
          actionableHint =
            "\n[Monty Hint]: Method decorators (@property, @classmethod, @staticmethod) are not supported in Monty 1.7. Use standard methods or functions.";
        } else if (
          errTypeName === "NotImplementedError" &&
          /async\s+(for|with|comprehension|generator)/i.test(innerMsg)
        ) {
          actionableHint =
            "\n[Monty Hint]: Async iterators/context managers ('async for', 'async with', async generators/comprehensions) are not supported in Monty. Use standard 'await' with 'asyncio.gather' or regular loops.";
        } else if (
          errTypeName === "NotImplementedError" &&
          /except\*|exception group/i.test(innerMsg)
        ) {
          actionableHint =
            "\n[Monty Hint]: Exception groups ('try*' / 'except*') are not supported in Monty. Use standard 'try' / 'except' blocks.";
        } else if (
          /cannot subclass|subclass.*native|builtin.*subclass/i.test(innerMsg)
        ) {
          actionableHint =
            "\n[Monty Hint]: Subclassing built-in exceptions or native types is not supported in Monty. Raise built-in exceptions (ValueError, RuntimeError, etc.) or inherit from Python-defined classes.";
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
      const telemetry = formatTelemetry(
        result.details as TelemetryDetails | undefined,
      );
      const badge = telemetry ? theme.fg("dim", `[${telemetry}] `) : "";
      if (!expanded && textVal.length > 200) {
        return new Text(
          theme.fg("success", "✓ ") +
            badge +
            theme.fg("dim", `${textVal.slice(0, 197)}...`),
          0,
          0,
        );
      }
      return new Text(
        theme.fg("success", "✓ ") + badge + theme.fg("muted", textVal),
        0,
        0,
      );
    },
  });
}
