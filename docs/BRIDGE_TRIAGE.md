# Production Reconciliation Triage — Task 1 (2026-12-31)

Status: **review only — production untouched (read-only SSH)**. Branch:
`review/prod-changes-2026-12-31` from `develop` (`0ed1800`). No commits to
`develop`/`master`, no migrations, no message sending, no financial actions.

## Scope note

- The saved patch `./patches/prod-changes-2026-12-31.patch` did **not** exist in
  the repo or locally. It was generated read-only from production vs `develop`
  and stored here (312 lines, `bridge/ai-agent-bridge.php` only; regenerated after the `payment.receipt_status` removal below).
- Production server is a **Laravel store repo** (`master@73ae8d3`), *not* the
  desktop repo. Its dirty tree (37 modified + untracked modules) cannot be
  reconciled file-by-file into the desktop `develop` — those paths don't exist
  there. Only the bridge file lives in both. The 37-file list is inventoried
  below for the separate store-side reconciliation; nothing was copied from it.
- `develop` bridge is **v1.0.4** and is byte-identical (after CRLF
  normalization) to production backup `ai-agent-bridge.php.bak-1798634248504`
  (2026-12-19). Production live bridge is **v1.0.9**; the 2026-12-30 backup is
  **v1.0.8**. v1.0.8→v1.0.9 is only version strings + `alamia_limit` bound
  raises (products.search 20/200, vendors 20/200, brands 20/200, offers
  10/200). No secret literals exist in any bridge copy (verified by pattern
  counts only; secret files live outside `public_html`, mode `0600`).

## Triage table

| file | change type | already-in-develop? | risk | decision |
|---|---|---|---|---|
| `bridge/ai-agent-bridge.php` v1.0.4→v1.0.9 minus `payment.receipt_status` (see finding #7) | feature + security-relevant writes | no | Medium (High item removed) | **adopt** (owner-approved 2026-12-31; PR to `develop` opened and held for owner review/merge) |
| `ai-agent-bridge.php.backup-20261216T200943Z` (v1.0.x, Dec 16) | backup in web root | n/a | High — web-readable PHP source in `public_html` | accepted-risk (see Accepted Risk below; production untouched) |
| `ai-agent-bridge.php.backup-20261216T201934Z` / `…201941Z` (identical pair) | backup in web root | n/a | High | accepted-risk |
| `ai-agent-bridge.php.backup-before-products-sales-20261216T180354Z` | backup in web root | n/a | High | accepted-risk |
| `ai-agent-bridge.php.bak-1798634248504` (v1.0.4 = develop) | backup in web root | yes (= develop) | High (exposure), Low (content) | accepted-risk |
| `ai-agent-bridge.php.backup-20261230T191202Z` (v1.0.8) | backup in web root | no | High | needs-approval |
| Production Laravel tree: 37 modified files on `master@73ae8d3` (ManualPayment ×9, NotificationCenter ×7, Payment trait, database/notification config, views/CSS/lang, `error_log`, `modules_statuses.json`, …) + untracked `Modules/Marketing/`, `ManualOrderService.php`, notification services, one migration `2026_12_17_000007…` | unauthorized drift in a different repo | n/a (paths absent from desktop repo) | High | defer — needs its own store-side reconciliation; **never** feed into desktop `develop` |

## What v1.0.4 → v1.0.9 actually changes (bridge)

1. Version strings 1.0.4 → 1.0.9; `alamia_limit` bound raises (above).
2. New dispatch actions (all behind the existing HMAC gate): `orders.cancel`
   (releases stock), `orders.confirm_cod`, `products.related`,
   `cart.add_bundle`, `marketing.status`,
   `marketing.list`, `meta.leads.list`, `meta.leads.mark`; matching test-mode
   fixtures added.
3. `payment.receipt_status` — **removed from this branch (decision: defer)**.
   The production v1.0.9 handler (~L832) set order `payment_status`
   (`verified→paid`, `rejected→unpaid`, else `pending`) and
   `payment_method` from the caller payload. It was stripped from the dispatch,
   capabilities list, handler, and test fixture before the PR. Future
   prerequisites (Phase 3 re-review): independent permission (dedicated
   `key_id`/scope), full audit log (who/when/old→new), human-approval path.
4. New separate marketing MySQL DB layer (`alamia_marketing_db()`, ~L882):
   config file must resolve **outside** `DOCUMENT_ROOT` (enforced), PDO with
   `ERRMODE_EXCEPTION` + native prepares. `marketing.list` does
   `SELECT *` per allow-listed table with optional `status` filter
   (column-checked) and bounded `LIMIT`. `meta.leads.mark` updates lead status
   via prepared statement with a status allow-list; missing table returns
   `updated:0` instead of leaking the SQL error.
5. Test-mode fixtures for the new actions.

## Security review findings (v1.0.9, line refs = production file)

| # | Area | Severity | Finding | Recommended change |
|---|---|---|---|---|
| 1 | HMAC-SHA256 | OK | `hash_equals` used for key-id (L169), body hash (L185) and signature (L190). Canonical string (L188) = `ALAMIA1\nPOST\naction\nversion\ntimestamp\nnonce\nbodyHash` — covers method, action/path, timestamp, body hash. Body hash verified before signature. | None. Note: canonical uses `POST` literally (bridge is POST-only) — acceptable. |
| 2 | Nonce / clock skew | OK | `ALAMIA_CLOCK_SKEW = 300` (L27) enforced (L174); nonce format validated (L177); nonce file keyed by `hash(keyId\|nonce)` (L196), single-use → `409 REPLAY_DETECTED`; pruned after 900s (L209). | None. |
| 3 | Idempotency | OK | Store/check key = `hash(keyId\|key)` (L230, L247) — no cross-`key_id` collisions; key format validated `^[A-Za-z0-9._:-]{8,128}$`; 600s replay window. | None. |
| 4 | AES-256-GCM | N/A — verified absent | No `openssl_*`/sodium AES-GCM in the bridge. The only encryption is Laravel's `app('encrypter')->encrypt(..., false)` for the guest session cookie (L1522), which delegates IV/tag handling to Laravel's encrypter (random IV per call). No hand-rolled IV reuse possible. | None here; if raw AES-GCM is ever added, enforce 12-byte random IV + tag verify + 32-byte key per spec. |
| 5 | `alamia_audience_normalize()` (L359) | Low | Bounds enforced: `limit` clamped 1..5000 (L364), `pageSize` 1..5000 (L366), slicing only when no upstream pagination (L375). Recipients pass through with caller fields (phone/email etc. come from the authenticated desktop caller's own query — the bridge adds only `provenance` metadata, L385-395). Memory: upstream result is already materialized before normalize; no new unbounded load introduced. | None blocking. Optional: strip unexpected recipient keys if a strict allow-list is desired later. |
| 6 | Exception mapping | OK w/ note | Global handler (L39) and dispatch catch (L327-338) return generic Arabic errors; details go to `error_log` only. Note: `HttpException` (L330), `InvalidArgumentException` (L332) and `RuntimeException` (L334) echo `$e->getMessage()` to the client — these are bridge-thrown validation/upstream messages (e.g. audience rules), not stack traces. | Optional hardening: map `RuntimeException` to a fixed message and log details server-side. |
| 7 | **`payment.receipt_status` (prod L832-862) — REMOVED, decision: defer** | **High (mitigated by removal)** | Any holder of the bridge HMAC secret could mark **any** order `paid`/`unpaid` and overwrite `payment_method` by order id, with no amount/receipt verification and no audit trail. **Action taken:** handler, dispatch case, capabilities entry, and test fixture all removed from this branch; not in the PR. | Revisit in **Phase 3** only with: (1) independent permission (dedicated `key_id`/scope, never the general bridge secret), (2) full audit log (actor, timestamp, old→new values, receipt reference), (3) human-approval path before any `paid` transition. |
| 8 | **NEW: `marketing.list` SELECT \* (L938-962)** | Medium | Returns full rows of allow-listed marketing tables (campaigns, audiences, segments, templates, quick_sends, reminders, ai_plans, tasks) to the HMAC-authenticated caller. Table names are allow-listed and `status` filter is column-checked + prepared; `LIMIT` bounded (default 20, max 100). Risk is data exposure to the desktop client, not injection. | Confirm intended; consider column allow-list per entity if rows contain secrets/PII beyond need. |
| 9 | **NEW: `orders.cancel` releases stock (dispatch L753)** | Medium | Write action on orders/inventory reachable via bridge; implemented in the same reviewed file (guarded by HMAC). | Confirm intended for the desktop client; ensure idempotent/stock-release logic is covered by store-side tests. |
| 10 | `meta.leads.mark` (L988) | Low | Prepared `UPDATE`, status allow-list `new/contacted/converted/ignored`; missing table swallowed → `table_ready:false` (no SQL leak). | None. |
| 11 | `alamia_marketing_db()` config guard (L882-913) | OK (good) | Refuses config inside web root; `require`d config outside `public_html` (`../alalamia-ai-db.php`, 0600 — verified present). PDO errors logged by class only. | None. |
| 12 | Secrets in backups | **STOP-condition check: PASS with caveat** | Bridge copies contain **no** secret literals (pattern-verified). Real secret files are outside web root with `0600`. **Caveat:** 6 backup copies sit in `public_html` (web-readable, `0644`); `.htaccess` denies only `.env`. Anyone can fetch the bridge *source* (not the secret). Owner decision 2026-12-31: accepted risk (see below); no rotation, no file moves in this task. | None now; mandatory review within 14 days (by 2027-01-14). |

## Accepted Risk (owner decision 2026-12-31) — security remediation CANCELLED for this task

> مخاطر مقبولة مؤقتًا: 6 نسخ احتياطية مكشوفة في public_html + السر لم يُدرّ.
> السبب: نسخة عمل محلية مرتبطة بالسر الحالي.
> إجراء التعويض: لا شيء الآن.
> تاريخ المراجعة الإلزامي: خلال 14 يومًا من اليوم (الموعد الأخير: 2027-01-14).

Security remediation is **cancelled in full** for this task: no files moved,
none deleted, no `.htaccess` changes, no bridge-secret rotation. Production is
closed — no further commands against it in this task. The earlier remediation
plan is withdrawn; any future remediation needs a new explicit owner approval.

## Tests

- `php -l bridge/ai-agent-bridge.php` — pass (PHP 8.3.6 CLI, local), re-run
  after the `payment.receipt_status` removal.
- Desktop test suite: full `npm test` run 2026-12-31 — **708 tests, 707 pass,
  0 fail, 1 skipped** (exit 0). Note: the suite has grown beyond the 562-test
  Phase-0 baseline; the 1 skip is pre-existing and unrelated to this change.

## Next step

PR to `develop` opened and **held for owner review/merge** (not auto-merged).
Production remains untouched/closed for this task.

