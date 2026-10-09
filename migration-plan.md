# План миграции `pi-monty-sandbox` на Monty 1.1.0 (`~/Git/monty`)

В данном документе описан подробный инженерный план по переводу расширения **`pi-monty-sandbox`** с версии `@pydantic/monty` **0.0.23** на версию **1.1.0** (соответствующую тегу `v1.1.0` в репозитории `~/Git/monty` и релизу в npm).

---

## 1. Контекст и анализ изменений

### 1.1. Текущее состояние `pi-monty-sandbox`
* Зависимость в `package.json`: `"@pydantic/monty": "^0.0.23"`.
* Кодовая база:
  * `extensions/monty-sandbox.ts`: реализация инструмента `python_sandbox`, жизненного цикла пула, сериализатора типов `formatResult`, read-only моста хостовых утилит (`read`, `grep`, `find`, `ls`), read-only маунта `/workspace` и подсказок LLM.
  * `test/test-sandbox.ts`: 14 комплексных наборов тестов.
  * `spike-bridge.mjs`: прототип хост-моста.

### 1.2. Анализ апстрима `~/Git/monty` (v1.1.0, коммит `59152739`)
Upstream-репозиторий `~/Git/monty` содержит крейт `crates/monty-js`, скомпилированный и опубликованный в npm под именем `@pydantic/monty@1.1.0`.

Ключевые отличия рантайма между `0.0.23` и `1.1.0`:

1. **Критический Breaking Change в `ResourceLimits`**:
   * Поле `maxDurationSecs` устарело и помечено типом `never`.
   * Введены раздельные лимиты:
     * `maxFeedDurationSecs?: number` — лимит времени выполнения на один запуск `feedRun` / `feedStart`;
     * `maxTurnDurationSecs?: number` — лимит времени одного хода между взаимодействиями с хостом;
     * `maxTotalSleepSecs?: number` — лимит на совокупное время сна.
   * *В текущем коде `extensions/monty-sandbox.ts:373` параметр `maxDurationSecs: 300` вызывает ошибку `tsc`: `TS2322: Type 'number' is not assignable to type 'undefined'`*.

2. **Изменения в `MontyOptions` (`Monty.create`)**:
   * Параметр `durationLimitGrace` заменён на `feedDurationLimitGrace` и `turnDurationLimitGrace`.

3. **Новые поддерживаемые модули стандартной библиотеки Python**:
   * **`random`**: MT19937 PRNG (`seed()`, `random()`, `randint()`, `choice()`, `shuffle()`, `sample()`, статистические распределения).
   * **`time`**: `time.time()`, `time.sleep()`, `time.monotonic()`, `strftime()`, `strptime()` и константы таймзон.
   * **`copy`**: `copy.copy()`, `copy.deepcopy()`.
   * **`asyncio`**: Добавлена поддержка `asyncio.sleep()`.
   * **`itertools`**: Реализованы все методы кроме `tee`.

4. **Новые типы данных в рантайме Monty**:
   * **`complex`**: Комплексные числа (`1+2j`), передаются в JS как `{ __monty_type__: 'Complex', real: number, imag: number }`.
   * **`Ellipsis`**: `{ __monty_type__: 'Ellipsis' }`.
   * **`Date` / `DateTime` / `Time` / `TimeDelta` / `TimeZone`**: Маркированные объекты с метаданными.

5. **Политики ОС (`OsPolicy`)**:
   * В `pool.checkout()` добавлен параметр `osPolicy`:
     * `sleep`: `'system'` (по умолчанию ограничен 10 секундами, не блокирует воркер бесконечно), `'zero'`, `'call_host'`.
     * `datetime`: `'host'`, `'utc'`, `'fixed'`.
     * `timezone`: `'utc'`, именованная или фиксированная.
     * `randomStart`: `'system'`, `'call_host'`, фиксированный seed.

6. **Совместимость хост-моста и изоляции**:
   * Сигнатура передачи аргументов в `externalLookup` полностью сохранена: позиционные аргументы идут первыми, `kwargs` приходят последним plain-object аргументом (`[...args, kwargsToRecord(kwargs)]`). Функция `wrapPiTool` на 100% совместима.
   * `session.workerPid` сохранён, отслеживание PID воркера и аварийный `SIGKILL` работают штатно.

---

## 2. Пошаговый план миграции

### Шаг 1. Обновление зависимостей проекта

1. **Обновление `package.json`**:
   * Обновить версию `@pydantic/monty` с `^0.0.23` до `^1.1.0`:
     ```json
     "dependencies": {
       "@pydantic/monty": "^1.1.0"
     }
     ```
2. **Установка пакетов**:
   * Выполнить `npm install`.
   * Проверить установку платформенного пакета `@pydantic/monty-linux-x64-gnu@1.1.0`.
3. **Локальная разработка против `~/Git/monty` (опционально)**:
   * При необходимости тестировать изменения напрямую из исходников `~/Git/monty`:
     ```bash
     cd ~/Git/monty/crates/monty-js
     npm run build
     npm link
     cd ~/Code/TS/pi-monty-sandbox
     npm link @pydantic/monty
     ```

---

### Шаг 2. Исправление `ResourceLimits` (устранение ошибки TypeScript)

1. В файле [`extensions/monty-sandbox.ts`](file:///home/blackzeshi/Code/TS/pi-monty-sandbox/extensions/monty-sandbox.ts):
   * Заменить `maxDurationSecs` на `maxFeedDurationSecs`:
     ```ts
     limits: {
       maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
       maxFeedDurationSecs: 300,     // Лимит выполнения на один feed
     },
     ```
2. В файле [`spike-bridge.mjs`](file:///home/blackzeshi/Code/TS/pi-monty-sandbox/spike-bridge.mjs):
   * Заменить `maxDurationSecs: 60` на `maxFeedDurationSecs: 60`.

---

### Шаг 3. Поддержка новых типов в сериализаторе `formatResult`

В функции `formatResult(val: unknown)` в [`extensions/monty-sandbox.ts`](file:///home/blackzeshi/Code/TS/pi-monty-sandbox/extensions/monty-sandbox.ts):

1. **Комплексные числа (`Complex`)**:
   Добавить ветку для объекта с `__monty_type__ === "Complex"`:
   ```ts
   if (obj.__monty_type__ === "Complex") {
     const real = obj.real ?? 0;
     const imag = obj.imag ?? 0;
     if (real === 0) return `${imag}j`;
     const sign = imag >= 0 ? "+" : "";
     return `(${real}${sign}${imag}j)`;
   }
   ```
2. **Ellipsis (`...`)**:
   ```ts
   if (obj.__monty_type__ === "Ellipsis") {
     return "...";
   }
   ```
3. **Временные типы (`DateTime`, `Date`, `TimeDelta`)**:
   Обеспечить понятное строковое представление (например, `datetime.datetime(2026, 10, 9, ...)` или ISO-подобный формат).

---

### Шаг 4. Актуализация описания инструмента, системного промпта и подсказок LLM

1. **Описание инструмента (`pi.registerTool.description`)**:
   * Добавить `random`, `time`, `copy` в список поддерживаемых библиотек:
     ```
     SUPPORTED STDLIB: math, re, json, itertools, collections (deque, Counter, defaultdict, namedtuple), dataclasses (@dataclass), datetime, functools (reduce, partial), pathlib, asyncio (run, gather, sleep), base64, binascii, os (path operations), sys, typing, unicodedata, random, time (time, sleep, strftime, strptime), copy (copy, deepcopy).
     ```
   * Убрать `random, time, copy` из перечня неподдерживаемых библиотек (`DO NOT USE THIS TOOL...`).
   * Упомянуть поддержку комплексных чисел (`complex`) и функции сна (`time.sleep` / `asyncio.sleep`).

2. **Правила для модели (`promptGuidelines`)**:
   * Удалить устаревшее правило: `"In python_sandbox, remember: no 'random' or 'time' modules..."`.
   * Добавить актуальные правила:
     * `"Use python_sandbox for random simulations, shuffling, probability calculations (random module), time conversions/formatting (time module), and object cloning (copy module)."`
     * `"In python_sandbox, remember: no class inheritance, no 'yield' generators, and no 'del' statement (use .pop() for dicts)."`

3. **Self-Healing Interceptor**:
   * Обновить подсказку для `ModuleNotFoundError`:
     ```ts
     actionableHint =
       "\n[Monty Hint]: External packages (numpy, pandas, requests) and unsupported stdlib modules (csv, heapq, hashlib, uuid, io, urllib) are not available in python_sandbox. Use the 'bash' tool if you need them.";
     ```

4. **Документация (`README.md`)**:
   * Обновить таблицы поддерживаемых и неподдерживаемых модулей в `README.md`.
   * Добавить примеры использования `random` и `complex`.

---

### Шаг 5. Настройка `osPolicy` (безопасный `sleep` и энтропия)

В вызове `pool.checkout()` в [`extensions/monty-sandbox.ts`](file:///home/blackzeshi/Code/TS/pi-monty-sandbox/extensions/monty-sandbox.ts):
* Проверить конфигурацию `osPolicy`:
  * По умолчанию Monty 1.1.0 использует `sleep: 'system'` с ограничением 10 секунд (`sleepSystemMaxSecs`).
  * Для предотвращения блокировки интерактивного интерфейса при случайном `time.sleep(100)` можно явно зафиксировать лимит:
    ```ts
    osPolicy: {
      sleep: "system",
      sleepSystemMaxSecs: 5, // Максимум 5 секунд сна за один вызов
    },
    ```

---

### Шаг 6. Расширение набора тестов (`test/test-sandbox.ts`)

Добавить новые проверки в [`test/test-sandbox.ts`](file:///home/blackzeshi/Code/TS/pi-monty-sandbox/test/test-sandbox.ts):

1. **Unit-тесты `formatResult`**:
   * Комплексные числа: `{ __monty_type__: "Complex", real: 1, imag: 2 }` ➔ `"(1+2j)"`.
   * Чисто мнимые числа: `{ __monty_type__: "Complex", real: 0, imag: 5 }` ➔ `"5j"`.
   * Ellipsis: `{ __monty_type__: "Ellipsis" }` ➔ `"..."`.
2. **E2E тест `random`**:
   * Выполнение сниппета:
     ```python
     import random
     random.seed(42)
     [random.randint(1, 100) for _ in range(3)]
     ```
   * Проверка детерминированного совпадения результатов.
3. **E2E тест `time`**:
   * Выполнение:
     ```python
     import time
     t1 = time.time()
     time.sleep(0.01)
     t1 > 0
     ```
   * Проверка возврата `True`.
4. **E2E тест `copy`**:
   * Выполнение:
     ```python
     import copy
     a = [1, [2, 3]]
     b = copy.deepcopy(a)
     b[1][0] = 99
     a[1][0] == 2
     ```
   * Проверка возврата `True`.
5. **E2E тест комплексных чисел**:
   * Выполнение `1 + 2j` и проверка вывода `--> (1+2j)`.
6. **Обновление теста подсказок**:
   * Заменить проверку ошибки `import numpy` (остаётся) и вместо отсутствующего ранее `random` проверить `import hashlib`.

---

### Шаг 7. Верификация и релиз

1. **Проверка компиляции TypeScript**:
   ```bash
   npm run typecheck
   ```
2. **Прогон всех тестов**:
   ```bash
   npm test
   ```
3. **Smoke-тест расширения в окружении Pi**:
   ```bash
   pi -e .
   ```
4. **Бамп версии пакета**:
   * Увеличить версию в `package.json` до `0.3.0`.
   * Зафиксировать изменения в git.

---

## 3. Чеклист выполнения

- [ ] **Шаг 1**: Обновить `@pydantic/monty` до `^1.1.0` в `package.json` и выполнить `npm install`.
- [ ] **Шаг 2**: Заменить `maxDurationSecs` на `maxFeedDurationSecs` в `extensions/monty-sandbox.ts` и `spike-bridge.mjs`.
- [ ] **Шаг 3**: Добавить сериализацию `Complex`, `Ellipsis` и временных типов в `formatResult`.
- [ ] **Шаг 4**: Обновить `description`, `promptGuidelines` и `actionableHint` (разрешить `random`, `time`, `copy`, `complex`).
- [ ] **Шаг 5**: Настроить безопасный `osPolicy` (лимит `sleepSystemMaxSecs: 5`).
- [ ] **Шаг 6**: Расширить `test/test-sandbox.ts` тестами для `random`, `time`, `copy`, `complex` и обновлённых подсказок.
- [ ] **Шаг 7**: Обновить `README.md` (документация новых возможностей).
- [ ] **Шаг 8**: Проверить `npm run typecheck` и убедиться в успешном прохождении всех тестов (`npm test`).
- [ ] **Шаг 9**: Обновить версию пакета до `0.3.0` в `package.json`.
