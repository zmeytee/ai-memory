---
name: memory-setup
description: Use when checking Node.js and SQLite FTS5, configuring memory on a new machine, or repairing an unsupported runtime
whenToUse: At first activation, after a dependency warning, or when the user asks to configure memory-kimi on another account or computer
---

# Memory setup

Проверь текущую машину и пользователя:

```bash
node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" setup --json
```

Setup проверяет Node.js 24+, наличие `node:sqlite` и создание временной in-memory FTS5-таблицы. Ничего не записывает внутрь плагина и не создаёт файл с путями к runtime. `AI_HARNESS_HOME` задаёт корень памяти для текущего пользователя.

- Если `status: ok`, кратко покажи версию Node.js и доступность Git. Git необязателен: без него работа продолжится, только worktree не объединятся в один project id.
- Если `status: missing`, покажи `issues` и `install_hints`. Предложи установить или обновить Node.js 24+, но не выполняй системную установку и не меняй PATH без явного подтверждения пользователя.
- Если `node` не найден на PATH, команды launcher невозможны. Предложи установить Node.js 24+ или настроить PATH; не подставляй пути другого пользователя или компьютера.
- После изменения runtime повтори setup, затем выполни `node "${KIMI_SKILL_DIR}/../../../../shared/run.mjs" doctor`.

Проверка не устанавливает пакеты, не скачивает зависимости и не изменяет конфигурацию аккаунта.
