# CHANGELOG

## 2026-12-22 — Etapa 1 (MVP)
- Motor de políticas por niveles con análisis de Bash/PowerShell; prohibidos con deny duro.
- Redactor de secretos (patrones + valores reales de .env) en el único punto de salida.
- Sesión Claude (Agent SDK) con hook PreToolUse + canUseTool; entorno sin token del bot.
- Bot grammY: emparejamiento, allowlist, permisos con expiración, preguntas con botones,
  comandos de sesión y de Claude Code, `/panico` con candado local, auditoría JSONL.
- 107 tests (policy, redact, format, pending).
- Tras pruebas manuales: commits sin Co-Authored-By (attribution vacío), memoria de Claude del
  proyecto permitida, Grep de `process.env` ya no se bloquea, aviso solo de subagentes reales,
  sin "🏁 Listo" tras /usage y /comandos, respuestas a preguntas en la auditoría.

## 2026-12-22 — Etapa 0
- Repo inicializado: `.gitignore`, `README.md`, `CLAUDE.md`, `PLAN.md`.
- ADR 0001 propuesto: Agent SDK (TypeScript) + grammY, política en hook PreToolUse + `canUseTool`.
- ADR aceptado. Prototipo `spike/bot.ts` (grammY + Agent SDK): emparejamiento, salida literal,
  permisos con expiración, AskUserQuestion con "Otro", hook que bloquea `.env`. Pruebas en ADR §9.
