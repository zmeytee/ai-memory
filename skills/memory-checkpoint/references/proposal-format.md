# Proposal format

Один proposal применяется к одному scope атомарно. `project_root` можно не передавать в файле при вызове CLI с `--cwd`.

```json
{
  "scope": "project",
  "project_root": "/absolute/project/root",
  "reason": "Accepted decision after verification",
  "session_id": "optional-session-from-stop-hook",
  "items": [
    {
      "operation": "upsert",
      "id": "stable-kebab-id",
      "type": "decision",
      "title": "Short unique title",
      "summary": "One-line current answer for the index",
      "content": "Concise durable knowledge: what, why, constraints and unverified remainder.",
      "tags": ["topic", "component"],
      "sources": [
        {"type": "file", "value": "path/from/project.kt", "locator": "42"},
        {"type": "url", "value": "https://example.com/spec"}
      ],
      "expected_revision": 3,
      "canonical_question": "Which memory schema is canonical?",
      "kind": "invariant",
      "confidence": "verified",
      "aliases": ["auto-memory", "автопамять", "dispatcher", "диспетчер"],
      "anchors": {
        "files": ["plugins/memory-kimi/scripts/memory_lib.py"],
        "symbols": ["MemoryStore"],
        "tasks": ["BAND-XXXX"],
        "urls": []
      },
      "source_modified": "2026-11-26T00:00:00Z",
      "change_reason": "New verified source",
      "supersedes": ["previous-decision-id"],
      "pinned": false
    }
  ]
}
```

Для новой темы `expected_revision` не передаётся. Для существующей обязателен текущий номер из JSON frontmatter. `supersedes` перемещает прежние темы в archive и сохраняет связь.

Типы: `decision`, `research`, `reference`, `feedback`, `preference`, `project`, `user`. Статусы обычно вычисляет store: `active`, `needs_review`, `superseded`, `archived`.

Дополнительные операции:

```json
{"operation": "conflict", "id": "topic-a", "conflicts_with": ["topic-b"], "reason": "Sources disagree"}
```

```json
{"operation": "archive", "id": "obsolete-topic", "reason": "No longer applicable"}
```

```json
{"operation": "merge", "source_id": "duplicate", "target_id": "canonical", "reason": "Same knowledge"}
```

Перед `merge` при необходимости обнови canonical-тему отдельным `upsert` в том же proposal. Store объединит tags/sources и архивирует duplicate. Данные, похожие на токены, пароли, Authorization headers и private keys, отклоняются.
