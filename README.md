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
pnpm start               # muestra el código de emparejamiento la primera vez
pnpm totp                # configura el código para absoluto, lo sensible y /merge
pnpm autostart install   # arranque automático + comando `omni` desde cualquier carpeta
```

Uso diario, desde la laptop y el celular: [`docs/guia-de-uso.md`](docs/guia-de-uso.md).

En Telegram: `/start <código>`, luego `/conectar`. `/ayuda` lista todos los comandos.
Para seguir en la laptop: `/soltar` devuelve el `claude --resume <id>`.

| Comando | Qué hace |
|---|---|
| `/conectar [proyecto]` | Abre una sesión en una carpeta de `WORKDEV_ROOT` |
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
