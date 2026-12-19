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
│                       MCP Server (29 أداة قراءة)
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

- صفحة `MCP والأدوات` في لوحة التحكم تعرض حالة طبقة MCP وعدد الأدوات وتعريفاتها ومخططات المدخلات للمستخدم ذي صلاحية `ai.view`.
- النسخة المتقدمة من الصفحة تعرض تشخيص الاتصال الداخلي، زمن استجابة `tools/list`، إحصائيات آخر 7 أيام، وسجل الاستدعاءات مع فلاتر الحالة والبحث.
- سجل الاستدعاءات يُستخرج من `ai_commands` بعد مطابقة القدرة مع كتالوج MCP؛ لا يتم إنشاء سجل موازٍ ولا تُعرض نصوص الطلبات أو النتائج الحساسة.
- المحادثة الإدارية هي نقطة التحكم في التنفيذ؛ الصفحة الجديدة للعرض والمراقبة فقط ولا تستدعي الأدوات مباشرة.
- كل استدعاء أداة يمر عبر `commandCenter.submitCapability`، فيُسجَّل في `ai_commands` ويخضع للموافقات.
- الأدوات المعروضة عبر MCP للقراءة فقط: `scope=desktop`، `risk=low`، `approval=false`.
- الأدوات الحساسة (`approval=true`) مرفوضة في `assertExposable` ولا تظهر في `tools/list`.
- منفّذ Android يظل منفّذًا للأوامر المدعومة، وليس جهة اعتماد.

## كتالوج الأدوات (29 أداة)

| المجال | الأداة | القدرة |
|---|---|---|
| المتجر | `store_products_search` | `store.products.search` |
| المتجر | `store_products_get` | `store.products.get` |
| المتجر | `store_products_low_stock` | `store.products.low_stock` |
| المتجر | `store_products_sales` | `store.products.sales` |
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
| المراقبة | `system_health` | `system.health` |
| الأجهزة | `android_devices_health` | `android.devices.health` |
| التدقيق | `command_audit_search` | `command.audit.search` |
| MCP | `mcp_usage_analytics` | `mcp.usage.analytics` |
| العمليات | `operations_daily_report` | `operations.daily_report` |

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

`ssh.diagnose` و`worker.termux.*` و`device.status` قدرات Android/SSH لا تُعرض عبر MCP في هذه المرحلة؛ تبقى عبر مسار الأجهزة الحالي. أداة `android_devices_health` للقراءة المحلية من سجل الأجهزة فقط، ولا تنفذ أوامر على الهاتف.

### أدوات المراقبة والتقارير الجديدة

- `system_health`: فحص قاعدة البيانات وجسر المتجر والمجدول وعدد الأجهزة، مع عدم إرجاع الأسرار.
- `android_devices_health`: حالة التسجيل والاعتماد وحداثة الاتصال دون العناوين أو مفاتيح الأوامر.
- `command_audit_search`: بحث في `ai_commands` يعيد المعرّف والقدرة والحالة والتوقيت فقط؛ يتم حجب نص الطلب والنتيجة.
- `mcp_usage_analytics`: تجميع عدد الاستدعاءات حسب القدرة والحالة خلال 1–90 يومًا.
- `operations_daily_report`: يجمع المبيعات والطلبات والمخزون المنخفض من خدمات المتجر للقراءة فقط.

هذه الأدوات لا تمنح صلاحيات جديدة؛ كل استدعاء يمر عبر `submitCapability` ويسجل في `ai_commands`.

## التذكيرات الحقيقية

`marketing_reminders_candidates` يقرأ من `crm.reminders.query` في جسر Laravel. الخدمة المنفذة على الخادم:

`Modules/NotificationCenter/app/Services/StoreReminderQueryService.php`

الأنواع المدعومة من بيانات المتجر الفعلية:

- `product_repurchase`: عملاء اشتروا منتجًا ومرت مدة إعادة الشراء.
- `abandoned_cart`: سلات لم تُتبع بطلب بعد المدة المحددة.
- `back_in_stock`: مشترو منتج عاد إلى المخزون.
- `new_product` و`related_product`: عملاء من تصنيف المنتج لم يشتروا المنتج نفسه.
- `low_stock_alert` و`out_of_stock_alert`: تنبيهات مخزون للمسؤول.
- `late_order` و`order_followup`: تنبيهات طلبات للمسؤول.

الأنواع غير المتاحة تُعيد `data_status=unavailable` مع سبب واضح:

- `offer_expiry`: لا يوجد حقل تاريخ انتهاء عرض في جدول المنتجات.
- `sync_failure`: لا يوجد مصدر مزامنة مسجل على الخادم.

كل نتيجة تحتوي `candidates` و`summary` و`data_status` و`reason` و`generated_at`. الهواتف تُقنَّع في معاينة Desktop، ولا يُرسل شيء (`sendAttempted: false`). عندما تكون حالة الموافقة/الانقطاع غير معروفة تُعيد الخدمة `data_status=unverified` بدل ادعاء التحقق.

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

خادم STDIO المستقل يعرض أدوات المتجر الثمانية فقط لأنها الوحيدة التي تملك مسار تنفيذ كاملًا في تلك العملية. الخادم داخل التطبيق يعرض الأدوات الـ29.

## الاختبارات

```bash
npm test          # 557 اختبارًا: 556 ناجح، 0 فاشل، 1 متجاوز
npm run test:e2e  # 7 اختبارات ناجحة
```

تغطي الاختبارات: اكتشاف الأدوات، استدعاء حقيقي، رفض الأداة غير المسجلة، رفض المدخلات غير الصالحة، انقطاع العميل، فشل الجسر، المهلة الزمنية، عدم تكرار الطلب، منع أدوات الموافقة، وقراءة المهام/الأجهزة/التسويق.

## سجل الاستدعاءات

لا تعرض صفحة MCP سجلًا منفصلًا غير موثوق. سجل التنفيذ الرسمي يبقى في مركز الأوامر و`ai_commands`، حيث يمكن مراجعته مع حالة الموافقة والتدقيق. هذا يمنع إنشاء سجل عرض موازٍ قد يختلف عن مسار التنفيذ الفعلي.

## حدود معروفة

- بيانات الشحن والدفع لا تملك قدرة مستقلة؛ تظهر فقط إن أعادها جسر المتجر ضمن الطلب.
- إسناد المهام إلى موظف لا يملك حقلًا مستقلًا في جدول المهام المجدولة.
- قراءة أوامر Android السابقة و`worker.termux.status` لا تُعرض عبر MCP حاليًا.
- صفحة MCP تعرض الحالة والأدوات فقط؛ التنفيذ وسجل التدقيق يظلان داخل المساعد الإداري ومركز الأوامر.
