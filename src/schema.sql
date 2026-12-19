-- Idempotent: safe to run on every start.

CREATE TABLE IF NOT EXISTS automations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         text NOT NULL,
  name               text NOT NULL,
  status             text NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS automations_active_by_account
  ON automations (account_id) WHERE status = 'active';

-- Immutable: every edit inserts a new row. Executions pin the version they started on.
CREATE TABLE IF NOT EXISTS automation_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id  uuid NOT NULL REFERENCES automations (id),
  version_number int  NOT NULL,
  definition     jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (automation_id, version_number)
);

CREATE TABLE IF NOT EXISTS contacts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       text NOT NULL,
  platform         text NOT NULL,
  platform_user_id text NOT NULL,
  username         text,
  email            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, platform, platform_user_id)
);

-- Every comment and DM webhook, normalised. The unique key drops redeliveries.
CREATE TABLE IF NOT EXISTS inbound_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform          text NOT NULL,
  platform_event_id text NOT NULL,
  account_id        text NOT NULL,
  type              text NOT NULL CHECK (type IN ('comment', 'message')),
  payload           jsonb NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now(),
  processed_at      timestamptz,
  outcome           text,
  UNIQUE (platform, platform_event_id)
);
CREATE INDEX IF NOT EXISTS inbound_events_unprocessed
  ON inbound_events (received_at) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS executions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id         uuid NOT NULL REFERENCES automations (id),
  automation_version_id uuid NOT NULL REFERENCES automation_versions (id),
  account_id            text NOT NULL,
  contact_id            uuid NOT NULL REFERENCES contacts (id),
  trigger_event_id      uuid NOT NULL REFERENCES inbound_events (id),
  status                text NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'waiting', 'completed', 'failed', 'expired', 'cancelled')),
  step_index            int  NOT NULL DEFAULT 0,
  context               jsonb NOT NULL,
  wait_deadline         timestamptz,
  failure_reason        text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  -- One comment can start a given automation only once.
  UNIQUE (automation_id, trigger_event_id)
);
-- At most one live conversation per contact, so an incoming DM is never ambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_per_contact
  ON executions (account_id, contact_id) WHERE status IN ('running', 'waiting');
CREATE INDEX IF NOT EXISTS executions_wait_deadline
  ON executions (wait_deadline) WHERE status = 'waiting';

-- Append-only timeline of what happened to an execution.
CREATE TABLE IF NOT EXISTS execution_steps (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  execution_id uuid NOT NULL REFERENCES executions (id),
  step_index   int  NOT NULL,
  outcome      text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS execution_steps_by_execution ON execution_steps (execution_id, id);

-- The outbox. Rows are written in the same transaction that advances the execution.
CREATE TABLE IF NOT EXISTS outbound_actions (
  seq                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- delivery order
  execution_id        uuid NOT NULL REFERENCES executions (id),
  account_id          text NOT NULL,
  step_index          int  NOT NULL,
  type                text NOT NULL CHECK (type IN ('reply_to_comment', 'send_dm')),
  payload             jsonb NOT NULL,
  idempotency_key     text NOT NULL UNIQUE,
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  attempts            int  NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  locked_until        timestamptz,
  platform_message_id text,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz
);
CREATE INDEX IF NOT EXISTS outbound_actions_open
  ON outbound_actions (execution_id, seq) WHERE status IN ('pending', 'sending');
