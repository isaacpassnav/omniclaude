/** Genera el brief y el plan a partir de las reglas. Plantilla fija, sin IA: dice lo que el bot aplica. */
import { ALWAYS_ASKED, ALWAYS_DENIED } from '../policy/fixedRules.js';
import type { ExtraRule } from '../policy/types.js';
import { ProjectRegistry, type Project } from '../projects/registry.js';
import type { Rules } from './rules.js';

const HEADER = '> Generado por `omni brief` desde `reglas.json`. Para cambiarlo, edita las reglas y vuelve a generarlo.';
const bullets = (items: readonly string[], empty: string): string => (items.length > 0 ? items.map((i) => `- ${i}`).join('\n') : `- ${empty}`);
const code = (items: readonly string[]): string => items.map((i) => `\`${i}\``).join(', ') || 'ninguno';
const rule = (r: ExtraRule): string => `${r.reason} (\`${r.match.source}\`)`;
const pick = (rules: readonly ExtraRule[], action: ExtraRule['action']): string[] => rules.filter((r) => r.action === action).map(rule);

function projectSection(p: Project, rules: Rules): string {
  const own = p.rules.slice(rules.rules.length);
  const lines = [
    `Carpeta: \`${p.path}\``,
    `Rama base: \`${p.baseBranch}\` · También protegidas: ${code(p.protectedBranches)}`,
    `Ramas de trabajo: \`${p.workBranch}\``,
    `Verificación (los scripts que existan): ${code(p.checks)}`,
    `\`/merge\` desde el bot: ${p.allowMerge ? 'activado, con verificación y código' : 'apagado'}`,
    `Para abrirlo: ${p.openWithoutCode ? '**sin código** (solo para repos de prueba)' : 'pide código'}`,
    ...pick(own, 'deny').map((r) => `Prohibido aquí: ${r}`),
    ...pick(own, 'ask').map((r) => `Pide permiso aquí: ${r}`),
  ];
  return `### ${p.name}\n${bullets(lines, '')}`;
}

/** Brief: negocio, proyectos, prohibiciones, permisos y topes. */
export function renderBrief(rules: Rules): string {
  const { projects } = new ProjectRegistry(rules);
  const { limits: l, nightLock: n } = rules;
  return `# ${rules.business.name} — brief

${HEADER}

## 1. Negocio
${rules.business.description}

## 2. Reglas

### Prohibido siempre (fijo en el código)
${bullets(ALWAYS_DENIED.map((r) => r.text), '')}

### Pide permiso siempre (fijo en el código)
${bullets(ALWAYS_ASKED.map((r) => r.text), '')}

### Prohibido por tus reglas
${bullets(pick(rules.rules, 'deny'), 'Sin reglas propias.')}

### Pide permiso por tus reglas
${bullets(pick(rules.rules, 'ask'), 'Sin reglas propias.')}

### Criterios escritos
Se le recuerdan a Claude en cada mensaje, pero **el código no los hace cumplir**. Lo crítico va en \`rules\`.

${bullets(rules.guidelines, 'Ninguno.')}

## 3. Ramas y verificación
- Rama base: \`${rules.baseBranch}\` · También protegidas: ${code(rules.protectedBranches)}
- Scripts que corren sin preguntar en intermedio: ${code(rules.verifyScripts)}
- Deben pasar en absoluto y antes de \`/merge\`: ${code(rules.checks)}

## 4. Proyectos
Raíz: \`${rules.root}\` · Otras carpetas: ${code(rules.extraRoots)}

${projects.map((p) => projectSection(p, rules)).join('\n\n') || 'Ninguno registrado: todos usan las reglas generales y piden código.'}

## 5. Topes
- Nivel al conectar: ${l.defaultLevel} · Nivel absoluto: ${l.absoluteMinutes} min como máximo
- Permiso sin respuesta: se rechaza a los ${l.approvalMinutes} min
- Por sesión: ${l.sessionMinutes} min, ${l.sessionUsd} USD estimados y ${l.maxTurns} turnos por mensaje
- Más de ${l.actionsPerMinute} acciones por minuto: el bot se bloquea
- Bloqueo nocturno: ${n ? `de ${n.from}:00 a ${n.to}:00 pide código` : 'apagado'}
`;
}

/** Plan: pasos desde las reglas hasta producción, con lo que falta definir ya señalado. */
export function renderPlan(rules: Rules): string {
  const { projects } = new ProjectRegistry(rules);
  const gaps: string[] = [];
  if (!rules.rules.some((r) => r.action === 'deny')) gaps.push('Definir qué comandos o rutas están **prohibidos** en tu negocio (`rules` con `deny`).');
  if (!rules.rules.some((r) => r.action === 'ask')) gaps.push('Definir qué debe **pedir permiso** siempre (`rules` con `ask`).');
  if (rules.guidelines.length === 0) gaps.push('Escribir los criterios que no se pueden revisar por comando (`guidelines`).');
  if (projects.length === 0) gaps.push('Registrar al menos un proyecto (`projects`).');
  for (const p of projects) {
    if (p.checks.length === 0) gaps.push(`${p.name}: no tiene verificación obligatoria (\`checks\`).`);
    if (p.openWithoutCode) gaps.push(`${p.name}: se abre sin código. Confirmar que es un repo de prueba.`);
    if (p.allowMerge) gaps.push(`${p.name}: tiene \`/merge\` activado. Confirmar que un push a \`${p.baseBranch}\` no despliega a producción.`);
  }
  const todo = (items: readonly string[]): string => items.map((i) => `- [ ] ${i}`).join('\n');
  return `# ${rules.business.name} — plan

${HEADER}

## 1. Cerrar las reglas (antes de implementar)
${todo([...gaps, 'Leer `BRIEF.md` completo y confirmar que cada regla es la que quieres.'])}

## 2. Puesta en marcha
${todo(['`omni totp`: configurar el código.', '`omni restart` y emparejar el bot con `/start <código>`.', '`/proyectos`: revisar ramas protegidas y `/merge` de cada uno.'])}

## 3. Probar las reglas en un repo de prueba
${todo([
    'Pedir que lea `.env`: debe negarse.',
    `Pedir un push a \`${rules.baseBranch}\`: debe negarse.`,
    ...rules.rules.map((r) => `${r.reason}: debe ${r.action === 'deny' ? 'negarse' : 'pedir permiso'}.`),
    'Dejar un permiso sin responder: debe rechazarse solo.',
  ])}

## 4. Implementar, por proyecto
${projects
  .map((p) => `### ${p.name}\n${todo([`Definir la primera tarea y trabajar en una rama \`${p.workBranch}\`.`, `Pasar la verificación: ${code(p.checks)}.`, 'Revisar los cambios antes de integrarlos.'])}`)
  .join('\n\n') || '- [ ] Registrar proyectos y volver a generar el plan.'}

## 5. Antes de producción
${todo(['Verificación en verde y cambios revisados por una persona.', 'Saber cómo volver atrás y tener respaldo de los datos.', 'El despliegue lo hace el dueño: el bot no despliega.'])}
`;
}
