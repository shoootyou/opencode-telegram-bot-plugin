/**
 * @spec-handoff
 * @interface TelegramBridge#handleTextMessage(update: TelegramUpdate): Promise<void> (private, new)
 * @behavior
 *   Correlates a plain-text `update.message` reply (sent in response to a `force_reply`
 *   prompt from either E4's "custom" button trigger or the message this method itself
 *   opens) back to a `pendingQuestions` entry and resolves the question. Gate order is a
 *   SECURITY property, not style — each gate below MUST run strictly before the next, and
 *   every silent-return branch must produce ZERO calls to `questionCallbackHandler` (the
 *   sensitive downstream action) AND, for the two pure-authorization gates, ZERO `apiCall`
 *   invocations of any kind (no toast/message exists for plain-text replies the way
 *   `answerCallbackQuery` exists for buttons — responding at all would leak that the bot is
 *   listening to an unauthorized chat/user):
 *     1. Non-text message (no `msg.text`) → return silently. (case 10)
 *     2. **[SECURITY GATE]** D10 allowlist: `getConfig().allowedUserId` set and
 *        (`!msg.from` or `String(msg.from.id) !== allowedUserId`) → return silently, ZERO
 *        `apiCall`, ZERO `questionCallbackHandler`. (case 3)
 *     3. **[SECURITY GATE]** D15 chat.id: `msg.chat.id !== Number(this.chatId)` → return
 *        silently, ZERO `apiCall`, ZERO `questionCallbackHandler`, even with a matching
 *        `from.id` and `reply_to_message.message_id` (defense in depth — this check does not
 *        assume the allowlist gate already narrowed the chat). (case 4)
 *     4. D3 correlation: no `reply_to_message` → return silently (case 5). No pending entry
 *        with matching `forceReplyMessageID` (after `cleanupPendingQuestions()` sweeps
 *        TTL-expired entries first) → return silently, uniformly for "never existed", "not a
 *        force-reply message", and "expired-then-swept" (case 6, case 7).
 *     5. **[SECURITY GATE, non-silent variant]** D7 length cap: `msg.text.length >
 *        question.maxAnswerLength` → sends ONE plain `sendMessage` reply with
 *        `question.answer_too_long`; entry is RETAINED (not deleted, for retry);
 *        `questionCallbackHandler` is asserted ZERO calls even though a message IS sent —
 *        the zero-call assertion targets the sensitive action, not the absence of any
 *        Telegram traffic. (case 8)
 *     6. Success: `questionCallbackHandler(sessionID, requestID, { type: 'answer', answers:
 *        [answers] })` where `answers` is `[msg.text.trim()]` for single-select or a
 *        comma-split/trim/filter-empty array for `multiple: true`. On success, the entry is
 *        deleted and confirmed via a NEW `sendMessage` call — `{ chat_id: this.chatId, text:
 *        \`${originalText}\n\n→ ${summary}\` }`, no `message_id`, no `parse_mode` (plan 177,
 *        supersedes the old D12 "edit the force-reply message" design: Telegram's Bot API
 *        structurally rejects `editMessageText` on any message originally sent with
 *        `reply_markup: { force_reply: true }` — "Bad Request: message can't be edited",
 *        confirmed via live reproduction. `editMessageText` must NEVER be called anywhere in
 *        this success path; a file-wide regression guard in `afterEach` asserts this across
 *        every test in this file, not just the success-path ones). (case 1, case 2)
 *     7. Error: any throw from `questionCallbackHandler` → `console.error` logs
 *        `{ sessionID, requestID, error: errMsg }` (never the raw `msg.text`/answers — no chat
 *        content in logs, plan 177/K4) BEFORE a plain `sendMessage` reply with
 *        `Error: <msg>`.slice(0, 200); entry is DELETED unconditionally (D13, same as the
 *        button path). (case 9)
 * @edge-cases
 *   - **Case 7 = D14, the key divergence from the button path**: a reply correlating to a
 *     TTL-expired entry is IGNORED SILENTLY — unlike `handleQuestionCallback`'s button path,
 *     which answers `t('question.expired', lang)` via `answerCallbackQuery`. There is no
 *     text-path equivalent of that toast. This is called out as the single most likely spot
 *     for an implementer to accidentally copy the button path's expired-messaging — the test
 *     below asserts `apiCallSpy` was called ZERO times, not merely that no
 *     `answerCallbackQuery`/`editMessageText` happened, to rule out an accidental
 *     `sendMessage`-based "expired" reply slipping in as a variant of the button behavior.
 *   - Idempotency / redelivery: Telegram may redeliver the same update (webhook retry,
 *     reconnect). A second delivery of an already-resolved reply must be a no-op — the first
 *     delivery deletes the `pendingQuestions` entry, so the second delivery's correlation
 *     lookup (case 6's "no match" branch) silently no-ops it. Asserted explicitly below as a
 *     regression guard, mirroring `telegram-callback.test.ts`'s equivalent replay guard for
 *     the button path.
 * @see ../telegram.ts (handleTextMessage [to add], handleQuestionCallback, cleanupPendingQuestions),
 *   ../types.ts (TelegramUpdate.message [to add], QuestionCallbackHandler), ../config.ts
 *   (TelegramPluginConfig.question.maxAnswerLength [to add]), plan
 *   .yui-soul/plans/wip/176-telegram-question-reply/e5-text-message-correlation.md, plan
 *   .yui-soul/plans/wip/177-telegram-force-reply-confirm-fix/e1-fix-confirmation-delivery.md
 *   (sendMessage-not-editMessageText confirmation-delivery fix)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import { ko } from '../i18n/ko.js';
import type { TelegramUpdate, QuestionOption, QuestionCallbackHandler } from '../types.js';

// Local mirror of the private PendingQuestion interface (same shape telegram-callback.test.ts
// mirrors for the button path — E4 already declares forceReplyMessageID on it).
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

interface TelegramBridgeInternals {
  pendingQuestions: Map<number, PendingQuestion>;
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  // Not yet implemented (plan E5, Task 2) — accessed only via the helper below, whose
  // job is to fail loudly (not silently) pre-implementation: calling an undefined
  // method throws a TypeError, which is itself a valid RED signal for this file.
  handleTextMessage?: (update: TelegramUpdate) => Promise<void>;
  onQuestionCallback?: (handler: QuestionCallbackHandler) => void;
}

// Mirrors the private PENDING_QUESTION_TTL_MS constant in telegram.ts (30 min).
const PENDING_QUESTION_TTL_MS = 30 * 60 * 1000;

const ALLOWED_USER_ID = '111111';
// Bridge is constructed with chatId = String(CHAT_ID) so D15's `Number(this.chatId)`
// comparison has a real numeric value to match against (the existing callback-path
// tests use a non-numeric 'test-chat-id' fixture, which is fine there since that path
// never does a numeric chat.id comparison — E5's D15 gate does, so this file needs its
// own numeric-safe fixture).
const CHAT_ID = 777;
const FORCE_REPLY_MESSAGE_ID = 42;

let updateIdCounter = 1;
let messageIdCounter = 1000;

// Telegram's real Message shape for text replies isn't declared on TelegramUpdate yet —
// that's precisely the gap this plan step (E5) closes in types.ts. This local fixture
// shape lets the builder below stay honest about a real update without fighting the
// pre-patch TelegramUpdate type; it's cast through `unknown` at the call site, same
// pattern telegram-callback.test.ts uses for its callback_query.from fixture.
interface TextMessageUpdateFixture {
  update_id: number;
  message: {
    message_id: number;
    chat: { id: number };
    text?: string;
    from?: { id: number };
    reply_to_message?: { message_id: number };
  };
}

function makeTextUpdate(
  overrides: Partial<TextMessageUpdateFixture['message']> = {}
): TelegramUpdate {
  const fixture: TextMessageUpdateFixture = {
    update_id: updateIdCounter++,
    message: {
      message_id: messageIdCounter++,
      chat: { id: CHAT_ID },
      text: 'my answer',
      from: { id: Number(ALLOWED_USER_ID) },
      reply_to_message: { message_id: FORCE_REPLY_MESSAGE_ID },
      ...overrides,
    },
  };
  return fixture as unknown as TelegramUpdate;
}

type ApiCallSpy = ReturnType<typeof createApiCallSpy>;

function createApiCallSpy(internals: TelegramBridgeInternals) {
  return vi.spyOn(internals, 'apiCall').mockResolvedValue(undefined);
}

// Plan 177 file-wide regression guard: every apiCall spy created by any test in this
// file is tracked here (pushed from createTextMessageBridge, below — kept out of
// createApiCallSpy itself to avoid a circular type reference between ApiCallSpy and
// this array's element type) and checked in the global afterEach below, so an
// accidental reintroduction of the old editMessageText confirmation call (D12's
// superseded design) is caught immediately regardless of which test path
// reintroduces it — not just the success-path tests that assert it explicitly inline.
let apiCallSpies: ApiCallSpy[] = [];

function findApiCallPayload(
  apiCallSpy: ApiCallSpy,
  method: string
): Record<string, unknown> | undefined {
  const call = apiCallSpy.mock.calls.find(([m]) => m === method);
  return call?.[1] as Record<string, unknown> | undefined;
}

function createTextMessageBridge() {
  const bridge = new TelegramBridge({ botToken: 'test-token', chatId: String(CHAT_ID) });
  const internals = bridge as unknown as TelegramBridgeInternals;
  const apiCallSpy = createApiCallSpy(internals);
  apiCallSpies.push(apiCallSpy);
  const questionCallbackHandler = vi.fn(
    async (_sessionID: string, _requestID: string, _action: unknown) => {}
  );
  // Optional chaining: onQuestionCallback exists on the real class already (E4), so
  // this registers normally — kept optional-chained only for symmetry with
  // telegram-callback.test.ts's setup helper and to avoid a setup-time crash if this
  // file is ever run against a pre-E4 checkout.
  internals.onQuestionCallback?.(questionCallbackHandler as unknown as QuestionCallbackHandler);
  return { bridge, internals, apiCallSpy, questionCallbackHandler };
}

function makePendingQuestion(overrides: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    sessionID: 's1',
    requestID: 'req1',
    header: 'Approach',
    options: [
      { label: 'Option A', description: 'desc A' },
      { label: 'Option B', description: 'desc B' },
    ],
    multiple: false,
    custom: true,
    optionsMessageID: 100,
    forceReplyMessageID: FORCE_REPLY_MESSAGE_ID,
    createdAt: Date.now(),
    ...overrides,
  };
}

// Calls the not-yet-implemented handleTextMessage via a thin wrapper so a missing
// method surfaces as a normal test failure (TypeError) rather than an unhandled
// rejection — keeps the RED output readable without hiding the gap.
async function invokeHandleTextMessage(
  internals: TelegramBridgeInternals,
  update: TelegramUpdate
): Promise<void> {
  if (!internals.handleTextMessage) {
    throw new Error('handleTextMessage is not implemented yet (plan E5, Task 2)');
  }
  await internals.handleTextMessage(update);
}

// Full-snapshot + restore-diff isolation, backported from config.test.ts (E6 audit
// finding, round 1, LOW/Shin — the same gap already fixed in telegram-question.test.ts
// and telegram-callback.test.ts). The prior approach only reset a fixed list of vars
// (LANGUAGE, ALLOWED_USER_ID, QUESTION_MAX_ANSWER_LENGTH) in afterEach, and only some
// individual tests re-cleared ALLOWED_USER_ID in their own body (e.g. case 1) — case 2
// (and others) had no such guard, so a shell-exported OPENCODE_TELEGRAM_ALLOWED_USER_ID
// (e.g. `OPENCODE_TELEGRAM_ALLOWED_USER_ID=999999 vitest ... -t "case 2"`) leaked into
// its D10 allowlist check and produced a false failure unrelated to what the test
// actually validates (comma-split parsing), because the fixture's default `from.id`
// (111111) would then mismatch the shell-supplied allowlist. Reproduced before this fix
// (isolated `-t "case 2"` run under that env var: FAIL, 0 calls to
// questionCallbackHandler) and confirmed passing after it. Snapshot captures every
// OPENCODE_TELEGRAM_* var present at file-load time; restoreEnv diffs against it AND
// sweeps any NEW OPENCODE_TELEGRAM_* key a test introduced mid-run; beforeEach clears
// the config cache and deletes every OPENCODE_TELEGRAM_* key before EACH test (not just
// after), so no test can inherit a leftover/leaked value from the shell or a prior test.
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
  // Factory defaults (language: 'ko', allowedUserId: unset, question.maxAnswerLength:
  // 2000) unless a test opts in explicitly via an assignment of its own.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OPENCODE_TELEGRAM_')) {
      delete process.env[key];
    }
  }
  apiCallSpies = [];
});

afterEach(() => {
  // Plan 177 file-wide regression guard (see apiCallSpies declaration above): runs
  // after EVERY test in this file. handleTextMessage's success-path confirmation is
  // a sendMessage now — Telegram's Bot API structurally rejects editMessageText on
  // any message originally sent with reply_markup: { force_reply: true } ("Bad
  // Request: message can't be edited"). No branch of handleTextMessage should ever
  // call editMessageText.
  for (const spy of apiCallSpies) {
    expect(spy).not.toHaveBeenCalledWith('editMessageText', expect.anything());
  }
  clearConfigCache();
  restoreEnv();
  vi.restoreAllMocks();
});

describe('TelegramBridge#handleTextMessage — correlated success paths', () => {
  it('case 1: valid correlated single-select reply — calls questionCallbackHandler with (sessionID, requestID, {type: "answer", answers: [[text]]}), deletes the entry, and confirms via a NEW sendMessage (never editMessageText — plan 177, D12 superseded)', async () => {
    clearConfigCache();
    delete process.env['OPENCODE_TELEGRAM_LANGUAGE'];
    // Guard against a shell-exported OPENCODE_TELEGRAM_ALLOWED_USER_ID (e.g. a real
    // bot's config sourced into the dev shell) leaking into this — the very first
    // test in the file, which runs before afterEach has ever fired. The scenario
    // under test is "no allowlist configured", so any real shell value (which won't
    // match the from.id: 111111 fixture) would make D10 reject and fail this test
    // for reasons unrelated to what it's actually verifying.
    delete process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'];
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 1;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await invokeHandleTextMessage(internals, makeTextUpdate({ text: 'my answer' }));

    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
    expect(questionCallbackHandler).toHaveBeenCalledWith('s1', 'req1', {
      type: 'answer',
      answers: [['my answer']],
    });
    expect(internals.pendingQuestions.has(key)).toBe(false);

    // Plan 177: the success-path confirmation is a NEW message via sendMessage —
    // Telegram's Bot API structurally rejects editMessageText on any message
    // originally sent with reply_markup: { force_reply: true } ("Bad Request:
    // message can't be edited", confirmed via live reproduction). editMessageText
    // must NEVER be called in this test (this file's global afterEach also asserts
    // this across every other test — this inline check pins it specifically to the
    // success path the old D12 design targeted).
    expect(findApiCallPayload(apiCallSpy, 'editMessageText')).toBeUndefined();

    const sendPayload = findApiCallPayload(apiCallSpy, 'sendMessage');
    expect(sendPayload).toBeDefined();
    expect(sendPayload?.['chat_id']).toBe(String(CHAT_ID));
    // sendMessage takes no message_id (it's a new message, not an edit) and no
    // parse_mode (K3 — plain text, matching the old editMessageText call's
    // unescaped behavior exactly).
    expect(sendPayload?.['message_id']).toBeUndefined();
    expect(sendPayload?.['parse_mode']).toBeUndefined();

    const expectedOriginalText = ko.question.type_your_answer.replace('N', 'Approach');
    expect(sendPayload?.['text']).toBe(`${expectedOriginalText}\n\n→ my answer`);
  });

  it('case 2: multiple:true reply comma-splits, trims, and filters empty entries into answers: [[...]], and confirms via sendMessage with the joined "a, b, c" summary', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 2;
    internals.pendingQuestions.set(key, makePendingQuestion({ multiple: true }));

    await invokeHandleTextMessage(
      internals,
      makeTextUpdate({ text: 'a, , b,,c ' })
    );

    expect(questionCallbackHandler).toHaveBeenCalledWith('s1', 'req1', {
      type: 'answer',
      answers: [['a', 'b', 'c']],
    });

    // Plan 177: the multiple:true confirmation summary is the comma-joined array
    // ("a, b, c"), delivered via a new sendMessage (never editMessageText).
    const sendPayload = findApiCallPayload(apiCallSpy, 'sendMessage');
    expect(sendPayload).toBeDefined();
    const expectedOriginalText = ko.question.type_your_answer.replace('N', 'Approach');
    expect(sendPayload?.['text']).toBe(`${expectedOriginalText}\n\n→ a, b, c`);
  });
});

describe('TelegramBridge#handleTextMessage — SECURITY GATE 1: from.id allowlist (D10)', () => {
  it('case 3: allowedUserId configured + mismatched from.id — questionCallbackHandler NEVER invoked AND apiCall makes ZERO invocations of any kind (no toast exists for text replies; responding at all would leak that the bot is listening)', async () => {
    clearConfigCache();
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = ALLOWED_USER_ID;
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 3;
    internals.pendingQuestions.set(key, makePendingQuestion());

    const attackerId = 666666;
    await invokeHandleTextMessage(internals, makeTextUpdate({ from: { id: attackerId } }));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    // Call-count-zero on the sensitive downstream action is necessary but not
    // sufficient here — also assert zero apiCall invocations of ANY method, so a
    // buggy implementation that silently falls through to some other branch that
    // also happens to skip questionCallbackHandler (but still sends a message) is
    // caught too.
    expect(apiCallSpy).not.toHaveBeenCalled();
    // The pending entry must survive an unauthorized attempt so the legitimate
    // owner can still respond to the original prompt afterwards.
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });

  it('case 3b: allowedUserId configured + msg.from entirely absent — same zero-call treatment as a mismatched from.id (defense-in-depth branch of the D10 gate)', async () => {
    clearConfigCache();
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = ALLOWED_USER_ID;
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 4;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await invokeHandleTextMessage(internals, makeTextUpdate({ from: undefined }));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(apiCallSpy).not.toHaveBeenCalled();
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });

  it('allowedUserId unset (default): a message with any from.id is authorized (fail-open at this specific gate — D10 fail-closed is enforced upstream in pollLoop\'s allowed_updates, not here)', async () => {
    clearConfigCache();
    delete process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'];
    const { internals, questionCallbackHandler } = createTextMessageBridge();

    const key = 5;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await invokeHandleTextMessage(internals, makeTextUpdate({ from: { id: 424242 } }));

    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
  });
});

describe('TelegramBridge#handleTextMessage — SECURITY GATE 2: chat.id defense in depth (D15)', () => {
  it('case 4: chat.id mismatch — questionCallbackHandler NEVER invoked AND apiCall makes ZERO invocations, even with a matching reply_to_message.message_id and a matching (or unset) from.id', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 6;
    internals.pendingQuestions.set(key, makePendingQuestion());

    const foreignChatId = 999999;
    await invokeHandleTextMessage(internals, makeTextUpdate({ chat: { id: foreignChatId } }));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(apiCallSpy).not.toHaveBeenCalled();
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });
});

describe('TelegramBridge#handleTextMessage — D3 correlation lookup', () => {
  it('case 5: no reply_to_message on the incoming message — ignored silently, ZERO apiCall invocations', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 7;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await invokeHandleTextMessage(internals, makeTextUpdate({ reply_to_message: undefined }));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(apiCallSpy).not.toHaveBeenCalled();
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });

  it('case 6: reply_to_message.message_id matches no pending forceReplyMessageID — ignored silently, ZERO apiCall invocations', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 8;
    internals.pendingQuestions.set(key, makePendingQuestion({ forceReplyMessageID: FORCE_REPLY_MESSAGE_ID }));

    const unrelatedMessageId = 9999;
    await invokeHandleTextMessage(
      internals,
      makeTextUpdate({ reply_to_message: { message_id: unrelatedMessageId } })
    );

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(apiCallSpy).not.toHaveBeenCalled();
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });

  it('case 7 [D14 — the key divergence from the button path]: reply correlating to a TTL-expired entry is ignored SILENTLY, with NO question.expired toast (unlike handleQuestionCallback\'s button path, which does send that toast) — asserts ZERO apiCall invocations of any kind, ruling out an accidental sendMessage-based "expired" reply', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 9;
    internals.pendingQuestions.set(
      key,
      makePendingQuestion({ createdAt: Date.now() - PENDING_QUESTION_TTL_MS - 1_000 })
    );

    await invokeHandleTextMessage(internals, makeTextUpdate());

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    // The critical D14 regression guard: not just "no editMessageText"/"no success" —
    // literally zero apiCall calls of any method, so a copy-pasted
    // answerCallbackQuery-style or sendMessage-style "expired" toast from the button
    // path would be caught immediately.
    expect(apiCallSpy).not.toHaveBeenCalled();
    // cleanupPendingQuestions() sweeps the TTL-expired entry as a side effect of the
    // lookup, same as the button path's equivalent sweep.
    expect(internals.pendingQuestions.has(key)).toBe(false);
  });
});

describe('TelegramBridge#handleTextMessage — D7 length cap (non-silent gate)', () => {
  it('case 8: answer longer than maxAnswerLength — sends ONE plain-text reply with question.answer_too_long (including the configured max), questionCallbackHandler is asserted NEVER called (the sensitive action, not just "no success edit"), and the entry is RETAINED for retry', async () => {
    clearConfigCache();
    delete process.env['OPENCODE_TELEGRAM_QUESTION_MAX_ANSWER_LENGTH'];
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 10;
    internals.pendingQuestions.set(key, makePendingQuestion());

    const tooLongText = 'x'.repeat(2001); // default maxAnswerLength is 2000 (Task 1 also asserts this default in config.test.ts)
    await invokeHandleTextMessage(internals, makeTextUpdate({ text: tooLongText }));

    // The Chi call-count-zero discipline applied to the "non-silent" gate too: a
    // message IS expected here (unlike the two SECURITY gates above), but the
    // sensitive action itself must still be exactly zero calls, asserted
    // explicitly rather than inferred from "no success confirmation was seen".
    expect(questionCallbackHandler).not.toHaveBeenCalled();

    const sendPayload = findApiCallPayload(apiCallSpy, 'sendMessage');
    expect(sendPayload).toBeDefined();
    expect(sendPayload?.['text']).toBe(ko.question.answer_too_long.replace('N', '2000'));

    // Retained (not deleted) — the spec explicitly calls this out as retry support,
    // diverging from every other terminal branch in this method.
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });
});

describe('TelegramBridge#handleTextMessage — error handling (D13)', () => {
  it('case 9: HTTP error thrown by questionCallbackHandler — logs via console.error (sessionID/requestID/error message only, never the raw answer text) before sending a plain-text error reply, and DELETES the pendingQuestions entry unconditionally (D13, same treatment as the button path)', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();
    questionCallbackHandler.mockRejectedValueOnce(new Error('boom'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const key = 11;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await invokeHandleTextMessage(internals, makeTextUpdate({ text: 'my answer' }));

    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
    expect(internals.pendingQuestions.has(key)).toBe(false);

    const sendPayload = findApiCallPayload(apiCallSpy, 'sendMessage');
    expect(sendPayload).toBeDefined();
    expect(sendPayload?.['text']).toMatch(/^Error: /);
    expect(sendPayload?.['text']).toContain('boom');

    // The error path must NOT edit the force-reply message (that's reserved for the
    // success confirmation, which is itself now a sendMessage per plan 177) — it
    // sends a fresh plain message instead.
    const editPayload = findApiCallPayload(apiCallSpy, 'editMessageText');
    expect(editPayload).toBeUndefined();

    // Plan 177 (K4): the catch block must log via console.error before notifying
    // the user, so this class of failure is visible in container logs going
    // forward — this exact bug was invisible in production logs prior to this fix
    // (Sui's finding #4, debug session 20260721-161517-igxgoq-force-reply-edit-fails).
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

    // Content-leak guard: the logged payload must never contain the raw answer
    // text ('my answer') or any other chat content — only sessionID/requestID/the
    // error message are permitted in this log line.
    const serializedLog = JSON.stringify(consoleErrorSpy.mock.calls);
    expect(serializedLog).not.toContain('my answer');

    // Structural guard (Shin audit finding, medium — the anti-leak check above
    // only proves the ABSENCE of forbidden content; it says nothing about
    // whether the log is actually useful. Plan 177 (K4)'s whole point is
    // production-log correlation, so the log must POSITIVELY contain the
    // sessionID/requestID from the fixture's pending entry (makePendingQuestion's
    // 's1'/'req1' defaults) — without this, a broken implementation that logs an
    // empty object `{}` (or omits the IDs entirely) would pass the anti-leak
    // assertion above while being useless for the K4 use case it exists for.
    expect(serializedLog).toContain('s1');
    expect(serializedLog).toContain('req1');

    consoleErrorSpy.mockRestore();
  });
});

describe('TelegramBridge#handleTextMessage — non-text messages', () => {
  it('case 10: update.message present but text is undefined (e.g. a sticker) — no error thrown, silently ignored, ZERO apiCall invocations', async () => {
    clearConfigCache();
    const { internals, apiCallSpy, questionCallbackHandler } = createTextMessageBridge();

    const key = 12;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await expect(
      invokeHandleTextMessage(internals, makeTextUpdate({ text: undefined }))
    ).resolves.toBeUndefined();

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(apiCallSpy).not.toHaveBeenCalled();
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });
});

describe('TelegramBridge#handleTextMessage — idempotency under redelivery', () => {
  it('redelivering the same (now-resolved) reply is a no-op: second delivery finds no matching pending entry and does not invoke questionCallbackHandler again', async () => {
    clearConfigCache();
    const { internals, questionCallbackHandler } = createTextMessageBridge();

    const key = 13;
    internals.pendingQuestions.set(key, makePendingQuestion());
    const update = makeTextUpdate({ text: 'my answer' });

    await invokeHandleTextMessage(internals, update);
    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
    expect(internals.pendingQuestions.has(key)).toBe(false);

    // Telegram redelivery (webhook retry / reconnect) — same update object,
    // dispatched a second time.
    await invokeHandleTextMessage(internals, update);
    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
  });
});
