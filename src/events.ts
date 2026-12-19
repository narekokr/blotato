import { withTx, type Tx } from './db';
import { AutomationDefinitionSchema } from './definition';
import type { Deps } from './deps';
import { handleReply } from './engine';
import { startExecutions } from './matcher';
import { InboundEventSchema, type ExecutionRow, type InboundEvent, type MessageEvent } from './types';

/**
 * Webhook ingest: store, enqueue, return. No business logic, so the platform gets
 * its 200 quickly. A redelivered webhook hits the unique key and stores nothing;
 * it is enqueued again anyway in case the first attempt crashed before enqueueing.
 */
export async function ingestEvent(deps: Deps, raw: unknown): Promise<{ eventId: string; duplicate: boolean }> {
  const event = InboundEventSchema.parse(raw);
  const inserted = await deps.pool.query<{ id: string }>(
    `INSERT INTO inbound_events (platform, platform_event_id, account_id, type, payload)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (platform, platform_event_id) DO NOTHING
     RETURNING id`,
    [event.platform, event.platformEventId, event.accountId, event.type, event],
  );
  let eventId = inserted.rows[0]?.id;
  const duplicate = !eventId;
  if (!eventId) {
    const existing = await deps.pool.query<{ id: string }>(
      'SELECT id FROM inbound_events WHERE platform = $1 AND platform_event_id = $2',
      [event.platform, event.platformEventId],
    );
    eventId = existing.rows[0]!.id;
  }
  await deps.jobs.enqueueEvent(eventId);
  return { eventId, duplicate };
}

/** Routes a DM to the execution waiting on that contact, if there is one. */
async function routeMessage(tx: Tx, event: MessageEvent): Promise<{ outcome: string; executionIds: string[] }> {
  // Locks the execution. If another transaction is changing it, this waits and
  // then re-checks `status = 'waiting'` against the committed row.
  const { rows } = await tx.query<ExecutionRow>(
    `SELECT e.*
       FROM executions e
       JOIN contacts c ON c.id = e.contact_id
      WHERE e.account_id = $1 AND c.platform = $2 AND c.platform_user_id = $3
        AND e.status = 'waiting'
      FOR UPDATE OF e`,
    [event.accountId, event.platform, event.fromUserId],
  );
  const exec = rows[0];
  if (!exec) return { outcome: 'no_waiting_execution', executionIds: [] };

  // The version the execution started on, not the automation's latest.
  const version = await tx.query<{ definition: unknown }>(
    'SELECT definition FROM automation_versions WHERE id = $1',
    [exec.automation_version_id],
  );
  const def = AutomationDefinitionSchema.parse(version.rows[0]!.definition);
  const outcome = await handleReply(tx, exec, def, event.text);
  return { outcome, executionIds: [exec.id] };
}

/**
 * Processes one stored event. Safe to call any number of times and from any
 * number of workers: the event row is locked, and `processed_at` is set in the
 * same transaction as every effect, so the effects happen exactly once.
 */
export async function processEvent(deps: Deps, eventId: string): Promise<{ outcome: string; executionIds: string[] }> {
  const result = await withTx(deps.pool, async (tx) => {
    const { rows } = await tx.query<{ id: string; processed_at: Date | null; payload: InboundEvent }>(
      'SELECT id, processed_at, payload FROM inbound_events WHERE id = $1 FOR UPDATE',
      [eventId],
    );
    const row = rows[0];
    if (!row) return { outcome: 'unknown_event', executionIds: [] };
    if (row.processed_at) return { outcome: 'already_processed', executionIds: [] };

    const event = row.payload;
    const handled = event.isEcho
      ? { outcome: 'ignored_echo', executionIds: [] } // our own messages must not trigger anything
      : event.type === 'comment'
        ? await startExecutions(tx, row.id, event)
        : await routeMessage(tx, event);

    await tx.query('UPDATE inbound_events SET processed_at = now(), outcome = $2 WHERE id = $1', [
      eventId,
      handled.outcome,
    ]);
    return handled;
  });

  // After commit. If this is lost in a crash, the sweeper finds the pending rows.
  for (const executionId of result.executionIds) await deps.jobs.enqueueOutbox(executionId);
  return result;
}
