# Comment-Triggered Automations

A backend design, with a small prototype of its core, for automations that start when someone comments on a social media post.

The example from the task: someone comments "pricing" on an Instagram post. The system replies to the comment, sends them a DM asking for their email, waits for the answer, and then sends a link.

## The idea in short

Sending messages is the easy part. The hard part is that a conversation can pause for hours, the platform may send us the same event twice, and our own servers can crash halfway through. The design handles this with four rules:

1. **An automation is a list of steps, saved as data.** For example: reply, send DM, wait for reply, send DM.
2. **Each conversation is one row in the database.** The row says which step that person is on. "Waiting for a reply" is just a value in that row, so nothing is lost if the server restarts.
3. **Messages are saved before they are sent.** The system first writes "send this DM" to a table, then a separate worker sends it. A crash can delay a message but cannot lose it.
4. **The database blocks duplicates.** Unique indexes make it impossible to start the same conversation twice, even if two workers try at the same moment.

## The example, step by step

```mermaid
sequenceDiagram
    participant U as Commenter
    participant P as Instagram
    participant B as Backend
    U->>P: comments "pricing"
    P->>B: comment webhook
    Note over B: start a conversation,<br/>save the reply and the DM to send,<br/>mark it as waiting
    B->>P: reply "Sent you a DM!"
    B->>P: DM "What's your email?"
    U->>P: DM "not sure"
    P->>B: message webhook
    Note over B: not an email, attempt 1 of 3
    B->>P: DM "That doesn't look like an email..."
    U->>P: DM "ana@example.com"
    P->>B: message webhook
    Note over B: valid: save the email,<br/>save the link DM to send,<br/>mark it as completed
    B->>P: DM with link
```

## Running the prototype

The prototype is the core logic only: the tables, the engine, the sender and the sweeper, with tests that check the reliability claims made below. You need Node 22+ and Docker.

```bash
npm install
npm run infra     # starts Postgres (:5544) in Docker
npm test          # 15 tests against a real Postgres
```

The task says receiving and sending on the platform already exist, so the prototype uses a fake platform that records what it would send. The job queue is an interface (`JobQueue`); the tests use an in-memory version, so they can control exactly when and how concurrently each handler runs.

| File | What it does |
|---|---|
| `src/schema.sql` | The tables and unique indexes |
| `src/definition.ts` | What an automation can contain, and how a reply is validated |
| `src/events.ts` | Receives events and decides what each one means |
| `src/matcher.ts` | Checks a comment against the keyword and starts a conversation |
| `src/engine.ts` | Moves a conversation from step to step |
| `src/sender.ts` | Sends the saved messages, with retries |
| `src/sweeper.ts` | Handles timeouts and recovers lost work |
| `test/flow.test.ts` | The example end to end, invalid replies, timeouts, editing |
| `test/reliability.test.ts` | Duplicates, races, retries, crash recovery |

**In the design but not in the prototype:** the HTTP API, the BullMQ wiring, pausing and archiving, webhook signature checks, per-account rate limiting, human takeover, metrics, and the AI and MCP ideas at the end.

## System architecture

**Stack:** Node.js, TypeScript, Postgres, and BullMQ (a job queue for Node that runs on Redis).

```mermaid
flowchart LR
    P[Social platform] -->|webhooks| I[Ingest]
    I --> E[(Postgres: events)]
    I --> Q[[BullMQ]]
    Q --> M[Matcher]
    Q --> R[Router]
    M --> X[Engine]
    R --> X
    X --> D[(Postgres: executions + outbox)]
    D --> S[Sender]
    S -->|API calls| P
    T[Sweeper] --> X
```

| Component | Job |
|---|---|
| **Ingest** | Receives a webhook, saves it, puts a job on the queue, and answers `200` right away. |
| **Matcher** | For a comment: checks whether it triggers an automation. If so, starts a conversation. |
| **Router** | For a DM: finds the conversation that is waiting for that person. |
| **Engine** | Moves a conversation forward until it finishes or has to wait. Nothing else changes a conversation's state. |
| **Sender** | Sends the saved messages to the platform, in order, and retries failures. |
| **Sweeper** | Runs every minute. Ends conversations that waited too long, and re-queues anything that got stuck. |

Two points about how they fit together:

- **Postgres holds all the state. The queue only holds IDs.** A queue job says "look at event 123", nothing more. If Redis loses a job, no data is lost, and the sweeper puts the job back.
- **Everything can run in one process** to start with, and be split into separate workers later.

## Data model

In the code, a conversation is called an **execution**: one run of one automation for one person.

| Table | What it stores |
|---|---|
| `automations` | The automation: owner, name, status (`draft`, `active`, `paused`, `archived`). |
| `automation_versions` | The steps. Every edit creates a new version; old ones are never changed. |
| `contacts` | One row per person per customer account. The collected email is saved here. |
| `inbound_events` | Every comment and DM we receive. |
| `executions` | One row per conversation: status, current step, collected values, wait deadline. |
| `execution_steps` | A history of what happened in each conversation, for debugging and support. |
| `outbound_actions` | Messages to send (the "outbox"): status, attempts, when to retry. |

The full schema is in `src/schema.sql`. Three unique indexes do most of the safety work:

| Index | What it prevents |
|---|---|
| `inbound_events (platform, platform_event_id)` | Saving the same webhook twice. |
| `executions (automation_id, trigger_event_id)` | One comment starting the same automation twice. |
| `executions (account_id, contact_id)` where status is `running` or `waiting` | Two live conversations with the same person. |

### What an automation looks like

```json
{
  "trigger": { "type": "comment_keyword", "platform": "instagram",
               "postScope": "all", "keywords": ["pricing"], "match": "whole_word" },
  "steps": [
    { "type": "reply_to_comment", "text": "Sent you a DM!" },
    { "type": "send_dm", "text": "Happy to share pricing. What's your email?" },
    { "type": "wait_for_reply", "validate": "email", "saveAs": "email",
      "retryText": "That doesn't look like an email. Could you try again?",
      "maxAttempts": 3, "timeoutHours": 24 },
    { "type": "send_dm", "text": "Thanks! Here you go: https://example.com/pricing" }
  ]
}
```

There are three step types: `reply_to_comment`, `send_dm` and `wait_for_reply`. In TypeScript they are a discriminated union, checked with a Zod schema when an automation is saved and again when it is loaded.

### Why these choices

- **A list of steps, not a flowchart.** A list covers the example and most variations. A full graph engine with branches and loops would be much more work, and the task does not need it.
- **Versions.** A conversation keeps the version it started with. If the customer edits the automation, people who are mid-conversation are not affected.
- **Collected values as JSON.** Each automation can collect different things, so a fixed set of columns would not fit.

## Execution model

A conversation is always in one of these states:

```mermaid
stateDiagram-v2
    [*] --> running: comment matches
    running --> waiting: reached a wait step
    waiting --> running: valid reply
    waiting --> waiting: invalid reply, attempts left
    waiting --> expired: deadline passed
    waiting --> failed: no attempts left
    running --> completed: last step done
    running --> failed: a message could not be delivered
    waiting --> cancelled: automation archived
```

### 1. Triggering

1. A comment webhook arrives. Ingest saves it and queues a job.
2. A worker picks up the job. The matcher checks the comment against each active automation for that account: right platform, right post, contains the keyword. Matching ignores case, and "whole word" means "pricing?" matches but "repricing" does not.
3. If it matches, the matcher inserts an execution row. If a unique index rejects the insert, this is a duplicate, or the person is already in a conversation, and nothing more happens.

### 2. Running

The engine walks through the steps, starting from the current one:

- **Message step:** write the message to the outbox, go to the next step.
- **Wait step:** set the status to `waiting`, set the deadline, stop.
- **No steps left:** set the status to `completed`.

All of this happens in one database transaction. In the example, the first run saves the comment reply and the first DM, then stops at the wait. After the transaction commits, the sender delivers the two messages in order.

Note that the engine does not wait for a message to be delivered before moving on. The conversation is already marked `waiting` before the DM is sent. This is on purpose, and the race-condition section below explains why.

### 3. Pausing

Nothing runs while a conversation waits. There is no timer and no sleeping process, only a row with `status = waiting` and a deadline. The server can restart or be redeployed without affecting it.

### 4. Resuming

1. A DM webhook arrives and is saved like any other event.
2. The router looks for a waiting execution for that account and person. If there is none, the automation system ignores the message.
3. The engine checks the reply against the wait step:
   - **Valid:** save the value, then keep running the steps (in the example, send the link and complete).
   - **Not valid, attempts left:** send the retry message and keep waiting.
   - **Not valid, no attempts left:** mark the execution `failed`.

Email validation also accepts an email inside a sentence, such as "sure, it's ana@example.com".

### 5. Timeouts

Every minute the sweeper marks waiting executions as `expired` if their deadline has passed. A reply that arrives after that is ignored, and the person can start again with a new comment.

I chose a simple check every minute over one timer per conversation. If the sweeper is down for a while, it catches up on its next run, and there are no timers to lose.

## Reliability and concurrency

### Duplicate events

Platforms sometimes deliver the same webhook more than once.

| Situation | What happens |
|---|---|
| The same webhook arrives twice | The second insert hits the unique index and is dropped. |
| Two workers process the same event at once | The first locks the event row and marks it processed. The second waits, sees it is done, and stops. |
| The same DM arrives twice | It is counted as one attempt, not two. |

Marking an event as processed happens in the same transaction as its effects. So either everything happened, or nothing did and it is safe to try again.

### Sending messages

A worker can crash right after the platform accepted a message, but before we recorded that. No design can fully prevent this. The only choice is what to do afterwards: send again and risk a duplicate, or not send and risk losing the message.

I chose to send again. A repeated "What's your email?" is a small annoyance. A lost message leaves a potential customer with no answer.

How the sender works:

1. It takes the oldest unsent message of an execution and marks it `sending` for 60 seconds.
2. It calls the platform.
3. Depending on the result:
   - **Success:** mark the message `sent`.
   - **Temporary failure** (rate limit, server error): try again later, waiting longer each time, up to 6 attempts.
   - **Permanent failure** (the comment was deleted, the user blocked the account): mark the execution `failed` and cancel its remaining messages.
4. If the worker crashes during step 2, the 60 seconds run out and another worker sends the message again.

Each message has a fixed idempotency key. If the platform supports such keys, it can drop the duplicate itself.

Messages of one execution are always sent in order. A later message is never sent while an earlier one is waiting to be retried.

### Race conditions

| Race | How it is handled |
|---|---|
| The person replies before we have recorded that we are waiting | The execution is marked `waiting` in the same transaction that saves the DM to send. So it is waiting before the DM even goes out. |
| Two DMs from the same person arrive at once | Each handler locks the execution row. The first one advances it. The second sees it is no longer waiting and does nothing. |
| A reply arrives at the same moment as the timeout | The same row lock. Whichever goes first wins, and the result is always consistent: either completed with the link sent, or expired with no link. |
| One person comments five times at once | The unique index allows one live conversation per person. The other four are skipped. |
| Two workers try to send the same message | The first marks it `sending`. The second sees that and backs off. |

The rule behind all of these: every change to an execution happens while holding a lock on its row, and starts by checking that the current status allows the change.

### One conversation per person

A DM does not say which automation it is answering. If two automations were waiting on the same person, we could not tell which one a reply is for. So only one conversation per person can be live at a time, and a new trigger during that time is skipped.

The downside: someone who triggers two automations in a row only gets the first. I think that is right, because two bot conversations mixed in one DM thread would confuse them.

### Lost jobs

If the server crashes after saving an event but before queueing a job, or if Redis loses data, the sweeper finds rows that have been sitting unprocessed and queues them again. Handlers always check the row's state first, so running a job twice is harmless.

### How BullMQ is used

- **Job IDs:** an event job has the ID `event-{id}`, so queueing the same event twice does nothing.
- **Retries:** a failed job is retried automatically, with a growing delay.
- **Worker crashes:** if a worker dies during a job, BullMQ gives the job to another worker.
- **Failed jobs:** a job that keeps failing is kept for inspection and does not block the others.
- **Redis settings:** persistence is on and eviction is off, so Redis does not drop queued jobs.

### Rate limits

The sender respects the platform's "retry after" when it is rate limited. A production version would also limit sending per account, so that a viral post with thousands of comments does not get the account blocked or slow down other customers.

## Trade-offs: what I left out

- **A workflow engine such as Temporal.** It is built for long-running workflows, but it is another system to run. Here a conversation is one row with one wait, so Postgres and a queue are enough. I would reconsider if automations get loops or parallel branches.
- **A visual flowchart builder.** A list of steps covers the use case, and the data model does not prevent adding branches later.
- **RabbitMQ or SQS.** Either would work, because the queue only carries IDs. BullMQ needs less setup in a Node project and has retries built in.
- **Queueing triggers per person.** Skipping a second trigger is simpler than queueing it.
- **Human takeover.** If the customer replies by hand in the thread, the automation should stop. This needs a way to tell the customer's own messages from ours, which the prototype does not have.

## Extending it

- **New step types:** add a tag, call a webhook, wait for a fixed delay. Each is a new step type and a small handler. The engine's loop stays the same.
- **Branching:** let a step decide which step comes next, instead of always the following one.
- **More platforms:** all platform calls go through one interface (`PlatformClient`), with one implementation per platform. Each platform would declare what it can do, so an automation with a DM step is rejected at save time on a platform without DMs. A platform without comment webhooks would be polled instead. Unofficial access, such as browser automation, is out of scope because it can get customers' accounts banned.

### AI and MCP

Neither is part of the core. The example needs a keyword match and an email check, and plain code does both instantly, for free, and the same way every time. A model call would add cost, delay and unpredictability without solving a problem the example has.

The design leaves room for both:

- **MCP:** an automation is plain JSON with a schema, so it is easy to offer tools such as `create_automation` and `list_automations` to an AI agent. Automations created by an agent would start as drafts and need a human to activate them, because a mistake would message real people.
- **AI steps:** understanding "how much does it cost?" as a pricing question, or reading an email out of messy text, could be added as new trigger and validation types. If the model fails, the system would fall back to the plain keyword and email checks. Comment text would be treated as untrusted input: the model would only classify or extract, and never take actions.

## AI usage disclosure

- I used Claude Code throughout this task.
- The design decisions on the architecture, data model and execution model are mine.
- Claude Code wrote the prototype code, the tests, the diagrams and the text of this document, following my directions.
