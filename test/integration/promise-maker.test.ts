import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { evaluateDue } from '../../src/modules/promises/service.js';

/**
 * Owner report 2026-12-16: on the notification screens the admin cannot see who made a promise. A promise belongs
 * to the customer's assignee (`ownerId`, who follows it up), but it may be recorded by someone else (`createdBy`:
 * the branch manager, another staff member). The activity line named the owner as the actor and the broken-promise
 * inbox item named only the owner, so a promise recorded by someone else showed the wrong person or no maker.
 */
let t: TestApp;
let s: Seeded;
let customerId = '';

beforeAll(async () => {
  t = await createTestApp(); // 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  await deltaSync();
  customerId = (await getByErpId('100245'))!.id;
  await applyAssignments([{ customerId, assigneeId: s.fs1.id }]);
  // The branch manager records the promise for fs1's customer.
  const r = await (await as(t, '01700000002')).post('/promises', { clientId: randomUUID(), customerId, promisedDate: '2026-11-15', promisedAmountPoisha: 200_000 });
  expect(r.status).toBe(201);
});
afterAll(async () => t.close());

describe('who made the promise is shown to the office (FR-INB-004, FR-ACT)', () => {
  it('activity: the line names the person who recorded it, with the amount', async () => {
    const r = await (await as(t, '01700000001')).get('/activity?type=promise');
    expect(r.status).toBe(200);
    expectConforms('GET', '/activity', 200, r.body);
    expect(r.body.items[0]).toMatchObject({ type: 'promise', actor: { id: s.bm.id, name: { en: 'Manager A' } }, data: { promisedDate: '2026-11-15', promisedAmountPoisha: 200_000 } });
  });

  it('broken-promise inbox item: staff = who follows it up, maker = who recorded it (with name)', async () => {
    t.clock.advance(86_400_000);
    expect(await evaluateDue()).toBe(1);
    const r = await (await as(t, '01700000001')).get('/inbox?type=promise.broken');
    expect(r.status).toBe(200);
    expectConforms('GET', '/inbox', 200, r.body);
    expect(r.body.items[0].context).toMatchObject({ staff: { id: s.fs1.id, name: { en: 'Rakib Hasan' } }, maker: { id: s.bm.id, name: { en: 'Manager A' } } });
  });
});
