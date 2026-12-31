# PROJECT-STATE — ALALAMIA AI COMMERCE (desktop/backend)

Single source of truth for project state. Last updated: 2026-12-31.

## Baseline

- Repo: `ntallly85-bit/alalamia-ai-commerce-desktop`, branch `develop` (v1.2.0).
- Backend: Node + SQLite (sql.js), HTTP/WS on `127.0.0.1:4711`, 30 migrations,
  562 tests passing (baseline before Phase 1).
- Bridge: `bridge/ai-agent-bridge.php` — HMAC-SHA256 signing, nonce replay
  protection, idempotency cache, rate limiting.

## Phase 1 — Task 1: Production reconciliation (2026-12-31)

- Branch `review/prod-changes-2026-12-31` from `develop@0ed1800`.
- Production was inspected **read-only** (bridge v1.0.9 live; v1.0.8 backup
  2026-12-30; `develop` = v1.0.4, identical to the 2026-12-19 production
  backup). Production is **closed/untouched** for this task — no further
  commands against it.
- Adopted into the review branch (owner-approved): bridge v1.0.9 minus
  `payment.receipt_status`, i.e. version bump, `alamia_limit` bound raises,
  `orders.cancel` / `orders.confirm_cod` / `products.related` /
  `cart.add_bundle`, marketing-DB read layer (`marketing.status`,
  `marketing.list`), `meta.leads.list` / `meta.leads.mark`, and matching
  test-mode fixtures. Generated patch:
  `patches/prod-changes-2026-12-31.patch`. Full triage:
  `docs/BRIDGE_TRIAGE.md`.
- Security review: HMAC constant-time compare, canonical string, nonce +
  300s clock-skew window, and idempotency keying verified OK. No hand-rolled
  AES-GCM in the bridge (Laravel Encrypter only). No secret literals in any
  bridge copy.

## Deferred

- **`payment.receipt_status` — defer (owner decision 2026-12-31).** Removed
  from the PR entirely. Revisit in **Phase 3** only with all of: (1)
  independent permission (dedicated `key_id`/scope), (2) full audit log
  (who/when/old→new/receipt ref), (3) human-approval path before any `paid`
  transition.
- Production Laravel tree drift (37 modified files on store `master@73ae8d3`
  + untracked modules): separate store-side reconciliation; never feeds into
  desktop `develop`.

## Accepted Risk (owner decision 2026-12-31) — security remediation CANCELLED

> مخاطرة مقبولة مؤقتًا: 6 نسخ احتياطية مكشوفة في public_html + السر لم يُدرّ.
> السبب: نسخة عمل محلية مرتبطة بالسر الحالي.
> إجراء التعويض: لا شيء الآن.
> تاريخ المراجعة الإلزامي: خلال 14 يومًا من اليوم (الموعد الأخير: 2027-01-14).

No production files moved/deleted, no `.htaccess` changes, no bridge-secret
rotation in this task. Any remediation requires a new explicit owner approval.

## Pending

- PR from `review/prod-changes-2026-12-31` → `develop`: opened and held for
  owner review/merge (not auto-merged).
