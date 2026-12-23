# omniclaude

Puente **local** entre Claude Code y un bot **privado** de Telegram para dirigir sesiones de
programación desde el celular: ver la salida literal de Claude, responder sus preguntas con
botones, aprobar o rechazar acciones y mandar instrucciones.

- Corre solo en la laptop del dueño (Windows 11). Nada en la nube, sin Remote Control.
- Un solo usuario (allowlist por `chat_id`, emparejado con un código local).
- Niveles de control **básico** e **intermedio** (absoluto en la etapa 2). Las reglas sensibles
  se aplican en código: ver [`docs/seguridad.md`](docs/seguridad.md).

## Uso

```powershell
pnpm install
copy .env.example .env   # y pon TELEGRAM_TOKEN
pnpm start               # muestra el código de emparejamiento la primera vez
```

En Telegram: `/start <código>`, luego `/conectar`. `/ayuda` lista todos los comandos.
Para seguir en la laptop: `/soltar` devuelve el `claude --resume <id>`.

| Comando | Qué hace |
|---|---|
| `/conectar [proyecto]` | Abre una sesión en una carpeta de `WORKDEV_ROOT` |
| `/nivel basico\|intermedio` | Cambia el nivel en caliente |
| `/estado`, `/usage`, `/log` | Estado, uso del plan, auditoría |
| `/model`, `/effort`, `/clear`, `/compact`, `/resume` | Comandos de Claude Code |
| `/pausa`, `/seguir`, `/stop`, `/soltar` | Control de la sesión |
| `/panico` | Apaga y bloquea el bot (se desbloquea con `pnpm unlock` en la laptop) |

## Desarrollo

`pnpm check` = typecheck + lint + tests. Arquitectura en
[`docs/adr/0001-arquitectura.md`](docs/adr/0001-arquitectura.md), tareas en [`PLAN.md`](PLAN.md).
