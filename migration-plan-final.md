# `pi-monty-sandbox`: финальный план миграции на `@pydantic/monty` 1.1.0

> **Редакция: финальная (v2).** Заменяет черновик `migration-plan.md` (сохранён без изменений).
> Все утверждения сверены с исходниками апстрима `~/Git/monty` @ `v1.1.0` (коммит `59152739`) и типами `@pydantic/monty`.
> Источники истины: `crates/monty-js/ts/{pool,options,session,types,classInstance,errors}.ts`,
> `crates/monty-typeshed/custom/{random,time,copy}.pyi`, `docs/security.md`.

---

## 0. Резюме решений (TL;DR)

| # | Решение | Суть |
| --- | --- | --- |
| **D1** | Зависимость | `@pydantic/monty: ^1.1.0`, версия пакета → `0.3.0` |
| **D2** | Лимит времени | `maxDurationSecs: 300` → `maxFeedDurationSecs: 35` (backstop на один вызов тула; JS-таймаут ≤30 с с SIGKILL остаётся основным механизмом) |
| **D3** | Бюджет сна | `maxTotalSleepSecs: 300` на сессию (новый лимит 1.1.0) |
| **D4** | Бюджет suspensions | `maxSuspensions: 100_000` на checkout (дефолт 1000 исчерпается бриджем на долгоживущей REPL-сессии) |
| **D5** | Политика сна | `osPolicy: { sleep: "system", sleepSystemMax: 5 }` — **не** `sleepSystemMaxSecs` (это wire-имя, не API!) |
| **D6** | `formatResult` | Полное покрытие маркеров 1.1.0: `Complex`, `Ellipsis`, `NotImplemented`, `Date/DateTime/Time/TimeDelta/TimeZone`, `Exception`, `Type`, `BuiltinFunction`, `FileHandle` + default-ветка |
| **D7** | Тексты для модели | Разрешить `random`/`time`/`copy` везде, где перечислены модули: `description`, `promptSnippet`, `promptGuidelines`, **`parameters.code.description`**, `actionableHint`, `README.md` |
| **D8** | Тест random | Детерминизм проверяется **самосогласованностью** (два прогона с одинаковым seed), без хардкода чисел |

---

## 1. Контекст

### 1.1. Текущее состояние (v0.2.0, monty 0.0.23)

| Файл | Содержимое |
| --- | --- |
| `extensions/monty-sandbox.ts` (737 стр.) | `formatResult` (строки 39–97), read-only мост (`wrapPiTool`, `createBridgeTools`, `buildTypeCheckStubs`, строки 99–235), пул + REPL-сессия (`getOrCreateSession`, `pool.checkout`, строки 358–380), JS-таймаут/abort с SIGKILL (строки 505–560, 620–640), Self-Healing подсказки (строки 645–685) |
| `test/test-sandbox.ts` (525 стр.) | 14 самописных наборов (mock `ExtensionAPI`), в т.ч. bridge unit (13) и bridge E2E (14) |
| `spike-bridge.mjs` | Прототип моста; `maxDurationSecs: 60` на строке 49 |
| `README.md` | Таблицы поддерживаемых/неподдерживаемых модулей (строки 50–61) |
| `package.json` | `@pydantic/monty: ^0.0.23`, версия `0.2.0` |

Git чистый (кроме `.md`-планов). В `node_modules` — monty 0.0.23; миграция не начата.

### 1.2. Подтверждённые изменения 1.1.0 (факт → источник)

| Факт | Источник в апстриме |
| --- | --- |
| `maxDurationSecs?: never` (deprecated, удалён); новые `maxFeedDurationSecs` / `maxTurnDurationSecs` / `maxTotalSleepSecs` | `ts/pool.ts:128-148` |
| `durationLimitGrace` → `feedDurationLimitGrace` / `turnDurationLimitGrace` (в `Monty.create`; **в проекте не используются — менять нечего**) | `ts/pool.ts:39-58` |
| `OsPolicy` в `pool.checkout()`: `sleep: 'system'\|'call_host'\|'zero'`, **`sleepSystemMax`** (wire-имя `sleepSystemMaxSecs` — только для кодировки), `datetime: 'system'\|'call_host'\|Date`, `timezone`, `randomStart: 'system'\|'call_host'\|{seed}`, `processTime: 'zero'\|'elapsed'` | `ts/options.ts:80-127` |
| Поведение лимита сна: каждый `time.sleep`/`asyncio.sleep` **усечён до `sleepSystemMax`** («capped», `delay.min(cap)`) и возвращается раньше; каждый ненулевой сон стоит suspension; превышение `maxTotalSleepSecs` — uncatchable `TimeoutError` | `docs/security.md:317-333`, `crates/monty-runtime/src/run.rs:681-691` |
| `maxSuspensions` (дефолт 1000) считается **на checkout**, т.е. накапливается между вызовами тула на одной REPL-сессии | `ts/pool.ts:118-119`, `docs/security.md:328` |
| Маркеры типов: `Complex {real, imag}`, `Ellipsis`, `NotImplemented`, `Date/DateTime/Time/TimeDelta/TimeZone`, `Exception {excType, message}`, `Type`, `BuiltinFunction`, `FileHandle` — все `{ __monty_type__: ... }` | `ts/worker/value.ts:474-545`, `ts/types.ts:1-105` |
| `time` модуль: `time/monotonic/perf_counter/process_time(+_ns)`, `sleep`, `gmtime/localtime/mktime/asctime/ctime/strftime/strptime`; **`time.struct_time` как имени нет** (только `_StructTime`) | `crates/monty-typeshed/custom/time.pyi` |
| `random` модуль: `Random` + функции, MT19937 (`seed/getstate/setstate/random/getrandbits/randbytes/randrange/randint/choice/choices/shuffle/sample/uniform/...-variate`) | `crates/monty-typeshed/custom/random.pyi` |
| `copy` модуль: `copy()`, `deepcopy()` (`replace()` и `error` отсутствуют) | `crates/monty-typeshed/custom/copy.pyi` |
| `asyncio.sleep()` поддержан (futures пула, гатлинги перекрываются) | `docs/security.md:322` |
| Конвенция `externalLookup` не изменилась: `fn(...args, kwargsToRecord(kwargs))` — `wrapPiTool` совместим на 100% | `ts/session.ts:567-571, 1234-1239` |
| `session.workerPid`, `MountDir{hostPath, virtualPath, mode:'read-only'}`, `typeCheck`/`typeCheckStubs`/`typeCheckFormat`, `printCallback`, `mount` в `feedRun` — без изменений | `ts/session.ts:439-440`, `ts/mountDir.ts`, `ts/pool.ts:79-85` |
| API ошибок не изменился: `err.exception.{typeName,message}`, `err.display('traceback'\|'type-msg')`, та же иерархия классов | `ts/errors.ts:37-191` (и `0.0.23/dist/errors.d.ts` — идентично) |
| Классы/датаклассы из песочницы приходят `MontyClassProxy` с `name/isDataclass/id/attributes` — существующие ветки `formatResult` продолжают работать | `ts/classInstance.ts:364-391, 788-814` |

### 1.3. Что исправлено относительно черновика `migration-plan.md`

| № | Ошибка черновика | Исправление (см. решение) |
| --- | --- | --- |
| 1 | Шаг 5: `osPolicy: { sleepSystemMaxSecs: 5 }` — **такого поля в API нет** (это `EncodedOsPolicy`, wire-кодировка); tsc выдаст excess-property ошибку, значение не применится | D5: `sleepSystemMax: 5` |
| 2 | Шаг 2: `maxDurationSecs: 300` → `maxFeedDurationSecs: 300` подан как замена 1:1. Это не так: старый лимит был **на всю сессию**, новый — **на один feed**; при 300 с фактически мёртв (tool timeout ≤30 с) | D2: `maxFeedDurationSecs: 35` + явная фиксация потери session-wide лимита |
| 3 | План молчит про `maxSuspensions` (1000 на checkout) — с бриджем бюджет исчерпается на долгоживущей сессии → uncatchable `RuntimeError` | D4: `maxSuspensions: 100_000` |
| 4 | Шаг 4 не обновляет **`parameters.code.description`** и `promptSnippet` — а это то, что модель видит при каждом вызове | D7: обновляем все текстовые поверхности |
| 5 | Шаг 3 покрывает 3 типа из ~11 новых маркеров; остальные проваливаются в `JSON.stringify` → `{"__monty_type__":...}` | D6: полная таблица маркеров + default-ветка |
| 6 | Тест random с хардкодом ожидаемых чисел хрупок (реализация MT19937 в Monty может не совпасть с CPython/меняться) | D8: тест на самосогласованность |
| 7 | Мелочи: нумерация чек-листа ≠ нумерация шагов; `durationLimitGrace` упомянут как требующий внимания, хотя в проекте не используется | Устранено |

---

## 2. Пошаговая реализация

### Шаг 1. Зависимости

1. `package.json`: `"@pydantic/monty": "^0.0.23"` → `"^1.1.0"`.
2. `npm install`; проверить, что встал платформенный пакет `@pydantic/monty-linux-x64-gnu@1.1.0`
   (`node -p "require('./node_modules/@pydantic/monty-linux-x64-gnu/package.json').version"`).
3. *(опционально, только для разработки против исходников)* `npm link` из `~/Git/monty/crates/monty-js` —
   в финальный релиз не попадает.

### Шаг 2. Лимиты и `OsPolicy` (D2–D5)

**`extensions/monty-sandbox.ts`** — блок `pool.checkout({...})` в `getOrCreateSession()` (~строка 358):

```ts
currentSession = await pool.checkout({
  typeCheck: true,
  typeCheckFormat: "concise",
  ...(bridgeEnabled || mountWorkspace
    ? {
        typeCheckStubs: buildTypeCheckStubs({
          bridge: bridgeEnabled,
          mount: mountWorkspace,
        }),
      }
    : {}),
  limits: {
    maxMemory: 128 * 1024 * 1024, // 128 МБ RAM (без изменений)
    maxFeedDurationSecs: 35,      // D2: backstop на один feed (≈ один вызов тула)
    maxTotalSleepSecs: 300,       // D3: суммарный бюджет сна на сессию
    maxSuspensions: 100_000,      // D4: бюджет host-вызовов (бридж) + сонов на checkout
  },
  osPolicy: {
    sleep: "system",
    sleepSystemMax: 5, // D5: один sleep — не дольше 5 с (дальше ранний возврат)
  },
});
```

Обоснование:

| Параметр | Почему |
| --- | --- |
| `maxFeedDurationSecs: 35` | Tool timeout ≤30 с срабатывает первым и чисто убивает зависший воркер; лимит VM — второй эшелон на случай зависания JS-обёртки. Значение 300 бессмысленно (не выстрелит) и маскирует потерю session-wide потолка |
| `maxTotalSleepSecs: 300` | Копится на сессию (усечённые сны не входят в duration-лимиты). Превышение → uncatchable `TimeoutError` → наш Self-Healing цикл рецикличит сессию (регресс-тест №7) |
| `maxSuspensions: 100_000` | Каждый бридж-вызов (`await grep(...)`) и каждый ненулевой сон — suspension; счётчик идёт на **checkout** (весь REPL), дефолт 1000 исчерпается за пару бридж-сканов по файлам |
| `sleepSystemMax: 5` | «Instant scratchpad» не должен спать минутами; см. риск R1 про усечение |
| `datetime`/`timezone`/`randomStart`/`processTime` — дефолты | Реальные часы (полезно для date-math), энтропия системы, `process_time()==0` — допустимо для scratchpad |

**`Monty.create({ minProcesses: 1, requestTimeout: 35 })` — без изменений.** `feedDurationLimitGrace`/`turnDurationLimitGrace` проект не использует, дефолт (1 с, host-kill backstop) устраивает.

**`spike-bridge.mjs`** (строка 49): `maxDurationSecs: 60` → `maxFeedDurationSecs: 60`.

**Осознанная потеря семантики (фиксация):** старый «300 с суммарно на сессию» не имеет прямой замены в 1.1.0
(`pool.ts:128`: *«it capped a whole session, which neither replacement does»*). Компенсации:
(а) JS-таймаут ≤30 с на каждый вызов + SIGKILL; (б) `maxTotalSleepSecs`/`maxSuspensions` как бюджеты сессии;
(в) документированная команда `/pyreset` и `reset_session: true`. Авто-ресет по накопленному времени — вне scope (см. §5).

### Шаг 3. `formatResult`: полное покрытие маркеров 1.1.0 (D6)

**`extensions/monty-sandbox.ts`**. Два модульных хелпера перед `formatResult`:

```ts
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
```

В `formatResult`, внутри `if (typeof val === "object")` **сразу после** `const obj = val as any;`
(до веток dataclass/классов; `MontyClassProxy` маркера не имеет, так что порядок безопасен):

```ts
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
    return `datetime.datetime(${obj.year}, ${obj.month}, ${obj.day}, ` +
      `${fmtClockTail(obj.hour, obj.minute, obj.second, obj.microsecond)}` +
      `${fmtTzInfo(obj.offsetSeconds, obj.timezoneName)})`;
  case "Time":
    return `datetime.time(${fmtClockTail(obj.hour, obj.minute, obj.second, obj.microsecond)}` +
      `${fmtTzInfo(obj.offsetSeconds, obj.timezoneName)})`;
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
```

Существующие ветки (`isDataclass` → `Name(k=v)`, классы → `<Name k=v>`, JSON-фолбэк) **не трогаем**.

**Спецификация формата (по ней пишутся unit-тесты):**

| Python | `formatResult` |
| --- | --- |
| `1+2j` / `5j` / `-5j` / `complex(5, 0)` | `(1+2j)` / `5j` / `-5j` / `(5+0j)` |
| `...` / `NotImplemented` | `...` / `NotImplemented` |
| `datetime.date(2026, 10, 9)` | `datetime.date(2026, 10, 9)` |
| `datetime.datetime(2026, 10, 9, 12, 30, 45)` | `datetime.datetime(2026, 10, 9, 12, 30, 45)` |
| `datetime.datetime(2026, 10, 9, 12, 30, 45, 123456, tzinfo=timezone.utc)` | `datetime.datetime(2026, 10, 9, 12, 30, 45, 123456, tzinfo=timezone.utc)` |
| `datetime.time(12, 30)` | `datetime.time(12, 30)` |
| `timedelta(0)` / `timedelta(seconds=5)` / `timedelta(days=1, microseconds=3)` | `datetime.timedelta(0)` / `datetime.timedelta(seconds=5)` / `datetime.timedelta(days=1, microseconds=3)` |
| `timezone.utc` / `timezone(timedelta(hours=1), 'CET')` | `datetime.timezone.utc` / `datetime.timezone(timedelta(seconds=3600), "CET")` |
| `ValueError("boom")` | `ValueError("boom")` |
| `int` / `len` (builtin) | `<class 'int'>` / `<built-in function len>` |

### Шаг 4. Тексты для модели (D7)

**4.1. `description`** — заменить фрагмент `SUPPORTED STDLIB ... DO NOT USE ...` целиком:

```text
SUPPORTED STDLIB: math, re, json, itertools (all but tee), collections (deque, Counter, defaultdict, namedtuple),
dataclasses (@dataclass), datetime, functools (reduce, partial), pathlib, asyncio (run, gather, sleep), base64,
binascii, os (path operations), sys, typing, unicodedata, random (seed, randint, choice, sample, shuffle,
distributions), time (time, monotonic, sleep, strftime, strptime, ...), copy (copy, deepcopy). Native values
include complex numbers (1+2j) and Ellipsis.
```

```text
DO NOT USE THIS TOOL (USE 'bash' INSTEAD) FOR:
1) Third-party packages (numpy, pandas, requests, matplotlib, etc.).
2) Unsupported stdlib modules: csv, string, heapq, hashlib, uuid, io, urllib, enum.
3) Unsupported Python syntax: class inheritance (class Child(Parent)), method decorators (@property, @classmethod),
generators ('yield'), 'match/case', or 'del' statement (use dict.pop() instead).
4) Long waits: a single time.sleep()/asyncio.sleep() is capped at 5 s and returns early; use bash 'sleep' for real waits.
5) <существующий хвост без изменений: "Mutating host access..." при бридже / "Host filesystem or network access." без>
```

**4.2. `promptSnippet`**:

```text
Execute pure Python in a sub-millisecond isolated Rust sandbox (math, algorithms, regex, json, dataclasses, random, time, copy, asyncio)
```

**4.3. `promptGuidelines`** — заменить правило `"In python_sandbox, remember: no 'random' or 'time' modules, ..."` на два:

```ts
"Use python_sandbox for random simulations, shuffling, and probability calculations (random), time/date conversions and formatting (time, datetime), and object cloning (copy.deepcopy).",
"In python_sandbox, remember: no class inheritance, no 'yield' generators, and no 'del' statement (use .pop() for dicts). Single sleeps are capped at 5 s and return early.",
```

**4.4. `parameters.code.description`** (виден модели при каждом вызове!):

```text
Pure Python snippet. Supported stdlib: math, re, json, itertools, collections, dataclasses, datetime, functools,
pathlib, asyncio, base64, binascii, sys, typing, unicodedata, random, time, copy. No external packages (no
numpy/pandas), no csv/heapq/hashlib/uuid/io/urllib/enum, no class inheritance, no yield, no del. Single sleeps
are capped at 5 s.
```

**4.5. `actionableHint` для `ModuleNotFoundError`** (Self-Healing Interceptor):

```ts
actionableHint =
  "\n[Monty Hint]: External packages (numpy, pandas, requests) and unsupported stdlib modules (csv, string, heapq, hashlib, uuid, io, urllib, enum) are not available in python_sandbox. Supported stdlib includes random, time, copy, math, re, json, itertools, collections, datetime, functools, pathlib, asyncio. Use the 'bash' tool if you need anything else.";
```

Остальные подсказки (class inheritance, `yield`, `del`, method decorators) — без изменений.
Бридж-тексты (`bridgeDocs`, bridge `promptGuidelines`) — без изменений.

### Шаг 5. Тесты (`test/test-sandbox.ts`) (D8)

Существующие 14 наборов остаются как регресс. Добавить/изменить:

1. **Unit `formatResult`, новые маркеры** (расширить набор №1) — по таблице спецификации §2/Шаг 3:
   `Complex` (включая `real=0`, отрицательный `imag`, `imag=0`), `Ellipsis`, `NotImplemented`,
   `Date/DateTime` (с/без `tzinfo`), `Time`, `TimeDelta` (все три формы), `TimeZone`, `Exception`, `Type`, default-ветка.
2. **E2E `random` — детерминизм без хардкода** (набор №15):
   один и тот же сниппет выполняется в **двух свежих сессиях** (`reset_session: true`), выводы сравниваются строкой:

   ```python
   import random
   random.seed(42)
   [random.randint(1, 100) for _ in range(3)]
   ```

   Плюс инварианты: формат `[n, n, n]`, три целых в диапазоне 1..100, и самопроверка внутри Python:

   ```python
   random.seed(7); a = [random.random() for _ in range(3)]
   random.seed(7); b = [random.random() for _ in range(3)]
   a == b
   ```

   → `--> True`. *(Хардкод конкретных чисел MT19937 запрещён — риск R3.)*
3. **E2E `time`** (набор №16):

   ```python
   import time
   t = time.time()
   m = time.monotonic()
   time.sleep(0.01)
   (t > 0, m > 0, time.strftime("%H:%M:%S", time.strptime("12:30:45", "%H:%M:%S")) == "12:30:45")
   ```

   → `(True, True, True)` (tuple-формат через существующую сериализацию кортежей).
4. **E2E `copy`** (набор №17):

   ```python
   import copy
   a = [1, [2, 3]]
   b = copy.deepcopy(a)
   b[1][0] = 99
   a[1][0] == 2
   ```

   → `--> True`.
5. **E2E `complex`** (набор №18): `1 + 2j` → вывод `--> (1+2j)`.
6. **E2E `asyncio.sleep`** (в набор №16): `asyncio.run` + `await asyncio.sleep(0.01)` → `True`.
7. **Обновить набор №10 (hints)**: оставить `import numpy`, заменить проверку `import random` на `import hashlib`
   (random теперь поддерживается) и сверить **новый** текст подсказки (§2/Шаг 4.5).
8. **Новая проверка в наборе №14 (bridge E2E)**: при включённом бридже/маунте type-check со стабами
   не выдаёт `unresolved-import` на `import random` + `await read(...)` в одном сниппете (стабы заменяют
   встроенный набор ty — регресс-опасное место).
9. **Регресс без изменений**: таймаут (№6), восстановление после таймаута (№7), abort (№8), truncation (№9),
   `/pyreset` (№11), shutdown (№12) — обязаны пройти как есть (проверяют, что новый `limits` ничего не сломал).

### Шаг 6. Документация (`README.md`)

1. Таблица поддерживаемых модулей (строка 59): добавить `random`, `time`, `copy`, `asyncio.sleep`, упомянуть `complex`/`Ellipsis`.
2. Таблица неподдерживаемых (строка 61): убрать `random`, `time`, `copy`; оставить `string`, `csv`, `heapq`, `hashlib`, `uuid`, `io`, `urllib`, `enum`.
3. Новые примеры: `random` (seed + генерация) и `complex` (арифметика + repr).
4. Раздел Features/Resource Limits: упомянуть `maxFeedDurationSecs`, `maxTotalSleepSecs`, `maxSuspensions` и **усечение сна до 5 с** (явно, это пользовательское изменение поведения).
5. Секция Configuration: без изменений (мост/маунт).

### Шаг 7. Верификация

```bash
npm run typecheck   # 0 ошибок (в т.ч. отсутствие TS2322 на maxDurationSecs)
npm test            # все 18+ наборов зелёные
pi -e .             # smoke в окружении Pi
```

Smoke-чеклист в `pi -e .` (руками, ~3 минуты):

- [ ] `import random; random.seed(1); random.randint(1, 10)` — работает;
- [ ] `import time; time.sleep(0.01); time.time() > 0` → `--> True`;
- [ ] `import copy; copy.deepcopy([1, [2]])` — работает;
- [ ] `1 + 2j` → `--> (1+2j)`;
- [ ] `...` (Ellipsis) → `--> ...`;
- [ ] `time.sleep(10)` — возвращается через **~5 с** (осознанное усечение, риск R1);
- [ ] `import hashlib` → новая `[Monty Hint]`-подсказка;
- [ ] `PI_MONTY_BRIDGE=1 pi -e .`: `await grep("TODO")` работает, `import random` без typing-диагностик;
- [ ] `PI_MONTY_MOUNT_WORKSPACE=1`: `open('/workspace/README.md').read()` работает;
- [ ] зависший `while True: pass` → таймаут с SIGKILL, следующий вызов поднимает новую сессию (регресс №7).

### Шаг 8. Релиз

1. `package.json`: версия → `0.3.0`.
2. Git: `feat: migrate to @pydantic/monty 1.1.0 (random/time/copy, complex, new markers, osPolicy) (v0.3.0)`.
3. Публикация в npm — **отдельным решением**, в этот план не входит.

---

## 3. Сводная таблица тестов

| № | Тест | Тип | Ожидание |
| --- | --- | --- | --- |
| 1 | `formatResult`: Complex × 4 формы, Ellipsis, NotImplemented, Date/DateTime/Time/TimeDelta ×3, TimeZone ×2, Exception, Type | unit | Точное совпадение со спецификацией §2/Шаг 3 |
| 2 | `random.seed(42)` дважды в свежих сессиях | E2E | Идентичные выводы; формат `[n, n, n]`, 1..100 |
| 3 | `random` re-seed внутри сессии | E2E | `a == b` → `--> True` |
| 4 | `time.time/monotonic/sleep/strftime/strptime` | E2E | `(True, True, True)` |
| 5 | `copy.deepcopy` | E2E | `--> True` |
| 6 | `1 + 2j` | E2E | `--> (1+2j)` |
| 7 | `asyncio.run` + `asyncio.sleep` | E2E | Успешное завершение |
| 8 | Hints: `import numpy` + `import hashlib` | E2E | Новый текст подсказки |
| 9 | Bridge + `import random` при typeCheck-стабах | E2E | Без `unresolved-import` |
| 10 | Наборы №1–14 (регресс) | E2E/unit | Без изменений, все зелёные |

---

## 4. Риски и ограничения

| # | Риск | Митигация |
| --- | --- | --- |
| **R1** | **Тихое усечение сна**: `time.sleep(10)` вернётся через ~5 с без ошибки (usance «sleep» сломана молча). Альтернатива `sleepSystemMax: Infinity` отклонена: `time.sleep(100)` убивал бы сессию по JS-таймауту с потерей состояния REPL | Явный текст в `description`, `parameters.code`, README; smoke-чек |
| **R2** | Потеря session-wide потолка времени (D2) — долгоживущая REPL накапливает CPU между вызовами | JS-таймаут на вызов + `maxTotalSleepSecs`/`maxSuspensions` + документированный `/pyreset`; авто-ресет — вне scope |
| **R3** | Последовательности MT19937 в Monty могут не совпасть с CPython или измениться в апстриме | Тесты на самосогласованность (D8), без хардкода |
| **R4** | Превышение `maxTotalSleepSecs`/`maxSuspensions` даёт uncatchable `TimeoutError`/`RuntimeError` | Обработчик Self-Healing цикла относит их к `isTerminalError` и рецикличит сессию; регресс №7 это закрепляет |
| **R5** | Будущие маркеры типов в апстриме | default-ветка `<marker>` в `switch` (D6) |
| **R6** | `time.struct_time` недоступен как имя (`_StructTime`) — модель может написать `time.struct_time` | Тест №4 использует только функции; при желании — расширить hint (не обязательно) |

---

## 5. Не-цели (out of scope)

- Авто-ресет сессии по накопленному времени/числу вызовов (компенсируется R2 митигациями; возможно в 0.4.0).
- Политики `osPolicy.datetime`/`timezone`/`randomStart`/`processTime` — остаются дефолтными.
- `Monty.create`: `feedDurationLimitGrace`/`turnDurationLimitGrace` — не используются, не трогаем.
- Замена самописного тест-раннера на фреймворк; WASM-транспорт; публикация в npm.

---

## 6. Чеклист выполнения

- [ ] **Шаг 1**: `@pydantic/monty: ^1.1.0`, `npm install`, проверка `@pydantic/monty-linux-x64-gnu@1.1.0`.
- [ ] **Шаг 2**: `limits` (`maxFeedDurationSecs: 35`, `maxTotalSleepSecs: 300`, `maxSuspensions: 100_000`) + `osPolicy` (`sleep: "system"`, `sleepSystemMax: 5`) в `extensions/monty-sandbox.ts`; `maxFeedDurationSecs: 60` в `spike-bridge.mjs`.
- [ ] **Шаг 3**: `formatResult` — маркеры `Complex/Ellipsis/NotImplemented/Date/DateTime/Time/TimeDelta/TimeZone/Exception/Type/BuiltinFunction/FileHandle` + default-ветка + хелперы `fmtClockTail`/`fmtTzInfo`.
- [ ] **Шаг 4**: обновлены `description`, `promptSnippet`, `promptGuidelines`, `parameters.code.description`, `actionableHint`.
- [ ] **Шаг 5**: тесты — unit по спецификации маркеров, E2E `random`/`time`/`copy`/`complex`/`asyncio.sleep`, новый текст hints, bridge+`import random` без typing-диагностик.
- [ ] **Шаг 6**: `README.md` — таблицы модулей, примеры `random`/`complex`, лимиты и усечение сна.
- [ ] **Шаг 7**: `npm run typecheck` (0 ошибок), `npm test` (все зелёные), smoke `pi -e .` по чеклисту.
- [ ] **Шаг 8**: версия `0.3.0`, git-коммит.
