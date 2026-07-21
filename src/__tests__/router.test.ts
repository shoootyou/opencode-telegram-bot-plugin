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
 *   - [NEW, E9] Routes `event.type === 'question.asked'` to a new private
 *     `handleQuestionAsked` handler (no `case` for it exists on the
 *     unpatched switch — it silently falls to the implicit no-op default).
 *     Reads `event.properties.sessionID` / `event.properties.questions`
 *     (array; `id` and `tool` are present on the real payload but unused by
 *     this notification-only handler) and forwards to
 *     `telegram.sendQuestionNotification(sessionID, questions)`.
 *   - [NEW, E9] `question.asked` routing is gated by
 *     `getConfig().notifications.question` (env `OPENCODE_TELEGRAM_NOTIFY_QUESTION`,
 *     default `true`) but is NOT filtered by `isNoiseSession` — mirrors
 *     `handlePermissionAsked`'s pattern exactly, unlike the todo/subtask/error/idle
 *     handlers which do apply the noise filter. A `question.asked` event blocks
 *     session execution pending a response, so it is never noise regardless of
 *     the session's title-based classification.
 * @edge-cases
 *   - `OPENCODE_TELEGRAM_NOTIFY_PERMISSION=false` -> sendPermissionRequest not called.
 *   - `OPENCODE_TELEGRAM_NOTIFY_QUESTION=false` -> sendQuestionNotification not called.
 *   - `OPENCODE_TELEGRAM_NOTIFY_QUESTION` unset (default true) -> sendQuestionNotification
 *     called once with `(sessionID, questions)` — no noise-session gating applied.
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
 * this regression class gets caught. The same discipline applies to the new
 * `question.asked` case: `toHaveBeenCalledWith('s1', questionsArray)`, not
 * just `toHaveBeenCalledTimes(1)`, since the currently-missing `case` means
 * ANY assertion on `sendQuestionNotification` is red today — a count-only
 * test would go green the moment a `case 'question.asked':` is added even if
 * it forwarded the wrong fields (e.g. `event.properties.id` instead of
 * `questions`).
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

  it('sends permission message when OPENCODE_TELEGRAM_NOTIFY_PERMISSION=true', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_PERMISSION'] = 'true';

    const sendPermissionRequest = vi.fn(async () => {});
    const telegram = { sendPermissionRequest } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent(makePermissionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendPermissionRequest).toHaveBeenCalledTimes(1);
    // Value assertion, not just count: proves the 'permission' field is read
    // (not the non-existent 'title' field) and forwarded as the 3rd arg.
    expect(sendPermissionRequest).toHaveBeenCalledWith('s1', 'p1', 'bash', {});
  });
});

describe('EventRouter question notification toggle', () => {
  it('does not send question notification when OPENCODE_TELEGRAM_NOTIFY_QUESTION=false', async () => {
    process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'] = 'false';

    const sendQuestionNotification = vi.fn(async () => {});
    const telegram = { sendQuestionNotification } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    await router.handleEvent(makeQuestionEvent());
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendQuestionNotification).not.toHaveBeenCalled();
  });

  it('sends question notification when OPENCODE_TELEGRAM_NOTIFY_QUESTION is unset (default true)', async () => {
    // Deliberately left unset — the spec requires this flag to default to
    // `true` (unlike todo/subtask), so routing must fire without setting
    // the env var at all.
    delete process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'];

    const sendQuestionNotification = vi.fn(async () => {});
    const telegram = { sendQuestionNotification } as unknown as TelegramBridge;
    const router = new EventRouter(telegram);

    const event = makeQuestionEvent();
    await router.handleEvent(event);
    clearInterval((router as unknown as { evictTimer: NodeJS.Timeout }).evictTimer);

    expect(sendQuestionNotification).toHaveBeenCalledTimes(1);
    // Value assertion, not just count: proves 'sessionID' and 'questions' are
    // read from event.properties and forwarded as-is (2 positional args, NOT
    // the 'id'/'tool' fields, which this notification-only handler must not
    // thread through per spec).
    expect(sendQuestionNotification).toHaveBeenCalledWith('s1', event.properties.questions);
  });

  it('sends question notification for a noise-classified session (no isNoiseSession filtering, unlike todo/subtask/error/idle)', async () => {
    delete process.env['OPENCODE_TELEGRAM_NOTIFY_QUESTION'];

    const sendQuestionNotification = vi.fn(async () => {});
    const telegram = { sendQuestionNotification } as unknown as TelegramBridge;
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

    expect(sendQuestionNotification).toHaveBeenCalledTimes(1);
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
