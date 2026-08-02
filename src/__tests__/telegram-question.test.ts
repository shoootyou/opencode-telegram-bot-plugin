/**
 * @spec-handoff
 * @interface TelegramBridge#sendQuestionRequest(sessionID: string, sessionTitle: string, requestID: string, questions: QuestionInfo[]): Promise<void>
 * @interface TelegramBridge#sendPermissionRequest(sessionID: string, sessionTitle: string, permissionID: string, permission: string, metadata: Record<string, unknown>): Promise<void>
 * @behavior
 *   - [E1/plan 178] Both functions gained a new 2nd positional `sessionTitle: string`
 *     param (shifting every arg after `sessionID` one slot right). Every rendering
 *     branch — `sendQuestionRequest`'s 3 gate branches (notify-only fallback,
 *     D9 fallback, interactive) AND `sendPermissionRequest` — renders it as a new
 *     line using the exact `sendError`/`sendSessionIdle` reference pattern:
 *     `<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`.
 *     `buildQuestionFallbackLines(questions, sessionTitle)` (shared by gate branches
 *     1 and 2) renders it right after its own `session.waiting.title` line; the
 *     interactive path (gate branch 3) renders it right after its own
 *     `session.waiting.title` line too — same line format, independently rendered
 *     since gate branch 3 doesn't call the shared helper.
 *     `sendPermissionRequest` renders it right after its `permission.title` line,
 *     before `permission.action`.
 *   - [E3] Renamed/extended from `sendQuestionNotification` (plan `173`/E9). Implements
 *     the RFC's 4-branch gate, evaluated in this order:
 *     1. `questions.length > 1` OR `!getConfig().polling.enabled` -> notify-only fallback
 *        (header + escaped `header`/`question` per entry, NO `reply_markup`) — identical
 *        rendering to E9's `sendQuestionNotification`, extracted into a shared helper.
 *     2. Else `questions.length === 1 && questions[0].multiple === true &&
 *        questions[0].custom === false` (D9) -> same fallback helper PLUS an extra line:
 *        `t('question.multiple_custom_unsupported', lang)`.
 *     3. Else -> interactive path: builds an inline keyboard (one button per
 *        option, `text: String(index + 1)`, `callback_data: q:<key>:<optionIndex>`; a skip button
 *        `callback_data: q:<key>:reject`; and, ONLY IF `questions[0].custom !== false &&
 *        getConfig().allowedUserId` is truthy, a custom-answer button
 *        `callback_data: q:<key>:custom`), sends via a DIRECT `apiCall('sendMessage', ...)`
 *        (not the private `sendMessage()` wrapper, to capture `message_id`), and stores a
 *        `PendingQuestion` in `pendingQuestions` keyed by the SHARED `nextCallbackKey`
 *        counter instance already used by `pendingPermissions` (D11 — same field, no
 *        second counter).
 *     4. If `multiple === true` on the interactive path (only reachable there when
 *        `custom !== false`, since D9 already diverted the `custom === false` case),
 *        the message text gets an extra `t('question.multiple_hint', lang)` line.
 * @edge-cases
 *   - `>1` questions -> fallback, no keyboard (branch 1a).
 *   - `polling.enabled: false` (default) + 1 question -> fallback, no keyboard (branch 1b).
 *   - `multiple: true, custom: false`, 1 question, polling enabled -> fallback + the D9
 *     unsupported-combo line, no keyboard (branch 2, distinct from branch 1's own trigger).
 *   - Interactive path: custom button present iff `custom !== false && allowedUserId` set;
 *     absent when `allowedUserId` unset even with `custom !== false`; absent when
 *     `custom === false` (non-D9, i.e. `multiple` not `true`) even with `allowedUserId` set.
 *   - `multiple: true, custom: true` (interactive) -> `multiple_hint` line present;
 *     `multiple: false`/undefined -> absent.
 *   - Successful interactive send -> exactly one `pendingQuestions` entry with correct
 *     `sessionID`/`requestID`/`header`/`options`/`multiple`/`custom`/`optionsMessageID`.
 *   - `nextCallbackKey` is the SAME instance field used by `sendPermissionRequest` — a
 *     permission send followed by a question send yields sequential keys across both
 *     `pendingPermissions`/`pendingQuestions` Maps, not independently-reset counters.
 *   - [E1/plan 190] `formatQuestionOptionLines(options: QuestionOption[]): string[]` (new
 *     private helper) returns one 1-indexed line per option, `` `${i+1}. ${escapeHtml(label)}
 *     — ${escapeHtml(description)}` `` — label and description are escaped independently
 *     (never concatenated-then-escaped), literal `" — "` separator, no i18n key. Empty input
 *     -> empty array. `sendQuestionRequest`'s interactive path (gate branch 3) appends these
 *     lines to its own `lines` array right after header/question, BEFORE the multiple-hint
 *     line (if any) and the final join+send, and its `optionButtons` map switches
 *     `text: option.label` -> `text: String(index + 1)`;
 *     `callback_data: q:<key>:<index>` is UNCHANGED (answer resolution still reads
 *     `pending.options[index].label`, never button text). `buildQuestionFallbackLines` appends
 *     the same lines per question inside its existing loop, guarded to only run when
 *     `question.options` is non-empty (no dangling numbered block for an empty-options
 *     question); numbering restarts at 1 for each question's own option set.
 *   - [E1/plan 191] Interactive-keyboard sends in BOTH functions are additionally gated on
 *     `this.isPollingOwner` (private instance field, true only after `.start()` wins the
 *     `acquirePollLock()` race). `sendQuestionRequest`'s gate branch 3 condition becomes
 *     `questions.length > 1 || !config.polling.enabled || !this.isPollingOwner` — same
 *     `buildQuestionFallbackLines` fallback, no new branch. `sendPermissionRequest`'s
 *     interactive/`respond_in_app` `if` condition becomes `config.polling.enabled &&
 *     this.isPollingOwner` — same existing `else` (`permission.respond_in_app`) branch, no
 *     new copy. Rationale: each `TelegramBridge` instance (one per OpenCode
 *     session/subagent) has its own private `pendingQuestions`/`pendingPermissions` Maps,
 *     but only the poll-lock owner ever receives callback updates — a non-owner sending a
 *     button creates a click no listener can ever resolve.
 * @edge-cases (isPollingOwner, plan 191)
 *   - `config.polling.enabled: true`, `isPollingOwner: false` -> fallback (no `reply_markup`,
 *     no `pendingQuestions`/`pendingPermissions` entry) for BOTH functions, regardless of
 *     otherwise-interactive-eligible shape (single question, `custom !== false`, etc.).
 *   - `config.polling.enabled: true`, `isPollingOwner: true` -> unchanged pre-fix interactive
 *     behavior for BOTH functions (explicit regression guard, independent of the
 *     bulk-updated `enablePolling()`-based tests above).
 * @see ../telegram.ts (sendQuestionRequest, PendingQuestion, cleanupPendingQuestions,
 *   PENDING_QUESTION_TTL_MS to add; sendPermissionRequest is the row-grouping/counter
 *   precedent), ../types.ts (QuestionInfo, QuestionOption), ../i18n/ko.ts / ../i18n/en.ts
 *   (question.* keys — already defined by E2, reused here)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import { ko } from '../i18n/ko.js';
import type { QuestionInfo, QuestionOption, InlineKeyboardButton } from '../types.js';

// Local mirror of the not-yet-existing PendingQuestion interface (per E3 spec) — kept
// local rather than imported since telegram.ts doesn't declare it yet. Mirrors the same
// pattern telegram-callback.test.ts uses for PendingPermission ahead of E4.
interface PendingQuestion {
  sessionID: string;
  requestID: string;
  header: string;
  options: QuestionOption[];
  multiple: boolean;
  custom: boolean;
  optionsMessageID: number;
  forceReplyMessageID?: number;
  createdAt: number;
}

interface PendingPermission {
  sessionID: string;
  permissionID: string;
  createdAt: number;
}

interface TelegramBridgeInternals {
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  sendQuestionRequest: (
    sessionID: string,
    sessionTitle: string,
    requestID: string,
    questions: QuestionInfo[]
  ) => Promise<void>;
  sendPermissionRequest: (
    sessionID: string,
    sessionTitle: string,
    permissionID: string,
    permission: string,
    metadata: Record<string, unknown>
  ) => Promise<void>;
  pendingQuestions: Map<number, PendingQuestion>;
  pendingPermissions: Map<number, PendingPermission>;
  formatQuestionOptionLines: (options: QuestionOption[]) => string[];
  // [E1/plan 191] Settable via the cast-to-internals pattern (same as apiCall/
  // pendingQuestions/pendingPermissions above) so tests can simulate both the
  // poll-lock owner and non-owner instance without calling the real .start()
  // (which would spawn a real lock-file/polling loop).
  isPollingOwner: boolean;
}

// Mirrors the exact `sendError`/`sendSessionIdle` reference pattern (E1/plan 178
// K4) — reused verbatim, no new i18n key or escaping helper introduced.
function sessionTitleLine(sessionTitle: string): string {
  return `<i>${ko.session.idle.session}:</i> <code>${sessionTitle}</code>`;
}

type ApiCallSpy = ReturnType<typeof createApiCallSpy>;

// Resolves every apiCall with a { message_id } shape — harmless for the notify-only
// fallback paths (which fire-and-forget through the private sendMessage() wrapper and
// never inspect the response) and required for the interactive path, which captures
// message_id directly off the raw apiCall response to populate optionsMessageID.
function createApiCallSpy(internals: TelegramBridgeInternals) {
  return vi.spyOn(internals, 'apiCall').mockResolvedValue({ message_id: 42 });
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

function flattenKeyboard(payload: Record<string, unknown> | undefined): InlineKeyboardButton[] {
  const replyMarkup = payload?.['reply_markup'] as
    | { inline_keyboard?: InlineKeyboardButton[][] }
    | undefined;
  return (replyMarkup?.inline_keyboard ?? []).flat();
}

// [E1/plan 191] Sets BOTH `config.polling.enabled` AND `internals.isPollingOwner
// = true` — a real `.start()` call would set both together after winning the
// poll-lock race, and every pre-existing call site of this helper implicitly
// assumed "polling enabled" meant "this instance owns the lock" (there was no
// gate to prove otherwise). Requires `internals` to already exist, so callers
// must construct the bridge via `createBridge()` BEFORE calling this helper
// (reordered at every call site below).
function enablePolling(internals: TelegramBridgeInternals): void {
  process.env['OPENCODE_TELEGRAM_POLLING_ENABLED'] = 'true';
  clearConfigCache();
  internals.isPollingOwner = true;
}

// [E1/plan 191] Config-only counterpart used by the new non-owner fallback
// tests: enables `config.polling.enabled` WITHOUT touching `isPollingOwner`,
// so it stays at its constructor default (`false`) — simulating a "send-only"
// instance that lost the poll-lock race but still has polling configured on.
function enablePollingConfigOnly(): void {
  process.env['OPENCODE_TELEGRAM_POLLING_ENABLED'] = 'true';
  clearConfigCache();
}

// Full-snapshot + restore-diff isolation, backported from config.test.ts (E6 audit
// finding, round 1, LOW/Shin): the prior ad-hoc "delete a fixed list of vars by hand"
// approach in beforeEach/afterEach missed OPENCODE_TELEGRAM_ALLOWED_USER_ID, so a
// shell-exported value (e.g. a real bot's .env sourced into the dev shell, or
// `OPENCODE_TELEGRAM_ALLOWED_USER_ID=999999 vitest ...`) leaked into tests that assert
// the "no allowedUserId configured" default (e.g. the custom-button-omitted case),
// producing false failures unrelated to what those tests actually validate. Snapshot
// captures every OPENCODE_TELEGRAM_* var present at file-load time; restoreEnv below
// diffs against it and additionally sweeps any NEW OPENCODE_TELEGRAM_* key a test may
// have introduced mid-run (config.test.ts's own diff loop only covers keys that existed
// in its snapshot — this closes that gap for this file).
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
  // Guard against shell-exported OPENCODE_TELEGRAM_* vars (e.g. a real bot's
  // .env sourced into the dev shell) leaking into the very first test. Tests
  // rely on the factory defaults (language: 'ko', polling.enabled: false,
  // allowedUserId: unset) unless a test opts in explicitly (see enablePolling()
  // below, or an explicit assignment) — mirrors the delete-before-read pattern
  // config.test.ts uses per-test.
  delete process.env['OPENCODE_TELEGRAM_LANGUAGE'];
  delete process.env['OPENCODE_TELEGRAM_POLLING_ENABLED'];
  delete process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'];
  // Rate limiting is orthogonal to what this file validates (notification
  // content + skipDedup/no-keyboard wiring) — disable it so multi-call
  // tests don't block on the real 5s default minIntervalMs.
  process.env['OPENCODE_TELEGRAM_RATE_LIMIT_ENABLED'] = 'false';
});

afterEach(() => {
  clearConfigCache();
  restoreEnv();
  vi.restoreAllMocks();
});

describe('TelegramBridge#formatQuestionOptionLines (helper) — isolated', () => {
  it('returns a 1-indexed "N. <label> — <description>" line per option, in input order', () => {
    const { internals } = createBridge();
    const options: QuestionOption[] = [
      { label: 'Option A', description: 'desc A' },
      { label: 'Option B', description: 'desc B' },
      { label: 'Option C', description: 'desc C' },
    ];

    const result = internals.formatQuestionOptionLines(options);

    expect(result).toEqual(['1. Option A — desc A', '2. Option B — desc B', '3. Option C — desc C']);
  });

  it('escapes HTML-significant characters in label and description independently (no double-escaping, separator stays literal)', () => {
    const { internals } = createBridge();
    const options: QuestionOption[] = [{ label: 'A <b>&</b>', description: 'has & and <tag>' }];

    const result = internals.formatQuestionOptionLines(options);

    expect(result).toEqual(['1. A &lt;b&gt;&amp;&lt;/b&gt; — has &amp; and &lt;tag&gt;']);
  });

  it('returns an empty array for an empty options list', () => {
    const { internals } = createBridge();

    expect(internals.formatQuestionOptionLines([])).toEqual([]);
  });
});

describe('TelegramBridge#sendQuestionRequest — notify-only fallback (gate branch 1)', () => {
  it('sends a message with NO reply_markup key when polling is disabled (default) for a single question', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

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

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain('Approach &amp; Plan');
    expect(text).toContain('Which approach &lt;should&gt; we take?');
  });

  it('renders the session title line (same session.idle.session label + <code> pattern as sendError/sendSessionIdle), right after session.waiting.title', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [] },
    ];

    await internals.sendQuestionRequest('s1', 'My Cool Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('My Cool Session'));
    // Position: right after the session.waiting.title line, per
    // buildQuestionFallbackLines' rendering contract.
    const lines = text.split('\n');
    const titleIdx = lines.findIndex((l) => l.includes(ko.session.waiting.title));
    expect(lines[titleIdx + 1]).toBe(sessionTitleLine('My Cool Session'));
  });

  it('falls back to rendering the raw sessionID as the title text when the caller passes it through unresolved (cold sessionTitles cache upstream)', async () => {
    // sendQuestionRequest itself never touches EventRouter.sessionTitles —
    // the cold-cache `|| sessionID` fallback happens in router.ts before
    // this function is ever called (K2). This asserts the function renders
    // whatever string it's given verbatim, including a raw sessionID.
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [] },
    ];

    await internals.sendQuestionRequest('s1', 's1', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('s1'));
  });

  it('renders ALL entries for a multi-question case (>1 forces fallback even with polling enabled), not just questions[0]', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      { question: 'First question text', header: 'First Header', options: [] },
      { question: 'Second question text', header: 'Second Header', options: [] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).not.toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    expect(text).toContain('First Header');
    expect(text).toContain('First question text');
    expect(text).toContain('Second Header');
    expect(text).toContain('Second question text');
  });

  it('renders numbered "N. <label> — <description>" lines per question, restarting at 1 for each question\'s own option set', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'First question text',
        header: 'First Header',
        options: [
          { label: 'FQ Option A', description: 'fq desc A' },
          { label: 'FQ Option B', description: 'fq desc B' },
        ],
      },
      {
        question: 'Second question text',
        header: 'Second Header',
        options: [{ label: 'SQ Option A', description: 'sq desc A' }],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    const lines = text.split('\n');
    expect(lines).toContain('1. FQ Option A — fq desc A');
    expect(lines).toContain('2. FQ Option B — fq desc B');
    expect(lines).toContain('1. SQ Option A — sq desc A');
  });

  it('renders no numbered-options block for a question with an empty options array', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).not.toMatch(/^\d+\.\s/m);
  });

  it('escapes HTML-significant characters in numbered option lines within the fallback text', async () => {
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [{ label: 'A <b>&</b>', description: 'has & and <tag>' }],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain('1. A &lt;b&gt;&amp;&lt;/b&gt; — has &amp; and &lt;tag&gt;');
  });

  it('bypasses dedup (skipDedup: true) — two identical calls both reach apiCall("sendMessage", ...)', async () => {
    process.env['OPENCODE_TELEGRAM_DEDUP_ENABLED'] = 'true';
    clearConfigCache();

    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Same question text', header: 'Same Header', options: [] },
    ];

    // If the fallback branch called sendMessage(text) without the 3rd
    // `skipDedup: true` argument (like sendSessionIdle/sendTodosComplete
    // do), the dedup layer would silently swallow this second identical
    // call and apiCall would only fire once.
    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);
    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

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

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    // If this were queued (priority: 'normal'), apiCall('sendMessage', ...)
    // would not have fired yet — it would sit in messageQueue awaiting the
    // batch.intervalMs flush timer. Asserting it fired synchronously after
    // the awaited call proves skipDedup routed it via the immediate
    // sendWithRateLimit path instead.
    const sendMessageCalls = apiCallSpy.mock.calls.filter(([method]) => method === 'sendMessage');
    expect(sendMessageCalls).toHaveLength(1);
  });
});

describe('TelegramBridge#sendQuestionRequest — D9 fallback (multiple:true, custom:false, gate branch 2)', () => {
  it('has NO keyboard and includes the multiple_custom_unsupported line, even though polling is enabled and length===1', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Pick as many as apply',
        header: 'Multi pick',
        options: [
          { label: 'A', description: 'desc A' },
          { label: 'B', description: 'desc B' },
        ],
        multiple: true,
        custom: false,
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).not.toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    expect(text).toContain(ko.question.multiple_custom_unsupported);
  });

  it('renders the session title line via the same shared buildQuestionFallbackLines helper as gate branch 1', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Pick as many as apply',
        header: 'Multi pick',
        options: [
          { label: 'A', description: 'desc A' },
          { label: 'B', description: 'desc B' },
        ],
        multiple: true,
        custom: false,
      },
    ];

    await internals.sendQuestionRequest('s1', 'D9 Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('D9 Session'));
  });

  it('renders numbered "N. <label> — <description>" lines in the D9 fallback text (same numbering contract as gate branch 1)', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Pick as many as apply',
        header: 'Multi pick',
        options: [
          { label: 'A', description: 'desc A' },
          { label: 'B', description: 'desc B' },
        ],
        multiple: true,
        custom: false,
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    const lines = text.split('\n');
    expect(lines).toContain('1. A — desc A');
    expect(lines).toContain('2. B — desc B');
  });
});

describe('TelegramBridge#sendQuestionRequest — interactive path (gate branch 3)', () => {
  it('renders one button per option (callback_data q:<key>:<index>) and a skip button (q:<key>:reject)', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Option A', description: 'desc A' },
          { label: 'Option B', description: 'desc B' },
          { label: 'Option C', description: 'desc C' },
        ],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const [key] = internals.pendingQuestions.keys();
    const payload = findSendMessagePayload(apiCallSpy);
    const buttons = flattenKeyboard(payload);
    const callbackData = buttons.map((b) => b.callback_data);

    expect(callbackData).toContain(`q:${key}:0`);
    expect(callbackData).toContain(`q:${key}:1`);
    expect(callbackData).toContain(`q:${key}:2`);
    expect(callbackData).toContain(`q:${key}:reject`);
  });

  it('sets each option button\'s text to its plain 1-indexed number (not the label); callback_data stays "q:<key>:<index>" (regression guard)', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Option A', description: 'desc A' },
          { label: 'Option B', description: 'desc B' },
          { label: 'Option C', description: 'desc C' },
        ],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const [key] = internals.pendingQuestions.keys();
    const payload = findSendMessagePayload(apiCallSpy);
    const buttons = flattenKeyboard(payload);
    const optionButtonTexts = questions[0]!.options.map(
      (_, index) => buttons.find((b) => b.callback_data === `q:${key}:${index}`)?.text
    );

    expect(optionButtonTexts).toEqual(['1', '2', '3']);
  });

  it('renders numbered "N. <label> — <description>" lines for every option, in order, in the message text', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Option A', description: 'desc A' },
          { label: 'Option B', description: 'desc B' },
          { label: 'Option C', description: 'desc C' },
        ],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    // Sanity: this must actually be the interactive path (keyboard present),
    // not an accidental fall-through to the fallback rendering.
    expect(payload).toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    const lines = text.split('\n');
    const idx1 = lines.indexOf('1. Option A — desc A');
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(lines[idx1 + 1]).toBe('2. Option B — desc B');
    expect(lines[idx1 + 2]).toBe('3. Option C — desc C');
  });

  it('escapes HTML-significant characters (`<`, `&`) in numbered option lines independently for label and description', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [{ label: 'A <b>&</b>', description: 'has & and <tag>' }],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    // Sanity: this must actually be the interactive path (keyboard present),
    // not an accidental fall-through to the fallback rendering.
    expect(payload).toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    expect(text).toContain('1. A &lt;b&gt;&amp;&lt;/b&gt; — has &amp; and &lt;tag&gt;');
  });

  it('renders the session title line right after session.waiting.title, independently of the shared fallback helper (gate branch 3 builds its own lines array)', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [{ label: 'A', description: 'desc A' }] },
    ];

    await internals.sendQuestionRequest('s1', 'Interactive Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    // Sanity: this must actually be the interactive path (keyboard present),
    // not an accidental fall-through to the fallback rendering.
    expect(payload).toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('Interactive Session'));
    const lines = text.split('\n');
    const titleIdx = lines.findIndex((l) => l.includes(ko.session.waiting.title));
    expect(lines[titleIdx + 1]).toBe(sessionTitleLine('Interactive Session'));
  });

  it('includes the custom-answer button (q:<key>:custom) when custom !== false AND allowedUserId is set', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = '111111';
    clearConfigCache();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [{ label: 'A', description: 'desc A' }] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const [key] = internals.pendingQuestions.keys();
    const payload = findSendMessagePayload(apiCallSpy);
    const buttons = flattenKeyboard(payload);
    expect(buttons.map((b) => b.callback_data)).toContain(`q:${key}:custom`);
  });

  it('OMITS the custom-answer button when custom !== false but allowedUserId is NOT set', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    // allowedUserId deliberately left unset.
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [{ label: 'A', description: 'desc A' }] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const [key] = internals.pendingQuestions.keys();
    const payload = findSendMessagePayload(apiCallSpy);
    // Sanity: this must actually be the interactive path (keyboard present),
    // not an accidental fall-through to the fallback rendering.
    expect(payload).toHaveProperty('reply_markup');
    const buttons = flattenKeyboard(payload);
    expect(buttons.map((b) => b.callback_data)).not.toContain(`q:${key}:custom`);
  });

  it('OMITS the custom-answer button when custom === false (non-D9: multiple is not true) even though allowedUserId is set', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = '111111';
    clearConfigCache();
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [{ label: 'A', description: 'desc A' }],
        multiple: false,
        custom: false,
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const [key] = internals.pendingQuestions.keys();
    const payload = findSendMessagePayload(apiCallSpy);
    const buttons = flattenKeyboard(payload);
    // Sanity: this must actually be the interactive path (keyboard present),
    // not an accidental fall-through to the D9/branch-1 fallback.
    expect(payload).toHaveProperty('reply_markup');
    expect(buttons.map((b) => b.callback_data)).not.toContain(`q:${key}:custom`);
  });

  it('includes the multiple_hint line when multiple: true and custom: true', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Pick as many as apply',
        header: 'Multi pick',
        options: [
          { label: 'A', description: 'desc A' },
          { label: 'B', description: 'desc B' },
        ],
        multiple: true,
        custom: true,
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    expect(text).toContain(ko.question.multiple_hint);
  });

  it('OMITS the multiple_hint line when multiple is false/undefined', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [{ label: 'A', description: 'desc A' }] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    // Sanity: this must actually be the interactive path (keyboard present),
    // not an accidental fall-through to the fallback rendering.
    expect(payload).toHaveProperty('reply_markup');
    const text = payload?.['text'] as string;
    expect(text).not.toContain(ko.question.multiple_hint);
  });

  it('adds exactly one pendingQuestions entry with the correct fields after a successful interactive send', async () => {
    const { internals } = createBridge();
    enablePolling(internals);
    const options: QuestionOption[] = [
      { label: 'A', description: 'desc A' },
      { label: 'B', description: 'desc B' },
    ];
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options, multiple: false, custom: true },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req-xyz', questions);

    expect(internals.pendingQuestions.size).toBe(1);
    const [entry] = internals.pendingQuestions.values();
    expect(entry.sessionID).toBe('s1');
    expect(entry.requestID).toBe('req-xyz');
    expect(entry.header).toBe('Approach');
    expect(entry.options).toEqual(options);
    expect(entry.multiple).toBe(false);
    expect(entry.custom).toBe(true);
    expect(entry.optionsMessageID).toBe(42);
    expect(entry.forceReplyMessageID).toBeUndefined();
    expect(typeof entry.createdAt).toBe('number');
  });

  it('shares the same nextCallbackKey counter as pendingPermissions — sequential keys across both Maps, not independently reset', async () => {
    const { internals } = createBridge();
    enablePolling(internals);

    await internals.sendPermissionRequest('s1', 'Permission Session', 'perm1', 'bash', {});
    const [permissionKey] = internals.pendingPermissions.keys();

    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [{ label: 'A', description: 'desc A' }] },
    ];
    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);
    const [questionKey] = internals.pendingQuestions.keys();

    expect(questionKey).toBe(permissionKey + 1);
  });
});

describe('TelegramBridge#sendPermissionRequest — session title rendering (E1/plan 178)', () => {
  it('renders the session title line right after permission.title and before permission.action, using the same session.idle.session label + <code> pattern as sendError/sendSessionIdle', async () => {
    const { internals, apiCallSpy } = createBridge();

    await internals.sendPermissionRequest('s1', 'My Cool Session', 'perm1', 'bash', {});

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('My Cool Session'));
    const lines = text.split('\n');
    const titleIdx = lines.findIndex((l) => l.includes(ko.permission.title));
    expect(lines[titleIdx + 1]).toBe(sessionTitleLine('My Cool Session'));
    const actionIdx = lines.findIndex((l) => l.includes(ko.permission.action));
    expect(actionIdx).toBeGreaterThan(titleIdx + 1);
  });

  it('falls back to rendering the raw sessionID as the title text when the caller passes it through unresolved (cold sessionTitles cache upstream)', async () => {
    const { internals, apiCallSpy } = createBridge();

    await internals.sendPermissionRequest('s1', 's1', 'perm1', 'bash', {});

    const payload = findSendMessagePayload(apiCallSpy);
    const text = payload?.['text'] as string;
    expect(text).toContain(sessionTitleLine('s1'));
  });
});

// [E1/plan 191] A `TelegramBridge` instance only owns the poll lock (and thus
// only ever receives callback updates) when `isPollingOwner` is true. Every
// OpenCode session/subagent instantiates its own `TelegramBridge`
// (`index.ts`), but only ONE process wins the `acquirePollLock()` race. If a
// non-owner ("send-only") instance still sends an interactive keyboard, the
// resulting button click is delivered to the OWNER's process (the only one
// polling Telegram) — whose `pendingQuestions`/`pendingPermissions` Map never
// had that entry, so `handleQuestionCallback`/`handleCallbackQuery` cannot
// distinguish "never registered here" from genuine TTL expiry and emits the
// same "expired" toast either way. These tests assert both functions detect
// `!this.isPollingOwner` and fall back to their EXISTING non-interactive
// rendering (no new copy, no new branch) instead of building a keyboard no
// listener can ever resolve.
describe('TelegramBridge#sendQuestionRequest — isPollingOwner gate (non-owner falls back, plan 191)', () => {
  it('falls back to the notify-only rendering (NO reply_markup, NO pendingQuestions entry) when config.polling.enabled is true but isPollingOwner is false', async () => {
    enablePollingConfigOnly();
    const { internals, apiCallSpy } = createBridge();
    // Sanity: default constructor value, never forced true by this test —
    // this is the "lost the poll-lock race" instance.
    expect(internals.isPollingOwner).toBe(false);
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Option A', description: 'desc A' },
          { label: 'Option B', description: 'desc B' },
        ],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty('reply_markup');
    expect(internals.pendingQuestions.size).toBe(0);
  });

  it('renders the same notify-only content (fallback lines) a non-owner would get with polling fully disabled, proving no new rendering branch was introduced', async () => {
    enablePollingConfigOnly();
    const { internals, apiCallSpy } = createBridge();
    const questions: QuestionInfo[] = [
      { question: 'Which approach?', header: 'Approach', options: [{ label: 'A', description: 'desc A' }] },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    // Discriminator: this must actually BE the fallback rendering, not just
    // contain overlapping text with the interactive path (both paths render
    // header/question) — without this, the assertions below would pass
    // identically on the un-gated interactive path too.
    expect(payload).not.toHaveProperty('reply_markup');
    // Sanity: also confirm no pendingQuestions entry was created — the
    // fallback path must not leave dangling state a non-owner instance can
    // never resolve.
    expect(internals.pendingQuestions.size).toBe(0);
    const text = payload?.['text'] as string;
    // Same shared buildQuestionFallbackLines rendering as gate branch 1/2 —
    // header/question text and the numbered option line are present exactly
    // as the notify-only path renders them.
    expect(text).toContain('Approach');
    expect(text).toContain('Which approach?');
    expect(text).toContain('1. A — desc A');
  });
});

describe('TelegramBridge#sendQuestionRequest — isPollingOwner gate (owner regression guard, plan 191)', () => {
  it('still sends the interactive keyboard and creates a pendingQuestions entry when isPollingOwner is true and config.polling.enabled is true (pre-fix behavior unchanged)', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);
    const questions: QuestionInfo[] = [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Option A', description: 'desc A' },
          { label: 'Option B', description: 'desc B' },
        ],
      },
    ];

    await internals.sendQuestionRequest('s1', 'Question Session', 'req1', questions);

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toHaveProperty('reply_markup');
    const buttons = flattenKeyboard(payload);
    const [key] = internals.pendingQuestions.keys();
    expect(buttons.map((b) => b.callback_data)).toContain(`q:${key}:0`);
    expect(buttons.map((b) => b.callback_data)).toContain(`q:${key}:1`);
    expect(internals.pendingQuestions.size).toBe(1);
  });
});

describe('TelegramBridge#sendPermissionRequest — isPollingOwner gate (non-owner falls back, plan 191)', () => {
  it('falls back to the respond_in_app rendering (NO reply_markup, NO pendingPermissions entry) when config.polling.enabled is true but isPollingOwner is false', async () => {
    enablePollingConfigOnly();
    const { internals, apiCallSpy } = createBridge();
    // Sanity: default constructor value, never forced true by this test —
    // this is the "lost the poll-lock race" instance.
    expect(internals.isPollingOwner).toBe(false);

    await internals.sendPermissionRequest('s1', 'Permission Session', 'perm1', 'bash', {});

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty('reply_markup');
    expect(internals.pendingPermissions.size).toBe(0);
  });

  it('renders the permission.respond_in_app fallback line when non-owner, matching the existing polling-disabled fallback copy exactly', async () => {
    enablePollingConfigOnly();
    const { internals, apiCallSpy } = createBridge();

    await internals.sendPermissionRequest('s1', 'Permission Session', 'perm1', 'bash', {});

    const payload = findSendMessagePayload(apiCallSpy);
    // Discriminator: this must actually BE the fallback rendering, not just
    // contain overlapping copy with the interactive path — without this, the
    // assertion below would pass identically on the un-gated interactive path.
    expect(payload).not.toHaveProperty('reply_markup');
    // Sanity: also confirm no pendingPermissions entry was created — the
    // fallback path must not leave dangling state a non-owner instance can
    // never resolve.
    expect(internals.pendingPermissions.size).toBe(0);
    const text = payload?.['text'] as string;
    expect(text).toContain(ko.permission.respond_in_app);
  });
});

describe('TelegramBridge#sendPermissionRequest — isPollingOwner gate (owner regression guard, plan 191)', () => {
  it('still sends the interactive keyboard (allow/always/reject buttons) and creates a pendingPermissions entry when isPollingOwner is true and config.polling.enabled is true (pre-fix behavior unchanged)', async () => {
    const { internals, apiCallSpy } = createBridge();
    enablePolling(internals);

    await internals.sendPermissionRequest('s1', 'Permission Session', 'perm1', 'bash', {});

    const payload = findSendMessagePayload(apiCallSpy);
    expect(payload).toHaveProperty('reply_markup');
    const buttons = flattenKeyboard(payload);
    const [key] = internals.pendingPermissions.keys();
    expect(buttons.map((b) => b.callback_data)).toEqual([
      `p:${key}:once`,
      `p:${key}:always`,
      `p:${key}:reject`,
    ]);
    expect(internals.pendingPermissions.size).toBe(1);
  });
});
