# God Member Panel

پنل داخلی ادمین برای دعوت کاربران به گروه تلگرام — ربات + Mini App.

- **Frontend:** Next.js + Tailwind (Telegram Mini App)
- **Backend:** Fastify (Node.js) + grammY bot
- **Worker:** BullMQ (مستقل از پنل)
- **MTProto:** [teleproto](https://docs.teleproto.dev/) از طریق SOCKS5
- **DB / Queue:** PostgreSQL + Redis

## معماری

```
Mini App / Bot  →  API (Fastify)  →  Postgres
                       │
                       └─ Redis/BullMQ  →  Worker (teleproto + SOCKS5) → Telegram
```

هر سفارش در صف `gmp-orders` قرار می‌گیرد و توسط ورکر جداگانه اجرا می‌شود:

1. انتخاب اکانت از استخر (LRU + سهمیه ساعتی/روزانه)
2. اجرای موازی کنترل‌شده اکانت‌ها با قفل Redis
3. Claim اتمی تارگت‌ها (جلوگیری از دوباره‌کاری)
4. Join → Invite → Leave
5. Skip اکانت بدون حق Invite / FloodWait / PEER_FLOOD
6. در صورت باقی‌ماندن تارگت: attach اکانت جدید یا requeue با کول‌داون

### بهینه‌سازی‌های اعمال‌شده

- کش تنظیمات (memory + Redis TTL)
- قفل اکانت و سقف همزمانی سراسری در Redis
- claim اتمی `PENDING → CLAIMED` برای تارگت‌ها
- بازیابی `CLAIMED` گیرکرده بعد از کرش ورکر
- SSE با reconnect نمایی + polling سبک
- صف مجدد سفارش با سقف retry (جلوگیری از حلقه بی‌نهایت)

## پیش‌نیاز

- Node.js 20+
- Docker (برای Postgres و Redis در توسعه) یا نصب مستقیم
- پروکسی SOCKS5 روی `127.0.0.1:10808` (قابل تغییر در پنل)
- `api_id` / `api_hash` از [my.telegram.org](https://my.telegram.org)
- توکن ربات از [@BotFather](https://t.me/BotFather)

## راه‌اندازی توسعه (ویندوز)

```bash
# 1) وابستگی‌ها
npm install

# 2) دیتابیس و ردیس
docker compose up -d

# 3) تنظیم .env
copy .env.example .env
# BOT_TOKEN, ADMIN_TELEGRAM_IDS, TG_API_ID, TG_API_HASH را پر کنید
# برای تست محلی بدون تلگرام: ALLOW_DEV_LOGIN=true

# 4) Prisma
npm run db:push

# 5) بیلد پکیج‌های مشترک
npm run build -w @gmp/shared
npm run build -w @gmp/db

# 6) سه پروسه
npm run dev:api
npm run dev:worker
npm run dev:web
```

- API: http://localhost:4000  
- Mini App: http://localhost:3000  

در حالت `ALLOW_DEV_LOGIN=true` مرورگر بدون Telegram WebApp هم وارد می‌شود.

### اتصال Mini App به ربات

1. در BotFather دستور `/newapp` و آدرس HTTPS مینی‌اپ را تنظیم کنید.
2. در پروداکشن `PUBLIC_WEB_URL` باید همان دامنه HTTPS باشد.
3. `ADMIN_TELEGRAM_IDS` را با آیدی عددی خودتان پر کنید.

## دستورات ربات

| دستور | توضیح |
|--------|--------|
| `/start` | باز کردن مینی‌اپ |
| `/status` | وضعیت سیستم |
| `/orders` | آخرین سفارش‌ها |
| `/help` | راهنما |

## تنظیمات ضد محدودیت (پنل)

قابل تغییر از صفحه Settings:

- تأخیر تصادفی بین دعوت‌ها
- سقف دعوت ساعتی/روزانه هر اکانت
- حداکثر اکانت در هر سفارش
- ضریب کول‌داون FloodWait
- ساعات غیرفعال بعد از PEER_FLOOD
- پروکسی SOCKS5 سراسری

## استقرار اوبونتو (یک خط)

روی سرور تازه:

```bash
curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/install-ubuntu.sh -o /tmp/gmp-install.sh && sudo bash /tmp/gmp-install.sh
```

اسکریپت `install-ubuntu.sh` این‌ها را انجام می‌دهد:

- نصب Node 20، Postgres، Redis، Nginx، PM2، Git
- کلون ریپو در `/opt/god-member-panel`
- گرفتن تعاملی: دامنه، BOT_TOKEN، api_id/hash، پروکسی SOCKS5، ادمین‌ها
- ساخت `.env`، `db push`، بیلد، Nginx reverse proxy، PM2 startup دائمی

بعد از نصب، دامنه را به IP سرور بده و برای HTTPS:

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com
```

## ایمپورت سشن

در صفحه اکانت‌ها:

```
sessionString
phone|sessionString
label|phone|sessionString
```

Health-check از طریق همان پروکسی SOCKS5 انجام می‌شود.

## امنیت

- سشن استرینگ‌ها را مثل پسورد نگه دارید؛ در git نگذارید.
- فقط ادمین‌های whitelist به پنل دسترسی دارند.
- `JWT_SECRET` و توکن ربات را در پروداکشن قوی انتخاب کنید.
- `ALLOW_DEV_LOGIN` را در سرور خاموش کنید.
