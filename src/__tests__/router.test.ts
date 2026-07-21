/**
 * @spec-handoff
 * @interface EventRouter.handleEvent(event: PermissionAskedEvent | QuestionAskedEvent): Promise<void>
 * @behavior
 *   - Routes `event.type === 'permission.asked'` (NOT the non-existent
 *     'permission.updated') to the permission handler.
 *   - Reads `event.properties.permission` (string, e.g. 'bash', 'edit',
 *     'webfetch') — NOT `event.properties.title`, which does not exist on
 *     the real anomalyco/opencode `permission.asked` payload.
 *   - Forwards to `telegram.sendPermissionRequest(sessionID, id, permission, metadata)`
 *     — 3rd param renamed `title` -> `permission`.
 *   - [E9, forwarding updated in E3] Routes `event.type === 'question.asked'` to a
 *     private `handleQuestionAsked` handler. Reads `event.properties.id` /
 *     `event.properties.sessionID` / `event.properties.questions` and forwards to
 *     `telegram.sendQuestionRequest(sessionID, id, questions)` — 3 positional args
 *     (E3 adds the `id` -> `requestID` argument that E9 left unused; `tool` remains
 *     unread by this handler).
 *   - `question.asked` routing is gated by `getConfig().notifications.question`
 *     (env `OPENCODE_TELEGRAM_NOTIFY_QUESTION`, default `true`) but is NOT filtered
 *     by `isNoiseSession` — mirrors `handlePermissionAsked`'s pattern exactly,
 *     unlike the todo/subtask/error/idle handlers which do apply the noise filter.
 *     A `question.asked` event blocks session execution pending a response, so it
 *     is never noise regardless of the session's title-based classification.
 *   - [E1/plan 178] `handlePermissionAsked` and `handleQuestionAsked` each resolve
 *     `this.sessionTitles.get(sessionID) || sessionID` and pass it as the NEW 2nd
 *     positional arg (shifting every arg after `sessionID` one slot right):
 *     `sendPermissionRequest(sessionID, title, id, permission, metadata)`,
 *     `sendQuestionRequest(sessionID, title, id, questions)` — same lookup/fallback
 *     pattern `handleSessionIdle`/`handleSessionError` already use for
 *     `sendSessionIdle`/`sendError`.
 *   - [E1/plan 178] `handleTodoUpdated` reuses its existing `sessionTitles.get(sessionID)`
 *     lookup (already used for `isNoiseSession`), applying `|| sessionID` before the
 *     `sendTodosComplete(title, todos)` call site — [Audit E1/round 2, HIGH]
 *     `sendTodosComplete`'s previously-unused `_sessionID` param is removed
 *     entirely (not renamed/consumed); the resolved `title` is the sole
 *     session-identifying positional arg.
 *   - [E1/plan 178] `handleMessagePartUpdated` passes `sendSubtaskStarted` a new
 *     trailing 4th arg: `sessionID ? (title || sessionID) : undefined` — when the
 *     triggering `message.part.updated` event carries no `sessionID` at all (it's
 *     optional on that event type), no title is resolved and `undefined` is passed
 *     explicitly rather than omitting the argument.
 * @edge-cases
 *   - `OPENCODE_TELEGRAM_NOTIFY_PERMISSION=false` -> sendPermissionRequest not called.
 *   - `OPENCODE_TELEGRAM_NOTIFY_QUESTION=false` -> sendQuestionRequest not called.
 *   - `OPENCODE_TELEGRAM_NOTIFY_QUESTION` unset (default true) -> sendQuestionRequest
 *     called once with `(sessionID, title, id, questions)` — no noise-session gating
 *     applied.
 *   - Cold `sessionTitles` cache (no prior `session.created`/`session.updated` for the
 *     sessionID) -> the resolved title falls back to the raw `sessionID` — asserted
 *     for `sendPermissionRequest`, `sendQuestionRequest`, `sendTodosComplete`, and
 *     `sendSubtaskStarted` (when the event carries a `sessionID`) below.
 *   - `message.part.updated` with no `sessionID` on `event.properties` ->
 *     `sendSubtaskStarted`'s trailing title arg is `undefined`, not a stale/omitted slot.
 * @see ../router.ts, ../types.ts (PermissionAskedEvent, QuestionAskedEvent), ../telegram.ts
 *
 * Why arg-value assertions matter here (not just call-count): the original
 * bug was a silent field-mapping failure — `event.properties.title` doesn't
 * exist on `permission.asked` events, so it evaluates to `undefined` at
 * runtime. A test that only asserts `toHaveBeenCalledTimes(1)` would still
 * pass even if `sendPermissionRequest` were invoked with `undefined` in the
 * permission slot, because a wrong-but-defined event-type routing case was
 * never the actual defect — the switch statement itself was the defect
 * (falling to `default`, calling nothing at all). Once the event-type is
 * fixed but the field name is not, a count-only test would go green while
 * users still see broken/blank permission messages in Telegram. Asserting
 * the exact argument tuple with `toHaveBeenCalledWith(...)` is the only way
 * this regression class gets caught. The same discipline applies to the
 * `question.asked` case: `toHaveBeenCalledWith('s1', 'que_1', questionsArray)`,
 * not just `toHaveBeenCalledTimes(1)`, since E3 changes the call from 2 args to
 * 3 — a count-only test would go green even if `id` were forwarded in the wrong
 * slot (e.g. swapped with `sessionID`) or dropped silently.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventRouter } from '../router.js';
import { clearConfigCache } from '../config.js';
import type { TelegramBridge } from '../telegram.js';

function makePermissionEvent() {
  return {
    type: 'permission.asked',
    properties: {
      sessionID: 's1',
      id: 'p1',
      permission: 'bash',
      metadata: {},
    },
  };
}

function makeQuestionEvent() {
  return {
    type: 'question.asked',
    properties: {
      id: 'que_1',
      sessionID: 's1',
      questions: [
        {
          question: 'Which approach?',
          header: 'Approach',
          options: [
            { label: 'A', description: 'desc A' },
            { label: 'B', description: 'desc B' },
          ],
        },
      ],
    },
  };
}

afterEach(() => {
  clearConfigCache();
  delete process.env['OPENCODE_TELEGRAM_NOTIFY_PERMISSION'];
  delete process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'];
  delete process.env['OPENCODE_TELEGRAM_IDLE_MIN_BUSY_MS'];
  delete process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'];
  delete process.env['OPENCODE_TELEGRAM_NOTIFY_TODO'];
  delete process.env['OPENCODE_TELEGRAM_NOTIFY_SUBTASK'];
  vi.useRealTimers();
});

describe('EventRouter permission notification toggle', () => {
  it('does not send permission message when OPENCODE_TELEGRAM_NOTIFY_PERMISSION=false', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_PERMISSION'] = 'false';

    const sendPermissionRequest = vi.fn(async () => {});
    const telegram = { sendPermissionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent(makePermissionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendPermissionRequest).not.toHaveBeenCalled();
  });

  it('sends permission message when OPENCODE_TELEGRAM_NOTIFY_PERMISSION=true, falling back to the raw sessionID as the title when sessionTitles is cold (no prior session.created/session.updated)', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_PERMISSION'] = 'true';

    const sendPermissionRequest = vi.fn(async () => {});
    const telegram = { sendPermissionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Deliberately no session.created/session.updated event first — the
    // sessionTitles cache is cold for 's1', so the resolved title must fall
    // back to the raw sessionID, identical to handleSessionIdle/handleSessionError.
    await router.handleEvent(makePermissionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendPermissionRequest).toHaveBeenCalledTimes(1);
    // Value assertion, not just count: proves the 'permission' field is read
    // (not the non-existent 'title' field) and forwarded, and that the new
    // 2nd positional `title` arg (E1/plan 178) is the cold-cache fallback.
    expect(sendPermissionRequest).toHaveBeenCalledWith('s1', 's1', 'p1', 'bash', {});
  });

  it('resolves the cached session title (warm sessionTitles cache) and forwards it as the 2nd positional arg', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_PERMISSION'] = 'true';

    const sendPermissionRequest = vi.fn(async () => {});
    const telegram = { sendPermissionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Warm the sessionTitles cache the same way a real session.created event
    // would, before the permission.asked event arrives.
    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Permission Session' } },
    });

    await router.handleEvent(makePermissionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendPermissionRequest).toHaveBeenCalledTimes(1);
    expect(sendPermissionRequest).toHaveBeenCalledWith('s1', 'Permission Session', 'p1', 'bash', {});
  });
});

describe('EventRouter question notification toggle', () => {
  it('does not send question request when OPENCODE_TELEGRAM_NOTIFY_QUESTION=false', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'] = 'false';

    const sendQuestionRequest = vi.fn(async () => {});
    const telegram = { sendQuestionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent(makeQuestionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendQuestionRequest).not.toHaveBeenCalled();
  });

  it('sends question request when OPENCODE_TELEGRAM_NOTIFY_QUESTION is unset (default true), resolving the cached session title as the 2nd positional arg', async () => {
    // Deliberately left unset — the spec requires this flag to default to
    // `true` (unlike todo/subtask), so routing must fire without setting
    // the env var at all.
    delete process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'];

    const sendQuestionRequest = vi.fn(async () => {});
    const telegram = { sendQuestionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Warm the sessionTitles cache before the question.asked event arrives.
    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Question Session' } },
    });

    const event = makeQuestionEvent();
    await router.handleEvent(event);
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendQuestionRequest).toHaveBeenCalledTimes(1);
    // Value assertion, not just count: proves 'id', 'sessionID', and
    // 'questions' are read from event.properties and forwarded as 4
    // positional args in the (sessionID, title, requestID, questions) order
    // (E1/plan 178 inserts the resolved title as the new 2nd arg) — NOT
    // the 'tool' field, which this handler must not thread through per spec.
    expect(sendQuestionRequest).toHaveBeenCalledWith('s1', 'Question Session', 'que_1', event.properties.questions);
  });

  it('falls back to the raw sessionID as the title when sessionTitles is cold (no prior session.created/session.updated)', async () => {
    delete process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'];

    const sendQuestionRequest = vi.fn(async () => {});
    const telegram = { sendQuestionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Deliberately no session.created/session.updated event first — the
    // sessionTitles cache is cold for 's1', so the resolved title must fall
    // back to the raw sessionID, identical to handlePermissionAsked.
    const event = makeQuestionEvent();
    await router.handleEvent(event);
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendQuestionRequest).toHaveBeenCalledTimes(1);
    expect(sendQuestionRequest).toHaveBeenCalledWith('s1', 's1', 'que_1', event.properties.questions);
  });

  it('sends question request for a noise-classified session (no isNoiseSession filtering, unlike todo/subtask/error/idle)', async () => {
    delete process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'];

    const sendQuestionRequest = vi.fn(async () => {});
    const telegram = { sendQuestionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Register a title that isNoiseSession() would classify as noise
    // (subagent pattern) — todo/subtask/error/idle handlers would suppress
    // notification for this session; question.asked must NOT.
    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Fix bug (@subagent)' } },
    });

    await router.handleEvent(makeQuestionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendQuestionRequest).toHaveBeenCalledTimes(1);
  });
});

describe('EventRouter todo completion notification — session title threading (E1/plan 178)', () => {
  // handleTodoUpdated had zero router-level test coverage before this plan
  // (plan README K5) — these are the first tests exercising it at all.
  function makeTodoEvent(sessionID = 's1') {
    return {
      type: 'todo.updated',
      properties: {
        sessionID,
        todos: [
          { content: 'Write the spec', status: 'completed' },
          { content: 'Implement it', status: 'completed' },
        ],
      },
    };
  }

  it('forwards the cached session title (warm sessionTitles cache) as the 2nd positional arg when all todos are completed', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_TODO'] = 'true';

    const sendTodosComplete = vi.fn(async () => {});
    const telegram = { sendTodosComplete } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Todo Session' } },
    });

    const event = makeTodoEvent();
    await router.handleEvent(event);
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendTodosComplete).toHaveBeenCalledTimes(1);
    // Audit E1/round 2 (HIGH): sendTodosComplete's previously-unused
    // `_sessionID` param was removed entirely; `sessionTitle` is now the
    // sole session-identifying 1st positional arg.
    expect(sendTodosComplete).toHaveBeenCalledWith('Todo Session', event.properties.todos);
  });

  it('falls back to the raw sessionID as the title when sessionTitles is cold (no prior session.created/session.updated)', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_TODO'] = 'true';

    const sendTodosComplete = vi.fn(async () => {});
    const telegram = { sendTodosComplete } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Deliberately no session.created/session.updated event first.
    const event = makeTodoEvent();
    await router.handleEvent(event);
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendTodosComplete).toHaveBeenCalledTimes(1);
    expect(sendTodosComplete).toHaveBeenCalledWith('s1', event.properties.todos);
  });
});

describe('EventRouter subtask started notification — session title threading (E1/plan 178)', () => {
  // handleMessagePartUpdated had zero router-level test coverage before this
  // plan (plan README K5) — these are the first tests exercising it at all.
  function makeSubtaskEvent(sessionID: string | undefined) {
    return {
      type: 'message.part.updated',
      properties: {
        ...(sessionID !== undefined ? { sessionID } : {}),
        part: {
          type: 'subtask',
          description: 'Investigate the failing test',
          agent: 'general',
          prompt: 'Look into why X fails',
        },
      },
    };
  }

  it('forwards the cached session title (warm sessionTitles cache) as the new trailing 4th arg when sessionID is present', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_SUBTASK'] = 'true';

    const sendSubtaskStarted = vi.fn(async () => {});
    const telegram = { sendSubtaskStarted } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Subtask Session' } },
    });

    await router.handleEvent(makeSubtaskEvent('s1'));
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendSubtaskStarted).toHaveBeenCalledTimes(1);
    expect(sendSubtaskStarted).toHaveBeenCalledWith(
      'Investigate the failing test',
      'general',
      'Look into why X fails',
      'Subtask Session'
    );
  });

  it('passes undefined (not a raw sessionID fallback, not an omitted arg) as the 4th arg when the event has no sessionID at all', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_SUBTASK'] = 'true';

    const sendSubtaskStarted = vi.fn(async () => {});
    const telegram = { sendSubtaskStarted } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // message.part.updated's sessionID is optional — some subtask events
    // never carry one. Per spec (K3), no title lookup happens in that case
    // and the trailing arg is explicitly `undefined`, not the sessionID
    // fallback (there IS no sessionID to fall back to here).
    await router.handleEvent(makeSubtaskEvent(undefined));
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendSubtaskStarted).toHaveBeenCalledTimes(1);
    expect(sendSubtaskStarted).toHaveBeenCalledWith(
      'Investigate the failing test',
      'general',
      'Look into why X fails',
      undefined
    );
  });

  it('falls back to the raw sessionID as the trailing 4th arg when sessionID is present but sessionTitles is cold (no prior session.created/session.updated)', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_SUBTASK'] = 'true';

    const sendSubtaskStarted = vi.fn(async () => {});
    const telegram = { sendSubtaskStarted } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    // Deliberately no session.created/session.updated event first — the
    // sessionTitles cache is cold for 's1', so the resolved title must fall
    // back to the raw sessionID (title || sessionID), identical to
    // handlePermissionAsked/handleQuestionAsked/handleTodoUpdated.
    await router.handleEvent(makeSubtaskEvent('s1'));
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendSubtaskStarted).toHaveBeenCalledTimes(1);
    expect(sendSubtaskStarted).toHaveBeenCalledWith(
      'Investigate the failing test',
      'general',
      'Look into why X fails',
      's1'
    );
  });
});

describe('EventRouter idle notification deduping', () => {
  it('sends only one idle notification during the same idle cycle', async () => {
    vi.useFakeTimers();
    process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'] = 'true';

    const sendSessionIdle = vi.fn(async () => {});
    const telegram = { sendSessionIdle } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Main Session' } },
    });

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });

    // Long-running busy phase — passes the min-busy threshold.
    await vi.advanceTimersByTimeAsync(65_000);

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });

    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);
  });

  it('suppresses repeated idle notifications after a busy-idle cycle when the payload is unchanged', async () => {
    vi.useFakeTimers();
    process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'] = 'true';

    const sendSessionIdle = vi.fn(async () => {});
    const telegram = { sendSessionIdle } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Main Session' } },
    });
    await router.handleEvent({
      type: 'session.updated',
      properties: { info: { id: 's1', summary: { additions: 12, deletions: 3, files: 1 } } },
    });

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);
  });

  it('suppresses idle notifications within the per-session cooldown even when payload changes', async () => {
    vi.useFakeTimers();
    process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'] = 'true';

    const sendSessionIdle = vi.fn(async () => {});
    const telegram = { sendSessionIdle } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Main Session' } },
    });
    await router.handleEvent({
      type: 'session.updated',
      properties: { info: { id: 's1', summary: { additions: 12, deletions: 3, files: 1 } } },
    });

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    await router.handleEvent({
      type: 'session.updated',
      properties: { info: { id: 's1', summary: { additions: 18, deletions: 4, files: 2 } } },
    });
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);
  });

  it('allows another idle notification once the per-session cooldown has elapsed', async () => {
    vi.useFakeTimers();
    process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'] = 'true';

    const sendSessionIdle = vi.fn(async () => {});
    const telegram = { sendSessionIdle } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Main Session' } },
    });

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    // Wait past the 5-min per-session cooldown.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1_000);

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(2);

    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);
  });

  it('suppresses idle notifications when the busy phase was shorter than the min-busy threshold', async () => {
    vi.useFakeTimers();
    process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'] = 'true';

    const sendSessionIdle = vi.fn(async () => {});
    const telegram = { sendSessionIdle } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Quick Task' } },
    });

    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    // Only ~10s of work — shorter than the default 60s threshold.
    await vi.advanceTimersByTimeAsync(10_000);
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).not.toHaveBeenCalled();

    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);
  });

  it('respects OPENCODE_TELEGRAM_IDLE_MIN_BUSY_MS=0 to disable the threshold', async () => {
    vi.useFakeTimers();
    process.env['OPENCODE_TELEGRAM_NOTIFY_SESSION'] = 'true';
    process.env['OPENCODE_TELEGRAM_IDLE_MIN_BUSY_MS'] = '0';

    const sendSessionIdle = vi.fn(async () => {});
    const telegram = { sendSessionIdle } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent({
      type: 'session.created',
      properties: { info: { id: 's1', title: 'Anything' } },
    });
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'busy' } },
    });
    await router.handleEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    });
    await router.handleEvent({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendSessionIdle).toHaveBeenCalledTimes(1);

    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);
  });
});
