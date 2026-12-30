// Meta (Facebook) Pixel + CAPI Tracking
// Debug: set window.META_DEBUG = true in console
// GDPR: set window.__META_CONSENT = true to allow firing

import { supabase } from '@/integrations/supabase/client';
import { getFbc, getFbp } from '@/lib/trackingIds';
import { metaMatchToKeep } from '../../supabase/functions/_shared/metaMatch';

declare global {
  interface Window {
    fbq: (...args: any[]) => void;
    _fbq: any;
    META_DEBUG?: boolean;
    __META_CONSENT?: boolean;
  }
}

let _pixelInitialized = false;
let _pixelId = '';
let _capiEnabled = false;

// Store settings (pixel id, CAPI on/off) load asynchronously. Any trackMetaEvent
// call that happens before that resolves used to be silently dropped — no queue,
// no retry. Queue calls until settings are known, then flush once in order.
let _settingsReady = false;
let _pendingCalls: Array<() => void> = [];
let _readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;

/** Called once store-settings-driven pixel/CAPI init has run (success or not). */
export function markTrackingReady() {
  if (_settingsReady) return;
  _settingsReady = true;
  if (_readyFallbackTimer) {
    clearTimeout(_readyFallbackTimer);
    _readyFallbackTimer = null;
  }
  const queued = _pendingCalls;
  _pendingCalls = [];
  queued.forEach(fn => fn());
}

function queueUntilReady(fn: () => void) {
  _pendingCalls.push(fn);
  // Safety net: if settings never resolve (network failure etc.), don't hold
  // events forever — flush best-effort after 5s so nothing is silently lost.
  if (!_readyFallbackTimer) {
    _readyFallbackTimer = setTimeout(markTrackingReady, 5000);
  }
}

// A buyer who ordered on this device before: their phone and email, hashed only (never the
// number itself), so Meta knows them on the next visit too — on the Pixel from its first
// start (its advanced matching) and on the server's events. Each shop's site keeps its own.
const MATCH_KEY = 'core_meta_match_v1';
type KeptMatch = { em?: string; ph?: string; country?: string };

function keptMatch(): KeptMatch {
  try {
    const v = JSON.parse(localStorage.getItem(MATCH_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function keepMatch(userData?: MetaUserData) {
  if (!userData?.ph && !userData?.em) return;
  metaMatchToKeep({ ph: userData.ph, em: userData.em })
    .then(m => { if (m) localStorage.setItem(MATCH_KEY, JSON.stringify(m)); })
    .catch(() => {});
}

export function initMetaPixel(pixelId: string) {
  if (!pixelId || _pixelInitialized) return;
  _pixelId = pixelId;

  // Load FB Pixel SDK
  if (!window.fbq) {
    const n: any = (window.fbq = function (...args: any[]) {
      n.callMethod ? n.callMethod.apply(n, args) : n.queue.push(args);
    });
    if (!window._fbq) window._fbq = n;
    n.push = n;
    n.loaded = true;
    n.version = '2.0';
    n.queue = [];
    const t = document.createElement('script');
    t.async = true;
    t.src = 'https://connect.facebook.net/en_US/fbevents.js';
    const s = document.getElementsByTagName('script')[0];
    s?.parentNode?.insertBefore(t, s);
  }

  const kept = isConsentGiven() ? keptMatch() : {};
  const advanced = {
    ...(kept.em ? { em: kept.em } : {}),
    ...(kept.ph ? { ph: kept.ph, external_id: kept.ph } : {}),
    ...(kept.country ? { country: kept.country } : {}),
  };
  if (Object.keys(advanced).length) window.fbq('init', pixelId, advanced);
  else window.fbq('init', pixelId);
  _pixelInitialized = true;

  if (window.META_DEBUG) {
    console.log('%c[Meta Pixel] Initialized:', 'color: #1877F2; font-weight: bold;', pixelId);
  }
}

export function setCapiEnabled(enabled: boolean) {
  _capiEnabled = enabled;
}

function isConsentGiven(): boolean {
  return window.__META_CONSENT !== false;
}

interface MetaEventData {
  content_name?: string;
  content_ids?: string[];
  contents?: Array<{ id: string; quantity: number; item_price?: number }>;
  content_type?: string;
  currency?: string;
  value?: number;
  num_items?: number;
}

export interface MetaUserData {
  em?: string; // email (raw, or hashed when kept on the device)
  ph?: string; // phone (raw, or hashed when kept on the device)
  fn?: string; // raw first name
  ln?: string; // raw last name
  country?: string; // hashed, from a kept buyer
  fbp?: string;
  fbc?: string;
  client_user_agent?: string;
}

/**
 * Fire a Meta event on both Pixel (browser) and CAPI (server).
 * Uses a shared event_id for deduplication.
 * Pass a deterministic eventId for purchase-type events.
 */
export function trackMetaEvent(
  eventName: string,
  data: MetaEventData = {},
  userData?: MetaUserData,
  deterministicEventId?: string,
) {
  if (!isConsentGiven()) return;

  // Pixel/CAPI init depends on an async store-settings fetch. If this fires
  // before that resolves, queue it (with a fixed event_id so Pixel+CAPI still
  // dedup correctly) instead of silently dropping it.
  if (!_settingsReady) {
    const eventId = deterministicEventId || crypto.randomUUID();
    queueUntilReady(() => trackMetaEvent(eventName, data, userData, eventId));
    return;
  }

  const eventId = deterministicEventId || crypto.randomUUID();
  const eventTime = Math.floor(Date.now() / 1000);

  // Browser-side Pixel
  if (_pixelInitialized && window.fbq) {
    window.fbq('track', eventName, data, { eventID: eventId });
    if (window.META_DEBUG) {
      console.log(`%c[Meta Pixel] ${eventName}`, 'color: #1877F2; font-weight: bold;', { data, eventId });
    }
  }

  // Server-side CAPI: the Pixel's own browser ids go too, and a returning buyer's kept
  // details when this event has none (the server formats and hashes: _shared/metaMatch.ts).
  if (_capiEnabled) {
    const kept = userData?.ph || userData?.em ? {} : keptMatch();
    const enrichedUserData: MetaUserData = {
      ...(kept.ph ? { ph: kept.ph } : {}),
      ...(kept.em ? { em: kept.em } : {}),
      ...(kept.country ? { country: kept.country } : {}),
      ...userData,
      fbp: getFbp(),
      fbc: getFbc(),
      client_user_agent: userData?.client_user_agent || navigator.userAgent,
    };

    const capiPayload: any = {
      event_name: eventName,
      event_time: eventTime,
      event_id: eventId,
      user_data: enrichedUserData,
      custom_data: data,
      event_source_url: window.location.href,
    };

    supabase.functions.invoke('meta-capi', { body: capiPayload }).catch(err => {
      if (window.META_DEBUG) {
        console.error('[Meta CAPI] Error:', err);
      }
    });

    if (window.META_DEBUG) {
      console.log(`%c[Meta CAPI] ${eventName}`, 'color: #42B72A; font-weight: bold;', capiPayload);
      if (enrichedUserData.ph || enrichedUserData.em || enrichedUserData.fn) {
        console.log('%c[Meta] USER DATA OK', 'color: #22c55e; font-weight: bold;', enrichedUserData);
      }
    }
  }
}

// Convenience functions
export function trackMetaPageView() {
  if (!isConsentGiven() || !_pixelInitialized) return;
  window.fbq?.('track', 'PageView');
  if (window.META_DEBUG) {
    console.log('%c[Meta Pixel] PageView', 'color: #1877F2; font-weight: bold;');
  }
}

export function trackMetaViewContent(product: any, userData?: MetaUserData) {
  trackMetaEvent('ViewContent', {
    content_name: product.name_bn || product.name,
    content_ids: [product.id],
    content_type: 'product',
    currency: 'BDT',
    value: product.price,
  }, userData);
}

export function trackMetaAddToCart(product: any, quantity = 1, userData?: MetaUserData) {
  trackMetaEvent('AddToCart', {
    content_ids: [product.id],
    contents: [{ id: product.id, quantity }],
    content_type: 'product',
    currency: 'BDT',
    value: product.price * quantity,
  }, userData);
}

export function trackMetaInitiateCheckout(items: any[], value: number, userData?: MetaUserData) {
  trackMetaEvent('InitiateCheckout', {
    content_ids: items.map(i => i.id || i.product_id),
    contents: items.map(i => ({ id: i.id || i.product_id, quantity: i.quantity || i.qty || 1 })),
    content_type: 'product',
    currency: 'BDT',
    value,
    num_items: items.length,
  }, userData);
}

export function trackMetaAddPaymentInfo(value: number, userData?: MetaUserData) {
  trackMetaEvent('AddPaymentInfo', {
    currency: 'BDT',
    value,
  }, userData);
}

/**
 * A placed order. With CAPI: the Pixel's "OrderPlaced" (event id placed_{order number}),
 * Purchase comes from the server on confirm. Pixel only: Purchase (purchase_{order number}).
 */
export function trackMetaPurchase(
  orderId: string,
  items: any[],
  value: number,
  userData?: MetaUserData,
) {
  if (!isConsentGiven()) return;
  if (!_settingsReady) {
    queueUntilReady(() => trackMetaPurchase(orderId, items, value, userData));
    return;
  }
  keepMatch(userData);
  const data = {
    content_ids: items.map(i => i.id || i.product_id),
    contents: items.map(i => ({ id: i.id || i.product_id, quantity: i.quantity || i.qty || 1, item_price: i.price })),
    content_type: 'product',
    currency: 'BDT',
    value,
    num_items: items.length,
  };
  if (_capiEnabled) {
    // A shop with CAPI counts the sale when it confirms the order: the server sends Purchase
    // then (track-conversion). Now the Pixel tells only of the placed order, under the
    // server's own event id, so Meta keeps one.
    if (_pixelInitialized && window.fbq) {
      window.fbq('trackCustom', 'OrderPlaced', data, { eventID: `placed_${orderId}` });
      if (window.META_DEBUG) console.log('%c[Meta Pixel] OrderPlaced', 'color: #1877F2; font-weight: bold;', { orderId });
    }
    return;
  }
  // Pixel only (no CAPI token): the order is counted as it is placed, as before.
  trackMetaEvent('Purchase', data, userData, `purchase_${orderId}`);
}
