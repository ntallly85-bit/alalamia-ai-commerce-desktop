# قاعدة منصة التسويق المستقلة (`u581192920_Ai`)

## ما هي
قاعدة MySQL منفصلة عن قاعدة المتجر (`u581192920_Alalamiaapp`)، أُنشئت بترحيلات Laravel
(`create_marketing_core_tables` …) وتحتوي 29 جدولًا تبدأ بـ `marketing_`. التطبيق يقرأ منها
**قراءة فقط** في هذه المرحلة، ولا يكتب فيها.

## الربط
1. ملف الإعداد على السيرفر: `~/domains/alalamia.shop/alalamia-ai-db.php` بصلاحيات `600` وخارج `public_html`:
   ```php
   return [
       'dsn' => 'mysql:host=localhost;dbname=u581192920_Ai;charset=utf8mb4',
       'username' => 'u581192920_Ai',
       'password' => '••••',
   ];
   ```
   يمكن تغيير المسار بمتغير البيئة `ALAMIA_AI_DB_CONFIG`. الجسر يرفض أي ملف داخل جذر الويب (`AI_DB_CONFIG_UNSAFE`).
2. إجراءات الجسر (v1.0.6):
   - `marketing.status` → عدد صفوف كل جدول و`MAX(updated_at)` والإجمالي.
   - `marketing.list` → `{ entity, status?, limit ≤ 100 }`، والكيانات المسموحة:
     `campaigns, audiences, segments, templates, quick_sends, reminders, ai_plans, tasks`.
3. مسارات التطبيق: `GET /api/marketing/platform/status` و`GET /api/marketing/platform/:entity`
   (صلاحية `store.view`)، وصفحة **قاعدة منصة التسويق** في لوحة التحكم.

## حدود التصميم
- لا اتصال مباشر من تطبيق الديسكتوب بـMySQL: كل القراءة تمر عبر الجسر الموقّع.
- الكيانات مقيدة بقائمة بيضاء، والحالة تُرشّح بعمود `status` فقط إن وُجد.
- الكتابة/المزامنة غير مفعّلة؛ تحتاج قرارًا صريحًا (أي الجداول مصدر الحقيقة، ومنع تعارض الحملات).
