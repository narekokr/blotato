import type { Tx } from './db';
import {
  renderTemplate,
  validateReply,
  type ActionStep,
  type AutomationDefinition,
} from './definition';
import type { ExecutionContext, ExecutionRow, ExecutionStatus } from './types';

/**
 * The only module that changes execution state. Every function takes a
 * transaction in which the caller already holds the row lock on the execution
 * (it either just inserted the row or selected it FOR UPDATE).
 */

async function logStep(tx: Tx, executionId: string, stepIndex: number, outcome: string, detail: object = {}) {
  await tx.query(
    'INSERT INTO execution_steps (execution_id, step_index, outcome, detail) VALUES ($1, $2, $3, $4)',
    [executionId, stepIndex, outcome, detail],
  );
}

/** Writes one outgoing message to the outbox. The key makes a re-run a no-op. */
async function enqueueAction(
  tx: Tx,
  exec: ExecutionRow,
  stepIndex: number,
  attempt: string,
  type: ActionStep['type'],
  text: string,
) {
  const ctx = exec.context;
  const payload =
    type === 'reply_to_comment'
      ? { commentId: ctx.commentId, text }
      : {
          toUserId: ctx.platformUserId,
          text,
          // Until the user writes back, a DM is only allowed as a reply to their comment.
          ...(ctx.userReplied ? {} : { inReplyToCommentId: ctx.commentId }),
        };
  await tx.query(
    `INSERT INTO outbound_actions (execution_id, account_id, step_index, type, payload, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [exec.id, exec.account_id, stepIndex, type, payload, `${exec.id}/${stepIndex}/${attempt}`],
  );
  await logStep(tx, exec.id, stepIndex, 'enqueued', { type, text });
}

async function save(
  tx: Tx,
  exec: ExecutionRow,
  status: ExecutionStatus,
  opts: { waitHours?: number; failureReason?: string } = {},
) {
  exec.status = status;
  await tx.query(
    `UPDATE executions
        SET status = $2, step_index = $3, context = $4, failure_reason = $6, updated_at = now(),
            wait_deadline = CASE WHEN $5::float8 IS NULL THEN NULL
                                 ELSE now() + make_interval(secs => $5::float8 * 3600) END
      WHERE id = $1`,
    [exec.id, status, exec.step_index, exec.context, opts.waitHours ?? null, opts.failureReason ?? null],
  );
}

/**
 * Runs the execution forward until it reaches a wait step or the end.
 * Action steps are written to the outbox, not performed, so the execution is
 * already `waiting` when the first message leaves. That closes the race where
 * a fast reply arrives before the system knows it is expecting one.
 */
export async function runSteps(tx: Tx, exec: ExecutionRow, def: AutomationDefinition): Promise<void> {
  for (;;) {
    const step = def.steps[exec.step_index];
    if (!step) {
      await save(tx, exec, 'completed');
      await logStep(tx, exec.id, exec.step_index, 'completed');
      return;
    }
    if (step.type === 'wait_for_reply') {
      exec.context.waitAttempts = 0;
      await save(tx, exec, 'waiting', { waitHours: step.timeoutHours });
      await logStep(tx, exec.id, exec.step_index, 'waiting');
      return;
    }
    await enqueueAction(tx, exec, exec.step_index, '0', step.type, renderTemplate(step.text, exec.context.vars));
    exec.step_index += 1;
  }
}

export type ReplyOutcome = 'resumed' | 'reprompted' | 'attempts_exhausted' | 'not_waiting';

/** Applies a DM from the contact to the wait step the execution is paused on. */
export async function handleReply(
  tx: Tx,
  exec: ExecutionRow,
  def: AutomationDefinition,
  replyText: string,
): Promise<ReplyOutcome> {
  const step = def.steps[exec.step_index];
  if (exec.status !== 'waiting' || step?.type !== 'wait_for_reply') return 'not_waiting';

  const ctx: ExecutionContext = exec.context;
  ctx.userReplied = true;
  const value = validateReply(step.validate, replyText);

  if (value !== null) {
    ctx.vars[step.saveAs] = value;
    if (step.validate === 'email') {
      await tx.query('UPDATE contacts SET email = $2 WHERE id = $1', [exec.contact_id, value]);
    }
    await logStep(tx, exec.id, exec.step_index, 'input_accepted', { saveAs: step.saveAs });
    exec.step_index += 1;
    exec.status = 'running';
    await runSteps(tx, exec, def);
    return 'resumed';
  }

  ctx.waitAttempts += 1;
  await logStep(tx, exec.id, exec.step_index, 'input_rejected', { attempt: ctx.waitAttempts });

  if (ctx.waitAttempts >= step.maxAttempts) {
    await save(tx, exec, 'failed', { failureReason: 'No valid reply within the allowed attempts' });
    return 'attempts_exhausted';
  }

  await enqueueAction(tx, exec, exec.step_index, `retry-${ctx.waitAttempts}`, 'send_dm', step.retryText);
  // Stay on the same wait step and keep the original deadline.
  await tx.query('UPDATE executions SET context = $2, updated_at = now() WHERE id = $1', [exec.id, ctx]);
  return 'reprompted';
}

/**
 * Expires waits whose deadline has passed. A single UPDATE: if a reply is being
 * processed at the same moment it holds the row lock, this statement waits and
 * then re-checks `status = 'waiting'`, so exactly one of the two wins.
 */
export async function expireOverdueWaits(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query<{ id: string; step_index: number }>(
    `UPDATE executions
        SET status = 'expired', wait_deadline = NULL, updated_at = now(),
            failure_reason = 'No reply before the deadline'
      WHERE status = 'waiting' AND wait_deadline < now()
      RETURNING id, step_index`,
  );
  for (const row of rows) await logStep(tx, row.id, row.step_index, 'timed_out');
  return rows.map((r) => r.id);
}

/** Ends a live execution after a message could not be delivered. */
export async function failExecution(tx: Tx, executionId: string, stepIndex: number, reason: string) {
  await tx.query(
    `UPDATE executions SET status = 'failed', wait_deadline = NULL, failure_reason = $2, updated_at = now()
      WHERE id = $1 AND status IN ('running', 'waiting', 'completed')`,
    [executionId, reason],
  );
  await tx.query(
    `UPDATE outbound_actions SET status = 'cancelled' WHERE execution_id = $1 AND status = 'pending'`,
    [executionId],
  );
  await logStep(tx, executionId, stepIndex, 'failed', { reason });
}
