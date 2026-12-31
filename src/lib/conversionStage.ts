import { supabase } from '@/integrations/supabase/client';

// An order's status, as the ads see it: the server (track-conversion) sends Meta a Purchase
// when a website order is confirmed and every later status (shipped, delivered, cancelled,
// returned) as its own event. Every admin screen that changes a status calls this.
const CONVERSION_STAGE_MAP: Record<string, string> = {
  confirmed: 'confirmed',
  shipped: 'shipped',
  delivered: 'delivered',
  office_sell: 'delivered',
  cancelled: 'cancelled',
  delivery_failed: 'cancelled',
  paid_return: 'returned',
};

export function fireConversionStage(orderId: string, status: string) {
  const stage = CONVERSION_STAGE_MAP[status];
  if (!stage) return;
  supabase.functions.invoke('track-conversion', { body: { order_id: orderId, stage } }).catch(() => {});
}
