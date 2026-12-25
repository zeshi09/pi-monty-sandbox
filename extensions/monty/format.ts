import { formatSize } from "@earendil-works/pi-coding-agent";

const MAX_FORMAT_DEPTH = 16;
const MAX_FORMAT_CHARS = 64 * 1024;
const MAX_BYTES_PREVIEW = 4096;

interface FormatBudget {
  remaining: number;
}

interface MontyTuple extends Array<unknown> {
  __tuple__?: boolean;
}

interface MontyObjectLike {
  __monty_type__?: unknown;
  real?: number;
  imag?: number;
  value?: unknown;
  year?: number;
  month?: number;
  day?: number;
  hour?: number;
  minute?: number;
  second?: number;
  microsecond?: number;
  offsetSeconds?: number;
  timezoneName?: string;
  days?: number;
  seconds?: number;
  microseconds?: number;
  name?: string;
  excType?: string;
  message?: string;
  classType?: { name?: string };
  path?: string;
  mode?: string;
  isDataclass?: boolean;
  attributes?: Record<string, unknown>;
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

function consume(str: string, budget: FormatBudget): string {
  if (budget.remaining <= 0) {
    return "";
  }
  if (str.length <= budget.remaining) {
    budget.remaining -= str.length;
    return str;
  }
  const slice = str.slice(0, budget.remaining);
  budget.remaining = 0;
  return `${slice}…`;
}

function safeStringifyFallback(val: unknown, budget: FormatBudget): string {
  try {
    const json = JSON.stringify(val);
    if (json !== undefined) return consume(json, budget);
  } catch {
    // Fallback below (e.g., BigInt or circular property)
  }
  try {
    return consume(String(val), budget);
  } catch {
    // Null-prototype objects (Object.create(null)) throw on String(val)
    return consume("<object>", budget);
  }
}

function formatValue(
  val: unknown,
  seen: WeakSet<object>,
  depth: number,
  budget: FormatBudget,
): string {
  if (budget.remaining <= 0) {
    return "…";
  }
  if (val === undefined || val === null) {
    return depth === 0 ? "" : consume("None", budget);
  }
  if (typeof val === "boolean") return consume(val ? "True" : "False", budget);
  if (typeof val === "number" || typeof val === "bigint") {
    return consume(String(val), budget);
  }
  if (typeof val === "string") return consume(JSON.stringify(val), budget);

  if (val instanceof Uint8Array) {
    const previewBytes =
      val.length > MAX_BYTES_PREVIEW ? val.subarray(0, MAX_BYTES_PREVIEW) : val;
    const str = Buffer.from(previewBytes).toString("binary");
    const isAscii = /^[\x20-\x7E]*$/.test(str);
    if (!isAscii) {
      return consume(`<bytes len=${val.length}>`, budget);
    }
    const escaped = JSON.stringify(str);
    return val.length > MAX_BYTES_PREVIEW
      ? consume(`b${escaped}… <${val.length} bytes>`, budget)
      : consume(`b${escaped}`, budget);
  }

  if (typeof val === "object") {
    const obj = val as MontyObjectLike;

    if (depth >= MAX_FORMAT_DEPTH) {
      return consume(Array.isArray(val) ? "[...]" : "{...}", budget);
    }
    if (seen.has(obj)) {
      if (Array.isArray(val)) {
        const tupleLabel =
          (val as MontyTuple).__tuple__ === true ? "(...)" : "[...]";
        return consume(tupleLabel, budget);
      }
      if (val instanceof Set) return consume("set(...)", budget);
      return consume("{...}", budget);
    }

    if (val instanceof Set) {
      if (val.size === 0) return consume("set()", budget);
      seen.add(obj);
      budget.remaining -= 2; // {}
      const items: string[] = [];
      for (const entry of val) {
        if (budget.remaining <= 0) {
          items.push("…");
          break;
        }
        if (items.length > 0) budget.remaining -= 2; // ", "
        items.push(formatValue(entry, seen, depth + 1, budget));
      }
      seen.delete(obj);
      return `{${items.join(", ")}}`;
    }

    if (val instanceof Map) {
      seen.add(obj);
      budget.remaining -= 2; // {}
      const items: string[] = [];
      for (const [k, v] of val) {
        if (budget.remaining <= 0) {
          items.push("…");
          break;
        }
        if (items.length > 0) budget.remaining -= 2; // ", "
        budget.remaining -= 2; // ": "
        items.push(
          `${formatValue(k, seen, depth + 1, budget)}: ${formatValue(v, seen, depth + 1, budget)}`,
        );
      }
      seen.delete(obj);
      return `{${items.join(", ")}}`;
    }

    if (Array.isArray(val)) {
      const isTuple = (val as MontyTuple).__tuple__ === true;
      seen.add(obj);
      budget.remaining -= 2; // [] or ()
      const items: string[] = [];
      for (const entry of val) {
        if (budget.remaining <= 0) {
          items.push("…");
          break;
        }
        if (items.length > 0) budget.remaining -= 2; // ", "
        items.push(formatValue(entry, seen, depth + 1, budget));
      }
      seen.delete(obj);
      if (isTuple) {
        if (items.length === 1) return `(${items[0]},)`;
        return `(${items.join(", ")})`;
      }
      return `[${items.join(", ")}]`;
    }

    // Маркеры типов Monty ({ __monty_type__: ... }) — раньше generic-веток:
    // маркеры сами приходят plain-объектами и иначе провалятся в JSON.stringify.
    switch (obj.__monty_type__) {
      case "Complex": {
        const real = obj.real ?? 0;
        const imag = obj.imag ?? 0;
        if (real === 0) return consume(`${imag}j`, budget);
        return consume(`(${real}${imag >= 0 ? "+" : ""}${imag}j)`, budget);
      }
      case "Decimal":
        return consume(`Decimal('${obj.value ?? ""}')`, budget);
      case "Ellipsis":
        return consume("...", budget);
      case "NotImplemented":
        return consume("NotImplemented", budget);
      case "Date":
        return consume(
          `datetime.date(${obj.year}, ${obj.month}, ${obj.day})`,
          budget,
        );
      case "DateTime":
        return consume(
          `datetime.datetime(${obj.year}, ${obj.month}, ${obj.day}, ` +
            `${fmtClockTail(obj.hour ?? 0, obj.minute ?? 0, obj.second, obj.microsecond)}` +
            `${fmtTzInfo(obj.offsetSeconds, obj.timezoneName)})`,
          budget,
        );
      case "Time":
        return consume(
          `datetime.time(${fmtClockTail(obj.hour ?? 0, obj.minute ?? 0, obj.second, obj.microsecond)}` +
            `${fmtTzInfo(obj.offsetSeconds, obj.timezoneName)})`,
          budget,
        );
      case "TimeDelta": {
        const fields: Array<[string, number]> = [
          ["days", obj.days ?? 0],
          ["seconds", obj.seconds ?? 0],
          ["microseconds", obj.microseconds ?? 0],
        ];
        const shown = fields.filter(([, v]) => v !== 0);
        return consume(
          shown.length === 0
            ? "datetime.timedelta(0)"
            : `datetime.timedelta(${shown.map(([k, v]) => `${k}=${v}`).join(", ")})`,
          budget,
        );
      }
      case "TimeZone": {
        const off = obj.offsetSeconds ?? 0;
        if (off === 0 && !obj.name) {
          return consume("datetime.timezone.utc", budget);
        }
        const n = obj.name ? `, ${JSON.stringify(obj.name)}` : "";
        return consume(
          `datetime.timezone(timedelta(seconds=${off})${n})`,
          budget,
        );
      }
      case "Exception":
        return consume(
          `${obj.excType}(${JSON.stringify(obj.message ?? "")})`,
          budget,
        );
      case "Type":
        return consume(
          `<class '${obj.value ?? obj.classType?.name ?? "?"}'>`,
          budget,
        );
      case "BuiltinFunction":
        return consume(`<built-in function ${obj.value}>`, budget);
      case "FileHandle":
        return consume(`<file '${obj.path}' mode='${obj.mode}'>`, budget);
      case undefined:
        break; // не маркер — generic-ветки ниже (dataclass/классы/JSON)
      default:
        return consume(`<${String(obj.__monty_type__)}>`, budget);
    }

    if (obj.isDataclass && obj.name && obj.attributes) {
      seen.add(obj);
      const attrs = Object.entries(obj.attributes)
        .map(([k, v]) => `${k}=${formatValue(v, seen, depth + 1, budget)}`)
        .join(", ");
      seen.delete(obj);
      return `${obj.name}(${attrs})`;
    }
    if (obj.name && obj.attributes && obj.classType) {
      seen.add(obj);
      const attrs = Object.entries(obj.attributes)
        .map(([k, v]) => `${k}=${formatValue(v, seen, depth + 1, budget)}`)
        .join(", ");
      seen.delete(obj);
      return `<${obj.name}${attrs ? " " + attrs : ""}>`;
    }
    return safeStringifyFallback(val, budget);
  }
  return consume(String(val), budget);
}

/**
 * Безопасный сериализатор значений Python из Monty:
 * - верхнеуровневый null/undefined -> "" (вложенные -> "None");
 * - защита от циклов (WeakSet), глубины (16) и DAG-бомб (бюджет символов);
 * - превью Uint8Array до 4 KB с экранированием кавычек.
 */
export function formatResult(val: unknown): string {
  const budget: FormatBudget = { remaining: MAX_FORMAT_CHARS };
  return formatValue(val, new WeakSet<object>(), 0, budget);
}

export interface TelemetryDetails {
  durationMs?: number;
  bridgeCalls?: number;
  bridgeOutputBytes?: number;
}

/** Компактная строка телеметрии для TUI: "4ms" или "18ms · 3 bridge · 12.0KB". */
export function formatTelemetry(details?: TelemetryDetails): string {
  if (!details || details.durationMs === undefined) return "";
  const parts = [`${details.durationMs}ms`];
  if (details.bridgeCalls && details.bridgeCalls > 0) {
    parts.push(`${details.bridgeCalls} bridge`);
    if (
      details.bridgeOutputBytes !== undefined &&
      details.bridgeOutputBytes > 0
    ) {
      parts.push(formatSize(details.bridgeOutputBytes));
    }
  }
  return parts.join(" · ");
}
