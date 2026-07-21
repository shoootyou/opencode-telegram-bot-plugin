/**
 * @spec-handoff
 * @interface TelegramBridge#sendQuestionNotification(sessionID: string, questions: QuestionInfo[]): Promise<void>
 * @behavior
 *   - [NEW, E9] Notification-only message informing the user that OpenCode
 *     is waiting for input on one or more `ask`-tool questions.
 *   - Sends via the existing private `sendMessage(text, undefined, true)` —
 *     2nd param `undefined` (NO `inlineKeyboard`) and 3rd param `true`
 *     (`skipDedup`). Mirrors `sendPermissionRequest`'s non-polling branch
 *     exactly, NOT `sendSessionIdle`/`sendTodosComplete`/`sendSubtaskStarted`/
 *     `sendError` (which call `sendMessage(text)` with no 3rd arg and are
 *     therefore subject to dedup + the batch-flush timer).
 *   - `skipDedup: true` sets `priority: 'high'` inside `sendMessage`, which
 *     bypasses the `batch.enabled && priority === 'normal'` queueing branch
 *     and sends immediately via `sendWithRateLimit` — a question blocks
 *     session execution the same way a permission request does, so it must
 *     never be silently deduped against a similarly-worded prior message or
 *     delayed by the `batch.intervalMs` window.
 *   - Reuses the EXISTING, currently-orphaned i18n keys already defined in
 *     `src/i18n/en.ts` / `src/i18n/ko.ts` under `session.waiting.*` (`title`,
 *     `prompt`, `please_respond`) — these keys exist and are already tested
 *     (`i18n.test.ts`) but are not wired to any handler today. No new i18n
 *     keys are added by this step.
 *   - Renders EVERY entry in `questions[]` (a request can bundle multiple
 *     questions — do not assume length 1): escaped `header` (in an `<i>`
 *     tag) and escaped `question` text (indented), using `escapeHtml` on all
 *     interpolated content, matching every other `send*` method's
 *     convention.
 *   - Does NOT render `options` / `multiple` / `custom` in the message body
 *     — out of scope for this notification-only "go check OpenCode" ping.
 * @edge-cases
 *   - Single-question array -> outgoing message text contains that
 *     question's escaped header + escaped question text.
 *   - Multi-question array (2+ entries) -> outgoing message text contains
 *     ALL entries' escaped header + text, not just `questions[0]`.
 *   - Outgoing `apiCall('sendMessage', payload)` has NO `reply_markup` key
 *     — proves notification-only (no interactive/reply capability). This is
 *     the defining constraint of this step: Decision D9 explicitly scopes
 *     out answering a question from Telegram (inline keyboard, callback
 *     correlation back to the pending `question.asked` request) — see the
 *     plan README for the scope rationale. Do not add any interactive/reply
 *     capability when implementing this.
 * @see ../telegram.ts (sendQuestionNotification to add; sendPermissionRequest
 *   is the pattern to mirror for the skipDedup/no-keyboard call), ../types.ts
 *   (QuestionInfo, QuestionOption to add), ../i18n/en.ts / ../i18n/ko.ts
 *   (session.waiting.* keys — reused, not added)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import type { QuestionInfo } from '../types.js';

interface TelegramBridgeInternals {
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  sendQuestionNotification: (sessionID: string, questions: QuestionInfo[]) => Promise<void>;
}

type ApiCallSpy = ReturnType<typeof createApiCallSpy>;

function createApiCallSpy(internals: TelegramBridgeInternals) {
  return vi.spyOn(internals, 'apiCall').mockResolvedValue(undefined);
}

function createBridge() {
  const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
  const internals = bridge as unknown as TelegramBridgeInternals;
  const apiCallSpy = createApiCallSpy(internals);
  return { bridge, internals, apiCallSpy };
}

// Mirrors telegram-callback.test.ts's findAnswerCallbackText helper: locate
// the specific apiCall invocation we care about among all calls captured by
// the spy, rather than assuming call order/index.
function findSendMessagePayload(apiCallSpy: ApiCallSpy): Record<string, unknown> | undefined {
  const call = apiCallSpy.mock.calls.find(([method]) => method === 'sendMessage');
  return call?.[1] as Record<string, unknown> | undefined;
}

beforeEach(() => {
  clearConfigCache();
  // Rate limiting is orthogonal to what this file validates (notification
  // content + skipDedup/no-keyboard wiring) — disable it so multi-call
  // tests don't block on the real 5s default minIntervalMs.
  process.env['OPENCODE_TELEGRAM_RATE_LIMIT_ENABLED'] = 'false';
});

afterEach(() => {
  clearConfigCache();
  delete process.env['OPENCODE_TELEGRAM_RATE_LIMIT_ENABLED'];
  delete process.env['OPENCODE_TELEGRAM_DEDUP_ENABLED'];
  delete process.env['OPENCODE_TELEGRAM_BATCH_ENABLED'];
  vi.restoreAllMocks();
});

describe('TelegramBridge#sendQuestionNotification', () => {
  it('sends a message with NO reply_markup key (notification-only — proves no inline keyboard is attached)', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [] },
    ];

    await internals.sendQuestionNotification('s1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty('reply_markup');
  });

  it('renders the escaped question and header text for a single-question case', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach <should> we take?',
        header: 'Approach & Plan',
        options: [{ label: 'A', description: 'desc A' }],
      },
    ];

    await internals.sendQuestionNotification('s1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain('Approach &amp; Plan');
    expect(text).toContain('Which approach &lt;should&gt; we take?');
  });

  it('renders ALL entries for a multi-question case, not just questions[0]', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'First question text', header: 'First Header', options: [] },
      { question: 'Second question text', header: 'Second Header', options: [] },
    ];

    await internals.sendQuestionNotification('s1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain('First Header');
    expect(text).toContain('First question text');
    expect(text).toContain('Second Header');
    expect(text).toContain('Second question text');
  });

  it('bypasses dedup (skipDedup: true) — two identical calls both reach apiCall("sendMessage", ...)', async () => {
    process.env['OPENCODE_TELEGRAM_DEDUP_ENABLED'] = 'true';
    clearConfigCache();

    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Same question text', header: 'Same Header', options: [] },
    ];

    // If sendQuestionNotification called sendMessage(text) without the 3rd
    // `skipDedup: true` argument (like sendSessionIdle/sendTodosComplete
    // do), the dedup layer would silently swallow this second identical
    // call and apiCall would only fire once.
    await internals.sendQuestionNotification('s1', questions);
    await internals.sendQuestionNotification('s1', questions);

    const sendMessageCalls = apiCallSpy.mock.calls.filter(([method]) => method === 'sendMessage');
    expect(sendMessageCalls).toHaveLength(2);
  });

  it('is not queued into the batch (skipDedup implies priority: high, bypassing batch.enabled)', async () => {
    process.env['OPENCODE_TELEGRAM_BATCH_ENABLED'] = 'true';
    clearConfigCache();

    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Batch bypass check', header: 'Header', options: [] },
    ];

    await internals.sendQuestionNotification('s1', questions);

    // If this were queued (priority: 'normal'), apiCall('sendMessage', ...)
    // would not have fired yet — it would sit in messageQueue awaiting the
    // batch.intervalMs flush timer. Asserting it fired synchronously after
    // the awaited call proves skipDedup routed it via the immediate
    // sendWithRateLimit path instead.
    const sendMessageCalls = apiCallSpy.mock.calls.filter(([method]) => method === 'sendMessage');
    expect(sendMessageCalls).toHaveLength(1);
  });
});
