# ADR 0002 — Nivel absoluto, checkpoints y arranque automático

- **Estado**: aceptado (2026-12-23)

## Decisiones

1. **Checkpoints en refs ocultas** (`refs/omniclaude/checkpoints/*`), creados con un índice
   temporal. No tocan rama, historial ni staging, e incluyen lo que no tiene commit. Se
   descartó commit/tag en la rama (ensucia el historial) y worktree (hay que reinstalar
   dependencias). Se guardan los últimos 50 por proyecto.
   - Uno al inicio de cada turno con cambios (todos los niveles) y otro antes de cada acción de riesgo.
   - No incluyen lo ignorado por git ni archivos de secretos; al volver atrás tampoco se borran.
2. **`/rollback` restaura archivos, no commits.** Muestra qué cambia, pide confirmación y guarda
   antes el estado actual, así que también se puede deshacer.
3. **Verificación tras cada turno** en absoluto: `typecheck`, `lint` y `test` si existen. Solo
   cuentan los que estaban en verde al activar el nivel. Primer fallo: Claude corrige. Segundo:
   se restaura el inicio del turno. Si cambió la rama, no se restaura solo.
4. **TOTP (RFC 6238) con `crypto` de Node**, sin dependencias. Se configura solo en la laptop
   (`pnpm totp`). Lo piden `/nivel absoluto` y, una vez configurado, toda aprobación sensible.
   Cada código sirve una vez; cinco fallos seguidos ponen el candado.
5. **Absoluto caduca** (`ABSOLUTE_MAX_MIN`, 120 min) y se pierde al cambiar o cerrar la sesión.
   Aun así pregunta por la rama base, comandos no reconocidos y código en línea. Sin checkpoint
   posible, pregunta en vez de actuar.
6. **Evaluación de riesgo por reglas** (`src/policy/risk.ts`), más los pros y contras que
   escribe Claude por instrucción del bot.
7. **No se usa el modo `auto` del SDK**: sumaría un clasificador que no controlamos, y nuestro
   hook ya decide antes.
8. **Suspensión**: `SetThreadExecutionState` desde un proceso auxiliar, solo con corriente. No
   cambia el plan de energía ni la acción de la tapa.
9. **Arranque**: tarea programada al iniciar sesión, sin permisos de administrador.

## Límites

- `/rollback` no deshace pushes, `node_modules`, bases de datos ni nada fuera del proyecto. De
  los archivos de fuera que Claude edite con Edit/Write queda copia en `.omniclaude/backups/`.
- En absoluto, un script del proyecto (`node x.js`, `pnpm test`) puede hacer cosas que el
  análisis estático no ve. Es el riesgo principal de este nivel.
- Tras un reinicio, el bot no vuelve hasta que el dueño inicie sesión en Windows.
