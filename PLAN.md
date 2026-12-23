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
- [ ] Proyecto TS: `package.json` (pnpm), `tsconfig` estricto, ESLint, Vitest, scripts
      `typecheck|lint|test|dev`. Versión del SDK fija.
- [ ] `src/config/env.ts`: zod (`TELEGRAM_TOKEN`, `OWNER_CHAT_ID`, `APPROVAL_TIMEOUT_MIN`,
      `PROJECT_PATH`, `LOG_DIR`). Aviso si `ANTHROPIC_API_KEY` está definida. `.env.example`.
- [ ] `src/audit/log.ts`: auditoría JSONL (mensaje, aprobación, acción, decisión de política),
      siempre redactada.

**Seguridad**
- [ ] `src/security/redact.ts`: redactor portado de `medex/scripts/check-secrets.mjs` + URLs con
      contraseña + contenido de `.env`. Tests con cada patrón.
- [ ] `src/policy/engine.ts`: función pura `(level, tool, input, ctx) → allow|ask|deny + razón`.
      Lista de prohibidos (§3.4), lista de "pide permiso" y matriz básico/intermedio (§3.3).
      Analiza los comandos de Bash/PowerShell (git push/merge/rebase, `--force`, borrados,
      instalaciones, rutas fuera del repo).
- [ ] Tests del motor: cada caso negativo del §7 (push a `main` aprobado → igual `deny`,
      leer `.env`, `rm` fuera del repo, etc.).
- [ ] Hook git `pre-push` en el repo controlado si `OMNICLAUDE=1` (como en medex) y reglas
      `deny` en los settings de la sesión.
- [ ] **Freno de emergencia** `/panico`: corta la sesión, apaga el bot y deja un candado en disco
      (`.omniclaude/LOCKED`). Mientras exista, el bot no arranca ni obedece; solo se quita
      **en la laptop** (`pnpm unlock`). Quien robe tu Telegram puede activarlo, pero no desactivarlo.
- [ ] Topes por sesión: `maxTurns`, presupuesto estimado y duración máxima. Al alcanzarlos,
      pausa y pide confirmación.
- [ ] Detector de abuso: más de N mensajes o aprobaciones por minuto, o actividad en
      horario inusual → candado automático + aviso.
- [ ] Aviso a Telegram de cada intento de emparejamiento o de mensaje desde otro chat.
- [ ] Doc `docs/seguridad.md`: qué hacer si roban Telegram, el token o la laptop (revocar el
      token en BotFather, cerrar sesiones de Telegram, `claude /logout`).

**Sesión Claude**
- [ ] `src/claude/session.ts`: `query()` en streaming, cola de mensajes, `interrupt()`,
      `session_id`, una sesión activa (lock por carpeta).
- [ ] Hook PreToolUse → motor de políticas. `canUseTool` → puente de aprobaciones.
- [ ] Mantener viva la sesión mientras haya subagentes (según el resultado del prototipo).
- [ ] Detectar los límites de uso (`rate_limit_event`, `api_retry`) → avisar y pausar limpio.

**Telegram**
- [ ] `src/telegram/bot.ts`: grammY, long polling, `NODE_OPTIONS=--use-system-ca`, backoff,
      allowlist (otro chat → ignorar + auditar).
- [ ] `src/telegram/format.ts`: partir a 4096 sin romper bloques de código, escape de
      MarkdownV2 con texto plano como respaldo. Tests (emoji, caracteres especiales, código largo).
- [ ] Preguntas → botones inline + "Otro" (texto libre) + multiselección.
- [ ] Permisos → mensaje (herramienta, comando o archivo, nivel, motivo) + **Aprobar / Rechazar
      / Rechazar y explicar** + expiración → `deny`.
- [ ] Idempotencia: ignorar `update_id` y `callback_query` duplicados o de aprobaciones viejas.
- [ ] Comandos: `/start`, `/conectar` (elegir carpeta de `D:\workDev`), `/nivel basico|intermedio`,
      `/estado`, `/pausa`, `/seguir`, `/stop`, `/log`, `/ayuda`. Texto libre → la sesión activa.
- [ ] Comandos de Claude (ADR §7b): `/model`, `/effort`, `/usage`, `/resume`, `/clear`,
      `/compact`, `/soltar` (devuelve el `claude --resume <id>` para seguir en la laptop).
- [ ] Opciones en texto plano → instrucción en el `append` + botones de respuesta rápida
      como respaldo. Multiselección con ✅/⬜ + Enviar.
- [ ] Script simple para arrancar el bot (la tarea programada completa queda en la etapa 3).
- [ ] Progreso agrupado: arranque, subagente terminado, commit, resumen final.

**Cierre de la etapa**
- [ ] Pruebas manuales del §7 que aplican (intermedio con commits, 3 opciones, "Otro",
      expiración, rechazo con explicación, otro chat, secreto redactado, salida larga,
      `/stop` con subagente, tests rojos sin commit).
- [ ] `CHANGELOG.md`, handoff.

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
