# CHANGELOG

## 2026-12-24 — Etapa 4 anotada
- ADR 0005 (aplazado): opciones para recibir archivos y capturas sin que Telegram los lea. Sin cambios en el bot.

## 2026-12-24 — Reglas en un solo lugar (ADR 0004)
- `.omniclaude/reglas.json` reúne negocio, proyectos, ramas, prohibiciones, permisos, topes y horarios. Reemplaza a
  `projects.json` y a casi todo `.env`. Sin reglas válidas el bot no arranca.
- `omni init` las crea con preguntas o migra las anteriores; `omni brief` genera el brief y el plan.
- Reglas y ramas protegidas generales para todos los proyectos, y criterios en texto que se le recuerdan a Claude.
- Claude tiene prohibido correr `omni unlock`, `totp`, `init` y `brief`.

## 2026-12-24 — Pendientes de la etapa 1
- Tope de costo estimado por sesión (`MAX_SESSION_USD`, 20): Claude termina su tarea y luego se pregunta; a 1,5
  veces el tope se corta y se guarda un handoff en la memoria del proyecto.
- Abrir cualquier proyecto pide el código TOTP, salvo los marcados `openWithoutCode`; `extraRoots` permite repos de otras carpetas.
- Límite de uso del plan: corta el turno, guarda los mensajes y avisa cuando se libera.
- Bloqueo de madrugada (`NIGHT_LOCK`, de 1:00 a 6:00): pide el código TOTP antes de obedecer.
- Hook pre-push propio en los repos sin hooks: Claude no puede subir a ramas protegidas.
- Arreglo: la pausa por límite de uso solo funcionaba la primera vez y no cortaba los reintentos.

## 2026-12-23 — Etapa 3 (multiproyecto y resiliencia)
- Registro de proyectos con ramas protegidas y reglas propias; `/proyectos`.
- Una sola sesión activa: `/nueva` ya no corta a Claude si está trabajando.
- Tras un reinicio se reabre la sesión y se elige Continuar o Cerrar; `/reiniciar` desde el celular.
- Repo con cambios sin commit: opción de trabajar en un worktree.
- `/merge` ejecutado por el bot con verificación y código TOTP (apagado por defecto).
- El bot arranca también al desbloquear la pantalla y revive en 5 minutos si se cae.
- Comando `omni` desde cualquier carpeta. Guía en `docs/guia-de-uso.md`.
- Arreglos: un permiso pedido sin red ya no se pierde; una aprobación vencida no revive tras suspender;
  reiniciar con una sesión sin mensajes ya no falla al reabrirla.

## 2026-12-23 — Etapa 2 (nivel absoluto) y arranque automático
- `/nivel absoluto` con código TOTP (`pnpm totp`), caducidad y verificación tras cada turno.
- Checkpoints en refs ocultas de git y `/rollback` con vista previa y deshacer.
- Aprobar algo sensible pide código cuando el TOTP está configurado.
- La rama base, los comandos no reconocidos y el código en línea se preguntan también en absoluto.
- Arranque al iniciar sesión, reintentos si se cae y laptop despierta con corriente.
- Arreglos: un PID reutilizado por Windows ya no impide arrancar; clics muy rápidos ya no se pierden.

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
