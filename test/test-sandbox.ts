import { existsSync } from "node:fs";
import montySandboxExtension, {
  formatResult,
  formatTelemetry,
  wrapPiTool,
  describeBridgeCall,
  envFlag,
  parseMountMode,
  mapHostErrorToPythonName,
  type BridgeTool,
} from "../extensions/monty-sandbox.ts";
import { createBridgeLimiter } from "../extensions/monty/bridge.ts";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

// Mock ExtensionAPI
let registeredTool: ToolDefinition | null = null;
let shutdownHandler: (() => Promise<void>) | null = null;
const registeredCommands = new Map<string, any>();

const mockPi: ExtensionAPI = {
  registerTool(def: any) {
    registeredTool = def;
  },
  registerCommand(name: string, opts: any) {
    registeredCommands.set(name, opts);
  },
  on(event: string, handler: any) {
    if (event === "session_shutdown") {
      shutdownHandler = handler;
    }
  },
} as unknown as ExtensionAPI;

const notifications: Array<{ msg: string; type: string }> = [];
const mockContext: any = {
  cwd: process.cwd(),
  ui: {
    notify(msg: string, type: string) {
      notifications.push({ msg, type });
    },
  },
};

function getText(res: any): string {
  const content = res.content?.[0] as
    | { type: string; text?: string }
    | undefined;
  return content?.text || "";
}

async function runTests() {
  console.log("=== 1. Testing formatResult Unit Tests ===");
  if (formatResult(undefined) !== "")
    throw new Error("formatResult(undefined) failed");
  if (formatResult(null) !== "") throw new Error("formatResult(null) failed");
  if (formatResult(true) !== "True")
    throw new Error("formatResult(true) failed");
  if (formatResult(false) !== "False")
    throw new Error("formatResult(false) failed");
  if (formatResult(42) !== "42") throw new Error("formatResult(42) failed");
  if (formatResult("") !== '""') throw new Error("formatResult('') failed");
  if (formatResult(new Set([1, 2])) !== "{1, 2}")
    throw new Error("formatResult(Set) failed");
  if (formatResult(new Set()) !== "set()")
    throw new Error("formatResult(empty Set) failed");
  // Nested None, cycles, DAG budget, bytes escaping & preview cap
  if (formatResult([1, null, 2]) !== "[1, None, 2]")
    throw new Error(`nested None in list failed: ${formatResult([1, null, 2])}`);
  if (formatResult(new Map([["a", null]])) !== '{"a": None}')
    throw new Error(`nested None in Map failed: ${formatResult(new Map([["a", null]]))}`);
  const cyc: unknown[] = [];
  cyc.push(cyc);
  if (formatResult(cyc) !== "[[...]]")
    throw new Error(`circular list failed: ${formatResult(cyc)}`);
  let dag: unknown[] = ["leaf"];
  for (let i = 0; i < 14; i++) dag = [dag, dag];
  const dagOut = formatResult(dag);
  if (dagOut.length > 70_000)
    throw new Error(`DAG budget exceeded: ${dagOut.length}`);
  const quotedBytes = Buffer.from('a"b\\c', "binary");
  if (formatResult(quotedBytes) !== 'b"a\\"b\\\\c"')
    throw new Error(`bytes quote escaping failed: ${formatResult(quotedBytes)}`);
  const bigBytes = Buffer.alloc(10_000, 65); // 'A' * 10000
  const bigBytesOut = formatResult(bigBytes);
  if (!bigBytesOut.includes("<10000 bytes>"))
    throw new Error(`big bytes preview cap failed: ${bigBytesOut.slice(0, 80)}`);
  // Null-prototype object with BigInt (JSON.stringify throws AND String(val) throws)
  const nullProtoBigInt = Object.assign(Object.create(null), { big: 1n });
  if (formatResult(nullProtoBigInt) !== "<object>")
    throw new Error(`null-proto BigInt fallback failed: ${formatResult(nullProtoBigInt)}`);
  // Monty 1.1.0 type markers
  const marker = (t: string, extra: Record<string, unknown> = {}) => ({
    __monty_type__: t,
    ...extra,
  });
  const markerCases: Array<[unknown, string]> = [
    [marker("Complex", { real: 1, imag: 2 }), "(1+2j)"],
    [marker("Complex", { real: 0, imag: 5 }), "5j"],
    [marker("Complex", { real: 0, imag: -5 }), "-5j"],
    [marker("Complex", { real: 5, imag: 0 }), "(5+0j)"],
    [marker("Decimal", { value: "1.20" }), "Decimal('1.20')"],
    [marker("Decimal", { value: "NaN" }), "Decimal('NaN')"],
    [marker("Ellipsis"), "..."],
    [marker("NotImplemented"), "NotImplemented"],
    [
      marker("Date", { year: 2026, month: 10, day: 9 }),
      "datetime.date(2026, 10, 9)",
    ],
    [
      marker("DateTime", {
        year: 2026,
        month: 10,
        day: 9,
        hour: 12,
        minute: 30,
        second: 45,
        microsecond: 0,
      }),
      "datetime.datetime(2026, 10, 9, 12, 30, 45)",
    ],
    [
      marker("DateTime", {
        year: 2026,
        month: 10,
        day: 9,
        hour: 12,
        minute: 30,
        second: 45,
        microsecond: 123456,
        offsetSeconds: 0,
      }),
      "datetime.datetime(2026, 10, 9, 12, 30, 45, 123456, tzinfo=timezone.utc)",
    ],
    [marker("Time", { hour: 12, minute: 30 }), "datetime.time(12, 30)"],
    [
      marker("TimeDelta", { days: 0, seconds: 0, microseconds: 0 }),
      "datetime.timedelta(0)",
    ],
    [
      marker("TimeDelta", { days: 0, seconds: 5, microseconds: 0 }),
      "datetime.timedelta(seconds=5)",
    ],
    [
      marker("TimeDelta", { days: 1, seconds: 0, microseconds: 3 }),
      "datetime.timedelta(days=1, microseconds=3)",
    ],
    [marker("TimeZone", { offsetSeconds: 0 }), "datetime.timezone.utc"],
    [
      marker("TimeZone", { offsetSeconds: 3600, name: "CET" }),
      'datetime.timezone(timedelta(seconds=3600), "CET")',
    ],
    [
      marker("Exception", { excType: "ValueError", message: "boom" }),
      'ValueError("boom")',
    ],
    [marker("Type", { value: "int" }), "<class 'int'>"],
    [marker("Type", { classType: { name: "Point" } }), "<class 'Point'>"],
    [marker("BuiltinFunction", { value: "len" }), "<built-in function len>"],
    [
      marker("FileHandle", { path: "/a.txt", mode: "r" }),
      "<file '/a.txt' mode='r'>",
    ],
    [marker("FutureKind"), "<FutureKind>"],
  ];
  for (const [input, expected] of markerCases) {
    const actual = formatResult(input);
    if (actual !== expected) {
      throw new Error(
        `formatResult marker failed: expected ${expected}, got ${actual}`,
      );
    }
  }
  console.log("✓ formatResult unit tests passed.");

  // formatTelemetry unit tests
  if (formatTelemetry(undefined) !== "")
    throw new Error("formatTelemetry(undefined) failed");
  if (formatTelemetry({ durationMs: 3 }) !== "3ms")
    throw new Error("formatTelemetry(durationMs) failed");
  if (
    formatTelemetry({ durationMs: 18, bridgeCalls: 2, bridgeOutputBytes: 512 }) !==
    "18ms · 2 bridge · 512B"
  ) {
    throw new Error("formatTelemetry(bytes) failed");
  }
  if (
    formatTelemetry({ durationMs: 25, bridgeCalls: 4, bridgeOutputBytes: 4096 }) !==
    "25ms · 4 bridge · 4.0KB"
  ) {
    throw new Error(
      `formatTelemetry(KB) failed: ${formatTelemetry({ durationMs: 25, bridgeCalls: 4, bridgeOutputBytes: 4096 })}`,
    );
  }
  console.log("✓ formatTelemetry unit tests passed.");

  console.log("\n=== 2. Initializing Extension ===");
  montySandboxExtension(mockPi);

  if (!registeredTool) {
    throw new Error("Tool was not registered!");
  }
  console.log(
    `✓ Tool registered: ${registeredTool.name} (${registeredTool.label})`,
  );

  console.log("\n=== 3. Testing Basic Execution & Print Output ===");
  const res1 = await registeredTool.execute(
    "call-1",
    { code: 'print("Hello from Pydantic Monty!")\n1 + 1' },
    undefined,
    undefined,
    mockContext,
  );
  const text1 = getText(res1);
  console.log("Result 1:\n", text1);
  if (!text1.includes("Hello from Pydantic Monty!")) {
    throw new Error("print output missing!");
  }
  if (!text1.includes("--> 2")) {
    throw new Error("expression result missing!");
  }
  console.log("✓ Basic execution and stdout passed.");

  console.log(
    "\n=== 4. Testing Complex Type Serialization (Critical Fix 1) ===",
  );
  // Test Dict
  const resDict = await registeredTool.execute(
    "call-dict",
    { code: '{"a": 1, "b": [2, 3]}' },
    undefined,
    undefined,
    mockContext,
  );
  const textDict = getText(resDict);
  console.log("Result dict:", textDict);
  if (textDict === "{}" || !textDict.includes('"a": 1')) {
    throw new Error(`Dict was serialized as empty or corrupted: ${textDict}`);
  }

  // Test Set
  const resSet = await registeredTool.execute(
    "call-set",
    { code: "{1, 2, 3}" },
    undefined,
    undefined,
    mockContext,
  );
  const textSet = getText(resSet);
  console.log("Result set:", textSet);
  if (textSet === "{}" || !textSet.includes("1, 2, 3")) {
    throw new Error(`Set was serialized as empty or corrupted: ${textSet}`);
  }

  // Test Tuple
  const resTuple = await registeredTool.execute(
    "call-tuple",
    { code: "(10, 20)" },
    undefined,
    undefined,
    mockContext,
  );
  const textTuple = getText(resTuple);
  console.log("Result tuple:", textTuple);
  if (!textTuple.includes("(10, 20)")) {
    throw new Error(`Tuple was not properly serialized: ${textTuple}`);
  }

  // Test Empty String
  const resEmptyStr = await registeredTool.execute(
    "call-empty-str",
    { code: '""' },
    undefined,
    undefined,
    mockContext,
  );
  const textEmptyStr = getText(resEmptyStr);
  console.log("Result empty string:", textEmptyStr);
  if (!textEmptyStr.includes('--> ""')) {
    throw new Error(`Empty string was masked as no output: ${textEmptyStr}`);
  }

  // Test Dataclass
  const resDataclass = await registeredTool.execute(
    "call-dataclass",
    {
      code: `from dataclasses import dataclass\n@dataclass\nclass Point:\n    x: int\n    y: int\nPoint(10, 20)`,
    },
    undefined,
    undefined,
    mockContext,
  );
  const textDataclass = getText(resDataclass);
  console.log("Result dataclass:", textDataclass);
  if (!textDataclass.includes("Point(x=10, y=20)")) {
    throw new Error(`Dataclass was not properly formatted: ${textDataclass}`);
  }
  console.log("✓ Complex type serialization passed.");

  console.log("\n=== 5. Testing REPL State Persistence Across Calls ===");
  await registeredTool.execute(
    "call-state-1",
    { code: "stateful_var = 12345" },
    undefined,
    undefined,
    mockContext,
  );
  const resState2 = await registeredTool.execute(
    "call-state-2",
    { code: "stateful_var * 2" },
    undefined,
    undefined,
    mockContext,
  );
  const textState2 = getText(resState2);
  console.log("Result state 2:", textState2);
  if (!textState2.includes("24690")) {
    throw new Error("REPL state persistence failed!");
  }
  console.log("✓ REPL state persistence passed.");

  console.log("\n=== 6. Testing Non-blocking Timeout (Critical Fix 2) ===");
  const timeoutStart = Date.now();
  try {
    await registeredTool.execute(
      "call-timeout",
      { code: "while True: pass", timeout_ms: 1000 },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("Infinite loop should have timed out!");
  } catch (err: any) {
    const elapsed = Date.now() - timeoutStart;
    console.log(`Timeout triggered in ${elapsed}ms:`, err.message);
    if (elapsed > 3000) {
      throw new Error(
        `Timeout took ${elapsed}ms! Should be ~1000ms, not blocking for 15s.`,
      );
    }
    if (!err.message.includes("timed out")) {
      throw new Error(`Unexpected error message: ${err.message}`);
    }
  }
  console.log("✓ Non-blocking timeout passed (finished in ~1s).");

  console.log("\n=== 7. Testing Session Recovery After Timeout ===");
  const resRecover = await registeredTool.execute(
    "call-recover",
    { code: "3 + 3" },
    undefined,
    undefined,
    mockContext,
  );
  const textRecover = getText(resRecover);
  console.log("Result recover:", textRecover);
  if (!textRecover.includes("--> 6")) {
    throw new Error("Session recovery after timeout failed!");
  }
  console.log("✓ Session recovery passed.");

  console.log("\n=== 8. Testing User AbortSignal (Esc) ===");
  const abortController = new AbortController();
  const abortStart = Date.now();
  setTimeout(() => abortController.abort(), 100);

  try {
    await registeredTool.execute(
      "call-abort",
      { code: "while True: pass", timeout_ms: 5000 },
      abortController.signal,
      undefined,
      mockContext,
    );
    throw new Error("Aborted snippet should have rejected!");
  } catch (err: any) {
    const elapsed = Date.now() - abortStart;
    console.log(`Abort triggered in ${elapsed}ms:`, err.message);
    if (elapsed > 2000) {
      throw new Error(`Abort took ${elapsed}ms! Should be immediate.`);
    }
  }
  console.log("✓ User AbortSignal cancellation passed.");

  // Pre-aborted signal must NOT kill an active REPL session
  await registeredTool.execute(
    "call-preabort-seed",
    { code: "alive_after_preabort = 777" },
    undefined,
    undefined,
    mockContext,
  );
  const preAborted = new AbortController();
  preAborted.abort();
  try {
    await registeredTool.execute(
      "call-preabort",
      { code: "alive_after_preabort" },
      preAborted.signal,
      undefined,
      mockContext,
    );
    throw new Error("Pre-aborted call should have rejected!");
  } catch (err: any) {
    if (!err.message.includes("aborted")) {
      throw new Error(`Unexpected pre-abort error: ${err.message}`);
    }
  }
  const resStillAlive = await registeredTool.execute(
    "call-preabort-verify",
    { code: "alive_after_preabort" },
    undefined,
    undefined,
    mockContext,
  );
  if (!getText(resStillAlive).includes("--> 777")) {
    throw new Error(`Pre-aborted signal killed live REPL session: ${getText(resStillAlive)}`);
  }
  console.log("✓ Pre-aborted signal preserved live REPL session.");

  console.log("\n=== 9. Testing Output Truncation & Stdout Flood Cap ===");
  const resTrunc = await registeredTool.execute(
    "call-trunc",
    { code: 'print("LINE " * 20000)' },
    undefined,
    undefined,
    mockContext,
  );
  const textTrunc = getText(resTrunc);
  console.log("Result trunc length:", textTrunc.length);
  if (!textTrunc.includes("[Output truncated")) {
    throw new Error("Output was not truncated!");
  }
  // Flood test: > 512KB of print chunks should stay capped and finish fast
  const floodStart = Date.now();
  const resFlood = await registeredTool.execute(
    "call-flood",
    { code: 'for _ in range(12000):\n    print("X" * 60)' },
    undefined,
    () => {},
    mockContext,
  );
  const floodMs = Date.now() - floodStart;
  if (floodMs > 5000 || !getText(resFlood).includes("[Output truncated")) {
    throw new Error(`Stdout flood test failed (${floodMs}ms)`);
  }
  console.log(`✓ Output truncation & stdout flood cap passed (${floodMs}ms).`);

  console.log("\n=== 10. Testing Monty Actionable Hints ===");
  try {
    await registeredTool.execute(
      "call-hint-1",
      { code: "import numpy" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("import numpy should fail!");
  } catch (err: any) {
    console.log("Import hint caught:", err.message);
    if (!err.message.includes("[Monty Hint]: External packages")) {
      throw new Error("Missing Monty hint for external package!");
    }
  }

  try {
    await registeredTool.execute(
      "call-hint-2",
      { code: "async def f(xs):\n    async for x in xs:\n        pass" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("async for should fail!");
  } catch (err: any) {
    console.log("Async-for hint caught:", err.message);
    if (!err.message.includes("[Monty Hint]: Async iterators")) {
      throw new Error(`Missing Monty hint for async for: ${err.message}`);
    }
  }
  try {
    await registeredTool.execute(
      "call-hint-3",
      { code: "import uuid" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("import uuid should fail!");
  } catch (err: any) {
    console.log("Import hint caught:", err.message);
    if (!err.message.includes("Supported stdlib includes math, decimal")) {
      throw new Error(`Missing Monty hint for unsupported stdlib module: ${err.message}`);
    }
  }
  try {
    await registeredTool.execute(
      "call-hint-4",
      { code: '"x" in globals()' },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("globals() should fail!");
  } catch (err: any) {
    if (!err.message.includes("Use locals()")) {
      throw new Error(`Missing Monty hint for globals(): ${err.message}`);
    }
  }
  try {
    await registeredTool.execute(
      "call-hint-5",
      { code: "from decimal import Decimal\nimport statistics\nstatistics.median([Decimal('1.0')])" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("statistics.median(Decimal) should fail!");
  } catch (err: any) {
    if (!err.message.includes("expect float rather than Decimal")) {
      throw new Error(`Missing Monty hint for Decimal/statistics: ${err.message}`);
    }
  }
  try {
    await registeredTool.execute(
      "call-hint-6",
      { code: "nonexistent_var_xyz" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("unresolved-reference should fail!");
  } catch (err: any) {
    if (!err.message.includes("'name' in locals()")) {
      throw new Error(`Missing Monty hint for unresolved-reference: ${err.message}`);
    }
  }
  console.log("✓ Monty actionable hints passed.");

  console.log("\n=== 11. Testing /pyreset, /pysnap & /pyrestore Commands ===");
  const pyresetCmd = registeredCommands.get("pyreset");
  const pysnapCmd = registeredCommands.get("pysnap");
  const pyrestoreCmd = registeredCommands.get("pyrestore");
  if (!pyresetCmd || !pysnapCmd || !pyrestoreCmd) {
    throw new Error("Missing expected slash commands (pyreset/pysnap/pyrestore)");
  }
  const pyresetHandler = pyresetCmd.handler;
  const pysnapHandler = pysnapCmd.handler;
  const pyrestoreHandler = pyrestoreCmd.handler;

  // Test `data` -> `DATA` input injection + telemetry durationMs
  const resData = await registeredTool.execute(
    "call-data-input",
    {
      data: { items: [{ price: 10 }, { price: 25 }], raw: 'quote "here"\nline2' },
      code: 'total = sum(x["price"] for x in DATA["items"])\n(total, "line2" in DATA["raw"])',
    },
    undefined,
    undefined,
    mockContext,
  );
  if (!getText(resData).includes("--> (35, True)")) {
    throw new Error(`data input injection failed: ${getText(resData)}`);
  }
  const detailsData = resData.details as any;
  if (typeof detailsData?.durationMs !== "number" || detailsData.durationMs < 0) {
    throw new Error(`durationMs telemetry missing: ${JSON.stringify(detailsData)}`);
  }
  console.log(`✓ data -> DATA injection & telemetry (${detailsData.durationMs}ms) passed.`);

  // Snapshot -> check completions -> mutate -> restore -> verify rollback
  await pysnapHandler("chk1", mockContext);
  const completions = pyrestoreCmd.getArgumentCompletions?.("chk");
  if (!completions || completions[0]?.value !== "chk1") {
    throw new Error(`/pyrestore getArgumentCompletions failed: ${JSON.stringify(completions)}`);
  }
  await registeredTool.execute(
    "call-snap-mutate",
    { code: "total = 999\nafter_snap = True" },
    undefined,
    undefined,
    mockContext,
  );
  await pyrestoreHandler("chk1", mockContext);
  const resRestored = await registeredTool.execute(
    "call-snap-check",
    { code: "total" },
    undefined,
    undefined,
    mockContext,
  );
  if (!getText(resRestored).includes("--> 35")) {
    throw new Error(`snapshot restore failed: ${getText(resRestored)}`);
  }
  // Confirm post-snapshot variable is gone (both runtime & ty typecheck state rolled back)
  try {
    await registeredTool.execute(
      "call-snap-check-gone",
      { code: "after_snap" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("after_snap should not exist after /pyrestore!");
  } catch (err: any) {
    if (
      !err.message.includes("unresolved-reference") &&
      !err.message.includes("NameError")
    ) {
      throw new Error(`unexpected error for rolled-back var: ${err.message}`);
    }
  }

  // Missing snapshot should notify warning without throwing
  const notifCountBefore = notifications.length;
  await pyrestoreHandler("does-not-exist", mockContext);
  if (
    notifications.length <= notifCountBefore ||
    notifications[notifications.length - 1].type !== "warning"
  ) {
    throw new Error("missing snapshot did not emit warning notification");
  }
  console.log("✓ /pysnap & /pyrestore rollback passed.");

  await pyresetHandler("", mockContext);
  console.log("✓ /pyreset command passed.");

  console.log(
    "\n=== 12. Testing stdlib random/time/copy + complex/asyncio (Monty 1.1.0) ===",
  );

  // 12a. random: детерминизм между свежими сессиями (без хардкода чисел MT19937)
  const randSnippet =
    "import random\nrandom.seed(42)\n[random.randint(1, 100) for _ in range(3)]";
  const resRand1 = await registeredTool.execute(
    "call-rand-1",
    { code: randSnippet, reset_session: true },
    undefined,
    undefined,
    mockContext,
  );
  const resRand2 = await registeredTool.execute(
    "call-rand-2",
    { code: randSnippet, reset_session: true },
    undefined,
    undefined,
    mockContext,
  );
  const textRand1 = getText(resRand1);
  const textRand2 = getText(resRand2);
  console.log("Result random:", textRand1);
  const randMatch = textRand1.match(/--> \[(\d+), (\d+), (\d+)\]/);
  if (!randMatch) throw new Error(`random list format failed: ${textRand1}`);
  for (let i = 1; i <= 3; i++) {
    const v = Number(randMatch[i]);
    if (v < 1 || v > 100) throw new Error(`random out of range: ${v}`);
  }
  if (textRand1 !== textRand2) {
    throw new Error(`random not deterministic: ${textRand1} vs ${textRand2}`);
  }
  console.log("✓ random determinism passed.");

  // 12b. random: re-seed внутри сессии
  const resReseed = await registeredTool.execute(
    "call-rand-reseed",
    {
      code:
        "import random\nrandom.seed(7)\na = [random.random() for _ in range(3)]\n" +
        "random.seed(7)\nb = [random.random() for _ in range(3)]\na == b",
    },
    undefined,
    undefined,
    mockContext,
  );
  const textReseed = getText(resReseed);
  if (!textReseed.includes("--> True")) {
    throw new Error(`random re-seed failed: ${textReseed}`);
  }
  console.log("✓ random re-seed passed.");

  // 12c. time: часы, сон, strftime/strptime
  const resTime = await registeredTool.execute(
    "call-time",
    {
      code:
        "import time\n" +
        "t = time.time()\nm = time.monotonic()\ntime.sleep(0.01)\n" +
        '(t > 0, m > 0, time.strftime("%H:%M:%S", time.strptime("12:30:45", "%H:%M:%S")) == "12:30:45")',
    },
    undefined,
    undefined,
    mockContext,
  );
  const textTime = getText(resTime);
  console.log("Result time:", textTime);
  if (!textTime.includes("(True, True, True)")) {
    throw new Error(`time module failed: ${textTime}`);
  }
  console.log("✓ time module passed.");

  // 12d. copy: deepcopy-изоляция
  const resCopy = await registeredTool.execute(
    "call-copy",
    {
      code: "import copy\nmatrix = [[1, 2], [3, 4]]\nclone = copy.deepcopy(matrix)\nclone[1][0] = 99\nmatrix[1][0] == 3",
    },
    undefined,
    undefined,
    mockContext,
  );
  const textCopy = getText(resCopy);
  if (!textCopy.includes("--> True")) {
    throw new Error(`copy.deepcopy failed: ${textCopy}`);
  }
  console.log("✓ copy.deepcopy passed.");

  // 12e. complex + Ellipsis repr
  const resComplex = await registeredTool.execute(
    "call-complex",
    { code: "1 + 2j" },
    undefined,
    undefined,
    mockContext,
  );
  const textComplex = getText(resComplex);
  console.log("Result complex:", textComplex);
  if (!textComplex.includes("--> (1+2j)")) {
    throw new Error(`complex repr failed: ${textComplex}`);
  }
  const resEllipsis = await registeredTool.execute(
    "call-ellipsis",
    { code: "..." },
    undefined,
    undefined,
    mockContext,
  );
  const textEllipsis = getText(resEllipsis);
  if (!textEllipsis.includes("--> ...")) {
    throw new Error(`Ellipsis repr failed: ${textEllipsis}`);
  }
  console.log("✓ complex/Ellipsis repr passed.");

  // 12f. asyncio.sleep
  const resAsync = await registeredTool.execute(
    "call-async-sleep",
    {
      code:
        "import asyncio\n" +
        'async def main():\n    await asyncio.sleep(0.01)\n    return "slept"\n' +
        "asyncio.run(main())",
    },
    undefined,
    undefined,
    mockContext,
  );
  const textAsync = getText(resAsync);
  console.log("Result asyncio:", textAsync);
  if (!textAsync.includes('--> "slept"')) {
    throw new Error(`asyncio.sleep failed: ${textAsync}`);
  }
  console.log("✓ asyncio.sleep passed.");

  // 12g. Monty 1.7 stdlib: decimal, csv, hashlib, bisect, statistics, tomllib, fnmatch
  const resStdlib17 = await registeredTool.execute(
    "call-stdlib-17",
    {
      code:
        "import bisect, csv, fnmatch, hashlib, statistics, tomllib\n" +
        "from decimal import Decimal\n" +
        'rows = list(csv.reader(["a,b", "1,2", "3,4"]))\n' +
        'h = hashlib.sha256(b"monty").hexdigest()[:8]\n' +
        "pos = bisect.bisect_left([1, 3, 5, 9], 5)\n" +
        "med = statistics.median([1, 3, 5])\n" +
        'cfg = tomllib.loads(\'name = "pi"\\nver = 4\')\n' +
        'matched = fnmatch.fnmatch("sandbox.ts", "*.ts")\n' +
        'assert len(rows) == 3 and len(h) == 8 and pos == 2 and med == 3 and cfg["ver"] == 4 and matched\n' +
        'Decimal("1.20") + Decimal("0.05")',
    },
    undefined,
    undefined,
    mockContext,
  );
  const textStdlib17 = getText(resStdlib17);
  console.log("Result stdlib 1.7:", textStdlib17);
  if (!textStdlib17.includes("--> Decimal('1.25')")) {
    throw new Error(`Monty 1.7 stdlib/Decimal failed: ${textStdlib17}`);
  }
  console.log("✓ Monty 1.7 stdlib & Decimal passed.");

  // 12h. Monty 1.7 syntax: inheritance, match/case, with context manager, eval
  const resSyntax17 = await registeredTool.execute(
    "call-syntax-17",
    {
      code:
        "class Base:\n" +
        "    def __init__(self, v: int):\n" +
        "        self.v = v\n" +
        "    def double(self) -> int:\n" +
        "        return self.v * 2\n" +
        "class Child(Base):\n" +
        "    pass\n" +
        "class Box:\n" +
        "    def __init__(self):\n" +
        "        self.closed = False\n" +
        "    def __enter__(self):\n" +
        "        return self\n" +
        "    def __exit__(self, *args):\n" +
        "        self.closed = True\n" +
        "        return False\n" +
        "with Box() as b:\n" +
        "    pass\n" +
        "match Child(21).double():\n" +
        "    case 42:\n" +
        "        matched = True\n" +
        "    case _:\n" +
        "        matched = False\n" +
        '(eval("1 + 2"), b.closed, matched)',
    },
    undefined,
    undefined,
    mockContext,
  );
  const textSyntax17 = getText(resSyntax17);
  console.log("Result syntax 1.7:", textSyntax17);
  if (!textSyntax17.includes("(3, True, True)")) {
    throw new Error(`Monty 1.7 syntax failed: ${textSyntax17}`);
  }
  console.log("✓ Monty 1.7 syntax (inheritance/match/with/eval) passed.");

  console.log("\n=== 13. Testing Session Shutdown Cleanup ===");
  if (shutdownHandler) {
    await shutdownHandler();
    console.log("Session shutdown cleanup executed successfully.");
  }

  console.log(
    "\n=== 14. Testing Bridge Unit Tests (wrapPiTool / describeBridgeCall / envFlag) ===",
  );

  // envFlag
  const savedEnv = process.env.PI_MONTY_BRIDGE;
  process.env.PI_MONTY_BRIDGE = "1";
  if (!envFlag("PI_MONTY_BRIDGE")) throw new Error("envFlag true failed");
  process.env.PI_MONTY_BRIDGE = "0";
  if (envFlag("PI_MONTY_BRIDGE")) throw new Error("envFlag false failed");
  delete process.env.PI_MONTY_BRIDGE;
  if (envFlag("PI_MONTY_BRIDGE")) throw new Error("envFlag unset failed");
  if (savedEnv === undefined) {
    delete process.env.PI_MONTY_BRIDGE;
  } else {
    process.env.PI_MONTY_BRIDGE = savedEnv;
  }
  console.log("✓ envFlag passed.");

  // parseMountMode
  if (parseMountMode(undefined) !== null) throw new Error("parseMountMode(undefined) failed");
  if (parseMountMode("0") !== null) throw new Error("parseMountMode('0') failed");
  if (parseMountMode("read-write") !== null) throw new Error("parseMountMode('read-write') must be rejected");
  if (parseMountMode("1") !== "read-only") throw new Error("parseMountMode('1') failed");
  if (parseMountMode("ro") !== "read-only") throw new Error("parseMountMode('ro') failed");
  if (parseMountMode("read-only") !== "read-only") throw new Error("parseMountMode('read-only') failed");
  if (parseMountMode("overlay") !== "overlay") throw new Error("parseMountMode('overlay') failed");
  if (parseMountMode(" OVERLAY ") !== "overlay") throw new Error("parseMountMode(' OVERLAY ') failed");
  console.log("✓ parseMountMode passed.");

  // mapHostErrorToPythonName
  if (mapHostErrorToPythonName({ code: "ENOENT", message: "missing" }) !== "FileNotFoundError") {
    throw new Error("mapHostErrorToPythonName ENOENT failed");
  }
  if (mapHostErrorToPythonName(new Error("EACCES: permission denied")) !== "PermissionError") {
    throw new Error("mapHostErrorToPythonName EACCES failed");
  }
  if (mapHostErrorToPythonName(new Error("EISDIR: illegal operation")) !== "IsADirectoryError") {
    throw new Error("mapHostErrorToPythonName EISDIR failed");
  }
  console.log("✓ mapHostErrorToPythonName passed.");

  // describeBridgeCall
  const log1 = describeBridgeCall("grep", ["TODO"], { path: "src", limit: 5 });
  if (
    !log1.startsWith("[bridge] grep(") ||
    !log1.includes('"TODO"') ||
    !log1.includes("path=")
  ) {
    throw new Error(`describeBridgeCall failed: ${log1}`);
  }
  const long = describeBridgeCall("read", ["x".repeat(100)], {});
  if (long.length > "[bridge] read(".length + 63)
    throw new Error("describeBridgeCall truncation failed");
  console.log("✓ describeBridgeCall passed.");

  // wrapPiTool на фейковом туле
  const fakeTool: BridgeTool = {
    name: "fake_read",
    description: "fake",
    parameters: {
      properties: {
        path: { description: "p" },
        offset: { description: "o" },
        limit: { description: "l" },
      },
      required: ["path"],
    },
    execute: async (_id, params) => ({
      content: [
        {
          type: "text",
          text: `OK:${params.path}:${params.offset ?? "-"}:${params.limit ?? "-"}`,
        },
        { type: "image" as string },
      ],
    }),
  };

  // positional по схеме
  const calls: string[] = [];
  const w = wrapPiTool(fakeTool, { onCall: (l) => calls.push(l) });
  const r1 = await w("a.txt", 2, 3);
  if (r1 !== "OK:a.txt:2:3\n[image]")
    throw new Error(`wrapPiTool positional failed: ${r1}`);

  // kwargs последним объектом
  const r2 = await w("a.txt", { limit: 7 });
  if (!r2.includes("OK:a.txt:-:7"))
    throw new Error(`wrapPiTool kwargs failed: ${r2}`);

  // неизвестный kwarg -> TypeError
  try {
    await w("a.txt", { bogus: 1 });
    throw new Error("unknown kwarg should throw!");
  } catch (e: any) {
    if (e.name !== "TypeError" || !e.message.includes("unexpected keyword argument")) {
      throw new Error(`unknown kwarg validation failed: ${e.name}: ${e.message}`);
    }
  }

  // Monty type marker as positional arg must NOT be treated as kwargs
  const markerEcho: BridgeTool = {
    ...fakeTool,
    name: "marker_echo",
    execute: async (_id, params) => ({
      content: [{ type: "text", text: `val:${(params.path as any)?.__monty_type__}` }],
    }),
  };
  const rMarker = await wrapPiTool(markerEcho)({ __monty_type__: "Decimal", value: "1.5" });
  if (rMarker !== "val:Decimal") {
    throw new Error(`marker positional handling failed: ${rMarker}`);
  }

  // Concurrency semaphore & maxCalls limiter
  let active = 0;
  let peak = 0;
  const slowTool: BridgeTool = {
    ...fakeTool,
    name: "slow",
    execute: async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 25));
      active--;
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  const limited = wrapPiTool(slowTool, { limiter: createBridgeLimiter(2, 4) });
  await Promise.all([limited("1"), limited("2"), limited("3"), limited("4")]);
  if (peak > 2) throw new Error(`semaphore failed: peak concurrency was ${peak}`);
  try {
    await limited("5");
    throw new Error("maxCalls cap should throw!");
  } catch (e: any) {
    if (!e.message.includes("Bridge call limit exceeded")) {
      throw new Error(`maxCalls error mismatch: ${e.message}`);
    }
  }

  // Python-дик как позиционный аргумент приходит как JS Map — НЕ должен трактоваться как kwargs
  const m = new Map([["path", "m.txt"]]);
  const echo: BridgeTool = {
    ...fakeTool,
    name: "echo",
    execute: async (_id, params) => ({
      content: [
        { type: "text", text: `path_is_map:${params.path instanceof Map}` },
      ],
    }),
  };
  const r3 = await wrapPiTool(echo)(m);
  if (r3 !== "path_is_map:true")
    throw new Error(`Map positional handling failed: ${r3}`);

  // конфликт positional+kwargs -> TypeError
  try {
    await w("a.txt", { path: "b.txt" });
    throw new Error("kwargs conflict should throw!");
  } catch (e: any) {
    if (
      e.name !== "TypeError" ||
      !e.message.includes("got multiple values for argument 'path'")
    ) {
      throw new Error(`conflict detection failed: ${e.name}: ${e.message}`);
    }
  }

  // слишком много positional -> TypeError
  try {
    await w("a", 1, 2, 3);
    throw new Error("too many args should throw!");
  } catch (e: any) {
    if (e.name !== "TypeError" || !e.message.includes("takes at most"))
      throw new Error(`arity check failed: ${e.name}: ${e.message}`);
  }

  // host-ошибка -> обёрнутая ошибка (+ маппинг ENOENT -> FileNotFoundError)
  const errTool: BridgeTool = {
    ...fakeTool,
    name: "failing",
    execute: async () => {
      throw new Error("disk exploded");
    },
  };
  try {
    await wrapPiTool(errTool)("x");
    throw new Error("host error should throw!");
  } catch (e: any) {
    if (!e.message.includes("failing() failed: disk exploded")) {
      throw new Error(`error wrapping failed: ${e.message}`);
    }
  }
  const enoentTool: BridgeTool = {
    ...fakeTool,
    name: "missing_file",
    execute: async () => {
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory");
      err.code = "ENOENT";
      throw err;
    },
  };
  try {
    await wrapPiTool(enoentTool)("nope.txt");
    throw new Error("ENOENT error should throw!");
  } catch (e: any) {
    if (e.name !== "FileNotFoundError") {
      throw new Error(`ENOENT mapping failed: expected FileNotFoundError, got ${e.name}`);
    }
  }

  // onCall логирование
  // onCall логирование: логируются r1 и r2 (echo без onCall, ошибки — до логирования)
  if (calls.length !== 2)
    throw new Error(`onCall logged ${calls.length} calls, expected 2`);
  if (!calls[0].startsWith("[bridge] fake_read("))
    throw new Error(`onCall format failed: ${calls[0]}`);

  // kwargs из Monty 1.7+ приходят как объект с null-прототипом (Object.create(null),
  // constructor === undefined) — должен распознаваться как kwargs, а не positional
  const nullProtoKwargs: Record<string, unknown> = Object.assign(
    Object.create(null),
    { limit: 9 },
  );
  const r2b = await w("a.txt", nullProtoKwargs);
  if (!r2b.includes("OK:a.txt:-:9"))
    throw new Error(`wrapPiTool null-proto kwargs failed: ${r2b}`);

  // Python None (`null`) for optional kwargs is omitted instead of passing null
  const nullOptKwargs: Record<string, unknown> = Object.assign(
    Object.create(null),
    { offset: null, limit: 5 },
  );
  const r2c = await w("a.txt", nullOptKwargs);
  if (!r2c.includes("OK:a.txt:-:5"))
    throw new Error(`wrapPiTool optional null kwarg filtering failed: ${r2c}`);
  console.log("✓ wrapPiTool passed.");

  console.log(
    "\n=== 15. Testing Bridge E2E (real pi tools inside sandbox) ===",
  );
  // Второй инстанс расширения с включёнными флагами (флаги читаются при регистрации)
  process.env.PI_MONTY_BRIDGE = "1";
  process.env.PI_MONTY_MOUNT_WORKSPACE = "1";
  let registeredTool2: any = null;
  const shutdownHandlers2: Array<() => Promise<void>> = [];
  montySandboxExtension({
    registerTool: (def: any) => {
      registeredTool2 = def;
    },
    registerCommand: () => {},
    on: (event: string, handler: any) => {
      if (event === "session_shutdown") shutdownHandlers2.push(handler);
    },
  } as unknown as ExtensionAPI);
  delete process.env.PI_MONTY_BRIDGE;
  delete process.env.PI_MONTY_MOUNT_WORKSPACE;
  if (!registeredTool2) throw new Error("bridge tool not registered");
  const desc2: string = registeredTool2.description;
  if (!desc2.includes("BRIDGED READ-ONLY HOST TOOLS"))
    throw new Error("bridge docs missing from description");
  if (!desc2.includes("WORKSPACE MOUNT (READ-ONLY)"))
    throw new Error("mount docs missing from description");
  if (!desc2.includes("Persistent host filesystem edits"))
    throw new Error("description point 5 not adapted for bridge/mount");
  if (registeredTool2.promptGuidelines.length !== 7) {
    throw new Error(
      `expected 7 guidelines with bridge+mount on, got ${registeredTool2.promptGuidelines.length}`,
    );
  }
  console.log("✓ bridge+mount description/guidelines passed.");

  // Реальный параллельный asyncio.gather по бриджу (streamAsyncCalls) + агрегация
  const upd: any[] = [];
  const res = await registeredTool2.execute(
    "bridge-e2e-1",
    {
      code:
        "import asyncio\n" +
        'a, b = await asyncio.gather(grep("pyreset"), grep("MontyTyping"))\n' +
        "total = len(a.splitlines()) + len(b.splitlines())\n" +
        'print(f"matches: {total}")\n' +
        "total",
    },
    undefined,
    (u: any) => upd.push(u),
    mockContext,
  );
  const text2 = getText(res);
  console.log(text2.split("\n").slice(-4).join("\n"));
  if (!text2.includes("matches:")) throw new Error("bridge grep e2e failed");
  if (!res.details || res.details.bridgeCalls !== 2)
    throw new Error(`bridgeCalls expected 2, got ${res.details?.bridgeCalls}`);
  if (!res.details.bridgeOutputBytes || res.details.bridgeOutputBytes <= 0)
    throw new Error(`bridgeOutputBytes expected > 0, got ${res.details?.bridgeOutputBytes}`);
  if (typeof res.details.durationMs !== "number" || res.details.durationMs < 0)
    throw new Error(`durationMs missing in bridge details`);
  if (!upd.some((u) => String(getText(u)).includes("[bridge] grep("))) {
    throw new Error("[bridge] log lines missing from stream");
  }
  console.log("✓ bridge concurrent asyncio.gather e2e passed.");

  // Перехват типизированного FileNotFoundError из бриджа внутри Python
  const resBridgeErr = await registeredTool2.execute(
    "bridge-e2e-err",
    {
      code:
        "try:\n" +
        '    await read("__nonexistent_file_for_monty_test__.txt")\n' +
        '    outcome = "unexpected"\n' +
        "except FileNotFoundError:\n" +
        '    outcome = "caught_fnf"\n' +
        "outcome",
    },
    undefined,
    undefined,
    mockContext,
  );
  const textBridgeErr = getText(resBridgeErr);
  if (!textBridgeErr.includes('--> "caught_fnf"')) {
    throw new Error(`bridge FileNotFoundError catch failed: ${textBridgeErr}`);
  }
  console.log("✓ bridge typed FileNotFoundError catch passed.");

  // kwargs-вызовы бриджа: Monty 1.7+ передаёт kwargs как null-prototype объект,
  // а не как plain object — путь/лимит должны доехать до host-тула
  const resBridgeKwargs = await registeredTool2.execute(
    "bridge-e2e-kwargs",
    {
      code:
        'hits = await grep("function isPlainKwargsObject", path="extensions/monty/bridge.ts", literal=True)\n' +
        '"isPlainKwargsObject" in hits',
    },
    undefined,
    undefined,
    mockContext,
  );
  const textBridgeKwargs = getText(resBridgeKwargs);
  if (!textBridgeKwargs.includes("--> True")) {
    throw new Error(`bridge kwargs e2e failed: ${textBridgeKwargs}`);
  }
  console.log("✓ bridge kwargs e2e passed.");

  // Read-only маунт /workspace: контекстный менеджер with open(...) работает, запись запрещена
  const resMount = await registeredTool2.execute(
    "bridge-e2e-2",
    {
      code:
        'with open("/workspace/README.md") as f:\n    a = f.read()\n' +
        'print("read ok:", "pi-monty-sandbox" in a)\n' +
        'try:\n    open("/workspace/evil.txt", "w").write("no")\n    print("WRITE ALLOWED!")\nexcept OSError as e:\n    print("write denied:", type(e).__name__)',
    },
    undefined,
    undefined,
    mockContext,
  );
  const textM = getText(resMount);
  console.log(textM);
  if (!textM.includes("read ok: True"))
    throw new Error("/workspace read failed");
  if (!textM.includes("write denied:"))
    throw new Error("/workspace write not denied");
  console.log("✓ workspace mount e2e passed.");

  // Type-check со стабами: random/time + бридж в одном сниппете без typing-диагностик
  const resTyping = await registeredTool2.execute(
    "bridge-e2e-3",
    {
      code:
        "import random\nimport time\n" +
        'doc = await read("README.md")\n' +
        "random.seed(1)\n" +
        "(len(doc) > 0, random.randint(1, 10) >= 1)",
    },
    undefined,
    undefined,
    mockContext,
  );
  const textTyping = getText(resTyping);
  console.log(textTyping.split("\n").slice(-3).join("\n"));
  if (textTyping.includes("Python Typing Diagnostic")) {
    throw new Error(`typing diagnostics on stdlib+bridge: ${textTyping}`);
  }
  if (!textTyping.includes("(True, True)")) {
    throw new Error(`stdlib+bridge e2e failed: ${textTyping}`);
  }
  console.log("✓ stdlib+bridge typing e2e passed.");

  const shutdown2: Array<() => Promise<void>> = shutdownHandlers2;
  if (shutdown2.length > 0) await shutdown2[0]();
  console.log("✓ bridge shutdown cleanup passed.");

  console.log(
    "\n=== 16. Testing Overlay Workspace Mount E2E (PI_MONTY_MOUNT_WORKSPACE=overlay) ===",
  );
  process.env.PI_MONTY_MOUNT_WORKSPACE = "overlay";
  let registeredTool3: any = null;
  const shutdownHandlers3: Array<() => Promise<void>> = [];
  montySandboxExtension({
    registerTool: (def: any) => {
      registeredTool3 = def;
    },
    registerCommand: () => {},
    on: (event: string, handler: any) => {
      if (event === "session_shutdown") shutdownHandlers3.push(handler);
    },
  } as unknown as ExtensionAPI);
  delete process.env.PI_MONTY_MOUNT_WORKSPACE;
  if (!registeredTool3) throw new Error("overlay tool not registered");
  if (!registeredTool3.description.includes("WORKSPACE MOUNT (OVERLAY)")) {
    throw new Error("overlay mount docs missing from description");
  }

  const probeName = "__monty_overlay_probe__.txt";
  const resOverlayWrite = await registeredTool3.execute(
    "overlay-e2e-1",
    {
      code:
        `with open("/workspace/${probeName}", "w") as f:\n` +
        '    f.write("in-memory-only")\n' +
        `with open("/workspace/${probeName}") as f:\n` +
        "    content = f.read()\n" +
        "content",
    },
    undefined,
    undefined,
    mockContext,
  );
  const textOverlayWrite = getText(resOverlayWrite);
  if (!textOverlayWrite.includes('--> "in-memory-only"')) {
    throw new Error(`overlay write/read failed: ${textOverlayWrite}`);
  }
  if (existsSync(probeName)) {
    throw new Error("SECURITY VIOLATION: overlay write leaked to host disk!");
  }

  // После reset_session overlay сбрасывается
  const resOverlayReset = await registeredTool3.execute(
    "overlay-e2e-2",
    {
      reset_session: true,
      code:
        "from pathlib import Path\n" +
        `Path("/workspace/${probeName}").exists()`,
    },
    undefined,
    undefined,
    mockContext,
  );
  if (!getText(resOverlayReset).includes("--> False")) {
    throw new Error(`overlay did not reset on reset_session: ${getText(resOverlayReset)}`);
  }

  // После терминальной ошибки (таймаут) overlay также сбрасывается и LLM получает [Session reset]
  await registeredTool3.execute(
    "overlay-e2e-3",
    {
      code: `with open("/workspace/${probeName}", "w") as f:\n    f.write("before-timeout")`,
    },
    undefined,
    undefined,
    mockContext,
  );
  try {
    await registeredTool3.execute(
      "overlay-e2e-timeout",
      { code: "while True: pass", timeout_ms: 200 },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("overlay timeout should have failed!");
  } catch (err: any) {
    if (!err.message.includes("[Session reset]")) {
      throw new Error(`Missing [Session reset] notice on timeout: ${err.message}`);
    }
  }
  const resOverlayAfterTimeout = await registeredTool3.execute(
    "overlay-e2e-4",
    {
      code:
        "from pathlib import Path\n" +
        `Path("/workspace/${probeName}").exists()`,
    },
    undefined,
    undefined,
    mockContext,
  );
  if (!getText(resOverlayAfterTimeout).includes("--> False")) {
    throw new Error(`overlay did not reset after terminal error: ${getText(resOverlayAfterTimeout)}`);
  }

  // TUI renderCall & renderResult component reuse check
  const dummyTheme: any = {
    fg: (_c: string, s: string) => s,
    bold: (s: string) => s,
  };
  const rc1 = registeredTool3.renderCall({ code: "1 + 1" }, dummyTheme, {});
  const rc2 = registeredTool3.renderCall({ code: "2 + 2" }, dummyTheme, { lastComponent: rc1 });
  if (rc1 !== rc2) throw new Error("renderCall did not reuse lastComponent");
  const rr1 = registeredTool3.renderResult(
    { content: [{ type: "text", text: "ok" }], details: { durationMs: 2 } },
    { expanded: false, isPartial: false },
    dummyTheme,
    { isError: false },
  );
  const rr2 = registeredTool3.renderResult(
    { content: [{ type: "text", text: "ok2" }], details: { durationMs: 3 } },
    { expanded: false, isPartial: false },
    dummyTheme,
    { isError: false, lastComponent: rr1 },
  );
  if (rr1 !== rr2) throw new Error("renderResult did not reuse lastComponent");

  if (shutdownHandlers3.length > 0) await shutdownHandlers3[0]();
  console.log("✓ overlay workspace mount, terminal reset & TUI render passed.");

  console.log("\n🎉 ALL 16 TEST SUITES PASSED SUCCESSFULLY!");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
