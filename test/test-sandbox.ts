import montySandboxExtension, {
  formatResult,
  wrapPiTool,
  describeBridgeCall,
  envFlag,
  type BridgeTool,
} from "../extensions/monty-sandbox.ts";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

// Mock ExtensionAPI
let registeredTool: ToolDefinition | null = null;
let shutdownHandler: (() => Promise<void>) | null = null;
let registeredCommand: { name: string; handler: any } | null = null;

const mockPi: ExtensionAPI = {
  registerTool(def: any) {
    registeredTool = def;
  },
  registerCommand(name: string, opts: any) {
    registeredCommand = { name, handler: opts.handler };
  },
  on(event: string, handler: any) {
    if (event === "session_shutdown") {
      shutdownHandler = handler;
    }
  },
} as unknown as ExtensionAPI;

const mockContext: any = {
  ui: {
    notify(_msg: string, _type: string) {},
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
  console.log("✓ formatResult unit tests passed.");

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

  console.log("\n=== 9. Testing Output Truncation ===");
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
  console.log("✓ Output truncation passed.");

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
      { code: "d = {1: 2}\ndel d[1]" },
      undefined,
      undefined,
      mockContext,
    );
    throw new Error("del statement should fail!");
  } catch (err: any) {
    console.log("Del hint caught:", err.message);
    if (!err.message.includes("[Monty Hint]: The 'del' statement")) {
      throw new Error("Missing Monty hint for del statement!");
    }
  }
  console.log("✓ Monty actionable hints passed.");

  console.log("\n=== 11. Testing /pyreset Command & Reset Session ===");
  if (registeredCommand && registeredCommand.name === "pyreset") {
    await registeredCommand.handler([], mockContext);
    console.log("Executed /pyreset command successfully.");
  }
  console.log("✓ /pyreset command passed.");

  console.log("\n=== 12. Testing Session Shutdown Cleanup ===");
  if (shutdownHandler) {
    await shutdownHandler();
    console.log("Session shutdown cleanup executed successfully.");
  }

  console.log(
    "\n=== 13. Testing Bridge Unit Tests (wrapPiTool / describeBridgeCall / envFlag) ===",
  );

  // envFlag
  const savedEnv = process.env.PI_MONTY_BRIDGE;
  process.env.PI_MONTY_BRIDGE = "1";
  if (!envFlag("PI_MONTY_BRIDGE")) throw new Error("envFlag true failed");
  process.env.PI_MONTY_BRIDGE = "0";
  if (envFlag("PI_MONTY_BRIDGE")) throw new Error("envFlag false failed");
  delete process.env.PI_MONTY_BRIDGE;
  if (envFlag("PI_MONTY_BRIDGE")) throw new Error("envFlag unset failed");
  process.env.PI_MONTY_BRIDGE = savedEnv!;
  console.log("✓ envFlag passed.");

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
  if (r1 && !r2.includes("OK:a.txt:-:7"))
    throw new Error(`wrapPiTool kwargs failed: ${r2}`);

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

  // конфликт positional+kwargs
  try {
    await w("a.txt", { path: "b.txt" });
    throw new Error("kwargs conflict should throw!");
  } catch (e: any) {
    if (!e.message.includes("got multiple values for argument 'path'")) {
      throw new Error(`conflict detection failed: ${e.message}`);
    }
  }

  // слишком много positional
  try {
    await w("a", 1, 2, 3);
    throw new Error("too many args should throw!");
  } catch (e: any) {
    if (!e.message.includes("takes at most"))
      throw new Error(`arity check failed: ${e.message}`);
  }

  // host-ошибка -> обёрнутая ошибка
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

  // onCall логирование
  // onCall логирование: логируются r1 и r2 (echo без onCall, ошибки — до логирования)
  if (calls.length !== 2)
    throw new Error(`onCall logged ${calls.length} calls, expected 2`);
  if (!calls[0].startsWith("[bridge] fake_read("))
    throw new Error(`onCall format failed: ${calls[0]}`);
  console.log("✓ wrapPiTool passed.");

  console.log(
    "\n=== 14. Testing Bridge E2E (real pi tools inside sandbox) ===",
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
  if (!desc2.includes("Mutating host access"))
    throw new Error("description point 4 not adapted for bridge");
  if (registeredTool2.promptGuidelines.length !== 7) {
    throw new Error(
      `expected 7 guidelines with bridge on, got ${registeredTool2.promptGuidelines.length}`,
    );
  }
  console.log("✓ bridge description/guidelines passed.");

  // Реальный grep внутри песочницы + агрегация
  const upd: any[] = [];
  const res = await registeredTool2.execute(
    "bridge-e2e-1",
    {
      code:
        'a = await grep("pyreset")\n' +
        'b = await grep("MontyTyping")\n' +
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
  if (!upd.some((u) => String(getText(u)).includes("[bridge] grep("))) {
    throw new Error("[bridge] log lines missing from stream");
  }
  console.log("✓ bridge grep e2e passed.");

  // Read-only маунт /workspace: чтение работает, запись запрещена
  const resMount = await registeredTool2.execute(
    "bridge-e2e-2",
    {
      code:
        'a = open("/workspace/README.md").read()\n' +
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

  const shutdown2: Array<() => Promise<void>> = shutdownHandlers2;
  if (shutdown2.length > 0) await shutdown2[0]();
  console.log("✓ bridge shutdown cleanup passed.");

  console.log("\n🎉 ALL 14 TEST SUITES PASSED SUCCESSFULLY!");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
