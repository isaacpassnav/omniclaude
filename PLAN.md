# PLAN — omniclaude

Alcance: `BRIEF.md`. Arquitectura: `docs/adr/0001-arquitectura.md` (Agent SDK + grammY).
Leyenda: `[ ]` pendiente · `[x]` hecho · `(§n)` = sección del brief.

## Etapa 0 — Investigación + ADR + prototipo
- [x] Resolver los `[verificar]` de las opciones A/B/C con la documentación oficial.
- [x] `git init`, `.gitignore`, `README.md`, `CLAUDE.md`.
- [x] ADR 0001 (propuesto).
- [x] ADR aprobado (auth = suscripción, `chat_id` por `/start <código>`).
- [x] Prototipo `spike/`: pruebas 1-4 y 6 OK, resultados en ADR §9.
- [x] Prueba 5 (otro chat ignorado) OK.

## Etapa 1 — MVP (un proyecto, niveles básico e intermedio)

**Base**
- [x] Proyecto TS estricto (pnpm, TypeScript 6 — typescript-eslint aún no soporta TS 7), ESLint
      `strictTypeChecked` (prohíbe `any`), Vitest. Versiones fijas. `pnpm check`.
- [x] `src/config/env.ts`: zod, `.env.example`. Aviso y borrado de `ANTHROPIC_API_KEY`.
- [x] `src/audit/audit.ts`: auditoría JSONL diaria, redactada, rotación a 30 días.

**Seguridad**
- [x] `src/security/redact.ts`: patrones de `check-secrets.mjs` + proveedores + valores reales
      de los `.env` del bot y del proyecto conectado. Tests.
- [x] `src/policy/engine.ts` + `shell.ts` + `paths.ts`: motor puro, analiza Bash/PowerShell
      (cd, `git -C`, shells anidados, `$(...)`, bloques `{ }`, redirecciones).
- [x] Tests del motor: prohibidos en los 3 niveles, sensibles, matriz de niveles (91 casos).
- [x] Defensa fuera del modelo: `OMNICLAUDE=1` en el entorno de Claude (activa el pre-push de
      medex) y pre-push propio en los repos que no tengan hooks.
- [x] `/panico` + candado `.omniclaude/LOCKED` + `pnpm unlock` solo local.
- [x] Topes: `MAX_TURNS`, `MAX_SESSION_MIN` (cierra la sesión) y `MAX_SESSION_USD` (deja terminar, pregunta y guarda el avance).
- [x] Todos los proyectos se abren con TOTP, salvo los marcados `openWithoutCode` (solo el sandbox).
- [x] Detector de abuso por mensajes/minuto → candado. Horario inusual (`NIGHT_LOCK`, 1-6) → pide TOTP.
- [x] Aviso a Telegram de intentos desde otros chats (máx. 1 por minuto) y auditoría.
- [x] `docs/seguridad.md`.

**Sesión Claude**
- [x] `src/claude/session.ts`: streaming, cola, `interrupt`, `setModel`, `session_id`, una sola
      sesión activa a la vez, entorno sin `TELEGRAM_TOKEN`.
- [x] Hook PreToolUse → motor; `canUseTool` → Telegram (reevalúa el motor como segunda capa).
- [x] Subagentes vivos (validado en el prototipo); avisos de subagente lanzado y terminado.
- [x] Límites de uso: `rate_limit_event` y `api_retry` → corta el turno, pausa y avisa al liberarse.

**Telegram**
- [x] `src/telegram/app.ts` + `outbox.ts`: grammY long polling, allowlist, reintentos 429 y
      backoff de red, un único punto de salida redactado.
- [x] `format.ts`: partir sin romper bloques de código ni emojis (grafemas, UTF-16). Tests.
      Se envía en texto plano (MarkdownV2 queda para después: menos riesgo de errores de escape).
- [x] Preguntas → botones + "Otro" + multiselección ✅/⬜ + Enviar.
- [x] Permisos → mensaje detallado + Aprobar / Rechazar / Rechazar y explicar + expiración.
- [x] Idempotencia: cada botón se resuelve una vez; viejos → "Ya no está vigente".
- [x] Comandos: `/start`, `/conectar`, `/nueva`, `/nivel`, `/estado`, `/pausa`, `/seguir`,
      `/stop`, `/soltar`, `/vscode`, `/log`, `/panico`, `/ayuda`; `/model`, `/effort`,
      `/usage`, `/resume`, `/clear`, `/compact`. Otros `/comandos` pasan a Claude Code.
- [x] Opciones numeradas en texto → botones de respuesta rápida; instrucción en el `append`.
- [x] `pnpm start` (la tarea programada queda en la etapa 3).
- [x] Progreso agrupado (ventana de 1,5 s): subagentes, commit, push, fin de turno.

**Cierre de la etapa**
- [x] Prueba de humo local: `/usage`, Write en main → permiso → aprobado, push a main → deny duro.
- [x] Pruebas manuales por Telegram (2026-12-22): permisos, expiración, bloqueo de merge a main, preguntas + "Otro", multiselección, .env negado, /estado /usage /log /soltar /panico. 5 ajustes corregidos.
- [ ] Commit y handoff.

## Etapa 2 — Nivel absoluto (ADR 0002)
- [x] `/nivel absoluto` con código TOTP y caducidad; TOTP también para aprobar lo sensible.
- [x] Evaluación de riesgo por reglas → log y Telegram; Claude escribe pros y contras.
- [x] Checkpoints en refs ocultas + copia de archivos de fuera de git. `/rollback` con vista previa.
- [x] Verificación tras cada turno; al segundo fallo vuelve al inicio del turno.
- [x] Modo `auto` del SDK evaluado: no se usa.
- [x] Prueba de punta a punta con Claude real y Telegram simulado (TOTP, test roto, restauración, deshacer).
- [x] Prueba manual del dueño por Telegram (2026-12-23): absoluto, TOTP, aprobación sensible y `/rollback` OK.

## Etapa 3 — Multiproyecto y resiliencia
- [x] Registro de proyectos (`.omniclaude/projects.json`, zod): ramas protegidas, patrón de ramas,
      verificación y reglas extra que solo endurecen. medex y AltoquePay registrados.
- [x] `/proyectos`; una sola sesión activa: `/nueva` se rechaza si Claude está trabajando.
- [x] Persistencia de la sesión y reapertura al reiniciar (Continuar / Cerrar). Lo pendiente caduca.
- [x] Una sola instancia (PID), latido en `/estado` y `omni status`, `/reiniciar`.
- [x] Laptop despierta mientras corre el bot con corriente (`scripts/keep-awake.ps1`).
- [x] Arranque al iniciar sesión, al desbloquear y cada 5 min; comando `omni` desde cualquier carpeta.
- [x] Logs rotados (`bot.log` también entre reintentos).
- [x] Repo con cambios sin commit → seguir aquí, worktree o cancelar.
- [x] `/merge` con verificación y TOTP, apagado por defecto (ADR 0003).
- [x] Tests: reinicio con permiso pendiente, dos proyectos, red caída, vencimiento tras suspensión.
- [x] Pruebas manuales del dueño (2026-12-23/24): `/proyectos`, `/reiniciar`, `/rollback` y suspensión.
- [ ] Prueba manual con un permiso pendiente: corte de Wi-Fi y reinicio (cubierto por tests).

## Reglas en un solo lugar (ADR 0004)
- [x] `reglas.json` con zod, `omni init` (preguntas y migración) y `omni brief` (brief y plan sin IA).
- [x] `reglas.example.json`, README y tests.

## Etapa 4 — Más adelante (solo anotado)
Meta: usar la laptop desde el celular como si se estuviera delante. En este orden:
1. **Canal privado** para lo que no debe leer Telegram. Aplazado: opciones y cómo retomarlo en el ADR 0005.
2. Recibir archivos y capturas, y mandarle fotos o documentos. Depende del 1.
3. Modo laptop: una sesión sin proyecto, en las carpetas que autoricen las reglas.
4. Notas de voz.
5. Manejar programas con ventanas: lo más delicado, al final.

Otras ideas:
- Varios runners / escalabilidad.
- Integración con el lanzador nocturno (`medex/scripts/omniclaude.ps1`).
- Métricas de uso y costo.
- Otros canales además de Telegram.
- Defer de PreToolUse para aprobaciones muy largas sin mantener el proceso vivo.
