import { expect, it } from 'vitest';
import { headline, type PartState, partsLeft } from './automation-parts.js';

const live: PartState = { state: 'live' };
const open: PartState = { state: 'open' };
const working: PartState = { state: 'working' };
const stopped: PartState = { state: 'stopped', problem: { code: 'x', message: 'X' } };
const waiting = (waitingFor: 'owner' | 'phone_number' | 'admin'): PartState => ({
  state: 'waiting',
  waitingFor,
});

it('lists the parts that are not live, and none a request does not have', () => {
  expect(partsLeft({})).toEqual([]);
  expect(partsLeft({ plan: open, voice: live, phone: waiting('admin') })).toEqual([
    'phone',
    'plan',
  ]);
  expect(partsLeft({ voice: live, plan: live })).toEqual([]);
});

it('reports the most pressing part for the whole request', () => {
  expect(headline({ voice: live, plan: open })).toBeNull();
  expect(headline({ voice: live })).toBeNull();
  expect(headline({ phone: waiting('admin'), plan: open })).toEqual(waiting('admin'));
  expect(headline({ phone: waiting('phone_number'), plan: waiting('owner') })).toEqual(
    waiting('owner'),
  );
  expect(headline({ phone: waiting('phone_number'), plan: working })).toEqual(working);
  expect(headline({ phone: working, plan: stopped })).toEqual(stopped);
});
