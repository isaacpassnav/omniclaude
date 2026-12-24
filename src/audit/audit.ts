import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Redactor } from '../security/redact.js';

/** Tipos de evento de auditoría. */
export type AuditKind =
  | 'inbound'
  | 'ignored'
  | 'command'
  | 'policy'
  | 'approval_request'
  | 'approval_result'
  | 'question'
  | 'session'
  | 'outbound'
  | 'security'
  | 'risk'
  | 'checkpoint'
  | 'error';

/**
 * Log de auditoría local en JSONL (un archivo por día, se borran los de más de `keepDays`).
 * Todo pasa por el redactor antes de escribirse.
 */
export class AuditLog {
  constructor(
    private readonly dir: string,
    private readonly redactor: Redactor,
    private readonly keepDays = 30,
  ) {
    mkdirSync(dir, { recursive: true });
    this.rotate();
  }

  private fileFor(date: Date): string {
    return join(this.dir, `audit-${date.toISOString().slice(0, 10)}.jsonl`);
  }

  /** Registra un evento. Nunca lanza: un fallo de log no debe tumbar el bot. */
  write(kind: AuditKind, data: Record<string, unknown>): void {
    try {
      const line = this.redactor.redact(JSON.stringify({ ts: new Date().toISOString(), kind, ...data }));
      appendFileSync(this.fileFor(new Date()), `${line}\n`, 'utf8');
    } catch (err) {
      console.error('No pude escribir el log de auditoría:', err instanceof Error ? err.message : err);
    }
  }

  /** Últimas `n` líneas del log de hoy (ya redactadas). */
  tail(n: number): string[] {
    const f = this.fileFor(new Date());
    if (!existsSync(f)) return [];
    return readFileSync(f, 'utf8').trimEnd().split('\n').slice(-n);
  }

  private rotate(): void {
    const limit = Date.now() - this.keepDays * 86_400_000;
    for (const name of readdirSync(this.dir)) {
      const m = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (m?.[1] && Date.parse(m[1]) < limit) rmSync(join(this.dir, name), { force: true });
    }
  }
}
