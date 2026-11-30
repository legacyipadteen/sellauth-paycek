# PayCek x SellAuth on Cloudflare Workers

Uses SellAuth's **Custom Payment Method > Redirect to URL** and `invoices/{id}/process?mark_as_paid=true`,
and PayCek's `payment/open`, `payment/get` and the MAC-verified status callback.

## 0. One-click deploy
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/legacyipadteen/sellauth-paycek)
Replace `YOUR_USER/YOUR_REPO` with this repo's path (repo must be **public**). Cloudflare shows a form for every
key below and creates the KV namespace for you. Then skip to step 2.

**If the form does not ask for the keys:** Cloudflare builds the form from `.dev.vars.example` in the repo root.
That file starts with a dot, so it is hidden in Explorer/Finder and is easy to miss when uploading to GitHub.
Check that it is in the repo (and not empty). Either way you can always add the keys afterwards:
Worker > Settings > Variables and Secrets > Add > type **Secret** (`PAYCEK_API_KEY`, `PAYCEK_API_SECRET`,
`PAYCEK_PROFILE_CODE`, `SELLAUTH_API_KEY`, `SELLAUTH_SHOP_ID`). Open `https://<your-worker>.workers.dev/` :
it lists any missing names.

## 1. Deploy manually (alternative)
```bash
npm install
npx wrangler deploy --dry-run >/dev/null        # KV namespace STATE is auto-created on first deploy
# edit SELLAUTH_SHOP_URL in wrangler.toml
npx wrangler secret put PAYCEK_API_KEY        # PayCek > account settings
npx wrangler secret put PAYCEK_API_SECRET
npx wrangler secret put PAYCEK_PROFILE_CODE   # PayCek > profile settings (id). Use a TEST profile first.
npx wrangler secret put SELLAUTH_API_KEY      # SellAuth > Account > Developers (scope to this shop)
npx wrangler secret put SELLAUTH_SHOP_ID
npm test && npx wrangler deploy
```

## 2. Add the payment method in SellAuth
Dashboard > Payment Methods > add **Redirect to URL** (needs a plan with custom payment methods), Redirect URL:
```
https://<your-worker>.workers.dev/start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
```

## 3. Currency: invoices are charged in EUR
PayCek profiles accept **EUR only** (their API defines no other profile currency), so the Worker converts the
SellAuth invoice to EUR before opening the payment:
- rate source is `open.er-api.com` (daily reference rates, no API key), cached 1 h in KV;
- if it is down, a cached rate up to 24 h old is used, otherwise the payment is **refused** (never charged at face value);
- converted amounts are rounded **up** to the next cent; `PAYCEK_MARKUP_PCT` (wrangler.toml) adds an optional
  safety margin, e.g. `2` = +2%;
- delivery requires PayCek to report **at least** the expected EUR amount (underpayment is refused, overpayment
  never blocks delivery).

## 4. Check the invoice shape (once)
The Worker reads the price and currency from the SellAuth API, NOT from the URL (buyers can edit the URL).
Field names in `INVOICE` (top of `src/index.js`):
```bash
curl -s -H "Authorization: Bearer $SELLAUTH_API_KEY" \
  https://api.sellauth.com/v1/shops/$SHOP_ID/invoices/$INVOICE_ID | jq
```
If something can't be read the Worker refuses to start a payment and `npx wrangler tail` prints the keys it saw.

## Base URLs (settings in `wrangler.toml`)
| Var | Default |
|---|---|
| `PAYCEK_BASE_URL` | `https://paycek.io/processing/api` |
| `SELLAUTH_BASE_URL` | `https://api.sellauth.com/v1` |

Your own Worker address is `https://<worker-name>.<your-subdomain>.workers.dev` (enable **workers.dev** under the Worker's
Settings > Domains & Routes).

## Routes
| Route | Purpose |
|---|---|
| `GET /` | Status page: lists missing secrets, shows the deployed build |
| `GET /start?invoice=&ref=&...` | From SellAuth. Opens a PayCek payment, redirects the buyer |
| `GET /paycek/status/<invoiceId>` | PayCek status callback. MAC-verified, 401 if invalid |
| `GET /done/<id>`, `GET /failed/<id>` | Display-only landing pages (used only when `SELLAUTH_SHOP_URL` is unset) |

## Test checklist (PayCek test profile)
1. Place a cheap order, choose the PayCek method, confirm you land on PayCek checkout with the EUR amount.
2. `curl -i https://<worker>/paycek/status/1` must return **401** (PayCek tests this on every payment).
3. After paying, the invoice should show completed and the items delivered, once.
4. `npx wrangler tail` while testing: conversion, settle and mismatch decisions are all logged.
