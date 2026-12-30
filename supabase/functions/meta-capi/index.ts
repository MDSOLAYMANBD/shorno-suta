import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { liveTestCode, metaUserData } from "../_shared/metaMatch.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

// Rate limiting, against a flood, not a shopper: one visitor sends a few events a page
// (product seen, cart, checkout), and on mobile data many people share one IP address,
// so a low cap dropped real shoppers' events just when ads brought more of them.
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 600;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  // Cleanup stale entries periodically
  if (rateLimitMap.size > 1000) {
    for (const [key, val] of rateLimitMap) {
      if (now > val.resetAt) rateLimitMap.delete(key);
    }
  }
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  entry.count++;
  return entry.count > RATE_LIMIT_MAX;
}

function getClientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("cf-connecting-ip") || "unknown";
}

// A browser-sent string, or nothing (a cap on its length).
const str = (v: unknown, n: number): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return new Response(JSON.stringify({ error: "Too many requests." }), {
      status: 429,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const body = await req.json();
    const {
      event_name,
      event_time,
      event_id,
      user_data = {},
      custom_data = {},
      event_source_url,
    } = body;

    // Validate event_name is a known Meta standard event
    const ALLOWED_EVENTS = [
      "PageView", "ViewContent", "AddToCart", "InitiateCheckout",
      "AddPaymentInfo", "Purchase", "Lead", "CompleteRegistration",
      "Search", "Contact",
    ];
    if (!event_name || typeof event_name !== "string" || !ALLOWED_EVENTS.includes(event_name)) {
      return new Response(JSON.stringify({ error: "Invalid event_name" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get settings from DB
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const supabase = createClient(supabaseUrl, supabaseKey);

    const { data: settingsRows } = await supabase
      .from("store_settings")
      .select("key, value, updated_at")
      .in("key", [
        "facebook_pixel_id",
        "meta_capi_access_token",
        "meta_test_event_code",
        "meta_capi_enabled",
      ]);

    const settings: Record<string, string> = {};
    let testCodeSavedAt = "";
    settingsRows?.forEach((r: any) => {
      settings[r.key] = r.value;
      if (r.key === "meta_test_event_code") testCodeSavedAt = r.updated_at ?? "";
    });

    const pixelId = settings.facebook_pixel_id;
    const accessToken = settings.meta_capi_access_token;
    // a test code works for a day, then events count for ads again
    const testEventCode = liveTestCode(settings.meta_test_event_code, testCodeSavedAt);

    if (!pixelId || !accessToken) {
      return new Response(
        JSON.stringify({ error: "Meta Pixel ID or CAPI token not configured" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // The buyer's details, formatted and hashed as the order's own event does
    // (_shared/metaMatch.ts); the IP and browser are the request's own.
    const hashedUserData = await metaUserData({
      em: str(user_data.em, 256),
      ph: str(user_data.ph, 64),
      fn: str(user_data.fn, 128),
      ln: str(user_data.ln, 128),
      external_id: str(user_data.external_id, 128),
      country: str(user_data.country, 64),
      fbp: str(user_data.fbp, 256),
      fbc: str(user_data.fbc, 256),
      client_ip: clientIp !== "unknown" ? clientIp : undefined,
      client_user_agent: str(user_data.client_user_agent, 512) || req.headers.get("user-agent") || undefined,
    });

    const eventPayload: any = {
      event_name,
      event_time: event_time || Math.floor(Date.now() / 1000),
      event_id: event_id || crypto.randomUUID(),
      action_source: "website",
      user_data: hashedUserData,
      custom_data,
    };

    // Add event_source_url if provided
    if (event_source_url) {
      eventPayload.event_source_url = event_source_url;
    }

    const requestBody: any = { data: [eventPayload] };
    if (testEventCode) {
      requestBody.test_event_code = testEventCode;
    }

    const url = `https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${accessToken}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    });

    const result = await response.json();

    return new Response(JSON.stringify({ success: true, result }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Meta CAPI error:", error);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
