import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeSession, type SessionHooks } from '../src/claude/session.js';

/** Claude Code anuncia un session_id al arrancar, antes de que exista la conversación. */
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const stream = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'id-1' };
      for await (const m of prompt) if (!m) yield m;
    })();
    return Object.assign(stream, { interrupt: () => Promise.resolve(), close: () => undefined });
  },
}));

const onClosed = vi.fn(() => Promise.resolve());
const open = (resumeId?: string): ClaudeSession => {
  const s = new ClaudeSession(
    {
      projectRoot: 'D:\\x', level: 'basico', baseBranch: 'main', protectedBranches: [], extraRules: [], verifyScripts: [], maxTurns: 1, stripEnv: [],
      ...(resumeId ? { resumeId } : {}),
    },
    { onClosed } as unknown as SessionHooks,
  );
  s.start();
  return s;
};

beforeEach(() => {
  onClosed.mockClear();
});

describe('sessionId solo si hay conversación que retomar', () => {
  it('es null hasta el primer mensaje, aunque Claude ya anunciara un id', async () => {
    const s = open();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.sessionId).toBeNull();
    s.send('/usage');
    expect(s.sessionId).toBeNull();
    s.send('hola');
    expect(s.sessionId).toBe('id-1');
    await s.close('fin');
  });

  it('al retomar se conserva desde el inicio', async () => {
    const s = open('id-0');
    expect(s.sessionId).toBe('id-0');
    await s.close('fin');
  });
});
