# اكتشاف Laravel الفعلي (نتائج الفحص)

تاريخ الفحص: 2026-12-13. الخادم: Hostinger، المستخدم `u581192920`، المسار `~/domains/alalamia.shop/public_html`.
الاتصال: SSH على المنفذ 65002 بمفتاح `~/.ssh/alalamia_hostinger` (تم تثبيت المفتاح العام في `authorized_keys`).

## النسخة والبنية

- Laravel Framework **12.66.0**، PHP على الويب **8.4.28**، PHP CLI **8.2.36**.
- المشروع كامل داخل `public_html` (يحتوي `artisan` و`composer.json` و`vendor`).
- الوحدات في `Modules/` وليست في `app/`. الوحدة المعنية: `Modules/AI`.
- Laravel AI package موجود في `vendor/laravel/ai`، و`Laravel\Ai\Tools\Request` بسيط وقابل للإنشاء: `new Request(array $arguments)`.

## الخدمات المكتشفة (مسارات حقيقية)

| الاسم | المسار |
|---|---|
| ProductSuggestionInterface | `Modules/AI/app/Contracts/ProductSuggestionInterface.php` |
| SearchProductsTool | `Modules/AI/app/Tools/SearchProductsTool.php` |
| GetSimilarProductsTool | `Modules/AI/app/Tools/GetSimilarProductsTool.php` |
| SearchOffersTool | `Modules/AI/app/Tools/SearchOffersTool.php` |
| ListVendorsTool / ListBrandsTool | `Modules/AI/app/Tools/` |
| AddToCartTool | `Modules/AI/app/Tools/AddToCartTool.php` |
| UpdateCartQuantityTool | `Modules/AI/app/Tools/UpdateCartQuantityTool.php` |
| CheckoutTool | `Modules/AI/app/Tools/CheckoutTool.php` |
| GetOrderStatusTool | `Modules/AI/app/Tools/GetOrderStatusTool.php` |
| CustomerOrderStatusService | `Modules/AI/app/Services/CustomerOrderStatusService.php` |
| CartSelectionContext | `Modules/AI/app/Services/ShoppingAssistant/CartSelectionContext.php` |
| MinimumOrderGuard | `Modules/AI/app/Services/ShoppingAssistant/MinimumOrderGuard.php` |
| CartActionCollector | `Modules/AI/app/Services/ShoppingAssistant/CartActionCollector.php` |
| ProductCollector | `Modules/AI/app/Services/ShoppingAssistant/ProductCollector.php` |
| ShownProductStore | `Modules/AI/app/Services/ShoppingAssistant/ShownProductStore.php` |
| ShoppingAssistantService | `Modules/AI/app/Services/ShoppingAssistant/ShoppingAssistantService.php` |
| AgentLoopService | `Modules/AI/app/Services/ShoppingAssistant/AgentLoopService.php` |
| CurrentAuthUser | `Modules/AI/app/Utils/CurrentAuthUser.php` |
| LocalShoppingEngine | `Modules/AI/app/Services/ShoppingAssistant/LocalShoppingEngine.php` (لا يستخدمه الجسر) |

## تواقيع مهمة

```php
ProductSuggestionInterface::suggest(string $query, ?string $category = null, array $attributes = [],
  int $limit = 5, ?float $maxPriceUsd = null, ?bool $hasVariation = null, ?string $sort = null,
  ?string $brand = null, ?string $store = null): array{total:int, products:array}
ProductSuggestionInterface::vendors(int $limit = 10, ?string $query = null): array
ProductSuggestionInterface::brands(int $limit = 15, ?string $query = null): array
ProductSuggestionInterface::offers(int $limit = 5, ?string $query = null, ?float $maxPriceUsd = null): array
ProductSuggestionInterface::flashDeals(...) / featuredDeals(...)
ProductSuggestionInterface::formatById(int $productId): ?array
ProductSuggestionInterface::similar(int $productId, int $limit = 5): array
```

الأدوات ترث `Laravel\Ai\Contracts\Tool` ولها `handle(Laravel\Ai\Tools\Request $request): string` يعيد JSON.

## السلة والضيوف

- جدول `guest_users`: `id, ip_address, fcm_token, created_at, updated_at`. المعرّف رقمي.
- المسار الرسمي لإنشاء ضيف: `GET /api/v1/get-guest-id` (RestAPI\v1\GeneralController::get_guest_id) → `GuestUser::create`.
- `CartManager::add_to_cart($request)` و`CartManager::update_cart_qty($request)` يعتمدان على `session('guest_id')` أو `$request->guest_id`، والعميل الضيف يُخزَّن في `carts.customer_id` مع `is_guest=1`.
- `AddToCartTool` يستخدم `CartSelectionContext->cartOwner()`؛ يجب ضبط السياق: `set(null, (string)$guestId, [])`، وضبط جلسة Laravel بـ `guest_id` قبل الاستدعاء.
- `CheckoutTool` يتحقق من السلة والحد الأدنى MOQ عبر `MinimumOrderGuard`، ويعيد حالة `checkout` أو `needs_minimum` أو `empty_cart`.
- صفحة `checkout-details` تقرأ `session('guest_id')`؛ لذلك رابط الشراء يجب أن يفتح جلسة المتجر أولًا. الجسر ينفذ ذلك عبر `cart.open` (توكن موقّع + تعيين كوكي الجلسة المشفر).
- `getWebConfig('guest_checkout') = 1` (الدفع كضيف مفعّل).
- جلسات Laravel: driver `file`، اسم الكوكي محفوظ في `config('session.cookie')`.

## أعمدة مهمة

- `categories`: `id, name, slug, icon, icon_storage_type, parent_id, position, created_at, updated_at, home_status, auction_home_status, priority`.
- `carts`: `id, customer_id, cart_group_id, product_id, product_type, digital_product_type, color, choices, variations, variant, quantity, price, tax, discount, tax_model, is_checked, slug, name, thumbnail, seller_id, seller_is, created_at, updated_at, shop_info, shipping_cost, shipping_type, is_guest`.

## ما لم يُعدَّل

لم يُعدَّل أي ملف Laravel أو route أو config أو قاعدة بيانات. الملف الوحيد المضاف على الاستضافة: `public_html/ai-agent-bridge.php`.

## حالة الجسر

- الملف مرفوع ويعمل، والسر مضبوط. `health` يعيد `laravel=12.66.0` و`php=8.4.28` و`guest_checkout=true`.
- السر الفعلي: `/home/u581192920/domains/alalamia.shop/alalamia-bridge-secret.php` يعيد `['key_id' => 'windows-1', 'secret' => '<random>']`، بصلاحيات 0600، خارج `public_html`. لم يعمل المسار `/home/u581192920/alalamia-bridge-secret.php` لأن PHP-FPM لا يمرر `HOME`، فيستخدم الجسر `dirname(__DIR__)` (جذر مشروع Laravel).
- نجح الاختبار الحي لـ`capabilities` و`products.search` و`products.get` و`products.similar` و`catalog.categories` و`cart.create/get/add/update/remove` و`checkout.link`، ورابط `cart.open` يعيد 302 إلى `/checkout-details` مع كوكي جلسة.
- اكتُشف أثناء الاختبار أن عميل الجسر كان يرسل `session` بدل `guest_id`، وتم إصلاحه وإضافة اختبار انحدار.
