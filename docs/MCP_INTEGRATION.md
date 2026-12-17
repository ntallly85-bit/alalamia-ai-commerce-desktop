# تكامل MCP في Alalamia AI Commerce

هذا المستند يوثّق طبقة MCP المضافة فوق نظام القدرات (Capability Registry) الحالي. MCP طبقة إضافية فوق REST ومركز الأوامر، وليس بديلًا عنهما.

## البنية

```
محادثة الإدارة (Admin Chat)
        │
        ├── محلل الأوامر المحلي / النموذج
        │
        ├── MCP Selector  ──►  MCP Client (InMemoryTransport)
        │                              │
        │                              ▼
        │                       MCP Server (23 أداة قراءة)
        │                              │
        │                              ▼
        │                       Capability Registry
        │                              │
        │                              ▼
        └── Command Center ◄── submitCapability (تدقيق + موافقات)
                    │
                    ├── جسر المتجر (Laravel)
                    ├── قاعدة SQLite المحلية
                    ├── خدمة الجدولة
                    └── منفّذ Android / Termux
```

- المحادثة الإدارية هي نقطة التحكم. لا توجد شاشة ثالثة.
- كل استدعاء أداة يمر عبر `commandCenter.submitCapability`، فيُسجَّل في `ai_commands` ويخضع للموافقات.
- الأدوات المعروضة عبر MCP للقراءة فقط: `scope=desktop`، `risk=low`، `approval=false`.
- الأدوات الحساسة (`approval=true`) مرفوضة في `assertExposable` ولا تظهر في `tools/list`.
- منفّذ Android يظل منفّذًا للأوامر المدعومة، وليس جهة اعتماد.

## كتالوج الأدوات (23 أداة)

| المجال | الأداة | القدرة |
|---|---|---|
| المتجر | `store_products_search` | `store.products.search` |
| المتجر | `store_products_get` | `store.products.get` |
| المتجر | `store_products_low_stock` | `store.products.low_stock` |
| المتجر | `store_orders_today` | `store.orders.today` |
| المتجر | `store_orders_get` | `store.orders.get` |
| المتجر | `store_sales_summary` | `store.sales.summary` |
| المتجر | `composite_low_stock_report` | `composite.low_stock_report` |
| العملاء | `crm_customers_search` | `crm.customers.search` |
| العملاء | `crm_customers_get` | `crm.customers.get` |
| العملاء | `crm_customers_segment_preview` | `crm.customers.segment_preview` |
| العملاء | `crm_customers_insights` | `crm.customers.insights` |
| التسويق | `marketing_audience_preview` | `marketing.audience.preview` |
| التسويق | `marketing_reminders_candidates` | `marketing.reminders.candidates` |
| التسويق | `marketing_events_upcoming` | `marketing.events.upcoming` |
| التسويق | `marketing_campaigns_list` | `marketing.campaigns.list` |
| التسويق | `marketing_campaigns_get` | `marketing.campaigns.get` |
| التسويق | `marketing_templates_list` | `marketing.templates.list` |
| التسويق | `marketing_segments_list` | `marketing.segments.list` |
| التسويق | `marketing_groups_list` | `marketing.groups.list` |
| الأجهزة | `device_status_all` | `device.status.all` |
| المهام | `tasks_list` | `tasks.list` |
| المهام | `tasks_get` | `tasks.get` |
| المهام | `tasks_failed` | `tasks.failed` |

### أدوات لا تُعرض عبر MCP

تبقى في مركز الأوامر/REST وتتطلب موافقة صريحة:

- `messaging.send_whatsapp`
- `device.send_sms`
- `store.products.update` / `store.products.archive`
- `store.orders.update_status`
- `crm.customers.update`
- `marketing.campaign.prepare`
- `marketing.reminder.create`
- `ssh.exec`

`ssh.diagnose` و`worker.termux.*` و`device.status` قدرات Android/SSH لا تُعرض عبر MCP في هذه المرحلة؛ تبقى عبر مسار الأجهزة الحالي.

## كيف يتصل الوكيل

1. المحادثة تستقبل طلب المسؤول.
2. `looksLikeToolRequest()` يحدد إن كان الطلب مرشحًا لأداة (كلمات المتجر/العملاء/التسويق/المهام/الأجهزة).
3. `createMcpSelector` يرسل تعريفات الأدوات (من `tools/list`) إلى النموذج المحلي أو Ollama، ويعيد اسم أداة ووسائط.
4. `selector.validate()` يرفض أي أداة غير مسجلة أو وسائط لا تطابق `inputSchema`.
5. `executeMcp()` يستدعي `mcp.callTool(name, args, { employeeId })`.
6. الخادم ينفّذ القدرة عبر `commandCenter.submitCapability`، فيسجل الأمر ويطبّق الموافقات.
7. النتيجة الحقيقية تُعرض في المحادثة. لا تُعتبر المهمة منفذة دون نتيجة موثقة.

## الأخطاء وإعادة المحاولة

- `UNKNOWN_TOOL`: الأداة غير مسجلة.
- `MCP_TOOL_FAILED`: فشل تنفيذ القدرة.
- `MCP_TOOL_TIMEOUT`: تجاوز مهلة الأداة (`ALALAMIA_MCP_TOOL_TIMEOUT_MS`، الافتراضي 15000ms).
- `UPSTREAM_UNAVAILABLE`: جسر المتجر أو خدمة محلية غير متاحة.
- `APPROVAL_REQUIRED`: العملية تتطلب موافقة ولم تُنفّذ.
- تكرار الطلب نفسه يُكتشف عبر بصمة الطلب (`state.lastMcp.fingerprint`) فلا يتكرر التنفيذ.
- انقطاع عميل MCP لا يوقف المحادثة الأساسية؛ تُعاد رسالة خطأ واضحة.

## التشغيل في Termux

```bash
npm ci
npm run up
```

- الواجهة: `http://127.0.0.1:4711/`
- الفحص: `http://127.0.0.1:4711/health`
- المجدول والطوابير في نافذة ثانية:

```bash
npm run up:worker
```

- خادم MCP المستقل (STDIO) للفحص:

```bash
ALALAMIA_BRIDGE_URL="https://store.example.com" \
ALALAMIA_BRIDGE_KEY_ID="..." \
ALALAMIA_BRIDGE_SECRET="..." \
npm run mcp:server
```

خادم STDIO المستقل يعرض أدوات المتجر السبعة فقط لأنها الوحيدة التي تملك مسار تنفيذ كاملًا في تلك العملية. الخادم داخل التطبيق يعرض الأدوات الـ23.

## الاختبارات

```bash
npm test          # 557 اختبارًا: 556 ناجح، 0 فاشل، 1 متجاوز
npm run test:e2e  # 7 اختبارات ناجحة
```

تغطي الاختبارات: اكتشاف الأدوات، استدعاء حقيقي، رفض الأداة غير المسجلة، رفض المدخلات غير الصالحة، انقطاع العميل، فشل الجسر، المهلة الزمنية، عدم تكرار الطلب، منع أدوات الموافقة، وقراءة المهام/الأجهزة/التسويق.

## حدود معروفة

- بيانات الشحن والدفع لا تملك قدرة مستقلة؛ تظهر فقط إن أعادها جسر المتجر ضمن الطلب.
- إسناد المهام إلى موظف لا يملك حقلًا مستقلًا في جدول المهام المجدولة.
- قراءة أوامر Android السابقة و`worker.termux.status` لا تُعرض عبر MCP حاليًا.
- لا توجد شاشة جديدة؛ العرض يبقى داخل محادثة الإدارة وبطاقات مركز الأوامر.
