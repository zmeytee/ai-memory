# memory-kimi

Отдельный плагин автопамяти **только для Kimi Code**, полностью на Node.js. Он не добавляет MCP, не переопределяет встроенных агентов и не входит в Claude marketplace. В Claude используется его собственная система памяти.

## Что делает

- Разделяет глобальные предпочтения и память проектов; все worktree одного Git-репозитория используют один project id.
- Загружает только ограниченные `MEMORY.md`, а поиск выдаёт top-K тем вместо всего архива.
- Хранит темы как Markdown с JSON frontmatter; per-scope SQLite FTS5 служит инкрементальным индексом, а не источником истины.
- Поддерживает revisions, snapshots, merge, conflict, supersede, archive, aliases, anchors, confidence и review flags.
- Накапливает служебные события Edit/Write/FetchURL/WebSearch без содержимого файлов и запросов. Stop hook запрашивает checkpoint только после значимых событий, не после каждого сообщения.
- PreCompact сохраняет уже оформленный HANDOFF и ставит отложенный checkpoint request; транскрипт не читается.
- SubagentStop оставляет отложенный сигнал основной сессии без чтения результата или транскрипта сабагента.
- Отклоняет secret-like content и молчаливую перезапись существующей темы.

Уровни чтения: L0 — ограниченный `MEMORY.md`; L1 — top-K по задаче; L2 — 1–3 полные темы; L3 — история и архив по явному запросу. `CATALOG.md` содержит полный список активных ссылок и не загружается целиком без необходимости.

## Runtime

Требуется только **Node.js 24+** на PATH. Используются встроенные модули `node:sqlite`, `node:fs`, `node:crypto` и `node:zlib`; npm-зависимостей и отдельных language runtimes нет.

Git необязателен. Он объединяет worktree в один project id; без Git используется идентификатор текущего каталога.

`setup` проверяет версию Node.js и реально создаёт in-memory FTS5-таблицу. Ничего не устанавливает, не меняет PATH и не записывает пути к runtime. При несовместимой среде показывает `issues` и ссылку на установку Node.js 24+. Системная установка выполняется только после подтверждения пользователя.

Установка плагина сама ничего не запускает. При первом `SessionStart` новой или возобновлённой сессии hook проверяет runtime ещё до действий модели, затем `memory-bootstrap` показывает результат агенту. Если runtime исчезнет позже, вызов памяти сообщит о проблеме и предложит `/memory-kimi:setup`; работа Kimi не блокируется.

`AI_HARNESS_HOME` задаёт корень памяти для текущего пользователя. По умолчанию это `~/.ai-harness`.

## Установка

По GitHub-ссылке, когда репозиторий доступен установщику:

```text
/plugins install https://github.com/zmeytee/memory-kimi
/reload
/memory-kimi:setup
```

Из локального клона:

```text
/plugins install <абсолютный-путь-к-memory-kimi>
/reload
/memory-kimi:setup
```

Репозиторий приватный. Если прямую загрузку GitHub выполнить нельзя, сделай `git clone` с собственным доступом и установи локальный каталог. Токены в manifest, README и память не записываются.

После изменения исходников нужна переустановка: Kimi работает с managed-копией. Данные остаются в `~/.ai-harness/`. Номер версии обновляется через `version` в `kimi.plugin.json`; GitHub Releases не требуются.

## Сабагенты

Встроенный `coder` получает инструкции включённых плагинов и умеет вызывать Skills. Поэтому при вопросе «зачем написан этот код» он сам вызывает `memory-kimi:memory-search` по файлу, символу или задаче, а не ждёт поиска от основного агента. Для точного «когда и кем» он дополнительно использует `git log`/`git blame`: память даёт решение и источники, но не подменяет Git-authorship.

Сабагент со Skill сам делает checkpoint durable knowledge перед возвратом результата. Если Skill отсутствует в профиле, он обязан сообщить об ограничении, а не имитировать поиск. Например, у встроенного `plan` нет инструмента Skill, поэтому ему нужный контекст передаёт основной агент.

Пользовательский agent с собственным шаблоном должен включать `${plugin_sections}` и разрешать инструмент Skill. Если он использует `${base_prompt}`, уже содержащий plugin block, повторно добавлять `${plugin_sections}` не нужно. Встроенные agent profiles этот плагин не заменяет.

## Команды и Skills

```text
/memory-kimi:setup
/memory-kimi:checkpoint
/memory-kimi:search <запрос>
/memory-kimi:maintenance
/memory-kimi:doctor
```

Skills вызываются как `/skill:memory-kimi:memory-search`, `/skill:memory-kimi:memory-checkpoint`, `/skill:memory-kimi:memory-maintenance`, `/skill:memory-kimi:memory-doctor` и `/skill:memory-kimi:memory-setup`. Основной агент и сабагенты с инструментом Skill могут вызывать их автоматически по описанию; это поведение модели, а не детерминированная гарантия.

## CLI

Из каталога плагина:

```bash
node scripts/run.mjs setup --json
node scripts/run.mjs init
node scripts/run.mjs context --cwd /path/to/project --query "текущая задача"
node scripts/run.mjs search "диспетчер" --cwd /path/to/project --scope auto
node scripts/run.mjs doctor
node scripts/run.mjs reindex
node scripts/run.mjs compact-history --keep-revisions 20
node scripts/run.mjs migrate-v2 --dry-run
node scripts/run.mjs migrate-v2 --apply
```

Checkpoint применяет JSON proposal через `apply`. Формат и операции описаны в `skills/memory-checkpoint/references/proposal-format.md`.

## Автоматический checkpoint

Настройки в `~/.ai-harness/config.json`:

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

`auto_checkpoint: false` отключает Stop-запросы, но ручные checkpoint/search/maintenance продолжают работать. `task_pattern` заменяет generic-распознавание задач под конкретный трекер. Hooks fail-open и не являются границей безопасности.

Stop hook выдаёт команду `ack`. Её нужно выполнить после записи или при отсутствии durable knowledge с `--reason no_durable_knowledge`, иначе запрос повторится после cooldown. Пустая память ради ack не создаётся.

## Хранение и перенос

```text
~/.ai-harness/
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

Markdown — источник истины. `MEMORY.md` ограничен; архив в обычный поиск не входит. Изменения и архивирование сохраняются в `history/events.jsonl` и snapshots. `compact-history` оставляет последние 20 snapshots как Markdown, старые проверяет gzip и переносит в `history/archive/YYYY/`.

SQLite-файлы можно удалить: `node scripts/run.mjs reindex` восстановит их из Markdown. Между устройствами переносить нужно durable Markdown, а не live SQLite или временное состояние сессий. Path-independent export/import остаётся отдельным этапом.

`coordination.sqlite` использует `BEGIN IMMEDIATE` и `busy_timeout` для блокировки записи между процессами. При падении процесса SQLite снимает блокировку.

## Тесты

Из корня репозитория:

```bash
node --test tests/memory/*.test.mjs
```

Тесты используют только Node.js и временные каталоги. Реальная память пользователя не читается.
