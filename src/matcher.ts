import type { Tx } from './db';
import { AutomationDefinitionSchema, type Trigger } from './definition';
import { runSteps } from './engine';
import type { CommentEvent, ExecutionContext, ExecutionRow } from './types';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pure: does this comment fire this trigger? */
export function matchesTrigger(trigger: Trigger, event: CommentEvent): boolean {
  if (trigger.platform !== event.platform) return false;
  if (trigger.postScope !== 'all' && !trigger.postScope.postIds.includes(event.postId)) return false;
  const text = event.text.toLowerCase();
  return trigger.keywords.some((raw) => {
    const keyword = raw.toLowerCase();
    if (trigger.match === 'contains') return text.includes(keyword);
    // Whole word: "pricing?" and "PRICING" match, "repricing" does not.
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(keyword)}(?![\\p{L}\\p{N}_])`, 'u').test(text);
  });
}

export async function upsertContact(tx: Tx, event: { accountId: string; platform: string; fromUserId: string; fromUsername?: string }): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO contacts (account_id, platform, platform_user_id, username)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id, platform, platform_user_id)
     DO UPDATE SET username = COALESCE(EXCLUDED.username, contacts.username)
     RETURNING id`,
    [event.accountId, event.platform, event.fromUserId, event.fromUsername ?? null],
  );
  return rows[0]!.id;
}

/** Starts an execution for each active automation this comment triggers. */
export async function startExecutions(
  tx: Tx,
  eventId: string,
  event: CommentEvent,
): Promise<{ outcome: string; executionIds: string[] }> {
  const { rows: automations } = await tx.query<{ id: string; version_id: string; definition: unknown }>(
    `SELECT a.id, v.id AS version_id, v.definition
       FROM automations a
       JOIN automation_versions v ON v.id = a.current_version_id
      WHERE a.account_id = $1 AND a.status = 'active'
      ORDER BY a.created_at`,
    [event.accountId],
  );
  const matches = automations
    .map((a) => ({ ...a, definition: AutomationDefinitionSchema.parse(a.definition) }))
    .filter((a) => matchesTrigger(a.definition.trigger, event));
  if (matches.length === 0) return { outcome: 'no_match', executionIds: [] };

  const contactId = await upsertContact(tx, event);
  const context: ExecutionContext = {
    platform: event.platform,
    platformUserId: event.fromUserId,
    postId: event.postId,
    commentId: event.commentId,
    userReplied: false,
    waitAttempts: 0,
    vars: {},
  };

  const executionIds: string[] = [];
  for (const automation of matches) {
    // The unique indexes decide, atomically, whether this run may exist:
    // (automation, trigger event) rejects a duplicate, and one_active_per_contact
    // rejects a second live conversation with the same person.
    const { rows } = await tx.query<ExecutionRow>(
      `INSERT INTO executions
         (automation_id, automation_version_id, account_id, contact_id, trigger_event_id, context)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [automation.id, automation.version_id, event.accountId, contactId, eventId, context],
    );
    const exec = rows[0];
    if (!exec) continue;
    await runSteps(tx, exec, automation.definition);
    executionIds.push(exec.id);
  }
  return { outcome: executionIds.length > 0 ? 'started' : 'skipped_duplicate_or_busy', executionIds };
}
