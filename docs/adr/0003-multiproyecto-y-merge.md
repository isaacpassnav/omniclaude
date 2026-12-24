# ADR 0003 — Multiproyecto, reinicios y /merge

Estado: aceptado (2026-12-23). El registro pasó a `reglas.json`: ver ADR 0004.

## Decisiones
1. **Una sola sesión activa en total.** Con dos proyectos en un mismo chat es fácil aprobar algo en el
   equivocado. `/nueva`, `/conectar` y `/resume` se rechazan mientras Claude trabaja.
2. **Registro en `.omniclaude/projects.json`.** El motor ya prohíbe a Claude esa carpeta, así que no puede
   cambiar sus reglas. Las reglas extra solo admiten `ask` y `deny`. Archivo inválido = el bot no arranca.
3. **Reinicio sin iniciativa propia.** La sesión se reabre, pero Claude no recibe nada hasta que el dueño
   pulsa Continuar. Absoluto baja a intermedio y los permisos pendientes caducan.
4. **Vencimientos por hora de reloj.** Los temporizadores se congelan al suspender la laptop: una
   aprobación vencida no puede revivir al despertar.
5. **`/merge` lo ejecuta el bot, no Claude.** Es el cambio de configuración local que prevé el brief §3.4:
   - apagado por defecto y solo activable en la laptop, por proyecto;
   - exige rama limpia y al día con `origin/<base>`, tests en verde y código TOTP;
   - crea el commit de merge con `git commit-tree` (no cambia de rama) y hace push sin `--force`;
   - avisa si la rama toca tests, build o CI, porque eso puede falsear la verificación.
6. **Arranque.** La tarea de Windows se dispara al iniciar sesión, al desbloquear y cada 5 minutos.
   `omni stop` la deshabilita para respetar un apagado intencional.

## Límites
- `/merge` necesita un remoto `origin`.
- `medex` lo tiene apagado: según su `DEPLOY.md`, Koyeb está conectado a `main`.
- Los tests del proyecto son código de la rama: en verde no garantiza que esté bien. Por eso se muestra el resumen.
- Con la laptop apagada o suspendida no hay forma de encender el bot desde Telegram.
