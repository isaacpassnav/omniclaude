# omniclaude

Puente **local** entre Claude Code y un bot **privado** de Telegram para dirigir sesiones de
programación desde el celular: ver la salida literal de Claude, responder sus preguntas con
botones, aprobar o rechazar acciones y mandar instrucciones.

- Corre solo en la laptop del dueño (Windows 11). Nada en la nube, sin Remote Control.
- Un solo usuario (allowlist por `chat_id`).
- Tres niveles de control: **básico**, **intermedio** y **absoluto**. Las reglas sensibles se
  aplican en código (hooks y listas de permitidos/denegados), no solo en el prompt.

## Estado

Etapa 0 (investigación + ADR). Ver [`BRIEF.md`](BRIEF.md), [`PLAN.md`](PLAN.md) y
[`docs/adr/0001-arquitectura.md`](docs/adr/0001-arquitectura.md).

## Configuración

Variables en `.env` (nunca se versiona). Ver `.env.example` cuando exista.
