import type { Hooks } from '@opencode-ai/plugin';
import { TelegramBridge } from './telegram.js';
import { EventRouter } from './router.js';
import { replyQuestion, rejectQuestion } from './question-client.js';

interface PluginContext {
  client: {
    postSessionIdPermissionsPermissionId: (params: {
      path: { id: string; permissionID: string };
      query: { directory: string };
      body: { response: string };
    }) => Promise<void>;
  };
  directory: string;
}

// Checked against the real SDK's Hooks shape (event/dispose) rather than an
// independently hand-rolled interface, so this stays in sync with
// @opencode-ai/plugin's actual contract.
type PluginResult = Pick<Hooks, 'event' | 'dispose'>;

const OpencodeTelegram = async (ctx: PluginContext): Promise<PluginResult> => {
  const botToken = process.env['OPENCODE_TELEGRAM_BOT_TOKEN'];
  const chatId = process.env['OPENCODE_TELEGRAM_CHAT_ID'];

  if (!botToken || !chatId) {
    console.warn(
        '[opencode-telegram-bot] Missing OPENCODE_TELEGRAM_BOT_TOKEN or OPENCODE_TELEGRAM_CHAT_ID environment variables. Plugin disabled.'
    );
    return {};
  }

  const telegram = new TelegramBridge({ botToken, chatId });
  const router = new EventRouter(telegram);

  telegram.onPermissionCallback(async (sessionID, permissionID, response) => {
    try {
      await ctx.client.postSessionIdPermissionsPermissionId({
        path: { id: sessionID, permissionID },
        query: { directory: ctx.directory },
        body: { response },
      });
    } catch (err) {
      console.error(
      '[opencode-telegram-bot] Failed to reply to permission:',
        err instanceof Error ? err.message : err
      );
    }
  });

  telegram.onQuestionCallback(async (_sessionID, requestID, action) => {
    try {
      if (action.type === 'answer') {
        await replyQuestion(ctx.client, {
          requestID,
          answers: action.answers,
          directory: ctx.directory,
        });
      } else {
        await rejectQuestion(ctx.client, { requestID, directory: ctx.directory });
      }
    } catch (err) {
      console.error(
        '[opencode-telegram-bot] Failed to reply to question:',
        err instanceof Error ? err.message : err
      );
      // Unlike onPermissionCallback above (which swallows), this error must
      // propagate to telegram.ts's handleQuestionCallback so D13's
      // unconditional delete-on-error path actually fires.
      throw err;
    }
  });

  await telegram.start();

  return {
    async event({ event }) {
      // Fire-and-forget: don't block the host's event pipeline
      router.handleEvent(event).catch((err) => {
        console.error(
          '[opencode-telegram-bot] Event handler error:',
          err instanceof Error ? err.message : err
        );
      });
    },
    // telegram.stop() is synchronous; wrapped here to satisfy Hooks'
    // `dispose?: () => Promise<void>` signature. Releases this instance's
    // poll lock (if held) via TelegramBridge#stop -> #releasePollLock, which
    // already no-ops safely when this instance isn't the current owner.
    async dispose() {
      telegram.stop();
    },
  };
};

export default OpencodeTelegram;
