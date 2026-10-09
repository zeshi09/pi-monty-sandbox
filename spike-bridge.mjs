// Spike: проверяем примитивы monty 0.0.23 для read-only bridge
// 1) externalLookup: sync/async host-функции вызываются из песочницы
// 2) Host-ошибка -> ловимый Python exception
// 3) MountDir read-only: open()/pathlib + защита от ../
// 4) Тайп-чек: знает ли ty про имена из externalLookup?
// 5) Persistence: функция, определённая в одном feedRun, вызывает bridge в другом
import { Monty, MountDir } from "@pydantic/monty";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results = [];
function report(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`,
  );
}

// Временный "воркспейс"
const ws = mkdtempSync(join(tmpdir(), "spike-ws-"));
writeFileSync(join(ws, "a.txt"), "alpha\nbeta\n");
writeFileSync(join(ws, "b.txt"), "hello world\n");
mkdirSync(join(ws, "sub"));
writeFileSync(join(ws, "sub", "c.txt"), "nested data\n");

// Фейковые read-only "host tools" (в реальном расширении — обёртки над pi's createReadTool и т.д.)
const hostCalls = [];
const tools = {
  read(path) {
    hostCalls.push(["read", path]);
    // NOTE: реальный pi-tool сам валидирует пути; тут упрощённо
    return `READ:${path}`;
  },
  grep: (pattern) => {
    hostCalls.push(["grep", pattern]);
    return `a.txt:1:alpha\na.txt:2:beta\nb.txt:1:hello world`;
  },
  count_files: async (dir = ".") => {
    hostCalls.push(["count_files", dir]);
    await new Promise((r) => setTimeout(r, 10)); // симулируем async-тулзу
    return 3;
  },
};

const pool = await Monty.create({
  typeCheck: true,
  typeCheckFormat: "concise",
  limits: { maxMemory: 128 * 1024 * 1024, maxFeedDurationSecs: 60 },
});
const session = await pool.checkout();

// --- 1. sync host-функция ---
try {
  const out = await session.feedRun(
    `lines = grep("alpha").splitlines()\nlen(lines)`,
    { externalLookup: tools },
  );
  report("1. sync externalLookup call", out === 3, `result=${out}`);
} catch (e) {
  report("1. sync externalLookup call", false, e.message);
}

// --- 2. async host-функция (Promise) ---
try {
  // Вариант A: feedRun сам должен дровить host-фьючерсы
  let nA;
  try {
    nA = await session.feedRun(`count_files(".")`, { externalLookup: tools });
  } catch (e) {
    nA = `err: ${e.message.slice(0, 80)}`;
  }
  report(
    "2a. async host fn, bare call (expected: coroutine object, needs await)",
    typeof nA === "string" && nA.includes("coroutine"),
    `result=${nA}`,
  );
  // Вариант B: явный await в Python
  let nB;
  try {
    nB = await session.feedRun(`await count_files(".")`, {
      externalLookup: tools,
    });
  } catch (e) {
    nB = `err: ${e.message.slice(0, 80)}`;
  }
  report("2b. async host fn, explicit await", nB === 3, `result=${nB}`);
  // Вариант C: через asyncio.run
  let nC;
  try {
    nC = await session.feedRun(
      `import asyncio\nasyncio.run(count_files("."))`,
      { externalLookup: tools },
    );
  } catch (e) {
    nC = `err: ${e.message.slice(0, 80)}`;
  }
  report("2c. async host fn via asyncio.run", nC === 3, `result=${nC}`);
} catch (e) {
  report("2. async externalLookup (awaited)", false, e.message);
}

// --- 3. host-ошибка как ловимый Python exception ---
try {
  const toolsErr = {
    ...tools,
    read: () => {
      throw new Error("bridge failure: no such file");
    },
  };
  const r = await session.feedRun(
    `msg = "no-exception"\ntry:\n    read("missing.txt")\nexcept Exception as e:\n    msg = f"caught: {e}"\nmsg`,
    { externalLookup: toolsErr },
  );
  report(
    "3. host error -> catchable Python exception",
    String(r).includes("bridge failure"),
    `result=${r}`,
  );
} catch (e) {
  report("3. host error -> catchable Python exception", false, e.message);
}

// --- 4. read-only mount: open() + pathlib + traversal ---
try {
  const mount = new MountDir({
    hostPath: ws,
    virtualPath: "/workspace",
    mode: "read-only",
  });
  const out = await session.feedRun(
    `import os\na = open("/workspace/a.txt").read()\nlisting = sorted(os.listdir("/workspace"))\n{ "a_head": a.splitlines()[0], "listing": listing }`,
    { mount },
  );
  const toObj = (v) => (v instanceof Map ? Object.fromEntries(v) : v);
  const data = typeof out === "string" ? JSON.parse(out) : toObj(out);
  const dataArr = Array.isArray(data.listing) ? data.listing : [];
  const okFiles = data.a_head === "alpha" && dataArr.includes("sub");
  report(
    "4. read-only MountDir (open + os.listdir)",
    okFiles,
    JSON.stringify(data),
  );
  // попытка записи должна упасть
  try {
    await session.feedRun(`open("/workspace/evil.txt", "w").write("no")`, {
      mount,
    });
    report("4b. write to read-only mount raises", false, "write succeeded!");
  } catch (e) {
    report("4b. write to read-only mount raises", true, e.constructor.name);
  }
  mount.close();
} catch (e) {
  report("4. read-only MountDir", false, e.message);
}

// --- 5. тайп-чек: имена из externalLookup ---
try {
  // Вызов с неправильным типом аргумента: ty должен ругаться, ЕСЛИ знает стаб.
  // Ожидаемо НЕ знает (externalLookup не типизирован) -> пройдёт в рантайме.
  const n = await session.feedRun(`grep(42)`, { externalLookup: tools });
  report(
    "5a. typecheck of bridge call (expected: no static type info)",
    n !== undefined,
    `runtime ok: ${n}`,
  );
} catch (e) {
  report(
    "5a. typecheck of bridge call",
    false,
    `${e.constructor.name}: ${String(e.message).slice(0, 200)}`,
  );
}
try {
  // Неизвестное имя БЕЗ externalLookup в этом feed -> NameError в рантайме.
  const toolsNone = {};
  await session.feedRun(`read("x")`, { externalLookup: toolsNone });
  report("5b. missing bridge name -> NameError", false, "no error raised");
} catch (e) {
  const msg = String(e.message ?? e);
  report(
    "5b. missing bridge name -> NameError",
    msg.includes("NameError") || /read/i.test(msg),
    msg.slice(0, 150),
  );
}

// --- 6. persistence: функция из раннего feedRun зовёт bridge в новом feedRun ---
try {
  await session.feedRun(
    `def scan():\n    return len(grep("data").splitlines())`,
    { externalLookup: tools },
  );
  hostCalls.length = 0;
  const r = await session.feedRun(`scan()`, { externalLookup: tools });
  const bridged = hostCalls.some(([n]) => n === "grep");
  report(
    "6. persisted function calls bridge in later feed",
    r === 3 && bridged,
    `result=${r}, hostCalls=${JSON.stringify(hostCalls)}`,
  );
} catch (e) {
  report("6. persistence", false, e.message);
}

await pool.close();
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
