/**
 * @spec-handoff
 * @interface TelegramBridge#acquirePollLock(): boolean (private)
 * @interface TelegramBridge#pollLoop(): Promise<void> (private)
 * @behavior
 *   - acquirePollLock reclaims LOCK_PATH when the file's mtime age exceeds
 *     POLL_LOCK_STALE_MS (150_000ms, plan README D4), regardless of whether the
 *     recorded PID is alive — fixes the production bug where every in-process
 *     TelegramBridge instance shares the same host PID, so PID-liveness alone
 *     can never observe "the owner died".
 *   - acquirePollLock does NOT reclaim a lock whose mtime age is well within
 *     POLL_LOCK_STALE_MS (a live, recently-touched lock must never be stolen).
 *   - The staleness probe (mtime check via fs.statSync) must run strictly
 *     before any destructive unlink, and the unlink only fires when the probe
 *     itself reports staleness (TOCTOU-safe: never reordered for convenience,
 *     never fired unconditionally).
 *   - pollLoop touches LOCK_PATH's mtime (heartbeat) once per completed
 *     while-loop iteration, so a live owner's lock is never falsely reclaimed
 *     by another instance racing to acquire it.
 *   - The heartbeat touch is mtime-only (fs.utimesSync) — lock file content
 *     remains exactly the PID as plain text, no format change (plan README D5).
 * @edge-cases
 *   - Recorded PID is alive (isProcessRunning === true) but mtime is stale →
 *     reclaimed (the actual production bug, made concrete).
 *   - Recorded PID is alive and mtime is recent → not reclaimed, file untouched.
 * @see ../telegram.ts (acquirePollLock, pollLoop, touchPollLock,
 *   POLL_LOCK_STALE_MS), ../dedup.ts (tryReclaimStaleLock — mirrored pattern),
 *   ../__tests__/dedup.test.ts ("stale lock recovery" — mirrored test shape),
 *   plan .yui-soul/plans/wip/192-telegram-poll-lock-heartbeat/e2-heartbeat-lock.md
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { TelegramBridge } from '../telegram.js';
import { clearConfigCache } from '../config.js';
import { isProcessRunning } from '../process-utils.js';

const LOCK_PATH = path.join(os.tmpdir(), 'opencode-telegram-bot.lock');
// Mirrors plan README D4's derivation (worst-case single pollLoop iteration
// gap without a heartbeat touch: 35s getUpdates request timeout + 60s
// MAX_BACKOFF_MS = 95s worst case; 150_000ms gives ~1.58x margin). Redefined
// here rather than imported since telegram.ts does not export it, matching
// this repo's existing style (see PENDING_PERMISSION_TTL_MS redefined locally
// in telegram-callback.test.ts / telegram-text-message.test.ts).
const POLL_LOCK_STALE_MS = 150_000;

interface TelegramBridgeInternals {
  polling: boolean;
  pollLoop: () => Promise<void>;
  apiCall: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  acquirePollLock: () => boolean;
}

function removeLockFile(): void {
  try {
    fs.unlinkSync(LOCK_PATH);
  } catch {}
}

function writeBackdatedLock(ageMs: number): void {
  fs.writeFileSync(LOCK_PATH, String(process.pid), 'utf-8');
  const backdated = new Date(Date.now() - ageMs);
  fs.utimesSync(LOCK_PATH, backdated, backdated);
}

function newBridge(): TelegramBridgeInternals {
  const bridge = new TelegramBridge({ botToken: 'test-token', chatId: 'test-chat-id' });
  return bridge as unknown as TelegramBridgeInternals;
}

// Runs pollLoop() for exactly `iterations` completed passes: intercepts every
// apiCall('getUpdates', ...) call, returns an empty update batch, and flips
// `this.polling` to false once the target iteration count is reached — same
// shape as telegram-polling.test.ts's captureFirstGetUpdatesPayload, extended
// to N iterations per this step's spec (E2 task 1, point 3).
async function runPollLoopIterations(internals: TelegramBridgeInternals, iterations: number): Promise<void> {
  internals.polling = true;
  let completed = 0;
  vi.spyOn(internals, 'apiCall').mockImplementation(async (method: string) => {
    if (method === 'getUpdates') {
      completed += 1;
      if (completed >= iterations) {
        internals.polling = false;
      }
      return [];
    }
    return undefined;
  });
  await internals.pollLoop();
}

// Full-snapshot + restore-diff env isolation, matching the pattern in
// telegram-polling.test.ts / dedup.test.ts.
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

describe('TelegramBridge — heartbeat/TTL poll-lock staleness (plan 192/E2)', () => {
  beforeEach(() => {
    clearConfigCache();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OPENCODE_TELEGRAM_')) {
        delete process.env[key];
      }
    }
    removeLockFile();
  });

  afterEach(() => {
    clearConfigCache();
    restoreEnv();
    vi.restoreAllMocks();
    removeLockFile();
  });

  describe('stale lock recovery via heartbeat age (mirrors dedup.test.ts "stale lock recovery")', () => {
    it('reclaims a lock backdated beyond POLL_LOCK_STALE_MS even though the recorded PID — the test runner\'s own, genuinely-alive PID — is alive, and the reclaimed lock content is still plain PID text (no format regression)', () => {
      // The crux of the production bug: every in-process TelegramBridge
      // instance shares this same host PID for the container's whole
      // lifetime, so a "live" PID here must NOT be sufficient to block
      // reclaim once the heartbeat has gone stale.
      writeBackdatedLock(POLL_LOCK_STALE_MS + 50_000);
      expect(isProcessRunning(process.pid)).toBe(true);

      const internals = newBridge();
      const reclaimed = internals.acquirePollLock();

      expect(reclaimed).toBe(true);
      expect(fs.readFileSync(LOCK_PATH, 'utf-8').trim()).toBe(String(process.pid));
    });

    it('does NOT reclaim a lock whose mtime is recent, well within POLL_LOCK_STALE_MS', () => {
      writeBackdatedLock(5_000);

      const internals = newBridge();
      const reclaimed = internals.acquirePollLock();

      expect(reclaimed).toBe(false);
      expect(fs.existsSync(LOCK_PATH)).toBe(true);
    });
  });

  describe('TOCTOU guard — staleness probe must gate the destructive reclaim, never reordered (mirrors dedup.test.ts pattern)', () => {
    it('probes the lock file mtime (fs.statSync) strictly before unlinking it when reclaiming a stale lock', () => {
      writeBackdatedLock(POLL_LOCK_STALE_MS + 50_000);

      const statSpy = vi.spyOn(fs, 'statSync');
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync');

      const internals = newBridge();
      internals.acquirePollLock();

      expect(statSpy).toHaveBeenCalled();
      expect(unlinkSpy).toHaveBeenCalled();
      const firstStatOrder = statSpy.mock.invocationCallOrder[0];
      const firstUnlinkOrder = unlinkSpy.mock.invocationCallOrder[0];
      expect(firstStatOrder).toBeLessThan(firstUnlinkOrder);
    });

    it('never unlinks the lock file when the mtime probe reports it is still fresh — the destructive action is gated on the real probe result, not fired unconditionally', () => {
      writeBackdatedLock(5_000);

      const unlinkSpy = vi.spyOn(fs, 'unlinkSync');

      const internals = newBridge();
      internals.acquirePollLock();

      expect(unlinkSpy).not.toHaveBeenCalled();
    });
  });

  describe('pollLoop heartbeat touch', () => {
    it('touches the lock file mtime once per completed pollLoop iteration while owning the lock — not zero times, not only once regardless of iteration count', async () => {
      const utimesSpy = vi.spyOn(fs, 'utimesSync').mockImplementation(() => undefined);
      const ITERATIONS = 3;

      const internals = newBridge();
      await runPollLoopIterations(internals, ITERATIONS);

      expect(utimesSpy).toHaveBeenCalledTimes(ITERATIONS);
    });
  });
});
