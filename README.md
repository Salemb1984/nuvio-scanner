# Nuvio Ultimate Cinematic Pro (v9.4.22)

المصدر الرسمي الموحّد لـ **Cloudflare Worker (`worker.js`)** و**الفاحص الخارجي (`scanner.mjs`)**.

## هيكل المشروع
* `worker.js` — خادم Cloudflare Workers (`nuvio-s`).
* `scanner.mjs` — الفاحص الخارجي المجدول كل 30 دقيقة عبر GitHub Actions.
* `src/shared/constants.mjs` — الثوابت المشتركة (الإصدارات، مفاتيح KV، الفلاتر).
* `src/shared/calendar.mjs` — التقويم اليومي بتوقيت الرياض (UTC+3)، تقويم الأفلام، والوصف العربي.
* `src/shared/kv-schema.mjs` — التحقق الصريح من سلامة بيانات KV عند القراءة.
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

## مصادر البيانات والإسناد (Data Sources & Attribution)

يعتمد **Nuvio Ultimate Cinematic Pro** على المصادر التالية:

- **TMDB (The Movie Database):** المصدر الأساسي لبيانات الأعمال والصور والمعرّفات الخارجية — https://www.themoviedb.org
- **Cinemeta:** مصدر توافق الحلقات وتقسيم المواسم مع Stremio / IMDb — https://v3-cinemeta.strem.io
- **TVMaze:** مصدر الإنقاذ الاحتياطي للحلقات الناقصة عند الطلب — بيانات الحلقات مقدَّمة من [TVMaze](https://www.tvmaze.com) ومرخَّصة بموجب **CC BY-SA 4.0** (https://www.tvmaze.com/api).
