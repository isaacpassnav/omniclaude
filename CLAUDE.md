# omniclaude — instrucciones del proyecto

Bot privado de Telegram que controla Claude Code desde el celular. Alcance en `BRIEF.md`,
decisión de arquitectura en `docs/adr/`, tareas en `PLAN.md`.

## Idioma
- Código (identificadores, nombres de archivo, tipos) en **inglés**.
- Comentarios, JSDoc, docs, mensajes de commit y textos del bot en **español**.

## Código
- TypeScript estricto (`strict`, `noUncheckedIndexedAccess`). **Prohibido `any`** (usar
  `unknown` + validación). Nada de `@ts-ignore`.
- JSDoc en toda función/clase exportada.
- Errores explícitos: clases de error propias o `Result`, nunca `catch {}` vacío.
- Variables de entorno validadas con **zod** al arrancar; si falta algo, falla con mensaje claro.
- Tests con **Vitest**. Cada caso del §7 del brief termina siendo un test o una prueba manual
  documentada.
- Dependencias solo con licencia compatible con uso comercial (MIT, Apache-2.0, BSD, ISC).
  Preguntar antes de añadir una dependencia nueva.

## Seguridad (no negociable)
- Nunca leer, imprimir ni enviar el contenido de `.env` (ni en logs, ni a Telegram, ni en tests).
- Todo lo que sale hacia Telegram pasa por el redactor de secretos.
- Las reglas de §3.4 del brief se aplican **en código** (hooks/listas), no solo en el prompt.
- Las reglas de cada proyecto controlado (su `CLAUDE.md` y skills) se suman, nunca se relajan.

## Entorno (Windows 11, PowerShell 5.1)
- Red con inspección TLS: `NODE_OPTIONS=--use-system-ca` para Node (incluye `api.telegram.org`);
  git con `-c http.sslBackend=schannel`.
- No usar `$ErrorActionPreference = 'Stop'` alrededor de llamadas a `claude` (stderr → error en PS 5.1).
- Gestor de paquetes: pnpm.

## Git
- Commits de una línea: `feat|fix|chore(scope): descripción en español`.
- **Sin `Co-Authored-By` ni rastro de IA** en commits ni PRs.
- El dueño decide cuándo hacer push. Nunca push sin pedirlo.

## Forma de trabajo
- Explicar y esperar OK antes de cambios importantes (arquitectura, dependencias, seguridad).
- Probar en local (typecheck, lint, tests) antes de proponer un commit.
- Antes de cada etapa, recomendar modelo y esfuerzo (Fable solo con OK del dueño).
- Al cerrar cada sesión: `PLAN.md` y `CHANGELOG.md` al día + handoff en memoria.
