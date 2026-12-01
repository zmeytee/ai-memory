# ai-memory — общая автопамять для Kimi Code и Pi

Единый standalone-репозиторий структурированной памяти. Общий core находится в `shared/`, а хостовые механизмы — в `adapters/<host>/`, по той же схеме, что и `team`. Изменяемые данные всегда находятся вне плагина в `${AI_HARNESS_HOME:-~/.ai-memory}`.

| Хост | Как подключается | Адаптер |
|---|---|---|
| Kimi Code CLI/Desktop | `kimi.plugin.json`, ID `memory-kimi` | `adapters/kimi/` |
| Pi | `package.json`, Pi package `ai-memory` | `adapters/pi/extension.ts` (`memory-pi`) |

Kimi загружает только свои Skills, commands, hooks и system prompt. Pi загружает только явно указанный extension. Отдельные репозитории для каждого хоста и GitHub Releases не нужны. В Claude Code используется его собственная память; этот пакет не добавляет туда plugin manifest.

## Что делает общий core

- Загружает ограниченные `MEMORY.md`, а поиск возвращает top-K тем вместо всего архива.
- Хранит темы как Markdown с JSON frontmatter; per-scope SQLite FTS5 — восстанавливаемый инкрементальный индекс, не источник истины.
- Поддерживает revisions, snapshots, merge, conflict, supersede, archive, aliases, anchors, confidence и review flags.
- Отклоняет secret-like content, молчаливую перезапись существующей темы и обновление без `expected_revision`.
- Сериализует записи между процессами через SQLite transactions и файловую координацию.
- Сохраняет ограниченные observations и отложенные checkpoint requests без копирования транскриптов.

Уровни чтения: L0 — ограниченный `MEMORY.md`; L1 — top-K по задаче; L2 — 1–3 полные темы; L3 — история и архив по явному запросу. `CATALOG.md` содержит полный список активных ссылок и не загружается целиком без необходимости.

## Области памяти

- `global` — общие предпочтения, решения и проверенные знания, не привязанные к конкретному проекту.
- `project` — решения и факты текущего проекта. Корень, подпапки и связанные worktree обычного Git-клона используют один project id. Отдельные клоны автоматически не связываются.
- `auto` при поиске и чтении — общая память плюс память текущего проекта, без тем соседних проектов. При checkpoint выбирается один scope; по умолчанию — `project`.

## Runtime и зависимости

Нужен **Node.js 24+** на PATH. Kimi запускает `.ts` напрямую через Node.js, а Pi загружает TypeScript-расширение своим загрузчиком. Используются встроенные `node:sqlite`, `node:fs`, `node:crypto` и `node:zlib`. Сборка и npm runtime-зависимости не требуются. Типы API Pi нужны только для проверки при разработке.

Git необязателен: он объединяет worktree в один project id; без Git идентификатором служит текущий каталог.

`setup` проверяет версию Node.js и реально создаёт in-memory FTS5-таблицу. Плагин ничего не устанавливает, не меняет PATH и не записывает пути к runtime. При несовместимой среде показывает `issues` и ссылку на установку Node.js 24+. Системная установка выполняется только после подтверждения пользователя.

`AI_HARNESS_HOME` задаёт общий корень памяти. Оставьте значение по умолчанию `~/.ai-memory` на всех хостах, чтобы Kimi и Pi читали и изменяли одну память, а не два отдельных архива.

Начиная с 0.6.0 этот каталог выделен только для плагина памяти. При обновлении с 0.5.0 прежний `~/.ai-harness` автоматически не удаляется. Чтобы временно продолжить использовать его без миграции, задайте `AI_HARNESS_HOME=$HOME/.ai-harness`. Для перехода копируйте durable `memory/`, `config.json` и HANDOFF в новый корень, затем выполните `node shared/run.ts reindex`; live SQLite и session state не копируются.

## Установка в Kimi Code

```text
/plugins install https://github.com/zmeytee/ai-memory
/reload
/memory-kimi:setup
```

Из локального клона для разработки:

```text
/plugins install <абсолютный-путь-к-репозиторию>
/reload
/memory-kimi:setup
```

Kimi работает с managed-копией. После изменения исходников плагин нужно переустановить или обновить. Версия указывается в `kimi.plugin.json` и совпадает с `package.json`.

### Skills и команды Kimi

```text
/memory-kimi:setup
/memory-kimi:checkpoint
/memory-kimi:search <запрос>
/memory-kimi:maintenance
/memory-kimi:doctor
```

Skills: `/skill:memory-kimi:memory-search`, `/skill:memory-kimi:memory-checkpoint`, `/skill:memory-kimi:memory-maintenance`, `/skill:memory-kimi:memory-doctor`, `/skill:memory-kimi:memory-setup`. Модель вызывает их по реальной потребности; это модельное поведение, а не детерминированная гарантия.

Встроенный `coder` может сам искать прежние решения и сохранять новые через Skill. Пользовательский agent с собственным шаблоном должен включать `${plugin_sections}` и разрешать инструмент Skill. Если `${base_prompt}` уже содержит plugin block, повторно добавлять его не нужно. Встроенные профили плагин не заменяет.

## Установка в Pi

```bash
pi install git:github.com/zmeytee/ai-memory
pi list
pi update --extensions
```

После установки перезапустите Pi или выполните `/reload`. Проверка внутри Pi:

```text
/memory:setup
/memory:doctor
```

Обновление одного пакета: `pi update git:github.com/zmeytee/ai-memory`. Canonical `git:` source также обеспечивает явное имя `zmeytee/ai-memory:adapters/pi/extension.ts` в списке Extensions; `https://` Pi может отображать просто как `extension.ts`. Локальная проверка без изменения личных настроек: `pi --agent-dir /tmp/ai-memory-agent install /абсолютный/путь/к/ai-memory`.

### Pi tools

- `memory_search` — `query`, `scope`, `limit`, `includeArchived`; узкий поиск по общей и проектной памяти.
- `memory_read` — точный `id` из результатов поиска; произвольный путь к файлу не принимается. Core дополнительно проверяет canonical path внутри выбранного scope.
- `memory_checkpoint` — сохранение JSON `proposal` с операциями `upsert`, `conflict`, `archive`, `merge`, либо подтверждение автозапроса без записи. Проект и сессия берутся из контекста Pi. Формат предложения: [`shared/proposal-format.md`](shared/proposal-format.md).

При первом запуске агента extension собирает ограниченный снимок памяти и сохраняет ту же секцию при следующих запросах через `systemPromptOptions.sections`, не заменяя системный промпт. Pi не добавляет повторное обновление для неизменной секции. При новой сессии, возобновлении или `/reload` снимок строится заново; свежие темы доступны через `memory_search`. Дочерние Pi-сессии не отключаются: инструменты памяти доступны и там, если runner наследует пакет и разрешает эти tools.

Pi наблюдает только успешные `edit`/`write`: на `tool_execution_start` временно сохраняется путь, на `tool_execution_end` — ограниченное событие, после чего временная запись удаляется. Содержимое правок и результаты инструментов не сохраняются.

Перед compaction сохраняется сигнал к checkpoint без чтения транскрипта. При значимых событиях подсказка автопамяти добавляется только к уже запланированному запросу модели. Она не записывается как сообщение сессии и не запускает продолжение после итога, в том числе в `--print`. Если нового запроса нет, события остаются на следующие запросы той же сессии.

Для записи передайте `request_id` вместе с `proposal`; если сохранять нечего — передайте `request_id` и `outcome: "no_durable_knowledge"` без `proposal`. В обоих случаях подтверждаются только события этого запроса. За один запуск агента предлагается не больше одного набора событий; неподтверждённый запрос можно повторить после cooldown в следующем запуске. Ручное сохранение без `request_id` работает, но не закрывает активный автозапрос. При shutdown модель не вызывается.

## Автоматический checkpoint в Kimi

Hooks накапливают Edit/Write/FetchURL/WebSearch без содержимого файлов и запросов. Stop hook запрашивает checkpoint только после значимых событий, не после каждого сообщения. PreCompact сохраняет уже оформленный HANDOFF и ставит отложенный запрос. SubagentStop оставляет сигнал основной сессии без чтения результата сабагента.

Настройки в `~/.ai-memory/config.json`:

```json
{
  "auto_checkpoint": true,
  "min_edit_events": 1,
  "min_research_events": 3,
  "min_subagent_events": 1,
  "request_cooldown_seconds": 900,
  "max_observation_events": 200,
  "max_topic_chars": 6000,
  "max_index_bytes": {"global": 8192, "project": 12288},
  "task_pattern": "\\b[A-Z][A-Z0-9]{1,19}-\\d+\\b"
}
```

`auto_checkpoint: false` отключает автоматические запросы, но ручные search/checkpoint/maintenance продолжают работать. После записи или при отсутствии durable knowledge нужно выполнить выданную Stop hook команду `ack`; пустую память ради ack не создавайте.

## CLI общего core

Из корня репозитория, без сборки:

```bash
node shared/run.ts setup --json
node shared/run.ts init
node shared/run.ts context --cwd /path/to/project --query "текущая задача"
node shared/run.ts search "диспетчер" --cwd /path/to/project --scope auto
node shared/run.ts doctor
node shared/run.ts reindex
node shared/run.ts compact-history --keep-revisions 20
node shared/run.ts migrate-v2 --dry-run
node shared/run.ts migrate-v2 --apply
```

Старые `shared/run.mjs`, `shared/memory_lib.mjs` и `shared/fs_lib.mjs` оставлены как входы для существующих скриптов. Они перенаправляют в TypeScript-реализацию; новая интеграция использует `.ts`.

## Хранение и перенос

```text
~/.ai-memory/
├── memory/
│   ├── global/{MEMORY.md,CATALOG.md,topics/,archive/,history/}
│   └── projects/{registry.json,<project-id>/}
├── state/
│   ├── observations/
│   ├── sessions/
│   ├── proposals/
│   ├── indexes/<scope>.sqlite
│   └── coordination.sqlite
├── config.json
└── HANDOFF-KIMI.md
```

Markdown — источник истины. `MEMORY.md` ограничен; архив в обычный поиск не входит. Изменения сохраняются в `history/events.jsonl` и snapshots. `compact-history` оставляет последние 20 snapshots как Markdown, старые проверяет gzip и переносит в `history/archive/YYYY/`.

SQLite-файлы можно восстановить командой `node shared/run.ts reindex`. Между устройствами переносите durable Markdown и конфигурацию, а не live SQLite или временное состояние сессий. Перенос без привязки к локальным путям — отдельный этап в [плане развития](docs/roadmap.md).

Исправление project id для подпапок не переносит существующие темы. Если старая версия записала их под ошибочным id, они остаются в прежнем scope; не объединяйте такие scope без проверки принадлежности тем.

## Структура репозитория

```text
shared/                 # MemoryStore, SQLite, observations, runtime, proposal format
adapters/kimi/          # Skills, commands, hooks, system prompt
adapters/pi/            # Pi extension, tools, commands, lifecycle
kimi.plugin.json        # Только Kimi-адаптер
package.json            # Только Pi extension и общие метаданные
tests/memory/           # Core и Kimi regression tests
tests/pi/               # Pi tools и lifecycle tests
```

## Тесты

```bash
npm test
```

Тесты используют Node.js и временные каталоги; реальная память пользователя не читается. Для строгой проверки TypeScript на машине разработки: `npm ci --ignore-scripts`, затем `npm run typecheck`. Эти зависимости не нужны для установки плагина. Для разработки дополнительно проверяются локальная package-установка Pi и реальный вызов tools с временными `AI_HARNESS_HOME` и session storage.
