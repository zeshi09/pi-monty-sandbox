import {
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_MAX_BRIDGE_CONCURRENCY = 8;
export const DEFAULT_MAX_BRIDGE_CALLS = 100;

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

/** Безопасное извлечение сообщения из unknown-ошибки. */
export function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  try {
    return String(err);
  } catch {
    return "<unserializable error>";
  }
}

/**
 * Сопоставляет JS/Node-ошибку host-тула с именем встроенного Python-исключения,
 * чтобы песочница могла ловить её через `except FileNotFoundError:` и т.д.
 */
export function mapHostErrorToPythonName(err: unknown): string | undefined {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code.toUpperCase() : "";
  const msg = getErrorMessage(err ?? "");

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

/** Срез pi-тула, на который опирается мост. */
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

/** Простой семафор для ограничения конкурентности параллельных вызовов bridge. */
class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export interface BridgeLimiter {
  semaphore: Semaphore;
  callCount: number;
  maxCalls: number;
  nextCallSeq: number;
}

export function createBridgeLimiter(
  maxConcurrency = DEFAULT_MAX_BRIDGE_CONCURRENCY,
  maxCalls = DEFAULT_MAX_BRIDGE_CALLS,
): BridgeLimiter {
  return {
    semaphore: new Semaphore(maxConcurrency),
    callCount: 0,
    maxCalls,
    nextCallSeq: 0,
  };
}

function isPlainKwargsObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== "object") return false;
  // Python dict как позиционный аргумент приходит как JS Map — это не kwargs
  if (val instanceof Map) return false;
  // Monty 1.7+ отдаёт kwargs как объект с null-прототипом (Object.create(null)),
  // поэтому проверяем прототип, а не `constructor === Object`
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  // Маркеры типов Monty (Decimal, Complex, DateTime и т.д.) — позиционные значения, не kwargs
  if (Object.hasOwn(val, "__monty_type__")) return false;
  return true;
}

export interface WrapPiToolOptions {
  signal?: AbortSignal;
  onCall?: BridgeLogFn;
  onResultBytes?: BridgeBytesFn;
  limiter?: BridgeLimiter;
}

/**
 * Оборачивает pi-тул в host-функцию для `externalLookup` monty.
 *
 * Конвенция вызова monty:
 * - positional-аргументы приходят по порядку;
 * - kwargs приходят ПОСЛЕДНИМ аргументом как plain-object (без `__monty_type__`);
 * - Python-дик как позиционный аргумент приходит как JS Map.
 */
export function wrapPiTool(
  tool: BridgeTool,
  options: WrapPiToolOptions = {},
): (...args: unknown[]) => Promise<string> {
  const positional = Object.keys(tool.parameters.properties ?? {});
  const allowedKeys = new Set(positional);
  const requiredKeys = new Set(tool.parameters.required ?? []);
  const limiter = options.limiter ?? createBridgeLimiter();

  return async (...args: unknown[]): Promise<string> => {
    if (options.signal?.aborted) {
      const err = new Error(`${tool.name}() aborted`);
      err.name = "RuntimeError";
      throw err;
    }

    let positionalArgs = args;
    let kwargs: Record<string, unknown> = Object.create(null);
    if (args.length > 0 && isPlainKwargsObject(args[args.length - 1])) {
      positionalArgs = args.slice(0, -1);
      kwargs = args[args.length - 1] as Record<string, unknown>;
    }

    const input: Record<string, unknown> = Object.create(null);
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
      if (allowedKeys.size > 0 && !allowedKeys.has(k)) {
        const err = new Error(
          `${tool.name}() got an unexpected keyword argument '${k}'`,
        );
        err.name = "TypeError";
        throw err;
      }
      if (Object.hasOwn(input, k)) {
        const err = new Error(
          `${tool.name}() got multiple values for argument '${k}'`,
        );
        err.name = "TypeError";
        throw err;
      }
      // В Python `None` для необязательных аргументов (e.g. `limit=None`) — это «не задано»
      if ((v === null || v === undefined) && !requiredKeys.has(k)) {
        continue;
      }
      input[k] = v;
    }

    if (limiter.callCount >= limiter.maxCalls) {
      const err = new Error(
        `Bridge call limit exceeded (max ${limiter.maxCalls} calls per snippet)`,
      );
      err.name = "RuntimeError";
      throw err;
    }
    limiter.callCount++;
    const callSeq = ++limiter.nextCallSeq;

    if (options.onCall) {
      options.onCall(describeBridgeCall(tool.name, positionalArgs, kwargs));
    }

    await limiter.semaphore.acquire();
    try {
      if (options.signal?.aborted) {
        const err = new Error(`${tool.name}() aborted`);
        err.name = "RuntimeError";
        throw err;
      }
      let result;
      try {
        result = await tool.execute(
          `bridge-${tool.name}-${callSeq}`,
          { ...input },
          options.signal,
        );
      } catch (e) {
        const raw = getErrorMessage(e);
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
    } finally {
      limiter.semaphore.release();
    }
  };
}

/** Мост read-only тулов pi: read/grep/find/ls как Python-функции с общим лимитером. */
export function createBridgeTools(
  cwd: string,
  options: Omit<WrapPiToolOptions, "limiter"> & {
    maxConcurrency?: number;
    maxCalls?: number;
  } = {},
): Record<string, (...args: unknown[]) => Promise<string>> {
  const limiter = createBridgeLimiter(
    options.maxConcurrency ?? DEFAULT_MAX_BRIDGE_CONCURRENCY,
    options.maxCalls ?? DEFAULT_MAX_BRIDGE_CALLS,
  );
  const factories = [
    createReadTool,
    createGrepTool,
    createFindTool,
    createLsTool,
  ];
  const lookup: Record<string, (...args: unknown[]) => Promise<string>> = {};
  for (const factory of factories) {
    // SAFETY: factory возвращает AgentTool, чья сигнатура (name/description/parameters/execute)
    // является надмножеством BridgeTool; built-in read-only тулы pi гарантированно ей соответствуют.
    const tool = factory(cwd) as unknown as BridgeTool;
    lookup[tool.name] = wrapPiTool(tool, { ...options, limiter });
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
export function buildTypeCheckStubs(opts: { bridge: boolean }): string {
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
