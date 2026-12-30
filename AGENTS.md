

## تكامل ميتا (محدّث)
- الخدمات: `src/backend/services/conversions-api.js` (CAPI)، `meta-ads.js` (قراءة إعلانات)، `meta-leads.js` (Lead Ads)، `relay-poller.js` (سحب واتساب دوري)، `channels.js` (`listTemplates`/`sendTemplate`).
- الصفحات: `meta-capi`، `meta-ads`، `meta-leads` في `src/dashboard/app.js` مع عناصر nav في `src/dashboard/index.html`.
- ترحيلات: 31 مسودات الطلبات وإحصاءات البوت، 32 `meta_capi_*`، 33 `meta_ads_settings`، 34 `store_customers`، 35 تنظيف تكرار بيانات أندرويد (إشعارات/جهات/رسائل/مكالمات). عند إضافة ترحيل جديد حدّث أعداد `schema_migrations` في `tests/core.test.js` و`tests/fcm-campaigns.test.js`.
- إشعارات أندرويد: بصمة التخزين محسوبة على المحتوى + نافذة 10 دقائق، وليس وقت الوصول، حتى لا يتكرر الإشعار عند إعادة نشره. لا تعِد `arrivalTime` إلى بصمة التطبيق. صفحة «إدارة بيانات الهواتف» تعرض الصفوف الفريدة عند اختيار «كل الأجهزة».
- الجسر على السيرفر `1.0.9`: `marketing.status|list`, `meta.leads.list|mark`. ويب هوك `public_html/leadads-webhook.php` + إعداد `alalamia-leadads-config.php` (600 خارج الويب).
- اختبارات: `node --test tests/<file>.test.js` أثناء العمل، و`npm test` في النهاية. `sql.js` مثبّت بدقة `1.13.0` ويجب أن يبقى تثبيتًا دقيقًا (اختبار `dependency-security`).

## تطبيق أندرويد
- المستودع: `ntallly85-bit/alalamia-ai-commerce-android` (Kotlin، Gradle 8.10.2، SDK 35، JDK 17).
- بناء محلي: JDK 17 Temurin + `sdkmanager "platforms;android-35" "build-tools;35.0.0"`، ثم `./gradlew testDebugUnitTest lintDebug assembleDebug -PbackendBaseUrl=http://<LAN_IP>:4711`.
- اختبارات سطح المكتب تقرأ المستودع المجاور `../alalamia-ai-commerce-android`؛ اربطه بـ`symlink` لتشغيل الاختبارات عبر المستودعين.
- التفاصيل والفجوات: `docs/ANDROID_BUILD.md`.
