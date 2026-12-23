# ADR 0001 — Cómo controla omniclaude a Claude Code

- **Estado**: aceptado (2026-12-22)
- **Fecha**: 2026-12-22
- **Contexto de entorno**: Windows 11, Node v24.11.1, pnpm 11.5.2, Claude Code 2.1.332
  instalado por npm (`C:\nvm4w\nodejs\claude.cmd`), sesión iniciada con suscripción.

## 1. Contexto

Necesitamos un proceso local que: reciba instrucciones desde Telegram, las pase a una sesión
de Claude Code, reenvíe **literalmente** el texto del asistente, convierta preguntas
(AskUserQuestion) en botones, pida permisos por Telegram según el nivel de control y
**mantenga viva la sesión mientras corren subagentes**. Ver `BRIEF.md` §3–§5.

## 2. Verificación de los `[verificar]` del brief

Fuente: documentación oficial en `code.claude.com/docs` (leída el 2026-12-22 por el agente
`claude-code-guide`). La confianza va entre paréntesis.

### Opción A — Claude Agent SDK (TypeScript)

| Pregunta | Respuesta | Fuente |
|---|---|---|
| ¿Funciona con la sesión ya iniciada, sin API key? | **Técnicamente sí** (media-alta): el SDK ejecuta el CLI de Claude Code, y este usa las credenciales OAuth de `/login` cuando no hay `ANTHROPIC_API_KEY`. **Política**: *"Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK."* Habla de **ofrecer** el login a terceros dentro de un producto. No menciona de forma explícita un bot personal que corre solo en tu laptop. Zona gris → **decisión del dueño** (ver §7). | `agent-sdk/overview`, `authentication#authentication-precedence` |
| Sesión larga con mensajes nuevos | Sí. `query()` con un `AsyncIterable<SDKUserMessage>` como `prompt`. Mientras está abierta se puede usar `interrupt()`, `setPermissionMode()` y `setModel()`. La API "V2 session" ya no existe. | `agent-sdk/streaming-vs-single-mode`, `agent-sdk/typescript` |
| Permisos | Llegan por el callback `canUseTool(toolName, input, { signal, suggestions, toolUseID, agentID, ... })`, que es async y **no tiene timeout** (*"permission prompts don't time out"*). Responde `{behavior:"allow", updatedInput}` o `{behavior:"deny", message}`. | `agent-sdk/typescript` |
| Preguntas (AskUserQuestion) | Entran por el mismo `canUseTool` con `toolName === "AskUserQuestion"` y `input.questions[]` (1 a 4 preguntas, 2 a 4 opciones cada una, `multiSelect`). Se responde con `allow` y `updatedInput.answers = { "<texto de la pregunta>": "<label>" }`. En la multiselección las etiquetas van unidas por `", "`. **No disponible dentro de subagentes.** | `agent-sdk/user-input` |
| Hooks y orden de evaluación | 1) hooks, 2) reglas deny, 3) reglas ask, 4) modo, 5) reglas allow, 6) `canUseTool`. Un `deny` de un hook PreToolUse (o exit 2) bloquea **en todos los modos**, incluido `bypassPermissions`. Si varios hooks deciden, gana `deny > defer > ask > allow`. `bypassPermissions` se salta `canUseTool` → **no lo usaremos**. | `agent-sdk/permissions`, `hooks` |
| ¿Sobreviven los subagentes? | Por defecto los subagentes corren en segundo plano y su informe llega en un turno posterior. Lo que pasa con ellos al terminar un turno **no está documentado para el SDK**. En `-p`, el proceso espera hasta 10 min (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`, 0 = sin tope) y luego los mata. Con entrada en streaming el proceso no termina mientras no cerremos el iterable, así que deberían sobrevivir (confianza media). **El prototipo lo comprueba.** | `agent-sdk/subagents`, `headless#background-tasks-at-exit` |
| Carga CLAUDE.md, skills, agentes y hooks del proyecto | Sí, por defecto (`settingSources` omitido = `["user","project","local"]`). Las reglas de cada proyecto **se suman** solas. | `agent-sdk/claude-code-features` |
| Límites de uso | El evento `rate_limit_event` (`allowed` / `allowed_warning` / `rejected`, `resetsAt`) y `system/api_retry` con `usage_limit.resets_at`. No está documentado si el tope de la suscripción siempre llega como `rate_limit_event`: miramos las dos señales. | `agent-sdk/typescript`, `headless` |
| Reanudar tras reiniciar el bot | `resume: sessionId` / `continue: true`. Las sesiones se guardan en `~/.claude/projects/...`. | `agent-sdk/sessions` |
| Windows | El SDK trae su propio binario nativo como dependencia opcional. Si falta, se usa `pathToClaudeCodeExecutable` apuntando a un **ejecutable nativo**, nunca al shim `.cmd` de npm. | `agent-sdk/typescript`, `agent-sdk/troubleshooting` |

### Opción B — `claude -p` con stream-json y `--permission-prompt-tool`

- El proceso acepta varios mensajes por stdin, pero el formato de entrada **no está documentado
  como contrato del CLI**: el formato de referencia es el del SDK.
- `--permission-prompt-tool mcp__x__y`: lo que devuelve sí está documentado (un bloque de
  texto con `{"behavior":"allow"|"deny",...}`). Lo que recibe la herramienta (**entrada**) y
  su **timeout** no lo están.
- AskUserQuestion en `-p`: no está documentado que pase por el prompt-tool. Sin alguien que
  conteste, se deniega.
- Subagentes: espera de **10 min como máximo** al terminar y después los mata. Es la lección
  del §2 del brief, confirmada.
- `--bg` / `claude attach`: **no hay forma documentada** de contestar un permiso sin hacer
  `attach`. `claude agents --json` es de solo lectura. Por eso el lanzador actual no alcanza.
- En la práctica, B es el mismo protocolo que usa el SDK, pero hecho a mano y sin contrato
  documentado.

### Opción C — plugin oficial de *channels* de Telegram (research preview)

- Existe (`telegram@claude-plugins-official`). Necesita **Bun**, una sesión abierta (terminal
  o en segundo plano), emparejamiento y una allowlist por remitente.
- **Reenvía permisos** (Bash/Write/Edit, solo permitir o denegar cada uno), pero **no
  reenvía AskUserQuestion**. En `-p`, las preguntas de opción múltiple quedan desactivadas.
- **No reenvía la salida literal**: solo llega a Telegram lo que Claude pasa a la herramienta
  `reply`.
- No soporta niveles propios. Su redacción de secretos se limita a los tokens con prefijo
  reconocible. El protocolo puede cambiar.

## 3. Decisión

**Opción A: Claude Agent SDK en TypeScript**, con una sesión por proyecto en modo de entrada
en streaming, y la política de niveles aplicada en código en tres capas:

1. **Hook PreToolUse en proceso** (callback del SDK): es el motor de políticas.
   - `deny` para lo **prohibido** del §3.4 (push/merge/rebase a `main`, `--force`, deploy a
     prod, `.env`/secretos, etc.), sin importar el nivel ni la aprobación.
   - `ask` para lo que el nivel actual no deja hacer solo → cae en `canUseTool`.
   - `allow` para lo que el nivel permite.
2. **`canUseTool`** = puente con Telegram: arma el mensaje (herramienta, comando o archivo
   exacto, nivel, por qué es sensible), pone los botones y aplica la **expiración** (sin
   respuesta en N minutos → `deny`). También atiende AskUserQuestion.
3. **Defensa en profundidad fuera del modelo**: reglas `deny` en los settings de la sesión,
   hook git `pre-push` (como en medex, con `OMNICLAUDE=1`) y los hooks propios de cada
   proyecto (se cargan solos).

Modo base del SDK: `default` (manual) para todos los niveles. El nivel lo decide nuestro hook,
no el modo de Claude. Nunca `bypassPermissions` (se salta `canUseTool`). `auto` queda en
estudio para "absoluto" en la etapa 2.

Telegram: **grammY** (MIT, TypeScript nativo) con *long polling* (sin webhooks ni puertos
abiertos, en local).

## 4. Por qué

| | A (SDK) | B (`-p` a mano) | C (channels) |
|---|---|---|---|
| Salida literal | ✅ bloques `text` | ✅ | ❌ solo `reply` |
| Preguntas con botones | ✅ documentado | ❓ no documentado | ❌ |
| Permisos remotos | ✅ `canUseTool` sin timeout | ⚠️ entrada sin documentar | ⚠️ solo permitir/denegar |
| Niveles propios en código | ✅ hooks + callback | ✅ hooks | ❌ |
| Subagentes vivos | ✅ probable (se verifica) | ❌ tope de 10 min al salir | ✅ sesión interactiva |
| Cambiar nivel o modelo en caliente | ✅ `setPermissionMode` / `setModel` | ❌ | ❌ |
| Estabilidad del contrato | ✅ API pública | ⚠️ protocolo interno | ⚠️ research preview |

## 5. Contras

- Dependencia nueva (`@anthropic-ai/claude-agent-sdk`) que cambia rápido: hay que fijar la
  versión y leer el changelog en cada actualización.
- El proceso del bot **es** el dueño de la sesión: si se cae, se pierden los permisos
  pendientes (se mitiga con `resume` y el estado persistido; etapa 3).
- No hay un timeout nativo para los permisos: la expiración es nuestra y hay que probarla bien.
- AskUserQuestion no existe dentro de los subagentes: allí Claude no puede preguntar, solo
  pedir permisos.

## 6. Riesgos y mitigación

| Riesgo | Impacto | Mitigación |
|---|---|---|
| **Política de uso de la suscripción con el SDK** (§2 A1) | Bloqueo de la cuenta o cambio de términos | Decisión explícita del dueño. Alternativa: `ANTHROPIC_API_KEY` de Console (con costo). El código soporta ambas sin cambios. |
| Subagentes que mueren al cerrar el turno | Trabajo perdido, falso "terminado" | Prueba en el prototipo. Si fallan: no cerrar el iterable hasta recibir `SubagentStop` de todos y, en último caso, `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`. |
| Binario nativo del SDK que no se instala en Windows con pnpm | El bot no arranca | Comprobar en el prototipo. Si falla, usar `pathToClaudeCodeExecutable` con un `claude.exe` nativo (no el `.cmd`). |
| `ANTHROPIC_API_KEY` en el entorno que tapa el login sin avisar | Cobro inesperado | Al arrancar, el bot avisa si la variable está definida y qué credencial usa. |
| Se escapa un secreto a Telegram | Filtración (Telegram no es E2E) | Redactor obligatorio en el único punto de salida y tests con casos de `check-secrets.mjs`. |
| Telegram con inspección TLS | Sin conexión | `NODE_OPTIONS=--use-system-ca`, reconexión con backoff. |
| La lógica de aprobación del hook queda sin probar | Una acción prohibida pasa | El motor de políticas es una función pura con tests por cada caso negativo del §7. |

## 7. Preguntas abiertas para el dueño

1. ~~¿Autenticación con la suscripción o con una API key?~~ **Resuelto 2026-12-22: suscripción**
   (decisión del dueño, uso personal en su laptop). El bot no define `ANTHROPIC_API_KEY` y avisa
   si la encuentra en el entorno.
2. ~~`chat_id` del dueño~~ **Resuelto: `/start <código>`**; el código aparece en la consola local.

## 7b. Experiencia en Telegram (verificado en la doc, 2026-12-22)

- **Salida literal**: el SDK entrega cada bloque de texto terminado como su propio mensaje,
  sin esperar al fin del turno. Con `includePartialMessages`, el texto llega incremental
  (`text_delta`), pero solo del agente principal, no de los subagentes. Plan: se envía cada
  bloque al terminar, agrupando los que llegan seguidos (unos 2 s) para no hacer spam.
- **Preguntas**: se envían el texto literal de la pregunta y la descripción de cada opción,
  con un botón por opción y uno de "Otro". En la multiselección, cada opción es un botón
  ✅/⬜ y al final va un botón "Enviar". El texto libre (respuesta a "Otro" o *reply* al mensaje
  de la pregunta) va en `answers[pregunta]`. Una respuesta general va en `response`.
- **Opciones en texto plano**: si Claude lista opciones sin usar AskUserQuestion, se añade al
  final del mensaje (`systemPrompt: {preset:'claude_code', append}`) la instrucción de usar
  AskUserQuestion cuando ofrezca opciones. Como respaldo, se detecta una lista numerada al
  final del mensaje y se ponen botones de respuesta rápida. Ojo: sin `systemPrompt`, el SDK
  usa un prompt mínimo sin las instrucciones de seguridad de Claude Code → **siempre
  preset `claude_code`**.
- **Comandos de sesión** (los nombres de comando en Telegram solo admiten `a-z0-9_`, sin guiones):

  | Telegram | Implementación | Estado en la doc |
  |---|---|---|
  | `/conectar` | Botones con las carpetas de `D:\workDev` (o ruta dentro de esa raíz) → `query()` en esa carpeta; opcional `code <carpeta>` | propio |
  | `/model <opus\|sonnet\|fable>` | `query.setModel()` | ✅ documentado |
  | `/effort <low…max>` | Se manda `/effort x` como mensaje. Si no funciona, se reinicia con `resume` + la opción `effort` | ⚠️ `/effort` funciona en `-p`; en el SDK, por probar |
  | `/usage` | Costo y tokens de la sesión (`result.total_cost_usd`, `modelUsage`) + `rate_limit_event` (estado, `resetsAt`). El % del plan no tiene API en el SDK: se prueba a mandar `/usage` a la sesión | ⚠️ parcial |
  | `/resume` | `listSessions({dir})` → botones → `query({resume})` | ✅ documentado |
  | `/clear` | Nuevo `query()` sin `resume` (seguro) | ✅ |
  | `/compact` | Se manda `/compact` como mensaje | ✅ regla de despacho |
  | `/stop` | `query.interrupt()` | ✅ |

- **Arranque**: lo único que tiene que correr en la laptop es el **bot** (tarea programada de
  Windows al iniciar sesión). Todo lo demás se lanza desde Telegram con `/conectar`. Abrir VS
  Code es opcional: la sesión vive en el bot, no en el panel de VS Code.
- **Pasar la sesión entre la laptop y el celular**: la sesión del bot y la del terminal o VS
  Code usan el mismo almacén (`~/.claude/projects`). Se puede seguir en la laptop con
  `claude --resume <id>` y retomar desde Telegram con `/resume`, pero **nunca con dos
  procesos a la vez** sobre la misma sesión (la doc advierte que se pierden mensajes).
  Habrá un `/soltar` que cierra la sesión en el bot y devuelve el comando de `resume`.

## 8. Prototipo mínimo propuesto (no implementado)

Objetivo: demostrar **mensaje → Claude → salida literal → permiso → aprobación** y despejar
los dos riesgos técnicos (los subagentes y el binario en Windows). Es código desechable, en
`spike/`, sin niveles ni persistencia.

- `spike/bot.ts` (unas 150 líneas): grammY + `query()` en streaming sobre un repo de prueba
  (`D:\workDev\omniclaude-sandbox`, creado vacío con `git init`).
  1. Un mensaje de texto del dueño se convierte en un `SDKUserMessage` en la cola.
  2. Cada bloque `text` del asistente se envía literal (partido a 4096 caracteres y en texto
     plano por ahora).
  3. `canUseTool`: si es AskUserQuestion, manda botones con las opciones y devuelve
     `answers`. Si es otra cosa, manda el mensaje con herramienta e input y los botones
     **Aprobar / Rechazar**, espera el `callback_query` y responde allow o deny.
  4. Allowlist mínima: solo el `chat_id` del dueño.
- Pruebas manuales que tiene que pasar:
  1. "crea hola.txt con 'hola'" → llega el permiso de Write → Aprobar → el archivo existe.
  2. Lo mismo, pero Rechazar → Claude informa que no pudo.
  3. "pregúntame con AskUserQuestion entre 3 colores" → 3 botones → la respuesta llega a Claude.
  4. "lanza un subagente en segundo plano que espere 3 minutos y luego escriba fin.txt" → el
     turno principal termina → `fin.txt` aparece igual (**subagentes vivos**).
  5. Un mensaje desde otro chat se ignora.
  6. Mandar `/effort high`, `/usage` y `/clear` como mensajes a la sesión → anotar qué hace
     cada uno en el SDK.
- Al terminar: anotar los resultados en este ADR y descartar o reescribir `spike/` en la etapa 1.

## 9. Resultados del prototipo (2026-12-22, `spike/bot.ts`, SDK 0.3.356, CLI 2.1.332)

| # | Prueba | Resultado | Evidencia |
|---|---|---|---|
| — | Emparejamiento `/start <código>` | ✅ | chat guardado en `.omniclaude/owner.json` |
| 1 | Write aprobado desde Telegram | ✅ | `hola.txt` creado 22:09 |
| 2 | Rechazar / Rechazar y explicar | ✅ | Claude recibió "El usuario rechazó: Es un test para Omniclaude" |
| 3 | AskUserQuestion con botones + "Otro" | ✅ | opción por botón y texto libre ("Negro y blanco") llegaron como `answers` |
| 4 | **Subagente en segundo plano sobrevive al fin del turno** | ✅ | turno principal terminó 22:21:15; el subagente terminó 22:25:20, la sesión despertó sola, verificó `fin.txt` y avisó |
| 5 | Mensaje de otro chat ignorado | ✅ | 5 updates "Ignorado" en consola, sin respuesta |
| 6 | `/effort`, `/usage`, `/clear` como mensaje | ✅ funcionan dentro del mismo `query()` | `/effort medium` → "Set effort level to medium (this session only)"; `/usage` → texto con % de sesión y semana; `/clear` → `conversation_reset` + nuevo `session_id` sin reiniciar el proceso |

Hallazgos:
- **Riesgo de subagentes resuelto**: con prompt en streaming la sesión no se cierra y los
  subagentes terminan; su `task-notification` despierta a la sesión.
- **Binario nativo en Windows**: pnpm instaló `@anthropic-ai/claude-agent-sdk-win32-x64` sin
  configuración extra.
- **Uso**: `rate_limit_event.rate_limit_info.unifiedWindows.{five_hour,seven_day}.utilization`
  es una **fracción** (0.88 ≈ 88 %; `/usage` mostró 90 % minutos después). Trae también
  `overageStatus`/`isUsingOverage` → se puede afirmar en `/usage` que no hay cobro extra.
  `/usage` confirma "You are currently using your subscription".
- Las salidas de comandos locales se registran en el transcript como `local_command`; el
  bot del prototipo solo reenviaba bloques `text` del asistente → en la etapa 1 hay que
  reenviar también `system/local_command_output`.
- Ruido: cada turno emite varios `system:init` y `thinking_tokens`; no enviar a Telegram.
