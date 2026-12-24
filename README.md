# omniclaude

Puente **local** entre Claude Code y un bot **privado** de Telegram para dirigir sesiones de
programación desde el celular: ver la salida literal de Claude, responder sus preguntas con
botones, aprobar o rechazar acciones y mandar instrucciones.

- Corre solo en la laptop del dueño (Windows 11). Nada en la nube, sin Remote Control.
- Un solo usuario (allowlist por `chat_id`, emparejado con un código local).
- Niveles de control **básico**, **intermedio** y **absoluto** (con código TOTP). Las reglas sensibles
  se aplican en código: ver [`docs/seguridad.md`](docs/seguridad.md).

## Uso

```powershell
pnpm install
copy .env.example .env   # y pon TELEGRAM_TOKEN
pnpm rules:init          # preguntas para crear tus reglas (obligatorio)
pnpm rules:brief         # genera tu brief y tu plan: léelos antes de seguir
pnpm totp                # configura el código para abrir proyectos, absoluto, lo sensible y /merge
pnpm start               # muestra el código de emparejamiento la primera vez
pnpm autostart install   # arranque automático + comando `omni` desde cualquier carpeta
```

Uso diario, desde la laptop y el celular: [`docs/guia-de-uso.md`](docs/guia-de-uso.md).

En Telegram: `/start <código>`, luego `/conectar`. `/ayuda` lista todos los comandos.
Para seguir en la laptop: `/soltar` devuelve el `claude --resume <id>`.

## Tus reglas

**Es lo primero que hay que definir.** Todo lo que el bot puede hacer está en un solo archivo:
`.omniclaude/reglas.json`. Sin él, o con un error, el bot no arranca.

1. **Créalo** con `omni init` (o `pnpm rules:init`), que te hace preguntas. También puedes copiar el ejemplo
   [`reglas.example.json`](reglas.example.json) a `.omniclaude/reglas.json` y editarlo.
2. **Genera tu brief y tu plan** con `omni brief`. Salen en `.omniclaude/BRIEF.md` y `.omniclaude/PLAN.md`; el plan
   señala lo que te falta definir. Para otra carpeta: `omni brief D:/ruta`.
3. **Léelos y corrige las reglas** antes de implementar o llevar algo a producción.
4. **Aplícalas** con `omni restart`. Cada vez que cambies las reglas, repite desde el paso 2.

| Clave | Qué define |
|---|---|
| `business` | Nombre del negocio y qué es lo más delicado |
| `root`, `extraRoots` | Carpetas donde se pueden abrir proyectos. Usa `/` en las rutas |
| `baseBranch`, `protectedBranches` | Ramas a las que Claude nunca sube. Admiten `*` |
| `rules` | Comandos o rutas que se prohíben (`deny`) o piden permiso (`ask`). `match` es una expresión regular |
| `guidelines` | Reglas en texto. Se le recuerdan a Claude, pero **el código no las hace cumplir** |
| `verifyScripts`, `checks` | Scripts que corren sin preguntar en intermedio, y los que deben pasar en absoluto y antes de `/merge` |
| `limits`, `nightLock` | Topes de tiempo, costo y acciones; horas en que pide código (`"off"` lo apaga) |
| `projects` | Reglas propias de cada proyecto. Se suman a las generales |

- **Solo agregan o endurecen.** Leer `.env`, el push forzado, subir a una rama protegida o desplegar siguen
  prohibidos aunque el archivo diga otra cosa.
- **Son privadas.** Git ignora `.omniclaude/` y Claude no puede leer ni cambiar esa carpeta.
- [`BRIEF.md`](BRIEF.md) y [`PLAN.md`](PLAN.md) son los del autor: sirven de ejemplo, no de configuración.

## Comandos

| Comando | Qué hace |
|---|---|
| `/conectar [proyecto]` | Abre una sesión en una carpeta de tus reglas (pide código) |
| `/proyectos`, `/nueva <proyecto> <tarea>` | Proyectos registrados; empezar una tarea |
| `/merge` | Integra la rama en la base (si el proyecto lo permite) |
| `/reiniciar` | Reinicia el bot y reabre la sesión |
| `/nivel basico\|intermedio\|absoluto` | Cambia el nivel en caliente |
| `/rollback` | Vuelve los archivos a un punto anterior |
| `/estado`, `/usage`, `/log` | Estado, uso del plan, auditoría |
| `/model`, `/effort`, `/clear`, `/compact`, `/resume` | Comandos de Claude Code |
| `/pausa`, `/seguir`, `/stop`, `/soltar` | Control de la sesión |
| `/panico` | Apaga y bloquea el bot (se desbloquea con `omni unlock` en la laptop) |

## Logs

En PowerShell, desde la carpeta del repo:

```powershell
# Consola del bot (cuando arranca con autostart); con -Wait se ve en vivo, Ctrl+C para salir
Get-Content .omniclaude\logs\bot.log -Tail 20
Get-Content .omniclaude\logs\bot.log -Tail 20 -Wait

# Auditoría más reciente: acciones, permisos, checkpoints y errores
Get-ChildItem .omniclaude\logs\audit-*.jsonl | Sort-Object LastWriteTime | Select-Object -Last 1 | Get-Content -Tail 20 -Encoding UTF8
```

Desde Telegram, `/log` muestra lo último de la auditoría. Los logs no se suben al repo.

## Desarrollo

`pnpm check` = typecheck + lint + tests. Arquitectura en
[`docs/adr/0001-arquitectura.md`](docs/adr/0001-arquitectura.md), tareas en [`PLAN.md`](PLAN.md).
