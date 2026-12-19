import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { processEvent } from '../src/events';
import { PermanentPlatformError, TransientPlatformError } from '../src/platform';
import { sweepOnce } from '../src/sweeper';
import { createHarness } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.pool.end());

describe('duplicate events', () => {
  it('a redelivered webhook is stored once and starts one execution', async () => {
    await h.createPricingAutomation();
    const first = await h.comment('pricing', { platformEventId: 'same', commentId: 'cm' });
    const second = await h.comment('pricing', { platformEventId: 'same', commentId: 'cm' });
    await h.settle();

    expect(second).toEqual({ eventId: first.eventId, duplicate: true });
    expect(await h.executions()).toHaveLength(1);
    expect(h.sentTexts()).toEqual(['Sent you a DM!', "What's your email?"]);
  });

  it('the same event processed by many workers at once has its effect once', async () => {
    await h.createPricingAutomation();
    const { eventId } = await h.comment('pricing');

    const results = await Promise.all(Array.from({ length: 8 }, () => processEvent(h.deps, eventId)));

    expect(results.filter((r) => r.outcome === 'started')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'already_processed')).toHaveLength(7);
    expect(await h.executions()).toHaveLength(1);
    expect(await h.actions()).toHaveLength(2);
  });

});

describe('concurrent executions', () => {
  it('one person commenting several times at once gets one conversation', async () => {
    await h.createPricingAutomation();
    const events = await Promise.all(Array.from({ length: 5 }, () => h.comment('pricing')));

    const results = await Promise.all(events.map((e) => processEvent(h.deps, e.eventId)));

    expect(results.filter((r) => r.outcome === 'started')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'skipped_duplicate_or_busy')).toHaveLength(4);
    expect(await h.executions()).toHaveLength(1);
  });



  it('two DMs arriving together advance the execution once', async () => {
    await h.createPricingAutomation();
    await h.comment('pricing');
    await h.settle();
    const a = await h.dm('ana@example.com');
    const b = await h.dm('ana.other@example.com');

    const results = await Promise.all([processEvent(h.deps, a.eventId), processEvent(h.deps, b.eventId)]);
    await h.settle();

    expect(results.map((r) => r.outcome).sort()).toEqual(['no_waiting_execution', 'resumed']);
    expect((await h.executions())[0].status).toBe('completed');
    expect(h.sentTexts().filter((t) => t.includes('Link:'))).toHaveLength(1);
  });

  it('a reply racing the timeout ends in exactly one consistent outcome', async () => {
    for (let round = 0; round < 10; round++) {
      await h.reset();
      await h.createPricingAutomation();
      await h.comment('pricing');
      await h.settle();
      await h.pool.query(`UPDATE executions SET wait_deadline = now() - interval '1 second'`);
      const reply = await h.dm('ana@example.com');

      await Promise.all([processEvent(h.deps, reply.eventId), sweepOnce(h.deps, { staleAfterSeconds: 0 })]);
      await h.settle();

      const status = (await h.executions())[0].status;
      const linksSent = h.sentTexts().filter((t) => t.includes('Link:')).length;
      expect(['completed', 'expired']).toContain(status);
      expect(linksSent).toBe(status === 'completed' ? 1 : 0);
    }
  });
});

describe('sending', () => {
  it('retries a transient failure and keeps messages in order', async () => {
    await h.createPricingAutomation();
    h.platform.failNext(new TransientPlatformError('503'), new TransientPlatformError('rate limited', 0));
    await h.comment('pricing');
    await h.settle();

    expect(h.sentTexts()).toEqual(['Sent you a DM!', "What's your email?"]);
    const actions = await h.actions();
    expect(actions.map((a) => a.status)).toEqual(['sent', 'sent']);
    expect(actions[0].attempts).toBe(3);
  });


  it('a permanent failure fails the execution and cancels what is left', async () => {
    await h.createPricingAutomation();
    h.platform.failNext(new PermanentPlatformError('comment was deleted'));
    await h.comment('pricing');
    await h.settle();

    const execution = (await h.executions())[0];
    expect(execution.status).toBe('failed');
    expect(execution.failure_reason).toContain('comment was deleted');
    expect((await h.actions()).map((a) => a.status)).toEqual(['failed', 'cancelled']);
    expect(h.platform.sent).toHaveLength(0);
  });



  it('resends, with the same idempotency key, when a worker died before recording the send', async () => {
    await h.createPricingAutomation();
    await h.comment('pricing');
    await h.settle();
    // Simulate: the platform accepted the first DM, then the worker crashed.
    await h.pool.query(
      `UPDATE outbound_actions SET status = 'sending', locked_until = now() - interval '1 second'
        WHERE type = 'send_dm'`,
    );

    await sweepOnce(h.deps, { staleAfterSeconds: 0 });
    await h.settle();

    const dms = h.platform.sent.filter((m) => m.kind === 'dm');
    expect(dms).toHaveLength(2); // at-least-once: the duplicate is the accepted cost
    expect(dms[0]!.idempotencyKey).toBe(dms[1]!.idempotencyKey);
    expect((await h.actions()).every((a) => a.status === 'sent')).toBe(true);
  });
});

describe('recovery', () => {
  it('the sweeper re-queues an event whose job was lost', async () => {
    await h.createPricingAutomation();
    await h.comment('pricing');
    h.jobs.events = []; // the process crashed before the job reached the queue

    const swept = await sweepOnce(h.deps, { staleAfterSeconds: 0 });
    await h.settle();

    expect(swept.eventsRequeued).toBe(1);
    expect(h.sentTexts()).toHaveLength(2);
  });

});
