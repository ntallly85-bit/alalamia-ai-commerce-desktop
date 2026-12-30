# فحص تطبيق أندرويد وبناء APK

## 1. المستودع والأدوات

- الكود: `ntallly85-bit/alalamia-ai-commerce-android` (Kotlin، `com.alalamia.aicommerce`).
- Gradle Wrapper 8.10.2 مضمّن، `compileSdk 35`، `minSdk 26`، `targetSdk 35`، JDK 17.
- عنوان الخادم يُخبز وقت البناء: `-PbackendBaseUrl=` (شبكة محلية) و`-PbackendExternalUrl=` (HTTPS فقط).

## 2. بناء محلي موثّق (تم تنفيذه)

```bash
# أدوات لمرة واحدة (بدون صلاحيات جذر)
curl -sSL -o jdk17.tar.gz "https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse"
curl -sSL -o cmdline.zip "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
sdkmanager --install "platforms;android-35" "build-tools;35.0.0"

# البناء
echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew testDebugUnitTest lintDebug assembleDebug \
  -PbackendBaseUrl=http://192.168.1.50:4711 --no-daemon
```

- الناتج: `app/build/outputs/apk/debug/app-debug.apk` (≈871 KB، SHA-256 في سجل البناء).
- داخل مستودع أندرويد يوجد الآن سكربت واحد: `scripts/build-apk.sh --base-url http://<LAN_IP>:4711 [--version-code N] [--version-name X.Y.Z] [--release]` يشغّل الاختبارات وlint والبناء ويطبع SHA-256، ويستدعيه الـworkflow نفسه، والتوثيق في `docs/BUILD_APK.md` هناك.
- النتيجة: `BUILD SUCCESSFUL` في 1m32s، واختبارات الوحدة **51 ناجحة، 0 فاشلة**.
- `127.0.0.1` غير صالح للهاتف؛ استخدم عنوان جهاز Windows على الشبكة، أو اتركه فارغًا ليعتمد التطبيق على الاكتشاف اليدوي/UDP.

## 3. سير العمل (Workflow)

`.github/workflows/android-build.yml` يعمل على `push` إلى `develop`/`main` و`pull_request` و`workflow_dispatch`:

1. JDK 17 (temurin) + تثبيت `platforms;android-35` و`build-tools;35.0.0`.
2. استعادة `release.keystore` من الأسرار (`ANDROID_KEYSTORE_BASE64`...) وإلا تحذير بمفتاح تصحيح مؤقت.
3. `scripts/release-security-check.sh`.
4. `testDebugUnitTest lintDebug assembleDebug`.
5. `assembleRelease` فقط عند وجود عنوان HTTPS.
6. حذف الـkeystore دائمًا + أدلة SHA-256 ورفع `app-debug-apk` و`app-debug-...` كـartifacts.

آخر خمس تشغيلات على `develop` ناجحة (آخرها 2026-12-19). إعادة التشغيل اليدوي تحتاج توكنًا بصلاحية `actions:write` على مستودع أندرويد.

## 4. فحص التكامل مع خادم سطح المكتب

كل المسارات التي يستدعيها التطبيق موجودة في `src/backend/server.js`:

| المسار | النوع |
|---|---|
| `/api/v1/android/devices/register`, `/provision`, `/challenge`, `/refresh`, `/pair`, `/authenticate` | عام (قبل الجلسة) |
| `/api/v1/android/devices/heartbeat`, `/push-token`, `/command-key`, `/commands`, `/data/batch`, `/sync`, `/sync/ack` | جلسة جهاز موقّعة |

- `/health` عام ويُستخدم لفحص الاتصال واختيار عنوان الخادم.
- Android لا يستدعي مسارات الموظف ولا `/api/marketing-ai/*` ولا جسر Laravel مباشرة، ولا يحمل أي سر جسر داخل APK.

## 5. الفجوات المتبقية

1. **لا اختبار على جهاز فعلي أو محاكي** — الـAPK بُني ونُصّب منطقيًا لكن التسجيل والاقتران والمزامنة لم تُجرَّب على هاتف.
2. **توقيع الإصدار** يتطلب أسرار keystore ثابتة؛ بدونها كل بناء يُعتبر جهازًا جديدًا (يفقد `ANDROID_ID` والمفاتيح).
3. **عقد التكامل نسختان** (`INTEGRATION_CONTRACT.md` في المستودعين) تختلفان في الصياغة والأقسام؛ يجب توحيدهما أو جعل أحدهما مرجعًا.
4. **اختبار جسر PHP** في حزمة سطح المكتب يُتخطّى محليًا لغياب `php`؛ يعمل في CI فقط.
