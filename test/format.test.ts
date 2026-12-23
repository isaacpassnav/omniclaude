import { describe, expect, it } from 'vitest';
import { detectNumberedOptions, splitMessage } from '../src/telegram/format.js';

const fences = (s: string): number => (s.match(/^\s*```/gm) ?? []).length;

describe('splitMessage', () => {
  it('texto corto queda igual', () => {
    expect(splitMessage('hola ✅')).toEqual(['hola ✅']);
  });

  it('ningún trozo supera el límite y no se pierde texto', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `línea ${i} con emoji 🚀 y acentos áéí`);
    const text = lines.join('\n');
    const parts = splitMessage(text, 1000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1000);
    expect(parts.join('\n')).toBe(text);
  });

  it('cierra y reabre bloques de código al partir', () => {
    const code = Array.from({ length: 200 }, (_, i) => `const x${i} = ${i};`).join('\n');
    const text = `Antes\n\`\`\`ts\n${code}\n\`\`\`\nDespués`;
    const parts = splitMessage(text, 800);
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(800);
      expect(fences(p) % 2, `bloques balanceados en:\n${p.slice(0, 80)}`).toBe(0);
    }
    expect(parts[1]?.startsWith('```ts')).toBe(true);
    expect(parts.at(-1)).toContain('Después');
  });

  it('parte líneas larguísimas sin romper emoji', () => {
    const text = '😀'.repeat(3000);
    const parts = splitMessage(text, 1000);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1000);
    expect(parts.join('')).toBe(text);
  });
});

describe('detectNumberedOptions', () => {
  it('detecta opciones al final', () => {
    expect(detectNumberedOptions('¿Cómo sigo?\n\n1. Opción A\n2. Opción B\n3) Opción C')).toEqual(['Opción A', 'Opción B', 'Opción C']);
  });
  it('acepta negritas markdown', () => {
    expect(detectNumberedOptions('Elige:\n**1.** Rápido\n**2.** Seguro')).toEqual(['Rápido', 'Seguro']);
  });
  it('ignora listas que no terminan el mensaje', () => {
    expect(detectNumberedOptions('Pasos:\n1. a\n2. b\n\nListo, ya terminé.')).toEqual([]);
  });
  it('ignora listas que no empiezan en 1', () => {
    expect(detectNumberedOptions('x\n3. a\n4. b')).toEqual([]);
  });
  it('una sola opción no cuenta', () => {
    expect(detectNumberedOptions('1. solo una')).toEqual([]);
  });
});
