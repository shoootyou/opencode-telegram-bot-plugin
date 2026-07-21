/**
 * @spec-handoff
 * @interface TelegramBridge#handleCallbackQuery(update: TelegramUpdate): Promise<void> (private)
 * @interface TelegramBridge#onQuestionCallback(handler: QuestionCallbackHandler): void
 * @behavior
 *   - [NEW] Reads `update.callback_query.from.id` (not yet declared on `TelegramUpdate` —
 *     add `from: { id: number }` to `TelegramUpdate.callback_query` in types.ts) and, when
 *     `getConfig().allowedUserId` is set, rejects any callback whose `String(from.id)` does
 *     not match it via `answerCallbackQuery` with an authorization-error message — WITHOUT
 *     calling `callbackHandler`/`questionCallbackHandler`. This check runs before parsing
 *     `callback_data` and before the `p:`/`q:` branch (D6 — reused unchanged for both paths).
 *   - When `allowedUserId` is unset (config default — no `OPENCODE_TELEGRAM_ALLOWED_USER_ID`),
 *     the check is a no-op (fail-open) and existing behavior is unchanged.
 *   - Pre-existing (already implemented, asserted here as a regression guard): expired
 *     (TTL-evicted) or never-registered `pendingPermissions` keys answer with an
 *     expiry/invalid message and never invoke `callbackHandler`; a resolved key is deleted
 *     from `pendingPermissions` after `callbackHandler` succeeds, so redelivery of the same
 *     key is treated as "not found".
 *   - [NEW, E4] `callback_data` prefixed `q:<key>:<index|reject|custom>` dispatches to a new
 *     `handleQuestionCallback`, checked BEFORE today's `parts[0] !== 'p'` hardcode. Option
 *     select/skip resolve via `questionCallbackHandler(sessionID, requestID, action)`;
 *     success deletes the `pendingQuestions` entry and edits `cq.message` with
 *     `\n\n→ <label>`; any thrown error answers an `Error: <msg>` toast AND unconditionally
 *     deletes the entry (D13 — diverges from the permission path's retain-on-error behavior,
 *     on purpose). The `custom` action never calls the handler, never deletes the entry, and
 *     instead sends a fresh `force_reply` prompt via a direct `apiCall`, storing the response
 *     `message_id` into `pending.forceReplyMessageID` in place. A missing/expired key answers
 *     `t('question.expired', lang)` (D14) without invoking the handler.
 * @edge-cases
 *   - `allowedUserId` configured + matching `from.id` → handler invoked normally.
 *   - `allowedUserId` configured + mismatched `from.id` → handler NOT invoked (new case;
 *     RED against unpatched code — this is the gap this test file documents).
 *   - `allowedUserId` unset → any `from.id` passes (fail-open, deliberate per plan E4).
 *   - Replay of the same resolved key within TTL → second delivery is a no-op, not a
 *     double-invoke of `callbackHandler`.
 *   - `q:` unauthorized `from.id` → same authorization toast as `p:`, proving D6 reuse with a
 *     real assertion.
 *   - `q:` option-select/skip HTTP error → entry deleted, not retained (D13, diverges from the
 *     permission path's error-retains-entry precedent — must be asserted explicitly).
 *   - `q:` custom-trigger → handler untouched, entry untouched except `forceReplyMessageID`;
 *     sent payload uses `force_reply`, not `inline_keyboard`.
 * @see ../telegram.ts (handleCallbackQuery, handleQuestionCallback [to add],
 *   cleanupPendingPermissions, cleanupPendingQuestions), ../types.ts
 *   (TelegramUpdate.callback_query, QuestionCallbackHandler [to add]), ../config.ts
 *   (TelegramPluginConfig.allowedUserId), plan
 *   .yui-soul/plans/wip/176-telegram-question-reply/e4-button-click-handling.md
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import { ko } from '../i18n/ko.js';
import type { TelegramUpdate, QuestionOption } from '../types.js';

type CallbackResponse = 'once' | 'always' | 'reject';

interface PendingPermission {
  sessionID: string;
  permissionID: string;
  createdAt: number;
}

// Local mirror of the not-yet-existing PendingQuestion interface (telegram.ts already
// declares this privately as of E3; it just isn't reachable from the `q:` callback path
// yet — that's precisely the gap E4/this file's new describe block closes).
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

// Local mirror of the not-yet-existing QuestionCallbackHandler type (plan E4 adds it to
// types.ts in Task 2 — Shin's red phase doesn't touch types.ts, only this test file).
type QuestionCallbackAction =
  | { type: 'answer'; answers: string[][] }
  | { type: 'reject' };

type QuestionCallbackHandler = (
  sessionID: string,
  requestID: string,
  action: QuestionCallbackAction
) => Promise<void>;

interface TelegramBridgeInternals {
  pendingPermissions: Map<number, PendingPermission>;
  pendingQuestions: Map<number, PendingQuestion>;
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  handleCallbackQuery: (update: TelegramUpdate) => Promise<void>;
  // Not yet implemented (plan E4, Task 2) — accessed via optional chaining at call
  // sites below so the setup helper itself doesn't crash pre-implementation; instead,
  // every `q:` callback falls through to today's hardcoded 'Invalid callback' branch,
  // which is the actual RED signal these tests assert against.
  onQuestionCallback?: (handler: QuestionCallbackHandler) => void;
}

// Mirrors the private PENDING_PERMISSION_TTL_MS constant in telegram.ts (30 min).
// Kept as a local literal since the source constant isn't exported.
const PENDING_PERMISSION_TTL_MS = 30 * 60 * 1000;

// Telegram's real CallbackQuery.from shape isn't declared on TelegramUpdate yet —
// that's precisely the gap E4 closes. This local fixture shape lets the builder
// below stay honest about what a real Telegram update looks like without fighting
// the pre-patch TelegramUpdate type; it's cast through `unknown` at the call site.
interface CallbackQueryUpdateFixture {
  update_id: number;
  callback_query: {
    id: string;
    data: string;
    from: { id: number };
  };
}

let updateIdCounter = 1;

function makeUpdate(key: number, response: CallbackResponse, fromId: number): TelegramUpdate {
  const fixture: CallbackQueryUpdateFixture = {
    update_id: updateIdCounter++,
    callback_query: {
      id: `cbq-${updateIdCounter}`,
      data: `p:${key}:${response}`,
      from: { id: fromId },
    },
  };
  return fixture as unknown as TelegramUpdate;
}

type ApiCallSpy = ReturnType<typeof createApiCallSpy>;

function createApiCallSpy(internals: TelegramBridgeInternals) {
  return vi.spyOn(internals, 'apiCall').mockResolvedValue(undefined);
}

function createBridge() {
  const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
  const internals = bridge as unknown as TelegramBridgeInternals;
  const apiCallSpy = createApiCallSpy(internals);
  const callbackHandler = vi.fn(
    async (_sessionID: string, _permissionID: string, _response: CallbackResponse) => {}
  );
  bridge.onPermissionCallback(callbackHandler);
  return { bridge, internals, apiCallSpy, callbackHandler };
}

function findAnswerCallbackText(apiCallSpy: ApiCallSpy): string | undefined {
  const call = apiCallSpy.mock.calls.find(([method]) => method === 'answerCallbackQuery');
  const payload = call?.[1] as Record<string, unknown> | undefined;
  return payload?.['text'] as string | undefined;
}

// Generic payload lookup by Telegram API method name — used by the `q:` describe block
// below to inspect `editMessageText`/`sendMessage` payloads in addition to
// `answerCallbackQuery` (findAnswerCallbackText above stays as-is; it's already exercised
// by the baseline/allowlist describes and isn't worth re-plumbing through this).
function findApiCallPayload(
  apiCallSpy: ApiCallSpy,
  method: string
): Record<string, unknown> | undefined {
  const call = apiCallSpy.mock.calls.find(([m]) => m === method);
  return call?.[1] as Record<string, unknown> | undefined;
}

// Mirrors the private PENDING_QUESTION_TTL_MS constant in telegram.ts (30 min, same
// value as PENDING_PERMISSION_TTL_MS, kept as a separate literal for clarity since
// they're independent constants in the source even though they're numerically equal).
const PENDING_QUESTION_TTL_MS = 30 * 60 * 1000;

const FORCE_REPLY_MESSAGE_ID = 555;

// Telegram's real CallbackQuery.from/message shape for `q:`-prefixed callbacks — needs
// `message` (chat.id/message_id/text) in addition to `from`, since the option-select/skip
// success path edits `cq.message` directly (Decision K5) rather than the stored
// `optionsMessageID`.
interface QuestionCallbackQueryUpdateFixture {
  update_id: number;
  callback_query: {
    id: string;
    data: string;
    from: { id: number };
    message?: {
      chat: { id: number };
      message_id: number;
      text?: string;
    };
  };
}

function makeQuestionUpdate(
  key: number,
  action: string,
  fromId: number,
  message: { chatId: number; messageId: number; text?: string } = {
    chatId: 777,
    messageId: 4242,
    text: 'Original question text',
  }
): TelegramUpdate {
  const fixture: QuestionCallbackQueryUpdateFixture = {
    update_id: updateIdCounter++,
    callback_query: {
      id: `cbq-${updateIdCounter}`,
      data: `q:${key}:${action}`,
      from: { id: fromId },
      message: {
        chat: { id: message.chatId },
        message_id: message.messageId,
        text: message.text ?? 'Original question text',
      },
    },
  };
  return fixture as unknown as TelegramUpdate;
}

// Resolves `sendMessage` with a mocked `message_id` (needed for the custom-trigger
// scenario's `forceReplyMessageID` assertion) and everything else with `undefined`
// (matches the base createApiCallSpy behavior for answerCallbackQuery/editMessageText,
// whose return values this flow never inspects).
function createQuestionApiCallSpy(internals: TelegramBridgeInternals) {
  return vi.spyOn(internals, 'apiCall').mockImplementation(async (method: string) => {
    if (method === 'sendMessage') {
      return { message_id: FORCE_REPLY_MESSAGE_ID };
    }
    return undefined;
  });
}

function createQuestionBridge() {
  const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
  const internals = bridge as unknown as TelegramBridgeInternals;
  const apiCallSpy = createQuestionApiCallSpy(internals);
  // Register a permission handler too, matching how index.ts wires a real bridge
  // (both onPermissionCallback and onQuestionCallback are always registered
  // together). Without this, pre-implementation `q:` callbacks would be rejected
  // by the earlier `!this.callbackHandler` gate ('No handler available') instead of
  // the actual gap this file documents — falling through to the hardcoded
  // 'Invalid callback' branch because `parts[0] !== 'p'`.
  bridge.onPermissionCallback(vi.fn());
  const questionCallbackHandler = vi.fn(
    async (_sessionID: string, _requestID: string, _action: QuestionCallbackAction) => {}
  );
  // Optional chaining: `onQuestionCallback` doesn't exist on TelegramBridge yet
  // (plan E4, Task 2) — registration is a silent no-op pre-implementation, so every
  // `q:` callback below falls through to today's real gap (hardcoded 'Invalid
  // callback'), not a setup-time crash.
  internals.onQuestionCallback?.(questionCallbackHandler);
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
    createdAt: Date.now(),
    ...overrides,
  };
}

const ALLOWED_USER_ID = '111111';

afterEach(() => {
  clearConfigCache();
  delete process.env['OPENCODE_TELEGRAM_LANGUAGE'];
  delete process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'];
  vi.restoreAllMocks();
});

describe('TelegramBridge#handleCallbackQuery — authorized + baseline TTL/lookup matrix', () => {
  beforeEach(() => {
    clearConfigCache();
  });

  it('invokes callbackHandler with (sessionID, permissionID, response) when from.id matches the configured allowlist', async () => {
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = ALLOWED_USER_ID;
    const { internals, callbackHandler } = createBridge();

    const key = 1;
    internals.pendingPermissions.set(key, { sessionID: 's1', permissionID: 'perm1', createdAt: Date.now() });

    await internals.handleCallbackQuery(makeUpdate(key, 'once', Number(ALLOWED_USER_ID)));

    expect(callbackHandler).toHaveBeenCalledTimes(1);
    expect(callbackHandler).toHaveBeenCalledWith('s1', 'perm1', 'once');
  });

  it('does not invoke callbackHandler when the pending key expired (TTL evicted) and answers with an expiry message', async () => {
    const { internals, callbackHandler, apiCallSpy } = createBridge();

    const key = 2;
    internals.pendingPermissions.set(key, {
      sessionID: 's1',
      permissionID: 'perm1',
      createdAt: Date.now() - PENDING_PERMISSION_TTL_MS - 1_000,
    });

    await internals.handleCallbackQuery(makeUpdate(key, 'once', 999));

    expect(callbackHandler).not.toHaveBeenCalled();
    expect(findAnswerCallbackText(apiCallSpy)).toMatch(/expired/i);
    expect(internals.pendingPermissions.has(key)).toBe(false);
  });

  it('does not invoke callbackHandler when the key was never registered and answers with an invalid/expired message', async () => {
    const { internals, callbackHandler, apiCallSpy } = createBridge();

    const key = 999;

    await internals.handleCallbackQuery(makeUpdate(key, 'once', 999));

    expect(callbackHandler).not.toHaveBeenCalled();
    expect(findAnswerCallbackText(apiCallSpy)).toMatch(/expired|invalid/i);
  });

  it('invokes callbackHandler once on first delivery; redelivery of the same (now-deleted) key does not invoke it again (replay regression guard)', async () => {
    const { internals, callbackHandler } = createBridge();

    const key = 5;
    internals.pendingPermissions.set(key, { sessionID: 's1', permissionID: 'perm1', createdAt: Date.now() });
    const update = makeUpdate(key, 'once', 999);

    await internals.handleCallbackQuery(update);
    expect(callbackHandler).toHaveBeenCalledTimes(1);
    expect(internals.pendingPermissions.has(key)).toBe(false);

    await internals.handleCallbackQuery(update);
    expect(callbackHandler).toHaveBeenCalledTimes(1);
  });
});

describe('TelegramBridge#handleCallbackQuery — from.id allowlist [NEW, motivates E4]', () => {
  beforeEach(() => {
    clearConfigCache();
  });

  it('does NOT invoke callbackHandler when from.id does not match the configured allowlist, and answers with an authorization error', async () => {
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = ALLOWED_USER_ID;
    const { internals, callbackHandler, apiCallSpy } = createBridge();

    const key = 4;
    internals.pendingPermissions.set(key, { sessionID: 's1', permissionID: 'perm1', createdAt: Date.now() });

    const attackerId = 666666;
    await internals.handleCallbackQuery(makeUpdate(key, 'once', attackerId));

    expect(callbackHandler).not.toHaveBeenCalled();
    expect(findAnswerCallbackText(apiCallSpy)).toMatch(/not authorized|unauthorized|forbidden/i);
    // The pending permission must survive an unauthorized attempt so the legitimate
    // owner can still respond to the original Telegram message afterwards.
    expect(internals.pendingPermissions.has(key)).toBe(true);
  });
});

describe('TelegramBridge#handleCallbackQuery — q: question callbacks [NEW, E4]', () => {
  beforeEach(() => {
    clearConfigCache();
    // Guard against a shell-exported OPENCODE_TELEGRAM_LANGUAGE (e.g. a real bot's
    // .env sourced into the dev shell) leaking into these tests — they assert exact
    // ko.question.* strings and rely on the factory default (language: 'ko'). Same
    // isolation gap already fixed for telegram-question.test.ts (commit 7936d79).
    delete process.env['OPENCODE_TELEGRAM_LANGUAGE'];
  });

  // Group 1: option select, success.
  it('option select success: calls questionCallbackHandler with (sessionID, requestID, {type: "answer", answers: [[label]]}), deletes the entry, and edits the message with "→ <label>"', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();

    const key = 10;
    const pending = makePendingQuestion();
    internals.pendingQuestions.set(key, pending);

    await internals.handleCallbackQuery(makeQuestionUpdate(key, '0', 999));

    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
    expect(questionCallbackHandler).toHaveBeenCalledWith('s1', 'req1', {
      type: 'answer',
      answers: [['Option A']],
    });
    expect(internals.pendingQuestions.has(key)).toBe(false);

    const editPayload = findApiCallPayload(apiCallSpy, 'editMessageText');
    expect(editPayload?.['text']).toBe('Original question text\n\n→ Option A');
  });

  // Group 2: option select, questionCallbackHandler throws — D13, asserted explicitly.
  it('option select error: shows an error toast and DELETES the pendingQuestions entry (D13 — diverges from the permission path\'s retain-on-error behavior)', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();
    questionCallbackHandler.mockRejectedValueOnce(new Error('boom'));

    const key = 11;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await internals.handleCallbackQuery(makeQuestionUpdate(key, '0', 999));

    expect(findApiCallPayload(apiCallSpy, 'answerCallbackQuery')?.['text']).toMatch(/error/i);
    // The explicit regression guard: unlike the permission path (which retains the
    // entry on error until TTL — see the baseline describe above), a question error
    // must delete the entry unconditionally.
    expect(internals.pendingQuestions.has(key)).toBe(false);
  });

  // Group 3: skip, success.
  it('skip success: calls questionCallbackHandler with {type: "reject"}, deletes the entry, and edits the message with the skipped confirmation', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();

    const key = 12;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await internals.handleCallbackQuery(makeQuestionUpdate(key, 'reject', 999));

    expect(questionCallbackHandler).toHaveBeenCalledTimes(1);
    expect(questionCallbackHandler).toHaveBeenCalledWith('s1', 'req1', { type: 'reject' });
    expect(internals.pendingQuestions.has(key)).toBe(false);

    const editPayload = findApiCallPayload(apiCallSpy, 'editMessageText');
    expect(editPayload?.['text']).toBe(`Original question text\n\n→ ${ko.question.skipped}`);
  });

  // Group 4: skip, questionCallbackHandler throws — same D13 treatment as group 2.
  it('skip error: shows an error toast and DELETES the pendingQuestions entry (D13)', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();
    questionCallbackHandler.mockRejectedValueOnce(new Error('boom'));

    const key = 13;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await internals.handleCallbackQuery(makeQuestionUpdate(key, 'reject', 999));

    expect(findApiCallPayload(apiCallSpy, 'answerCallbackQuery')?.['text']).toMatch(/error/i);
    expect(internals.pendingQuestions.has(key)).toBe(false);
  });

  // Group 5: custom-answer trigger.
  it('custom trigger: does NOT call questionCallbackHandler, does NOT delete the entry, sets forceReplyMessageID from the sendMessage response, and sends a force_reply payload (not inline_keyboard)', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();

    const key = 14;
    internals.pendingQuestions.set(key, makePendingQuestion());

    await internals.handleCallbackQuery(makeQuestionUpdate(key, 'custom', 999));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(internals.pendingQuestions.has(key)).toBe(true);
    expect(internals.pendingQuestions.get(key)?.forceReplyMessageID).toBe(FORCE_REPLY_MESSAGE_ID);

    const sendPayload = findApiCallPayload(apiCallSpy, 'sendMessage');
    expect(sendPayload).toBeDefined();
    expect(sendPayload?.['text']).toBe(ko.question.type_your_answer.replace('N', 'Approach'));
    expect(sendPayload?.['reply_markup']).toEqual({ force_reply: true, selective: true });
    expect(sendPayload).not.toHaveProperty('inline_keyboard');
  });

  // Group 6: expired/nonexistent key on a q: callback — D14.
  it('expired/nonexistent key: answers with the question.expired toast and never invokes questionCallbackHandler', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();

    const key = 999;
    // Deliberately not registered in pendingQuestions.

    await internals.handleCallbackQuery(makeQuestionUpdate(key, '0', 999));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(findApiCallPayload(apiCallSpy, 'answerCallbackQuery')?.['text']).toBe(ko.question.expired);
  });

  // Also covers TTL-eviction (cleanupPendingQuestions), not just "never registered" —
  // mirrors the baseline permission describe block's equivalent TTL case.
  it('expired key (TTL-evicted): answers with the question.expired toast and never invokes questionCallbackHandler', async () => {
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();

    const key = 998;
    internals.pendingQuestions.set(
      key,
      makePendingQuestion({ createdAt: Date.now() - PENDING_QUESTION_TTL_MS - 1_000 })
    );

    await internals.handleCallbackQuery(makeQuestionUpdate(key, '0', 999));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(findApiCallPayload(apiCallSpy, 'answerCallbackQuery')?.['text']).toBe(ko.question.expired);
    expect(internals.pendingQuestions.has(key)).toBe(false);
  });

  // Group 7: unauthorized from.id on a q: callback — proves D6 (unchanged allowlist
  // reuse) with a real assertion, reusing the same ALLOWED_USER_ID fixture as the
  // existing `p:` allowlist describe block above.
  it('unauthorized from.id: does NOT invoke questionCallbackHandler and answers with the same authorization-error toast as the p: path', async () => {
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = ALLOWED_USER_ID;
    const { internals, apiCallSpy, questionCallbackHandler } = createQuestionBridge();

    const key = 15;
    internals.pendingQuestions.set(key, makePendingQuestion());

    const attackerId = 666666;
    await internals.handleCallbackQuery(makeQuestionUpdate(key, '0', attackerId));

    expect(questionCallbackHandler).not.toHaveBeenCalled();
    expect(findApiCallPayload(apiCallSpy, 'answerCallbackQuery')?.['text']).toMatch(
      /not authorized|unauthorized|forbidden/i
    );
    // Same D6-driven expectation as the p: allowlist test: the allowlist check runs
    // before the p:/q: branch and before any pendingQuestions mutation, so the entry
    // must survive an unauthorized attempt.
    expect(internals.pendingQuestions.has(key)).toBe(true);
  });
});
