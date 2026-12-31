# Phase 5 — Go-Live Prep (dry-run only, 2026-12-31)

Status: preparation only. **No production access, no live sends, no purchases.**
This document prepares two pending items so the owner can act quickly when
ready: (1) the mandatory accepted-risk review, and (2) the list of owner
inputs that unblock the next live-adjacent steps.

## 1. Accepted-risk review pack (deadline: 2027-01-14)

Accepted risk (owner decision 2026-12-31, recorded in `PROJECT-STATE.md` and
`docs/BRIDGE_TRIAGE.md`):

> مخاطرة مقبولة مؤقتًا: 6 نسخ احتياطية مكشوفة في public_html + السر لم يُدرّ.
> السبب: نسخة عمل محلية مرتبطة بالسر الحالي.
> إجراء التعويض: لا شيء الآن.
> تاريخ المراجعة الإلزامي: خلال 14 يومًا من اليوم (الموعد الأخير: 2027-01-14).

What the review needs to decide (owner, at review time — nothing executes
without a fresh explicit approval):

1. **Bridge backup copies in `public_html` (6 files, web-readable source).**
   Options to choose from at review: (a) keep accepted risk with a new date,
   (b) move backups outside the web root, (c) delete stale backups keeping
   only the latest known-good one outside the web root. The bridge source
   itself contains no secret literals (verified in Phase 1), so exposure is
   source-only today — but backup copies will drift from the live bridge.
2. **Bridge secret rotation.** Blocked by: a local working copy tied to the
   current secret. Before any rotation: confirm every client using the secret
   (desktop installs, Termux worker) can be updated in the same window, and
   prepare the rollback (previous secret + previous bridge file) per
   `docs/PRODUCTION-GO-LIVE-RUNBOOK.md`.
3. **`.htaccess` coverage.** Currently denies `.env` only. If backups stay in
   the web root temporarily, consider denying `ai-agent-bridge.php.*` —
   **production change, needs explicit owner approval at review time.**

Read-only verification the owner (or an approved session) can repeat at
review time: list backup filenames/dates in `public_html`, confirm secret
files still live outside the web root with mode `0600`, and confirm no secret
literals appear in any bridge copy (pattern counts only — never print secret
values).

## 2. Pending owner inputs (do not invent)

| # | Input | Why it unblocks | How to provide safely |
|---|-------|-----------------|-----------------------|
| 1 | `JEEB_POINT` value | Jeeb payment instructions sent to customers (Phase 2, dry-run today) | Encrypted config / env on the device, never chat |
| 2 | Sample Jeeb notification text + Android package name from the real device | Exact matching rules for wallet confirmations | Paste a redacted sample (no real customer phone/amounts beyond test) |
| 3 | Meta test credentials | Live-fire test of messaging/campaign paths with a test number only | Encrypted config (`{{secret:…}}` reference), never chat |
| 4 | External HTTPS / subdomain decision | Reaching the backend outside LAN (currently LAN-only) | Owner picks domain + hosting approach |
| 5 | Windows code-signing budget/cert choice | Removing SmartScreen warnings from the installer | Self-signed (free) / OV (~$100–300/yr) / EV (hardware token) — see `docs/WINDOWS-ACCEPTANCE.md` |
| 6 | Real-device validation slots | Termux ARM64 profile + Windows acceptance checklist execution | Owner's devices; results recorded in the respective docs |

## 3. Dashboard E2E CI failure — fixed in Phase 5

Root cause: the dashboard nav was reorganized into collapsible groups that
start closed (only `overview` open). E2E tests clicked `[data-view=…]`
buttons inside closed groups, which Playwright correctly reports as not
visible. The product behavior is correct; the tests were written for the old
flat nav.

Fix (this phase, branch `fix/phase5-e2e-nav-groups`): new
`tests/e2e/helpers/nav.js` `openView(page, view)` opens the item's group
toggle first (exactly like a user), then clicks. All five E2E files use it;
`dashboard.e2e.test.js` also gets an explicit desktop viewport (the mobile
media query hides the sidebar off-canvas). No product code changed.

Verified locally: `npm run test:e2e` → 7 pass, 0 fail.

## 4. Out of scope (unchanged)

- `payment.receipt_status` remains deferred (independent permission + full
  audit + human approval prerequisites).
- No cost fields exist in the bridge/store, so profit stays explicitly
  `null` / `profitComputable:false`.
- Visual workflow builder remains deferred pending owner spec approval.
