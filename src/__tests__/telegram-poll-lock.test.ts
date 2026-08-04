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
 *   - The heartbeat touch fires once per iteration REGARDLESS of whether that
 *     iteration succeeds or throws (e.g. a transient non-409 network error) —
 *     it must sit at the top of the loop body, before the try block, not only
 *     on the success path after the updates `for` loop. A live owner stuck in
 *     a run of consecutive failed iterations must keep refreshing its
 *     heartbeat, or another instance's staleness probe can legitimately
 *     reclaim its lock out from under it (plan 192/E3 audit round 1, CRITICAL).
 *   - The heartbeat touch is mtime-only (fs.utimesSync) — lock file content
 *     remains exactly the PID as plain text, no format change (plan README D5).
 *   - acquirePollLock's PID-dead fast path (recorded PID no longer running →
 *     reclaim immediately, independent of mtime age) is ADDITIVE to the new
 *     mtime-staleness check, not a replacement for it — both reclaim
 *     conditions must be present simultaneously (plan 192/E3 audit round 1,
 *     HIGH: this fast path was dropped entirely in the first heartbeat
 *     implementation attempt).
 * @edge-cases
 *   - Recorded PID is alive (isProcessRunning === true) but mtime is stale →
 *     reclaimed (the actual production bug, made concrete).
 *   - Recorded PID is alive and mtime is recent → not reclaimed, file untouched.
 *   - Recorded PID is dead and mtime is fresh (not stale) → reclaimed via the
 *     fast path alone.
 *   - A pollLoop iteration throws a non-409 error → the heartbeat still fires
 *     for that iteration before the loop backs off and retries.
 * @see ../telegram.ts (acquirePollLock, pollLoop, touchPollLock,
 *   POLL_LOCK_STALE_MS), ../dedup.ts (tryReclaimStaleLock — mirrored pattern),
 *   ../__tests__/dedup.test.ts ("stale lock recovery" — mirrored test shape),
 *   plan .yui-soul/plans/wip/192-telegram-poll-lock-heartbeat/e2-heartbeat-lock.md,
 *   .yui-soul/plans/wip/192-telegram-poll-lock-heartbeat/e3-audit.md (round 1 findings)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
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
// Mirrors telegram.ts's INITIAL_BACKOFF_MS — the error branch's first
// backoff sleep, which the error-iteration heartbeat test below must advance
// past via fake timers. Redefined locally for the same reason as
// POLL_LOCK_STALE_MS above.
const INITIAL_BACKOFF_MS = 5_000;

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

// Synchronously spawns and waits out a trivial child process, then returns
// its (now-exited) pid. spawnSync blocks until the child has fully exited,
// so the returned pid is guaranteed dead at the moment this function
// returns (barring OS PID reuse in the intervening microseconds, which the
// call site self-verifies via isProcessRunning before relying on it — same
// defensive style as this file's other "confirm the fixture's own
// assumption" guard, see the mtime-staleness test below).
function getDeadPid(): number {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  if (!result.pid) {
    throw new Error('getDeadPid fixture: failed to spawn a child process to obtain a dead pid');
  }
  return result.pid;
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

  describe('pollLoop heartbeat touch on iteration error (plan 192/E3 audit round 1, CRITICAL regression test)', () => {
    afterEach(() => {
      // Local safety net: this test (and only this test) enables fake
      // timers to advance past the error branch's backoff sleep. Restoring
      // real timers here, in a describe-scoped afterEach, keeps that opt-in
      // from leaking into any other test in this file regardless of pass/
      // fail outcome — vi.restoreAllMocks() in the outer afterEach does not
      // touch timer mode.
      vi.useRealTimers();
    });

    it('touches the lock file mtime for an iteration that throws a non-409 network error, before the loop\'s backoff sleep — the heartbeat must not be conditioned on that iteration\'s success', async () => {
      // Regression test for audit round 1's CRITICAL finding: in the
      // pre-fix code, touchPollLock() is only reached from the success path
      // (after the `for` loop over updates, still inside the `try`), so any
      // iteration that throws — e.g. a transient network error completely
      // unrelated to Telegram's 409 Conflict handling — skips the heartbeat
      // entirely. During a run of consecutive failures, a live, still-owning
      // instance's lock mtime would never advance, letting another
      // instance's acquirePollLock legitimately (and wrongly) reclaim it.
      //
      // The single mocked getUpdates call below both throws AND stops the
      // loop (via internals.polling = false) so that pollLoop completes
      // after exactly one, error-only iteration — no later successful
      // iteration exists that could touch the lock and mask the bug.
      vi.useFakeTimers();
      const utimesSpy = vi.spyOn(fs, 'utimesSync').mockImplementation(() => undefined);

      const internals = newBridge();
      internals.polling = true;

      vi.spyOn(internals, 'apiCall').mockImplementation(async (method: string) => {
        if (method === 'getUpdates') {
          internals.polling = false;
          throw new Error('socket hang up');
        }
        return undefined;
      });

      const loopPromise = internals.pollLoop();
      // Advance past the error branch's INITIAL_BACKOFF_MS sleep so the
      // single iteration finishes and the loop exits (polling is already
      // false by the time the sleep resolves and the while-condition is
      // re-checked).
      await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS);
      await loopPromise;

      expect(utimesSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('acquirePollLock — PID-dead fast path stays additive alongside the mtime staleness check (plan 192/E3 audit round 1, HIGH regression test)', () => {
    it('reclaims immediately when the recorded PID is dead, even though the lock file mtime is fresh (well within POLL_LOCK_STALE_MS) — proves the PID-liveness fast path was not dropped when the mtime check was added', () => {
      // Regression test for audit round 1's HIGH finding: the first
      // heartbeat implementation attempt replaced the PID-dead fast path
      // entirely instead of keeping it alongside the new mtime check, even
      // though the plan explicitly specified the mtime check as additive
      // ("keep [the fast path] as-is ... and add" — e2-heartbeat-lock.md).
      // A fresh (non-stale) mtime here means the ONLY reclaim path that can
      // succeed is the PID-dead fast path — if that path is missing, this
      // reclaim wrongly fails.
      const deadPid = getDeadPid();
      // Self-verifying fixture assumption, matching this file's other
      // "confirm the PID's actual liveness" guard (see the mtime-staleness
      // describe block above): if this assertion ever fails, the fixture
      // itself is broken (e.g. PID reuse), not the code under test.
      expect(isProcessRunning(deadPid)).toBe(false);

      fs.writeFileSync(LOCK_PATH, String(deadPid), 'utf-8');
      // Deliberately no backdating — mtime defaults to "now", i.e. NOT
      // stale, so success here can only come from the PID-dead fast path.

      const internals = newBridge();
      const reclaimed = internals.acquirePollLock();

      expect(reclaimed).toBe(true);
      expect(fs.readFileSync(LOCK_PATH, 'utf-8').trim()).toBe(String(process.pid));
    });

    it('does NOT reclaim via the fast path when the recorded PID is alive and the mtime is also fresh — dead-PID detection must not be loose enough to steal a live, healthy lock', () => {
      writeBackdatedLock(0);

      const internals = newBridge();
      const reclaimed = internals.acquirePollLock();

      expect(reclaimed).toBe(false);
      expect(fs.existsSync(LOCK_PATH)).toBe(true);
    });
  });
});
