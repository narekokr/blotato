import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { updateDefinition } from '../src/automations';
import { processEvent } from '../src/events';
import { sweepOnce } from '../src/sweeper';
import { createHarness, pricingAutomation } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.pool.end());

describe('the pricing automation', () => {
  it('runs end to end: reply, DM, wait, link', async () => {
    await h.createPricingAutomation();

    await h.comment('Pricing?');
    await h.settle();

    expect(h.platform.sent.map((m) => m.kind)).toEqual(['comment_reply', 'dm']);
    expect(h.sentTexts()).toEqual(['Sent you a DM!', "What's your email?"]);
    expect((await h.executions())[0]).toMatchObject({ status: 'waiting', step_index: 2 });

    await h.dm('ana@example.com');
    await h.settle();

    expect(h.sentTexts().at(-1)).toBe('Thanks ana@example.com! Link: https://example.com/pricing');
    expect((await h.executions())[0]).toMatchObject({ status: 'completed', wait_deadline: null });
    const contact = await h.pool.query('SELECT email FROM contacts');
    expect(contact.rows[0].email).toBe('ana@example.com');
  });

  it('is already waiting before the first message is sent', async () => {
    await h.createPricingAutomation();
    const { eventId } = await h.comment('pricing');
    await processEvent(h.deps, eventId); // the sender has not run yet

    expect(h.platform.sent).toHaveLength(0);
    expect((await h.executions())[0].status).toBe('waiting');
    expect((await h.actions()).map((a) => a.status)).toEqual(['pending', 'pending']);
  });



});

describe('invalid replies', () => {
  it('asks again, then continues once the email is valid', async () => {
    await h.createPricingAutomation();
    await h.comment('pricing');
    await h.settle();

    await h.dm('not sure');
    await h.settle();
    expect(h.sentTexts().at(-1)).toBe('Please send a valid email.');
    expect((await h.executions())[0].status).toBe('waiting');

    await h.dm('ok: ana@example.com');
    await h.settle();
    expect((await h.executions())[0].status).toBe('completed');
    expect(h.sentTexts()).toHaveLength(4);
  });

  it('fails the execution after the allowed attempts', async () => {
    await h.createPricingAutomation();
    await h.comment('pricing');
    await h.settle();

    for (const text of ['no', 'nope', 'never']) {
      await h.dm(text);
      await h.settle();
    }

    expect((await h.executions())[0].status).toBe('failed');
    // Reply, first DM and two re-prompts. The third invalid reply ends it silently.
    expect(h.sentTexts()).toHaveLength(4);

    await h.dm('ana@example.com'); // too late
    await h.settle();
    expect(h.sentTexts()).toHaveLength(4);
  });
});

describe('timeouts', () => {
  it('expires a wait whose deadline has passed and ignores a late reply', async () => {
    await h.createPricingAutomation();
    await h.comment('pricing');
    await h.settle();
    await h.pool.query(`UPDATE executions SET wait_deadline = now() - interval '1 minute'`);

    const swept = await sweepOnce(h.deps, { staleAfterSeconds: 0 });
    expect(swept.expired).toBe(1);
    expect((await h.executions())[0].status).toBe('expired');

    await h.dm('ana@example.com');
    await h.settle();
    expect(h.sentTexts()).toHaveLength(2);
  });

});

describe('editing', () => {
  it('keeps a live conversation on the version it started with', async () => {
    const { id } = await h.createPricingAutomation();
    await h.comment('pricing');
    await h.settle();

    await updateDefinition(h.pool, id, {
      ...pricingAutomation,
      steps: [{ type: 'reply_to_comment', text: 'A completely different automation' }],
    });

    await h.dm('ana@example.com');
    await h.settle();
    expect(h.sentTexts().at(-1)).toBe('Thanks ana@example.com! Link: https://example.com/pricing');

    // A new commenter gets the new version.
    await h.comment('pricing', { fromUserId: 'user_2' });
    await h.settle();
    expect(h.sentTexts().at(-1)).toBe('A completely different automation');
  });


});
