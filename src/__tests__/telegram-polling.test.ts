/**
 * @spec-handoff
 * @interface TelegramBridge#pollLoop(): Promise<void> (private)
 * @interface TelegramBridge#start(): Promise<void>
 * @behavior
 *   [NEW test file, E6 audit round 1 remediation — MEDIUM/Ei] D10's fail-closed
 *   guarantee (the free-text `message` update channel is only requested from Telegram,
 *   and the missing-allowlist warning only fires once, under specific conditions) had
 *   zero regression test coverage before this file. These tests lock in ALREADY-CORRECT
 *   production behavior implemented in plan 176/E5 — they are not expected to require a
 *   `telegram.ts` change to pass; their purpose is closing the coverage gap itself.
 *   - `pollLoop`'s `getUpdates` call passes `allowed_updates: ['callback_query']` when
 *     `getConfig().allowedUserId` is falsy, and `allowed_updates: ['callback_query',
 *     'message']` when it is truthy — recomputed every iteration (not cached at
 *     `start()`), so this must be asserted directly off a live `getUpdates` call, not
 *     inferred from `start()`'s one-time startup warning.
 *   - `start()` logs the missing-allowlist warning at most ONCE per process lifetime of
 *     the same `TelegramBridge` instance, even if `start()` is invoked multiple times —
 *     guarded by the pre-existing `if (this.polling) return;` early-return at the top of
 *     `start()`, not by any dedicated "warned already" flag.
 * @edge-cases
 *   - `allowedUserId` unset → `allowed_updates` is EXACTLY `['callback_query']` (no
 *     `'message']`, order matters for this exact-array assertion).
 *   - `allowedUserId` set → `allowed_updates` is EXACTLY `['callback_query', 'message']`.
 *   - `polling.enabled: true && !allowedUserId`, `start()` called twice on the same
 *     instance → exactly ONE `console.warn` call mentioning
 *     `OPENCODE_TELEGRAM_ALLOWED_USER_ID`, not two.
 * @see ../telegram.ts (pollLoop, start, acquirePollLock), ../config.ts
 *   (TelegramPluginConfig.allowedUserId, TelegramPluginConfig.polling.enabled), plan
 *   .yui-soul/plans/wip/176-telegram-question-reply/e6-audit.md (Ei instance 2 scope)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';

interface TelegramBridgeInternals {
  polling: boolean;
  pollLoop: () => Promise<void>;
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  acquirePollLock: () => boolean;
}

// Full-snapshot + restore-diff isolation, matching the pattern already backported to
// telegram-question.test.ts / telegram-callback.test.ts / telegram-text-message.test.ts
// (E6 audit finding, round 1, LOW/Shin) — applied from this file's creation rather than
// introducing a fifth instance of the ad-hoc gap.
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
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OPENCODE_TELEGRAM_')) {
      delete process.env[key];
    }
  }
});

afterEach(() => {
  clearConfigCache();
  restoreEnv();
  vi.restoreAllMocks();
});

// Runs pollLoop() for exactly one iteration: intercepts the first apiCall('getUpdates',
// ...) invocation, captures its payload, flips `this.polling` to false so the
// `while (this.polling)` loop exits cleanly afterward, and resolves with an empty
// update batch (no callback_query/message handling needed for this file's assertions).
async function captureFirstGetUpdatesPayload(
  internals: TelegramBridgeInternals
): Promise<Record<string, unknown> | undefined> {
  internals.polling = true;
  let captured: Record<string, unknown> | undefined;
  vi.spyOn(internals, 'apiCall').mockImplementation(async (method: string, payload: Record<string, unknown>) => {
    if (method === 'getUpdates') {
      captured = payload;
      internals.polling = false;
      return [];
    }
    return undefined;
  });
  await internals.pollLoop();
  return captured;
}

describe('TelegramBridge#pollLoop — D10 fail-closed allowed_updates gate', () => {
  it('allowedUserId unset: getUpdates is polled with allowed_updates === ["callback_query"] only — the free-text "message" channel must never be requested from Telegram', async () => {
    delete process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'];
    clearConfigCache();
    const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
    const internals = bridge as unknown as TelegramBridgeInternals;

    const payload = await captureFirstGetUpdatesPayload(internals);

    expect(payload?.['allowed_updates']).toEqual(['callback_query']);
  });

  it('allowedUserId set: getUpdates is polled with allowed_updates === ["callback_query", "message"]', async () => {
    process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'] = '111111';
    clearConfigCache();
    const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
    const internals = bridge as unknown as TelegramBridgeInternals;

    const payload = await captureFirstGetUpdatesPayload(internals);

    expect(payload?.['allowed_updates']).toEqual(['callback_query', 'message']);
  });
});

describe('TelegramBridge#start — missing-allowlist warning fires at most once per instance', () => {
  it('warns exactly once about the missing allowlist even when start() is invoked twice on the same instance (guarded by the pre-existing `if (this.polling) return;` early return)', async () => {
    process.env['OPENCODE_TELEGRAM_POLLING_ENABLED'] = 'true';
    delete process.env['OPENCODE_TELEGRAM_ALLOWED_USER_ID'];
    clearConfigCache();

    const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
    const internals = bridge as unknown as TelegramBridgeInternals;
    // acquirePollLock touches the real filesystem (a shared lock file under
    // os.tmpdir()) — mocked here so this test neither depends on nor disturbs any
    // other process/instance's real lock state (determinism/independence).
    vi.spyOn(internals, 'acquirePollLock').mockReturnValue(true);
    // pollLoop makes a real network call in production; start() fires it
    // fire-and-forget (no await). Mocked so this test can't hang on/depend on real
    // Telegram API connectivity — this file's contract is about start()'s own
    // warn-once guard, not pollLoop's behavior (covered separately above).
    vi.spyOn(internals, 'pollLoop').mockResolvedValue(undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await bridge.start();
    await bridge.start();

    const allowlistWarnings = warnSpy.mock.calls.filter(
      ([msg]) => typeof msg === 'string' && msg.includes('OPENCODE_TELEGRAM_ALLOWED_USER_ID')
    );
    expect(allowlistWarnings).toHaveLength(1);
  });
});
