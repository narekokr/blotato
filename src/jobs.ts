/**
 * The queue between components. A job carries an ID and nothing else: it tells
 * a worker which row to look at. All state lives in Postgres, so a lost or
 * repeated job is harmless: the sweeper re-creates lost ones, and handlers
 * check state before acting.
 */
export interface JobQueue {
  /** An inbound event is stored and ready to process. */
  enqueueEvent(eventId: string): Promise<void>;
  /** An execution has outbox rows to deliver, now or after `delayMs`. */
  enqueueOutbox(executionId: string, delayMs?: number): Promise<void>;
}

/** Collects jobs in memory so tests can run the handlers themselves. */
export class RecordingJobQueue implements JobQueue {
  events: string[] = [];
  outboxes: string[] = [];

  async enqueueEvent(eventId: string): Promise<void> {
    this.events.push(eventId);
  }

  async enqueueOutbox(executionId: string): Promise<void> {
    this.outboxes.push(executionId);
  }
}
