# Phase 6 — Dashboard UI completion (2027-01-01)

Branch: `feat/phase6-dashboard-ui` (from `develop@fbaf348`). Owner approved verbatim:
"نعم، ابدأ بتنفيذ Phase 6 لإكمال واجهات اللوحة وتفعيل ميزة Customer 360 وقائمة مراجعة دفع جيب".

Goal: make the already-merged backend capabilities visible/usable in the dashboard UI.
No new nav views (existing pages extended only); no live sends/payments; production untouched.

## Changes

1. **Jeeb payment review queue (backend + UI)**
   - `orderDrafts.paymentReviewQueue({limit})` (read-only): lists `payment_needs_review`
     insight events (newest first, capped scan), enriches each with its candidate draft.
   - `GET /api/order-drafts/payment-review` (`CONVERSATIONS_VIEW`).
   - Orders page: payment-state filter (awaiting_payment/paid/failed), state labels,
     per-row payment actions (awaiting → paid/failed, failed → retry) via the existing
     guarded transition endpoints with confirm dialog, and a "مراجعة دفع جيب" card table
     (reason/amount/phone last-9/candidate draft). Resolution stays manual — the queue
     never changes any state.

2. **Customer 360 UI**
   - "ملف العميل" button on local-customer rows → wide read-only modal from
     `GET /api/customers/:id/360`: profile, memory (language, preferred payment,
     purchase history, asked products, abandoned carts, recent queries), store insights,
     store orders, order drafts, recent conversation messages. All values escaped.

3. **Reports / inventory / finance sections**
   - Reports page now also loads (each independently degradable): monthly report
     (`/api/reports/monthly`), low-stock alerts (`/api/inventory/low-stock`), cost
     coverage (`/api/inventory/cost-coverage`), profit summary
     (`/api/finance/profit-summary`) — profit stays explicitly non-computable until
     cost fields exist upstream; no invented numbers.

4. **Marketing automation tab (dry-run drafts only)**
   - New tab "الأتمتة (مسودات)" in the existing marketing page with abandoned-cart
     reminder and win-back buttons → `POST /api/marketing/automation/abandoned-cart`
     and `/win-back` (`AI_MANAGE`), which reuse the existing audience → preflight →
     `dry_run` task path. Nothing is sent; approval happens in "سجل التنفيذ".

## Tests

- New `tests/phase6-dashboard-ui.test.js` (5 tests): 360 UI wiring, Jeeb queue UI +
  route, reports sections, automation tab + routes, and `paymentReviewQueue` behavior
  (shape, candidate enrichment, no draft state change).
- Targeted: 38/38 pass. Full suite: **754 tests, 753 pass, 0 fail, 1 skipped**.
- E2E: **7/7 pass**.

## Risks / notes

- Customer 360 button is on local customers only (local ids); store-tab rows use
  Laravel ids and correctly have no 360 entry point.
- Jeeb review resolution is manual by design until the owner supplies `JEEB_POINT`
  and a real sample notification; live notifications remain off.
- Marketing automation buttons create drafts only; live sending still requires the
  existing approval path.
