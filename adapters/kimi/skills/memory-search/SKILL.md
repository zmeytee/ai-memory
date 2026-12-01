---
name: memory-search
description: Use when any main agent or subagent needs earlier decisions, code rationale, research, conventions, preferences or previous findings
whenToUse: Before work that depends on prior context, especially before changing code whose purpose, history or design constraints are unclear
---

# Memory search

Начни с узкого запроса, затем попробуй синоним или точное имя компонента:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" search "<запрос>" --cwd "$PWD" --scope auto --limit 5 --json
```

- `project` — только текущий проект; `global` — общие предпочтения и знания вне проектов; `auto` — оба scope, без памяти других проектов.
- Точный `id` темы имеет приоритет и находится отдельным lookup, даже если title/body используют другие слова.
- Открой 1–3 наиболее релевантных файла из `path`, а не весь каталог тем.
- Для контекста текущей задачи используй `context --query "<задача>"`: он добавит task-relevant темы к ограниченному `MEMORY.md`.
- Поиск понимает aliases (`автопамять` ↔ `auto-memory`, `диспетчер` ↔ `dispatcher`), anchors, `canonical_question`, confidence и `source_modified`. OR fallback работает только для известных aliases, чтобы не подменять «не найдено» нерелевантной темой.
- `score` учитывает anchors, confidence, active status, pinned, review flags и usage. `imported`/`review_required` понижают приоритет, но не скрывают тему.
- Для истории и отменённых решений добавь `--archived`; обычный поиск архив не возвращает.
- Учитывай `status`, `updated`, `supersedes` и `conflicts_with`. `needs_review` не выдавай за окончательный ответ.
- В ответе дай вывод и ссылку на первоисточник из `sources`; кодовое утверждение проверь по текущему коду, если оно могло устареть.
- Пустой поиск означает «не найдено этими запросами», а не «знания не существует». Попробуй другое имя или `CATALOG.md` конкретного scope.
- Сам поиск не повод создавать новую память.
