# Инженерный план разработки и публикации расширения `pi-monty-sandbox`

Архитектура расширений **pi-coding-agent** поддерживает официальный формат пакетов (**Pi Packages**). Pi умеет автоматически регистрировать инструменты, команды, навыки и темы из npm-пакетов или Git-репозиториев через встроенный менеджер пакетов (`pi install npm:<name>`). Пакеты с ключевым словом `pi-package` автоматически отображаются в официальном каталоге [pi.dev/packages](https://pi.dev/packages).

Ниже представлен детальный план, составленный с учетом официальной документации Pi ([pi.dev/docs/latest/extensions](https://pi.dev/docs/latest/extensions)) и особенностей архитектуры Rust-рантайма Pydantic Monty.

---

### Анализ ключевых исправлений и требований документации Pi

1. **Жизненный цикл фоновых процессов и `session_shutdown`**:
   * Согласно документации Pi, фабрика расширения может вызываться в контекстах без запуска активной сессии (например, при `pi --list-models`).
   * **Правило Pi**: *«Do not start background resources such as processes, sockets, file watchers, or timers from the factory. Defer background resource startup until session_start or the command/tool/event that needs the resource. Register an idempotent session_shutdown handler to close any session-scoped resources you start.»*
   * Пул воркеров Monty инициализируется **лениво** при первом обращении, а при завершении сессии закрывается через событие `session_shutdown`, предотвращая утечку zombie-процессов при выходе или вызове `/reload`.
2. **Интеграция с системным промптом (`promptSnippet` и `promptGuidelines`)**:
   * Для того чтобы LLM видела кастомный инструмент в секции `Available tools` системного промпта, необходимо объявить **`promptSnippet`** (однострочное описание). Без него инструмент отсутствует в перечне инструментов по умолчанию.
   * Для секции `Guidelines` системного промпта задаются **`promptGuidelines`**. По правилам Pi: *каждое правило обязано явно упоминать имя инструмента от третьего лица* (например: `Use python_sandbox when...`, а не `Use this tool...`), так как они склеиваются в общий список.
3. **Сигнализация об ошибках (Error Handling contract)**:
   * По контракту Pi: *«To mark a tool execution as failed (sets `isError: true` on the result and reports it to the LLM), **throw an error from execute**. Returning a value never sets the error flag regardless of what properties you include in the return object.»*
   * Если код Python падает с ошибкой синтаксиса, тайпчека или времени выполнения, метод `execute` должен бросать `Error`, чтобы Pi пометил результат статусом ошибки (`isError: true`) и подсветил его соответствующим стилем в TUI.
4. **Кастомный TUI-рендеринг (`renderCall` и `renderResult`)**:
   * Использование компонентов из `@earendil-works/pi-tui` для красивого компактного отображения запуска Python (подсветка вызова, стриминг выполнения и подсветка ошибок/результатов).
5. **Актуальные пакеты экосистемы Pi**:
   * Ядро: **`@earendil-works/pi-coding-agent`** (пакет `@mariozechner/pi-coding-agent` устарел и заморожен на версии 0.73.1).
   * Схемы: **`typebox`** (вместо `@sinclair/typebox`).
   * UI: **`@earendil-works/pi-tui`**.
6. **Версия и публикация `@pydantic/monty`**:
   * Версия в npm: **`^0.0.23`** (версии `0.1.0` не существует).
   * Конструктор `new Monty()` приватный — пул создается через `await Monty.create({ ... })`.
7. **Перехват вывода `print()`**:
   * Использование `CollectString` из `@pydantic/monty` и real-time передача вывода в интерфейс Pi через коллбэк `onUpdate`.
8. **Нативные лимиты песочницы**:
   * Защита от бесконечных циклов (`while True: pass`) и OOM через встроенные параметры Monty: `limits: { maxDurationSecs, maxMemory }` и `requestTimeout` на пуле.

---

### Этап 1. Подготовка структуры репозитория

Pi поддерживает автообнаружение расширений из каталога `extensions/` либо явное указание точки входа в секции `"pi"` файла `package.json`.

```bash
mkdir pi-monty-sandbox
cd pi-monty-sandbox
npm init -y
```

Рекомендуемая структура:

```text
pi-monty-sandbox/
├── extensions/
│   └── monty-sandbox.ts   # Точка входа расширения (инструмент + команды + рендереры)
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```

> **Примечание:** Pi использует встроенный загрузчик `jiti`, поэтому файлы `.ts` внутри `extensions/` исполняются напрямую без отдельной предварительной компиляции в `dist/`. Директория `extensions/` и `README.md` включаются в поле `"files"` в `package.json`.

---

### Этап 2. Настройка `package.json` и зависимостей

В `package.json` необходимо:

1. Задать `"type": "module"`.
2. Указать `keywords: ["pi-package", "pi-coding-agent", ...]` для каталога [pi.dev/packages](https://pi.dev/packages).
3. Добавить манифест `"pi"` с точкой входа и метаданными карточки превью.
4. Задать правильные `peerDependencies` (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`).
5. Указать зависимость `@pydantic/monty` актуальной версии `^0.0.23`.

Пример `package.json`:

```json
{
  "name": "pi-monty-sandbox",
  "version": "0.1.0",
  "description": "Safe Python execution sandbox for Pi coding agent powered by Pydantic Monty (Rust VM)",
  "type": "module",
  "license": "MIT",
  "keywords": [
    "pi-package",
    "pi-coding-agent",
    "sandboxing",
    "monty",
    "python",
    "repl"
  ],
  "homepage": "https://github.com/username/pi-monty-sandbox#readme",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/username/pi-monty-sandbox.git"
  },
  "files": [
    "extensions",
    "README.md"
  ],
  "pi": {
    "extensions": [
      "./extensions/monty-sandbox.ts"
    ]
  },
  "dependencies": {
    "@pydantic/monty": "^0.0.23"
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "*",
    "@earendil-works/pi-tui": "*",
    "typebox": "*"
  },
  "devDependencies": {
    "@earendil-works/pi-coding-agent": "latest",
    "@earendil-works/pi-tui": "latest",
    "@types/node": "^20.0.0",
    "typebox": "latest",
    "typescript": "^5.5.0"
  }
}
```

Конфигурация `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": ["extensions/**/*"]
}
```

---

### Этап 3. Реализация расширения (`extensions/monty-sandbox.ts`)

В коде реализованы:

* Ленивая инициализация пула `Monty` с защитой от запуска ресурсов во время импорта.
* Корректный перехват `session_shutdown` для очистки пула и завершения воркеров.
* Настройки `promptSnippet` и `promptGuidelines` согласно руководству [pi.dev/docs/latest/extensions](https://pi.dev/docs/latest/extensions).
* Непрерывная REPL-сессия с переменными между шагами + сброс по `reset_session: true` и команде `/pyreset`.
* Сбор вывода `print()` через `CollectString` и стриминг через `onUpdate`.
* Нативные лимиты ресурсов `limits: { maxDurationSecs, maxMemory }` и `requestTimeout`.
* Корректная сигнализация об ошибках через `throw new Error(...)` с форматированием диагностик тайпчекера `err.display()` и трассировок Python.
* Кастомный TUI-рендеринг `renderCall` и `renderResult` через `@earendil-works/pi-tui`.

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  Monty,
  CollectString,
  MontyError,
  MontyTypingError,
  MontyCrashedError,
  type MontySession,
} from "@pydantic/monty";

export default function montySandboxExtension(pi: ExtensionAPI) {
  let montyPool: Monty | null = null;
  let montyPoolPromise: Promise<Monty> | null = null;
  let currentSession: MontySession | null = null;

  // Ленивая инициализация пула воркеров (не запускаем при импорте фабрики)
  async function getMontyPool(): Promise<Monty> {
    if (montyPool) return montyPool;
    if (!montyPoolPromise) {
      montyPoolPromise = Monty.create({
        minProcesses: 1,
        // Жесткий таймаут ответа протокола воркера в секундах
        requestTimeout: 30,
      }).then((pool) => {
        montyPool = pool;
        return pool;
      });
    }
    return montyPoolPromise;
  }

  // Получение или сброс REPL-сессии
  async function getOrCreateSession(reset = false, timeoutMs = 5000): Promise<MontySession> {
    const pool = await getMontyPool();

    if (reset && currentSession) {
      try {
        await currentSession.close();
      } catch {
        // игнорируем ошибку закрытия
      }
      currentSession = null;
    }

    if (!currentSession) {
      const maxDurationSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
      currentSession = await pool.checkout({
        typeCheck: true,
        limits: {
          maxDurationSecs,
          maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
        },
      });
    }
    return currentSession;
  }

  // Корректное завершение ресурсов по завершению сессии Pi
  pi.on("session_shutdown", async () => {
    if (currentSession) {
      try {
        await currentSession.close();
      } catch {
        // игнорируем
      }
      currentSession = null;
    }
    if (montyPool) {
      try {
        await montyPool.close();
      } catch {
        // игнорируем
      }
      montyPool = null;
      montyPoolPromise = null;
    }
  });

  // Пользовательская команда /pyreset в интерфейсе Pi
  pi.registerCommand("pyreset", {
    description: "Reset Python Monty sandbox session (clears variables and state)",
    handler: async (_args, ctx) => {
      if (currentSession) {
        try {
          await currentSession.close();
        } catch {
          // игнорируем
        }
        currentSession = null;
      }
      ctx.ui.notify("Python Monty sandbox session reset.", "info");
    },
  });

  // Регистрация инструмента для модели
  pi.registerTool({
    name: "python_sandbox",
    label: "Safe Python Sandbox (Monty)",
    description:
      "Execute Python code safely in a high-performance Rust sandbox (Pydantic Monty). " +
      "Variables and functions persist across calls in the current session. " +
      "Use reset_session=true to start with a fresh environment. " +
      "Code executed here has NO direct access to host network, environment variables, or host filesystem.",
    promptSnippet: "Execute Python code safely in a sandboxed Rust VM (Monty)",
    promptGuidelines: [
      "Use python_sandbox for data transformations, math calculations, regex parsing, and algorithmic reasoning.",
      "Use python_sandbox instead of bash when executing pure Python code without host filesystem or external network dependencies.",
    ],
    parameters: Type.Object({
      code: Type.String({ description: "Python code to execute" }),
      timeout_ms: Type.Optional(
        Type.Integer({
          description: "Execution timeout in milliseconds (default 5000)",
          default: 5000,
        })
      ),
      reset_session: Type.Optional(
        Type.Boolean({
          description: "Reset sandbox state before execution (default false)",
          default: false,
        })
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      const timeoutMs = params.timeout_ms || 5000;
      let session: MontySession;

      try {
        session = await getOrCreateSession(params.reset_session, timeoutMs);
      } catch (err: any) {
        throw new Error(`Failed to initialize Monty sandbox: ${err?.message || String(err)}`);
      }

      const stdout = new CollectString();
      let timer: NodeJS.Timeout | null = null;

      try {
        // Защитный таймер со стороны Node.js
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Execution timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        });

        // Обработка сигнала прерывания от пользователя
        const cancelPromise = new Promise<never>((_, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(new Error("Execution aborted by user"));
            } else {
              signal.addEventListener(
                "abort",
                () => reject(new Error("Execution aborted by user")),
                { once: true }
              );
            }
          }
        });

        // Запуск кода с перехватом print и стримингом вывода через onUpdate
        const executionPromise = session.feedRun(params.code, {
          printCallback: (stream, text) => {
            stdout.write(stream, text);
            if (onUpdate) {
              onUpdate({
                content: [{ type: "text", text: stdout.output }],
                details: { status: "running" },
              });
            }
          },
        });

        const result = await Promise.race([
          executionPromise,
          timeoutPromise,
          cancelPromise,
        ]);

        let output = stdout.output;
        if (result !== undefined) {
          const resultStr = String(result);
          output = output ? `${output}\n--> ${resultStr}` : resultStr;
        }

        output = output.trim();
        if (!output) {
          output = "Execution completed successfully (no output).";
        }

        return {
          content: [{ type: "text", text: output }],
          details: { status: "success", hasValue: result !== undefined },
        };
      } catch (err: any) {
        // При критическом падении, таймауте или прерывании сбрасываем сессию
        if (
          err instanceof MontyCrashedError ||
          err?.message?.includes("timed out") ||
          err?.message?.includes("aborted")
        ) {
          try {
            await session.close();
          } catch {
            // игнорируем
          }
          currentSession = null;
        }

        let errorMessage = "";
        if (err instanceof MontyTypingError) {
          errorMessage = `Python Typing Error:\n${err.display()}`;
        } else if (err instanceof MontyError) {
          errorMessage = `Python Runtime Error:\n${err.display("traceback")}`;
        } else {
          errorMessage = `Sandbox Execution Error: ${err?.message || String(err)}`;
        }

        if (stdout.output.trim()) {
          errorMessage = `Standard Output:\n${stdout.output}\n\n${errorMessage}`;
        }

        // По контракту Pi бросаем Error для установки флага isError: true
        throw new Error(errorMessage);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    // Кастомный рендеринг заголовка вызова инструмента в TUI
    renderCall(args, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const code = (args.code || "").trim();
      const firstLine = code.split("\n")[0] || "";
      const preview = firstLine.length > 50 ? firstLine.slice(0, 47) + "..." : firstLine;
      text.setText(
        theme.fg("toolTitle", theme.bold("python_sandbox ")) +
        theme.fg("dim", preview)
      );
      return text;
    },

    // Кастомный рендеринг результата в TUI
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "⏳ Executing Python in Monty sandbox..."), 0, 0);
      }
      if (context.isError) {
        const errText = result.content[0]?.text || "Execution error";
        return new Text(theme.fg("error", `✗ ${errText}`), 0, 0);
      }
      const outputText = result.content[0]?.text || "";
      if (!expanded && outputText.length > 200) {
        return new Text(theme.fg("success", "✓ ") + theme.fg("dim", `${outputText.slice(0, 197)}...`), 0, 0);
      }
      return new Text(theme.fg("success", "✓ ") + theme.fg("muted", outputText), 0, 0);
    },
  });
}
```

---

### Этап 4. Локальная разработка и тестирование

#### 4.1. Установка зависимостей

```bash
cd /home/blackzeshi/Code/TS/pi-monty-sandbox
npm install
```

> **Тестирование с локальным репозиторием Monty:**
> Для работы с локальной версией из `/home/blackzeshi/Git/monty/crates/monty-js`:
>
> ```bash
> npm link /home/blackzeshi/Git/monty/crates/monty-js
> ```
>
> Перед публикацией верните npm-зависимость: `npm install @pydantic/monty@^0.0.23`.

#### 4.2. Быстрое тестирование без установки (`-e`)

Pi поддерживает запуск расширений «на лету» без изменения настроек:

```bash
pi -e ./extensions/monty-sandbox.ts
# или вся директория:
pi -e .
```

#### 4.3. Тестирование установки пакета в проект (`pi install -l`)

```bash
mkdir -p ~/projects/test-pi-sandbox
cd ~/projects/test-pi-sandbox
pi install /home/blackzeshi/Code/TS/pi-monty-sandbox -l --approve
```

#### 4.4. Проверка работы инструмента в диалоге

1. Запустите `pi`.
2. Нажмите `Ctrl+O` и убедитесь, что инструмент `python_sandbox` зарегистрирован и активен.
3. Проверьте выполнение скрипта:
   > *"Вычисли с помощью python_sandbox первые 10 чисел Фибоначчи и распечатай их"*
4. Проверьте сохранение состояния сессии (REPL):
   > *"Сохрани в переменную x значение 42 через python_sandbox"*
   > *"Умножь x на 2 через python_sandbox"*
5. Проверьте обработку ошибок и таймаута:
   > *"Выполни синтаксически неверный код в python_sandbox"*
   > *"Запусти бесконечный цикл while True: pass с таймаутом 1500 мс"*

---

### Этап 5. Подготовка к публикации и релиз на `pi.dev/packages`

1. **Создание качественного README.md**:
   Укажите описание песочницы, примеры использования, список параметров инструмента и скриншот/демо.
2. **Медиа-превью для каталога [pi.dev/packages](https://pi.dev/packages)**:
   В каталоге карточка пакета отображает превью. Добавьте ссылку на демонстрационное изображение или видео в манифест `pi` в `package.json`:

   ```json
   "pi": {
     "extensions": ["./extensions/monty-sandbox.ts"],
     "image": "https://raw.githubusercontent.com/username/pi-monty-sandbox/main/assets/preview.png"
   }
   ```

3. **Проверка содержимого пакета перед отправкой**:

   ```bash
   npm pack --dry-run
   ```

   Убедитесь, что в пакет входят только:
   * `extensions/monty-sandbox.ts`
   * `package.json`
   * `README.md`
4. **Публикация в npm Registry**:

   ```bash
   npm login
   npm publish --access public
   ```

   После публикации бот каталога `pi.dev` автоматически обнаружит пакет по ключевому слову `pi-package` и добавит его в листинг [pi.dev/packages](https://pi.dev/packages).

---

### Этап 6. Установка и использование конечными пользователями

После публикации в npm любой пользователь Pi сможет установить инструмент штатными командами:

* **Глобально для всех проектов**:

  ```bash
  pi install npm:pi-monty-sandbox
  ```

* **Только в рамках конкретного проекта**:

  ```bash
  pi install npm:pi-monty-sandbox -l
  ```

* **Запуск разово без установки**:

  ```bash
  pi -e npm:pi-monty-sandbox
  ```

---

## Этап 7. Read-only bridge (v0.2.0)

**Цель**: опциональный мост read-only тулов pi (`read`/`grep`/`find`/`ls`) в песочницу как Python-функции — модель может зациклить/отфильтровать/агрегировать их в одном сниппете, не тратя model round-trip на каждый вызов. Промежуточные данные не попадают в контекст модели — только то, что код `print()`-ит.

**Проверенные предпосылки** (spike `spike-bridge.mjs`, monty 0.0.23):

* `externalLookup` в `feedRun` — host-функции вызываются из кода во время исполнения; kwargs приходят в JS последним аргументом как plain-object, positional — по порядку; топ-левел `await` и `asyncio.gather` работают.
* Host-ошибка доезжает до Python как ловимый `Exception` с сообщением.
* `MountDir({ mode: "read-only" })`: `open()`/`os.listdir` работают, запись бросает `MontyRuntimeError`; pathlib-сабсет monty ограничен (`Path.rglob` нет).
* Тайп-чек (`ty`) не знает про имена из `externalLookup` — типы аргументов бриджа проверяются только в рантайме (stub-типизация — отдельная фича на будущее).

**Дизайн**:

* Только read-only: `read`/`grep`/`find`/`ls` — те же тулзы, что агент и так вызывает напрямую с host-привилегиями; attack surface не расширяется. `bash`/`edit`/`write`/сеть не бриджатся никогда.
* Opt-in через env-переменные (у pi-расширений нет декларативной конфигурации):
  * `PI_MONTY_BRIDGE=1` — мост тулов `read`/`grep`/`find`/`ls`;
  * `PI_MONTY_MOUNT_WORKSPACE=1` — read-only маунт воркспейса в `/workspace` (независимый флаг).
* `wrapPiTool(tool, { signal, onCall })`: positional-аргументы маппятся по схеме тула, trailing plain-object — kwargs; конфликт «дважды один аргумент» — ошибка; результат — склейка text-блоков content; host-ошибка → `Error("<name>() failed: ...")`; каждый вызов логируется `[bridge] <name>(...)` в стримящий stdout.
* Дефолтный `timeout_ms` при включённом бридже — 15000 (латентность host-тулов идёт в wall-clock `feedRun`).
* Описание тулзы и promptGuidelines дополняются сигнатурами бридж-тулов и паттерном `await read(...)` только когда флаг включён.
* Python-дики приходят в JS как `Map`, kwargs — как plain `Object`: различаем по `constructor === Object`.

**Чеклист**:

* [x] Spike: `externalLookup`, kwargs-конвенция, реальные pi-тулы, MountDir.
* [x] `wrapPiTool` + `createBridgeTools(cwd)` + env-флаги в `extensions/monty-sandbox.ts`.
* [x] Observability: `[bridge]`-строки в stdout-стрим, счётчик вызовов в `details`.
* [x] Кэшированный read-only маунт `/workspace`, закрытие в `session_shutdown`.
* [x] Условные description/promptGuidelines + дефолт таймаута 15000 при бридже.
* [x] Тесты `wrapPiTool` (positional/kwargs/конфликты/ошибки/логирование) в `test/test-sandbox.ts`.
* [x] README: секция конфигурации, обновлённая таблица «When to Use», security-заметка.
* [x] Версия 0.2.0, `npm run typecheck` + тесты зелёные.
