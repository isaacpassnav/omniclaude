import type { CheckResult } from '../verify/verify.js';
import type { Change, Checkpoint, CheckpointStore } from './checkpoint.js';

/** Cómo terminó la revisión de un turno. */
export type TurnOutcome =
  | { kind: 'unchanged' }
  | { kind: 'unverified' }
  | { kind: 'cancelled' }
  | { kind: 'ok'; results: CheckResult[] }
  /** Primer fallo: se le pide a Claude que lo corrija. */
  | { kind: 'retry'; failed: CheckResult[] }
  /** Segundo fallo: los archivos volvieron al inicio del turno. */
  | { kind: 'rolledBack'; failed: CheckResult[]; target: Checkpoint; before: Checkpoint; changes: Change[] }
  /** Segundo fallo, pero cambió la rama: no se restaura solo. */
  | { kind: 'branchChanged'; failed: CheckResult[]; target: Checkpoint };

/**
 * Protege un turno: checkpoint al inicio, verificación al final y vuelta atrás si falla
 * dos veces. Solo cuentan los scripts que estaban en verde al activar el nivel absoluto.
 */
export class TurnGuard {
  /** Scripts que deben seguir en verde. */
  baseline: string[] = [];
  private start: Checkpoint | null = null;
  private failures = 0;

  constructor(
    readonly store: CheckpointStore,
    private readonly run: (scripts: readonly string[], signal: AbortSignal) => Promise<CheckResult[]>,
  ) {}

  /** Checkpoint del inicio del turno, si ya hubo alguna acción con efecto. */
  get turnStart(): Checkpoint | null {
    return this.start;
  }

  /** Garantiza el checkpoint del turno; con `risky` crea además uno justo antes de la acción. */
  async beforeEffect(label: string, risky: boolean): Promise<Checkpoint> {
    if (this.start && !risky) return this.start;
    const cp = await this.store.create(label);
    this.start ??= cp;
    return cp;
  }

  /** Olvida el turno actual (sin tocar archivos). */
  reset(): void {
    this.start = null;
    this.failures = 0;
  }

  /** Revisa el turno terminado y, si hace falta, restaura los archivos. */
  async finish(signal: AbortSignal): Promise<TurnOutcome> {
    const start = this.start;
    if (!start) return { kind: 'unchanged' };
    const end = await this.store.create('fin del turno');
    if (end.tree === start.tree) {
      this.reset();
      return { kind: 'unchanged' };
    }
    if (this.baseline.length === 0) {
      this.reset();
      return { kind: 'unverified' };
    }
    const results = await this.run(this.baseline, signal);
    if (signal.aborted) return { kind: 'cancelled' };
    const failed = results.filter((r) => !r.ok);
    if (failed.length === 0) {
      this.reset();
      return { kind: 'ok', results };
    }
    if (this.failures === 0) {
      this.failures = 1;
      return { kind: 'retry', failed };
    }
    this.reset();
    if (end.branch !== start.branch) return { kind: 'branchChanged', failed, target: start };
    const { before, changes } = await this.store.restore(start);
    return { kind: 'rolledBack', failed, target: start, before, changes };
  }
}
