---
name: memory-maintenance
description: Use when memory contains duplicates, contradictions, stale decisions, broken links, oversized topics or unbounded indexes
---

# Memory maintenance

Сначала только диагностика — это **dry-run**, он не переписывает темы:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" doctor
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" audit --cwd "$PWD" --scope all --json
```

`doctor` показывает schema version, per-scope index freshness, размер базы, usage и `review_candidates`: oversized, stale, closed, waiting и conflict. Не исправляй их автоматически по одному маркеру.

## Порядок

1. Механические проблемы: broken link, отсутствующая тема в `CATALOG.md`, повреждённый индекс. Перестрой индексы:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" reindex
```

2. Каждый `duplicate` проверь по содержимому и источникам. Совпадение заголовка или текста ещё не доказывает смысловой дубль. Для подтверждённого дубля обнови canonical-тему и примени `merge` через memory-checkpoint proposal.
3. Противоречие разреши источником и датой. Новый ответ оформи через `supersedes`; неясное оставь `needs_review`, не выбирай молча.
4. Устаревшее перемещай в `archive`, не удаляй. Oversized-тему раздели на несколько законченных тем, обнови ссылки и заархивируй исходную.
5. Повтори audit и поиск 2–3 изменённых тем. Проверь, что `MEMORY.md` остаётся коротким, а полный список доступен в `CATALOG.md`.
6. Для старых snapshots выполни безопасное уплотнение: последние 20 остаются Markdown, более старые проверяются gzip и переносятся в `history/archive/YYYY/`:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" compact-history --keep-revisions 20
```

`migrate-v2 --dry-run` показывает metadata-only миграцию без записи; `--apply` применяется идемпотентно и не увеличивает revision.

Массовые merge/archive и исправление решений применяй только после показа плана и получения согласия владельца. Механический reindex разрешён сразу. Не читай транскрипты и не подключай периодический запуск без отдельной просьбы.

Итог: сколько тем проверено, какие операции применены, какие конфликты остались и что требует решения владельца.
