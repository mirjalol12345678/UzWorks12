# UZWORK

UZWORK freelance marketplace (`Node.js + Express + Vanilla JS + Socket.io`).

## Ishga tushirish

```bash
npm install
npm start
```

Server: `http://localhost:3000`
Health: `http://localhost:3000/api/health`
Readiness: `http://localhost:3000/api/ready`

## Yangi imkoniyatlar

- Real-time chat (`joinRoom`, `sendMessage`, `editMessage`, `deleteMessage`)
- Chat xabarini long-press / right-click bilan tahrirlash va o'chirish
- Telegram uslubidagi real user chat:
  - har profil uchun `Chat ID`
  - boshqa user `Chat ID` orqali private chat boshlash
- Gigga buyurtma berilganda freelancerga ilova ichida bildirishnoma yuborish
  - endpoint: `/api/notify/order-in-app`
  - legacy endpoint: `/api/notify/order-sms` (orqaga moslik uchun qoldirilgan)
- Profil sahifasida in-app bildirishnomalar ro'yxati va tozalash tugmasi
- Chatdan chiqish tugmasi qo'shilgan
- Botga oid frontend freelancer ma'lumotlari olib tashlangan

## Backend hardening (yangilandi)

- Request ID (`X-Request-Id`) va HTTP request log
- Security headerlar (`X-Frame-Options`, `nosniff`, `Referrer-Policy`, va boshqalar)
- CORS nazorati (env orqali origin whitelist)
- API body size limit (`API_BODY_LIMIT`, default `1mb`)
- API rate-limit:
  - global API limiter
  - auth endpoint limiter (`/api/auth`)
- Graceful shutdown (`SIGINT` / `SIGTERM`)
- `/api/health` va `/api/ready` monitoring endpointlari
- JSON DB uchun atomic write (tmp + rename)

## Chat barqarorligi (1000+ user uchun)

Serverda chat uchun quyidagilar yoqilgan:

- Socket reconnect konfiguratsiyasi (`websocket + polling`)
- DM (private room) uchun qatnashchi tekshiruvi
- Xabar yuborishga per-socket rate limit
- Room xotirasini tozalash (TTL + max room count pruning)
- Har bir user uchun alohida `user:<username>` room orqali kiruvchi DM xabarlari haqida instant signal

Kerak bo'lsa env orqali sozlashingiz mumkin:

- `CHAT_RATE_WINDOW_MS` (default: `10000`)
- `CHAT_RATE_LIMIT_MESSAGES` (default: `30`)
- `ROOM_TTL_MS` (default: `259200000`)
- `ROOM_MAX_COUNT` (default: `5000`)
- `ROOM_PRUNE_INTERVAL_MS` (default: `600000`)
- `API_RATE_LIMIT_MAX` (default: `300`)
- `AUTH_RATE_LIMIT_MAX` (default: `40`)
- `API_BODY_LIMIT` (default: `1mb`)
- `CORS_ORIGINS` (comma-separated; masalan: `http://127.0.0.1:5500,http://localhost:3000`)
- `JWT_SECRET` (production uchun majburiy tavsiya)

## GitHub + Vercel tezkor deploy

1. Kodni GitHub repository'ga push qiling.
2. Vercel'da `Add New Project` qilib shu repo'ni import qiling.
3. Framework: `Other`.
4. Root Directory: repo ildizi (`UzWork` papkasi).
5. Build Command: bo'sh qoldiring.
6. Output Directory: bo'sh qoldiring.
7. Environment Variables:
   - `JWT_SECRET` = kuchli maxfiy kalit (majburiy)
   - `CORS_ORIGINS` = `https://SIZNING-DOMEN.vercel.app,http://127.0.0.1:5500,http://localhost:5500,http://127.0.0.1:3000,http://localhost:3000`
8. `Deploy` bosing.

`vercel.json` allaqachon sozlangan:
- barcha route'lar `server.js` ga tushadi (Express SPA fallback bilan).

## Tez diagnostika

- `HTTP 405` yoki `Failed to fetch` bo'lsa:
  - noto'g'ri backend URL ishlatilayotgan bo'lishi mumkin, sahifani `Ctrl+F5` bilan yangilang;
  - Vercel env'ga `JWT_SECRET` qo'yilganini tekshiring;
  - Vercel project qayta deploy qiling.
- Local ishlatishda backendni albatta yoqing:

```bash
npm install
npm start
```

Server: `http://localhost:3000`

## Eslatma (Vercel)

- `db.json` Vercel serverless muhitida doimiy yozilmaydi, cold startdan keyin reset bo'lishi mumkin.
- Vercel serverless WebSocket uchun to'liq mos emas, shuning uchun production real-time chat uchun doimiy backend (Render/Railway/Fly.io) tavsiya etiladi.
