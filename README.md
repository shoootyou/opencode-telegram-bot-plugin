# opencode-telegram-bot-plugin

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[OpenCode](https://opencode.ai) plugin that sends smart Telegram notifications — only what matters, beautifully formatted.

> **This is [shoootyou](https://github.com/shoootyou)'s fork** of
> [jshsakura/opencode-telegram-bot-plugin](https://github.com/jshsakura/opencode-telegram-bot-plugin),
> carrying a set of features not present upstream — bidirectional question
> answering from Telegram and session-title context on every notification.
> It is **not published to npm**; install it from source (below).

## Features

- 🔔 **Permission request handling** with inline buttons (Allow / Always / Reject)
- ❓ **Bidirectional question answering** — reply to `question.asked` prompts directly from
  Telegram, via option buttons or free-form text, not just a passive notification
- ✨ **Smart idle notifications** — shows whether the session completed or is waiting for your input
- 🏷️ **Session title on every notification** — idle, permission, question, error, todo, and
  subtask messages all show which session they belong to, so parallel OpenCode sessions don't
  get mixed up
- 📊 **Session summary** with file change stats and expandable file list
- 📋 **Todo completion summaries**
- ❌ **Error notifications** — filtered to only show real errors (not aborts or subagent noise)
- 🤫 **Subagent noise filtering** — background/unnamed sessions are silently ignored
- 🌐 **Multi-language support** (Korean, English)
- 🔁 **Duplicate notification prevention** with configurable TTL
- ⚡ **409 Conflict safe** — multiple OpenCode instances don't fight over polling

## Installation

This fork is not published to npm — install it from source.

### 1. Clone the fork

```bash
git clone https://github.com/shoootyou/opencode-telegram-bot-plugin.git
cd opencode-telegram-bot-plugin
```

### 2. Check out the branch with all the work

None of the fork's feature branches are merged to `main` yet. Each branch below is based on
the one before it, so check out the **last** one in the chain to get everything:

```text
fork/opencode-permission-fixes
  → fork/telegram-question-reply
    → fork/telegram-question-reply-fix
      → fork/telegram-session-title-notifications   ← check out this one
```

```bash
git checkout fork/telegram-session-title-notifications
```

### 3. Install and build

```bash
npm install && npm run build
```

### 4. Point your workspace's `opencode.json` at the clone

The plugin spec must be a `file://` URL pointing at the **cloned directory** (not directly at
`dist/index.js`) — OpenCode resolves the entrypoint via that directory's `package.json#main`:

```json
{
  "plugin": [
    "file:///absolute/path/to/opencode-telegram-bot-plugin"
  ]
}
```

### 5. Restart OpenCode

Rebuilding (`npm run build`) is **not** enough to pick up a new build — the OpenCode process
that loaded the plugin must be restarted (recreated, not just recompiled against) for the
change to take effect.

## Update

Pull the latest commits on the branch above, rebuild, and restart:

```bash
git pull
npm install && npm run build
```

Then restart OpenCode (see step 5 above).

## Setup

### 1. Create a Telegram Bot

1. Message [@BotFather](https://t.me/BotFather) on Telegram
2. Send `/newbot` and follow the instructions
3. Copy the **bot token**

### 2. Get Your Chat ID

1. Send any message to your bot
2. Open: `https://api.telegram.org/bot<TOKEN>/getUpdates`
3. Find `"chat":{"id":123456789}` — that's your chat ID

### 3. Set Environment Variables

```bash
export OPENCODE_TELEGRAM_BOT_TOKEN="your-bot-token"
export OPENCODE_TELEGRAM_CHAT_ID="your-chat-id"
```

> **Note:** This plugin uses the `OPENCODE_TELEGRAM_` prefix to avoid conflicts with other Telegram plugins (e.g. Claude Code's `TELEGRAM_BOT_TOKEN`).

### 4. Add the plugin to your OpenCode config and restart

With the bot token and chat ID set, follow **Installation** steps 4-5 above: point your
workspace's `opencode.json` at the cloned directory via `file://`, then restart OpenCode.

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `OPENCODE_TELEGRAM_BOT_TOKEN` | Your Telegram bot token (required) | - |
| `OPENCODE_TELEGRAM_CHAT_ID` | Your Telegram chat ID (required) | - |
| `OPENCODE_TELEGRAM_LANGUAGE` | Language for notifications (`ko` or `en`) | `ko` |
| `OPENCODE_TELEGRAM_NOTIFY_SESSION` | Session idle notifications | `true` |
| `OPENCODE_TELEGRAM_NOTIFY_PERMISSION` | Permission request notifications | `true` |
| `OPENCODE_TELEGRAM_NOTIFY_QUESTION` | Notification when OpenCode asks a question (`question.asked`). With polling + `OPENCODE_TELEGRAM_ALLOWED_USER_ID` set, this is answerable from Telegram — see [Answering Questions from Telegram](#answering-questions-from-telegram) | `true` |
| `OPENCODE_TELEGRAM_QUESTION_MAX_ANSWER_LENGTH` | Max character length for a free-text question answer typed in Telegram | `2000` |
| `OPENCODE_TELEGRAM_NOTIFY_TODO` | Todo completion notifications | `false` |
| `OPENCODE_TELEGRAM_NOTIFY_SUBTASK` | Subtask start notifications | `false` |
| `OPENCODE_TELEGRAM_NOTIFY_ERROR` | Error notifications | `true` |
| `OPENCODE_TELEGRAM_NOTIFY_FILE_LIST` | Expandable file list in session summary | `false` |
| `OPENCODE_TELEGRAM_IDLE_MIN_BUSY_MS` | Minimum busy time (ms) before an idle notification is sent | `60000` (1 min) |
| `OPENCODE_TELEGRAM_DEDUP_ENABLED` | Enable duplicate notification filtering | `true` |
| `OPENCODE_TELEGRAM_DEDUP_TTL_MS` | Deduplication TTL in milliseconds | `300000` (5 min) |
| `OPENCODE_TELEGRAM_RATE_LIMIT_ENABLED` | Enable minimum-interval rate limiting between notifications | `true` |
| `OPENCODE_TELEGRAM_RATE_LIMIT_INTERVAL_MS` | Minimum interval (ms) between notifications | `5000` |
| `OPENCODE_TELEGRAM_MESSAGE_MAX_LENGTH` | Max message length before truncation | `900` |
| `OPENCODE_TELEGRAM_MESSAGE_TRUNCATE_SUFFIX` | Suffix appended to truncated messages | `...` |
| `OPENCODE_TELEGRAM_MESSAGE_COMPACT_WHITESPACE` | Collapse repeated whitespace in messages | `true` |
| `OPENCODE_TELEGRAM_BATCH_ENABLED` | Batch notifications within an interval instead of sending individually | `true` |
| `OPENCODE_TELEGRAM_BATCH_INTERVAL_MS` | Batching window in milliseconds | `5000` |
| `OPENCODE_TELEGRAM_BATCH_MAX_SIZE` | Max notifications per batch | `10` |
| `OPENCODE_TELEGRAM_POLLING_ENABLED` | Poll Telegram for callback responses (button taps and question replies) | `false` |
| `OPENCODE_TELEGRAM_ALLOWED_USER_ID` | Telegram user ID allowed to respond to permission/question buttons and free-text question answers | - (unset = fail-open for buttons; free-text question answers fully disabled) |

> **`OPENCODE_TELEGRAM_POLLING_ENABLED` must be `true` for inline buttons to work.** Without
> polling enabled, the plugin only *sends* notifications — it never polls Telegram for callback
> responses, so tapping Allow / Always / Reject on a permission request does nothing.
>
> ```bash
> export OPENCODE_TELEGRAM_POLLING_ENABLED="true"
> ```

> **⚠️ `OPENCODE_TELEGRAM_ALLOWED_USER_ID` — set this or anyone in the chat can approve/reject
> your permission requests, or answer your questions.** This allowlists a single numeric
> Telegram user ID for callback responses (button taps) on both permission and question
> messages. If it is left unset, the plugin fails open: **any** user with access to the target
> chat can tap Allow / Always / Reject, or tap a question's answer buttons, not just you.
>
> The **free-text question-reply channel** (typing a custom answer instead of tapping a
> button — see [Answering Questions from Telegram](#answering-questions-from-telegram)) is
> **fail-closed** instead: it is fully disabled, and the "✍️ Type your own answer" button
> doesn't even appear, until `OPENCODE_TELEGRAM_ALLOWED_USER_ID` is set. Option buttons still
> work without it.
>
> To get your own numeric Telegram user ID, message [@userinfobot](https://t.me/userinfobot) on
> Telegram — it replies with your `Id`.
>
> ```bash
> export OPENCODE_TELEGRAM_ALLOWED_USER_ID="your-numeric-user-id"
> ```

## Answering Questions from Telegram

When OpenCode fires a `question.asked` event (e.g. an agent's `ask` tool call), this fork can
turn the Telegram notification into an interactive prompt instead of a passive heads-up —
**requires `OPENCODE_TELEGRAM_POLLING_ENABLED=true`.**

### Option buttons

Each answer choice for the question renders as an inline button. Tapping one submits that
choice back to OpenCode and the original Telegram message is edited to show your selection.
A "✖ Skip" button is always included to reject the question.

### Free-text answers

If the question allows custom answers (`custom: true`, the default) **and**
`OPENCODE_TELEGRAM_ALLOWED_USER_ID` is set, a "✍️ Type your own answer" button also appears.
Tapping it opens a Telegram `force_reply` prompt — reply to that prompt with your answer text
and it is correlated back to the pending question via Telegram's `reply_to_message.message_id`
and submitted to OpenCode.

- Without `OPENCODE_TELEGRAM_ALLOWED_USER_ID` set, this channel is **fail-closed**: the button
  doesn't appear at all, and any stray text reply is silently ignored. Option buttons and Skip
  still work.
- Answer length is capped by `OPENCODE_TELEGRAM_QUESTION_MAX_ANSWER_LENGTH` (default `2000`
  characters). Answers over the limit are rejected with an in-chat error and the prompt stays
  open for retry.
- Telegram's Bot API does not allow editing a message that was sent with
  `reply_markup: { force_reply: true }` (`Bad Request: message can't be edited`). Because of
  this API limitation, confirmation for a free-text answer is sent as a **new** message rather
  than an edit of the original prompt — unlike the option-button path, which edits the original
  message in place.

### Not supported: closed multi-select without free text

A question with `multiple: true` and `custom: false` — pick several options from a closed
set, no free text allowed — has no interactive path in this MVP (buttons only support single
selection, and the free-text escape hatch is explicitly disabled for this question). It falls
back to a plain notification asking you to respond in the OpenCode app directly.

### When it falls back to notify-only

The interactive flow is skipped (falling back to a plain notification) when:

- `OPENCODE_TELEGRAM_POLLING_ENABLED` is not `true` (no listener to receive button taps)
- More than one question is asked at once (`questions.length > 1`)
- The single question is `multiple: true` + `custom: false` (see above)

## Session Context in Notifications

If you run several OpenCode sessions in parallel, every notification type — idle, permission,
question, error, todo completion, and subtask start — includes the **session title** (the
title OpenCode auto-generates from the conversation), not just generic content. This makes it
possible to tell which session a Telegram message is about at a glance.

Until a session's title has been received and cached (e.g. right after the plugin starts, or
before OpenCode has generated one yet), notifications fall back to showing the raw session ID
instead.

## Noise Filtering

The plugin automatically suppresses notifications from:

- **Subagents** — sessions with titles like `(@explore subagent)`, `(@oracle subagent)` etc.
- **Unnamed background sessions** — sessions where the title is just a raw session ID (`ses_xxxx`)
- **Generic errors** — `The operation was aborted.` and `Model not found:` errors are silently dropped
- **Todo completions** from subagent/background sessions are also suppressed
- **Subtask notifications** from subagent sessions or with subagent-style agent names are also suppressed

This keeps your Telegram clean when using multi-agent workflows like **Oh My OpenCode**.

## Idle Notification Debounce

Idle notifications are delayed **15 seconds** before being sent. If the session goes busy again within that window (e.g. due to `system-reminder` injections), the notification is cancelled.

This prevents rapid idle→busy→idle cycles from spamming your Telegram.

## Smart Wait Detection

When a session goes idle, the plugin checks if there are unfinished todos:

- **Unfinished todos remaining** → `⏳ 사용자 입력을 기다리고 있습니다` — you need to act
- **All todos done** → `✨ 작업 완료 및 사용자 대기` — clean completion

No extra LLM calls or API requests — uses already-received todo event data.

## Notification Filtering

Control which notifications you receive:

```bash
export OPENCODE_TELEGRAM_NOTIFY_SESSION="false"     # Disable session idle
export OPENCODE_TELEGRAM_NOTIFY_FILE_LIST="false"   # Disable file list
export OPENCODE_TELEGRAM_NOTIFY_QUESTION="false"    # Disable question notifications (and answering)
export OPENCODE_TELEGRAM_NOTIFY_TODO="false"        # Disable todo summaries
export OPENCODE_TELEGRAM_NOTIFY_SUBTASK="false"     # Disable subtask notifications
export OPENCODE_TELEGRAM_NOTIFY_ERROR="false"       # Disable errors (not recommended)
```

Permission notifications cannot be disabled as they require your response.

## Deduplication

Prevents duplicate notifications within a time window:

```bash
export OPENCODE_TELEGRAM_DEDUP_ENABLED="true"
export OPENCODE_TELEGRAM_DEDUP_TTL_MS="600000"   # 10 minutes
```

## Accepted Risks

- **Unredacted command/path text in approval messages.** Permission request messages include the
  literal shell command or file path being requested (HTML-escaped, but not redacted), sent to
  Telegram's servers as part of the message. This is an accepted risk for **1:1 DM use** — it is
  **not recommended** to point this plugin's chat ID at a group chat, since anyone in that group
  would see the unredacted command/path text.

## Notification Reference

| Event | Notification |
|-------|-------------|
| Task completes (waiting for input) | ⏳ Waiting for user input |
| Task completes (all done) | ✨ Task completed |
| Permission needed | 🔔 Permission Request (with buttons) |
| Question asked (`question.asked`) | ⏳ Waiting for Your Input (with answer buttons — see [Answering Questions from Telegram](#answering-questions-from-telegram)) |
| All todos done | 📋 All Tasks Complete |
| Error occurred | ❌ Error (real errors only) |

## License

MIT
