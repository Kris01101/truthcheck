# TruthCheck AI

Structure:
```
index.html        # الواجهة
api/verify.js     # السيرفر (الـ API keys هنا بس، مش في الـ frontend)
```

## التشغيل (Vercel – مجاني)
1. خد مفتاح Gemini من https://aistudio.google.com/apikey ومفتاح Tavily من https://app.tavily.com
2. ارفع الفولدر على GitHub ثم Import في https://vercel.com
3. من Settings → Environment Variables ضيف:
   - `GEMINI_API_KEY`
   - `TAVILY_API_KEY`
   - (اختياري) `GEMINI_MODEL` (الافتراضي `gemini-2.5-flash`)
4. اعمل Deploy. للتجربة المحلية: `npm i -g vercel` ثم `vercel dev`.

ملاحظة: لو فتحت index.html مباشرة من الجهاز مش هيشتغل لأنه محتاج `/api/verify`.
