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
- [~] Defensa fuera del modelo: `OMNICLAUDE=1` en el entorno de Claude (activa el pre-push de
      medex). Falta: instalar un pre-push propio en repos que no lo tengan.
- [x] `/panico` + candado `.omniclaude/LOCKED` + `pnpm unlock` solo local.
- [~] Topes: `MAX_TURNS` y `MAX_SESSION_MIN` (cierra la sesión). Falta: tope de costo estimado.
- [~] Detector de abuso por mensajes/minuto → candado. Falta: horario inusual.
- [x] Aviso a Telegram de intentos desde otros chats (máx. 1 por minuto) y auditoría.
- [x] `docs/seguridad.md`.

**Sesión Claude**
- [x] `src/claude/session.ts`: streaming, cola, `interrupt`, `setModel`, `session_id`, una sola
      sesión activa a la vez, entorno sin `TELEGRAM_TOKEN`.
- [x] Hook PreToolUse → motor; `canUseTool` → Telegram (reevalúa el motor como segunda capa).
- [x] Subagentes vivos (validado en el prototipo); avisos de subagente lanzado y terminado.
- [~] Límites de uso: `rate_limit_event` → aviso y pausa. Falta: `api_retry` con `usage_limit`.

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

## Etapa 2 — Nivel absoluto
- [ ] `/nivel absoluto` con confirmación extra y caducidad: **código TOTP** de una app
      autenticadora (no de Telegram), también exigido para aprobar acciones sensibles del §3.4.
- [ ] Evaluación de riesgo antes de cada acción con efecto: pros, contras, qué rompe →
      log + resumen en Telegram.
- [ ] Checkpoints: commit/tag `omniclaude/checkpoint-<ts>` o worktree. Copia de archivos fuera
      de git. Registro de cómo volver.
- [ ] Verificación posterior (comandos del proyecto) y vuelta automática al checkpoint si falla.
- [ ] `/rollback [id]`. Push solo a la rama de trabajo, previews.
- [ ] Evaluar el modo `auto` del SDK como complemento (siempre con el hook por delante).
- [ ] Pruebas: checkpoint + rollback tras romper el build, push a rama aprobado, push a `main`
      bloqueado.

## Etapa 3 — Multiproyecto y resiliencia
- [ ] Registro de proyectos (`projects.json` validado con zod): ruta, rama base, patrón de
      ramas, comandos de verificación, reglas extra. Edubba y AltoquePay.
- [ ] `/proyectos`, `/nueva <proyecto> <tarea>`, lock por proyecto (dos `/nueva` → rechazo).
- [ ] Persistencia del estado (sesión, nivel, aprobaciones pendientes) y `resume` al reiniciar.
      Aprobación pendiente tras un reinicio → se vuelve a preguntar o caduca.
- [ ] Una sola instancia (lockfile con PID), heartbeat en `/estado`.
- [ ] Mantener la laptop despierta durante la sesión (`powercfg` o `SetThreadExecutionState`)
      y restaurar después.
- [ ] Tarea programada de Windows para arrancar al iniciar sesión.
- [ ] Logs rotados.
- [ ] Repo con cambios sin commit al iniciar → avisar y ofrecer un worktree.
- [ ] Pruebas: suspensión o pérdida de Wi-Fi, reinicio con aprobación pendiente, dos proyectos
      en secuencia, mensajes desordenados o duplicados.

## Etapa 4 — Más adelante (solo anotado)
- Varios runners / escalabilidad.
- Integración con el lanzador nocturno (`medex/scripts/omniclaude.ps1`).
- Métricas de uso y costo.
- Otros canales además de Telegram.
- Defer de PreToolUse para aprobaciones muy largas sin mantener el proceso vivo.
