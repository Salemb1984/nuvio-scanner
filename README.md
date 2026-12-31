# Nuvio Ultimate Cinematic Pro (v9.5.10)

المصدر الرسمي الموحّد لـ **Cloudflare Worker (`worker.js`)** و**الفاحص الخارجي (`scanner.mjs`)**.

## هيكل المشروع
* `worker.js` — خادم Cloudflare Workers (`nuvio-s`).
* `scanner.mjs` — الفاحص الخارجي، يعمل كل 30 دقيقة (انظر «التشغيل المجدول»).
* `src/shared/constants.mjs` — الثوابت المشتركة (الإصدارات، مفاتيح KV، الفلاتر).
* `src/shared/calendar.mjs` — التقويم اليومي بتوقيت الرياض (UTC+3)، تقويم الأفلام، والوصف العربي.
* `src/shared/kv-schema.mjs` — التحقق الصريح من سلامة بيانات KV عند القراءة.
* `src/worker/episode-ledger.mjs` — سجل الحلقات المكتشفة بعد آخر نشر، لتوحيد رقم الحلقة بين الرئيسية والبحث والتفاصيل.
* `src/worker/subrequest-budget.mjs` — عدّاد طلبات Cloudflare لكل قائمة (حد الخطة المجانية 50).
* `src/worker/title-details.mjs` — حقول صفحة التفاصيل الإضافية: الممثلون وصورهم، والمخرج، والكاتب، والصانع، والإعلانات، والحالة، والتكلفة والإيرادات، والحلقة القادمة، والبلد واللغة، والتصنيف العمري، ومدة الحلقة.
* `src/worker/title-search.mjs` — البحث بالعنوان: تصحيح أخطاء الكتابة، وتجربة الكتابات العربية الأخرى.
* `src/shared/search-text.mjs` — مقارنة النصوص والكتابات العربية، ويستخدمها البحثان.
* `src/worker/person-search.mjs` — البحث باسم الممثل أو المخرج: مطابقة الاسم بالعربية والإنجليزية، واختيار الأعمال، وصفحة الشخص.
* `src/worker/list-items-cache.mjs` — ملف واحد محفوظ لأعمال كل صفحة في القوائم.
* `src/poster-engine.mjs` — محرّك البوسترات المحلي المعزول (SVG للتلفزيون + JPEG للآيباد).
* `scripts/aio-check.mjs` — أداة الفحص اليدوي المستوردة مباشرة من `scanner.mjs`.
* `tests/` — اختبارات آلية مدمجة (`node --test`) بدون مكتبات خارجية.

## التشغيل والتحقق المحلي (في GitHub Codespaces)
```bash
npm run verify
```

## النشر التلقائي (CI/CD)
* أي رفع إلى فرع `main` يشغّل `ci.yml` للتحقق من الصياغة والاختبارات.
* يقوم `deploy-worker.yml` بنشر `worker.js` تلقائياً إلى `nuvio-s` باستخدام أسرار GitHub الحالية (`CF_API_TOKEN`، `CF_ACCOUNT_ID`، `CF_KV_NAMESPACE_ID`) مع `--keep-vars` للحفاظ على جميع أسرار Cloudflare كما هي.

## التشغيل المجدول
* **المشغّل الأساسي:** Cron في Cloudflare Worker كل 30 دقيقة، ويطلب من GitHub تشغيل `scanner.yml`. يحتاج السر `GH_DISPATCH_TOKEN` في Cloudflare، وبدونه لا يعمل إلا المشغّل الاحتياطي.
* **المشغّل الاحتياطي:** جدولة GitHub Actions عند الدقيقة 17 و47، ويتخطى نفسه إذا كان آخر فحص سليم أحدث من 40 دقيقة.
* عند تعطل AIOStreams يتوقف فحص النسخ المبكرة فقط، ويستمر نشر الكتالوجات، ويظهر التشغيل في GitHub فاشلاً للتنبيه.
* عند بطء AIOStreams يتوقف البحث بعد 9 دقائق من بداية التشغيل، ثم تُنشر الكتالوجات، ويُترك الباقي للتشغيل التالي مع تحذير في صفحة التشغيل.

## الإعدادات

| الاسم | المكان | الحاجة |
| --- | --- | --- |
| `TMDB_API_KEY` | Cloudflare و GitHub | إلزامي |
| `AIOSTREAMS_URL` | GitHub (إلزامي) و Cloudflare (لصفحة `/status`) | إلزامي للفاحص |
| `CF_API_TOKEN` و `CF_ACCOUNT_ID` و `CF_KV_NAMESPACE_ID` | GitHub | إلزامي |
| `GH_DISPATCH_TOKEN` | Cloudflare | للمشغّل الأساسي |
| `GH_REPO` و `GH_WORKFLOW_FILE` و `GH_WORKFLOW_REF` | Cloudflare | اختياري، لتغيير المستودع أو الفرع |
| `STATUS_KEY` | Cloudflare | لفتح `/status` و `/debug` |
| `PUBLIC_ORIGIN` | Cloudflare | اختياري، النطاق المستخدم في روابط البوسترات |

## مصادر البيانات والإسناد (Data Sources & Attribution)

يعتمد **Nuvio Ultimate Cinematic Pro** على المصادر التالية:

- **TMDB (The Movie Database):** المصدر الأساسي لبيانات الأعمال والصور والمعرّفات الخارجية — https://www.themoviedb.org
- **Cinemeta:** مصدر توافق الحلقات وتقسيم المواسم مع Stremio / IMDb — https://v3-cinemeta.strem.io
- **TVMaze:** مصدر الإنقاذ الاحتياطي للحلقات الناقصة عند الطلب — بيانات الحلقات مقدَّمة من [TVMaze](https://www.tvmaze.com) ومرخَّصة بموجب **CC BY-SA 4.0** (https://www.tvmaze.com/api).

**خصوصية البحث**
- نص البحث يُرسل إلى TMDB. والنص اللاتيني الذي لا يجد نتيجة مطابقة يُرسل أيضًا إلى Cinemeta، وللمسلسلات إلى TVMaze، لتصحيح الكتابة.
- الأداة لا تكتب نص البحث في رسائل السجل. لكن سجلات Cloudflare Workers، إذا كانت مفعّلة، تحفظ روابط الطلبات، وفيها نص البحث، لمدة محدودة، ولا يراها إلا من يملك صلاحية على الحساب.
