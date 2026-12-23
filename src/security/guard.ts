/**
 * Detector de abuso: cuenta acciones del dueño en una ventana deslizante de 1 minuto.
 * Si se supera el máximo, {@link RateGuard.hit} devuelve true (el bot pone el candado).
 */
export class RateGuard {
  private hits: number[] = [];

  constructor(private readonly maxPerMinute: number) {}

  /** Registra una acción. Devuelve true si se superó el límite. */
  hit(now = Date.now()): boolean {
    this.hits = this.hits.filter((t) => now - t < 60_000);
    this.hits.push(now);
    return this.hits.length > this.maxPerMinute;
  }
}
