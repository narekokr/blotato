import { withTx } from './db';
import type { Deps } from './deps';
import { expireOverdueWaits } from './engine';

export interface SweepOptions {
  /** Only re-queue work that has been sitting for this long, to leave the normal path alone. */
  staleAfterSeconds: number;
}

/**
 * Handles what no webhook will ever announce, and repairs anything the queue
 * lost. It only looks at Postgres, so it catches up after any outage.
 */
export async function sweepOnce(deps: Deps, options: SweepOptions = { staleAfterSeconds: 30 }) {
  const expired = await withTx(deps.pool, expireOverdueWaits);

  const events = await deps.pool.query<{ id: string }>(
    `SELECT id FROM inbound_events
      WHERE processed_at IS NULL AND received_at <= now() - make_interval(secs => $1)
      ORDER BY received_at
      LIMIT 500`,
    [options.staleAfterSeconds],
  );
  for (const row of events.rows) await deps.jobs.enqueueEvent(row.id);

  const outboxes = await deps.pool.query<{ execution_id: string }>(
    `SELECT DISTINCT execution_id FROM outbound_actions
      WHERE (status = 'pending' AND next_attempt_at <= now() - make_interval(secs => $1))
         OR (status = 'sending' AND locked_until < now())
      LIMIT 500`,
    [options.staleAfterSeconds],
  );
  for (const row of outboxes.rows) await deps.jobs.enqueueOutbox(row.execution_id);

  return { expired: expired.length, eventsRequeued: events.rowCount ?? 0, outboxesRequeued: outboxes.rowCount ?? 0 };
}
