/**
 * @spec-handoff
 * @interface OpencodeTelegram(ctx: PluginContext): Promise<Hooks>
 * @behavior
 *   [E1/plan 192] The plugin factory's success path (both `OPENCODE_TELEGRAM_BOT_TOKEN` and
 *   `OPENCODE_TELEGRAM_CHAT_ID` set) must return a `Hooks` object (real SDK type from
 *   `@opencode-ai/plugin@1.18.3`, `dispose?: () => Promise<void>`) whose `dispose` field is a
 *   function — not the current `undefined`. Invoking `dispose()` must call the plugin's own
 *   `TelegramBridge` instance's `stop()` method exactly once, which internally calls
 *   `releasePollLock()` (`telegram.ts:117`) — this is the only instance-scoped path that
 *   releases a poll lock this instance owns on normal session teardown. `dispose()` itself must
 *   resolve (not throw) when awaited, satisfying `Hooks.dispose`'s `Promise<void>` signature.
 *   The early-return path (missing env vars, `{}`) is a valid `Hooks` on its own (every field
 *   optional) and must remain unchanged — no `dispose` field required or present there.
 * @edge-cases
 *   - Missing `OPENCODE_TELEGRAM_BOT_TOKEN`/`_CHAT_ID` -> returns `{}`, no `dispose` field at
 *     all (not even `undefined` assigned — the key must be absent).
 *   - `config.polling.enabled` defaults to `false` (`config.ts:74-76`) -> `telegram.start()`
 *     inside the plugin factory returns before touching the real lock file, so this instance's
 *     `isPollingOwner` stays `false` for the lifetime of the test. Calling `dispose()` therefore
 *     exercises `TelegramBridge#stop()` -> `releasePollLock()`'s existing
 *     `if (!this.isPollingOwner) return;` guard (`telegram.ts:155`) — the "safe to release when
 *     not the current owner" no-op path. This proves `dispose()` never throws/corrupts state
 *     even when this instance never held (or has since lost) the lock, without needing to fake
 *     a stale-reclaim scenario (that belongs to E2's `telegram-poll-lock.test.ts`, out of scope
 *     here).
 * @see ../index.ts (OpencodeTelegram), ../telegram.ts (TelegramBridge#stop, #releasePollLock),
 *   node_modules/.pnpm/@opencode-ai+plugin@1.18.3/.../dist/index.d.ts (Hooks.dispose)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import type { Hooks } from '@opencode-ai/plugin';
import OpencodeTelegram from '../index.js';

// Full-snapshot + restore-diff env isolation, matching the pattern used across this suite
// (see telegram-polling.test.ts) — this factory reads OPENCODE_TELEGRAM_BOT_TOKEN/CHAT_ID
// directly off process.env, so tests must not leak env state across each other.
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

// Minimal valid PluginContext stub — client methods are vi.fn(), directory is any string.
function createCtx() {
  return {
    client: {
      postSessionIdPermissionsPermissionId: vi.fn().mockResolvedValue(undefined),
    },
    directory: '/tmp/fake-project',
  };
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OPENCODE_TELEGRAM_')) {
      delete process.env[key];
    }
  }
});

afterEach(() => {
  restoreEnv();
  vi.restoreAllMocks();
});

describe('OpencodeTelegram — dispose hook (E1/plan 192)', () => {
  it('returns a hooks object whose dispose field is a function when bot token and chat id are set', async () => {
    process.env['OPENCODE_TELEGRAM_BOT_TOKEN'] = 'test-token';
    process.env['OPENCODE_TELEGRAM_CHAT_ID'] = 'test-chat-id';

    const hooks: Hooks = await OpencodeTelegram(createCtx() as never);

    expect(typeof hooks.dispose).toBe('function');
  });

  it('calling dispose() invokes TelegramBridge.prototype.stop exactly once', async () => {
    process.env['OPENCODE_TELEGRAM_BOT_TOKEN'] = 'test-token';
    process.env['OPENCODE_TELEGRAM_CHAT_ID'] = 'test-chat-id';
    // Spy BEFORE invoking the plugin factory — the factory constructs its own
    // TelegramBridge instance internally, so only a prototype-level spy can observe the
    // call regardless of which instance stop() is invoked on.
    const stopSpy = vi.spyOn(TelegramBridge.prototype, 'stop');

    const hooks: Hooks = await OpencodeTelegram(createCtx() as never);
    expect(hooks.dispose).toBeDefined();
    await hooks.dispose!();

    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('dispose() resolves without throwing even though this instance never became the poll-lock owner (safe/idempotent release, no ownership assumed)', async () => {
    process.env['OPENCODE_TELEGRAM_BOT_TOKEN'] = 'test-token';
    process.env['OPENCODE_TELEGRAM_CHAT_ID'] = 'test-chat-id';

    const hooks: Hooks = await OpencodeTelegram(createCtx() as never);

    await expect(hooks.dispose!()).resolves.toBeUndefined();
  });

  it('does not include a dispose field when required env vars are missing (early-return {} branch unchanged)', async () => {
    delete process.env['OPENCODE_TELEGRAM_BOT_TOKEN'];
    delete process.env['OPENCODE_TELEGRAM_CHAT_ID'];

    const hooks: Hooks = await OpencodeTelegram(createCtx() as never);

    expect(hooks).toEqual({});
    expect('dispose' in hooks).toBe(false);
  });
});
