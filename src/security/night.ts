/** Franja horaria en la que usar el bot exige el código TOTP (hora local de la laptop). */
export interface NightWindow {
  from: number;
  to: number;
}

/** Si `now` cae en la franja, devuelve cuándo termina; si no, null. Admite cruzar la medianoche. */
export function nightEnd(now: Date, window: NightWindow | null): Date | null {
  if (!window) return null;
  const { from, to } = window;
  const h = now.getHours();
  const inside = from < to ? h >= from && h < to : h >= from || h < to;
  if (!inside) return null;
  const end = new Date(now);
  end.setHours(to, 0, 0, 0);
  if (end <= now) end.setDate(end.getDate() + 1);
  return end;
}
