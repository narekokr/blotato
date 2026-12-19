import { withTx } from './db';
import type { Deps } from './deps';
import { failExecution } from './engine';
import { PermanentPlatformError, TransientPlatformError, type PlatformClient } from './platform';
import type { OutboundActionRow } from './types';

export interface SenderOptions {
  maxAttempts: number;
  /** How long a claimed action is reserved for the worker that claimed it. */
  leaseMs: number;
  backoffMs: (attempt: number) => number;
}

export const defaultSenderOptions: SenderOptions = {
  maxAttempts: 6,
  leaseMs: 60_000,
  // 2s, 4s, 8s ... capped at 5 minutes, with jitter so retries do not synchronise.
  backoffMs: (attempt) => Math.min(300_000, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2),
};

/**
 * Claims the next action of this execution, in order. Returns null if the
 * oldest open action is not due yet or is being sent by another worker; later
 * actions are never taken ahead of it, which keeps messages in sequence.
 */
async function claimNext(deps: Deps, executionId: string, leaseMs: number): Promise<OutboundActionRow | null> {
  return withTx(deps.pool, async (tx) => {
    const { rows } = await tx.query<OutboundActionRow & { due: boolean; lease_expired: boolean }>(
      `SELECT *, next_attempt_at <= now() AS due, COALESCE(locked_until < now(), true) AS lease_expired
         FROM outbound_actions
        WHERE execution_id = $1 AND status IN ('pending', 'sending')
        ORDER BY seq
        LIMIT 1
        FOR UPDATE`,
      [executionId],
    );
    const head = rows[0];
    if (!head) return null;
    if (head.status === 'pending' && !head.due) return null;
    // 'sending' with a live lease: another worker has it. With an expired lease:
    // that worker died without recording an outcome, so the action is sent again.
    if (head.status === 'sending' && !head.lease_expired) return null;

    const claimed = await tx.query<OutboundActionRow>(
      `UPDATE outbound_actions
          SET status = 'sending', attempts = attempts + 1,
              locked_until = now() + make_interval(secs => $2::float8 / 1000)
        WHERE seq = $1
        RETURNING *`,
      [head.seq, leaseMs],
    );
    return claimed.rows[0]!;
  });
}

function deliver(platform: PlatformClient, action: OutboundActionRow) {
  const { payload } = action;
  const common = { accountId: action.account_id, text: payload.text, idempotencyKey: action.idempotency_key };
  return action.type === 'reply_to_comment'
    ? platform.replyToComment({ ...common, commentId: payload.commentId! })
    : platform.sendDm({ ...common, toUserId: payload.toUserId!, inReplyToCommentId: payload.inReplyToCommentId });
}

/**
 * Delivers an execution's pending messages. The platform call happens outside
 * any transaction, so a crash between "platform accepted it" and "we recorded
 * it" leads to a resend once the lease expires: at-least-once delivery.
 */
export async function drainExecution(
  deps: Deps,
  executionId: string,
  options: SenderOptions = defaultSenderOptions,
): Promise<void> {
  for (;;) {
    const action = await claimNext(deps, executionId, options.leaseMs);
    if (!action) return;

    let failure: unknown;
    try {
      const { platformMessageId } = await deliver(deps.platform, action);
      await withTx(deps.pool, async (tx) => {
        await tx.query(
          `UPDATE outbound_actions
              SET status = 'sent', platform_message_id = $2, sent_at = now(), locked_until = NULL
            WHERE seq = $1`,
          [action.seq, platformMessageId],
        );
        await tx.query(
          `INSERT INTO execution_steps (execution_id, step_index, outcome, detail) VALUES ($1, $2, 'sent', $3)`,
          [executionId, action.step_index, { type: action.type, platformMessageId }],
        );
      });
      continue;
    } catch (err) {
      failure = err;
    }

    const message = failure instanceof Error ? failure.message : String(failure);
    const permanent = failure instanceof PermanentPlatformError || action.attempts >= options.maxAttempts;

    if (permanent) {
      await withTx(deps.pool, async (tx) => {
        // Lock order is always execution, then actions.
        await tx.query('SELECT id FROM executions WHERE id = $1 FOR UPDATE', [executionId]);
        await tx.query(
          `UPDATE outbound_actions SET status = 'failed', last_error = $2, locked_until = NULL WHERE seq = $1`,
          [action.seq, message],
        );
        await failExecution(tx, executionId, action.step_index, `Could not deliver message: ${message}`);
      });
      return;
    }

    // Transient: put it back with a due time. The retry schedule lives in
    // Postgres; the delayed job only makes the retry prompt.
    const retryAfter = failure instanceof TransientPlatformError ? failure.retryAfterMs : undefined;
    const delayMs = Math.round(retryAfter ?? options.backoffMs(action.attempts));
    await deps.pool.query(
      `UPDATE outbound_actions
          SET status = 'pending', last_error = $2, locked_until = NULL,
              next_attempt_at = now() + make_interval(secs => $3::float8 / 1000)
        WHERE seq = $1`,
      [action.seq, message, delayMs],
    );
    await deps.jobs.enqueueOutbox(executionId, delayMs);
    return;
  }
}
