# ADR 0004 — Reglas en un solo lugar

Estado: aceptado (2026-12-24).

## Problema
Las reglas estaban repartidas entre `.env`, `projects.json`, el brief y el código. Quien quisiera usar el bot
tenía que descubrirlas, y el brief podía decir algo distinto de lo que el bot hacía.

## Decisiones
1. **Un archivo privado, `.omniclaude/reglas.json`,** con negocio, proyectos, ramas, prohibiciones, permisos,
   topes y horarios. Reemplaza a `projects.json`. En `.env` queda solo el token y lo técnico.
2. **Sin reglas válidas el bot no arranca.** Una clave mal escrita también es un error.
3. **Solo agregan o endurecen.** `rules` admite `ask` y `deny`. Lo prohibido en `src/policy/` no se puede quitar,
   y un proyecto no puede relajar lo general.
4. **Reglas en texto aparte (`guidelines`).** Van al prompt y al brief, marcadas como no aplicadas por código.
5. **`omni init`** crea el archivo con preguntas o migra el formato anterior, con respaldo.
6. **`omni brief`** genera `BRIEF.md` y `PLAN.md` con una plantilla fija, sin IA. Un test comprueba que lo que el
   brief llama "fijo en el código" es lo que decide el motor. Por defecto salen en `.omniclaude/`, que git ignora,
   porque llevan nombres y rutas de proyectos.
7. **Las variables viejas en `.env` son un error,** no se ignoran: un tope que no se aplica es peor que no arrancar.

## Límites
- `rules` compara texto: un comando equivalente escrito de otra forma puede no coincidir. Lo que el motor no
  reconoce se pregunta de todos modos.
- `allowMerge` y `openWithoutCode` son las únicas opciones que dan más libertad, por proyecto y apagadas por defecto.
