/**
 * @spec-handoff
 * @interface TelegramBridge#handleCallbackQuery(update: TelegramUpdate): Promise<void> (private)
 * @behavior
 *   - [NEW] Reads `update.callback_query.from.id` (not yet declared on `TelegramUpdate` —
 *     add `from: { id: number }` to `TelegramUpdate.callback_query` in types.ts) and, when
 *     `getConfig().allowedUserId` is set, rejects any callback whose `String(from.id)` does
 *     not match it via `answerCallbackQuery` with an authorization-error message — WITHOUT
 *     calling `callbackHandler`. This check runs before parsing `callback_data` / any
 *     pendingPermissions lookup.
 *   - When `allowedUserId` is unset (config default — no `OPENCODE_TELEGRAM_ALLOWED_USER_ID`),
 *     the check is a no-op (fail-open) and existing behavior is unchanged.
 *   - Pre-existing (already implemented, asserted here as a regression guard): expired
 *     (TTL-evicted) or never-registered `pendingPermissions` keys answer with an
 *     expiry/invalid message and never invoke `callbackHandler`; a resolved key is deleted
 *     from `pendingPermissions` after `callbackHandler` succeeds, so redelivery of the same
 *     key is treated as "not found".
 * @edge-cases
 *   - `allowedUserId` configured + matching `from.id` → handler invoked normally.
 *   - `allowedUserId` configured + mismatched `from.id` → handler NOT invoked (new case;
 *     RED against unpatched code — this is the gap this test file documents).
 *   - `allowedUserId` unset → any `from.id` passes (fail-open, deliberate per plan E4).
 *   - Replay of the same resolved key within TTL → second delivery is a no-op, not a
 *     double-invoke of `callbackHandler`.
 * @see ../telegram.ts (handleCallbackQuery, cleanupPendingPermissions), ../types.ts
 *   (TelegramUpdate.callback_query), ../config.ts (TelegramPluginConfig.allowedUserId)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import type { TelegramUpdate } from '../types.js';

type CallbackResponse = 'once' | 'always' | 'reject';

interface PendingPermission {
  sessionID: string;
  permissionID: string;
  createdAt: number;
}

interface TelegramBridgeInternals {
  pendingPermissions: Map<number, PendingPermission>;
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  handleCallbackQuery: (update: TelegramUpdate) => Promise<void>;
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

const ALLOWED_USER_ID = '111111';

afterEach(() => {
  clearConfigCache();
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
