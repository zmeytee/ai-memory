---
name: memory-doctor
description: Use when checking memory schema version, index freshness, database size, usage or review candidates
---

# Memory doctor

Выполни только диагностику, без изменений:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" doctor
```

Покажи schema version, active/archive counts, `last_full_rebuild_at`, `last_sync_at`, размер каждой per-scope SQLite, usage и число `review_candidates`. Отдельно назови устаревший индекс или ошибки, если они есть. Не применяй миграцию, compaction или semantic changes.
