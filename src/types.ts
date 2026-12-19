import { z } from 'zod';

/** What every platform adapter converts its webhooks into. */
const base = {
  platform: z.string().min(1),
  platformEventId: z.string().min(1),
  accountId: z.string().min(1),
  fromUserId: z.string().min(1),
  fromUsername: z.string().optional(),
  text: z.string(),
  /** True when the customer's own account (or this system) wrote it. */
  isEcho: z.boolean().default(false),
};

export const InboundEventSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('comment'), postId: z.string().min(1), commentId: z.string().min(1) }),
  z.object({ ...base, type: z.literal('message') }),
]);
export type InboundEvent = z.infer<typeof InboundEventSchema>;
export type CommentEvent = Extract<InboundEvent, { type: 'comment' }>;
export type MessageEvent = Extract<InboundEvent, { type: 'message' }>;

export type ExecutionStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'expired' | 'cancelled';

export interface ExecutionContext {
  platform: string;
  platformUserId: string;
  postId: string;
  commentId: string;
  /** False until the commenter sends a DM; the first DM is tied to the comment. */
  userReplied: boolean;
  /** Replies rejected by the wait step the execution is currently on. */
  waitAttempts: number;
  /** Values collected by wait steps, keyed by `saveAs`. */
  vars: Record<string, string>;
}

export interface ExecutionRow {
  id: string;
  automation_id: string;
  automation_version_id: string;
  account_id: string;
  contact_id: string;
  status: ExecutionStatus;
  step_index: number;
  context: ExecutionContext;
}

export interface OutboundActionRow {
  seq: string;
  execution_id: string;
  account_id: string;
  step_index: number;
  type: 'reply_to_comment' | 'send_dm';
  payload: { text: string; commentId?: string; toUserId?: string; inReplyToCommentId?: string };
  idempotency_key: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
  attempts: number;
}
