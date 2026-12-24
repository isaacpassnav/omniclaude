import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildConfig, loadEnv } from '../src/config/env.js';
import { evaluate } from '../src/policy/engine.js';
import { ALWAYS_ASKED, ALWAYS_DENIED } from '../src/policy/fixedRules.js';
import { LEVELS } from '../src/policy/types.js';
import { ProjectRegistry } from '../src/projects/registry.js';
import { renderBrief, renderPlan } from '../src/rules/brief.js';
import { loadRules, parseRules, readJson } from '../src/rules/rules.js';
import { askRules, literalPattern, migrateRules, toFileText, type Ask } from '../src/rules/setup.js';

const TOKEN = `123456:${'a'.repeat(35)}`;
const base = { version: 1, business: { name: 'Tienda', description: 'Vende cosas.' }, root: 'D:/proyectos', baseBranch: 'main' };
const answers = (...list: string[]): Ask => () => Promise.resolve(list.shift() ?? '');
let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omni-rules-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const write = (text: string): string => {
  const f = join(dir, 'reglas.json');
  writeFileSync(f, text);
  return f;
};

describe('archivo de reglas', () => {
  it('sin archivo el bot no arranca y dice cómo crearlo', () => {
    expect(() => loadRules(join(dir, 'reglas.json'))).toThrow(/omni init/);
  });
  it('acepta BOM y rechaza JSON roto', () => {
    expect(loadRules(write(`\uFEFF${JSON.stringify(base)}`)).limits.sessionUsd).toBe(20);
    expect(() => loadRules(write('{'))).toThrow(/no es JSON/);
  });
  it.each([
    ['sin negocio', { ...base, business: undefined }, /business/],
    ['regla que relaja', { ...base, rules: [{ match: 'x', action: 'allow', reason: 'r' }] }, /rules\.0\.action/],
    ['clave mal escrita', { ...base, protectedBranch: ['dev'] }, /protectedBranch/],
    ['tope mal escrito', { ...base, limits: { sessionUSD: 5 } }, /sessionUSD/],
  ])('rechaza: %s', (_n, raw, error) => {
    expect(() => parseRules(raw)).toThrow(error);
  });
  it('el ejemplo del repo es válido', () => {
    const rules = parseRules(readJson('reglas.example.json'));
    expect(new ProjectRegistry(rules).projects).toHaveLength(2);
  });
});

describe('.env', () => {
  it('rechaza las variables que pasaron a las reglas, sin mostrar valores', () => {
    expect(() => loadEnv({ TELEGRAM_TOKEN: TOKEN, BASE_BRANCH: 'valor-x' })).toThrow(/BASE_BRANCH/);
    expect(() => loadEnv({ TELEGRAM_TOKEN: TOKEN, BASE_BRANCH: 'valor-x' })).not.toThrow(/valor-x/);
  });
  it('los topes salen de las reglas', () => {
    const c = buildConfig(loadEnv({ TELEGRAM_TOKEN: TOKEN }), parseRules({ ...base, limits: { sessionUsd: 7 }, guidelines: ['g'] }));
    expect(c).toMatchObject({ MAX_SESSION_USD: 7, WORKDEV_ROOT: 'D:/proyectos', guidelines: ['g'], defaultLevel: 'basico' });
  });
});

describe('omni init', () => {
  it('crea reglas válidas desde las respuestas', async () => {
    const ask = answers('Tienda', 'Cobros.', 'D:\\proyectos', '', 'dev, release/*', 'terraform apply', 'a.b/c', 'Sin datos reales.', '', 'WEB, nada');
    const rules = parseRules(JSON.parse(toFileText(await askRules(ask, () => ['web', 'api']))));
    expect(rules).toMatchObject({ root: 'D:/proyectos', baseBranch: 'main', protectedBranches: ['dev', 'release/*'], guidelines: ['Sin datos reales.'] });
    expect(rules.projects.map((p) => p.path)).toEqual(['D:/proyectos/web']);
    const p = new ProjectRegistry(rules).forPath('D:\\proyectos\\web');
    const run = (command: string) => evaluate('Bash', { command }, { level: 'absoluto', projectRoot: p.path, currentBranch: 'omni/x', baseBranch: 'main', extraRules: p.rules, verifyScripts: [] }).kind;
    expect(run('terraform   apply')).toBe('deny');
    expect(run('cat a.b/c')).toBe('ask');
    expect(run('cat axb/c')).toBe('allow');
  });
  it('literalPattern escapa lo especial', () => {
    expect(new RegExp(literalPattern('rm (x) *')).test('rm  (x) *')).toBe(true);
  });
  it('migra projects.json y las variables viejas', async () => {
    const legacy = { extraRoots: ['C:/Users/x/Desktop'], projects: [{ name: 'a', path: 'D:/w/a', protectedBranches: ['dev'], rules: [{ match: 'x', action: 'ask', reason: 'r' }] }] };
    const text = toFileText(await migrateRules(answers('N', 'D'), legacy, { WORKDEV_ROOT: 'D:\\w', MAX_SESSION_USD: '5', NIGHT_LOCK: 'off', ABSOLUTE_CHECKS: 'test' }));
    const rules = parseRules(JSON.parse(text));
    expect(rules).toMatchObject({ root: 'D:/w', extraRoots: legacy.extraRoots, checks: ['test'], nightLock: null, limits: { sessionUsd: 5, maxTurns: 200 } });
    expect(new ProjectRegistry(rules).byName('a')).toMatchObject({ protectedBranches: ['dev'], rules: [{ action: 'ask' }] });
  });
});

describe('brief y plan', () => {
  it.each(LEVELS)('lo que el brief afirma como fijo es lo que decide el motor (%s)', (level) => {
    const kind = (command: string): string =>
      `${command} → ${evaluate('Bash', { command }, { level, projectRoot: 'D:\\p\\app', currentBranch: 'omni/x', baseBranch: 'main', verifyScripts: [] }).kind}`;
    for (const s of ALWAYS_DENIED.flatMap((r) => r.samples)) expect(kind(s)).toBe(`${s} → deny`);
    for (const s of ALWAYS_ASKED.flatMap((r) => r.samples)) expect(kind(s)).toBe(`${s} → ask`);
  });
  it('incluyen las reglas y señalan lo que falta', () => {
    const full = parseRules(readJson('reglas.example.json'));
    const brief = renderBrief(full);
    for (const t of ['Tienda Ejemplo', 'Cambiar la infraestructura', 'Flujo de compra', 'datos reales de clientes', '`release/*`', 'de 1:00 a 6:00']) expect(brief).toContain(t);
    expect(renderPlan(full)).toContain('pruebas: se abre sin código');
    const empty = renderPlan(parseRules(base));
    expect(empty).toContain('**prohibidos**');
    expect(empty).toContain('Registrar al menos un proyecto');
  });
});
