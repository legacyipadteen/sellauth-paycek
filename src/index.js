import { sha3_512 } from "@noble/hashes/sha3";

/* =====================================================================
 * PayCek  <->  SellAuth bridge for Cloudflare Workers
 *
 *   1. SellAuth "Redirect to URL" custom payment method sends the buyer to
 *        GET /start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
 *      The amount/currency in that URL are buyer-editable and are NOT trusted:
 *      the Worker reads the invoice from the SellAuth API by id.
 *      PayCek profiles charge in EUR only, so an invoice in another currency
 *      (USD, RUB, ...) is converted to EUR at a daily reference rate
 *      (+ optional markup), rounded UP to the next cent.
 *   2. Worker opens a PayCek payment (payment/open) and redirects the buyer.
 *   3. PayCek calls GET /paycek/status/<invoiceId>?status=... on every status
 *      change. The Worker verifies the ApiKeyAuth-* MAC headers (401 if
 *      invalid -- PayCek's integration test requires exactly 401, otherwise
 *      it cancels payments and blocks the profile), re-checks the payment
 *      with payment/get, then tells SellAuth to process the invoice
 *      (GET /invoices/{id}/process?mark_as_paid=true).
 *   4. Cron (every 5 min) re-checks pending payments in case a callback is lost.
 * ===================================================================== */

// ---- SellAuth invoice field mapping ---------------------------------
// Verified against a real SellAuth invoice: id, status ("pending" | "completed"
// | "cancelled"), price (string, e.g. "1.00"), currency, email, unique_id.
const INVOICE = {
  amount: (i) => i.price ?? i.total ?? i.amount ?? i.total_price,
  currency: (i) => i.currency,
  email: (i) => i.email ?? i.customer_email ?? i.customer?.email,
  status: (i) => i.status,
  doneStatuses: ["completed", "paid", "processed", "delivered"],
  deadStatuses: ["cancelled", "canceled"], // SellAuth cancels stale pending invoices itself
};
// ---------------------------------------------------------------------

// PayCek payment_status values (docs): created, waiting_transaction,
// waiting_confirmations, underpaid, successful, expired, canceled.
const ALIVE_STATUSES = ["created", "waiting_transaction", "waiting_confirmations", "underpaid"];
const DEAD_STATUSES = ["expired", "canceled"];

// Shown on GET / so you can confirm which code is actually deployed.
const BUILD = "2026-10-27.1";

const DEFAULT_PAYCEK_BASE = "https://paycek.io/processing/api";
const DEFAULT_SELLAUTH_BASE = "https://api.sellauth.com/v1";
const trimSlash = (u) => u.replace(/\/+$/, "");
const text = (body, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const validId = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const money = (n) => Number(n).toFixed(2);
// Round UP to the next cent, ignoring float noise (904.1 must not become 904.11).
const ceil2 = (x) => Math.ceil(Math.round(x * 100 * 1e4) / 1e4) / 100;

/* ----------------------- Currency conversion (to EUR) ---------------------- */

// Keyless daily reference rates; base EUR. Overridable with the FX_URL var.
const FX_URL = "https://open.er-api.com/v6/latest/EUR";

// EUR per 1 unit of `cur`. Cached 1h in KV; if the source is unreachable a
// cached rate up to 24h old is used; otherwise null (payment is refused).
async function eurRate(env, cur) {
  if (cur === "EUR") return 1;
  const key = `rate:${cur}`;
  const cached = await env.STATE.get(key, "json");
  if (cached && Date.now() - cached.ts < 60 * 60 * 1000) return cached.rate;
  try {
    const res = await fetch(env.FX_URL || FX_URL, { headers: { Accept: "application/json" } });
    const j = await res.json();
    const perEur = j?.rates?.[cur];
    const rate = perEur ? 1 / Number(perEur) : NaN;
    if (res.ok && j?.result === "success" && isFinite(rate) && rate > 0) {
      await env.STATE.put(key, JSON.stringify({ rate, ts: Date.now() }), { expirationTtl: 60 * 60 * 24 });
      return rate;
    }
    console.log("FX rate unusable for", cur, res.status);
  } catch (e) {
    console.log("FX fetch failed", String(e));
  }
  return cached && Date.now() - cached.ts < 24 * 60 * 60 * 1000 ? cached.rate : null; // stale beats nothing
}

/* ------------------------------ PayCek ------------------------------ */

const enc = new TextEncoder();

// SHA3-512 over \0-delimited fields, secret included (not an HMAC).
// Line-for-line port of #generateMacHash in the official `paycek` npm package.
export function generateMac(env, nonce, endpoint, bodyBytes, method = "POST", contentType = "application/json") {
  const Z = new Uint8Array([0]);
  const parts = [
    Z, enc.encode(env.PAYCEK_API_KEY),
    Z, enc.encode(env.PAYCEK_API_SECRET),
    Z, enc.encode(nonce),
    Z, enc.encode(method),
    Z, enc.encode(endpoint),
    Z, enc.encode(contentType),
    Z, bodyBytes,
    Z,
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { buf.set(p, off); off += p.length; }
  return [...sha3_512(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Verifies the ApiKeyAuth-* headers on a PayCek callback (GET, empty body,
// empty content type). PayCek's docs don't say whether the signed endpoint
// includes the query string, so both forms are accepted; each one still has
// to match a hash that includes your secret.
export function verifyCallback(env, request) {
  const nonce = request.headers.get("ApiKeyAuth-Nonce");
  const mac = request.headers.get("ApiKeyAuth-MAC");
  if (!nonce || !mac) return false;
  const url = new URL(request.url);
  const candidates = [url.pathname, url.pathname + url.search];
  return candidates.some((ep) =>
    timingSafeEqualStr(generateMac(env, nonce, ep, new Uint8Array(0), "GET", ""), mac.toLowerCase())
  );
}

async function paycekCall(env, endpoint, body) {
  const base = new URL(trimSlash(env.PAYCEK_BASE_URL || DEFAULT_PAYCEK_BASE));
  const path = `${trimSlash(base.pathname)}/${endpoint}`; // this exact path is what gets signed
  const bodyStr = JSON.stringify(body);
  const nonce = Date.now().toString();
  const mac = generateMac(env, nonce, path, enc.encode(bodyStr));
  const res = await fetch(base.origin + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "ApiKeyAuth-Key": env.PAYCEK_API_KEY,
      "ApiKeyAuth-Nonce": nonce,
      "ApiKeyAuth-MAC": mac,
    },
    body: bodyStr,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.status !== "ok") {
    console.log("paycek error", endpoint, res.status, JSON.stringify(json));
    const err = new Error(`PayCek ${endpoint} failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return json.data;
}

/* ------------------------- Configuration self-check ------------------------ */

const REQUIRED = ["PAYCEK_API_KEY", "PAYCEK_API_SECRET", "PAYCEK_PROFILE_CODE", "SELLAUTH_API_KEY", "SELLAUTH_SHOP_ID"];
// Names only, never values. Template placeholders ("your-...") count as missing.
export function missingConfig(env) {
  const m = REQUIRED.filter((k) => !env[k] || /^your-/i.test(String(env[k]).trim()));
  if (!env.STATE) m.push("STATE (KV binding)");
  return m;
}
const shopUrlIsPlaceholder = (env) => !env.SELLAUTH_SHOP_URL || /YOURSHOP/i.test(env.SELLAUTH_SHOP_URL);

/* ----------------------------- SellAuth ----------------------------- */

async function sellauth(env, method, path) {
  const res = await fetch(`${trimSlash(env.SELLAUTH_BASE_URL || DEFAULT_SELLAUTH_BASE)}/shops/${env.SELLAUTH_SHOP_ID}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.SELLAUTH_API_KEY}`, Accept: "application/json" },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  if (!res.ok) {
    console.log("sellauth error", method, path, res.status, text.slice(0, 500));
    throw new Error(`SellAuth ${method} ${path} failed (${res.status})`);
  }
  return json;
}

const getInvoice = async (env, id) => {
  const j = await sellauth(env, "GET", `/invoices/${encodeURIComponent(id)}`);
  return j?.data ?? j;
};
const processInvoice = (env, id) =>
  sellauth(env, "GET", `/invoices/${encodeURIComponent(id)}/process?mark_as_paid=true`);

/* ------------------------------ Routes ------------------------------ */

// GET /start?invoice=&ref=...  ->  302 to PayCek checkout
async function handleStart(env, request) {
  const q = new URL(request.url).searchParams;
  const invoiceId = q.get("invoice");
  const ref = q.get("ref");
  if (!validId(invoiceId)) return text("Bad invoice id", 400);
  const origin = new URL(request.url).origin;

  // Where the buyer lands afterwards: their SellAuth checkout page.
  const back = validId(ref) && env.SELLAUTH_SHOP_URL
    ? `${env.SELLAUTH_SHOP_URL.replace(/\/$/, "")}/checkout/${ref}`
    : `${origin}/done/${invoiceId}`;

  // Existing payment for this invoice? Refresh its status first (delivers a
  // missed "successful" and detects expired payments) instead of blindly
  // redirecting the buyer to a checkout page that may already be dead.
  const existing = await env.STATE.get(`inv:${invoiceId}`, "json");
  if (existing?.delivered) return Response.redirect(back, 302);
  if (existing?.payment_code) {
    try {
      await settle(env, invoiceId);
    } catch (e) {
      console.log("reuse check failed", invoiceId, String(e));
    }
    const rec = await env.STATE.get(`inv:${invoiceId}`, "json");
    if (rec?.delivered) return Response.redirect(back, 302);
    if (rec?.payment_url && ALIVE_STATUSES.includes(rec.status)) return Response.redirect(rec.payment_url, 302);
    // expired/canceled (or unknown state): fall through and open a new payment
  }

  // Amount and currency come from SellAuth, never from the URL.
  const invoice = await getInvoice(env, invoiceId);
  const amountRaw = INVOICE.amount(invoice);
  const currency = String(INVOICE.currency(invoice) ?? "").toUpperCase();
  if (amountRaw == null || isNaN(Number(amountRaw)) || !currency) {
    console.log("Could not read amount/currency from invoice. Keys:", Object.keys(invoice || {}).join(","));
    return text("Invoice could not be read.", 502);
  }
  const st = String(INVOICE.status(invoice) ?? "").toLowerCase();
  if (INVOICE.doneStatuses.includes(st) || INVOICE.deadStatuses.includes(st)) {
    console.log("invoice not payable, status:", st, invoiceId);
    return Response.redirect(back, 302); // SellAuth's checkout page shows the real state
  }

  // PayCek profiles charge in EUR only (docs: profile_currency = EUR), so the
  // buyer is charged in EUR; other invoice currencies are converted.
  let amount = money(amountRaw);
  let rate = 1;
  if (currency !== "EUR") {
    rate = await eurRate(env, currency);
    if (!rate) return text("Exchange rate unavailable, please try again later.", 502);
    const markup = 1 + Number(env.PAYCEK_MARKUP_PCT || 0) / 100;
    amount = money(ceil2(Number(amountRaw) * rate * markup));
    console.log("convert", invoiceId, `${money(amountRaw)} ${currency}`, "x", rate, "->", `${amount} EUR`);
  }

  const body = {
    profile_code: env.PAYCEK_PROFILE_CODE,
    dst_amount: amount,
    payment_id: String(invoiceId),
    description: `Order ${validId(ref) ? ref : invoiceId}`.slice(0, 100),
    status_url_callback: `${origin}/paycek/status/${invoiceId}`,
    success_url: back,
    fail_url: back,
    back_url: back,
    language: "en",
  };
  const email = INVOICE.email(invoice) ?? q.get("email");
  if (email) body.email = email;
  if (env.PAYCEK_LOCATION_ID) body.location_id = env.PAYCEK_LOCATION_ID;

  const data = await paycekCall(env, "payment/open", body);
  if (!data.payment_code || !data.payment_url) {
    console.log("Unexpected PayCek response", JSON.stringify(data).slice(0, 500));
    return text("Could not start payment.", 502);
  }
  await env.STATE.put(
    `inv:${invoiceId}`,
    JSON.stringify({
      payment_code: data.payment_code,
      payment_url: data.payment_url,
      amount,
      currency: "EUR",
      orig: `${money(amountRaw)} ${currency}`,
      rate,
      status: data.payment_status,
      delivered: false,
      created: Date.now(),
    }),
    { expirationTtl: 60 * 60 * 24 * 30 }
  );
  await env.STATE.put(`pending:${invoiceId}`, "1", { expirationTtl: 60 * 60 * 6 });
  return Response.redirect(data.payment_url, 302);
}

// Re-checks the payment with PayCek (authenticated with YOUR keys) and delivers
// via SellAuth. Idempotent; SellAuth's own status is the source of truth for
// "already delivered", so KV lag cannot cause a double process.
async function settle(env, invoiceId) {
  const rec = await env.STATE.get(`inv:${invoiceId}`, "json");
  if (!rec?.payment_code) return { ok: false, reason: "unknown invoice" };
  if (rec.delivered) return { ok: true, reason: "already delivered" };

  const p = await paycekCall(env, "payment/get", { payment_code: rec.payment_code });
  rec.status = p.payment_status;
  const ttl = { expirationTtl: 60 * 60 * 24 * 30 };

  if (p.payment_status === "successful") {
    // The lesson from the Platega bridge: processors may report fee-inclusive
    // or slightly adjusted amounts. Refuse only when LESS than expected was
    // paid; an overpayment must never block delivery.
    const paid = Number(p.dst_amount);
    if (String(p.payment_id) !== String(invoiceId) || !isFinite(paid) || paid + 1e-9 < Number(rec.amount)) {
      console.log("MISMATCH", invoiceId, "expected", rec.amount, "PayCek says", JSON.stringify({ payment_id: p.payment_id, dst_amount: p.dst_amount }));
      await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), ttl);
      return { ok: false, reason: "mismatch" };
    }
    const inv = await getInvoice(env, invoiceId);
    const st = String(INVOICE.status(inv) ?? "").toLowerCase();
    if (INVOICE.doneStatuses.includes(st)) {
      console.log("invoice already completed in SellAuth:", invoiceId);
    } else {
      await processInvoice(env, invoiceId); // throws on failure -> not marked delivered, retried
      console.log("SellAuth invoice processed", invoiceId);
    }
    rec.delivered = true;
    await env.STATE.delete(`pending:${invoiceId}`);
  } else if (DEAD_STATUSES.includes(p.payment_status)) {
    await env.STATE.delete(`pending:${invoiceId}`);
  }
  await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), ttl);
  return { ok: true, reason: p.payment_status };
}

// GET /paycek/status/<invoiceId>?status=...
async function handleCallback(env, request, invoiceId) {
  // Auth first, always. PayCek's integration test sends an invalid header and
  // expects exactly 401, otherwise it cancels payments and blocks the profile.
  if (!verifyCallback(env, request)) return text("Unauthorized", 401);
  if (!validId(invoiceId)) return text("OK", 200);
  try {
    const r = await settle(env, invoiceId);
    console.log("callback", invoiceId, new URL(request.url).searchParams.get("status"), JSON.stringify(r));
  } catch (e) {
    console.log("settle failed", invoiceId, String(e));
    return text("Error", 500); // authorized but failed: cron will retry
  }
  return text("OK", 200);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, a, b, id] = url.pathname.split("/");

    if (request.method === "GET" && !a) {
      const missing = missingConfig(env);
      if (missing.length) return text(`PayCek x SellAuth bridge: setup incomplete.\nMissing: ${missing.join(", ")}\nAdd them in Cloudflare > Worker > Settings > Variables and Secrets (type: Secret).`, 503);
      if (shopUrlIsPlaceholder(env)) return text("PayCek x SellAuth bridge: running, but SELLAUTH_SHOP_URL is not set (edit wrangler.toml).");
      return text(`PayCek x SellAuth bridge is running. build ${BUILD}`);
    }
    if (request.method === "GET" && a === "start") {
      if (missingConfig(env).length) { console.log("Not configured. Missing:", missingConfig(env).join(", ")); return text("Service is not configured yet.", 503); }
      try { return await handleStart(env, request); }
      catch (e) { console.log("start failed", String(e)); return text("Could not start payment.", 502); }
    }
    if (request.method === "GET" && a === "paycek" && b === "status") {
      return handleCallback(env, request, id);
    }
    if (request.method === "GET" && (a === "done" || a === "failed")) {
      // Display only. Never trust these pages to mark anything paid.
      return text(a === "done"
        ? "Thanks! Your payment is being confirmed. Your order is delivered automatically once the transaction is confirmed."
        : "The payment was not completed. You can go back to the shop and try again.");
    }
    return text("Not found", 404);
  },

  // Safety net for missed callbacks.
  async scheduled(_event, env, ctx) {
    if (missingConfig(env).length) return;
    const list = await env.STATE.list({ prefix: "pending:", limit: 50 });
    for (const k of list.keys) {
      ctx.waitUntil(settle(env, k.name.slice("pending:".length)).catch((e) => console.log("cron settle failed", k.name, String(e))));
    }
  },
};
