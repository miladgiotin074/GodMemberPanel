# نصب یک‌خطی روی اوبونتو

بعد از آپلود روی GitHub، روی سرور بزن:

```bash
curl -fsSL https://raw.githubusercontent.com/OWNER/REPO/main/install-ubuntu.sh | sudo bash
```

`OWNER/REPO` را با آدرس واقعی ریپو عوض کن.

اسکریپت خودش Node، Postgres، Redis، Nginx، PM2 را نصب می‌کند، ریپو را کلون می‌کند، اطلاعات لازم را می‌پرسد و سرویس‌ها را دائمی بالا می‌آورد.
