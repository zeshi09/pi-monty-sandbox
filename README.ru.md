# pi-monty-sandbox

[English](./README.md) | **Русский**

Безопасная и сверхбыстрая песочница для выполнения Python 3.15 в [Pi Coding Agent](https://pi.dev) на базе [Pydantic Monty](https://github.com/pydantic/monty) (`@pydantic/monty@^1.7.0` — изолированная Python VM на Rust).

Доступно в [каталоге пакетов Pi](https://pi.dev/packages).

> **Требования**: Node.js `>= 22.19` (требуется для `@earendil-works/pi-coding-agent@^0.85.1` и `@pydantic/monty@^1.7.0`).

## Возможности

- **Строгая изоляция**: код выполняется в изолированном дочернем процессе без прямого доступа к сети, переменным окружения и файловой системе хоста.
- **Stateful REPL**: переменные, функции, классы, датаклассы и импорты сохраняются между вызовами инструмента в рамках сессии.
- **Субмиллисекундная скорость**: практически мгновенный старт (~1–5 мс из прогретого пула воркеров) вместо секунд у Docker или микро-ВМ.
- **Богатое подмножество Python 3.15**: классы с наследованием, `@dataclass`, контекстные менеджеры `with`, `match`/`case`, `eval`/`exec`, `Decimal`, `complex`, `csv`, `tomllib`, `hashlib`, `bisect`, `statistics`, `fnmatch`, `random`, `time`, `copy` и `asyncio`.
- **Самовосстанавливающиеся подсказки (`[Monty Hint]`)**: понятные рекомендации при столкновении с реальными ограничениями песочницы (неподдерживаемые модули, `del`, `yield`, декораторы методов, `async for`/`async with`, группы исключений), направляющие LLM к рабочему решению.
- **Лимиты ресурсов**: настраиваемые таймауты и ограничения памяти внутри Rust VM (лимит RAM 128 МБ, per-call backstop + 1 с grace, бюджеты на суммарный `sleep` и количество host-вызовов).
- **Статическая проверка типов**: автоматический анализ синтаксиса и типов через встроенный в Monty [`ty`](https://docs.astral.sh/ty/) до запуска кода.
- **Стриминг вывода и кастомный TUI**: потоковый вывод `print()` (stdout/stderr) и вызовов `[bridge]` в TUI Pi с оформленными заголовками, телеметрией выполнения (`[4ms]`, `[18ms · 3 bridge · 12KB]`), индикатором выполнения и трейсбеками Python.
- **Передача данных без экранирования (`data` → `DATA`)**: передавайте JSON-объекты, массивы или сырые строки через параметр `data` — они попадут в глобальную переменную `DATA` без ручного экранирования кавычек в коде.
- **Конкурентный Read-only Bridge (опционально)**: пробрасывает встроенные read-only инструменты Pi (`read`, `grep`, `find`, `ls`) как `async`-функции Python (`await grep("TODO")`, `await asyncio.gather(...)`) с параллельной отправкой вызовов (`streamAsyncCalls: true`) и типизированными исключениями Python (`FileNotFoundError`, `PermissionError`, `TypeError`).
- **Монтирование воркспейса (`read-only` или `overlay`, опционально)**: монтирует рабочую директорию проекта в `/workspace` (по умолчанию `cwd`), благодаря чему `open()`, `pathlib.Path`, `os.listdir()` и импорт локальных `.py`-модулей работают напрямую — а режим `overlay` держит все записи строго в памяти.
- **Снапшоты и сброс сессии**: сохраняйте и откатывайте контрольные точки REPL командами `/pysnap [name]` и `/pyrestore [name]`, либо полностью сбрасывайте состояние (и записи `overlay`) через `/pyreset` или `reset_session: true`.

## Установка

Глобально в Pi:

```bash
pi install npm:pi-monty-sandbox
```

Локально в проект:

```bash
pi install npm:pi-monty-sandbox -l
```

Быстрый тест без установки:

```bash
pi -e npm:pi-monty-sandbox
```

## Когда использовать `python_sandbox`, а когда `bash`

| Задача | Рекомендуемый инструмент | Почему |
| --- | --- | --- |
| Математика, финансы (`Decimal`), статистика и комбинаторика | `python_sandbox` | Субмиллисекундное выполнение, точная десятичная арифметика, без побочных эффектов |
| Алгоритмы, ООП и проверка логики | `python_sandbox` | Безопасный черновик с сохранением состояния между шагами диалога |
| Парсинг и преобразование JSON / CSV / TOML / Regex | `python_sandbox` | Мгновенная обработка в памяти через `json`, `csv`, `tomllib`, `fnmatch`, `re` |
| Хеширование и бинарное кодирование | `python_sandbox` | Встроенные `hashlib`, `base64`, `binascii` |
| Поиск и агрегация по множеству файлов | `python_sandbox` (с бриджем) | Параллельный `asyncio.gather` по `grep`/`read`/`find`/`ls` в одном сниппете; в контекст модели попадает только то, что выведено через `print()` |
| Безопасные dry-run скрипты поверх файлов проекта | `python_sandbox` (`overlay`-маунт) | Чтение и запись в `/workspace` полностью в памяти без изменения файлов на диске хоста |
| Проверка асинхронной логики (`asyncio.run`, `gather`, `create_task`, `wait`) | `python_sandbox` | Встроенная поддержка корутин |
| Скрипты со сторонними пакетами (`numpy`, `pandas`, `requests`) | `bash` | В песочнице Monty нет доступа к pip / site-packages |
| Реальное редактирование файлов проекта или работа с Git | `bash` | Песочница Monty никогда не пишет на диск хоста |
| Сетевые запросы / обращение к API | `bash` | У песочницы Monty нет доступа к сети |

## Поддерживаемое подмножество Python

Monty реализует совместимое с CPython 3.15 подмножество языка для кода, генерируемого ИИ:

- **Поддерживаемый синтаксис**:
  - Функции, замыкания, `lambda`, `async`/`await`, `asyncio.run` / `gather` / `create_task` / `wait` / `sleep`
  - Классы с наследованием и `@dataclass`
  - Контекстные менеджеры `with` (`__enter__`/`__exit__`, файлы), `match`/`case` (PEP 634)
  - Генераторы списков/словарей/множеств, f-строки, `eval()`/`exec()`, `complex` (`1 + 2j`), `Decimal`, `Ellipsis`
- **Поддерживаемые модули стандартной библиотеки (30 модулей)**:
  `math`, `decimal`, `statistics`, `re`, `json`, `csv`, `tomllib`, `fnmatch`, `hashlib`, `base64`, `binascii`, `itertools`, `collections` (`deque`, `Counter`, `defaultdict`, `namedtuple`), `bisect`, `dataclasses`, `datetime`, `time`, `functools`, `pathlib`, `os` (операции с путями), `sys`, `typing`, `unicodedata`, `random`, `copy`, `asyncio`, `colorsys`, `keyword`, `stat`, `annotationlib`.
- **Неподдерживаемые модули**:
  Сторонние pip-пакеты (`numpy`, `pandas`, `requests` и т.д.) и отсутствующие модули stdlib: `io`, `heapq`, `string`, `textwrap`, `difflib`, `html`, `enum`, `uuid`, `urllib`, `contextlib`, `struct`, `logging`, `inspect`, `traceback`, `fractions`, `http`, `pickle`, `socket`, `subprocess`, `threading`, `zipfile`, `zlib` (при необходимости используйте `bash`).
- **Неподдерживаемый синтаксис**:
  Генераторы (`yield`), оператор `del` (используйте `dict.pop()`), декораторы методов (`@property`, `@classmethod`, `@staticmethod`), `super()` (вызывайте `Base.method(self, ...)`), `globals()`/`dir()` (используйте `locals()`), `bytearray`, `async for`, `async with`, группы исключений `try*`/`except*`, псевдонимы типов PEP 695 (`type`), наследование от встроенных исключений и нативных типов (например, `class MyError(Exception)`).
- **Ограничение `sleep`**:
  Один вызов `time.sleep()` / `asyncio.sleep()` ждёт не дольше 5 секунд и затем завершается досрочно (`time.sleep(10)` вернёт управление через ~5 с). Для реальных ожиданий используйте `bash`.

## Конфигурация

Опциональные функции включаются переменными окружения (в профиле оболочки или `~/.pi/agent/.env`):

| Переменная | Значения | По умолчанию | Эффект |
| --- | --- | --- | --- |
| `PI_MONTY_BRIDGE` | `1` / `true` / `yes` | выкл | Пробрасывает read-only инструменты Pi (`read`, `grep`, `find`, `ls`) в песочницу как `async`-функции Python. Поддерживает параллельный запуск (`streamAsyncCalls: true`), типизированные исключения Python (`FileNotFoundError`, `PermissionError`, `TypeError`) и логирование `[bridge] name(args)` в стрим. Дефолтный `timeout_ms` увеличивается до `15000`. |
| `PI_MONTY_MOUNT_WORKSPACE` | `1` / `true` / `yes` / `ro` / `read-only` | выкл | Монтирует воркспейс проекта в `/workspace` (дефолтный `cwd`) в режиме только для чтения. `open()`, `pathlib.Path`, `os.listdir()` и импорт локальных `.py` работают напрямую; любая запись вызывает `PermissionError`. |
| `PI_MONTY_MOUNT_WORKSPACE` | `overlay` | выкл | Монтирует воркспейс проекта в `/workspace` в режиме **in-memory overlay**: чтение видит реальные файлы проекта, а запись остаётся строго в памяти песочницы (диск хоста не затрагивается) и очищается при `/pyreset` или `reset_session: true`. |

> Любые другие значения `PI_MONTY_MOUNT_WORKSPACE` (включая `read-write`) намеренно игнорируются, чтобы исключить изменение файлов хоста.

## Сценарии и примеры

### 1. Точные финансовые расчёты (`Decimal`) и статистика

```python
from decimal import Decimal
import statistics

prices = [Decimal("19.99"), Decimal("4.50"), Decimal("12.75")]
tax = Decimal("0.0825")
total = sum(prices) * (1 + tax)
print(f"Итого с налогом: {total:.2f}")
print("Медиана цены:", statistics.median([float(p) for p in prices]))
total.quantize(Decimal("0.01"))  # --> Decimal('40.31')
```

### 2. Парсинг CSV / TOML и хеширование

```python
import csv, hashlib, tomllib

cfg = tomllib.loads('[service]\nname = "billing"\nretries = 3\n')
rows = list(csv.DictReader(["id,amount", "1,100", "2,250"]))
digest = hashlib.sha256(cfg["service"]["name"].encode()).hexdigest()[:12]
print(cfg["service"]["name"], sum(int(r["amount"]) for r in rows), digest)
```

### 3. Параллельная агрегация по файлам через бридж (`PI_MONTY_BRIDGE=1`)

Вместо ~30 отдельных вызовов инструментов, раздувающих контекст модели, один сниппет запускает запросы конкурентно через `asyncio.gather` и обрабатывает отсутствующие файлы стандартными исключениями Python:

```python
import asyncio

todo_hits, fixme_hits = await asyncio.gather(
    grep("TODO", path="src"),
    grep("FIXME", path="src"),
)

counts = {}
for line in (todo_hits + "\n" + fixme_hits).splitlines():
    if ":" in line:
        file = line.split(":")[0]
        counts[file] = counts.get(file, 0) + 1

for f, n in sorted(counts.items(), key=lambda kv: -kv[1])[:10]:
    print(f"{n:3} {f}")

try:
    extra = await read("OPTIONAL_NOTES.md")
except FileNotFoundError:
    extra = ""
```

### 4. Безопасный dry-run в `overlay`-маунте (`PI_MONTY_MOUNT_WORKSPACE=overlay`)

Проверка генераторов кода, преобразований файлов или сборки отчётов на реальном проекте без риска испортить файлы на диске:

```python
from pathlib import Path

readme = Path("/workspace/README.md").read_text()
Path("/workspace/preview_summary.txt").write_text(f"Строк: {len(readme.splitlines())}\n")
print(Path("/workspace/preview_summary.txt").read_text())
# Диск хоста не меняется; /pyreset или reset_session=True очищают overlay.
```

### 5. Многошаговый Stateful REPL

1. *«Определи функцию `calc_fib(n)` и класс `Tracker` в `python_sandbox`.»*
2. *«Вызови `calc_fib(20)` и обнови состояние `Tracker` на следующем шаге.»*
3. Выполните `/pyreset` (или передайте `reset_session: true`), когда понадобится чистое состояние.

## Спецификация инструмента `python_sandbox`

### Параметры

| Параметр | Тип | Описание | По умолчанию |
| --- | --- | --- | --- |
| `code` | `string` | Фрагмент чистого Python 3.15 для выполнения | *Обязательный* |
| `data` | `any` | Опциональные JSON-данные или сырая строка, передаваемые в глобальную переменную `DATA` до запуска | *Опциональный* |
| `timeout_ms` | `integer` | Таймаут выполнения в миллисекундах (`100`–`30000`) | `5000` (`15000` с бриджем) |
| `reset_session` | `boolean` | Очистить переменные, состояние и записи `overlay`, начав новую сессию REPL | `false` |

### Команды

- `/pyreset`: сбрасывает сессию Python REPL (очищает все определённые переменные, импортированные модули и in-memory записи `overlay`).
- `/pysnap [name]`: сохраняет бинарный снапшот текущей REPL-сессии (слот по умолчанию: `default`). Примечание: in-memory файлы `overlay` в снапшот REPL не входят.
- `/pyrestore [name]`: восстанавливает ранее сохранённый снапшот REPL в свежем воркере (поддерживается tab-автодополнение имён слотов), откатывая переменные Python и состояние проверки типов после `/pysnap`.

## Модель безопасности

По умолчанию в Pi нет встроенного сандбоксинга (встроенные `bash` и файловые инструменты работают с правами пользователя хоста). `pi-monty-sandbox` добавляет изолированный вычислительный слой для расчётов, парсинга данных, алгоритмов и запуска недоверенного Python-кода.

- **Read-only Bridge (`PI_MONTY_BRIDGE=1`)**: открывает только те read-only инструменты, которые агент и так может вызывать напрямую (`read`/`grep`/`find`/`ls`), с лимитом конкурентности (макс. 8) и вызовов за запуск (макс. 100). Учтите, что встроенные read-инструменты Pi имеют те же права чтения, что и при прямом вызове (включая пути вне `cwd` и файлы вроде `.env` / `.git/config`, доступные пользователю хоста). Изменяющие инструменты (`bash`, `edit`, `write`), переменные окружения и сеть никогда не пробрасываются.
- **Монтирование воркспейса (`PI_MONTY_MOUNT_WORKSPACE`)**: поддерживает только режимы `read-only` и in-memory `overlay`, обеспечиваемые Rust VM Monty (через capabilities `cap-std`). Режим `read-write` намеренно отключён, поэтому код в песочнице не может изменять файлы хоста. Учтите, что при включённом маунте файлы внутри `cwd` (включая `.env`) доступны на чтение.

## Лицензия

MIT
