---
name: memory-checkpoint
description: Use when durable knowledge appears during work, the user asks to remember something, a phase ends, or auto-checkpoint is requested
---

# Memory checkpoint

Сохраняй только знание, которое пригодится после смены сессии: решение и почему, проверенный вывод, устойчивую схему, предпочтение владельца. Временные статусы и черновые гипотезы не записывай. Сабагент с инструментом Skill выполняет checkpoint сам перед возвратом результата; основной агент не должен угадывать содержимое его работы.

1. Выбери scope: `global` — предпочтения и знания, не привязанные к конкретному проекту; `project` — решения и факты текущего проекта. Найди существующую тему:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" search "<ключевые слова>" --cwd "$PWD" --scope auto --json
```

2. Прочитай только найденные темы. Составь proposal по `${KIMI_SKILL_DIR}/../../../../shared/proposal-format.md` и запиши его инструментом Write в `~/.ai-memory/state/proposals/`.

- Новый факт — `upsert` с новым id.
- Изменение существующего — тот же id и его текущий `expected_revision`; сначала прочитай тему.
- Новое решение вместо прежнего — новая тема со `supersedes`.
- Неразрешённое противоречие — операция `conflict`, не молчаливая перезапись.
- Поле `sources` обязательно: файл/строка, URL, задача, команда или датированное слово владельца. Не копируй транскрипт.
- Заполняй schema v2: `canonical_question` как один вопрос темы, `kind`, `confidence`, `anchors` (files/symbols/tasks/urls), `aliases` для русских и английских вариантов, `source_modified` по первоисточнику. `imported_at`, `updated`, `usage_count` и `last_used_at` вычисляет система.
- Отмечай `review_required` и `review_reasons` для спорных, устаревших, закрытых или слишком больших записей. Это понижает их приоритет, но не архивирует автоматически.

3. Примени и проверь:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" apply <proposal.json> --cwd "$PWD"
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" search "<проверочная фраза>" --cwd "$PWD" --scope auto
```

`duplicates` означает, что повтор ничего не изменил. Ошибку revision/conflict не обходи: перечитай тему и исправь proposal.

4. Если checkpoint инициировал Stop hook, после записи или при отсутствии durable knowledge выполни выданную им команду `ack`; при отсутствии знаний добавь `--reason no_durable_knowledge`. Не создавай пустую запись ради ack.
