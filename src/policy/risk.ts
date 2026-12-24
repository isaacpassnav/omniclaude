import type { Decision } from './types.js';

/** Evaluación de una acción antes de ejecutarla (BRIEF §3.3, punto 1). */
export interface Assessment {
  risk: 'medio' | 'alto';
  /** Qué puede romper. */
  impact: string;
  /** Cómo se nota si sale mal. */
  signal: string;
  /** Cómo se vuelve atrás. */
  undo: string;
}

const CHECKPOINT = '/rollback devuelve los archivos del proyecto.';

/**
 * Evalúa por reglas una acción de riesgo. Devuelve null si es de riesgo bajo
 * (lecturas, ediciones y verificaciones: las cubre el checkpoint del turno).
 */
export function assess(decision: Decision): Assessment | null {
  switch (decision.action) {
    case 'read':
    case 'verify':
    case 'localWrite':
    case 'networkRead':
      return null;
    case 'deps':
      return {
        risk: 'medio',
        impact: 'Cambia dependencias y ejecuta sus scripts de instalación.',
        signal: 'Fallan el build o los tests, o cambia el lockfile.',
        undo: `${CHECKPOINT} node_modules no se guarda: hay que reinstalar.`,
      };
    case 'runCode':
      return {
        risk: 'medio',
        impact: 'Ejecuta código cuyo efecto no se puede revisar antes.',
        signal: 'Archivos cambiados o error en la salida.',
        undo: `${CHECKPOINT} Lo que haga fuera del proyecto no se deshace.`,
      };
    case 'destructive':
    case 'baseWrite':
      return {
        risk: 'medio',
        impact: 'Borra o descarta trabajo, o cambia la rama base.',
        signal: 'Faltan archivos o cambios en el diff.',
        undo: `${CHECKPOINT} Los ignorados por git no se guardan.`,
      };
    case 'pushWork':
      return {
        risk: 'medio',
        impact: 'Publica commits en el remoto y puede generar un preview.',
        signal: 'Se ve en GitHub o falla el CI.',
        undo: 'No se deshace con /rollback: hace falta un commit que lo revierta.',
      };
    case 'unknown':
    case 'sensitive':
    case 'forbidden':
      return {
        risk: 'alto',
        impact: 'Puede afectar algo fuera del proyecto o que no se pudo analizar.',
        signal: 'Depende de la acción: revisa el comando exacto.',
        undo: 'El checkpoint solo cubre los archivos del proyecto.',
      };
  }
}
