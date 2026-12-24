import { randomBytes } from 'node:crypto';

/** Resultado de una espera: el valor, o por qué terminó sin valor. */
export type WaitResult<T> = { ok: true; value: T } | { ok: false; reason: 'timeout' | 'aborted' | 'cancelled' };

interface Entry {
  settle: (r: WaitResult<unknown>) => void;
  timer: NodeJS.Timeout | null;
  label: string;
  createdAt: number;
  /** Hora de reloj: los temporizadores se congelan si la laptop se suspende. */
  expiresAt: number | null;
}

/**
 * Registro de esperas pendientes (aprobaciones, respuestas, texto libre) con expiración.
 * Cada espera se resuelve una sola vez: los clics duplicados o tardíos se ignoran.
 */
export class PendingRegistry {
  private entries = new Map<string, Entry>();

  /** Crea un id corto apto para callback_data de Telegram (≤ 64 bytes). */
  newId(): string {
    return randomBytes(4).toString('hex');
  }

  /**
   * Espera la resolución de `id`. Expira en `timeoutMs` (null = sin expiración) o con `signal`.
   */
  wait<T>(id: string, label: string, timeoutMs: number | null, signal?: AbortSignal): Promise<WaitResult<T>> {
    return new Promise((resolve) => {
      const settle = (r: WaitResult<unknown>): void => {
        const e = this.entries.get(id);
        if (!e) return;
        if (e.timer) clearTimeout(e.timer);
        this.entries.delete(id);
        resolve(r as WaitResult<T>);
      };
      const timer = timeoutMs === null ? null : setTimeout(() => {
        settle({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      this.entries.set(id, { settle, timer, label, createdAt: Date.now(), expiresAt: timeoutMs === null ? null : Date.now() + timeoutMs });
      if (signal) {
        if (signal.aborted) settle({ ok: false, reason: 'aborted' });
        else signal.addEventListener('abort', () => {
          settle({ ok: false, reason: 'aborted' });
        }, { once: true });
      }
    });
  }

  /** Resuelve una espera. Devuelve false si ya no existía (duplicado, expirada). */
  resolve(id: string, value: unknown): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    if (e.expiresAt !== null && Date.now() >= e.expiresAt) {
      e.settle({ ok: false, reason: 'timeout' });
      return false;
    }
    e.settle({ ok: true, value });
    return true;
  }

  /** Vence lo que ya pasó su hora (p. ej. tras una suspensión). */
  expireOverdue(): void {
    const now = Date.now();
    for (const e of [...this.entries.values()]) {
      if (e.expiresAt !== null && now >= e.expiresAt) e.settle({ ok: false, reason: 'timeout' });
    }
  }

  /** Indica si una espera sigue vigente. */
  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Cancela una espera. */
  cancel(id: string): void {
    this.entries.get(id)?.settle({ ok: false, reason: 'cancelled' });
  }

  /** Cancela todas las esperas (al cerrar sesión o en pánico). */
  cancelAll(): void {
    for (const e of [...this.entries.values()]) e.settle({ ok: false, reason: 'cancelled' });
  }

  /** Descripción de lo pendiente, para /estado. */
  list(): { label: string; ageSec: number }[] {
    const now = Date.now();
    return [...this.entries.values()].map((e) => ({ label: e.label, ageSec: Math.round((now - e.createdAt) / 1000) }));
  }
}
