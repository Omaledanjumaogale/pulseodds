import { describe, it, expect } from 'vitest';
import { referralCodeFor, REFERRAL_RATE } from '../../convex/referrals';

describe('PulseOdds referral codes', () => {
  it('derives a stable PO code from the account email', async () => {
    const a = await referralCodeFor('Owner@Example.test');
    const b = await referralCodeFor('owner@example.test');
    expect(a).toBe(b);
    expect(a).toMatch(/^PO-[A-Z2-9]{8}$/);
  });

  it('gives different accounts different codes', async () => {
    const a = await referralCodeFor('a@example.test');
    const b = await referralCodeFor('b@example.test');
    expect(a).not.toBe(b);
  });

  it('matches the ecosystem-wide 25% lifetime rate', () => {
    expect(REFERRAL_RATE).toBe(0.25);
  });
});
