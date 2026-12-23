# CHANGELOG

## 2026-12-22 — Etapa 0
- Repo inicializado: `.gitignore`, `README.md`, `CLAUDE.md`, `PLAN.md`.
- ADR 0001 propuesto: Agent SDK (TypeScript) + grammY, política en hook PreToolUse + `canUseTool`.
- ADR aceptado. Prototipo `spike/bot.ts` (grammY + Agent SDK): emparejamiento, salida literal,
  permisos con expiración, AskUserQuestion con "Otro", hook que bloquea `.env`. Pruebas en ADR §9.
