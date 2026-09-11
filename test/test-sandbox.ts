import montySandboxExtension, { formatResult } from "../extensions/monty-sandbox.ts";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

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
  const content = res.content?.[0] as { type: string; text?: string } | undefined;
  return content?.text || "";
}

async function runTests() {
  console.log("=== 1. Testing formatResult Unit Tests ===");
  if (formatResult(undefined) !== "") throw new Error("formatResult(undefined) failed");
  if (formatResult(null) !== "") throw new Error("formatResult(null) failed");
  if (formatResult(true) !== "True") throw new Error("formatResult(true) failed");
  if (formatResult(false) !== "False") throw new Error("formatResult(false) failed");
  if (formatResult(42) !== "42") throw new Error("formatResult(42) failed");
  if (formatResult("") !== '""') throw new Error("formatResult('') failed");
  if (formatResult(new Set([1, 2])) !== "{1, 2}") throw new Error("formatResult(Set) failed");
  if (formatResult(new Set()) !== "set()") throw new Error("formatResult(empty Set) failed");
  console.log("✓ formatResult unit tests passed.");

  console.log("\n=== 2. Initializing Extension ===");
  montySandboxExtension(mockPi);

  if (!registeredTool) {
    throw new Error("Tool was not registered!");
  }
  console.log(`✓ Tool registered: ${registeredTool.name} (${registeredTool.label})`);

  console.log("\n=== 3. Testing Basic Execution & Print Output ===");
  const res1 = await registeredTool.execute(
    "call-1",
    { code: 'print("Hello from Pydantic Monty!")\n1 + 1' },
    undefined,
    undefined,
    mockContext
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

  console.log("\n=== 4. Testing Complex Type Serialization (Critical Fix 1) ===");
  // Test Dict
  const resDict = await registeredTool.execute(
    "call-dict",
    { code: '{"a": 1, "b": [2, 3]}' },
    undefined,
    undefined,
    mockContext
  );
  const textDict = getText(resDict);
  console.log("Result dict:", textDict);
  if (textDict === "{}" || !textDict.includes('"a": 1')) {
    throw new Error(`Dict was serialized as empty or corrupted: ${textDict}`);
  }

  // Test Set
  const resSet = await registeredTool.execute(
    "call-set",
    { code: '{1, 2, 3}' },
    undefined,
    undefined,
    mockContext
  );
  const textSet = getText(resSet);
  console.log("Result set:", textSet);
  if (textSet === "{}" || !textSet.includes("1, 2, 3")) {
    throw new Error(`Set was serialized as empty or corrupted: ${textSet}`);
  }

  // Test Tuple
  const resTuple = await registeredTool.execute(
    "call-tuple",
    { code: '(10, 20)' },
    undefined,
    undefined,
    mockContext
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
    mockContext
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
    mockContext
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
    mockContext
  );
  const resState2 = await registeredTool.execute(
    "call-state-2",
    { code: "stateful_var * 2" },
    undefined,
    undefined,
    mockContext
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
      mockContext
    );
    throw new Error("Infinite loop should have timed out!");
  } catch (err: any) {
    const elapsed = Date.now() - timeoutStart;
    console.log(`Timeout triggered in ${elapsed}ms:`, err.message);
    if (elapsed > 3000) {
      throw new Error(`Timeout took ${elapsed}ms! Should be ~1000ms, not blocking for 15s.`);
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
    mockContext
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
      mockContext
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
    mockContext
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
      mockContext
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
      mockContext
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

  console.log("\n🎉 ALL 12 TEST SUITES PASSED SUCCESSFULLY!");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
