// How the engine formats and hashes a buyer for Meta (supabase/functions/_shared/metaMatch.ts).
// `npx vitest run src/lib/metaMatch.test.ts`
import { describe, expect, it } from 'vitest';
import { isHashed, liveTestCode, metaMatchToKeep, metaOrderEvents, metaPhone, metaUserData, sha256, stageOfStatus } from '../../supabase/functions/_shared/metaMatch';

describe('metaPhone', () => {
  it('gives a Bangladesh mobile its country code, in every way it is typed', () => {
    for (const p of ['01712345678', '+8801712345678', '8801712345678', '+88 017-1234-5678', '1712345678', '0088 01712345678', '881712345678']) {
      expect(metaPhone(p)).toBe('8801712345678');
    }
  });

  it('keeps another country\'s number with its code, and drops what is no number', () => {
    expect(metaPhone('+44 7911 123456')).toBe('447911123456');
    expect(metaPhone('')).toBeUndefined();
    expect(metaPhone('123')).toBeUndefined();
    expect(metaPhone(null)).toBeUndefined();
  });
});

describe('metaUserData', () => {
  it('hashes the formatted phone, and gives it as the buyer id and Bangladesh as the country', async () => {
    const u = await metaUserData({ ph: '01712345678', fbp: 'fb.1.1.2', client_ip: '1.2.3.4' });
    const ph = await sha256('8801712345678');
    expect(u.ph).toEqual([ph]);
    expect(u.external_id).toEqual([ph]);
    expect(u.country).toEqual([await sha256('bd')]);
    expect(u.fbp).toBe('fb.1.1.2');
    expect(u.client_ip_address).toBe('1.2.3.4');
  });

  it('never hashes a hash twice, as a returning buyer\'s kept details are', async () => {
    const kept = await metaMatchToKeep({ ph: '+8801712345678', em: ' Ana@Mail.com ' });
    expect(kept?.ph && isHashed(kept.ph)).toBe(true);
    const u = await metaUserData({ ph: kept?.ph, em: kept?.em, country: kept?.country });
    const fresh = await metaUserData({ ph: '01712345678', em: 'ana@mail.com' });
    expect(u.ph).toEqual(fresh.ph);
    expect(u.em).toEqual(fresh.em);
    expect(u.country).toEqual(fresh.country);
    expect(u.external_id).toEqual(fresh.external_id);
  });

  it('sends nothing for empty details', async () => {
    expect(await metaUserData({})).toEqual({});
    expect(await metaMatchToKeep({})).toBeNull();
  });
});

describe('metaOrderEvents', () => {
  const web = { id: 'o1', order_number: 'SD1001', status: 'pending', event_source_url: 'https://shop.coreshop.app/checkout' };
  const names = (stage: string, o: Parameters<typeof metaOrderEvents>[1]) => metaOrderEvents(stage, o).map(e => `${e.name}:${e.id}`);

  it('a placed order is no sale yet; confirmed makes it one, under the Pixel\'s own id', () => {
    expect(names('purchase', web)).toEqual(['OrderPlaced:placed_SD1001']);
    expect(names('confirmed', web)).toEqual(['Purchase:purchase_SD1001', 'OrderConfirmed:confirmed_SD1001']);
  });

  it('a paid order is a sale when placed; shipped or delivered first count too', () => {
    expect(names('purchase', { ...web, status: 'confirmed' })).toEqual(['OrderPlaced:placed_SD1001', 'Purchase:purchase_SD1001']);
    expect(names('delivered', web)).toEqual(['Purchase:purchase_SD1001', 'OrderDelivered:delivered_SD1001']);
  });

  it('a cancelled or returned order sends its own status, never a sale', () => {
    expect(names('cancelled', web)).toEqual(['OrderCancelled:cancelled_SD1001']);
    expect(names('returned', web)).toEqual(['OrderReturned:returned_SD1001']);
  });

  it('an order the staff made is not the website\'s: its status events only', () => {
    for (const staff of [
      { ...web, event_source_url: 'https://www.coreshop.app/admin/orders' },
      { ...web, event_source_url: null, order_origin: 'manual+facebook' },
      { ...web, event_source_url: null, order_origin: 'office' },
    ]) {
      expect(names('purchase', staff)).toEqual([]);
      expect(names('confirmed', staff)).toEqual(['OrderConfirmed:confirmed_SD1001']);
    }
  });

  it('a customer\'s order from the app or an ad link is the website\'s too', () => {
    expect(names('confirmed', { ...web, event_source_url: null, order_origin: 'website' })[0]).toBe('Purchase:purchase_SD1001');
    expect(names('confirmed', { ...web, order_origin: 'google' })[0]).toBe('Purchase:purchase_SD1001');
  });
});

describe('liveTestCode', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  it('a test code works for a day after it is saved, then events count for real', () => {
    expect(liveTestCode('TEST81669', '2026-12-30T01:00:00Z', now)).toBe('TEST81669');
    expect(liveTestCode('TEST81669', '2026-12-29T11:59:00Z', now)).toBeUndefined();
    expect(liveTestCode('TEST81669', null, now)).toBeUndefined();
    expect(liveTestCode('  ', '2026-12-30T11:00:00Z', now)).toBeUndefined();
  });
});

describe('stageOfStatus', () => {
  it('matches the database trigger', () => {
    expect(['confirmed', 'scheduled', 'shipped', 'delivered', 'office_sell', 'cancelled', 'delivery_failed', 'paid_return', 'pending'].map(stageOfStatus))
      .toEqual(['confirmed', 'confirmed', 'shipped', 'delivered', 'delivered', 'cancelled', 'cancelled', 'returned', undefined]);
  });
});
