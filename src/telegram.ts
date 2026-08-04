import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { TelegramConfig, PermissionCallbackHandler, QuestionCallbackHandler, InlineKeyboardButton, TelegramUpdate, SessionSummary, FileDiff, QuestionInfo, QuestionOption } from './types.js';
import { t } from './i18n/index.js';
import { getConfig } from './config.js';
import { checkAndStore } from './dedup.js';
import { isProcessRunning } from './process-utils.js';

const LOCK_PATH = path.join(os.tmpdir(), 'opencode-telegram-bot.lock');
const MAX_BACKOFF_MS = 60_000;
const INITIAL_BACKOFF_MS = 5_000;
// Worst-case single pollLoop iteration gap without a heartbeat touch: 35s
// getUpdates request timeout (30s Telegram long-poll `timeout` + network
// slack) + 60s MAX_BACKOFF_MS = 95s worst case; 150_000ms gives ~1.58x
// margin (plan README D4, .yui-soul/plans/wip/192-telegram-poll-lock-heartbeat).
const POLL_LOCK_STALE_MS = 150_000;
const PENDING_PERMISSION_TTL_MS = 30 * 60 * 1000;
const PENDING_QUESTION_TTL_MS = 30 * 60 * 1000;

interface PendingPermission {
  sessionID: string;
  permissionID: string;
  createdAt: number;
}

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

interface QueuedMessage {
  text: string;
  inlineKeyboard?: InlineKeyboardButton[][];
  priority: 'high' | 'normal';
}

type CallbackQuery = NonNullable<TelegramUpdate['callback_query']>;

export class TelegramBridge {
  private botToken: string;
  private chatId: string;
  private callbackHandler: PermissionCallbackHandler | null = null;
  private questionCallbackHandler: QuestionCallbackHandler | null = null;
  private polling = false;
  private pollOffset = 0;
  private lockFd: number | null = null;
  private isPollingOwner = false;
  
  // callback_data shortening: monotonic counter -> (sessionID, permissionID)
  private nextCallbackKey = 1;
  private pendingPermissions = new Map<number, PendingPermission>();
  private pendingQuestions = new Map<number, PendingQuestion>();

  private lastSendTime = 0;
  private messageQueue: QueuedMessage[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private isFlushing = false;
  private sendChain: Promise<void> = Promise.resolve();
  constructor(config: TelegramConfig) {
    this.botToken = config.botToken;
    this.chatId = config.chatId;
  }

  onPermissionCallback(handler: PermissionCallbackHandler): void {
    this.callbackHandler = handler;
  }

  onQuestionCallback(handler: QuestionCallbackHandler): void {
    this.questionCallbackHandler = handler;
  }

  async start(): Promise<void> {
    if (this.polling) return;

    const config = getConfig();
    if (!config.polling.enabled) {
      console.log('[opencode-telegram-bot] Polling disabled (send-only mode). Set OPENCODE_TELEGRAM_POLLING_ENABLED=true to enable.');
      return;
    }

    // D10: the free-text question-reply channel (force_reply prompt +
    // handleTextMessage correlation) is fail-closed without an allowlist —
    // warn explicitly so this isn't silently invisible. The button-based
    // question flow still works fine in this state; this warning must not
    // read as "questions are broken" (they aren't) but as "one specific
    // reply channel is off".
    if (!config.allowedUserId) {
      console.warn('[opencode-telegram-bot] OPENCODE_TELEGRAM_ALLOWED_USER_ID is not set — the free-text question-reply channel (replying to a "✍️ Respuesta propia" prompt) is disabled. Button-based question answers still work. Set OPENCODE_TELEGRAM_ALLOWED_USER_ID to enable free-text replies.');
    }

    this.polling = true;
    this.isPollingOwner = this.acquirePollLock();

    if (this.isPollingOwner) {
        console.log('[opencode-telegram-bot] Bot polling started (this instance owns the poll lock)');
      this.pollLoop();
    } else {
        console.log('[opencode-telegram-bot] Another instance is polling. This instance will only send notifications.');
    }
  }

  // Synchronous — safe to call from process.on("exit")
  stop(): void {
    this.polling = false;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }

    if (this.messageQueue.length > 0 && !this.isFlushing) {
      void this.flushBatchQueue(getConfig());
    }
    this.releasePollLock();
  }

  private acquirePollLock(): boolean {
    try {
      // O_WRONLY | O_CREAT | O_EXCL — atomic create-or-fail
      const fd = fs.openSync(LOCK_PATH, 'wx');
      // Write PID through the same fd to avoid race window
      const pidBuf = Buffer.from(String(process.pid));
      fs.writeSync(fd, pidBuf, 0, pidBuf.length, 0);
      this.lockFd = fd;
      return true;
    } catch {
      // File exists — reclaim if EITHER the recorded PID is dead (original
      // fast path, kept additive — audit round 1 HIGH finding: this was
      // wrongly dropped instead of kept alongside the new mtime check) OR
      // the heartbeat age (mtime) exceeds POLL_LOCK_STALE_MS. The mtime
      // check exists because every in-process TelegramBridge instance
      // shares the same host PID for the container's whole lifetime, so
      // PID-liveness alone can never observe "the owner died" for this
      // lock — but a genuinely dead PID (e.g. a crashed separate process)
      // should still be reclaimed immediately without waiting out the TTL.
      // Mirrors dedup.ts's tryReclaimStaleLock: the staleness probes
      // (fs.readFileSync/fs.statSync) run strictly before any destructive
      // unlink, and the unlink only fires when a probe itself reports
      // staleness — never reordered, never fired unconditionally.
      try {
        const content = fs.readFileSync(LOCK_PATH, 'utf-8').trim();
        const pid = parseInt(content, 10);
        const stat = fs.statSync(LOCK_PATH);
        const pidDead = pid !== 0 && !Number.isNaN(pid) && !isProcessRunning(pid);
        const mtimeStale = Date.now() - stat.mtimeMs > POLL_LOCK_STALE_MS;
        if (pidDead || mtimeStale) {
          // Stale lock — remove and retry once
          fs.unlinkSync(LOCK_PATH);
          try {
            const fd = fs.openSync(LOCK_PATH, 'wx');
            const pidBuf = Buffer.from(String(process.pid));
            fs.writeSync(fd, pidBuf, 0, pidBuf.length, 0);
            this.lockFd = fd;
            return true;
          } catch {
            // Another process grabbed the lock between unlink and open
          }
        }
      } catch {
        // Lock file disappeared or unreadable — another instance won
      }
      return false;
    }
  }

  private releasePollLock(): void {
    if (!this.isPollingOwner) return;
    
    try {
      if (this.lockFd !== null) {
        fs.closeSync(this.lockFd);
        this.lockFd = null;
      }
      fs.unlinkSync(LOCK_PATH);
    } catch {
      // Lock file may already be removed
    }
    this.isPollingOwner = false;
  }

  // Heartbeat: touches LOCK_PATH's mtime so a live owner's lock is never
  // falsely reclaimed by another instance racing acquirePollLock's
  // staleness check. mtime-only (fs.utimesSync) — lock file content stays
  // exactly the PID as plain text, no format change (plan README D5).
  private touchPollLock(): void {
    try {
      const now = new Date();
      fs.utimesSync(LOCK_PATH, now, now);
    } catch {
      // Lock file may have been removed already — nothing to heartbeat
    }
  }

  private async pollLoop(): Promise<void> {
    let backoff = INITIAL_BACKOFF_MS;
    
    while (this.polling) {
      // Heartbeat: pollLoop is only ever invoked by the instance that won
      // acquirePollLock (see start()) — touch the lock's mtime once per
      // loop iteration, unconditionally (success or error), so other
      // instances' staleness probes never mistake this live owner for a
      // dead one. Must sit here, before the try block, not only on the
      // success path — a live owner stuck in a run of consecutive failed
      // iterations must keep refreshing its heartbeat, or another
      // instance's staleness probe can legitimately reclaim its lock out
      // from under it (audit round 1, CRITICAL).
      this.touchPollLock();

      try {
        // D10 fail-closed gate: 'message' updates (the free-text answer
        // channel) are only requested from Telegram when an allowlist is
        // configured. Recomputed every iteration (not cached at start()) so
        // a config change mid-run is honored, matching every other
        // getConfig() read in this file.
        const allowedUpdates: string[] = ['callback_query'];
        if (getConfig().allowedUserId) {
          allowedUpdates.push('message');
        }

        const updates = await this.apiCall<TelegramUpdate[]>('getUpdates', {
          offset: this.pollOffset,
          timeout: 30,
          allowed_updates: allowedUpdates,
        });
        
        backoff = INITIAL_BACKOFF_MS;
        
        for (const update of updates) {
          this.pollOffset = update.update_id + 1;
          if (update.callback_query?.data) {
            await this.handleCallbackQuery(update);
          } else if (update.message) {
            await this.handleTextMessage(update);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('409') || msg.toLowerCase().includes('conflict')) {
          console.log('[opencode-telegram-bot] Another instance is polling (409 Conflict). Switching to send-only mode.');
          this.polling = false;
          this.releasePollLock();
          return;
        }
        console.error('[opencode-telegram-bot] Poll error:', msg);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  private async handleCallbackQuery(update: TelegramUpdate): Promise<void> {
    const cq = update.callback_query!;

    const allowedUserId = getConfig().allowedUserId;
    if (allowedUserId && (!cq.from || String(cq.from.id) !== allowedUserId)) {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'You are not authorized to respond to this request',
      });
      return;
    }

    const data = cq.data;
    
    if (!this.callbackHandler) {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'No handler available',
      });
      return;
    }

    // Parse short callback_data: "p:<key>:<response>" or "q:<key>:<action>"
    const parts = data.split(':');
    if (parts[0] === 'q') {
      await this.handleQuestionCallback(cq, parts);
      return;
    }

    if (parts[0] !== 'p' || parts.length < 3) {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'Invalid callback',
      });
      return;
    }

    const key = parseInt(parts[1], 10);
    const response = parts[2] as 'once' | 'always' | 'reject';
    
    if (response !== 'once' && response !== 'reject' && response !== 'always') {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'Invalid response',
      });
      return;
    }

    this.cleanupPendingPermissions();
    const pending = this.pendingPermissions.get(key);
    if (!pending) {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'Permission request expired',
      });
      return;
    }

    const { sessionID, permissionID } = pending;

    try {
      await this.callbackHandler(sessionID, permissionID, response);
      this.pendingPermissions.delete(key);

      const lang = getConfig().language;
      const label = response === 'once'
        ? t('button.allowed', lang)
        : response === 'always'
          ? t('button.always_allowed', lang)
          : t('button.rejected', lang);

      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: label,
      });

      if (cq.message) {
        try {
          const newText = `${cq.message.text || ''}\n\n→ ${label}`;
          await this.apiCall('editMessageText', {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: newText,
          });
        } catch {
          // editMessageText can fail on old/unchanged messages — non-critical
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: `Error: ${msg}`.slice(0, 200),
      });
    }
  }

  // Parses "q:<key>:<index|reject|custom>" callback_data. The `from.id`
  // allowlist check already ran in handleCallbackQuery before this method is
  // reached (D6 — reused unchanged for both p:/q: paths).
  private async handleQuestionCallback(cq: CallbackQuery, parts: string[]): Promise<void> {
    const key = parseInt(parts[1] ?? '', 10);
    const action = parts[2] ?? '';
    const lang = getConfig().language;

    this.cleanupPendingQuestions();
    const pending = this.pendingQuestions.get(key);
    if (!pending) {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: t('question.expired', lang),
      });
      return;
    }

    const optionIndex = Number(action);
    const isOptionIndex =
      action !== '' &&
      Number.isInteger(optionIndex) &&
      optionIndex >= 0 &&
      optionIndex < pending.options.length;

    if (isOptionIndex) {
      const label = pending.options[optionIndex]!.label;
      await this.resolveQuestionAction(cq, key, pending, { type: 'answer', answers: [[label]] }, label);
      return;
    }

    if (action === 'reject') {
      const skippedText = t('question.skipped', lang);
      await this.resolveQuestionAction(cq, key, pending, { type: 'reject' }, skippedText);
      return;
    }

    if (action === 'custom') {
      // E6 audit round 1 (MEDIUM/Sho, finding #11): unlike the option-select/
      // reject branches (which route through questionCallbackHandler inside
      // resolveQuestionAction), this branch never called questionCallbackHandler
      // at all — it only opens the force_reply prompt that a LATER
      // handleTextMessage correlation will eventually call it from. Without this
      // guard, a bridge with no questionCallbackHandler registered (e.g. only
      // onPermissionCallback was wired) would still ack 'OK' and open the
      // prompt — a false "success" that no answer could ever actually resolve.
      if (!this.questionCallbackHandler) {
        await this.apiCall('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'No handler available',
        });
        return;
      }

      // Neither calls questionCallbackHandler nor deletes the pending entry —
      // this is a UI-only trigger that opens a force_reply prompt; the entry
      // is mutated in place (forceReplyMessageID) so it stays discoverable
      // for E5's free-text correlation. The prompt send is the critical
      // action here (mirrors questionCallbackHandler in resolveQuestionAction)
      // so it runs before the success ack — a single answerCallbackQuery call
      // per path (success OR error), never both, matching Telegram's
      // answer-once semantics.
      try {
        const response = await this.apiCall<{ message_id: number }>('sendMessage', {
          chat_id: this.chatId,
          text: t('question.type_your_answer', lang).replace('N', escapeHtml(pending.header)),
          parse_mode: 'HTML',
          reply_markup: { force_reply: true, selective: true },
        });

        pending.forceReplyMessageID = response.message_id;

        await this.apiCall('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'OK',
        });
      } catch (err) {
        // E6 audit round 1 (MEDIUM/Sho, finding #9): a failure here is a
        // UI-only infra hiccup on the custom trigger, not a failure of the
        // sensitive questionCallbackHandler action itself — unlike D13's
        // unconditional delete for resolveQuestionAction, the entry is
        // retained so the sibling option/skip buttons on the same message
        // keep working.
        const msg = err instanceof Error ? err.message : 'Unknown error';
        await this.apiCall('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: `Error: ${msg}`.slice(0, 200),
        });
      }
      return;
    }

    await this.apiCall('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: 'Invalid response',
    });
  }

  // Shared by option-select and skip: calls questionCallbackHandler, then
  // either (success) deletes the entry, acks with ackText, and edits
  // cq.message to append "\n\n→ <ackText>" (Decision K5 — uses the incoming
  // update's message fields, not the stored optionsMessageID), or (error)
  // acks with the error text and unconditionally deletes the entry (D13 —
  // diverges on purpose from the permission path's retain-on-error
  // behavior above).
  private async resolveQuestionAction(
    cq: CallbackQuery,
    key: number,
    pending: PendingQuestion,
    action: { type: 'answer'; answers: string[][] } | { type: 'reject' },
    ackText: string
  ): Promise<void> {
    // Group 12/13 (E6 audit round 1 remediation, MEDIUM/Shin): mirrors the `custom`
    // branch's guard above — without this, `this.questionCallbackHandler?.(...)` is a
    // silent no-op when no handler is registered, and execution falls through to the
    // success path unconditionally (deletes the entry, acks with ackText as if the
    // never-invoked handler had actually succeeded). Shared by both option-select and
    // skip, so a single guard here covers both sub-paths.
    if (!this.questionCallbackHandler) {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'No handler available',
      });
      return;
    }

    try {
      await this.questionCallbackHandler(pending.sessionID, pending.requestID, action);
      this.pendingQuestions.delete(key);

      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: ackText,
      });

      if (cq.message) {
        try {
          const newText = `${cq.message.text || ''}\n\n→ ${ackText}`;
          await this.apiCall('editMessageText', {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: newText,
          });
        } catch {
          // editMessageText can fail on old/unchanged messages — non-critical
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      this.pendingQuestions.delete(key);
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: `Error: ${msg}`.slice(0, 200),
      });
    }
  }

  // Correlates a plain-text reply to the force_reply prompt back to a
  // pendingQuestions entry and resolves the question. Highest-risk surface
  // in this plan: the only path that accepts arbitrary user-supplied text.
  // Gate order below is a SECURITY property, not style — each gate MUST run
  // strictly before the next (see e5-text-message-correlation.md).
  private async handleTextMessage(update: TelegramUpdate): Promise<void> {
    const msg = update.message!;

    // Cheap shape check — non-text messages (stickers, photos, etc.) carry
    // nothing for this channel. Safe to run before the security gates below
    // since it inspects only the message's own shape, no sensitive routing.
    if (!msg.text) return;

    // [SECURITY GATE 1 — D10] from.id allowlist, runtime defense in depth.
    // pollLoop's allowed_updates gate already prevents 'message' updates
    // from reaching here at all when allowedUserId is unset, but this check
    // does not rely solely on that upstream gate. Silent return, ZERO
    // apiCall of any kind — no toast equivalent exists for plain-text
    // replies, and responding at all would reveal the bot is listening to
    // an unauthorized chat participant.
    const allowedUserId = getConfig().allowedUserId;
    if (allowedUserId && (!msg.from || String(msg.from.id) !== allowedUserId)) {
      return;
    }

    // [SECURITY GATE 2 — D15] chat.id defense in depth. Silent return, same
    // reasoning as gate 1 — does not assume gate 1 already narrowed the
    // chat (closes the cross-chat message_id collision case).
    if (msg.chat.id !== Number(this.chatId)) {
      return;
    }

    // [D3] correlation: only a reply to a force_reply message this bot
    // itself sent can resolve a question — no heuristic treats an arbitrary
    // text message as an answer just because exactly one question pending.
    const replyToID = msg.reply_to_message?.message_id;
    if (!replyToID) return;

    this.cleanupPendingQuestions();
    let key: number | undefined;
    let pending: PendingQuestion | undefined;
    for (const [k, p] of this.pendingQuestions.entries()) {
      if (p.forceReplyMessageID === replyToID) {
        key = k;
        pending = p;
        break;
      }
    }
    // [D14] "never existed", "not a force-reply message", and
    // "expired-then-swept" are unified here — silent return, no
    // question.expired toast (that only exists on the button path).
    if (key === undefined || !pending) return;

    const lang = getConfig().language;

    // [D7] length cap — the one non-silent gate: a message IS sent, but the
    // sensitive questionCallbackHandler action is never invoked. Entry is
    // retained (not deleted) so the user can retry with a shorter answer.
    const maxAnswerLength = getConfig().question.maxAnswerLength;
    if (msg.text.length > maxAnswerLength) {
      await this.apiCall('sendMessage', {
        chat_id: this.chatId,
        text: t('question.answer_too_long', lang).replace('N', String(maxAnswerLength)),
      });
      return;
    }

    const answers = pending.multiple
      ? msg.text.split(',').map((s) => s.trim()).filter(Boolean)
      : [msg.text.trim()];

    try {
      await this.questionCallbackHandler?.(pending.sessionID, pending.requestID, {
        type: 'answer',
        answers: [answers],
      });
      this.pendingQuestions.delete(key);

      // [D12, superseded by plan 177] confirm via a NEW sendMessage call —
      // Telegram's Bot API structurally rejects editMessageText on any
      // message originally sent with reply_markup: { force_reply: true }
      // ("Bad Request: message can't be edited", confirmed via live
      // reproduction). The original text is reconstructed (deterministic
      // from already-stored fields) rather than stored separately at
      // trigger time.
      const originalText = t('question.type_your_answer', lang).replace('N', pending.header);
      const summary = pending.multiple ? answers.join(', ') : answers[0];
      await this.apiCall('sendMessage', {
        chat_id: this.chatId,
        text: `${originalText}\n\n→ ${summary}`,
      });
    } catch (err) {
      // [D13] any HTTP error deletes the entry unconditionally — a failure
      // is never recoverable by retry regardless of which channel
      // triggered it, same treatment as the button path.
      const errMsg = err instanceof Error ? err.message : 'Unknown error';
      this.pendingQuestions.delete(key);
      // Plan 177 (K4): log before notifying the user so this failure class
      // is visible in container logs — IDs and error message only, never
      // the raw answer text (chat-content-leak risk on an already
      // authorized/correlated request; see plan 177's Notes for why this
      // catch block is exempt from the silent-branch no-logging precedent).
      console.error('[telegram] handleTextMessage: failed to resolve question', {
        sessionID: pending.sessionID,
        requestID: pending.requestID,
        error: errMsg,
      });
      await this.apiCall('sendMessage', {
        chat_id: this.chatId,
        text: `Error: ${errMsg}`.slice(0, 200),
      });
    }
  }

  async sendSessionIdle(
    sessionTitle: string, 
    sessionID: string, 
    summary?: SessionSummary, 
    diffs?: FileDiff[],
    waitingForUser?: boolean
  ): Promise<void> {
    const lang = getConfig().language;
    const titleKey = waitingForUser ? 'session.idle.waiting_for_input' : 'session.idle.title';
    const lines = [
      `<b>${t(titleKey, lang)}</b>`,
      `<code>${escapeHtml(sessionTitle || sessionID)}</code>`,
    ];

    if (summary && (summary.additions > 0 || summary.deletions > 0)) {
      lines.push(`<b>+${summary.additions}</b>/<b>-${summary.deletions}</b>`);
    }

    if (diffs && diffs.length > 0) {
      lines.push(`<b>${t('session.idle.files', lang)}</b>`);
      for (const diff of diffs) {
        lines.push(`• <code>${escapeHtml(diff.file)}</code>`);
      }
    }

    await this.sendMessage(lines.join('\n'));
  }

  async sendPermissionRequest(
    sessionID: string,
    sessionTitle: string,
    permissionID: string,
    permission: string,
    metadata: Record<string, unknown>
  ): Promise<void> {
    const config = getConfig();
    const lang = config.language;
    const lines = [
      `<b>${t('permission.title', lang)}</b>`,
      `<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`,
    ];

    lines.push(`<i>${t('permission.action', lang)}:</i>`);
    lines.push(`  ${escapeHtml(permission)}`);

    if (metadata['command']) {
      lines.push(`<i>${t('permission.command', lang)}:</i>`);
      lines.push(`  <code>${escapeHtml(String(metadata['command']))}</code>`);
    }
    if (metadata['path']) {
      lines.push(`<i>${t('permission.path', lang)}:</i>`);
      lines.push(`  <code>${escapeHtml(String(metadata['path']))}</code>`);
    }

    // [E1/plan 191] Only the poll-lock owner ever receives callback updates —
    // a non-owner instance sending an interactive keyboard would create a
    // button click no listener can ever resolve. Fall back to the existing
    // `permission.respond_in_app` copy instead of a new branch.
    if (config.polling.enabled && this.isPollingOwner) {
      this.cleanupPendingPermissions();
      const key = this.nextCallbackKey++;
      this.pendingPermissions.set(key, { sessionID, permissionID, createdAt: Date.now() });

      const keyboard: InlineKeyboardButton[][] = [
        [
          { text: t('permission.allow', lang), callback_data: `p:${key}:once` },
          { text: t('permission.always', lang), callback_data: `p:${key}:always` },
          { text: t('permission.reject', lang), callback_data: `p:${key}:reject` },
        ],
      ];

      await this.sendMessage(lines.join('\n'), keyboard, true);
    } else {
      lines.push('');
      lines.push(`<i>${t('permission.respond_in_app', lang)}</i>`);
      await this.sendMessage(lines.join('\n'), undefined, true);
    }
  }

  async sendQuestionRequest(
    sessionID: string,
    sessionTitle: string,
    requestID: string,
    questions: QuestionInfo[]
  ): Promise<void> {
    const config = getConfig();
    const lang = config.language;

    // Gate branch 1: >1 questions, polling disabled, or this instance isn't
    // the poll-lock owner — no interactive path is possible (no listener to
    // receive the button click), so fall back to the notify-only rendering
    // unconditionally. [E1/plan 191] `!this.isPollingOwner` added: only the
    // poll-lock owner ever receives callback updates.
    if (questions.length > 1 || !config.polling.enabled || !this.isPollingOwner) {
      const lines = this.buildQuestionFallbackLines(questions, sessionTitle);
      await this.sendMessage(lines.join('\n'), undefined, true);
      return;
    }

    const question = questions[0]!;
    const multiple = question.multiple === true;
    const custom = question.custom !== false;

    // Gate branch 2 (D9): a single question requesting multiple selections
    // from a closed set (`custom: false` rules out the free-text escape
    // hatch that would otherwise cover multi-select) — buttons only allow
    // one pick, so an interactive flow here would be a structural dead end.
    if (multiple && !custom) {
      const lines = this.buildQuestionFallbackLines(questions, sessionTitle);
      lines.push(`<i>${t('question.multiple_custom_unsupported', lang)}</i>`);
      await this.sendMessage(lines.join('\n'), undefined, true);
      return;
    }

    // Gate branch 3: interactive path.
    this.cleanupPendingQuestions();
    const key = this.nextCallbackKey++;

    const lines = [
      `<b>${t('session.waiting.title', lang)}</b>`,
      `<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`,
      `<i>${escapeHtml(question.header)}</i>`,
      `  ${escapeHtml(question.question)}`,
      ...this.formatQuestionOptionLines(question.options),
    ];

    if (multiple) {
      lines.push(`<i>${t('question.multiple_hint', lang)}</i>`);
    }

    const optionButtons: InlineKeyboardButton[] = question.options.map((option, index) => ({
      text: String(index + 1),
      callback_data: `q:${key}:${index}`,
    }));

    const keyboard: InlineKeyboardButton[][] = [
      ...chunkButtonsByWidth(optionButtons),
      [{ text: t('question.skip_button', lang), callback_data: `q:${key}:reject` }],
    ];

    if (custom && config.allowedUserId) {
      keyboard.push([{ text: t('question.custom_button', lang), callback_data: `q:${key}:custom` }]);
    }

    const response = await this.apiCall<{ message_id: number }>('sendMessage', {
      chat_id: this.chatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
    });

    this.pendingQuestions.set(key, {
      sessionID,
      requestID,
      header: question.header,
      options: question.options,
      multiple,
      custom,
      optionsMessageID: response.message_id,
      createdAt: Date.now(),
    });
  }

  // Shared by both notify-only fallback branches (gate branches 1 and 2) —
  // identical rendering to the pre-E3 sendQuestionNotification.
  private buildQuestionFallbackLines(questions: QuestionInfo[], sessionTitle: string): string[] {
    const lang = getConfig().language;
    const lines = [
      `<b>${t('session.waiting.title', lang)}</b>`,
      `<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`,
    ];

    for (const question of questions) {
      lines.push(`<i>${escapeHtml(question.header)}</i>`);
      lines.push(`  ${escapeHtml(question.question)}`);
      if (question.options.length > 0) {
        lines.push(...this.formatQuestionOptionLines(question.options));
      }
    }

    lines.push('');
    lines.push(`<i>${t('session.waiting.please_respond', lang)}</i>`);

    return lines;
  }

  // [E1/plan 190] Renders one 1-indexed "N. <label> — <description>" line per
  // option, escaping label/description independently (never concatenated
  // first) so HTML-significant characters in either field can't bleed across
  // the literal " — " separator or double-escape. Shared by both
  // sendQuestionRequest's interactive path and buildQuestionFallbackLines.
  private formatQuestionOptionLines(options: QuestionOption[]): string[] {
    return options.map(
      (option, index) => `${index + 1}. ${escapeHtml(option.label)} — ${escapeHtml(option.description)}`
    );
  }

  async sendTodosComplete(sessionTitle: string, todos: Array<{ content: string }>): Promise<void> {
    const lang = getConfig().language;
    const lines = [
      `<b>${t('todos.title', lang)}</b>`,
      `<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`,
    ];
    
    for (const todo of todos.slice(0, 10)) {
      lines.push(`  ✓ ${escapeHtml(todo.content)}`);
    }
    if (todos.length > 10) {
      lines.push(``);
      lines.push(`  <i>${t('todos.more', lang).replace('N', String(todos.length - 10))}</i>`);
    }

    await this.sendMessage(lines.join('\n'));
  }

  async sendSubtaskStarted(description: string, agent: string, prompt?: string, sessionTitle?: string): Promise<void> {
    const lang = getConfig().language;
    const lines = [
      `<b>${t('subtask.title', lang)}</b>`,
    ];

    if (sessionTitle) {
      lines.push(`<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`);
    }

    lines.push(
      `<i>${t('subtask.agent', lang)}:</i> <b>${escapeHtml(agent)}</b>`,
      `<i>${t('subtask.description', lang)}:</i>`,
      `  ${escapeHtml(description)}`,
    );

    if (prompt) {
      const truncated = prompt.length > 200 ? prompt.slice(0, 200) + '...' : prompt;
      lines.push(`<i>${t('subtask.prompt', lang)}:</i>`);
      lines.push(`  <code>${escapeHtml(truncated)}</code>`);
    }

    await this.sendMessage(lines.join('\n'));
  }

  async sendError(message: string, sessionTitle?: string): Promise<void> {
    const lang = getConfig().language;
    const lines = [
      `<b>${t('error.title', lang)}</b>`,
    ];
    
    if (sessionTitle) {
      lines.push(`<i>${t('session.idle.session', lang)}:</i> <code>${escapeHtml(sessionTitle)}</code>`);
    }
    lines.push(`<code>${escapeHtml(message)}</code>`);

    await this.sendMessage(lines.join('\n'));
  }

  private async sendMessage(text: string, inlineKeyboard?: InlineKeyboardButton[][], skipDedup?: boolean): Promise<void> {
    const config = getConfig();

    let processedText = config.message.compactWhitespace
      ? this.compactWhitespace(text)
      : text;

    processedText = this.truncateMessage(processedText, config.message.maxLength, config.message.truncateSuffix);

    if (!skipDedup && config.dedup.enabled) {
      try {
        const shouldSend = await checkAndStore(processedText, config.dedup.ttlMs);
        if (!shouldSend) {
          return;
        }
      } catch {
      }
    }

    const priority: 'high' | 'normal' = skipDedup ? 'high' : 'normal';

    if (config.batch.enabled && priority === 'normal') {
      this.messageQueue.push({ text: processedText, inlineKeyboard, priority });
      this.scheduleBatchFlush(config);
    } else {
      await this.sendWithRateLimit(processedText, inlineKeyboard, config);
    }
  }

  private compactWhitespace(text: string): string {
    const parts = text.split(/(<code>[\s\S]*?<\/code>)/g);

    return parts
      .map((part, index) => {
        if (index % 2 === 1) {
          return part;
        }

        return part
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n');
      })
      .join('')
      .trim();
  }

  private cleanupPendingPermissions(): void {
    const now = Date.now();
    for (const [key, pending] of this.pendingPermissions.entries()) {
      if (now - pending.createdAt > PENDING_PERMISSION_TTL_MS) {
        this.pendingPermissions.delete(key);
      }
    }
  }

  private cleanupPendingQuestions(): void {
    const now = Date.now();
    for (const [key, pending] of this.pendingQuestions.entries()) {
      if (now - pending.createdAt > PENDING_QUESTION_TTL_MS) {
        this.pendingQuestions.delete(key);
      }
    }
  }

  private truncateMessage(text: string, maxLength: number, suffix: string): string {
    if (text.length <= maxLength) return text;

    if (maxLength <= 0) return '';
    if (suffix.length >= maxLength) return suffix.slice(0, maxLength);

    return text.slice(0, maxLength - suffix.length) + suffix;
  }

  private scheduleBatchFlush(config: ReturnType<typeof getConfig>): void {
    if (this.batchTimer) return;
    
    if (this.messageQueue.length >= config.batch.maxBatchSize) {
      this.flushBatchQueue(config);
      return;
    }

    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      this.flushBatchQueue(getConfig());
    }, config.batch.intervalMs);
  }

  private async flushBatchQueue(config: ReturnType<typeof getConfig>): Promise<void> {
    if (this.isFlushing || this.messageQueue.length === 0) return;
    
    this.isFlushing = true;
    
    try {
      const batch = this.messageQueue.splice(0, config.batch.maxBatchSize);
      
      if (batch.length === 1) {
        const msg = batch[0];
        await this.sendWithRateLimit(msg.text, msg.inlineKeyboard, config);
      } else {
        const combinedText = batch.map((m, i) => `━━━ [${i + 1}] ━━━\n${m.text}`).join('\n\n');
        const truncated = this.truncateMessage(combinedText, config.message.maxLength, config.message.truncateSuffix);
        await this.sendWithRateLimit(truncated, undefined, config);
      }
    } finally {
      this.isFlushing = false;
      
      if (this.messageQueue.length > 0) {
        this.scheduleBatchFlush(config);
      }
    }
  }

  private async sendWithRateLimit(
    text: string, 
    inlineKeyboard: InlineKeyboardButton[][] | undefined, 
    config: ReturnType<typeof getConfig>
  ): Promise<void> {
    const task = async () => {
      if (config.rateLimit.enabled) {
        const now = Date.now();
        const elapsed = now - this.lastSendTime;
        const minInterval = config.rateLimit.minIntervalMs;

        if (elapsed < minInterval) {
          await sleep(minInterval - elapsed);
        }
        this.lastSendTime = Date.now();
      }

      try {
        await this.apiCall('sendMessage', {
          chat_id: this.chatId,
          text,
          parse_mode: 'HTML',
          ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
        });
      } catch (err) {
        console.error('[opencode-telegram-bot] Failed to send message:', err instanceof Error ? err.message : err);
      }
    };

    const next = this.sendChain.then(task, task);
    this.sendChain = next.catch(() => {});
    await next;
  }

  private apiCall<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: (value: T) => void, value: T) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      const body = JSON.stringify(payload);
      const req = https.request(
        {
          hostname: 'api.telegram.org',
          path: `/bot${this.botToken}/${method}`,
          method: 'POST',
          family: 4,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: method === 'getUpdates' ? 35000 : 10000,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              if (parsed.ok) {
                settle(resolve, parsed.result);
              } else {
                reject(new Error(`Telegram API error: ${parsed.description || 'unknown'}`));
              }
            } catch {
              reject(new Error(`Invalid JSON response: ${data.slice(0, 100)}`));
            }
          });
        }
      );

      req.on('error', (err) => reject(err));
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Request timeout for ${method}`));
      });

      req.write(body);
      req.end();
    });
  }
}

// Utility functions
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Groups option buttons 2-3 per row depending on label width, matching the
// visual density used for sendPermissionRequest's fixed 3-button row.
function chunkButtonsByWidth(
  buttons: InlineKeyboardButton[],
  maxPerRow = 3,
  maxRowChars = 30
): InlineKeyboardButton[][] {
  const rows: InlineKeyboardButton[][] = [];
  let currentRow: InlineKeyboardButton[] = [];
  let currentLen = 0;

  for (const button of buttons) {
    const len = button.text.length;
    if (currentRow.length > 0 && (currentRow.length >= maxPerRow || currentLen + len > maxRowChars)) {
      rows.push(currentRow);
      currentRow = [];
      currentLen = 0;
    }
    currentRow.push(button);
    currentLen += len;
  }

  if (currentRow.length > 0) {
    rows.push(currentRow);
  }

  return rows;
}

