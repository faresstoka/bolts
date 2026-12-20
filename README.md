# BOLTS | بولتس

© 2026 عبد الملك خالد السعيد وفارس الدهام. جميع الحقوق محفوظة.

الموقع: https://bolts-robot-brawl.netlify.app

## الملفات

- `public/index.html`: اللعبة كاملة (التصميم والكود في ملف واحد)
- `netlify/functions/api.mts`: السيرفر (الغرف، حالة الأصدقاء، الحفظ، الحسابات)
- `netlify.toml`: إعدادات Netlify
- `package.json`: المكتبات اللي يحتاجها السيرفر

## التشغيل على جهازك

تحتاج Node.js، وبعدها من داخل المجلد:

```
npm install
npx netlify-cli dev
```

لو فتحت `public/index.html` مباشرة تشتغل اللعبة، لكن بدون الحسابات والحفظ على السيرفر.

## النشر

```
npx netlify-cli deploy --prod
```

لا ترفع مجلد `public` لوحده على Netlify، لأن السيرفر يوقف ومعه الحسابات والحفظ.
