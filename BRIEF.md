# omniclaude — brief inicial

> **Este brief es un ejemplo real, no una configuración.** Describe el caso de su autor: sus
> proyectos, rutas, ramas y reglas. Si vas a usar el bot, cambia esa información según tu negocio
> y tus reglas (sobre todo §1, §2, §3.4, §3.5 y §8) **antes de implementar o llevar algo a
> producción**. Editar este archivo no cambia lo que el bot permite: eso se aplica en código
> (`src/policy/`) y en tus reglas, `.omniclaude/reglas.json` (modelo: `reglas.example.json`). Con ellas,
> `omni brief` genera tu propio brief y tu plan.

> Documento de arranque escrito el 2026-12-22 desde la sesión de Edubba. Es la fuente de
> verdad del alcance hasta que exista `PLAN.md` en este repo. Todo lo marcado **[verificar]**
> debe comprobarse contra la documentación oficial antes de diseñar sobre ello.

## 1. Qué es

Un puente **local** entre Claude Code y un bot **privado** de Telegram(por ahora) para que el dueño dirija sesiones de programación desde el celular cuando no está frente a la laptop:
ver el progreso, responder preguntas, aprobar o rechazar acciones y mandar instrucciones.

- Corre **solo en la laptop** del dueño (Windows 11, PowerShell, disco cifrado). Nada en la nube.
- **No usa Remote Control ni sesiones de claude.ai**: el dueño no quiere que la sesión
  viva en el navegador de una cuenta compartida. El único canal remoto es su bot de Telegram.
- Un solo usuario: el dueño. Cualquier otro chat se ignora y se registra.
- Sirve para **todos sus proyectos** de `D:\workDev` (Edubba = `medex`, AltoquePay, etc.),
  no solo para uno. Prioridad actual: los proyectos propios en esta laptop.

## 2. Origen (qué ya existe y qué se aprendió)

En `D:\workDev\medex` hay una primera versión, **solo para Edubba**:
- Skill `D:\workDev\medex\.claude\skills\omniclaude\SKILL.md`: reglas del modo autónomo
  (pipeline de agentes, puertas de calidad, decisiones, prohibidos, cierre). Es la base de
  las reglas por proyecto; leerla completa.
- Lanzador `D:\workDev\medex\scripts\omniclaude.ps1`: arranca `claude --bg --permission-mode auto`,
  mantiene la laptop despierta y espera. Hook `.githooks/pre-push` bloquea push a `main`
  cuando `OMNICLAUDE=1`.

Lecciones que hay que respetar:
- **`claude -p` mata a los subagentes** que siguen corriendo cuando cierra su turno; por eso
  el lanzador usa `--bg`. La nueva arquitectura debe mantener viva la sesión hasta que
  terminen los subagentes.
- Con `--bg`, lo que pide permiso queda esperando a `claude attach`: el dueño no se entera
  si no está en la laptop. **Ese es el problema que resuelve este proyecto.**
- En PowerShell 5.1 lo que `claude` escribe por stderr se vuelve error: no usar
  `ErrorActionPreference = 'Stop'` alrededor de llamadas a `claude`.
- Red corporativa con inspección TLS: Node necesita `NODE_OPTIONS=--use-system-ca`
  (también para llamar a `api.telegram.org`); git con `-c http.sslBackend=schannel`.

## 3. Requisitos funcionales

### 3.1 Telegram
- Bot **nuevo** (no EdubbaBot, que es de alertas de producción). Token en `.env`, validado con zod.
- Allowlist por `chat_id` del dueño. Mensajes de otros chats: no responder, registrar.
- Comandos mínimos: `/start` (vincular), `/proyectos`, `/nueva <proyecto> <tarea>`,
  `/nivel basico|intermedio|absoluto`, `/estado`, `/pausa`, `/seguir`, `/stop` (kill switch),
  `/rollback`, `/log`, `/ayuda`. Texto libre = instrucción para la sesión activa.

### 3.2 Salida literal
- Reenviar **literalmente** lo que Claude escribe (texto del asistente), sin resumir.
  Si trae varias opciones, deben verse todas tal cual.
- Partir mensajes > 4096 caracteres sin romper bloques de código; escapar el formato de
  Telegram correctamente (o enviar como texto plano si el escape falla).
- Preguntas de Claude (AskUserQuestion) → botones inline con cada opción + "Otro" (texto
  libre). Multiselección si la pregunta lo permite.
- Pedidos de permiso → mensaje con: herramienta, comando/archivo exacto, nivel actual,
  por qué es sensible, y botones **Aprobar / Rechazar / Rechazar y explicar**.
- Progreso: aviso al arrancar, al cambiar de fase, al terminar subagentes, al hacer commit,
  y resumen final (rama, commits, tests, qué falta). Sin spam: agrupar eventos seguidos.
- **Redacción de secretos** antes de enviar cualquier cosa a Telegram (Telegram no es
  cifrado de extremo a extremo): patrones de tokens/keys/URLs con contraseña (tomar como
  base `D:\workDev\medex\scripts\check-secrets.mjs`). Nunca enviar contenido de `.env`.

### 3.3 Niveles de control

| Nivel | Hace solo | Pregunta por Telegram |
|-------|-----------|-----------------------|
| **Básico** | Leer, buscar, planificar, proponer | Cualquier edición, comando con efectos o red |
| **Intermedio** | Editar y correr tests/lint/build en una rama de trabajo, commits | Instalar dependencias, push, migraciones, borrar archivos, comandos fuera del repo |
| **Absoluto** | Todo lo anterior + push a su rama de trabajo y previews | Solo lo **sensible** (ver 3.4) |

**Absoluto no es "sin pensar".** Antes de cada acción con efecto relevante debe:
1. Evaluar pros, contras y riesgo (qué puede romper, cómo se nota, a quién afecta).
2. **Crear un punto de restauración** antes de actuar (p. ej. commit/tag de checkpoint o
   worktree aislado; copia de archivos fuera de git si los toca) y registrar cómo volver.
3. Verificar después (tests, arranque, diff) y, si algo falla, volver al checkpoint solo.
4. Dejar la evaluación en el log y un resumen en Telegram.

### 3.4 Sensible = siempre pide permiso (en cualquier nivel) o está prohibido
- **Prohibido sin excepción** (ni con aprobación desde Telegram, salvo que el dueño lo
  cambie en la configuración local): push/merge/rebase a `main`, `--force`, deploy a
  producción, escribir en BD de producción, leer o imprimir `.env`/secretos/tokens,
  cambiar cuentas/MFA/DNS/facturación, publicar contenido clínico.
- **Pide permiso**: borrar fuera de la carpeta del proyecto o en masa, instalar algo
  global o en el sistema, cambiar configuración de Windows/registro/servicios/energía
  (excepto mantener despierta la laptop mientras trabaja), red hacia servicios que
  escriben (APIs con efectos, publicar paquetes), gastar dinero, tocar otro proyecto.
- Las reglas propias de cada proyecto (su `CLAUDE.md` y skills) **se suman**, nunca se relajan.
- Las reglas deben **aplicarse en código** (lista de permitidos/denegados, hooks de
  pre-tool-use, hook de git), no solo pedírselas al modelo en el prompt.

### 3.5 Multiproyecto
- Registro local de proyectos (ruta, rama base, patrón de ramas de trabajo, comandos de
  verificación, reglas extra). Edubba (`D:\workDev\medex`) y AltoquePay (`D:\workDev\AltoquePay`) primero.
- Una sesión activa por proyecto; lock para no lanzar dos sobre la misma carpeta.

## 4. Requisitos no funcionales
- **Seguridad**: allowlist de chat, token fuera del repo, redacción de secretos, aprobaciones
  con **expiración** (sin respuesta en N minutos = rechazar), confirmación extra para pasar
  a "absoluto", log de auditoría local (JSONL) de cada mensaje, aprobación y acción.
- **Resiliencia**: reconexión a Telegram con backoff, persistir estado (sesión, nivel,
  aprobaciones pendientes) para sobrevivir a reinicios del bot, una sola instancia, mantener
  la laptop despierta mientras hay sesión y restaurar después, `/estado` con heartbeat.
- **Observabilidad**: logs locales rotados; `/log` devuelve las últimas líneas (redactadas).
- **Costos/uso**: avisar cuando la sesión choca con límites de uso y pausar limpio.

## 5. Decisión técnica a investigar primero (etapa 0) [verificar]
Elegir cómo controlar Claude Code, con la cuenta ya iniciada en la laptop:
- **Opción A**: Claude Agent SDK (TypeScript), sesión con entrada en streaming, callback de
  permisos (`canUseTool`) y hooks. [verificar] si funciona con la sesión/suscripción ya
  iniciada o exige API key; si mantiene vivos los subagentes.
- **Opción B**: CLI `claude -p` con `--input-format stream-json`/`--output-format stream-json`
  y `--permission-prompt-tool` apuntando a un MCP local del bot. [verificar] la vida de los
  subagentes (lección de 2.) y cómo llegan AskUserQuestion y los permisos.
- **Opción C**: plugin oficial de *channels* de Telegram (research preview) + perfiles de
  permisos. [verificar] si reenvía aprobaciones; probablemente insuficiente para los niveles.
Usar el agente `claude-code-guide` para leer la documentación oficial. Entregar un ADR con
la opción elegida, por qué, y un prototipo mínimo que demuestre: mensaje → Claude → salida
literal → pedido de permiso → aprobación desde Telegram.

## 6. Etapas
0. **Investigación + ADR + prototipo** (arriba). Sin seguir hasta que el dueño apruebe.
1. **MVP**: un proyecto, niveles básico e intermedio, salida literal, preguntas con botones,
   permisos con expiración, `/stop`, log de auditoría, redacción de secretos.
2. **Absoluto**: evaluación de riesgo, checkpoints y `/rollback`, verificación posterior.
3. **Multiproyecto y resiliencia**: registro de proyectos, persistencia, reinicio
   automático al prender la laptop (tarea programada de Windows), una sola instancia.
4. **Más adelante (solo anotar)**: escalabilidad (varios runners), integración con el
   lanzador nocturno, métricas, otros canales.

## 7. Casos end-to-end obligatorios (tests y pruebas manuales)
**Positivos**: tarea completa en intermedio con commits y tests verdes; pregunta con 3
opciones respondida por botón; respuesta "Otro" con texto libre; aprobación de push a rama
de trabajo; salida larga partida en varios mensajes con código intacto; cambio de nivel en
medio de una sesión; dos proyectos en secuencia.

**Negativos**: mensaje desde otro chat; aprobación que expira; rechazo con explicación;
intento de push a `main` (bloqueado aunque se apruebe); intento de leer `.env`; comando
destructivo fuera del repo; secreto en la salida (debe llegar redactado); token inválido
o bot sin red; tests rojos (no hace commit en verde falso); límite de uso alcanzado.

**Bordes**: laptop se suspende o pierde Wi-Fi a media tarea; bot reiniciado con una
aprobación pendiente; dos `/nueva` sobre el mismo proyecto; `/stop` mientras corre un
subagente; mensajes que llegan desordenados o duplicados; caracteres especiales/emoji en
la salida; checkpoint y `/rollback` tras un cambio que rompe el build; repo con cambios
sin commit al iniciar.

## 8. Convenciones del dueño
- Código en inglés; comentarios, docs y textos del bot en **español**.
- TypeScript estricto, prohibido `any`; JSDoc en funciones públicas; errores explícitos;
  env validado con zod; tests con Vitest. Licencias compatibles con uso comercial.
- Commits de una línea `feat|fix|chore(scope): descripción en español`, **sin
  Co-Authored-By** ni rastro de IA. El dueño decide cuándo hacer push.
- Explicar y esperar OK antes de cambios importantes; probar en local antes de proponer commit.
- Antes de cada etapa, recomendar modelo y esfuerzo (Fable solo con OK del dueño).
- Al cerrar cada sesión: `PLAN.md` y `CHANGELOG.md` al día + handoff en memoria.
