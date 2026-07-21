/**
 * @spec-handoff
 * @interface TelegramBridge#sendTodosComplete(sessionTitle: string, todos: Array<{ content: string }>): Promise<void>
 * @interface TelegramBridge#sendSubtaskStarted(description: string, agent: string, prompt: string | undefined, sessionTitle?: string): Promise<void>
 * @behavior
 *   - [E1/plan 178] Neither function had dedicated test coverage before this plan
 *     (plan README K5 — confirmed zero hits across src/__tests__/*.ts at plan-creation
 *     time); this file is their first suite.
 *   - [Audit E1/round 2, HIGH] `sendTodosComplete`'s previously-unused
 *     `_sessionID` param is removed entirely (not renamed/consumed) — the
 *     caller (router.ts) already resolves the final title string upstream,
 *     so a raw `sessionID` positional arg carried no information the
 *     function needed. `sessionTitle: string` is now the 1st positional
 *     param, `todos` the 2nd. Renders the session title line right after the
 *     `todos.title` header line, using the exact `sendError`/`sendSessionIdle`
 *     reference pattern: `<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`.
 *   - `sendSubtaskStarted` gains a NEW trailing **optional** 4th param
 *     `sessionTitle?: string` (its signature had no sessionID/title param at all
 *     before). Renders the same line right after `subtask.title` and before
 *     `subtask.agent`, but ONLY when `sessionTitle` is truthy — when omitted (or
 *     explicitly `undefined`), the line is absent entirely rather than rendering
 *     an empty/undefined value.
 * @edge-cases
 *   - `sendTodosComplete` cold-cache fallback: the caller (router.ts) resolves
 *     `sessionTitles.get(sessionID) || sessionID` upstream (K2) — this function
 *     renders whatever string it's given verbatim, including a raw sessionID.
 *   - `sendSubtaskStarted` with `sessionTitle` omitted -> session title line is
 *     ABSENT from the rendered text (negative assertion, not just the happy path).
 * @see ../telegram.ts (sendTodosComplete, sendSubtaskStarted, sendError — the
 *   already-correct reference pattern this replicates), ../i18n/ko.ts / ../i18n/en.ts
 *   (session.idle.session, todos.title, subtask.title — all pre-existing keys, no
 *   new i18n key introduced by this plan)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import { ko } from '../i18n/ko.js';

interface TelegramBridgeInternals {
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  sendTodosComplete: (
    sessionTitle: string,
    todos: Array<{ content: string }>
  ) => Promise<void>;
  sendSubtaskStarted: (
    description: string,
    agent: string,
    prompt?: string,
    sessionTitle?: string
  ) => Promise<void>;
}

// Mirrors the exact sendError/sendSessionIdle reference pattern (E1/plan 178
// K4) — reused verbatim, no new i18n key or escaping helper introduced.
function sessionTitleLine(sessionTitle: string): string {
  return `<i>${ko.session.idle.session}:</i> <code>${sessionTitle}</code>`;
}

function createBridge() {
  const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
  const internals = bridge as unknown as TelegramBridgeInternals;
  const apiCallSpy = vi.spyOn(internals, 'apiCall').mockResolvedValue({ message_id: 42 });
  return { bridge, internals, apiCallSpy };
}

type ApiCallSpy = ReturnType<typeof createBridge>['apiCallSpy'];

function findSendMessagePayload(apiCallSpy: ApiCallSpy): Record<string, unknown> | undefined {
  const call = apiCallSpy.mock.calls.find(([method]) => method === 'sendMessage');
  return call?.[1] as Record<string, unknown> | undefined;
}

// Full-snapshot + restore-diff isolation, same approach as
// telegram-question.test.ts (E6 audit finding, round 1, LOW/Shin) — avoids
// shell-exported OPENCODE_TELEGRAM_* vars leaking into these tests.
const originalEnv = { ...process.env };

function restoreEnv(): void {
  const keys = new Set([
    ...Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_TELEGRAM_')),
    ...Object.keys(originalEnv).filter((k) => k.startsWith('OPENCODE_TELEGRAM_')),
  ]);
  for (const key of keys) {
    if (process.env[key] !== originalEnv[key]) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  }
}

beforeEach(() => {
  clearConfigCache();
  delete process.env['OPENCODE_TELEGRAM_LANGUAGE'];
  // Dedup/rate-limit are orthogonal to what this file validates (rendered
  // message content) — disable so repeated-content assertions across tests
  // in this file don't get silently swallowed by the dedup layer.
  process.env['OPENCODE_TELEGRAM_DEDUP_ENABLED'] = 'false';
  process.env['OPENCODE_TELEGRAM_RATE_LIMIT_ENABLED'] = 'false';
  // Batch is enabled by default and queues sendMessage calls behind a real
  // 5s setTimeout instead of invoking apiCall synchronously (sendTodosComplete/
  // sendSubtaskStarted call sendMessage without skipDedup: true — preexisting
  // behavior, unrelated to this plan). Disable so apiCallSpy sees the call.
  process.env['OPENCODE_TELEGRAM_BATCH_ENABLED'] = 'false';
});

afterEach(() => {
  clearConfigCache();
  restoreEnv();
  vi.restoreAllMocks();
});

describe('TelegramBridge#sendTodosComplete — session title rendering (E1/plan 178)', () => {
  it('renders the session title line right after todos.title', async () => {
    const { internals, apiCallSpy } = createBridge();
    const todos = [{ content: 'Write the spec' }, { content: 'Implement it' }];

    await internals.sendTodosComplete('Todo Session', todos);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toBeDefined();
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('Todo Session'));
    const lines = text.split('\n');
    const titleIdx = lines.findIndex((l) => l.includes(ko.todos.title));
    expect(titleIdx).toBeGreaterThanOrEqual(0);
    expect(lines[titleIdx + 1]).toBe(sessionTitleLine('Todo Session'));
  });

  it('falls back to rendering the raw sessionID as the title text when the caller passes it through unresolved (cold sessionTitles cache upstream)', async () => {
    const { internals, apiCallSpy } = createBridge();
    const todos = [{ content: 'Write the spec' }];

    await internals.sendTodosComplete('s1', todos);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('s1'));
  });

  it('still renders every todo content line unchanged alongside the new session title line', async () => {
    const { internals, apiCallSpy } = createBridge();
    const todos = [{ content: 'First todo' }, { content: 'Second todo' }];

    await internals.sendTodosComplete('Todo Session', todos);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain('First todo');
    expect(text).toContain('Second todo');
  });
});

describe('TelegramBridge#sendSubtaskStarted — session title rendering (E1/plan 178)', () => {
  it('renders the session title line right after subtask.title and before subtask.agent when sessionTitle is provided', async () => {
    const { internals, apiCallSpy } = createBridge();

    await internals.sendSubtaskStarted(
      'Investigate the failing test',
      'general',
      'Look into why X fails',
      'Subtask Session'
    );

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toBeDefined();
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('Subtask Session'));
    const lines = text.split('\n');
    const titleIdx = lines.findIndex((l) => l.includes(ko.subtask.title));
    const agentIdx = lines.findIndex((l) => l.includes(ko.subtask.agent));
    expect(titleIdx).toBeGreaterThanOrEqual(0);
    expect(lines[titleIdx + 1]).toBe(sessionTitleLine('Subtask Session'));
    expect(agentIdx).toBe(titleIdx + 2);
  });

  it('OMITS the session title line entirely when sessionTitle is not passed (negative assertion, not just the happy path)', async () => {
    const { internals, apiCallSpy } = createBridge();

    await internals.sendSubtaskStarted('Investigate the failing test', 'general', 'Look into why X fails');

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toBeDefined();
    const text = payload?.['text'] as string;
    expect(text).not.toContain(ko.session.idle.session);
  });

  it('OMITS the session title line entirely when sessionTitle is explicitly undefined (matches router.ts passing `sessionID ? ... : undefined`)', async () => {
    const { internals, apiCallSpy } = createBridge();

    await internals.sendSubtaskStarted(
      'Investigate the failing test',
      'general',
      'Look into why X fails',
      undefined
    );

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).not.toContain(ko.session.idle.session);
  });

  it('still renders description/agent/prompt unchanged alongside the new session title line', async () => {
    const { internals, apiCallSpy } = createBridge();

    await internals.sendSubtaskStarted(
      'Investigate the failing test',
      'code-reviewer',
      'Look into why X fails',
      'Subtask Session'
    );

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain('Investigate the failing test');
    expect(text).toContain('code-reviewer');
    expect(text).toContain('Look into why X fails');
  });
});
