# Seguridad de omniclaude

## Capas

| Capa | Qué protege | Dónde |
|---|---|---|
| Allowlist por `chat_id` | Nadie más puede usar el bot. El emparejamiento solo vale con el código que aparece en la consola local. | `src/telegram/app.ts` |
| Motor de políticas (hook PreToolUse) | Lo prohibido se niega en todos los modos y no se puede aprobar desde Telegram. | `src/policy/engine.ts` |
| Puente de permisos (`canUseTool`) | Lo que el nivel no deja hacer solo se pregunta, y caduca en `limits.approvalMinutes`. | `src/claude/session.ts` |
| Redactor | Nada sale a Telegram ni al log sin pasar por él: patrones de tokens + valores reales de los `.env`. | `src/security/redact.ts` |
| Entorno limpio | Claude no hereda `TELEGRAM_TOKEN` ni `ANTHROPIC_API_KEY`. | `ClaudeSession.start` |
| Detector de abuso | Más de `limits.actionsPerMinute` acciones por minuto → candado. | `src/security/guard.ts` |
| Código TOTP | Lo piden "absoluto" y las aprobaciones sensibles. Con solo tu Telegram no alcanza. Cinco fallos → candado. | `src/security/totp.ts`, `pnpm totp` |
| Reglas del dueño (`reglas.json`) | Proyectos, ramas protegidas, prohibiciones y topes. Solo endurecen, y sin ellas el bot no arranca. Claude no puede leerlas ni editarlas. | `src/rules/rules.ts`, ADR 0004 |
| `/merge` | Única vía a la rama base: la ejecuta el bot, con verificación y código TOTP. Apagada por defecto. | `src/projects/merge.ts`, ADR 0003 |
| Abrir un proyecto | Pide el código TOTP, salvo los marcados `openWithoutCode` (solo repos de prueba). Fuera de `root` solo se ofrecen repos git de `extraRoots`. | `src/projects/registry.ts` |
| Bloqueo de madrugada | De 1:00 a 6:00 pide el código TOTP antes de obedecer; solo los frenos pasan sin él. Requiere TOTP configurado. | `src/security/night.ts` |
| Checkpoints | Los archivos del proyecto se pueden devolver con `/rollback`. | `src/checkpoint/` |
| Candado de pánico | `/panico` o el detector apagan el bot; **solo** se quita en la laptop. | `.omniclaude/LOCKED`, `pnpm unlock` |
| Hook pre-push | Segunda barrera: con `OMNICLAUDE=1` git rechaza el push a ramas protegidas. Se instala si el repo no tiene hooks propios. | `src/projects/pushGuard.ts` |
| Topes | Turnos por mensaje; minutos y costo por sesión. | `limits` en las reglas |
| Sin cobros extra | El pago por uso extra está desactivado en la cuenta; el SDK usa la suscripción. | — |

## Qué hacer si…

### Roban o pierdes el celular o tu cuenta de Telegram
1. Desde cualquier dispositivo con tu Telegram: manda **/panico** al bot (si aún puedes).
2. Telegram → Ajustes → Dispositivos → **Cerrar todas las otras sesiones**.
3. En la laptop: `omni stop` (matar el proceso no basta: revive solo).
4. Revisa `.omniclaude/logs/audit-*.jsonl` para ver qué se aprobó.
5. Recomendado siempre: **verificación en dos pasos** de Telegram activada.

### Se filtra el token del bot
1. BotFather → `/revoke` → elige el bot → copia el token nuevo a `.env`.
2. Reinicia omniclaude. El token viejo deja de servir de inmediato.

### Roban la laptop
1. claude.ai → Ajustes → cerrar sesión en todos los dispositivos (invalida el login de Claude Code).
2. Revoca el token del bot (arriba).
3. El disco está cifrado: sin tu sesión de Windows no se lee `.env`.

### El bot quedó bloqueado
Es intencional (pánico o abuso). En la laptop: revisa el log y luego `omni unlock` y `omni start`.

## Límites conocidos
- El análisis de comandos es estático: ante construcciones que no entiende, **pregunta** (nunca permite).
- Si Telegram está comprometido, quien lo tenga puede aprobar lo que no está prohibido. Por eso lo
  peligroso está prohibido en código, y "absoluto" y lo sensible piden un código TOTP (si lo configuraste).
- En absoluto, los scripts del proyecto pueden hacer cosas que el análisis no ve (ADR 0002).
