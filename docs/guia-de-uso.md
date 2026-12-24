# Guía de uso: laptop y celular

## Historias de usuario

### 1. Salgo apurado: solo abro y enchufo la laptop
> Como dueño, quiero que el bot esté encendido sin escribir ningún comando, para trabajar desde el celular.

| Cómo estaba la laptop | Qué tienes que hacer |
|---|---|
| Suspendida (tapa cerrada) | Abrirla y enchufarla. El bot sigue vivo y se reconecta. |
| Apagada o reiniciada | Encenderla y esperar el 🟢. Windows suele iniciar tu sesión solo, con la pantalla bloqueada, y el bot arranca detrás. |
| No llegó el 🟢 en unos 2 minutos | Poner tu PIN una vez: esa vez Windows no inició la sesión solo. |
| Encendida, pero el bot se había caído | Nada: revive solo en 5 minutos como máximo. |

Déjala con la **tapa abierta** y enchufada: cerrarla la suspende. La pantalla se puede bloquear (`Win + L`).
Señal de que está listo: te llega 🟢 a Telegram, o `/estado` responde.

### 2. Estoy en la laptop, en cualquier carpeta
> Como dueño, quiero controlar el bot sin ir a su carpeta.

Funciona igual en cmd, PowerShell, Git Bash y la terminal de VS Code:

| Comando | Qué hace |
|---|---|
| `omni status` | ¿Está encendido y conectado a Telegram? |
| `omni start` | Lo enciende y confirma la conexión |
| `omni restart` | Lo reinicia (tras cambiar código, `.env` o las reglas) |
| `omni stop` | Lo apaga **y no revive** hasta `omni start` |
| `omni log` | Últimas líneas de la consola del bot |
| `omni unlock` | Quita el candado de `/panico` |
| `omni totp` | Configura el código de la app autenticadora |
| `omni init` | Crea tus reglas con preguntas (`.omniclaude/reglas.json`) |
| `omni brief [carpeta]` | Genera tu brief y tu plan desde las reglas |

`omniclaude` es otra cosa: el lanzador antiguo de Edubba.

### 3. Estoy en la calle y quiero avanzar un proyecto
> Como dueño, quiero dar una tarea, aprobar lo delicado y revisar el resultado desde el celular.

1. `/proyectos` para ver el estado de cada uno.
2. `/nueva medex <tarea>`. Si hay cambios sin commit, eliges seguir ahí o usar un worktree.
3. Respondes preguntas y permisos con los botones.
4. Claude deja el trabajo en una rama `omni/<fecha>-<tarea>`.

### 4. Quiero llevar la rama a main desde el celular
- **Proyectos con `/merge` apagado (medex):** pídele a Claude un pull request y haz el merge en la app de GitHub.
- **Proyectos con `/merge` activado:** escribe `/merge`. El bot corre las verificaciones, te muestra
  commits y archivos, y pide tu código. Claude nunca puede hacerlo por su cuenta.

### 5. El bot se comporta raro
`/reiniciar` desde el celular: vuelve en segundos, reabre la sesión y te deja elegir Continuar o Cerrar.

### 6. Vuelvo a la laptop
`/soltar` cierra la sesión del bot y te da el `claude --resume <id>` para seguir en la terminal.

## Pausas automáticas
- **Costo:** al pasar `limits.sessionUsd` estimados (20 por defecto) Claude **termina su tarea** y después el bot
  pregunta: Seguir, Guardar avance y cerrar, o Cerrar. Si llega a 1,5 veces el tope sin terminar (30), la corta,
  Claude deja un handoff en su memoria del proyecto y la sesión queda en pausa.
  Con la suscripción no se cobra: es un freno por si Claude se descontrola.
- **Límite de uso del plan:** corta el turno, guarda tus mensajes y te avisa cuando se libera.

## Bloqueo de madrugada
De **1:00 a 6:00** (`nightLock` en las reglas) el bot pide tu código antes de obedecer. Lo pones una vez y vale
hasta que termina la franja o se reinicia el bot; después ejecuta lo que habías pedido.
`/pausa`, `/stop` y `/panico` funcionan siempre sin código. Las tareas que ya estaban en curso siguen.

## Lo que no se puede hacer desde el celular
- **Encender el bot si la laptop está apagada, suspendida o sin internet.** El bot vive en la laptop:
  si está apagado, no hay nadie que escuche tu mensaje.
- **Encenderlo después de `omni stop`** o quitar el candado de `/panico`. Es a propósito.
- Lo que escribas con el bot apagado no se procesa: al volver te dice cuántos mensajes llegaron.

## Qué proyectos se pueden abrir
- **🔑 Todos piden tu código**: los de `root`, registrados o no, y los repos git de `extraRoots` (tu Escritorio).
  Un código aceptado hace menos de 2 minutos también vale.
- **🔓 Se abren directo** solo los marcados con `"openWithoutCode": true` en las reglas (hoy, `omniclaude-sandbox`).

## Registrar un proyecto
En la laptop, agrégalo en `projects` de `.omniclaude/reglas.json` (modelo: `reglas.example.json`), usa rutas con `/` y
luego `omni restart`. Si hay un error, el bot no arranca y `omni start` muestra cuál es.

- `protectedBranches`: ramas que se tratan como `main`. Admite `*`.
- `rules`: solo endurecen (`ask` o `deny`).
- `allowMerge`: actívalo solo si un push a la base **no** despliega a producción.

## Pruebas manuales de resiliencia
1. **Suspensión:** con una tarea en curso, cierra la tapa 3 minutos y ábrela. Debe llegar 😴 y seguir respondiendo.
2. **Wi-Fi:** pide algo que requiera permiso, corta el Wi-Fi 1 minuto y vuelve. El permiso debe llegar.
3. **Reinicio con permiso pendiente:** `/reiniciar` con un permiso sin responder. Debe decir cuál caducó,
   y el botón viejo debe responder "Ya no está vigente".
