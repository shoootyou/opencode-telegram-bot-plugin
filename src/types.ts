// Telegram API Types
export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    data: string;
    from?: { id: number };
    message?: {
      chat: { id: number };
      message_id: number;
      text?: string;
    };
  };
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
    from?: { id: number };
    reply_to_message?: { message_id: number };
  };
}

export interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

// Permission callback handler
export type PermissionCallbackHandler = (
  sessionID: string,
  permissionID: string,
  response: 'once' | 'always' | 'reject'
) => Promise<void>;

// Question callback handler
export type QuestionCallbackHandler = (
  sessionID: string,
  requestID: string,
  action:
    | { type: 'answer'; answers: string[][] }
    | { type: 'reject' },
) => Promise<void>;

// Session state tracking
export interface SessionState {
  status: 'busy' | 'idle' | 'retry';
  lastBusyAt?: number;
  lastSeenAt: number;
}

// Session summary data
export interface FileDiff {
  file: string;
  before: string;
  after: string;
  additions: number;
  deletions: number;
}

export interface SessionSummary {
  additions: number;
  deletions: number;
  files: number;
  diffs?: FileDiff[];
}

// OpenCode Event Types
export interface OpenCodeEvent {
  type: string;
  properties: Record<string, unknown>;
}

export interface SessionStatusEvent extends OpenCodeEvent {
  type: 'session.status';
  properties: {
    sessionID: string;
    status: { type: 'busy' | 'idle' | 'retry' };
  };
}

export interface SessionIdleEvent extends OpenCodeEvent {
  type: 'session.idle';
  properties: {
    sessionID: string;
  };
}

export interface PermissionAskedEvent extends OpenCodeEvent {
  type: 'permission.asked';
  properties: {
    sessionID: string;
    id: string;
    permission: string;
    metadata: Record<string, unknown>;
  };
}

export interface TodoUpdatedEvent extends OpenCodeEvent {
  type: 'todo.updated';
  properties: {
    sessionID: string;
    todos: Array<{
      content: string;
      status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
    }>;
  };
}

export interface MessagePartUpdatedEvent extends OpenCodeEvent {
  type: 'message.part.updated';
  properties: {
    part: {
      type: string;
      description?: string;
      agent?: string;
      prompt?: string;
    };
  };
}

export interface SessionUpdatedEvent extends OpenCodeEvent {
  type: 'session.updated';
  properties: {
    info: {
      id: string;
      title?: string;
    };
  };
}

export interface SessionCreatedEvent extends OpenCodeEvent {
  type: 'session.created';
  properties: {
    info: {
      id: string;
      title?: string;
    };
  };
}

export interface SessionErrorEvent extends OpenCodeEvent {
  type: 'session.error';
  properties: {
    sessionID: string;
    error?: {
      data?: {
        message?: string;
      };
    };
  };
}

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionInfo {
  question: string;
  header: string;
  options: QuestionOption[];
  multiple?: boolean;
  custom?: boolean;
}

export interface QuestionAskedEvent extends OpenCodeEvent {
  type: 'question.asked';
  properties: {
    id: string;
    sessionID: string;
    questions: QuestionInfo[];
    tool?: { messageID: string; callID: string };
  };
}
