// Who a Meta (Pixel / Conversions API) event is about: the one place the engine
// formats and hashes the customer details it sends, for the browser's events and the
// server's alike, so the same buyer gives the same values everywhere.
// Meta's rules (Customer Information Parameters): a phone with its country code, digits
// only (01712345678 → 8801712345678); every value trimmed, lowercased, then SHA-256.
// No imports: the shop pages use it too (src/lib/metaTracking.ts).

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Already a SHA-256 hash (as the browser keeps a returning buyer's details). */
export function isHashed(value: string): boolean {
  return SHA256_HEX.test(value);
}

/** A phone as Meta matches it: digits with the country code, no leading zeros. */
export function metaPhone(raw?: string | null): string | undefined {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2); // 00 880 … (international prefix)
  let m: RegExpMatchArray | null;
  if ((m = digits.match(/^(?:880|88)?0?(1[3-9]\d{8})$/))) return `880${m[1]}`; // Bangladesh mobile
  digits = digits.replace(/^0+/, "");
  return digits.length >= 8 ? digits : undefined;
}

/** A Bangladesh number, for the `country` match key. */
export function isBdPhone(phone?: string): boolean {
  return !!phone && /^8801\d{9}$/.test(phone);
}

export async function sha256(value: string): Promise<string> {
  const data = new TextEncoder().encode(value.trim().toLowerCase());
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hash a value unless it already is a hash (never hashed twice). */
async function hashOnce(value?: string | null): Promise<string | undefined> {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v) return undefined;
  return isHashed(v) ? v : sha256(v);
}

export interface MetaCustomer {
  em?: string | null;
  ph?: string | null;
  fn?: string | null;
  ln?: string | null;
  /** The engine's own id for the buyer; the phone stands for it when not given. */
  external_id?: string | null;
  /** Two letters (bd), or its hash; a Bangladesh phone gives it by itself. */
  country?: string | null;
  fbp?: string | null;
  fbc?: string | null;
  client_ip?: string | null;
  client_user_agent?: string | null;
}

/** Meta's `user_data`: hashed details plus the browser ids. */
export async function metaUserData(c: MetaCustomer): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const rawPhone = String(c.ph ?? "").trim().toLowerCase();
  const phone = rawPhone && !isHashed(rawPhone) ? metaPhone(rawPhone) : undefined;
  const ph = phone ? await sha256(phone) : isHashed(rawPhone) ? rawPhone : undefined;
  const em = await hashOnce(c.em);
  const fn = await hashOnce(c.fn);
  const ln = await hashOnce(c.ln);
  const externalId = (await hashOnce(c.external_id)) ?? ph;
  if (em) out.em = [em];
  if (ph) out.ph = [ph];
  if (fn) out.fn = [fn];
  if (ln) out.ln = [ln];
  if (externalId) out.external_id = [externalId];
  const country = (await hashOnce(c.country)) ?? (isBdPhone(phone) ? await sha256("bd") : undefined);
  if (country) out.country = [country];
  if (c.fbp) out.fbp = c.fbp;
  if (c.fbc) out.fbc = c.fbc;
  if (c.client_ip) out.client_ip_address = c.client_ip;
  if (c.client_user_agent) out.client_user_agent = c.client_user_agent;
  return out;
}

/** The hashed details a browser may keep after an order, to match the buyer's next visits. */
export async function metaMatchToKeep(c: { em?: string | null; ph?: string | null }): Promise<{ em?: string; ph?: string; country?: string } | null> {
  const phone = metaPhone(c.ph);
  const ph = phone ? await sha256(phone) : undefined;
  const em = await hashOnce(c.em);
  if (!ph && !em) return null;
  return {
    ...(em ? { em } : {}),
    ...(ph ? { ph } : {}),
    ...(isBdPhone(phone) ? { country: await sha256("bd") } : {}),
  };
}

const STAFF_ORIGINS = ["office", "exchange", "giveaway", "reseller", "reseller_application_fee"];

/**
 * A customer's order from the shop's website or app, not one the staff made (manual, manual+…,
 * office sale, exchange, giveaway) and not one placed from the admin's pages.
 */
export function fromWebsite(order: { event_source_url?: string | null; order_origin?: string | null }): boolean {
  const origin = String(order.order_origin || "website");
  if (origin.startsWith("manual") || STAFF_ORIGINS.includes(origin)) return false;
  return !/\/admin(\/|\?|#|$)/.test(String(order.event_source_url || ""));
}

const CONFIRMED = ["confirmed", "scheduled", "shipped", "delivered", "office_sell"];

/**
 * The Meta events of one call of track-conversion. `stage` is "purchase" when the order is
 * placed, else the status it reached (confirmed, shipped, delivered, cancelled, returned).
 * A website order: "OrderPlaced" when placed; "Purchase" once it is confirmed (or shipped /
 * delivered first; a paid order is confirmed when placed), under the id the Pixel of a shop
 * without CAPI and older orders used; its own event for each status. A staff order: its status
 * events only. `row` names the conversions_sent row, so nothing sent is sent again.
 */
export function metaOrderEvents(
  stage: string,
  order: { order_number?: string | null; id: string; status?: string | null; event_source_url?: string | null; order_origin?: string | null },
): Array<{ row: string; name: string; id: string }> {
  const ref = order.order_number || order.id;
  const web = fromWebsite(order);
  const out: Array<{ row: string; name: string; id: string }> = [];
  const purchase = { row: "purchase", name: "Purchase", id: `purchase_${ref}` };
  if (stage === "purchase") {
    if (web) out.push({ row: "placed", name: "OrderPlaced", id: `placed_${ref}` });
    if (web && CONFIRMED.includes(String(order.status))) out.push(purchase);
    return out;
  }
  if (web && ["confirmed", "shipped", "delivered"].includes(stage)) out.push(purchase);
  out.push({ row: stage, name: `Order${stage.charAt(0).toUpperCase()}${stage.slice(1)}`, id: `${stage}_${ref}` });
  return out;
}

/** How long a Meta Test Event Code stays on after it is saved. */
export const TEST_CODE_HOURS = 24;

/**
 * The Test Event Code to send, if it is still on. With a test code Meta keeps the events in
 * Test Events and does not count them for ads, so one left behind would hide every sale: it
 * works for a day from when it was saved (the settings row's updated_at), then it is off.
 */
export function liveTestCode(code?: string | null, savedAt?: string | null, now = Date.now()): string | undefined {
  const c = (code || "").trim();
  if (!c || !savedAt) return undefined;
  const at = Date.parse(savedAt);
  if (!Number.isFinite(at)) return undefined;
  return now - at < TEST_CODE_HOURS * 3600_000 ? c : undefined;
}

/** An order status → the step it tells the ad platforms (the same as public.order_status_conversion). */
export function stageOfStatus(status?: string | null): string | undefined {
  return ({
    confirmed: "confirmed",
    scheduled: "confirmed",
    shipped: "shipped",
    delivered: "delivered",
    office_sell: "delivered",
    cancelled: "cancelled",
    delivery_failed: "cancelled",
    paid_return: "returned",
  } as Record<string, string>)[String(status)];
}
