import { createAutomation } from '../src/automations';
import { config } from '../src/config';
import { createPool } from '../src/db';
import type { AutomationDefinition } from '../src/definition';
import type { Deps } from '../src/deps';
import { ingestEvent, processEvent } from '../src/events';
import { RecordingJobQueue } from '../src/jobs';
import { FakePlatformClient } from '../src/platform';
import { drainExecution, type SenderOptions } from '../src/sender';

const url = new URL(config.databaseUrl);
url.pathname = '/automations_test';
export const TEST_DATABASE_URL = url.toString();

export const ACCOUNT = 'acct_1';

export const pricingAutomation: AutomationDefinition = {
  trigger: { type: 'comment_keyword', platform: 'instagram', postScope: 'all', keywords: ['pricing'], match: 'whole_word' },
  steps: [
    { type: 'reply_to_comment', text: 'Sent you a DM!' },
    { type: 'send_dm', text: "What's your email?" },
    { type: 'wait_for_reply', validate: 'email', saveAs: 'email', retryText: 'Please send a valid email.', maxAttempts: 3, timeoutHours: 24 },
    { type: 'send_dm', text: 'Thanks {{email}}! Link: https://example.com/pricing' },
  ],
};

/** No waiting between retries, so tests run instantly. */
const fastSender: SenderOptions = { maxAttempts: 3, leaseMs: 60_000, backoffMs: () => 0 };

/**
 * The real handlers against a real Postgres, with the queue replaced by a
 * recorder. Tests decide when, and how concurrently, each handler runs.
 */
export function createHarness() {
  const pool = createPool(TEST_DATABASE_URL);
  const platform = new FakePlatformClient();
  const jobs = new RecordingJobQueue();
  const deps: Deps = { pool, platform, jobs };
  let counter = 0;

  return {
    deps,
    pool,
    platform,
    jobs,

    async reset() {
      // DELETE in dependency order; much faster than TRUNCATE on small tables.
      for (const table of ['outbound_actions', 'execution_steps', 'executions', 'inbound_events', 'contacts']) {
        await pool.query(`DELETE FROM ${table}`);
      }
      await pool.query('UPDATE automations SET current_version_id = NULL');
      await pool.query('DELETE FROM automation_versions');
      await pool.query('DELETE FROM automations');
      platform.sent.length = 0;
      jobs.events = [];
      jobs.outboxes = [];
    },

    createPricingAutomation(definition: AutomationDefinition = pricingAutomation) {
      return createAutomation(pool, { accountId: ACCOUNT, name: 'Pricing', definition, status: 'active' });
    },

    /** Stores a comment webhook. Does not process it. */
    comment(text: string, overrides: Record<string, unknown> = {}) {
      const n = ++counter;
      return ingestEvent(deps, {
        type: 'comment', platform: 'instagram', accountId: ACCOUNT, platformEventId: `c${n}`,
        fromUserId: 'user_1', fromUsername: 'ana', postId: 'post_1', commentId: `comment_${n}`, text,
        ...overrides,
      });
    },

    /** Stores a DM webhook. Does not process it. */
    dm(text: string, overrides: Record<string, unknown> = {}) {
      const n = ++counter;
      return ingestEvent(deps, {
        type: 'message', platform: 'instagram', accountId: ACCOUNT, platformEventId: `m${n}`,
        fromUserId: 'user_1', text,
        ...overrides,
      });
    },

    /** Plays the worker: runs every recorded job until there is nothing left to do. */
    async settle() {
      for (let i = 0; i < 100; i++) {
        const eventId = jobs.events.shift();
        if (eventId) {
          await processEvent(deps, eventId);
          continue;
        }
        const executionId = jobs.outboxes.shift();
        if (executionId) {
          await drainExecution(deps, executionId, fastSender);
          continue;
        }
        return;
      }
      throw new Error('settle() did not finish');
    },

    async executions() {
      const { rows } = await pool.query('SELECT * FROM executions ORDER BY created_at');
      return rows;
    },

    async actions() {
      const { rows } = await pool.query('SELECT * FROM outbound_actions ORDER BY seq');
      return rows;
    },

    sentTexts() {
      return platform.sent.map((m) => m.text);
    },
  };
}
