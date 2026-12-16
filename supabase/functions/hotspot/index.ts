// hotspot edge function — port of the Dream Hatcher Express routes to Deno.
// Providers: Squad + Paystack (payment switch via app_settings / PAYMENT_PROVIDER).
//
// Paths (after /functions/v1/hotspot):
//   GET  /                                  portal
//   GET  /pay/:plan                         start a purchase
//   POST /api/initialize-payment            JSON purchase init
//   POST /api/squad-webhook                 Squad webhook
//   GET  /squad-callback                    Squad return URL
//   POST /api/paystack-webhook              Paystack webhook
//   GET  /paystack-callback                 Paystack return URL
//   GET  /success                           credentials polling page
//   GET  /api/check-status?ref=             status poll
//   GET  /api/get-token?ref=                token by reference
//   GET  /api/check-token                   creds by one-time token
//   GET  /api/check-email?email=            creds by email
//   GET  /api/mikrotik-queue-text           (router) pending users
//   POST /api/mark-processed/:id            (router) mark created
//   GET  /api/expired-users                 (router) expired users
//   POST /api/mark-expired/:id              (router) mark expired
//   GET  /health

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import {
  handleCors,
  html,
  json,
  queryParams,
  rawBody,
  routePath,
  text,
} from "../_shared/cors.ts";
import { getSupabase } from "../_shared/supabase.ts";
import { handleAdmin } from "../_shared/admin.ts";
import { syncMikhmonUsers } from "../_shared/mikhmon.ts";
import { getPosBlocks, purgePosClient, resetPosState, syncPosClients } from "../_shared/pos.ts";

const PUBLIC_BASE = Deno.env.get("PUBLIC_BASE_URL") ||
  "https://pvslxeakzyhxfzlqakqg.supabase.co/functions/v1/hotspot";

// After payment, send the CUSTOMER back to the router's own hotspot portal
// (neutral URL). The portal already shows their credentials via /api/check-mac.
// (Do NOT send customers to the admin domain, and Supabase forces text/plain
// on function HTML, so we don't serve the page from the function either.)
const SUCCESS_PAGE = Deno.env.get("SUCCESS_PAGE_URL") || "http://192.168.88.1/login";

const planConfig: Record<string, { amount: number; code: string; duration: string; label: string }> = {
  daily: { amount: 300, code: "24hr", duration: "24 Hours", label: "Daily" },
  "3day": { amount: 900, code: "3d", duration: "3 Days", label: "3-Day" },
  "5day": { amount: 1500, code: "5d", duration: "5 Days", label: "5-Day" },
  weekly: { amount: 2000, code: "7d", duration: "7 Days", label: "Weekly" },
  "2week": { amount: 3500, code: "14d", duration: "14 Days", label: "2-Week" },
  monthly: { amount: 5000, code: "30d", duration: "30 Days", label: "Monthly" },
};

const amountToPlan: Record<number, string> = {
  300: "24hr",
  900: "3d",
  1000: "3d", // legacy pre-2026-11-04 amount; keep pending webhooks valid
  1500: "5d",
  2000: "7d",
  3500: "14d",
  5000: "30d",
};

// ---------- helpers ----------
function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}
function generatePassword(length = 8): string {
  return hex(randBytes(length)).slice(0, length);
}
function oneTimeToken(): string {
  return hex(randBytes(32));
}
function generatePaymentReference(length = 10): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const b = randBytes(length);
  let r = "";
  for (let i = 0; i < length; i++) r += chars[b[i] % chars.length];
  return r;
}
// Squad's verify endpoint does not echo payment metadata, so we carry the
// device MAC inside the transaction reference itself. This lets the browser
// callback and check-status reconstruct the order if the webhook is late or missing.
function macToHex(mac?: string): string {
  const h = String(mac || "").replace(/[^0-9a-fA-F]/g, "");
  return h.length >= 12 ? h.slice(0, 12).toUpperCase() : "";
}
function parseSquadMac(ref: string): string {
  const body = String(ref || "");
  if (body.startsWith("SQ") && body.length >= 14) {
    const h = body.slice(2, 14);
    if (/^[0-9A-Fa-f]{12}$/.test(h)) {
      const parts = h.toUpperCase().match(/.{2}/g);
      if (parts) return parts.join(":");
    }
  }
  return "unknown";
}
function expiryFromPlan(code: string): Date {
  const map: Record<string, number> = { "24hr": 24, "3d": 72, "5d": 120, "7d": 168, "14d": 336, "30d": 720 };
  const hours = map[code] ?? 24;
  return new Date(Date.now() + hours * 60 * 60 * 1000);
}
async function hmacHex(secret: string, message: string, hash = "SHA-512"): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return hex(new Uint8Array(sig));
}

async function logActivity(
  source: string,
  message: string,
  opts: { level?: string; ref?: string; username?: string; mac?: string } = {},
): Promise<void> {
  try {
    await getSupabase().from("activity_log").insert({
      source,
      message,
      level: opts.level || "info",
      ref: opts.ref || null,
      username: opts.username || null,
      mac: opts.mac || null,
    });
  } catch (_) { /* never fail the main flow for logging */ }
}

// Payment providers require a valid email address. If the customer only gave a
// phone number, we synthesise a placeholder email so the charge can proceed;
// the real phone is stored on the order and in provider metadata.
function contactEmail(email?: string, phone?: string): string {
  if (email) return email;
  if (phone) return `${phone.replace(/[^0-9]/g, "")}@dreamhatcher.ink`;
  return "customer@dreamhatcher.com";
}

// ---------- payment providers ----------
function squadBaseUrl(): string {
  const secret = Deno.env.get("SQUAD_SECRET_KEY") || "";
  return Deno.env.get("SQUAD_BASE_URL") ||
    (secret.startsWith("sandbox_") ? "https://sandbox-api-d.squadco.com" : "https://api-d.squadco.com");
}

async function initSquad(
  { email, phone, amount, plan, mac }: { email?: string; phone?: string; amount: number; plan: string; mac?: string },
): Promise<{ checkoutUrl: string; paymentReference: string }> {
  const base = squadBaseUrl();
  const secret = Deno.env.get("SQUAD_SECRET_KEY")!;
  const macHex = macToHex(mac);
  const reference = "SQ" + macHex + generatePaymentReference(macHex ? 6 : 10);
  const res = await fetch(`${base}/transaction/initiate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
    body: JSON.stringify({
      amount: Math.round(amount * 100),
      email: contactEmail(email, phone),
      currency: "NGN",
      initiate_type: "inline",
      transaction_ref: reference,
      customer_name: "WiFi Customer",
      callback_url: `${PUBLIC_BASE}/squad-callback`,
      payment_channels: ["card", "bank", "ussd", "transfer"],
      metadata: { site: "london", mac_address: mac || "unknown", plan, phone: phone || "" },
      pass_charge: false,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data?.data?.checkout_url) {
    throw new Error(`squad init failed: ${data?.message || JSON.stringify(data)}`);
  }
  return { checkoutUrl: data.data.checkout_url, paymentReference: reference };
}

async function initPaystack(
  { email, phone, amount, plan, mac }: { email?: string; phone?: string; amount: number; plan: string; mac?: string },
): Promise<{ checkoutUrl: string; paymentReference: string }> {
  const secret = Deno.env.get("PAYSTACK_SECRET_KEY")!;
  const res = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
    body: JSON.stringify({
      amount: Math.round(amount * 100),
      email: contactEmail(email, phone),
      currency: "NGN",
      callback_url: `${PUBLIC_BASE}/paystack-callback`,
      metadata: { mac_address: mac || "unknown", plan, phone: phone || "" },
    }),
  });
  const data = await res.json();
  if (!res.ok || !data?.data?.authorization_url) {
    throw new Error(`paystack init failed: ${data?.message || JSON.stringify(data)}`);
  }
  return { checkoutUrl: data.data.authorization_url, paymentReference: data.data.reference };
}

async function getActiveProvider(): Promise<string> {
  const fallback = (Deno.env.get("PAYMENT_PROVIDER") || "squad").toLowerCase();
  try {
    const { data } = await getSupabase()
      .from("app_settings").select("value").eq("key", "payment_provider").maybeSingle();
    if (data?.value) return String(data.value).toLowerCase();
  } catch (_) { /* ignore */ }
  return fallback;
}

// Which contact field the customer portal should collect: "phone" or "email".
// Controlled from the admin dashboard; defaults to phone.
async function getContactMethod(): Promise<string> {
  try {
    const { data } = await getSupabase().from("app_settings").select("value").eq("key", "contact_method").maybeSingle();
    const v = String(data?.value || "").toLowerCase();
    if (v === "phone" || v === "email") return v;
  } catch (_) { /* ignore */ }
  return "phone";
}

async function initPayment(args: { email?: string; phone?: string; amount: number; plan: string; mac?: string }) {
  const provider = await getActiveProvider();
  return provider === "paystack" ? await initPaystack(args) : await initSquad(args);
}

// ---------- queue insertion ----------
const VALID_PLANS = new Set(["24hr", "3d", "5d", "7d", "14d", "30d"]);

/** Accept a plan code, a portal slug, or fall back to the charged amount. */
function normalizePlan(raw: unknown, amountNaira: number): string {
  const code = String(raw || "");
  if (VALID_PLANS.has(code)) return code;
  const byAmount = amountToPlan[amountNaira] || "";
  return VALID_PLANS.has(byAmount) ? byAmount : "";
}

// 8 hex chars from crypto.randomBytes => ~4.3 billion usernames. The old
// `dht` + last-5-digits-of-ms scheme collided (two real collisions are in
// production: dht90172, dht96753) and a collision made the router skip
// creation while still marking the payment processed.
function newMikrotikUsername(): string {
  return "dht" + hex(randBytes(4));
}

/**
 * Insert a paid order into the provisioning queue.
 *
 * This MUST throw when the row was not written. The old version ignored the
 * insert error, logged "Queued", and returned 200 to Paystack, so a failed
 * write lost the customer permanently and Paystack never retried.
 */
async function enqueue(
  { ref, email, phone, planCode, mac, provider = "Squad" }: { ref: string; email?: string; phone?: string; planCode: string; mac?: string; provider?: string },
): Promise<void> {
  const supabase = getSupabase();
  if (!VALID_PLANS.has(planCode)) throw new Error(`invalid plan code: ${planCode}`);

  let lastError = "unknown error";
  for (let attempt = 0; attempt < 3; attempt++) {
    const username = newMikrotikUsername();
    const password = generatePassword();
    const token = oneTimeToken();
    const expiresAt = expiryFromPlan(planCode);
    const { error } = await supabase.from("payment_queue").insert({
      transaction_id: ref,
      customer_email: email || phone || "unknown@example.com",
      customer_phone: phone || "",
      plan: planCode,
      mikrotik_username: username,
      mikrotik_password: password,
      mac_address: mac || "unknown",
      status: "pending",
      expires_at: expiresAt.toISOString(),
      one_time_token: token,
    });
    if (!error) {
      console.log(`🙋 Queued ${username} | ${planCode} | MAC:${mac} | Ref:${ref}`);
      await logActivity("queue", `🙋 [${provider}] Queued ${username} | Plan: ${planCode} | MAC: ${mac} | Ref: ${ref}`, { ref, username, mac, level: "queue" });
      return;
    }
    lastError = error.message || error.code || "insert failed";
    // 23505 = unique_violation. If this reference is already queued, the
    // desired end state already exists; anything else (pkey, token) is retried.
    if (error.code === "23505") {
      const { data: existing } = await supabase
        .from("payment_queue").select("id").eq("transaction_id", ref).limit(1);
      if (existing && existing.length > 0) {
        console.log(`🙋 Ref ${ref} already queued`);
        return;
      }
      continue;
    }
    console.error(`queue insert failed (attempt ${attempt + 1}) for ${ref}: ${lastError}`);
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  throw new Error(`queue insert failed for ${ref}: ${lastError}`);
}

// ---------- payment reconciliation ----------
/** Ask Paystack directly whether a reference was actually charged. */
async function paystackVerify(ref: string): Promise<Record<string, any> | null> {
  const secret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
  if (!secret || !ref) return null;
  try {
    const res = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    if (!res.ok) {
      console.error(`paystack verify ${ref} -> HTTP ${res.status}`);
      return null;
    }
    const body = await res.json();
    if (body?.status === true && body?.data?.status === "success") return body.data;
  } catch (e) {
    console.error(`paystack verify ${ref} failed`, e);
  }
  return null;
}

/** Server-to-server confirmation with Squad (returns Squad's `data` when successful). */
async function verifySquad(ref: string): Promise<Record<string, any> | null> {
  const secret = Deno.env.get("SQUAD_SECRET_KEY") || "";
  if (!secret || !ref) return null;
  try {
    const res = await fetch(`${squadBaseUrl()}/transaction/verify/${encodeURIComponent(ref)}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    if (!res.ok) {
      console.error(`squad verify ${ref} -> HTTP ${res.status}`);
      return null;
    }
    const body = await res.json();
    const d = body?.data;
    if (d && String(d.transaction_status || "").toLowerCase() === "success") return d;
  } catch (e) {
    console.error(`squad verify ${ref} failed`, e);
  }
  return null;
}

/**
 * Idempotent safety net: if a reference has no queue row, verify it with the
 * payment provider and create the order when the charge is successful.
 * Covers lost/failed/late webhooks for BOTH Paystack and Squad.
 */
async function ensureQueued(ref: string, reason: string): Promise<"existing" | "created" | "missing"> {
  if (!ref) return "missing";
  const supabase = getSupabase();
  const { data: existing } = await supabase
    .from("payment_queue").select("id").eq("transaction_id", ref).limit(1);
  if (existing && existing.length > 0) return "existing";

  if (/^SQ/i.test(ref)) {
    const sq = await verifySquad(ref);
    if (!sq) return "missing";
    const amountNaira = Number(sq.transaction_amount ?? sq.amount ?? 0) / 100;
    const planCode = normalizePlan(undefined, amountNaira);
    if (!planCode) {
      await logActivity("reconcile", `Paid Squad ref ${ref} has unknown amount (${amountNaira})`, { ref, level: "error" });
      return "missing";
    }
    const email = String(sq.email || sq.customer_email || "");
    const m = email.match(/^(\d+)@dreamhatcher\.ink$/i);
    const phone = m ? m[1] : "";
    await enqueue({
      ref,
      email: phone ? "" : email,
      phone,
      planCode,
      mac: parseSquadMac(ref),
      provider: "Squad",
    });
    await logActivity("reconcile", `Recovered paid Squad transaction ${ref} via ${reason} -> ${planCode}`, { ref, level: "queue" });
    return "created";
  }

  const tx = await paystackVerify(ref);
  if (!tx) return "missing";
  const meta = (tx.metadata || {}) as Record<string, any>;
  const amountNaira = Number(tx.amount) / 100;
  const planCode = normalizePlan(meta.plan, amountNaira);
  if (!planCode) {
    await logActivity("reconcile", `Paid ref ${ref} has unknown plan/amount (${amountNaira})`, { ref, level: "error" });
    return "missing";
  }
  await enqueue({
    ref,
    email: meta.phone ? "" : tx.customer?.email,
    phone: String(meta.phone || tx.customer?.phone || ""),
    planCode,
    mac: String(meta.mac_address || "unknown"),
    provider: "Paystack",
  });
  await logActivity("reconcile", `Recovered paid transaction ${ref} via ${reason} -> ${planCode}`, { ref, level: "queue" });
  return "created";
}

/**
 * POST /api/reconcile-payments (API-key protected)
 * Body: { refs?: string[], since?: ISO8601 }
 * Creates queue rows for successful Paystack charges that are missing locally.
 */
async function reconcilePayments(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  const refs: string[] = Array.isArray(body?.refs) ? body.refs.map((r: unknown) => String(r)) : [];
  // No refs and no `since` => sweep the last 48 hours. This makes a scheduled
  // call with an empty body a complete safety net for lost webhooks.
  const since = typeof body?.since === "string" && body.since
    ? body.since
    : (refs.length === 0 ? new Date(Date.now() - 48 * 3600 * 1000).toISOString() : "");
  let checked = 0;
  let created = 0;
  let alreadyQueued = 0;
  let stillMissing = 0;

  const track = (result: "existing" | "created" | "missing") => {
    checked++;
    if (result === "created") created++;
    else if (result === "existing") alreadyQueued++;
    else stillMissing++;
  };

  for (const ref of refs) {
    try {
      track(await ensureQueued(ref, "manual-reconcile"));
    } catch (e) {
      console.error(`reconcile ${ref} failed`, e);
      checked++;
      stillMissing++;
    }
  }

  if (since) {
    const secret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
    if (!secret) return json({ success: false, error: "PAYSTACK_SECRET_KEY not set" }, 500);
    try {
      let page = 1;
      let pageCount = 1;
      do {
        const res = await fetch(
          `https://api.paystack.co/transaction?status=success&from=${encodeURIComponent(since)}&perPage=100&page=${page}`,
          { headers: { Authorization: `Bearer ${secret}` } },
        );
        const payload = await res.json();
        const list = Array.isArray(payload?.data) ? payload.data : [];
        pageCount = Number(payload?.meta?.pageCount) || 1;
        for (const tx of list) {
          try {
            track(await ensureQueued(String(tx.reference), "sweep"));
          } catch (e) {
            console.error(`sweep ${tx.reference} failed`, e);
            checked++;
            stillMissing++;
          }
        }
        page++;
      } while (page <= pageCount && page <= 25);
    } catch (e) {
      console.error("paystack sweep failed", e);
      return json({ success: false, error: "Paystack sweep failed", checked, created, already_queued: alreadyQueued, still_missing: stillMissing }, 500);
    }
  }

  return json({ success: true, checked, created, already_queued: alreadyQueued, still_missing: stillMissing });
}

function resolvePlan(raw?: string): { planCode: string; amount: number } | null {
  if (!raw) return null;
  if (planConfig[raw]) return { planCode: planConfig[raw].code, amount: planConfig[raw].amount };
  if (Object.values(planConfig).some((p) => p.code === raw)) {
    const p = Object.values(planConfig).find((x) => x.code === raw)!;
    return { planCode: p.code, amount: p.amount };
  }
  return null;
}

// ---------- route handlers ----------
function checkApiKey(req: Request): boolean {
  const key = req.headers.get("x-api-key") || queryParams(req).get("api_key");
  const expected = Deno.env.get("MIKROTIK_API_KEY") || "";
  return !!expected && key === expected;
}

async function mikhmonSync(req: Request): Promise<Response> {
  const body = await req.json().catch(() => null);
  if (!body || !Array.isArray(body.users)) {
    return json({ success: false, error: "users array required" }, 400);
  }
  if (body.mode !== "first-login") {
    return json({ success: false, error: "mode=first-login required" }, 400);
  }
  const active = Array.isArray(body.active) ? body.active.map(String) : [];
  const dryRun = queryParams(req).get("dry") === "1";
  try {
    const result = await syncMikhmonUsers(getSupabase(), body.users, {
      dryRun,
      firstLoginOnly: true,
      active,
    });
    const changed = result.created + result.updated + result.deleted + result.failed;
    if (!dryRun && changed > 0) {
      await logActivity(
        "mikhmon",
        `Mikhmon sync: ${result.created} new, ${result.updated} updated, ${result.deleted} free removed, ${result.skipped} skipped, ${result.failed} failed, ${result.unchanged} unchanged`,
        { level: "mikhmon" },
      );
    }
    return json({ success: true, dry: dryRun, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Mikhmon sync failed";
    console.error("Mikhmon sync error:", message);
    return json({ success: false, error: message }, 500);
  }
}

async function posSync(req: Request): Promise<Response> {
  const body = await req.json().catch(() => null);
  if (!body || !Array.isArray(body.clients)) {
    return json({ success: false, error: "clients array required" }, 400);
  }
  try {
    const result = await syncPosClients(getSupabase(), body.clients);
    return json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "POS sync failed";
    console.error("POS sync error:", message);
    return json({ success: false, error: message }, 500);
  }
}

async function posBlocks(): Promise<Response> {
  try {
    const result = await getPosBlocks(getSupabase());
    return json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "POS blocks failed";
    console.error("POS blocks error:", message);
    return json({ success: false, error: message }, 500);
  }
}

async function posReset(): Promise<Response> {
  try {
    const result = await resetPosState(getSupabase());
    return json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "POS reset failed";
    console.error("POS reset error:", message);
    return json({ success: false, error: message }, 500);
  }
}

async function posPurge(req: Request): Promise<Response> {
  const body = await req.json().catch(() => null);
  const mac = String(body?.mac ?? "").trim();
  if (!mac) return json({ success: false, error: "mac required" }, 400);
  try {
    const removed = await purgePosClient(getSupabase(), mac);
    return json({ success: true, removed });
  } catch (error) {
    const message = error instanceof Error ? error.message : "POS purge failed";
    return json({ success: false, error: message }, 500);
  }
}

async function mikrotikQueueText(): Promise<Response> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("payment_queue")
    .select("id, mikrotik_username, mikrotik_password, plan, mac_address, expires_at")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(5);
  if (error || !data || data.length === 0) return text("");
  const lines = data.map((r) => [
    r.mikrotik_username || "",
    r.mikrotik_password || "",
    r.plan || "",
    "00:00:00:00:00:00",
    r.expires_at ? new Date(r.expires_at).toISOString() : "",
    r.id,
  ].join("|"));
  await logActivity("mikrotik", `✒️ Preparing ${data.length} users for MikroTik`, { level: "mikrotik" });
  return text(lines.join("\n"));
}

async function markProcessed(idRaw: string): Promise<Response> {
  const id = parseInt((idRaw || "").split("|").pop() || "", 10);
  if (isNaN(id)) return json({ success: false, error: "Invalid ID" }, 400);
  await logActivity("mikrotik", `⌛ Processing mark-processed for: ${id}`, { level: "mikrotik" });
  const { data, error } = await getSupabase()
    .from("payment_queue")
    .update({ status: "processed", processed_at: new Date().toISOString() })
    .eq("id", id)
    .select("id");
  if (error) return json({ success: false, error: error.message }, 500);
  if (!data || data.length === 0) return json({ success: false, error: "User not found" }, 404);
  await logActivity("mikrotik", `✅ Successfully marked ${id} as processed`, { level: "mikrotik" });
  return json({ success: true, id });
}

async function expiredUsers(): Promise<Response> {
  const { data } = await getSupabase()
    .from("payment_queue")
    .select("id, mikrotik_username, mac_address, expires_at")
    .eq("status", "processed")
    .not("expires_at", "is", null)
    .lt("expires_at", new Date().toISOString())
    .limit(20);
  if (!data || data.length === 0) return text("");
  const lines = data.map((r) => [
    r.mikrotik_username || "unknown",
    "00:00:00:00:00:00",
    r.expires_at ? new Date(r.expires_at).toISOString() : "",
    r.id,
  ].join("|"));
  return text(lines.join("\n"));
}

async function markExpired(idRaw: string): Promise<Response> {
  const id = parseInt((idRaw || "").split("|").pop() || "", 10);
  if (isNaN(id) || id <= 0) return json({ success: false });
  const { data } = await getSupabase()
    .from("payment_queue")
    .update({ status: "expired" })
    .eq("id", id)
    .eq("status", "processed")
    .select("mikrotik_username");
  if (data && data.length > 0) {
    await logActivity("mikrotik", `Marked ${id} as expired`, { level: "expired" });
    return json({ success: true, id });
  }
  return json({ success: false });
}

async function checkStatus(ref: string): Promise<Response> {
  if (!ref) return json({ ready: false, message: "No reference provided" });
  const supabase = getSupabase();
  const select = "mikrotik_username, mikrotik_password, plan, status, mac_address, expires_at";
  let { data } = await supabase
    .from("payment_queue")
    .select(select)
    .eq("transaction_id", ref)
    .maybeSingle();
  // No local row: the webhook was lost or its insert failed. Ask Paystack and
  // create the order now. This is what makes a successful charge impossible to
  // lose, even after compensation has already been taken.
  if (!data) {
    try {
      if ((await ensureQueued(ref, "check-status")) === "created") {
        const again = await supabase
          .from("payment_queue").select(select).eq("transaction_id", ref).maybeSingle();
        data = again.data;
      }
    } catch (e) {
      console.error(`check-status recovery failed for ${ref}`, e);
    }
  }
  if (!data) return json({ ready: false, message: "Payment not found. Please wait..." });
  if (data.status === "processed") {
    return json({
      ready: true,
      username: data.mikrotik_username,
      password: data.mikrotik_password,
      plan: data.plan,
      expires_at: data.expires_at,
      message: "Credentials ready",
    });
  }
  return json({ ready: false, status: data.status, expires_at: data.expires_at, message: `Status: ${data.status} - Please wait...` });
}

async function getToken(ref: string): Promise<Response> {
  if (!ref) return json({ error: "No reference provided" }, 400);
  const { data } = await getSupabase()
    .from("payment_queue").select("one_time_token").eq("transaction_id", ref).maybeSingle();
  return json({ token: data?.one_time_token ?? null });
}

async function checkToken(req: Request): Promise<Response> {
  const token = req.headers.get("x-auth-token") || queryParams(req).get("token");
  if (!token) return json({ found: false });
  const { data } = await getSupabase()
    .from("payment_queue")
    .select("mikrotik_username, mikrotik_password, plan, status, expires_at")
    .eq("one_time_token", token)
    .eq("status", "processed")
    .gt("expires_at", new Date().toISOString())
    .limit(1);
  const row = data?.[0];
  if (!row) return json({ found: false });
  return json({
    found: true,
    username: row.mikrotik_username,
    password: row.mikrotik_password,
    plan: row.plan,
    expires_at: row.expires_at,
  });
}

async function checkMac(macRaw: string): Promise<Response> {
  const mac = (macRaw || "").trim().toUpperCase();
  if (!mac || mac === "UNKNOWN" || mac.length < 10) return json({ found: false });
  const { data } = await getSupabase()
    .from("payment_queue")
    .select("mikrotik_username, mikrotik_password, plan, status, expires_at, transaction_id")
    .eq("mac_address", mac)
    .in("status", ["pending", "processed"])
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
    .order("created_at", { ascending: false })
    .limit(1);
  const row = data?.[0];
  if (!row) return json({ found: false });
  if (row.status === "pending") {
    return json({ found: true, ready: false, message: "Account is being created, please wait..." });
  }
  return json({
    found: true,
    ready: true,
    username: row.mikrotik_username,
    password: row.mikrotik_password,
    plan: row.plan,
    expires: row.expires_at,
    reference: row.transaction_id,
  });
}

async function checkEmail(email: string): Promise<Response> {
  if (!email) return json({ error: "Email required" }, 400);
  const { data } = await getSupabase()
    .from("payment_queue")
    .select("mikrotik_username, mikrotik_password, plan, expires_at, one_time_token")
    .eq("customer_email", email)
    .eq("status", "processed")
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1);
  const row = data?.[0];
  if (!row) return json({ found: false, message: "No active account for this email." });
  return json({
    found: true,
    username: row.mikrotik_username,
    password: row.mikrotik_password,
    plan: row.plan,
    expires_at: row.expires_at,
    token: row.one_time_token,
  });
}

async function checkPhone(phoneRaw: string): Promise<Response> {
  const phone = (phoneRaw || "").replace(/[^0-9]/g, "");
  if (!phone) return json({ error: "Phone required" }, 400);
  const { data } = await getSupabase()
    .from("payment_queue")
    .select("mikrotik_username, mikrotik_password, plan, expires_at, one_time_token")
    .eq("customer_phone", phone)
    .eq("status", "processed")
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1);
  const row = data?.[0];
  if (!row) return json({ found: false, message: "No active account for this phone number." });
  return json({
    found: true,
    username: row.mikrotik_username,
    password: row.mikrotik_password,
    plan: row.plan,
    expires_at: row.expires_at,
    token: row.one_time_token,
  });
}

// ---------- success page ----------
function successPage(ref: string): string {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Payment Successful</title>
<style>
body{font-family:Arial,sans-serif;background:linear-gradient(135deg,#1a1a2e,#16213e);min-height:100vh;display:flex;align-items:center;justify-content:center;color:#fff;margin:0;padding:20px}
.c{background:rgba(255,255,255,.05);padding:30px;border-radius:20px;max-width:420px;width:100%;text-align:center;border:1px solid rgba(255,255,255,.1)}
.cred{background:rgba(255,255,255,.9);color:#000;padding:12px;border-radius:8px;margin:8px 0;font-family:monospace;font-size:18px;font-weight:bold;cursor:pointer}
.lbl{font-size:12px;color:#bbb;text-align:left}
.b{background:linear-gradient(135deg,#00c9ff,#92fe9d);color:#000;border:none;padding:14px 28px;border-radius:50px;font-weight:bold;cursor:pointer;margin-top:12px}
.sp{width:40px;height:40px;border:3px solid rgba(255,255,255,.1);border-top:3px solid #00c9ff;border-radius:50%;animation:s 1s linear infinite;margin:15px auto}
@keyframes s{to{transform:rotate(360deg)}}
.h{display:none}
</style></head><body><div class="c">
<div style="font-size:40px">🌐</div><h2 id="t">Creating your WiFi account...</h2>
<div class="sp" id="sp"></div>
<div id="loading"><p id="msg">Please wait...</p><p style="font-size:12px;color:#888">Ref: ${ref}</p></div>
<div id="creds" class="h">
<p>✅ Payment received</p>
<div class="lbl">Username</div><div class="cred" id="u">---</div>
<div class="lbl">Password</div><div class="cred" id="p">---</div>
<div class="lbl">Plan</div><div class="cred" id="pl">---</div>
<div class="lbl">Expires</div><div class="cred" id="ex">---</div>
<button class="b" onclick="go()">🚀 Auto-Login</button>
</div>
<div id="err" class="h"><p>Still processing. <button class="b" onclick="poll()">Check again</button></p></div>
</div>
<script>
const API='${PUBLIC_BASE}';const ref='${ref}';let c=0,creds={};
async function poll(){
  c++;
  try{
    const r=await fetch(API+'/api/check-status?ref='+encodeURIComponent(ref));
    const d=await r.json();
    if(d.ready){creds=d;document.getElementById('u').textContent=d.username;document.getElementById('p').textContent=d.password;
      document.getElementById('pl').textContent=d.plan;document.getElementById('ex').textContent=d.expires_at?new Date(d.expires_at).toLocaleString():'';
      document.getElementById('loading').className='h';document.getElementById('creds').className='h';document.getElementById('t').textContent='Your credentials';
      document.getElementById('sp').style.display='none';
      setTimeout(go,5000);return;}
  }catch(e){}
  if(c>=20){document.getElementById('err').className='h';document.getElementById('err').classList.remove('h');document.getElementById('loading').className='h';return;}
  document.getElementById('msg').textContent=d?.message||'Waiting for your account...';
  setTimeout(poll,5000);
}
function go(){location.href='http://192.168.88.1/login?username='+encodeURIComponent(creds.username||'')+'&password='+encodeURIComponent(creds.password||'')+'&auto=1';}
setTimeout(poll,3000);
</script></body></html>`;
}

function errorPage(message: string): string {
  return `<!DOCTYPE html><html><body style="font-family:Arial;text-align:center;padding:50px;background:#1a1a2e;color:#fff"><h2>⚠️ ${message}</h2><a href="javascript:history.back()" style="color:#00d4ff">← Go Back</a></body></html>`;
}

// ---------- main ----------
serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  const path = routePath(req);
  const method = req.method;
  console.log(`${method} ${path}`);

  try {
    // ---- admin API ----
    if (path.startsWith("/admin/api/")) return await handleAdmin(req, path);

    // ---- router-facing (x-api-key) ----
    if (path === "/api/mikhmon-sync" && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await mikhmonSync(req);
    }
    if (path === "/api/pos-sync" && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await posSync(req);
    }
    if (path === "/api/pos-purge" && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await posPurge(req);
    }
    if (path === "/api/pos-blocks" && method === "GET") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await posBlocks();
    }
    if (path === "/api/pos-reset" && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await posReset();
    }
    if (path === "/api/reconcile-payments" && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await reconcilePayments(req);
    }
    if (path === "/api/mikrotik-queue-text" && method === "GET") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await mikrotikQueueText();
    }
    if (path.startsWith("/api/mark-processed/") && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await markProcessed(path.substring("/api/mark-processed/".length));
    }
    if (path === "/api/expired-users" && method === "GET") {
      if (!checkApiKey(req)) return text("", 403);
      return await expiredUsers();
    }
    if (path.startsWith("/api/mark-expired/") && method === "POST") {
      if (!checkApiKey(req)) return text("FORBIDDEN", 403);
      return await markExpired(path.substring("/api/mark-expired/".length));
    }

    // ---- payment init ----
    if (path.startsWith("/pay/") && method === "GET") {
      const plan = path.substring("/pay/".length);
      const selected = planConfig[plan];
      const q = queryParams(req);
      const mac = q.get("mac") || "unknown";
      const email = q.get("email") || undefined;
      const phone = q.get("phone") || undefined;
      if (!selected) return html(errorPage("Invalid plan selected"), 400);
      const method = await getContactMethod();
      if (method === "email") {
        if (!email) return html(errorPage("An email address is required to complete this purchase."), 400);
      } else {
        if (!phone) return html(errorPage("A phone number is required to complete this purchase."), 400);
      }
      try {
        const { checkoutUrl, paymentReference } = await initPayment({ email, phone, amount: selected.amount, plan: selected.code, mac });
        await logActivity("pay", `💵 Payment [${await getActiveProvider()}]: ${plan} | MAC: ${mac} | ${email ? ("Email: " + email) : ("Phone: " + phone)} | Ref: ${paymentReference}`, { ref: paymentReference, mac, level: "payment" });
        return new Response(null, { status: 302, headers: { Location: checkoutUrl } });
      } catch (e) {
        console.error("payment init error", e);
        return html(errorPage("Could not initialize payment. Please try again."), 500);
      }
    }

    if (path === "/api/initialize-payment" && method === "POST") {
      const body = await req.json().catch(() => ({}));
      const { email, phone, amount, plan, mac_address } = body as Record<string, unknown>;
      if (!amount || !plan) return json({ error: "Missing amount or plan" }, 400);
      try {
        const { checkoutUrl, paymentReference } = await initPayment({
          email: email as string,
          phone: phone as string,
          amount: Number(amount),
          plan: String(plan),
          mac: mac_address as string,
        });
        await logActivity("pay", `💵 Payment [${await getActiveProvider()}]: ${plan} | MAC: ${mac_address} | ${email ? ("Email: " + email) : ("Phone: " + phone)} | Ref: ${paymentReference}`, { ref: paymentReference, mac: String(mac_address || ""), level: "payment" });
        return json({ success: true, checkout_url: checkoutUrl, payment_reference: paymentReference });
      } catch (e) {
        console.error("initialize error", e);
        return json({ error: "Failed to initialize payment" }, 500);
      }
    }

    // ---- webhooks ----
    if (path === "/api/squad-webhook" && method === "POST") {
      const raw = await rawBody(req);
      const secret = Deno.env.get("SQUAD_SECRET_KEY") || "";
      const received = (req.headers.get("x-squad-encrypted-body") || "").toUpperCase();
      const computed = (await hmacHex(secret, raw)).toUpperCase();
      if (!received || computed !== received) {
        console.log("❌ invalid squad signature");
        return new Response("Invalid signature", { status: 400 });
      }
      try {
        const body = JSON.parse(raw);
        const { Event, Body } = body || {};
        if (Event !== "charge_successful" || !Body || Body.transaction_status !== "Success") {
          return json({ received: true });
        }
        const ref = Body.transaction_ref;
        const meta = Body.meta || {};
        const mac = meta.mac_address || "unknown";
        const amountNaira = Number(Body.amount) / 100;
        const planCode = normalizePlan(meta.plan, amountNaira);
        if (!planCode) return json({ error: "Invalid amount" }, 400);
        const ex = await getSupabase().from("payment_queue").select("id").eq("transaction_id", ref).limit(1);
        if (ex.data && ex.data.length > 0) return json({ received: true });
        try {
          await enqueue({ ref, email: meta.phone ? "" : Body.email, phone: meta.phone || "", planCode, mac, provider: "Squad" });
        } catch (e) {
          console.error("squad enqueue failed", e);
          return json({ error: "Queue insert failed" }, 500);
        }
        return json({ received: true });
      } catch (e) {
        console.error("squad webhook error", e);
        return json({ error: "Webhook processing failed" }, 500);
      }
    }

    if (path === "/api/paystack-webhook" && method === "POST") {
      const raw = await rawBody(req);
      const secret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
      const received = req.headers.get("x-paystack-signature") || "";
      const computed = await hmacHex(secret, raw);
      if (!received || computed !== received) {
        console.log("❌ invalid paystack signature");
        return new Response("Invalid signature", { status: 400 });
      }
      try {
        const body = JSON.parse(raw);
        if (body.event !== "charge.success") return json({ received: true });
        const d = body.data || {};
        const ref = d.reference;
        const meta = d.metadata || {};
        const mac = meta.mac_address || "unknown";
        const amountNaira = Number(d.amount) / 100;
        const planCode = normalizePlan(meta.plan, amountNaira);
        if (!planCode) return json({ error: "Invalid amount" }, 400);
        const ex = await getSupabase().from("payment_queue").select("id").eq("transaction_id", ref).limit(1);
        if (ex.data && ex.data.length > 0) return json({ received: true });
        try {
          await enqueue({ ref, email: meta.phone ? "" : d.customer?.email, phone: meta.phone || d.customer?.phone || "", planCode, mac, provider: "Paystack" });
        } catch (e) {
          console.error("paystack enqueue failed", e);
          // Non-2xx makes Paystack retry this webhook instead of dropping it.
          return json({ error: "Queue insert failed" }, 500);
        }
        return json({ received: true });
      } catch (e) {
        console.error("paystack webhook error", e);
        return json({ error: "Webhook processing failed" }, 500);
      }
    }

    if (path === "/squad-callback" && method === "GET") {
      const ref = queryParams(req).get("transaction_ref") || queryParams(req).get("reference") || "";
      await logActivity("callback", `🔗 Squad callback: ${ref}`, { ref, level: "callback" });
      // Belt-and-braces: if the webhook has not landed yet, confirm the charge
      // directly with Squad and provision the account now. Idempotent by ref,
      // so it is safe even when the webhook also fires.
      if (ref) {
        try {
          await ensureQueued(ref, "squad-callback");
        } catch (e) {
          console.error("squad callback verify error", e);
        }
      }
      return new Response(null, { status: 302, headers: { Location: `${SUCCESS_PAGE}?reference=${encodeURIComponent(ref)}` } });
    }
    if (path === "/paystack-callback" && method === "GET") {
      const ref = queryParams(req).get("reference") || queryParams(req).get("trxref") || "";
      await logActivity("callback", `🔗 Paystack callback: ${ref}`, { ref, level: "callback" });
      if (ref) {
        try {
          await ensureQueued(ref, "paystack-callback");
        } catch (e) {
          console.error("paystack callback verify error", e);
        }
      }
      return new Response(null, { status: 302, headers: { Location: `${SUCCESS_PAGE}?reference=${encodeURIComponent(ref)}` } });
    }

    // ---- status / creds ----
    if (path === "/success" && method === "GET") {
      const ref = queryParams(req).get("reference") || queryParams(req).get("trxref") || queryParams(req).get("paymentReference") || "";
      await logActivity("success", `💱 Success page accessed, ref: ${ref}`, { ref, level: "success" });
      return html(successPage(ref));
    }
    if (path === "/api/check-status" && method === "GET") return await checkStatus(queryParams(req).get("ref") || "");
    if (path === "/api/get-token" && method === "GET") return await getToken(queryParams(req).get("ref") || "");
    if (path === "/api/check-token" && method === "GET") return await checkToken(req);
    if (path === "/api/check-email" && method === "GET") return await checkEmail(queryParams(req).get("email") || "");
    if (path === "/api/check-phone" && method === "GET") return await checkPhone(queryParams(req).get("phone") || "");
    if (path === "/api/check-mac" && method === "GET") return await checkMac(queryParams(req).get("mac") || "");
    if (path === "/api/contact-method" && method === "GET") return json({ method: await getContactMethod() });

    if (path === "/health" && method === "GET") {
      const provider = await getActiveProvider();
      const { count } = await getSupabase().from("payment_queue").select("*", { count: "exact", head: true });
      return json({ status: "OK", timestamp: new Date().toISOString(), total_payments: count ?? 0, payment_provider: provider });
    }

    // ---- portal ----
    if (path === "/" && method === "GET") {
      const cards = Object.entries(planConfig).map(([slug, p]) =>
        `<div class="card"><b>${p.label}</b> — ₦${p.amount}<br><small>${p.duration}</small><br><a class="b" href="/pay/${slug}?email=CUSTOMER_EMAIL&mac=DEVICE_MAC">Buy</a></div>`
      ).join("");
      return html(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WiFi Portal</title>
<style>body{font-family:Arial;background:#0c1127;color:#fff;text-align:center;padding:30px;margin:0}
.card{background:rgba(255,255,255,.06);padding:18px;border-radius:14px;margin:12px auto;max-width:360px}
.b{background:linear-gradient(135deg,#00c9ff,#92fe9d);color:#000;padding:10px 22px;border-radius:50px;text-decoration:none;font-weight:bold;display:inline-block;margin-top:8px}</style></head>
<body><h1>🌐 WiFi Access</h1><p>Choose a plan to get online</p>${cards}
<p style="margin-top:20px;font-size:12px;color:#888">Already paid? <a href="/success" style="color:#00c9ff">Check status</a></p></body></html>`);
    }

    return json({ error: "Not found", path }, 404);
  } catch (err) {
    console.error("UNHANDLED", err);
    return json({ error: "Internal server error", details: String(err) }, 500);
  }
});
