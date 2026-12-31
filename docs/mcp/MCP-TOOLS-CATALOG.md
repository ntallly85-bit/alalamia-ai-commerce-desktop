# MCP Tools Catalog (Phase 3)

Source of truth in code: `EXPOSED_CAPABILITIES` in `src/mcp/tool-map.js`.
Tool name = capability id lowercased with non-alphanumerics replaced by `_`.

## Read-only tier (30 capabilities, 32 tool names incl. aliases)

Store: `store_products_search`, `store_products_get`, `store_products_low_stock`
(+ alias **`inventory_check`**), `store_products_sales`, `store_orders_today`,
`store_orders_get`, `store_sales_summary`, `finance_profit_summary`
(revenue only — net profit is **not computable** without cost data; the result
says so explicitly), `composite_low_stock_report`.

CRM: `crm_customers_search`, `crm_customers_get`, `crm_customers_segment_preview`,
`crm_customers_insights`.

Marketing (read): `marketing_audience_preview`, `marketing_reminders_candidates`,
`marketing_events_upcoming`, `marketing_campaigns_list`, `marketing_campaigns_get`,
`marketing_templates_list`, `marketing_segments_list`, `marketing_groups_list`.

Ops: `device_status_all`, `tasks_list`, `tasks_get`, `tasks_failed`,
`system_health`, `android_devices_health`, `command_audit_search`,
`mcp_usage_analytics`, `operations_daily_report`.

Preview: `notifications_fcm_preview` (+ alias **`messaging_preview`** —
local-only, `sendAttempted: false`).

## Draft tier (Task 4, approval-gated, risk medium)

| Tool | Capability | Effect | Never does |
|---|---|---|---|
| `orders_create_draft` | `orders.create_draft` | Creates a local order draft (`status: draft`) via `orderDrafts.startOrUpdate` | confirm, approve, send to customer |
| `campaigns_create_draft` | `campaigns.create_draft` | Audience + Preflight + dry-run marketing task awaiting approval | send, schedule live |

Both require: client with `draft` scope + `draftEnabled`, and the backend
approving execute path (`commandCenter`). Without either, the call is refused
(`FORBIDDEN` / `APPROVAL_REQUIRED`) before execution.

## Resources

`alalamia://system/health` · `alalamia://store/sales-summary` ·
`alalamia://inventory/low-stock` · `alalamia://operations/daily-report`

## Prompts

`sales_analysis` · `inventory_analysis` · `customer_analysis` ·
`management_report` · `campaign_draft_prep` (prep only — no send)

## Standalone STDIO subset

`scripts/mcp-server.js` exposes only the 9 store/composite capabilities that
have a real bridge execution path in that process (incl. `finance_profit_summary`
and the `inventory_check` alias).
