import { withTx, type Pool } from './db';
import { AutomationDefinitionSchema } from './definition';

export type AutomationStatus = 'draft' | 'active' | 'paused' | 'archived';

export async function createAutomation(
  pool: Pool,
  input: { accountId: string; name: string; definition: unknown; status?: AutomationStatus },
): Promise<{ id: string; versionId: string }> {
  const definition = AutomationDefinitionSchema.parse(input.definition);
  return withTx(pool, async (tx) => {
    const automation = await tx.query<{ id: string }>(
      'INSERT INTO automations (account_id, name, status) VALUES ($1, $2, $3) RETURNING id',
      [input.accountId, input.name, input.status ?? 'draft'],
    );
    const id = automation.rows[0]!.id;
    const version = await tx.query<{ id: string }>(
      'INSERT INTO automation_versions (automation_id, version_number, definition) VALUES ($1, 1, $2) RETURNING id',
      [id, definition],
    );
    const versionId = version.rows[0]!.id;
    await tx.query('UPDATE automations SET current_version_id = $2 WHERE id = $1', [id, versionId]);
    return { id, versionId };
  });
}

/** An edit adds a version. Executions already running keep the one they started on. */
export async function updateDefinition(pool: Pool, automationId: string, rawDefinition: unknown): Promise<{ versionId: string } | null> {
  const definition = AutomationDefinitionSchema.parse(rawDefinition);
  return withTx(pool, async (tx) => {
    const locked = await tx.query('SELECT id FROM automations WHERE id = $1 FOR UPDATE', [automationId]);
    if (locked.rowCount === 0) return null;
    const version = await tx.query<{ id: string }>(
      `INSERT INTO automation_versions (automation_id, version_number, definition)
       SELECT $1, COALESCE(MAX(version_number), 0) + 1, $2 FROM automation_versions WHERE automation_id = $1
       RETURNING id`,
      [automationId, definition],
    );
    const versionId = version.rows[0]!.id;
    await tx.query('UPDATE automations SET current_version_id = $2, updated_at = now() WHERE id = $1', [automationId, versionId]);
    return { versionId };
  });
}
