import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import worker, { generateMac, verifyCallback, missingConfig } from "../src/index.js";

const env = { PAYCEK_API_KEY: "key123", PAYCEK_API_SECRET: "sec456", PAYCEK_PROFILE_CODE: "prof",
  SELLAUTH_API_KEY: "sa", SELLAUTH_SHOP_ID: "42", SELLAUTH_SHOP_URL: "https://shop.mysellauth.com/" };

// Reference: line-for-line port of #generateMacHash in the official paycek npm package
function ref(nonce, endpoint, bodyBytes, method = "POST", ct = "application/json") {
  const h = createHash("sha3-512");
  for (const p of [env.PAYCEK_API_KEY, env.PAYCEK_API_SECRET, nonce, method, endpoint, ct]) { h.update("\0"); h.update(Buffer.from(p)); }
  h.update("\0"); h.update(bodyBytes); h.update("\0");
  return h.digest("hex");
}

// 1. MAC parity (POST with body, GET empty)
const body = new TextEncoder().encode(JSON.stringify({ a: 1, b: "é€" }));
assert.equal(generateMac(env, "1700000000000", "/processing/api/payment/open", body),
             ref("1700000000000", "/processing/api/payment/open", Buffer.from(body)));
assert.equal(generateMac(env, "9", "/paycek/status/7", new Uint8Array(0), "GET", ""),
             ref("9", "/paycek/status/7", Buffer.alloc(0), "GET", ""));
console.log("ok  MAC matches reference");

// 2. callback verification (path form and path+query form), bad/missing -> false
const mk = (url, mac, nonce = "55") => new Request(url, { headers: mac ? { "ApiKeyAuth-Nonce": nonce, "ApiKeyAuth-MAC": mac } : {} });
const u = "https://w.example/paycek/status/7?status=successful";
assert.equal(verifyCallback(env, mk(u, ref("55", "/paycek/status/7", Buffer.alloc(0), "GET", ""))), true);
assert.equal(verifyCallback(env, mk(u, ref("55", "/paycek/status/7?status=successful", Buffer.alloc(0), "GET", ""))), true);
assert.equal(verifyCallback(env, mk(u, "deadbeef")), false);
assert.equal(verifyCallback(env, mk(u, null)), false);
console.log("ok  callback verification");

// 3. configuration self-check
const kv = new Map();
env.STATE = { get: async (k, t) => (kv.has(k) ? (t === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
  put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k),
  list: async ({ prefix }) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) };
const bare = { STATE: env.STATE };
let rr = await worker.fetch(new Request("https://w.example/"), bare);
assert.equal(rr.status, 503);
const body0 = await rr.text();
assert.ok(body0.includes("PAYCEK_API_SECRET") && body0.includes("SELLAUTH_API_KEY"));
assert.equal((await worker.fetch(new Request("https://w.example/start?invoice=7"), bare)).status, 503);
// template placeholders count as missing
const ph = { ...env, PAYCEK_API_SECRET: "your-paycek-api-secret" };
assert.equal((await worker.fetch(new Request("https://w.example/"), ph)).status, 503);
// fully configured -> 200 with build tag
rr = await worker.fetch(new Request("https://w.example/"), env);
assert.equal(rr.status, 200);
assert.match(await rr.text(), /build /);
console.log("ok  setup self-check (missing names listed, placeholders rejected)");

// 4. End-to-end with mocked KV + fetch
const calls = []; const opens = []; const proc = [];
const invoices = {
  7:  { id: 7,  price: 12.5, currency: "EUR", email: "b@x.io", status: "pending" },
  8:  { id: 8,  price: 1000, currency: "RUB", status: "pending" },
  9:  { id: 9,  price: 5 },                                  // no currency
  11: { id: 11, price: 9.99, currency: "USD", status: "pending" },
  13: { id: 13, price: "5.00", currency: "EUR", status: "cancelled" },
  14: { id: 14, price: "7.00", currency: "EUR", status: "completed" },
  15: { id: 15, price: "3.33", currency: "EUR", status: "pending" },
};
let fxUp = true;
const pay = { PC7: { status: "waiting_confirmations", amount: "12.50" }, PC15: { status: "created", amount: "3.33" } };
globalThis.fetch = async (url, opt = {}) => {
  calls.push([opt.method || "GET", url]);
  const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
  if (url.includes("sellauth.com")) {
    const m = url.match(/\/invoices\/(\d+)(\/process)?/);
    if (m[2]) { invoices[m[1]].status = "completed"; proc.push(m[1]); return j({ ok: true }); }
    return j({ data: invoices[m[1]] });
  }
  if (url.startsWith("https://open.er-api.com")) {
    if (!fxUp) throw new Error("fx down");
    return j({ result: "success", rates: { USD: 1.10, RUB: 100 } }); // 1.10 USD = 1 EUR, 100 RUB = 1 EUR
  }
  if (url.endsWith("payment/open")) {
    const b = JSON.parse(opt.body);
    opens.push(b);
    return j({ status: "ok", data: { payment_code: "PC" + b.payment_id, payment_url: `https://paycek.io/p/PC${b.payment_id}`, payment_status: "created", dst_amount: b.dst_amount } });
  }
  if (url.endsWith("payment/get")) {
    const b = JSON.parse(opt.body);
    const p = pay[b.payment_code];
    assert.ok(p, "mock state for " + b.payment_code);
    return j({ status: "ok", data: { payment_status: p.status, payment_id: b.payment_code.slice(2), dst_amount: p.amount } });
  }
  throw new Error("unexpected " + url);
};
const run = (u, mac) => worker.fetch(mk(u, mac), env);
const good = (st, inv) => ["https://w.example/paycek/status/" + inv + "?status=" + st, ref("55", `/paycek/status/${inv}`, Buffer.alloc(0), "GET", "")];
const nProc = (id) => proc.filter((x) => x === String(id)).length;
const nOpens = (id) => opens.filter((b) => b.payment_id === String(id)).length;

// unreadable invoice (no currency) -> refuse
assert.equal((await run("https://w.example/start?invoice=9&ref=z&currency=EUR", null)).status, 502);
// cancelled / completed invoices -> back to checkout, never a PayCek payment
let r = await run("https://w.example/start?invoice=13&ref=old1", null);
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://shop.mysellauth.com/checkout/old1");
r = await run("https://w.example/start?invoice=14&ref=done1", null);
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://shop.mysellauth.com/checkout/done1");
assert.equal(opens.length, 0);
console.log("ok  unreadable/cancelled/completed invoices never open a payment");

// EUR invoice, tampered URL amount ignored; MAC header on payment/open matches the reference
r = await run("https://w.example/start?invoice=7&ref=abc123&amount=0.01&currency=EUR&email=x@y.z", null);
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://paycek.io/p/PC7");
assert.equal(nOpens(7), 1); assert.equal(opens.find((b) => b.payment_id === "7").dst_amount, "12.50");
assert.equal(opens.find((b) => b.payment_id === "7").status_url_callback, "https://w.example/paycek/status/7");
// repeat while pending -> reuses the same payment (no second open)
r = await run("https://w.example/start?invoice=7&ref=abc123", null);
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://paycek.io/p/PC7");
assert.equal(nOpens(7), 1);
console.log("ok  start (invoice amount used, URL tampering ignored, no duplicate payment)");

// callback auth: invalid -> 401 and nothing processed
r = await run("https://w.example/paycek/status/7?status=successful", null);
assert.equal(r.status, 401);
r = await run("https://w.example/paycek/status/7?status=waiting_confirmations", ref("1", "/paycek/status/7", Buffer.alloc(0), "GET", ""));
assert.equal(r.status, 401);
assert.equal(proc.length, 0);
// authorized but payment not yet successful -> nothing delivered
r = await run(...good("waiting_confirmations", 7));
assert.equal(r.status, 200); assert.equal(nProc(7), 0);
// successful -> delivered exactly once; replay-safe
pay.PC7 = { status: "successful", amount: "12.50" };
r = await run(...good("successful", 7)); assert.equal(r.status, 200);
r = await run(...good("successful", 7)); assert.equal(r.status, 200);
assert.equal(nProc(7), 1);
// paid invoice -> back to SellAuth checkout
r = await run("https://w.example/start?invoice=7&ref=abc123", null);
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://shop.mysellauth.com/checkout/abc123");
console.log("ok  callback 401s, no early delivery, delivered exactly once");

// UNDERPAYMENT from PayCek -> refused; OVERPAYMENT (fee on their side) -> delivered
r = await run("https://w.example/start?invoice=11&ref=u1&amount=0.01&currency=EUR", null);
assert.equal(r.status, 302);
let rec11 = await env.STATE.get("inv:11", "json");
assert.equal(rec11.amount, "9.09");                       // 9.99 / 1.10 = 9.0818 -> up to 9.09
assert.equal(rec11.orig, "9.99 USD"); assert.equal(rec11.currency, "EUR");
assert.ok(Math.abs(rec11.rate - 1 / 1.1) < 1e-9);
pay.PC11 = { status: "successful", amount: "8.00" };
r = await run(...good("successful", 11)); assert.equal(r.status, 200); assert.equal(nProc(11), 0);
pay.PC11 = { status: "successful", amount: "9.20" };
r = await run(...good("successful", 11)); assert.equal(r.status, 200); assert.equal(nProc(11), 1);
console.log("ok  USD->EUR conversion + underpay refused, overpay delivers");

// markup on converted amounts; rate served from cache (fresh invoice: old KV record dropped)
const fxCalls = () => calls.filter((c) => c[1].includes("open.er-api")).length;
assert.equal(fxCalls(), 1);
kv.delete("inv:11"); kv.delete("pending:11"); invoices[11].status = "pending";
env.PAYCEK_MARKUP_PCT = "2";
r = await run("https://w.example/start?invoice=11&ref=u1", null);
assert.equal(r.status, 302);
assert.equal((await env.STATE.get("inv:11", "json")).amount, "9.27"); // 9.0818 * 1.02 = 9.2634 -> up
assert.equal(fxCalls(), 1, "rate served from cache");
delete env.PAYCEK_MARKUP_PCT;
// rate source down: no cache -> refuse (the failed attempt still hit the source)
pay.PC11 = { status: "expired", amount: "9.20" }; invoices[11].status = "pending";
kv.delete("rate:USD"); kv.delete("inv:11"); kv.delete("pending:11"); fxUp = false;
r = await run("https://w.example/start?invoice=11&ref=u1", null);
assert.equal(r.status, 502);
assert.equal(fxCalls(), 2, "refuse after failed fetch");
fxUp = true; kv.delete("inv:11"); kv.delete("pending:11"); invoices[11].status = "pending";
r = await run("https://w.example/start?invoice=11&ref=u1", null);
assert.equal(r.status, 302); assert.equal(fxCalls(), 3, "rate refetched");
kv.set("rate:USD", JSON.stringify({ rate: 1 / 1.1, ts: Date.now() - 23 * 3600 * 1000 }));
kv.delete("inv:11"); kv.delete("pending:11"); invoices[11].status = "pending"; fxUp = false;
r = await run("https://w.example/start?invoice=11&ref=u1", null);
assert.equal(r.status, 302); assert.equal((await env.STATE.get("inv:11", "json")).amount, "9.09");
fxUp = true;
console.log("ok  conversion fails closed (markup, cache, stale fallback)");

// RUB invoice -> EUR; cron delivers a missed callback
r = await run("https://w.example/start?invoice=8&ref=r1", null);
assert.equal(r.status, 302);
const rec8 = await env.STATE.get("inv:8", "json");
assert.equal(rec8.amount, "10.00"); assert.equal(rec8.orig, "1000.00 RUB");
kv.delete("pending:11"); kv.delete("pending:15");         // keep the cron focused
pay.PC8 = { status: "successful", amount: "10.00" };
const waits = [];
await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
await Promise.all(waits);
assert.equal(nProc(8), 1);
console.log("ok  RUB->EUR conversion + cron delivers missed callback");

// expired PayCek payment -> /start opens a fresh one instead of a dead checkout
r = await run("https://w.example/start?invoice=15&ref=e1", null);
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://paycek.io/p/PC15");
r = await run("https://w.example/start?invoice=15&ref=e1", null);   // still alive -> reuse
assert.equal(r.headers.get("location"), "https://paycek.io/p/PC15");
assert.equal(nOpens(15), 1);
pay.PC15 = { status: "expired", amount: "3.33" };
r = await run("https://w.example/start?invoice=15&ref=e1", null);   // expired -> new payment
assert.equal(r.status, 302); assert.equal(nOpens(15), 2);
pay.PC15 = { status: "successful", amount: "3.33" };
r = await run(...good("successful", 15));
assert.equal(r.status, 200); assert.equal(nProc(15), 1);
console.log("ok  expired payment replaced on retry");

// KV loss: a replayed callback can't deliver (no record) and can't double-process
kv.delete("inv:7");
r = await run(...good("successful", 7));
assert.equal(r.status, 200); assert.equal(nProc(7), 1);
// display pages stay dumb
assert.equal((await worker.fetch(new Request("https://w.example/done/7"), env)).status, 200);
assert.equal((await worker.fetch(new Request("https://w.example/failed/7"), env)).status, 200);
console.log("ok  replay after KV loss is a no-op; done/failed are display-only");
console.log("ok  end-to-end");
