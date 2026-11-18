/* ============================================================
   Сервер тренажёра ЕГЭ
   Задача: отдавать банк заданий только тем, кто оплатил доступ.
   Банк лежит в data/bank.json и НИКОГДА не попадает в браузер
   без действующего токена.

   Коды доступа хранятся через store.js:
     • PostgreSQL, если задана переменная окружения DATABASE_URL;
     • файл data/codes.json — только для локальной разработки.
   ============================================================ */

const express = require("express");
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const { createStore, OK, NOT_FOUND, EXPIRED, USED_UP } = require("./store");
const { requireYooKassaIp } = require("./webhook-guard");
const { rateLimit } = require("./ratelimit");
const yookassa = require("./yookassa");
const mailer = require("./mailer");
const monitor = require("./monitor");
const aiCheck = require("./ai-check");
const aiLimits = require("./ai-limits");
const backup = require("./backup");
const loadwatch = require("./loadwatch");

/* Мониторинг включаем раньше всего остального: с этого момента каждый
   console.error и любое необработанное исключение уходят в Telegram/почту. */
monitor.init({ mailer, name: "Тренажёр ЕГЭ" });

const app = express();

/* Приложение стоит за одним прокси хостинга. Без этого req.ip вернёт адрес
   балансировщика, и белый список IP для вебхука станет бесполезен.
   Доверяем ровно одному прокси, а не всей цепочке: при "trust proxy": true
   посетитель может сам подставить X-Forwarded-For и обойти ограничители
   частоты в ratelimit.js. Число = сколько прокси стоит перед приложением. */
app.set("trust proxy", 1);
app.disable("x-powered-by");

/* Счётчик нагрузки стоит первым: он должен видеть каждый запрос,
   включая те, что отклонит ограничитель или разбор тела. */
app.use(loadwatch.middleware);

/* Размер тела запроса. Обычным запросам хватает 64 КБ, и больше им не
   даём. Но прогресс ученика и черновик билета крупнее: у них свои
   проверки размера ниже (400 и 600 тысяч символов), и общий лимит не
   должен срезать их раньше — иначе у активного ученика прогресс молча
   перестаёт сохраняться на сервере. */
const jsonSmall = express.json({ limit: "64kb" });
const jsonLarge = express.json({ limit: "2mb" });
app.use((req, res, next) => {
  const big = req.path === "/api/progress" || req.path === "/api/works" || req.path.startsWith("/api/works/");
  return (big ? jsonLarge : jsonSmall)(req, res, next);
});

/* Сжатие HTML-страниц. Отдаются строкой через res.send; сжимаем на лету
   и запоминаем результат: страницы-шаблоны между запросами не меняются,
   так что повторно тот же текст не жмём. */
const htmlGzCache = new Map();
app.use((req, res, next) => {
  if (!/\bgzip\b/.test(req.headers["accept-encoding"] || "")) return next();
  const send = res.send;
  res.send = function (body) {
    if (typeof body === "string" && body.length > 2048 && !res.getHeader("Content-Encoding") &&
        /html/.test(String(res.getHeader("Content-Type") || ""))) {
      let gz = htmlGzCache.get(body);
      if (!gz) {
        gz = zlib.gzipSync(Buffer.from(body, "utf8"), { level: 6 });
        if (htmlGzCache.size >= 40) htmlGzCache.clear();
        htmlGzCache.set(body, gz);
      }
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      return send.call(this, gz);
    }
    return send.call(this, body);
  };
  next();
});

/* ---------- цены и предметы (единый источник для витрины и оплаты) ---------- */
/* Цена: обычная, акционная и признак акции — единый источник для витрины и оплаты.
   Акция выключается переменной SALE_ACTIVE=0 (тогда снова действует обычная цена). */
const PRICE_REGULAR = Number(process.env.PRICE_REGULAR || 990);
const PRICE_SALE    = Number(process.env.PRICE_SALE || 550);
const SALE_ACTIVE   = String(process.env.SALE_ACTIVE ?? "1") !== "0";
const BASE_PRICES = { social: PRICE_REGULAR };
function priceOf(key){
  const base = BASE_PRICES[key] ?? PRICE_REGULAR;
  return SALE_ACTIVE ? PRICE_SALE : base;
}
function oldPriceOf(key){
  const base = BASE_PRICES[key] ?? PRICE_REGULAR;
  return SALE_ACTIVE && PRICE_SALE < base ? base : null;
}
/* Проверка у живого преподавателя. Цену назначает сам преподаватель в
   кабинете; сайт удерживает комиссию и выплачивает остаток вручную.
   Границы нужны, чтобы случайный нуль или опечатка в три знака не ушли
   ученику в платёж. Комиссию считаем от цены и округляем в пользу
   преподавателя — так сумма к выплате никогда не занижается. */
/* Куда падают заявки преподавателей. Отдельной переменной, потому что
   это ящик владельца сайта, а SUPPORT_EMAIL видят ученики. */
const MODERATION_EMAIL = process.env.MODERATION_EMAIL || process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";
const TEACHER_COMMISSION = Math.min(90, Math.max(0, Number(process.env.TEACHER_COMMISSION || 25)));
const TEACHER_PRICE_MIN  = Number(process.env.TEACHER_PRICE_MIN || 150);
/* Оценку предлагаем после пятой проверенной работы: раньше ученик ещё
   не знает преподавателя, а средний балл по двум мнениям — случайность.
   Показываем рейтинг тоже от пяти оценок, до этого честнее число работ. */
/* Сколько символов считаем разбором. Порог низкий намеренно: он отсекает
   точку и пробел, но не связывает руки тому, кто пишет коротко по делу. */
const CHECK_NOTE_MIN = Number(process.env.CHECK_NOTE_MIN || 10);
const RATING_AFTER_WORKS = Number(process.env.RATING_AFTER_WORKS || 5);
const RATING_SHOW_FROM   = Number(process.env.RATING_SHOW_FROM || 5);
const TEACHER_PRICE_MAX  = Number(process.env.TEACHER_PRICE_MAX || 2000);
function teacherFee(price)   { return Math.floor(Number(price) * TEACHER_COMMISSION / 100); }
function teacherShare(price) { return Number(price) - teacherFee(price); }

/* ---------- покупка пакетом ----------
   Когда платят за группу одной суммой — школа, родительский комитет,
   репетитор за свой класс. Коды создаются одной транзакцией и уходят
   одним письмом тому, кто платил; он раздаёт их сам.

   Скидки по умолчанию НЕТ: пакет — это количество × цена. Если когда-то
   понадобится, задаётся переменной PACK_DISCOUNTS в виде
   «от скольких:процент» через запятую, например PACK_DISCOUNTS=30:10
   (от 30 кодов — 10%). Пустая переменная или её отсутствие — без скидки. */
const PACK_MIN = Math.max(2, Number(process.env.PACK_MIN || 5));
const PACK_MAX = Math.min(500, Number(process.env.PACK_MAX || 100));
const PACK_DISCOUNTS = (() => {
  const raw = process.env.PACK_DISCOUNTS || "";
  const out = [];
  for (const part of String(raw).split(",")) {
    const [from, pct] = part.split(":").map(x => parseInt(String(x).trim(), 10));
    if (from > 0 && pct > 0 && pct < 90) out.push({ from, pct });
  }
  return out.sort((a, b) => b.from - a.from);   // сначала самый большой порог
})();

/* Цена пакета. Скидка считается от суммы, а не от цены кода: так итог
   не зависит от того, в каком порядке округлять, и совпадает с тем,
   что увидит покупатель на витрине. */
function packQuote(count) {
  const n = Math.round(Number(count));
  const one = priceOf("social");
  const base = one * n;
  const step = PACK_DISCOUNTS.find(d => n >= d.from) || null;
  const pct = step ? step.pct : 0;
  const total = Math.round(base * (100 - pct) / 100);
  return { count: n, one, base, pct, total, perCode: Math.round(total / n) };
}

const SUBJECT_TITLES = { social: "Обществознание" };
const SITE_URL = (process.env.SITE_URL || "").replace(/\/+$/, "");
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";

const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");

if (!process.env.JWT_SECRET) {
  console.warn(
    "ВНИМАНИЕ: JWT_SECRET не задан, используется случайный ключ. " +
    "После КАЖДОГО перезапуска все выданные токены станут недействительны, " +
    "покупателей выкинет на витрину и они сожгут активации кода. " +
    "Задайте JWT_SECRET в переменных окружения Railway."
  );
}
if (!SITE_URL) {
  console.warn(
    "ВНИМАНИЕ: SITE_URL не задан. Адрес возврата после оплаты будет собран " +
    "из заголовка Origin — задайте SITE_URL, например https://ваш-домен.ru."
  );
}

const store = createStore();

/* ---------- банк заданий: читаем один раз при старте ---------- */
const BANK_ALL = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "bank.json"), "utf8"));

/* ---------- группы смыслового сходства ----------
   data/sim-groups.json считается скриптом scripts/sim-groups.js и
   проставляет заданиям пометку «это про то же самое». Подборка потом
   не берёт два задания из одной группы, пока есть другой материал.
   Файла нет — ничего не ломается: пометок просто не будет. */
(function attachSimGroups() {
  let map = null;
  try {
    map = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "sim-groups.json"), "utf8"));
  } catch (e) { return; }
  let n = 0;
  const mark = q => { if (q && map[q.id]) { q.sim = map[q.id]; n++; } };
  /* Оба раздела банка: подборка по блокам берёт задания из обоих. */
  for (const subject of Object.keys(BANK_ALL.LINE_BANK || {})) BANK_ALL.LINE_BANK[subject].forEach(mark);
  for (const subject of Object.keys(BANK_ALL.BANK || {})) ((BANK_ALL.BANK[subject] || {}).questions || []).forEach(mark);
  if (n) console.log("Группы похожих заданий: размечено " + n +
                     " в " + new Set(Object.values(map)).size + " группах");
})();

/* ---------- пробный билет: один общий шаблон для всех ----------
   Открывается без оплаты и кода. Содержит по одному заданию на каждую
   линию части 1 (для обществознания — 16). Состав задаётся переменной
   DEMO_IDS (список id через запятую, по одному на линию); без неё
   берётся первое задание каждой линии. Часть 2 в пробный билет не
   входит — банк развёрнутых ответов остаётся за оплатой. */
const DEMO_SUBJECT = process.env.DEMO_SUBJECT || "social";
function buildDemoTicket() {
  const lines = BANK_ALL.LINE_BANK[DEMO_SUBJECT] || [];
  const byLine = {};
  for (const q of lines) (byLine[q.line] = byLine[q.line] || []).push(q);
  const wanted = String(process.env.DEMO_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  const questions = Object.keys(byLine).map(Number).sort((a, b) => a - b).map(n => {
    const pool = byLine[n];
    const chosen = pool.find(q => wanted.includes(q.id)) || pool[0];
    // Схемы и изображения требуют токена — в пробный билет их не берём.
    const { map, img, ...rest } = chosen;
    return { ...rest, id: rest.id || ("L" + n + "-demo") };
  });
  const maxPoints = questions.reduce((s, q) => s + (q.points || 0), 0);
  return {
    subject: DEMO_SUBJECT,
    name: (BANK_ALL.BANK[DEMO_SUBJECT] && BANK_ALL.BANK[DEMO_SUBJECT].name) || SUBJECT_TITLES[DEMO_SUBJECT] || DEMO_SUBJECT,
    questions,
    meta: { count: questions.length, maxPoints, minutes: 45 }
  };
}
const DEMO = (() => {
  const t = buildDemoTicket();
  const raw = Buffer.from(JSON.stringify(t));
  return { ticket: t, raw, gzip: zlib.gzipSync(raw, { level: 6 }),
           etag: '"' + crypto.createHash("sha1").update(raw).digest("base64url") + '"' };
})();

/* ---------- главная страница: подставляем адрес сайта и метку сборки ----------
   index.html содержит canonical, og:url и og:image, которым нужен
   полный адрес, и версию app.js для сброса кэша. */
const BUILD = "2026-11-18-r1";     // метка сборки сервера
let PAGE_CACHE = null;
function renderIndex(req) {
  const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol || "https") + "://" + req.get("host"));
  if (PAGE_CACHE && PAGE_CACHE.base === base) return PAGE_CACHE.html;
  const tpl = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
  const html = tpl
    .replace(/\{\{SITE_URL\}\}/g, base)
    .replace(/\{\{BUILD\}\}/g, BUILD)
    /* цена для разметки поисковиков и og — из priceOf(), руками нигде не пишем */
    .replace(/\{\{PRICE\}\}/g, String(priceOf("social")))
    .replace(/\{\{PRICE_REGULAR\}\}/g, String(PRICE_REGULAR));
  PAGE_CACHE = { base, html };
  return html;
}
function sendIndex(req, res, status = 200) {
  res.status(status).type("html").setHeader("Cache-Control", "no-cache");
  res.send(renderIndex(req));
}

/* Ответ /api/bank — около 1.1 МБ и не меняется между запросами.
   Готовим тело и его gzip-версию один раз на каждый набор предметов. */
const bankCache = new Map();
function bankPayload(allowed) {
  const key = [...allowed].sort().join(",");
  if (bankCache.has(key)) return bankCache.get(key);

  const out = { BANK: {}, LINE_BANK: {}, PART2: {}, READING: {}, MAPS: {}, IMAGES: {}, GALLERY: {} };
  for (const s of allowed) {
    if (BANK_ALL.BANK[s]) out.BANK[s] = BANK_ALL.BANK[s];
    if (BANK_ALL.LINE_BANK[s]) out.LINE_BANK[s] = BANK_ALL.LINE_BANK[s];
    if (BANK_ALL.PART2[s]) out.PART2[s] = BANK_ALL.PART2[s];
    if (BANK_ALL.READING[s]) out.READING[s] = BANK_ALL.READING[s];
    if (BANK_ALL.MAPS && BANK_ALL.MAPS[s]) out.MAPS[s] = BANK_ALL.MAPS[s];
    if (BANK_ALL.IMAGES && BANK_ALL.IMAGES[s]) out.IMAGES[s] = BANK_ALL.IMAGES[s];
    if (BANK_ALL.GALLERY && BANK_ALL.GALLERY[s]) out.GALLERY[s] = BANK_ALL.GALLERY[s];
  }
  const raw = Buffer.from(JSON.stringify(out));
  const entry = {
    raw,
    gzip: zlib.gzipSync(raw, { level: 6 }),
    etag: '"' + crypto.createHash("sha1").update(raw).digest("base64url") + '"',
  };
  bankCache.set(key, entry);
  return entry;
}

/* ---------- простые подписанные токены (без внешних зависимостей) ---------- */
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  return body + "." + sig;
}
function verify(token) {
  if (!token || !token.includes(".")) return null;
  const idx = token.indexOf(".");
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  if (!crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
}
function tokenFrom(req) {
  return String(req.query.t || (req.headers.authorization || "").replace("Bearer ", ""));
}

/* Доступ разрешён с одного устройства. При каждом вводе кода номер сеанса
   увеличивается, и токены, выданные раньше, перестают действовать.
   Токены старого образца (без кода) пропускаем, чтобы не отрезать
   тех, кто вошёл до этого обновления. */
/* Токен живёт столько же, сколько доступ: не дольше срока у кода
   и не больше года, если срок не задан (коды, выданные вручную). */
function tokenPayload(rec) {
  const cap = Date.now() + 365 * 24 * 60 * 60 * 1000;
  const till = rec.expires ? new Date(rec.expires).getTime() : cap;
  return {
    code: rec.code,
    session: rec.session,
    subjects: rec.subjects,
    expires: rec.expires || null,
    exp: Math.min(cap, till)
  };
}

const SESSION_MISMATCH = "SESSION_MISMATCH";
async function checkSession(payload) {
  if (!payload) return "NO_TOKEN";
  /* Токен преподавателя на ученических роутах не годится. Это не придирка:
     ниже стоит пропуск токенов старого образца (без кода), и без этой
     строки токен преподавателя прошёл бы через него как «старый». */
  if (payload.role && payload.role !== "student") return "NO_TOKEN";
  if (!payload.code) return null;                 // токен старого образца
  try {
    const cur = await store.currentSession(payload.code);
    if (cur === null) return "NO_TOKEN";          // код удалён
    if (Number(payload.session) !== Number(cur)) return SESSION_MISMATCH;
    return null;
  } catch (e) {
    console.error("Проверка сеанса не удалась:", e);
    return null;                                   // база недоступна — не выбрасываем ученика
  }
}
function sessionError(res, why) {
  if (why === SESSION_MISMATCH) {
    return res.status(409).json({
      error: "Вход выполнен на другом устройстве. Доступ действует только на одном — введите код заново.",
      reason: "session"
    });
  }
  return res.status(401).json({ error: "Требуется код доступа" });
}

/* ---------- ограничители частоты ---------- */
/* Код ученика из токена — ключ для ограничителей там, где ученик уже
   вошёл. Подпись токена проверяется, так что подставить чужой код нельзя.
   С одного адреса (школа, центр, мобильный оператор) сидят десятки
   человек: по адресу они мешали бы друг другу. */
function limiterCode(req) {
  const p = verify(tokenFrom(req));
  return p && p.code ? "code:" + p.code : null;
}

/* Вход: считаем только неудачные попытки. Перебор кодов по-прежнему
   упирается в 40 промахов за 15 минут, а класс с одного адреса входит. */
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 40, keyPrefix: "auth", countOnlyFailures: true,
  message: "Слишком много попыток ввода кода. Подождите 15 минут."
});
/* Покупка без входа (доступ, пакет кодов) — по адресу, но с запасом на
   класс, который покупает на одном уроке. */
const payLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 40, keyPrefix: "pay",
  message: "Слишком много попыток оплаты. Попробуйте через час."
});
/* Покупка из кабинета (проверки) — по коду ученика. */
const payCodeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 15, keyPrefix: "paycode", keyFn: limiterCode,
  message: "Слишком много попыток оплаты. Попробуйте через час."
});
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 30, keyPrefix: "admin",
  message: "Слишком много запросов."
});

/* ---------- вход по ссылке из письма ----------
   Переход засчитывается как вход: прежнее устройство отключается.
   Ключ не остаётся в адресной строке — страница сразу его убирает. */
app.get("/go/:key", authLimiter, async (req, res) => {
  const code = String(req.params.key || "").trim().toUpperCase();
  const page = (status, body) =>
    res.status(status).type("html").send(
      '<!doctype html><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Тренажёр ЕГЭ</title>' +
      '<style>body{font-family:Georgia,serif;background:#f8f6f0;color:#092556;' +
      'display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center}' +
      'a{color:#174c9b}</style>' + body
    );

  try {
    const result = await store.activate(code);
    if (result.status !== OK) {
      const text = result.status === EXPIRED
        ? "Срок действия ссылки истёк."
        : "Ссылка недействительна. Возможно, доступ был перевыпущен — проверьте последнее письмо.";
      return page(401,
        "<div><h1>Не удалось войти</h1><p>" + text + "</p>" +
        '<p><a href="/">Перейти на главную</a></p>' +
        "<p>Напишите на " + SUPPORT_EMAIL + " — поможем.</p></div>");
    }
    const token = sign(tokenPayload(result.rec));
    // Токен кладём в хранилище браузера и уводим ключ из адресной строки.
    return page(200,
      "<div><p>Открываем тренажёр…</p></div>" +
      "<script>try{localStorage.setItem('ege_token_v1'," + JSON.stringify(token) + ");}catch(e){}" +
      "location.replace('/');</script>");
  } catch (e) {
    console.error("Вход по ссылке:", e);
    return page(503, "<div><h1>Сервис временно недоступен</h1>" +
      '<p>Попробуйте через минуту или напишите на ' + SUPPORT_EMAIL + ".</p></div>");
  }
});

/* ---------- вход по коду доступа ---------- */
app.post("/api/auth", authLimiter, async (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ error: "Введите код доступа" });

  try {
    const result = await store.activate(code);

    if (result.status === NOT_FOUND) return res.status(401).json({ error: "Код не найден" });
    if (result.status === EXPIRED) return res.status(401).json({ error: "Срок действия кода истёк" });
    if (result.status === USED_UP) {
      return res.status(401).json({
        error: "Код уже использован максимальное число раз. Напишите на " +
               SUPPORT_EMAIL + " — восстановим доступ."
      });
    }

    const token = sign(tokenPayload(result.rec));
    /* Приглашение преподавателя: оно лежит в cookie с момента перехода
       по ссылке и переживает уход на оплату и обратно. Привязываем здесь,
       при первом входе по купленному коду. Неудача привязки вход не ломает:
       доступ человек оплатил, и он важнее связи с преподавателем. */
    let teacher = null;
    const invite = cookieFrom(req, INVITE_COOKIE);
    if (invite) {
      try {
        const r = await store.linkByInvite(invite, result.rec.code, null);
        if (r.ok) {
          const t = await store.teacherById(r.teacherId);
          teacher = t ? { name: t.name, group: r.groupName || null } : null;
          dropCookie(res, INVITE_COOKIE);
          console.log("Приглашение:", invite, "→ код", result.rec.code, "| преподаватель:", t && t.name);
        } else {
          console.warn("Приглашение", invite, "не сработало:", r.why);
          if (r.why !== "USED_UP") dropCookie(res, INVITE_COOKIE);
        }
      } catch (e) {
        console.error("Привязка по приглашению:", e.message);
      }
    }
    res.json({ token, subjects: result.rec.subjects, expires: result.rec.expires || null, teacher });
  } catch (e) {
    console.error("Ошибка входа по коду:", e);
    res.status(503).json({ error: "Сервис временно недоступен, попробуйте через минуту" });
  }
});

/* ---------- продление токена без траты активации ----------
   Токен живёт год. Чтобы «бессрочный доступ» из оферты не упирался
   в лимит активаций, действующий токен меняется на свежий. */
app.post("/api/refresh", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  // Срок доступа не продлевается: он задан при покупке и живёт ровно год.
  const token = sign({
    code: payload.code,
    session: payload.session,
    subjects: payload.subjects,
    expires: payload.expires || null,
    exp: payload.exp
  });
  res.json({ token, subjects: payload.subjects, expires: payload.expires || null });
});

/* ---------- прогресс ученика: хранится на сервере, привязан к коду ---------- */
/* Почту показываем замаскированной: она нужна только чтобы человек
   понимал, куда придёт письмо при перевыпуске доступа. */
function maskEmail(addr) {
  const m = String(addr || "").match(/([^\s@]+)@([^\s@]+)/);
  if (!m) return null;
  const [, user, domain] = m;
  const head = user.slice(0, 2);
  return head + "***@" + domain;
}
function emailFromNote(note) {
  const m = String(note || "").match(/[\w.+-]+@[\w.-]+\.\w+/);
  return m ? m[0] : null;
}

app.get("/api/progress", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.json({ data: null, version: 0 });   // токен старого образца
  try {
    const rec = await store.getCode(payload.code);
    const prog = await store.getProgressVersioned(payload.code);
    res.json({
      data: prog.data,
      version: prog.version,          // версия снимка: клиент передаёт её при записи
      email: rec ? maskEmail(emailFromNote(rec.note)) : null,
      expires: rec ? (rec.expires || null) : null,
      ai: {
        enabled: aiCheck.isConfigured(),
        used: rec ? (rec.aiUsed || 0) : 0,
        limit: aiCheck.limit() + (rec ? (rec.aiExtra || 0) : 0),
        rev: rec ? (rec.aiRev || 0) : 0,
        canBuy: aiCheck.isConfigured() && yookassa.isConfigured(),
        packs: AI_PACKS
      }
    });
  } catch (e) {
    console.error("Чтение прогресса:", e);
    res.status(503).json({ error: "Не удалось загрузить прогресс" });
  }
});

app.post("/api/progress", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.json({ ok: true, stored: false });
  const data = req.body && req.body.data;
  if (!data || typeof data !== "object") return res.status(400).json({ error: "Нет данных" });
  if (JSON.stringify(data).length > 400000) return res.status(413).json({ error: "Слишком много данных" });
  /* Сборка 909: снимок принимается, только если основан на текущей версии.
     Старый клиент версию не передаёт — для него это версия 0: его запись пройдёт,
     только пока прогресс ещё ни разу не сохранялся по-новому, и не затрёт более свежий.
     Конфликт — HTTP 412 (не 409: 409 клиент понимает как вход с другого устройства). */
  const rawBase = req.body.baseVersion;
  const baseVersion = (rawBase == null) ? 0 : Number(rawBase);
  if (!Number.isInteger(baseVersion) || baseVersion < 0) return res.status(400).json({ error: "Неверная версия прогресса" });
  try {
    const r = await store.saveProgressIf(payload.code, data, baseVersion);
    if (!r.ok) {
      return res.status(412).json({
        error: "Прогресс на сервере изменился. Обновите страницу, чтобы не потерять результаты.",
        reason: "progress_conflict", version: r.version, data: r.data
      });
    }
    res.json({ ok: true, stored: true, version: r.version });
  } catch (e) {
    console.error("Запись прогресса:", e);
    res.status(503).json({ error: "Не удалось сохранить прогресс" });
  }
});

app.delete("/api/progress", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.json({ ok: true, stored: false });
  try {
    const version = await store.resetProgress(payload.code);   // новая версия: старые записи не вернут удалённое
    res.json({ ok: true, stored: true, version });
  } catch (e) {
    console.error("Сброс прогресса:", e);
    res.status(503).json({ error: "Не удалось сбросить статистику на сервере" });
  }
});

/* ---------- пакеты докупаемых проверок ----------
   Цена в рублях за пакет: 15 проверок — 300 ₽, 30 — 450 ₽, 50 — 650 ₽.
   Можно переопределить переменной AI_PACKS в формате "15:300,30:450,50:650"
   (если переменная задана в Railway, она важнее значения ниже).
   Те же цены прописаны в оферте public/offer.html — меняются вместе. */
const AI_PACKS = (() => {
  const raw = process.env.AI_PACKS || "15:300,30:450,50:650";
  const out = [];
  for (const part of raw.split(",")) {
    const [checks, price] = part.split(":").map(x => parseInt(String(x).trim(), 10));
    if (checks > 0 && price > 0) out.push({ checks, price });
  }
  return out.sort((a, b) => a.checks - b.checks);
})();
const packFor = n => AI_PACKS.find(p => p.checks === n) || null;

app.get("/api/ai-packs", (req, res) => {
  res.json({
    enabled: aiCheck.isConfigured() && yookassa.isConfigured(),
    packs: AI_PACKS.map(p => ({ ...p, perCheck: Math.round(p.price / p.checks) }))
  });
});

/* Купить пакет проверок. Платит уже вошедший ученик, поэтому новый код
   не выдаётся — проверки прибавляются к его действующему коду. */
app.post("/api/ai-packs/buy", payCodeLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });
  if (!aiCheck.isConfigured()) return res.status(503).json({ error: "Проверка у виртуального учителя сейчас недоступна" });
  if (!yookassa.isConfigured()) return res.status(503).json({ error: "Оплата пока не настроена" });

  const pack = packFor(parseInt(req.body.checks, 10));
  if (!pack) return res.status(400).json({ error: "Выберите пакет из списка" });

  const base = SITE_URL || (req.headers.origin || "");
  if (!base) {
    console.error("Докупка проверок: нет ни SITE_URL, ни Origin");
    return res.status(503).json({ error: "Оплата временно недоступна" });
  }
  try {
    const rec = await store.getCode(payload.code);
    const email = emailFromNote(rec && rec.note) || "";
    const p = await yookassa.createPayment({
      amount: pack.price,
      subjects: [],
      email,
      returnUrl: base + "/?aipaid=1",
      description: "Дополнительные проверки виртуального учителя: " + pack.checks + " шт",
      metadata: { kind: "ai", code: payload.code, checks: String(pack.checks) },
    });
    res.json({ confirmationUrl: p.confirmationUrl });
  } catch (e) {
    console.error("Докупка проверок: не удалось создать платёж:", e.message);
    res.status(502).json({ error: "Не удалось создать платёж, попробуйте позже" });
  }
});

/* ============================================================
   ПРОВЕРКА У ЖИВОГО ПРЕПОДАВАТЕЛЯ

   Деньги идут через ту же ЮKassa, что и доступ с пакетами
   виртуального учителя, — отдельным видом платежа (kind: "tutor").
   Цену назначает преподаватель, сайт удерживает комиссию.

   Ученик покупает проверки пакетом вперёд: иначе на каждую работу
   пришлось бы уходить на оплату посреди занятия.
   ============================================================ */

/* Размеры пакетов. Цена пакета — ставка преподавателя, умноженная на
   количество: скидки за объём нет, иначе преподаватель получал бы за
   работу разные деньги в зависимости от того, что купил ученик. */
const TUTOR_PACKS = (() => {
  const raw = process.env.TUTOR_PACKS || "1,5,10";
  const out = [...new Set(raw.split(",").map(x => parseInt(String(x).trim(), 10))
                             .filter(n => n > 0 && n <= 100))];
  return out.sort((a, b) => a - b);
})();

/* Сколько бесплатных работ ученик может отправить преподавателю за сутки
   (по московскому времени). Платных проверок лимит не касается — они
   ограничены оплатой. 0 снимает лимит. */
const FREE_CHECKS_PER_DAY = Math.max(0, parseInt(process.env.FREE_CHECKS_PER_DAY || "5", 10) || 0);
/* Дополнительные проверки сверх дневного лимита: пакет и его цена.
   Деньги за пакет остаются сайту — преподавателю за такие работы
   начислений нет, как и за бесплатные. Докупленные проверки не сгорают
   и тратятся только в те дни, когда дневной лимит уже выбран. */
const FREE_EXTRA_COUNT = Math.max(1, parseInt(process.env.FREE_EXTRA_COUNT || "5", 10) || 5);
const FREE_EXTRA_PRICE = Math.max(1, parseInt(process.env.FREE_EXTRA_PRICE || "300", 10) || 300);
function freeLimitText() {
  return "Вы в лимите проверок: не более " + FREE_CHECKS_PER_DAY + " в день.";
}
function freeExtraOffer() {
  return "Можно докупить ещё " + FREE_EXTRA_COUNT + " " +
         plural(FREE_EXTRA_COUNT, "проверку", "проверки", "проверок") + " за " + FREE_EXTRA_PRICE + " ₽.";
}

const tutorLimiter = rateLimit({
  windowMs: 60 * 1000, max: 20, keyPrefix: "tutor", keyFn: limiterCode,
  message: "Слишком часто. Подождите минуту."
});

/* Кто мой преподаватель, сколько стоит проверка и сколько их осталось.
   Один запрос, потому что порознь эти три вещи бесполезны. */
app.get("/api/tutor-check/info", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });

  try {
    const t = await store.teacherOfCode(payload.code);
    if (!t) return res.json({ teacher: null });

    const credits = await store.creditsOf(payload.code, t.id);
    const price = t.price == null ? null : Number(t.price);

    /* Оценка: сколько работ уже проверено, можно ли ставить и что
       ученик поставил в прошлый раз — всё в том же запросе. */
    const mine = await store.submissionsOfStudent(payload.code, { limit: 200 });
    const done = mine.filter(w => w.teacherId === t.id && w.status === "done").length;
    const stats = await store.ratingStats(t.id);
    const my = await store.ratingOf(t.id, payload.code);
    const freeUsed = t.freeCheck ? await store.freeUsedToday(payload.code) : 0;
    const extraLeft = t.freeCheck ? await store.freeExtraOf(payload.code) : 0;

    res.json({
      teacher: {
        name: t.name, group: t.groupName || null,
        rating: stats.count >= RATING_SHOW_FROM ? stats.avg : null,
        ratingCount: stats.count, done
      },
      price,
      /* Преподаватель проверяет этого ученика бесплатно: покупать нечего,
         остаток не расходуется. Пакеты в этом случае не предлагаем. */
      free: t.freeCheck === true,
      /* Дневной лимит бесплатных работ: null — лимита нет. */
      freeLimit: FREE_CHECKS_PER_DAY || null,
      freeLeft: FREE_CHECKS_PER_DAY ? Math.max(0, FREE_CHECKS_PER_DAY - freeUsed) : null,
      /* Докупленные сверх лимита: остаток и пакет, который можно купить. */
      extraLeft,
      extraPack: (t.freeCheck && FREE_CHECKS_PER_DAY && yookassa.isConfigured())
        ? { count: FREE_EXTRA_COUNT, price: FREE_EXTRA_PRICE } : null,
      left: credits.left,
      paidPrice: credits.price,          // по какой цене куплен остаток
      packs: (price == null || t.freeCheck) ? [] : TUTOR_PACKS.map(n => ({ count: n, price: price * n })),
      canBuy: !t.freeCheck && price != null && yookassa.isConfigured(),
      canRate: done >= RATING_AFTER_WORKS,
      rateAfter: RATING_AFTER_WORKS,
      myRating: my ? my.stars : null
    });
  } catch (e) {
    console.error("Проверки у преподавателя:", e);
    res.status(503).json({ error: "Сервис временно недоступен" });
  }
});

/* ---------- витрина ----------
   Открыта всем: человек выбирает преподавателя до того, как вообще
   что-то купил. Отдаём только то, что преподаватель сам написал в
   заявке, и цифры — почты и кодов здесь нет. */
const showcaseLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, max: 120, keyPrefix: "showcase",
  message: "Слишком много запросов. Подождите немного."
});
app.get("/api/teachers/showcase", showcaseLimiter, async (req, res) => {
  try {
    const rows = await store.showcase();
    res.json({
      teachers: rows.map(t => ({
        id: t.id, name: t.name, years: t.years, about: t.about, price: t.price,
        done: t.done,
        /* Рейтинг показываем только с пятой оценки: круглая пятёрка от
           двух человек говорит о преподавателе меньше, чем число работ. */
        rating: t.rating.count >= RATING_SHOW_FROM ? t.rating.avg : null,
        ratingCount: t.rating.count
      })),
      showFrom: RATING_SHOW_FROM
    });
  } catch (e) {
    console.error("Витрина преподавателей:", e);
    res.status(503).json({ error: "Не удалось загрузить список" });
  }
});

/* Выбор преподавателя из витрины. Второго не даём: ученик занимается с
   одним, и тихая пересадка сломала бы и журнал, и купленные проверки. */
app.post("/api/tutor-check/pick", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });

  const teacherId = String(req.body.teacherId || "").trim();
  if (!teacherId) return res.status(400).json({ error: "Не выбран преподаватель" });

  try {
    const r = await store.linkDirect(payload.code, teacherId);
    if (!r.ok) {
      if (r.why === "HAS_TEACHER") {
        const cur = await store.teacherOfCode(payload.code);
        return res.status(409).json({
          error: "Вы уже занимаетесь с преподавателем" + (cur ? " — " + cur.name : "") +
                 ". Сменить можно, отключившись у него."
        });
      }
      return res.status(409).json({ error: "Этот преподаватель сейчас не принимает учеников" });
    }
    console.log("Выбор из витрины:", payload.code, "→", teacherId, r.already ? "(уже был)" : "");
    res.json({ ok: true, teacher: { name: r.teacher.name, price: r.teacher.price } });
  } catch (e) {
    console.error("Выбор преподавателя:", e);
    res.status(503).json({ error: "Сервис временно недоступен" });
  }
});

/* Оценка преподавателя. Ставит только тот, кому реально проверили
   работы, и только после пятой — раньше мнение не о чем. Менять можно:
   после двадцатой работы оно честнее, чем после пятой. */
app.post("/api/tutor-check/rate", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });

  const stars = Math.round(Number(req.body.stars));
  if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: "Оценка — от одной до пяти звёзд" });

  try {
    const t = await store.teacherOfCode(payload.code);
    if (!t) return res.status(403).json({ error: "У вас не подключён преподаватель" });

    const mine = await store.submissionsOfStudent(payload.code, { limit: 200 });
    const done = mine.filter(w => w.teacherId === t.id && w.status === "done").length;
    if (done < RATING_AFTER_WORKS) {
      return res.status(409).json({
        error: "Оценить можно после " + RATING_AFTER_WORKS + " " +
               plural(RATING_AFTER_WORKS, "проверенной работы", "проверенных работ", "проверенных работ")
      });
    }

    const r = await store.ratingSet(t.id, payload.code, stars);
    if (r.error) return res.status(400).json({ error: "Оценка — от одной до пяти звёзд" });
    console.log("Оценка преподавателю", t.id, "—", stars, "из 5");
    res.json({ ok: true, stars, rating: await store.ratingStats(t.id) });
  } catch (e) {
    console.error("Оценка преподавателя:", e);
    res.status(503).json({ error: "Сервис временно недоступен" });
  }
});

/* Покупка пакета. Цену берём из ставки преподавателя на момент нажатия
   и кладём в metadata — вебхук сверит с ней сумму платежа. Ставку, которую
   преподаватель поменяет, пока ученик на странице оплаты, это не затронет. */
app.post("/api/tutor-check/buy", payCodeLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });
  if (!yookassa.isConfigured()) return res.status(503).json({ error: "Оплата пока не настроена" });

  const count = parseInt(req.body.count, 10);
  if (!TUTOR_PACKS.includes(count)) return res.status(400).json({ error: "Выберите пакет из списка" });

  try {
    const t = await store.teacherOfCode(payload.code);
    if (!t) return res.status(403).json({ error: "У вас не подключён преподаватель" });
    if (t.freeCheck) return res.status(409).json({
      error: "Преподаватель проверяет ваши работы бесплатно — покупать проверки не нужно"
    });
    if (t.price == null) return res.status(409).json({
      error: "Преподаватель пока не назначил цену за проверку — попросите его это сделать"
    });

    const price = Number(t.price);
    const amount = price * count;
    const base = SITE_URL || (req.headers.origin || "");
    if (!base) {
      console.error("Покупка проверок: нет ни SITE_URL, ни Origin");
      return res.status(503).json({ error: "Оплата временно недоступна" });
    }

    const rec = await store.getCode(payload.code);
    const email = emailFromNote(rec && rec.note) || "";
    const p = await yookassa.createPayment({
      amount,
      subjects: [],
      email,
      returnUrl: base.replace(/\/$/, "") + "/?tutorpaid=1",
      description: "Проверка части 2 преподавателем: " + count + " " +
                   plural(count, "работа", "работы", "работ"),
      metadata: {
        kind: "tutor", code: payload.code, teacher: t.id,
        count: String(count), price: String(price)
      },
    });
    res.json({ confirmationUrl: p.confirmationUrl });
  } catch (e) {
    console.error("Покупка проверок у преподавателя:", e.message);
    res.status(502).json({ error: "Не удалось создать платёж, попробуйте позже" });
  }
});

/* Докупить проверки сверх дневного лимита бесплатных. Только тем, кого
   преподаватель проверяет бесплатно: остальным лимит не мешает, у них
   обычные платные пакеты. Сумму кладём в metadata — вебхук сверит. */
app.post("/api/tutor-check/buy-extra", payCodeLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });
  if (!yookassa.isConfigured()) return res.status(503).json({ error: "Оплата пока не настроена" });

  try {
    const t = await store.teacherOfCode(payload.code);
    if (!t || !t.freeCheck) {
      return res.status(409).json({ error: "Дополнительные проверки доступны тем, кого преподаватель проверяет бесплатно" });
    }
    const base = SITE_URL || (req.headers.origin || "");
    if (!base) {
      console.error("Покупка доп. проверок: нет ни SITE_URL, ни Origin");
      return res.status(503).json({ error: "Оплата временно недоступна" });
    }
    const rec = await store.getCode(payload.code);
    const email = emailFromNote(rec && rec.note) || "";
    const p = await yookassa.createPayment({
      amount: FREE_EXTRA_PRICE,
      subjects: [],
      email,
      returnUrl: base.replace(/\/$/, "") + "/?extrapaid=1",
      description: "Дополнительные проверки части 2 преподавателем: " + FREE_EXTRA_COUNT + " " +
                   plural(FREE_EXTRA_COUNT, "работа", "работы", "работ"),
      metadata: {
        kind: "freeextra", code: payload.code,
        count: String(FREE_EXTRA_COUNT), price: String(FREE_EXTRA_PRICE)
      },
    });
    res.json({ confirmationUrl: p.confirmationUrl });
  } catch (e) {
    console.error("Покупка дополнительных проверок:", e.message);
    res.status(502).json({ error: "Не удалось создать платёж, попробуйте позже" });
  }
});

/* Номера части 2. Работа — это билет целиком: ученик платит за билет,
   преподаватель проверяет его как эксперт на экзамене, по всем девяти
   заданиям сразу. Отдельное задание на проверку не принимается. */
const PART2_NUMBERS = [17, 18, 19, 20, 21, 22, 23, 24, 25];

/* Отправка работы. Тексты заданий, критерии и максимумы сервер
   подставляет сам — клиент присылает только номера заданий и ответы.
   Клиенту тут не доверяем ни в одном пункте: он мог бы прислать восемь
   заданий вместо девяти или чужой билет. */
app.post("/api/tutor-check/send", tutorLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });

  const answers = Array.isArray(req.body.answers) ? req.body.answers : [];
  const varNo = Number.isFinite(Number(req.body.varNo)) ? Number(req.body.varNo) : null;
  if (!answers.length) return res.status(400).json({ error: "Работа пустая" });
  if (answers.length > PART2_NUMBERS.length) {
    return res.status(400).json({ error: "В части 2 девять заданий — прислано больше" });
  }

  const items = [];
  const seen = new Set();
  let sharedText = "";
  for (const a of answers) {
    const id = String((a && a.taskId) || "").trim();
    const answer = String((a && a.answer) || "").trim();
    const found = findPart2Task(payload.subjects || [], id);
    if (!found) return res.status(404).json({ error: "Задание не найдено: " + id });
    const { task, sourceText } = found;
    const n = Number(task.n);

    if (!PART2_NUMBERS.includes(n)) {
      return res.status(400).json({ error: aiLimits.ONLY_PART2_MESSAGE });
    }
    if (seen.has(n)) return res.status(400).json({ error: "Задание №" + n + " прислано дважды" });
    seen.add(n);

    /* Те же пределы длины, что у виртуального учителя: преподавателю
       нельзя слать простыню на двадцать страниц. */
    const maxLength = aiLimits.maxLengthFor(n);
    if (maxLength && answer.length > maxLength) {
      return res.status(400).json({ error: aiLimits.tooLongMessage(n, maxLength) });
    }
    if (answer.length < 30) {
      return res.status(400).json({
        error: "Задание №" + n + " почти не заполнено. На проверку уходит весь билет целиком — " +
               "допишите ответ, иначе преподаватель проверит пустое место за ваши деньги."
      });
    }
    if (sourceText && !sharedText) sharedText = sourceText;

    items.push({
      taskId: id, taskNo: n,
      question: String(task.text || ""),
      sourceText: sourceText || "",
      criteria: Array.isArray(task.criteria) ? task.criteria.join("\n") : String(task.criteria || ""),
      scale: String(task.scale || ""),
      graph: task.graph || null,     // задания с графиком спроса и предложения
      answer, maxScore: Number(task.points) || null,
      score: null, comment: null
    });
  }

  /* Билет целиком — значит все девять. Недостающие называем поимённо:
     «заполните всё» без номеров ученик читает как упрёк. */
  const missing = PART2_NUMBERS.filter(n => !seen.has(n));
  if (missing.length) {
    return res.status(400).json({
      error: "Преподавателю уходит весь билет. Не заполнены задания: " + missing.join(", "),
      missing
    });
  }

  items.sort((a, b) => a.taskNo - b.taskNo);
  const maxScore = items.reduce((s, i) => s + (Number(i.maxScore) || 0), 0);

  try {
    const t = await store.teacherOfCode(payload.code);
    if (!t) return res.status(403).json({ error: "У вас не подключён преподаватель" });

    /* Бесплатная проверка: владелец сайта дал преподавателю право, а
       преподаватель отметил этого ученика. Работа уходит без списания,
       с ценой и комиссией 0 — в начисления и выплаты она не попадает.
       Купленный раньше остаток при этом не трогаем. */
    const free = t.freeCheck === true;

    const credits = await store.creditsOf(payload.code, t.id);
    if (!free && credits.left <= 0) return res.status(402).json({
      error: "Проверки у преподавателя закончились. Купите ещё — или проверьте работу сами по критериям.",
      left: 0
    });

    /* Цена этой проверки — та, по которой куплен остаток, а не текущая
       ставка. Преподаватель мог её поднять после покупки; за уже
       оплаченные работы он получает по старой. */
    const price = free ? 0
      : (credits.price == null ? Number(t.price || 0) : Number(credits.price));
    const made = await store.submissionCreate({
      code: payload.code, teacherId: t.id, subject: "social",
      items, varNo, sourceText: sharedText, maxScore,
      price, fee: free ? 0 : teacherFee(price), free,
      freeLimit: free ? FREE_CHECKS_PER_DAY : 0
    });
    if (made.error === "no_credits") return res.status(402).json({ error: "Проверки закончились", left: 0 });
    if (made.error === "free_limit") return res.status(429).json({
      error: freeLimitText() + " " + (yookassa.isConfigured()
        ? freeExtraOffer() : "Следующую работу можно отправить завтра."),
      freeLeft: 0, extraLeft: 0
    });

    console.log("Работа на проверку:", made.submission.id, "| билет", varNo ?? "—",
                "| заданий", items.length, "| преподаватель", t.id, free ? "| бесплатно" : "");
    const freeLeft = (free && FREE_CHECKS_PER_DAY)
      ? Math.max(0, FREE_CHECKS_PER_DAY - await store.freeUsedToday(payload.code)) : null;
    const extraLeft = free ? await store.freeExtraOf(payload.code) : 0;
    res.json({ ok: true, id: made.submission.id, left: made.left, free, freeLeft, extraLeft,
               usedExtra: made.usedExtra === true, teacher: t.name });
  } catch (e) {
    console.error("Отправка работы преподавателю:", e);
    res.status(503).json({ error: "Не удалось отправить работу, попробуйте позже" });
  }
});

/* Свои работы и разборы. */
app.get("/api/tutor-check/mine", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });
  try {
    const list = await store.submissionsOfStudent(payload.code);
    /* Деньги ученику показывать незачем: он заплатил за пакет, а не за
       строку. Комиссия — тем более не его дело. */
    res.json({ works: list.map(s => ({
      id: s.id, varNo: s.varNo,
      items: (s.items || []).map(i => ({
        taskId: i.taskId, taskNo: i.taskNo, maxScore: i.maxScore,
        score: i.score ?? null, comment: i.comment || null
      })),
      maxScore: s.maxScore, score: s.score, comment: s.comment,
      status: s.status, created: s.created, checked: s.checked,
      /* Отметка об уточнении — да: ученик помнит один балл, а на экране
         другой, и без объяснения это выглядит как ошибка сайта. Сами
         прежние версии ему не нужны, это рабочая кухня преподавателя. */
      revised: s.revised || null,
      teacher: s.teacherName
    })) });
  } catch (e) {
    console.error("Работы ученика:", e);
    res.status(503).json({ error: "Не удалось загрузить работы" });
  }
});

/* ---------- очередь преподавателя ---------- */

app.get("/api/teacher/queue", teacherOnly(async (req, res, t) => {
  try {
    const status = req.query.status === "done" ? "done" : (req.query.status === "all" ? null : "queued");
    const list = await store.submissionsOfTeacher(t.id, { status });
    res.json({ works: list, money: await store.teacherMoney(t.id) });
  } catch (e) {
    console.error("Очередь преподавателя:", e);
    res.status(503).json({ error: "Не удалось загрузить работы" });
  }
}));

app.get("/api/teacher/queue/:id", teacherOnly(async (req, res, t) => {
  try {
    const s = await store.submissionById(req.params.id, t.id);
    if (!s) return res.status(404).json({ error: "Работа не найдена" });
    res.json({ work: s });
  } catch (e) {
    res.status(503).json({ error: "Не удалось загрузить работу" });
  }
}));

/* Проверка. Балл обязателен по каждому заданию: без него это не
   проверка, а комментарий, и ученик не поймёт, засчитано или нет.
   Итог складывается на сервере — присланной клиентом сумме не верим. */
app.post("/api/teacher/queue/:id/check", teacherOnly(async (req, res, t) => {
  const comment = String(req.body.comment || "").trim().slice(0, 4000);
  const marks = Array.isArray(req.body.items) ? req.body.items : [];

  try {
    const before = await store.submissionById(req.params.id, t.id);
    if (!before) return res.status(404).json({ error: "Работа не найдена" });

    /* Исправление уже отправленной проверки. Преподаватель может
       ошибиться, и запрет «изменить нельзя» оставлял ученику заведомо
       неверный балл. Правка не прячется: прежний разбор сохраняется, а
       ученик видит отметку, что проверку уточнили. */
    const revise = before.status === "done";
    if (before.status !== "queued" && !revise) {
      return res.status(409).json({ error: "Работу сейчас нельзя проверить" });
    }

    const byId = new Map();
    for (const m of marks) byId.set(String((m && m.taskId) || ""), m);

    const items = [];
    let total = 0;
    for (const it of before.items) {
      const m = byId.get(String(it.taskId));
      const raw = m ? m.score : undefined;
      if (raw === null || raw === undefined || String(raw).trim() === "") {
        return res.status(400).json({ error: "Поставьте балл за задание №" + it.taskNo });
      }
      const score = Math.round(Number(raw));
      if (!Number.isFinite(score) || score < 0) {
        return res.status(400).json({ error: "Балл за задание №" + it.taskNo + " — целое число" });
      }
      if (it.maxScore != null && score > it.maxScore) {
        return res.status(400).json({
          error: "Задание №" + it.taskNo + ": больше максимума, не более " + it.maxScore
        });
      }
      /* Разбор обязателен там, где снят балл: ученик платит за объяснение,
         а не за цифру. Проверяем на сервере — в форме это можно обойти. */
      const note = String((m && m.comment) || "").trim().slice(0, 4000);
      if (it.maxScore != null && score < it.maxScore && note.length < CHECK_NOTE_MIN) {
        return res.status(400).json({
          error: "Напишите разбор к заданию №" + it.taskNo + " — за него снят балл"
        });
      }

      total += score;
      items.push({ ...it, score, comment: note || null });
    }

    const done = revise
      ? await store.submissionRevise(req.params.id, t.id, { score: total, comment, items })
      : await store.submissionCheck(req.params.id, t.id, { score: total, comment, items });
    if (!done) return res.status(409).json({ error: "Работу сейчас нельзя проверить" });

    console.log((revise ? "Исправлена проверка" : "Проверена работа"), done.id,
                "| итог", total, "из", done.maxScore,
                revise ? "| деньги не меняются" : "| начислено " + done.share + " ₽");
    res.json({ ok: true, work: done, money: await store.teacherMoney(t.id) });
  } catch (e) {
    console.error("Проверка работы:", e);
    res.status(503).json({ error: "Не удалось сохранить проверку" });
  }
}));

/* Банк заданий для раздела «Билеты» в кабинете преподавателя.
   Тот же банк, что получает ученик, по всем предметам, с ответами и
   критериями: преподаватель смотрит задания, а не решает их. Выдаём
   только одобренному кабинету — код приходит после модерации, но
   проверка здесь дешевле, чем утёкший платный банк. */
app.get("/api/teacher/bank", teacherOnly(async (req, res, t) => {
  if (t.status && t.status !== "approved") {
    return res.status(403).json({ error: "Билеты откроются, когда заявку одобрят" });
  }
  const entry = bankPayload(Object.keys(BANK_ALL.BANK));
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("ETag", entry.etag);
  res.setHeader("Cache-Control", "private, max-age=300");
  if (req.headers["if-none-match"] === entry.etag) return res.status(304).end();
  if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    return res.end(entry.gzip);
  }
  res.end(entry.raw);
}));

app.get("/api/teacher/money", teacherOnly(async (req, res, t) => {
  try {
    res.json({ money: await store.teacherMoney(t.id), commission: TEACHER_COMMISSION });
  } catch (e) {
    res.status(503).json({ error: "Не удалось посчитать" });
  }
}));

/* ---------- проверка развёрнутого ответа нейросетью ----------
   Задание и критерии сервер берёт из банка сам — клиент присылает
   только идентификатор задания и свой ответ. Каждая проверка
   списывается из лимита кода ДО обращения к модели; если модель не
   ответила, проверка возвращается обратно. */
const aiLimiter = rateLimit({
  /* Теперь счёт идёт по коду ученика, а не по адресу. 12 в минуту с
     запасом покрывают все девять заданий части 2 подряд. */
  windowMs: 60 * 1000, max: Math.max(1, parseInt(process.env.AI_RATE_PER_MIN || "12", 10) || 12),
  keyPrefix: "ai", keyFn: limiterCode,
  message: "Слишком часто. Подождите минуту."
});

/* Поиск задания части 2 по идентификатору среди оплаченных предметов.
   Для заданий 17–20 возвращаем и исходный текст: без него модель
   проверяла бы ответ вслепую. */
function findPart2Task(subjects, id) {
  for (const s of subjects) {
    for (const task of (BANK_ALL.PART2[s] || [])) if (task.id === id) return { task, sourceText: "" };
    for (const r of (BANK_ALL.READING[s] || [])) {
      for (const task of (r.tasks || [])) {
        if (task.id === id) {
          const body = Array.isArray(r.body) ? r.body.join("\n\n") : String(r.body || "");
          return { task, sourceText: (r.title ? r.title + "\n\n" : "") + body };
        }
      }
    }
  }
  return null;
}

/* Свежий снимок счётчика проверок с ревизией (сборка 909): отвечаем не тем
   значением, что было в момент списания, а текущим — и с ревизией, по которой
   клиент отбрасывает запоздавшие ответы. */
async function aiSnapshot(code, fallback) {
  try {
    const rec = await store.getCode(code);
    if (rec) return { used: rec.aiUsed || 0, limit: aiCheck.limit() + (rec.aiExtra || 0), rev: rec.aiRev || 0 };
  } catch (e) { console.error("Снимок счётчика проверок:", e.message); }
  return fallback;
}

app.post("/api/ai-check", aiLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!aiCheck.isConfigured()) return res.status(503).json({ error: "Проверка у виртуального учителя сейчас недоступна" });
  if (!payload.code) return res.status(403).json({ error: "Обновите доступ: войдите по коду заново" });

  const id = String(req.body.taskId || "").trim();
  const answer = String(req.body.answer || "").trim();
  const found = findPart2Task(payload.subjects || [], id);
  if (!found) return res.status(404).json({ error: "Задание не найдено" });
  const { task, sourceText } = found;
  /* Жёсткий лимит длины по номеру задания (ai-limits.js). Проверяется ДО
     списания проверки и ДО вызова Anthropic; фронтенду не доверяем.
     Слишком длинный ответ отклоняется целиком — без обрезания. */
  const maxLength = aiLimits.maxLengthFor(task.n);
  if (!maxLength) return res.status(400).json({ error: aiLimits.ONLY_PART2_MESSAGE, code: "not_part2" });
  if (answer.length > maxLength) {
    return res.status(400).json({ error: aiLimits.tooLongMessage(task.n, maxLength), code: "answer_too_long",
                                  maxLength, length: answer.length, taskN: Number(task.n) });
  }
  if (answer.length < 30) return res.status(400).json({ error: "Слишком короткий ответ: напишите развёрнутый ответ, тогда его можно проверить." });

  let taken;
  try {
    taken = await store.takeAiCheck(payload.code, aiCheck.limit());
  } catch (e) {
    console.error("Учёт проверок нейросетью:", e);
    return res.status(503).json({ error: "Сервис временно недоступен" });
  }
  const limit = aiCheck.limit() + (taken.extra || 0);
  if (!taken.ok) {
    const snap = await aiSnapshot(payload.code, { used: taken.used, limit, rev: taken.rev });
    return res.status(429).json({
      error: "Проверки у виртуального учителя закончились: израсходовано " + snap.used + " из " + snap.limit +
             ". Ответы части 2 можно проверить самостоятельно по эталону и критериям ФИПИ или докупить проверки.",
      used: snap.used, limit: snap.limit, rev: snap.rev, canBuy: yookassa.isConfigured() });
  }

  try {
    const result = await aiCheck.check(task, answer, sourceText);
    /* Записываем фактический расход токенов — из него считается счёт. */
    if (result.usage) {
      store.bumpAiUsage(result.usage.input, result.usage.output)
        .then(checkAiBudget)
        .catch(e => console.error("Учёт расхода на проверки:", e.message));
    }
    /* Тихий журнал: номер задания и балл виртуального учителя.
       Ни ответа, ни кода доступа — только цифры для статистики качества.
       Самооценка в проверку больше не передаётся: selfScore всегда null
       (колонка self_score оставлена для старых записей). */
    store.logVerdict({
      taskId: id, taskN: Number(task.n), aiScore: result.score, maxScore: result.max,
      selfScore: null,
      answerLen: answer.length
    }).catch(e => console.error("Журнал расхождений:", e.message));

    const { usage, ...forClient } = result;     // расход токенов ученику не нужен
    const snap = await aiSnapshot(payload.code, { used: taken.used, limit, rev: taken.rev });
    res.json({ ...forClient, used: snap.used, limit: snap.limit, rev: snap.rev });
  } catch (e) {
    let used = taken.used;
    try { used = await store.refundAiCheck(payload.code); } catch (e2) { /* вернём при следующем разе */ }
    const snap = await aiSnapshot(payload.code, { used, limit, rev: null });
    console.error("Проверка нейросетью не удалась (задание " + id + "):", e.message);
    /* Негодная разметка модели — не ошибка ученика: проверку возвращаем, просим повторить. */
    const msg = e.invalidOutput
      ? "Не удалось надёжно проверить ответ. Попытка проверки не списана — попробуйте ещё раз."
      : "Виртуальный учитель не ответил, проверка не списана. Попробуйте ещё раз или проверьте ответ по критериям сами.";
    res.status(503).json({ error: msg, used: snap.used, limit: snap.limit, rev: snap.rev });
  }
});

/* Сводка по расходу на проверки: сколько потрачено и сколько осталось
   от внесённого депозита (AI_DEPOSIT_USD). Считается по фактическим
   токенам, которые вернул API, а не по оценке. */
async function aiSpendReport() {
  const s = await store.aiUsageStats();
  const p = aiCheck.prices();
  const money = x => aiCheck.cost(x.input, x.output);
  const spent = money(s.total);
  const perCheck = s.total.checks ? spent / s.total.checks : 0;
  return {
    model: aiCheck.MODEL,
    priceIn: p.in, priceOut: p.out,
    today: { checks: s.today.checks, usd: +money(s.today).toFixed(2) },
    month: { checks: s.month.checks, usd: +money(s.month).toFixed(2) },
    total: { checks: s.total.checks, usd: +spent.toFixed(2) },
    perCheckUsd: +perCheck.toFixed(4),
    deposit: p.deposit || null,
    leftUsd: p.deposit ? +(p.deposit - spent).toFixed(2) : null,
    leftChecks: (p.deposit && perCheck) ? Math.max(0, Math.floor((p.deposit - spent) / perCheck)) : null,
    leftPct: p.deposit ? Math.max(0, Math.round((1 - spent / p.deposit) * 100)) : null
  };
}

/* Предупреждение, когда депозит тает: уведомления на 50%, 20% и 5%
   остатка — каждое приходит один раз за время работы сервера. */
const warnedAt = new Set();
async function checkAiBudget() {
  const p = aiCheck.prices();
  if (!p.deposit) return;
  const r = await aiSpendReport();
  for (const step of [50, 20, 5]) {
    if (r.leftPct <= step && !warnedAt.has(step)) {
      warnedAt.add(step);
      const uch = Math.floor(r.leftChecks / Math.max(1, aiCheck.limit()));
      monitor.deliver("💳 Тренажёр ЕГЭ: баланс на проверки тает",
        `Осталось ${r.leftPct}% депозита: $${r.leftUsd} из $${p.deposit}.\n` +
        `Хватит ещё примерно на ${r.leftChecks} ${plural(r.leftChecks, "проверку", "проверки", "проверок")}` +
        ` (${uch} ${plural(uch, "ученик", "ученика", "учеников")}).\n` +
        `Потрачено всего: $${r.total.usd} за ${r.total.checks} проверок, по $${r.perCheckUsd} за проверку.\n` +
        `Пополнить: console.anthropic.com → Billing. После пополнения обновите AI_DEPOSIT_USD.`).catch(() => {});
      break;
    }
  }
}

/* Текст про расход для суточной сводки в Telegram. */
async function aiDigestText() {
  if (!aiCheck.isConfigured()) return "";
  try {
    const r = await aiSpendReport();
    return `\n\nПроверки нейросетью (${r.model}):\n` +
           `за сутки: ${r.today.checks} шт, $${r.today.usd}\n` +
           `за 30 дней: ${r.month.checks} шт, $${r.month.usd}\n` +
           `всего: ${r.total.checks} шт, $${r.total.usd}` +
           (r.perCheckUsd ? ` (по $${r.perCheckUsd} за проверку)` : "") +
           (r.deposit ? `\nОстаток депозита: $${r.leftUsd} из $${r.deposit} — хватит ещё примерно на ${r.leftChecks} ` +
                        plural(r.leftChecks, "проверку", "проверки", "проверок") +
                        ` (${Math.floor(r.leftChecks / Math.max(1, aiCheck.limit()))} ` +
                        plural(Math.floor(r.leftChecks / Math.max(1, aiCheck.limit())), "ученик", "ученика", "учеников") + ")" : "");
  } catch (e) {
    return "\n\nРасход на проверки посчитать не удалось.";
  }
}

/* Ученики — строкой в суточную сводку: сколько кодов выдано, сколько ещё
   действует и сколько человек заходило. «Заходили» считается по отметке
   последнего входа, а она ставится при вводе кода доступа. Поэтому это
   «вводили код за сутки», а не «занимались»: тот, кто вошёл неделю назад
   и с тех пор не выходил, сюда не попадёт. */
async function usersDigestText() {
  try {
    const s = await store.usersStats();
    let out = `\n\nУченики:\n` +
      `всего кодов: ${s.total}, действуют: ${s.active}, хоть раз входили: ${s.activated}\n` +
      `вводили код за сутки: ${s.day}, за 7 дней: ${s.week}` +
      (s.newDay ? `\nвыдано кодов за сутки: ${s.newDay}` : "");
    /* Преподаватели — отдельной строкой, и только когда они появились:
       пока их нет, эта строка в сводке была бы шумом. */
    try {
      const t = await store.teacherStats();
      if (t.teachers || t.linked) {
        out += `\n\nПреподаватели:\n` +
          `кабинетов: ${t.teachers}, учеников привязано: ${t.linked}` +
          (t.linkedDay ? `, за сутки: +${t.linkedDay}` : "") +
          `\nдействующих приглашений: ${t.invites}`;
      }
    } catch (e) {
      out += "\n\nСводку по преподавателям посчитать не удалось.";
    }
    return out;
  } catch (e) {
    return "\n\nСводку по ученикам посчитать не удалось.";
  }
}

/* Расхождения — строкой в суточную сводку. */
async function verdictDigestText() {
  if (!aiCheck.isConfigured()) return "";
  try {
    const rows = await store.verdictStats(1);
    const s = rows.reduce((a, r) => ({ n: a.n + r.n, w: a.w + r.with_self, same: a.same + r.same, sh: a.sh + r.self_higher, ah: a.ah + r.ai_higher }),
      { n: 0, w: 0, same: 0, sh: 0, ah: 0 });
    if (!s.n) return "";
    return `\n\nРасхождения с самооценкой за сутки: проверок ${s.n}, с самооценкой ${s.w}` +
           (s.w ? `, совпало ${s.same} (${Math.round(s.same / s.w * 100)}%), ученик выше ${s.sh}, учитель выше ${s.ah}` : "");
  } catch (e) { return ""; }
}

/* Прислать сводку прямо сейчас — чтобы не ждать ночи. */
app.post("/api/admin/digest", adminLimiter, adminOnly, async (req, res) => {
  try {
    await monitor.sendDigest(((await usersDigestText()) + (await aiDigestText()) + (await verdictDigestText()) +
      loadwatch.digestText({ reset: false })).replace(/^\n\n/, ""));
    res.json({ ok: true, delivered: monitor.isConfigured() });
  } catch (e) {
    console.error("Отправка сводки:", e);
    res.status(503).json({ error: "Не удалось отправить сводку" });
  }
});

app.get("/api/admin/ai-usage", adminLimiter, adminOnly, async (req, res) => {
  try {
    res.json(await aiSpendReport());
  } catch (e) {
    console.error("Сводка по расходу:", e);
    res.status(503).json({ error: "Не удалось посчитать расход" });
  }
});

/* Пополнение лимита проверок (после доплаты): {"code":"EGE-…","add":10} */
app.post("/api/admin/ai-credit", adminLimiter, adminOnly, async (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  /* add = 0 допустимо: ничего не начисляем, но счётчик начинается заново —
     этим приводится в порядок код, где расход накопился до правки. */
  const raw = Number(req.body.add);
  const add = Math.max(0, Math.min(500, Number.isFinite(raw) ? raw : 10));
  if (!code) return res.status(400).json({ error: "Укажите код" });
  try {
    const rec = await store.getCode(code);
    if (!rec) return res.status(404).json({ error: "Код не найден" });
    const r = await store.addAiChecks(code, add);
    const limit = aiCheck.limit() + (r ? r.extra : 0);
    res.json({ ok: true, code, added: add, used: r ? r.used : null, limit,
               left: Math.max(0, limit - (r ? r.used : 0)) });
  } catch (e) {
    console.error("Пополнение проверок:", e);
    res.status(503).json({ error: "Сервис временно недоступен" });
  }
});

/* /api/ai-selfscore удалён (ТЗ 17.09.2026): самооценка больше не связана с проверкой
   виртуального учителя. store.attachSelfScore оставлен для совместимости. */

/* Статистика расхождений: сколько раз ученик и виртуальный учитель
   поставили одинаково, кто чаще выше. Смотреть раз в неделю. */
app.get("/api/admin/ai-verdicts", adminLimiter, adminOnly, async (req, res) => {
  const days = Math.max(1, Math.min(365, parseInt(req.query.days, 10) || 30));
  try {
    const rows = await store.verdictStats(days);
    const sum = rows.reduce((a, r) => ({
      n: a.n + r.n, with_self: a.with_self + r.with_self, same: a.same + r.same,
      self_higher: a.self_higher + r.self_higher, ai_higher: a.ai_higher + r.ai_higher
    }), { n: 0, with_self: 0, same: 0, self_higher: 0, ai_higher: 0 });
    res.json({
      days, byTask: rows, total: sum,
      agreementPct: sum.with_self ? Math.round(sum.same / sum.with_self * 100) : null,
      hint: sum.with_self < 20 ? "Данных мало: выводы делать рано."
        : sum.ai_higher > sum.self_higher * 2 ? "Виртуальный учитель чаще ставит выше ученика — возможно завышение."
        : sum.self_higher > sum.ai_higher * 2 ? "Ученики чаще ставят себе выше — возможно занижение моделью либо завышенная самооценка."
        : "Систематического перекоса не видно."
    });
  } catch (e) {
    console.error("Статистика расхождений:", e.message);
    res.status(503).json({ error: "Не удалось посчитать" });
  }
});

/* ---------- история работ ----------
   Раньше билет жил в одном слоте в браузере: начал новый — к прошлому не
   вернуться, почистил кэш — нет ничего. Теперь каждая работа лежит на
   сервере и привязана к коду доступа, а в браузере остаётся копия: с неё
   список открывается мгновенно и работает без сети.

   Работа опознаётся парой «код + id». Чужой id не поможет: выборка идёт
   по коду из токена, а не по тому, что прислал браузер. */
const worksLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 240, keyPrefix: "works", keyFn: limiterCode,
  message: "Слишком часто. Подождите немного."
});
const WORK_MAX_BYTES = Math.max(50000, Number(process.env.WORK_MAX_BYTES || 600000));

app.get("/api/works", worksLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.json({ items: [] });
  try {
    res.json({ items: await store.worksOf(payload.code, 40) });
  } catch (e) {
    console.error("Список работ:", e.message);
    res.status(503).json({ error: "Не удалось получить список работ" });
  }
});

app.get("/api/works/:id", worksLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(404).json({ error: "Работа не найдена" });
  try {
    const w = await store.workGet(payload.code, String(req.params.id));
    if (!w) return res.status(404).json({ error: "Работа не найдена" });
    res.json(w);
  } catch (e) {
    console.error("Работа:", e.message);
    res.status(503).json({ error: "Не удалось открыть работу" });
  }
});

app.put("/api/works/:id", worksLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  /* Без кода (пробный билет) сохранять некуда — и не надо: это не работа. */
  if (!payload.code) return res.json({ ok: true, stored: false });

  const id = String(req.params.id || "").trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) return res.status(400).json({ error: "Неверный идентификатор работы" });

  const body = req.body || {};
  const work = body.payload;
  if (!work || typeof work !== "object") return res.status(400).json({ error: "Нет данных работы" });

  /* Крупная работа — это обычно разметка части 2, которую клиент должен был
     выбросить перед отправкой. Молча резать нельзя: обрезанная работа не
     откроется. Отвечаем отказом, клиент оставляет копию в браузере. */
  const size = JSON.stringify(work).length;
  if (size > WORK_MAX_BYTES) {
    return res.status(413).json({ error: "Работа слишком большая для сохранения на сервере", bytes: size });
  }

  try {
    const ok = await store.workSave({
      id, code: payload.code,
      kind: String(body.kind || "").slice(0, 20),
      subject: String(body.subject || "").slice(0, 40),
      title: String(body.title || "").slice(0, 200),
      summary: (body.summary && typeof body.summary === "object") ? body.summary : {},
      payload: work
    });
    if (!ok) return res.status(409).json({ error: "Эта работа принадлежит другому коду доступа" });
    res.json({ ok: true, stored: true });
  } catch (e) {
    console.error("Сохранение работы:", e.message);
    res.status(503).json({ error: "Не удалось сохранить работу" });
  }
});

app.delete("/api/works/:id", worksLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(404).json({ error: "Работа не найдена" });
  try {
    const ok = await store.workDelete(payload.code, String(req.params.id));
    if (!ok) return res.status(404).json({ error: "Работа не найдена" });
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ error: "Не удалось удалить" });
  }
});

/* ---------- несогласие с оценкой виртуального учителя ----------
   Ученик нажимает «Не согласен с оценкой» — и заявка со ВСЕМ контекстом
   проверки ложится в базу. Балл при этом не меняется: отменять оценку по
   нажатию кнопки нельзя, иначе проверка перестанет что-либо значить.
   Смысл в другом — сохранить то, что иначе исчезнет. Ответ ученика живёт
   только у него в браузере и пропадает с первой же новой попыткой, а без
   ответа разбирать спор не на чем.

   Условие задания, эталон и критерии берём из своего банка по taskId, а не
   из того, что прислал браузер: присланному в споре об оценке веры нет. */
const disputeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10, keyPrefix: "dispute", keyFn: limiterCode,
  message: "Слишком много заявок подряд. Подождите немного."
});

app.post("/api/ai-dispute", disputeLimiter, async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);

  const id = String(req.body.taskId || "").trim();
  const found = findPart2Task(payload.subjects || [], id);
  if (!found) return res.status(404).json({ error: "Задание не найдено" });
  const { task } = found;

  const answer  = String(req.body.answer || "").trim().slice(0, 8000);
  const comment = String(req.body.comment || "").trim().slice(0, 2000);
  const summary = String(req.body.summary || "").trim().slice(0, 2000);
  const num = v => (v == null || v === "" || !isFinite(Number(v))) ? null : Math.round(Number(v));
  const score = num(req.body.score);
  /* Балл, который ученик поставил себе, не согласившись с моделью. В проверку
     виртуального учителя он не идёт — только в заявку для разбора. Поле
     называется studentScore, а не selfScore: selfScore по правилам проекта
     сервер из запросов не читает вовсе (scripts/test-ai-limits.js). */
  const self  = num(req.body.studentScore);
  const max   = num(req.body.max);
  const criteria = Array.isArray(req.body.criteria)
    ? req.body.criteria.slice(0, 20).map(c => ({
        n: num(c && c.n), label: String((c && c.label) || "").slice(0, 300),
        pts: num(c && c.pts), ptsMax: num(c && c.ptsMax),
        met: !!(c && c.met), comment: String((c && c.comment) || "").slice(0, 600)
      }))
    : [];

  if (answer.length < 10) {
    return res.status(400).json({ error: "Не нашли ответ, к которому относится оценка. Проверьте ответ заново и попробуйте ещё раз." });
  }

  /* Двойное нажатие и повторная отправка того же — не повод заводить
     вторую заявку. Отвечаем успехом: ученику важно, что его услышали. */
  try {
    if (await store.disputeRecent(payload.code, id, 60)) {
      return res.json({ ok: true, already: true });
    }
  } catch (e) { /* не смогли проверить — лучше лишняя запись, чем потерянная */ }

  let saved = null;
  try {
    saved = await store.disputeAdd({
      code: payload.code, taskId: id, taskN: Number(task.n),
      answer, aiScore: score, selfScore: self, maxScore: max, summary, criteria, comment
    });
  } catch (e) {
    console.error("Несогласие с оценкой: не записалось |", id, "|", e.message);
    return res.status(503).json({ error: "Не удалось сохранить заявку. Попробуйте ещё раз." });
  }

  console.log("Несогласие с оценкой | задание", id, "(№" + task.n + ") | модель",
              score, "| ученик", self, "из", max, "| заявка", saved && saved.id);
  res.json({ ok: true, id: saved && saved.id });

  /* Письмо владельцу — чтобы заявка не лежала незамеченной. Текст полный:
     разбирать по письму удобнее, чем лезть в базу. */
  const critText = criteria.length
    ? criteria.map(c => "  " + (c.ptsMax != null ? c.pts + " из " + c.ptsMax : (c.met ? "засчитано" : "не засчитано")) +
                        " — " + (c.label || "критерий " + c.n) + (c.comment ? ": " + c.comment : "")).join("\n")
    : "  (критерии не переданы)";
  const text =
    "Ученик не согласен с оценкой виртуального учителя.\n\n" +
    "Задание: " + id + " (№" + task.n + ", " + (task.label || "") + ")\n" +
    "Балл модели: " + score + " из " + max + "\n" +
    "Ученик поставил себе: " + (self == null ? "—" : self + " из " + max) +
      " — этот балл и засчитан\n" +
    "Код доступа: " + (payload.code || "—") + "\n" +
    (comment ? "\nЧто говорит ученик:\n" + comment + "\n" : "") +
    "\nУсловие:\n" + String(task.text || "").slice(0, 2000) +
    "\n\nОтвет ученика:\n" + answer +
    "\n\nОбъяснение модели:\n" + (summary || "—") +
    "\n\nКритерии:\n" + critText +
    "\n\nПроверка заново не запускалась: машина с учеником не спорит. " +
    "В итог пошёл балл ученика.";

  mailer.sendMail({
    to: MODERATION_EMAIL,
    subject: "Спор об оценке: задание №" + task.n + " (" + id + ")",
    text
  }).then(sent => {
    if (!sent) monitor.deliver("⚖️ Спор об оценке не ушёл письмом", text).catch(() => {});
  }).catch(e => {
    console.error("Несогласие с оценкой: письмо |", e.message);
    monitor.deliver("⚖️ Спор об оценке не ушёл письмом", text).catch(() => {});
  });
});

/* Список заявок для владельца: что разбирать. */
app.get("/api/admin/disputes", adminLimiter, adminOnly, async (req, res) => {
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 50));
  try {
    const rows = await store.disputesList(limit);
    res.json({ count: rows.length, open: rows.filter(r => !r.handled).length, items: rows });
  } catch (e) {
    console.error("Список споров:", e.message);
    res.status(503).json({ error: "Не удалось получить список" });
  }
});

/* Пометить разобранным. */
app.post("/api/admin/disputes/:id", adminLimiter, adminOnly, async (req, res) => {
  try {
    const ok = await store.disputeHandled(req.params.id, req.body.handled !== false);
    if (!ok) return res.status(404).json({ error: "Заявка не найдена" });
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ error: "Не удалось обновить" });
  }
});

/* ---------- пробный билет: без токена ---------- */
/* ---------- обратная связь с лендинга ----------
   Раньше на этом месте стояла ссылка mailto:. У кого не настроена
   почтовая программа — а это большинство на телефоне, — по ней не
   происходило ничего, и человек уходил, решив, что писать некуда.
   Теперь форма: письмо уходит владельцу сайта той же почтой, что и
   коды доступа. */
const feedbackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 5, keyPrefix: "feedback",
  message: "Слишком много сообщений подряд. Подождите немного."
});

app.post("/api/feedback", feedbackLimiter, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 100);
  const email = String(req.body.email || "").trim().slice(0, 254);
  const message = String(req.body.message || "").trim().slice(0, 4000);
  const trap = String(req.body.trap || "").trim();

  /* Ловушку заполняют только роботы. Отвечаем им «спасибо» и ничего не
     шлём: по сообщению об ошибке бот понял бы, что ловушка есть. */
  if (trap) return res.json({ ok: true });

  if (!name) return res.status(400).json({ error: "Напишите, как к вам обращаться" });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: "Проверьте адрес почты — на него придёт ответ" });
  }
  if (message.length < 10) {
    return res.status(400).json({ error: "Опишите вопрос подробнее" });
  }
  if (!mailer.isConfigured()) {
    return res.status(503).json({
      error: "Почта на сервере не настроена — напишите напрямую на " + SUPPORT_EMAIL
    });
  }

  /* Отправитель письма — наш собственный ящик, а адрес написавшего идёт
     текстом. Подставлять чужой адрес в поле «от кого» нельзя: письмо
     уедет в спам, а при неудаче отказ придёт постороннему человеку. */
  const text =
    "Сообщение с сайта.\n\n" +
    "Имя:   " + name + "\n" +
    "Почта: " + email + "\n\n" +
    message + "\n\n" +
    "— отвечать на " + email;

  const esc = v => String(v == null ? "" : v)
    .replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const html =
    '<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">Сообщение с сайта</h2>' +
      "<p><b>" + esc(name) + "</b><br>" +
      '<a href="mailto:' + esc(email) + '">' + esc(email) + "</a></p>" +
      '<p style="white-space:pre-wrap;background:#f5f3ee;padding:12px 14px;border-radius:8px">' +
      esc(message) + "</p>" +
      '<p style="color:#6b6b6b">Ответ писать на ' + esc(email) + "</p>" +
    "</div>";

  /* Отвечаем сразу, письмо досылаем следом. Реле поднимает соединение с
     почтой иногда несколько минут — держать человека перед крутящейся
     кнопкой всё это время нельзя, а сказать «не отправлено», когда письмо
     на самом деле уходит, ещё хуже: он напишет второй раз или уйдёт.
     Сообщение уже у нас, потерять его нельзя — если письмо всё-таки не
     дойдёт, текст целиком придёт уведомлением. */
  console.log("Обратная связь от", email, "| имя:", name, "|", message.length, "символов");
  res.json({ ok: true });

  const lost = why => {
    console.error("Обратная связь: письмо не ушло |", email, "|", why);
    monitor.deliver(
      "✉️ Вопрос с сайта не дошёл письмом",
      "Письмо с вопросом не отправилось (" + why + "). Вот оно целиком:\n\n" + text
    ).catch(() => {});
  };

  mailer.sendMail({ to: MODERATION_EMAIL, subject: "Вопрос с сайта: " + name, text, html })
    .then(sent => { if (!sent) lost("почта вернула отказ"); })
    .catch(e => lost(e.message));
});

const demoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 300, keyPrefix: "demo",
  message: "Слишком много запросов. Подождите немного."
});
app.get("/api/demo", demoLimiter, (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("ETag", DEMO.etag);
  res.setHeader("Cache-Control", "public, max-age=3600");
  if (req.headers["if-none-match"] === DEMO.etag) return res.status(304).end();
  if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    return res.end(DEMO.gzip);
  }
  res.end(DEMO.raw);
});

/* ---------- выдача банка: только оплаченные предметы ---------- */
app.get("/api/bank", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);

  const known = Object.keys(BANK_ALL.BANK);
  const allowed = (payload.subjects || []).filter(s => known.includes(s));
  const entry = bankPayload(allowed);

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("ETag", entry.etag);
  res.setHeader("Cache-Control", "private, max-age=300");
  if (req.headers["if-none-match"] === entry.etag) return res.status(304).end();

  if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    return res.end(entry.gzip);
  }
  res.end(entry.raw);
});

/* ---------- схемы к заданиям: только по токену ----------
   Картинки лежат в data/maps, а не в public, иначе их
   мог бы скачать любой, не оплачивая доступ. Тег <img> не умеет
   передавать заголовок Authorization, поэтому токен идёт
   параметром запроса.                                              */
app.get("/api/map/:id", (req, res) => {
  const payload = verify(tokenFrom(req));
  if (!payload) return res.status(401).end();

  const id = String(req.params.id);
  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).end();

  // Отдаём схему, только если она относится к оплаченному предмету.
  let file = null;
  for (const s of payload.subjects || []) {
    const m = (BANK_ALL.MAPS?.[s] || []).find(x => x.id === id);
    if (m && m.img) { file = m.img; break; }
  }
  if (!file) return res.status(404).end();

  const full = path.join(__dirname, "data", "maps", path.basename(file));
  if (!fs.existsSync(full)) return res.status(404).end();

  res.setHeader("Cache-Control", "private, max-age=86400");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.sendFile(full);
});

/* ---------- изображения к заданиям части 1 ----------
   Лежат в data/images, а не в public: иначе их скачал бы любой,
   не оплачивая доступ. Логика та же, что у схем.              */
app.get("/api/image/:id", (req, res) => {
  const payload = verify(tokenFrom(req));
  if (!payload) return res.status(401).end();

  const id = String(req.params.id);
  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).end();

  let file = null;
  for (const s of payload.subjects || []) {
    const m = (BANK_ALL.IMAGES?.[s] || []).find(x => x.id === id);
    if (m && m.img) { file = m.img; break; }
  }
  if (!file) return res.status(404).end();

  const full = path.join(__dirname, "data", "images", path.basename(file));
  if (!fs.existsSync(full)) return res.status(404).end();

  res.setHeader("Cache-Control", "private, max-age=86400");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.sendFile(full);
});

/* ---------- памятники архитектуры для задания 16 ---------- */
app.get("/api/gallery/:id", (req, res) => {
  const payload = verify(tokenFrom(req));
  if (!payload) return res.status(401).end();
  const id = String(req.params.id);
  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).end();

  let file = null;
  for (const s of payload.subjects || []) {
    const g = (BANK_ALL.GALLERY?.[s] || []).find(x => x.id === id);
    if (g && g.img) { file = g.img; break; }
  }
  if (!file) return res.status(404).end();

  const full = path.join(__dirname, "data", "gallery", path.basename(file));
  if (!fs.existsSync(full)) return res.status(404).end();

  res.setHeader("Cache-Control", "private, max-age=86400");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.sendFile(full);
});

/* ---------- витрина: что продаётся и почём ----------
   Единственный роут каталога. Раньше их было два: второй перекрывался
   первым и считал total неправильно (BANK[key].length вместо
   BANK[key].questions.length, то есть undefined → NaN).          */
/* Типы вопросов тематического банка, которые ученику по предмету не показываются.
   Должно совпадать с EXAM_FORMAT[предмет].allowWord в public/app.js: в
   обществознании 100 заданий type:"word" скрыты, поэтому в каталоге — 1021, а не 1121. */
const HIDDEN_QUESTION_TYPES = { social: new Set(["word"]) };
function availableQuestions(key) {
  const hidden = HIDDEN_QUESTION_TYPES[key];
  const qs = BANK_ALL.BANK[key].questions || [];
  return hidden ? qs.filter(q => !hidden.has(q.type)) : qs;
}

app.get("/api/catalog", (req, res) => {
  const out = {};
  for (const key of Object.keys(BANK_ALL.BANK)) {
    const nLine = (BANK_ALL.LINE_BANK[key] || []).length;
    const nP2 =
      (BANK_ALL.PART2[key] || []).length +
      (BANK_ALL.READING[key] || []).reduce((acc, r) => acc + r.tasks.length, 0);
    out[key] = {
      name: SUBJECT_TITLES[key] || BANK_ALL.BANK[key].name || key,
      price: priceOf(key),
      oldPrice: oldPriceOf(key),
      total: availableQuestions(key).length + nLine + nP2,   // как в счётчике кабинета: доступные задания
      hasVariants: nLine > 0,
      hasPart2: nP2 > 0
    };
  }
  res.json(out);
});

/* ============================================================
   СЧЁТЧИК НА ГЛАВНОЙ
   Считает реальных учеников: выданные коды доступа по конец
   прошедших суток. Раз в сутки пересчитывается один общий снимок,
   все посетители видят одно и то же число. Метрика и подпись
   задаются переменными COUNTER_METRIC и COUNTER_LABEL.
   ============================================================ */
const COUNTER_ENABLED = String(process.env.COUNTER_ENABLED ?? "1") !== "0";
const COUNTER_METRIC  = process.env.COUNTER_METRIC || "codes";   // codes | activated
/* Подпись по умолчанию зависит от режима: в демонстрации — «уже купили»,
   в обычном режиме — «уже готовятся», потому что там считаются выданные коды,
   среди которых есть и выданные вручную. Переопределяется COUNTER_LABEL. */
const COUNTER_LABEL   = process.env.COUNTER_LABEL ||
  ((process.env.COUNTER_MODE || "real").toLowerCase() === "demo" ? "уже купили" : "уже готовятся");
const COUNTER_TZ      = process.env.COUNTER_TZ     || "Europe/Moscow";
const COUNTER_AT      = process.env.COUNTER_AT     || "00:10";
const COUNTER_BASE    = Number(process.env.COUNTER_BASE || 0);   // если нужно учесть учеников до запуска счётчика

/* Режим демонстрации: число растёт на DEMO_STEP_MIN..DEMO_STEP_MAX в день
   от даты DEMO_FROM. Значение одинаково для всех посетителей и не меняется
   при перезагрузке: шаг каждого дня определяется датой, а не случайностью.
   ВНИМАНИЕ: это не статистика. Включать только на демонстрационном стенде. */
const COUNTER_MODE      = (process.env.COUNTER_MODE || "real").toLowerCase();  // real | demo
const DEMO_FROM         = process.env.COUNTER_DEMO_FROM || "2026-09-27";   // день, когда счётчик появляется
const DEMO_START        = Number(process.env.COUNTER_DEMO_START || 57);
const DEMO_HOLD_DAYS    = Number(process.env.COUNTER_DEMO_HOLD_DAYS || 0);   // сколько дней держим стартовое число после появления
/* Прирост по дням из ТЗ: разный каждый день. Список можно задать своим
   в COUNTER_DEMO_STEPS через запятую; когда он кончается, идёт по кругу. */
const DEMO_STEPS = String(process.env.COUNTER_DEMO_STEPS ||
  "5,12,3,10,7,12,4,9,6,11,5,8,3,10,7,12,6,4,9,5,11,7,3,10,8,12,4,6,9,5")
  .split(",").map(x => parseInt(x.trim(), 10)).filter(n => Number.isFinite(n) && n >= 0);

/* Сегодняшняя дата в часовом поясе счётчика, в виде ГГГГ-ММ-ДД. */
function todayIn(tz) {
  try { return new Date().toLocaleDateString("en-CA", { timeZone: tz }); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}

/* Сколько календарных дней прошло с даты старта. Считаем по календарю
   нужного часового пояса, поэтому число меняется ровно в полночь в нём. */
function daysSinceStart() {
  const start = Date.parse(DEMO_FROM + "T00:00:00Z");
  const today = Date.parse(todayIn(COUNTER_TZ) + "T00:00:00Z");
  if (!Number.isFinite(start) || !Number.isFinite(today)) return null;
  return Math.round((today - start) / 86400000);
}

function demoValue() {
  const passed = daysSinceStart();
  if (passed === null || passed < 0) return null;   // до даты старта счётчик не показываем
  const days = Math.max(0, passed - DEMO_HOLD_DAYS); // первые DEMO_HOLD_DAYS дней число не меняется
  let total = DEMO_START;
  if (!DEMO_STEPS.length) return total;
  for (let d = 0; d < days; d++) total += DEMO_STEPS[d % DEMO_STEPS.length];
  return total;
}

let counterSnapshot = null;   // { value, updatedAt, through }

/* Конец прошедших суток в заданном часовом поясе (в UTC). */
function endOfYesterday() {
  const now = new Date();
  const local = new Date(now.toLocaleString("en-US", { timeZone: COUNTER_TZ }));
  const shift = now.getTime() - local.getTime();
  const midnight = new Date(local.getFullYear(), local.getMonth(), local.getDate());
  return new Date(midnight.getTime() + shift);
}

async function computeCounter() {
  const through = endOfYesterday();
  if (COUNTER_MODE === "demo") {
    const v = demoValue();
    if (v === null) return null;         // счётчик ещё не запущен
    return { value: v, updatedAt: new Date().toISOString(), through: through.toISOString(), demo: true };
  }
  let list = [];
  try {
    list = await store.listCodes(1000000);
  } catch (e) {
    console.warn("Счётчик: не удалось прочитать коды:", e.message);
    return null;
  }
  const counted = list.filter(r => {
    if (!r || !r.created) return false;
    if (new Date(r.created) >= through) return false;          // только завершённые сутки
    if (r.note && /тест|test/i.test(String(r.note))) return false;  // служебные коды не считаем
    if (COUNTER_METRIC === "activated" && !(r.activations > 0)) return false;
    return true;
  });
  const value = COUNTER_BASE + counted.length;
  if (!Number.isFinite(value) || value < 0) return null;
  return { value, updatedAt: new Date().toISOString(), through: through.toISOString() };
}

/* Пересчёт безопасен: повторный запуск даёт тот же итог, а не удваивает его. */
async function refreshCounter(reason) {
  const snap = await computeCounter();
  if (snap) {
    counterSnapshot = snap;
  } else if (counterSnapshot) {
    console.warn("Счётчик: пересчёт не удался, оставляем прошлый снимок");
  }
  return counterSnapshot;
}

/* Чистка служебных хвостов базы: раз в сутки и один раз вскоре после
   старта. Что именно удаляется — в store.cleanupOld; деньги, работы на
   проверку и прогресс там не затрагиваются. */
function scheduleCleanup() {
  const run = async () => {
    try {
      const r = await store.cleanupOld({
        dailyDays: Number(process.env.KEEP_DAILY_DAYS || 120),
        verdictDays: Number(process.env.KEEP_VERDICT_DAYS || 400),
        worksDays: Number(process.env.KEEP_WORKS_DAYS || 180)
      });
      if (r.daily || r.verdicts || r.works) {
        console.log("Чистка базы: срезов прогресса", r.daily, "| оценок виртуального учителя", r.verdicts,
                    "| заброшенных билетов", r.works);
      }
    } catch (e) {
      process.stderr.write("Чистка базы не удалась: " + e.message + "\n");
    }
  };
  const first = setTimeout(run, 10 * 60 * 1000);
  if (first.unref) first.unref();
  const daily = setInterval(run, 24 * 3600 * 1000);
  if (daily.unref) daily.unref();
}

function scheduleCounter() {
  if (!COUNTER_ENABLED) return;
  const [hh, mm] = String(COUNTER_AT).split(":").map(n => parseInt(n, 10));
  const tick = () => {
    const now = new Date();
    const local = new Date(now.toLocaleString("en-US", { timeZone: COUNTER_TZ }));
    if (local.getHours() === (hh || 0) && local.getMinutes() === (mm || 0)) refreshCounter("ежедневное задание");
  };
  setInterval(tick, 60 * 1000);
  refreshCounter("старт сервера");
}

/* Витрина получает только агрегат и время обновления. */
app.get("/api/counter", (req, res) => {
  if (!COUNTER_ENABLED) return res.json({ show: false });
  /* В демонстрации число считается на каждый запрос: так оно меняется ровно
     в полночь, а не зависит от того, когда сервер последний раз перезапускался. */
  if (COUNTER_MODE === "demo") {
    const v = demoValue();
    if (v === null) return res.json({ show: false });
    return res.json({ show: true, demo: true, value: v, label: COUNTER_LABEL,
                      updatedAt: new Date().toISOString() });
  }
  if (!counterSnapshot) return res.json({ show: false });
  const age = Date.now() - new Date(counterSnapshot.updatedAt).getTime();
  if (age > 48 * 3600 * 1000) return res.json({ show: false });   // снимок устарел
  res.json({
    show: true,
    demo: COUNTER_MODE === "demo" || undefined,   // видно в ответе, что это демонстрация
    value: counterSnapshot.value,
    label: COUNTER_LABEL,
    updatedAt: counterSnapshot.updatedAt,
    through: counterSnapshot.through
  });
});

/* Шпаргалки (ТЗ этапа 3): единый источник data/cheatsheets.json для кабинета
   и будущих SEO-страниц. Это открытая теория, а не банк заданий, поэтому
   отдаётся без авторизации. Файл читается один раз при старте. */
let CHEATS_JSON = null;
try {
  CHEATS_JSON = fs.readFileSync(path.join(__dirname, "data", "cheatsheets.json"), "utf8");
  JSON.parse(CHEATS_JSON);
} catch (e) {
  console.warn("Шпаргалки не загружены:", e.message);
  CHEATS_JSON = null;
}
app.get("/api/cheatsheets", (req, res) => {
  if (!CHEATS_JSON) return res.status(404).json({ error: "Шпаргалки не найдены" });
  res.setHeader("Cache-Control", "public, max-age=300");
  res.type("json").send(CHEATS_JSON);
});

/* ============================================================
   КАБИНЕТ ПРЕПОДАВАТЕЛЯ

   Преподаватель входит по своему коду (TCH-…), как ученик по EGE-….
   Пароля нет намеренно: доступ ученика привязан к одному устройству,
   и пароль эту защиту снял бы — один логин спокойно делится на класс.

   Приглашение — ссылка /join?i=<токен>. Ученик по ней видит, кто его
   зовёт, покупает доступ за обычную цену (скидки приглашение не даёт)
   и привязывается к преподавателю при первом входе по купленному коду.
   Токен приглашения ждёт этого момента в cookie: он переживает уход
   на страницу оплаты и возврат обратно.

   Главное правило отбора: во всех запросах ниже учеников выбирает
   store по teacher_id из токена. Браузер не передаёт, чьих учеников
   показать, поэтому подменить адрес и увидеть чужой журнал нельзя.
   ============================================================ */

const TEACHER_TTL_DAYS = Number(process.env.TEACHER_TTL_DAYS || 180);
const INVITE_COOKIE = "ege_invite";
const INVITE_COOKIE_DAYS = 60;

/* Своих cookie у приложения до этого не было, поэтому разбираем сами:
   тянуть cookie-parser ради одного значения незачем. */
function cookieFrom(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()) || null; }
    catch (e) { return null; }
  }
  return null;
}
function cookieOpts(days) {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: /^https:/i.test(SITE_URL || ""),
    path: "/",
    maxAge: days * 24 * 60 * 60 * 1000
  };
}
function dropCookie(res, name) {
  res.clearCookie(name, { ...cookieOpts(1), maxAge: undefined });
}

/* Код преподавателя. Отдельная приставка, чтобы по виду кода было сразу
   понятно, куда он пускает, и чтобы он не прошёл в поле ученика. */
function newTeacherKey() {
  const ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const raw = crypto.randomBytes(18);
  let out = "";
  for (let i = 0; i < 18; i++) out += ABC[raw[i] % ABC.length];
  return "TCH-" + out.match(/.{1,6}/g).join("-");
}
function newToken(bytes) { return crypto.randomBytes(bytes).toString("base64url"); }

function teacherTokenFor(t) {
  return sign({
    role: "teacher", tid: t.id, name: t.name,
    exp: Date.now() + TEACHER_TTL_DAYS * 24 * 60 * 60 * 1000
  });
}

/* Преподаватель по токену. Проверяем в базе на каждом запросе, а не
   доверяем токену: отключённый преподаватель теряет доступ сразу, а не
   когда у него истечёт токен. */
async function teacherFrom(req) {
  const p = verify(tokenFrom(req));
  if (!p || p.role !== "teacher" || !p.tid) return null;
  try {
    const t = await store.teacherById(String(p.tid));
    return t && t.active ? t : null;
  } catch (e) {
    console.error("Проверка преподавателя:", e.message);
    return null;
  }
}
function teacherOnly(handler) {
  return async (req, res) => {
    const t = await teacherFrom(req);
    if (!t) return res.status(401).json({ error: "Войдите в кабинет преподавателя заново", reason: "teacher_auth" });
    return handler(req, res, t);
  };
}

const teacherLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, keyPrefix: "teacher",
  message: "Слишком много попыток входа. Подождите 15 минут."
});
/* Вход преподавателя — отдельно и только по промахам: в учительской
   один адрес на всех. Заявки остаются под teacherLimiter со счётом
   каждой: за заявкой стоит письмо, и её нельзя слать без счёта. */
const teacherAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, keyPrefix: "teacherauth", countOnlyFailures: true,
  message: "Слишком много попыток входа. Подождите 15 минут."
});

/* ---------- регистрация по почте ----------
   Кабинет заводит сам преподаватель: оплаты тут нет, значит нет и события,
   по которому сайт мог бы выдать код сам. Код уходит письмом — на экране
   он не показывается, иначе почта перестаёт что-либо подтверждать.

   Повторный ввод той же почты второй кабинет НЕ создаёт: высылается тот же
   код. Иначе преподаватель, потерявший письмо, завёл бы себе пустого
   двойника и потерял учеников. */
app.post("/api/teacher/signup", teacherLimiter, async (req, res) => {
  const email = String(req.body.email || "").trim().slice(0, 254);
  const name  = String(req.body.name || "").trim().slice(0, 100);
  const proof = String(req.body.proof || "").trim().slice(0, 300);
  const about = String(req.body.about || "").trim().slice(0, 1000);
  const yearsRaw = String(req.body.years ?? "").trim();
  const years = yearsRaw === "" ? null : Math.round(Number(yearsRaw));

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: "Укажите почту — на неё придёт ответ по заявке" });
  if (!mailer.isConfigured())
    return res.status(503).json({ error: "Почта на сервере не настроена — напишите на " + SUPPORT_EMAIL });

  try {
    let t = await store.teacherByEmail(email);

    /* Заявка уже есть. Отвечаем по её состоянию, но ни кода, ни повторной
       заявки: второй кабинет на ту же почту завести нельзя. */
    if (t) {
      if (!t.active) return res.status(403).json({ error: "Кабинет на эту почту отключён. Напишите на " + SUPPORT_EMAIL });
      if (t.status === "new")      return res.json({ ok: true, state: "pending", name: t.name });
      if (t.status === "rejected") return res.json({ ok: true, state: "rejected", name: t.name });

      /* Уже одобрен — это потерянное письмо, высылаем тот же код. */
      res.json({ ok: true, state: "again", name: t.name });
      mailer.sendTeacherCode(email, t.name, t.code, cabinetUrl(req), { again: true })
        .catch(e => console.error("Повторное письмо преподавателю:", e.message));
      return;
    }

    if (!name)  return res.status(400).json({ error: "Впишите имя — его увидят ученики" });
    if (years == null || !Number.isFinite(years) || years < 0 || years > 60)
      return res.status(400).json({ error: "Укажите стаж в годах — число от 0 до 60" });
    if (!/^https?:\/\/\S+\.\S+/i.test(proof))
      return res.status(400).json({ error: "Дайте ссылку на подтверждение стажа — профиль, сайт или страницу школы" });

    /* Код выпускаем сразу, но не отправляем: письмо с ним уйдёт только
       после «одобрено». Так одобрение — это одно действие, а не выпуск
       кода с риском коллизии в самый неподходящий момент. */
    for (let i = 0; i < 5 && !t; i++) {
      try {
        t = await store.teacherCreate({
          id: "t_" + newToken(6), code: newTeacherKey(),
          name, email, status: "new", years, proof, about
        });
      } catch (e) {
        if (!/duplicate|unique/i.test(e.message)) throw e;   // коллизия кода — пробуем снова
      }
    }
    if (!t) throw new Error("не удалось завести заявку: коллизии ключей");
    console.log("Заявка преподавателя:", t.id, "| почта:", email, "| стаж:", years);

    res.json({ ok: true, state: "pending", name: t.name });

    mailer.sendTeacherPending(email, t.name)
      .catch(e => console.error("Письмо о приёме заявки:", e.message));
    mailer.sendTeacherRequest(MODERATION_EMAIL, t, adminTeachersUrl(req))
      .catch(e => console.error("Уведомление о заявке:", e.message));
  } catch (e) {
    console.error("Заявка преподавателя:", e);
    if (!res.headersSent) res.status(503).json({ error: "Сервис временно недоступен, попробуйте через минуту" });
  }
});

/* Показываться ли в витрине. Выключено по умолчанию: кабинет заводят,
   чтобы вести своих учеников, и поток со стороны нужен не всем. */
app.post("/api/teacher/open", teacherOnly(async (req, res, t) => {
  const open = Boolean(req.body.open);
  try {
    if (open && t.price == null) {
      return res.status(409).json({ error: "Сначала назначьте цену за проверку — без неё карточка бесполезна" });
    }
    const fresh = await store.teacherSetOpen(t.id, open);
    if (!fresh) return res.status(404).json({ error: "Кабинет не найден" });
    console.log("Кабинет", t.id, open ? "— показывается в витрине" : "— убран из витрины");
    res.json({ ok: true, open: fresh.open });
  } catch (e) {
    console.error("Витрина преподавателя:", e);
    res.status(503).json({ error: "Не удалось сохранить" });
  }
}));

/* Новый код взамен утёкшего. Прежний перестаёт работать сразу, ученики,
   приглашения и начисления остаются при преподавателе. */
app.post("/api/teacher/rotate", teacherOnly(async (req, res, t) => {
  try {
    let fresh = null;
    for (let i = 0; i < 5 && !fresh; i++) {
      try { fresh = await store.teacherSetCode(t.id, newTeacherKey()); }
      catch (e) { if (!/duplicate|unique/i.test(e.message)) throw e; }
    }
    if (!fresh) throw new Error("не удалось выдать код: коллизии ключей");
    console.log("Кабинет", t.id, "— выпущен новый код");
    /* Старый токен сразу недействителен: он подписан под прежний код.
       Новый токен не выдаём — пусть войдёт по коду из письма. */
    res.json({ ok: true, mailed: Boolean(t.email) });
    if (t.email) {
      mailer.sendTeacherCode(t.email, t.name, fresh.code, cabinetUrl(req), { rotated: true })
        .catch(e => console.error("Письмо с новым кодом:", e.message));
    }
  } catch (e) {
    console.error("Перевыпуск кода преподавателя:", e);
    if (!res.headersSent) res.status(503).json({ error: "Не удалось выпустить новый код" });
  }
}));

function cabinetUrl(req) {
  const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol) + "://" + req.get("host"));
  return base.replace(/\/$/, "") + "/teacher";
}
function adminTeachersUrl(req) {
  const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol) + "://" + req.get("host"));
  return base.replace(/\/$/, "") + "/admin/teachers";
}

/* ---------- вход ---------- */
app.post("/api/teacher/auth", teacherAuthLimiter, async (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ error: "Введите код преподавателя" });
  try {
    const t = await store.teacherByCode(code);
    if (!t) return res.status(401).json({ error: "Код не найден или кабинет отключён" });
    res.json({ token: teacherTokenFor(t), name: t.name });
  } catch (e) {
    console.error("Вход преподавателя:", e);
    res.status(503).json({ error: "Сервис временно недоступен, попробуйте через минуту" });
  }
});

app.get("/api/teacher/me", teacherOnly(async (req, res, t) => {
  const rating = await store.ratingStats(t.id);
  res.json({
    name: t.name, email: t.email || null,
    joinBase: (SITE_URL || "").replace(/\/$/, "") + "/join?i=",
    price: t.price == null ? null : Number(t.price),
    share: t.price == null ? null : teacherShare(t.price),
    commission: TEACHER_COMMISSION,
    priceMin: TEACHER_PRICE_MIN, priceMax: TEACHER_PRICE_MAX,
    open: t.open === true,
    /* Право проверять своих учеников бесплатно даёт владелец сайта. */
    freeAllowed: t.freeAllowed === true,
    freeLimit: FREE_CHECKS_PER_DAY || null,
    classes: t.classes || [],
    /* Свой рейтинг преподаватель видит с первой оценки — это его работа.
       Ученикам он показывается только с пятой. */
    rating: rating.avg, ratingCount: rating.count, ratingShowFrom: RATING_SHOW_FROM
  });
}));

/* Ставка за одну проверенную работу части 2 (задания 17–25).
   Пустое значение снимает ставку: кабинет остаётся, но новые работы
   на проверку ученики отправить не смогут. Уже оплаченные работы это
   не трогает — они в очереди и должны быть проверены. */
app.post("/api/teacher/price", teacherOnly(async (req, res, t) => {
  const raw = req.body.price;
  let price = null;
  if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
    price = Math.round(Number(String(raw).replace(",", ".").trim()));
    if (!Number.isFinite(price)) return res.status(400).json({ error: "Цена — число в рублях" });
    if (price < TEACHER_PRICE_MIN || price > TEACHER_PRICE_MAX) {
      return res.status(400).json({
        error: "Цена за проверку — от " + TEACHER_PRICE_MIN + " до " + TEACHER_PRICE_MAX + " ₽"
      });
    }
  }
  try {
    const upd = await store.teacherSetPrice(t.id, price);
    if (!upd) return res.status(404).json({ error: "Кабинет не найден" });
    res.json({
      price: upd.price == null ? null : Number(upd.price),
      share: upd.price == null ? null : teacherShare(upd.price),
      commission: TEACHER_COMMISSION
    });
  } catch (e) {
    console.error("Ставка преподавателя:", e);
    res.status(503).json({ error: "Не удалось сохранить цену" });
  }
}));

/* ---------- журнал ---------- */
app.get("/api/teacher/students", teacherOnly(async (req, res, t) => {
  try {
    const includeLeft = String(req.query.all || "") === "1";
    res.json({ students: await store.studentsOf(t.id, { includeLeft }) });
  } catch (e) {
    console.error("Журнал преподавателя:", e);
    res.status(503).json({ error: "Не удалось загрузить список учеников" });
  }
}));

/* Имя и группу правит преподаватель. Проверка владельца — в store:
   он меняет строку только если связь с этим преподавателем существует. */
app.post("/api/teacher/students/:code/name", teacherOnly(async (req, res, t) => {
  const code = String(req.params.code || "").toUpperCase();
  const name = String(req.body.name || "").trim().slice(0, 100);
  try {
    const mine = (await store.studentsOf(t.id, { includeLeft: true })).some(s => s.code === code);
    if (!mine) return res.status(404).json({ error: "Это не ваш ученик" });
    await store.setStudentName(code, name);
    res.json({ ok: true });
  } catch (e) {
    console.error("Имя ученика:", e);
    res.status(503).json({ error: "Не удалось сохранить имя" });
  }
}));

app.post("/api/teacher/students/:code/group", teacherOnly(async (req, res, t) => {
  const code = String(req.params.code || "").toUpperCase();
  const group = String(req.body.group || "").trim().slice(0, 60);
  try {
    const ok = await store.setLinkGroup(code, t.id, group);
    if (!ok) return res.status(404).json({ error: "Это не ваш ученик" });
    /* Перевели в класс, которого ещё нет в списке, — заводим его,
       иначе папка исчезнет, как только из неё уйдёт последний ученик. */
    const list = t.classes || [];
    if (group && !list.includes(group) && list.length < CLASSES_MAX) {
      await store.teacherSetClasses(t.id, list.concat(group));
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("Группа ученика:", e);
    res.status(503).json({ error: "Не удалось сохранить группу" });
  }
}));

/* Классы — папки журнала. У ученика класс лежит в той же колонке, где
   раньше была «группа», поэтому старые группы сразу становятся классами.
   Список названий храним отдельно: класс можно завести до того, как в
   нём появится первый ученик. */
const CLASSES_MAX = 50;
app.post("/api/teacher/classes", teacherOnly(async (req, res, t) => {
  const op = String(req.body.op || "");
  const clean = v => String(v || "").trim().replace(/\s+/g, " ").slice(0, 60);
  let list = (t.classes || []).slice();
  try {
    if (op === "add") {
      const name = clean(req.body.name);
      if (!name) return res.status(400).json({ error: "Впишите название класса" });
      if (list.includes(name)) return res.status(409).json({ error: "Такой класс уже есть" });
      if (list.length >= CLASSES_MAX) return res.status(400).json({ error: "Классов не больше " + CLASSES_MAX });
      list.push(name);
    } else if (op === "rename") {
      const from = clean(req.body.from), to = clean(req.body.to);
      if (!from || !to) return res.status(400).json({ error: "Впишите новое название" });
      if (from !== to) {
        await store.renameGroup(t.id, from, to);
        list = list.filter(x => x !== from);
        if (!list.includes(to)) list.push(to);
      }
    } else if (op === "delete") {
      const name = clean(req.body.name);
      if (!name) return res.status(400).json({ error: "Не указан класс" });
      await store.renameGroup(t.id, name, null);   // ученики остаются, но «без класса»
      list = list.filter(x => x !== name);
    } else {
      return res.status(400).json({ error: "Неизвестное действие" });
    }
    const fresh = await store.teacherSetClasses(t.id, list);
    res.json({ ok: true, classes: (fresh && fresh.classes) || list });
  } catch (e) {
    console.error("Классы преподавателя:", e);
    res.status(503).json({ error: "Не удалось сохранить класс" });
  }
}));

/* Флажок «проверяю бесплатно». Ставит преподаватель выбранным ученикам,
   но только если владелец сайта дал ему на это право: иначе любая
   проверка могла бы пойти мимо оплаты и комиссии. */
app.post("/api/teacher/students/:code/free", teacherOnly(async (req, res, t) => {
  const code = String(req.params.code || "").toUpperCase();
  const free = req.body.free === true;
  if (free && !t.freeAllowed) {
    return res.status(403).json({
      error: "Бесплатная проверка для вашего кабинета не включена — напишите нам, если она нужна"
    });
  }
  try {
    const ok = await store.setLinkFree(code, t.id, free);
    if (!ok) return res.status(404).json({ error: "Это не ваш ученик" });
    console.log("Кабинет", t.id, "| ученик", code, free ? "— проверка бесплатно" : "— проверка снова платная");
    res.json({ ok: true, free });
  } catch (e) {
    console.error("Бесплатная проверка ученика:", e);
    res.status(503).json({ error: "Не удалось сохранить" });
  }
}));

/* Отключение. Доступ ученика и его прогресс остаются при нём: мы
   разрываем связь, а не отбираем оплаченное. */
app.post("/api/teacher/students/:code/unlink", teacherOnly(async (req, res, t) => {
  const code = String(req.params.code || "").toUpperCase();
  try {
    const ok = await store.unlinkStudent(code, t.id);
    if (!ok) return res.status(404).json({ error: "Ученик уже отключён" });
    res.json({ ok: true });
  } catch (e) {
    console.error("Отключение ученика:", e);
    res.status(503).json({ error: "Не удалось отключить ученика" });
  }
}));

/* ---------- приглашения ---------- */
app.get("/api/teacher/invites", teacherOnly(async (req, res, t) => {
  try {
    res.json({ invites: await store.invitesOf(t.id) });
  } catch (e) {
    console.error("Приглашения:", e);
    res.status(503).json({ error: "Не удалось загрузить приглашения" });
  }
}));

app.post("/api/teacher/invites", teacherOnly(async (req, res, t) => {
  const group = String(req.body.group || "").trim().slice(0, 60) || null;
  const name = String(req.body.name || "").trim().slice(0, 100) || null;
  const rawDays = req.body.days;
  const days = (rawDays == null || rawDays === "") ? null : parseInt(rawDays, 10);

  if (days != null && (!Number.isInteger(days) || days < 1 || days > 365))
    return res.status(400).json({ error: "Срок приглашения — от 1 до 365 дней" });

  try {
    /* Одна ссылка — один ученик. Групповых ссылок нет намеренно: по
       разосланной в чат класса ссылке в журнал набивается кто угодно,
       а разобраться потом, кто есть кто, уже нельзя. Название группы
       остаётся — но как ярлык в журнале, а не как общая дверь. */
    const known = t.classes || [];
    if (group && !known.includes(group) && known.length < CLASSES_MAX) {
      await store.teacherSetClasses(t.id, known.concat(group));
    }
    const inv = await store.inviteCreate({
      token: newToken(12), teacherId: t.id, groupName: group, name,
      maxUses: 1,
      expires: days == null ? null : new Date(Date.now() + days * 86400000).toISOString()
    });
    res.json({ invite: inv, url: inviteUrl(req, inv.token) });
  } catch (e) {
    console.error("Создание приглашения:", e);
    res.status(503).json({ error: "Не удалось создать приглашение" });
  }
}));

/* Убрать отработавшее приглашение из списка. Живое не удаляем — его
   сначала отзывают: так один случайный клик не оборвёт ссылку,
   которую ученик уже открывает. */
app.post("/api/teacher/invites/:token/delete", teacherOnly(async (req, res, t) => {
  try {
    const ok = await store.inviteDelete(String(req.params.token || ""), t.id);
    if (!ok) return res.status(409).json({
      error: "Убрать можно только приглашение, которое уже не действует. Сначала отзовите его."
    });
    res.json({ ok: true });
  } catch (e) {
    console.error("Удаление приглашения:", e);
    res.status(503).json({ error: "Не удалось убрать приглашение" });
  }
}));

app.post("/api/teacher/invites/:token/revoke", teacherOnly(async (req, res, t) => {
  try {
    const ok = await store.inviteRevoke(String(req.params.token || ""), t.id);
    if (!ok) return res.status(404).json({ error: "Приглашение не найдено" });
    res.json({ ok: true });
  } catch (e) {
    console.error("Отзыв приглашения:", e);
    res.status(503).json({ error: "Не удалось отозвать приглашение" });
  }
}));

function inviteUrl(req, token) {
  const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol) + "://" + req.get("host"));
  return base.replace(/\/$/, "") + "/join?i=" + encodeURIComponent(token);
}

/* ---------- сторона ученика ---------- */

/* Страница приглашения. Токен кладём в cookie сразу: дальше человек
   уходит на оплату, возвращается на главную, и в этот момент токена
   в адресе уже нет. */
app.get(["/join", "/join.html"], (req, res) => {
  const token = String(req.query.i || "").slice(0, 64);
  if (token) res.cookie(INVITE_COOKIE, token, cookieOpts(INVITE_COOKIE_DAYS));
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "join.html"), "utf8");
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(
      tpl.replace(/\{\{PRICE\}\}/g, String(priceOf("social")))
         .replace(/\{\{PRICE_REGULAR\}\}/g, String(PRICE_REGULAR))
         .replace(/\{\{BUILD\}\}/g, BUILD)
    );
  } catch (e) {
    res.status(500).type("text").send("Страница приглашения временно недоступна");
  }
});

/* Что показать на странице приглашения. Отдаём только имя преподавателя
   и группу — ни списка учеников, ни чего-либо ещё о его кабинете. */
app.get("/api/invite/:token", async (req, res) => {
  try {
    const inv = await store.inviteGet(String(req.params.token || ""));
    if (!inv) return res.status(404).json({ error: "Приглашение не найдено" });
    res.json({
      teacherName: inv.teacherName || null,
      group: inv.groupName || null,
      name: inv.name || null,
      live: inv.live,
      why: inv.live ? null
         : inv.revoked ? "Преподаватель отозвал это приглашение."
         : (inv.expires && Date.parse(inv.expires) <= Date.now()) ? "Срок приглашения истёк."
         : "Приглашение больше не действует — все места заняты."
    });
  } catch (e) {
    console.error("Чтение приглашения:", e);
    res.status(503).json({ error: "Не удалось проверить приглашение" });
  }
});

/* Привязка для ученика, который уже вошёл: он открыл ссылку
   преподавателя, имея действующий доступ. Отдельный путь нужен и как
   запас — если cookie не дожила до входа (оплатил с телефона, код
   открыл с компьютера), ученику достаточно ещё раз открыть ссылку. */
app.post("/api/link", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.status(403).json({ error: "Войдите по коду доступа заново" });

  const token = String(req.body.invite || cookieFrom(req, INVITE_COOKIE) || "").slice(0, 64);
  if (!token) return res.status(400).json({ error: "Нет приглашения" });
  try {
    const r = await store.linkByInvite(token, payload.code, String(req.body.name || "").trim().slice(0, 100));
    if (!r.ok) {
      dropCookie(res, INVITE_COOKIE);
      const text = {
        NOT_FOUND: "Приглашение не найдено.",
        REVOKED: "Преподаватель отозвал это приглашение.",
        EXPIRED: "Срок приглашения истёк.",
        USED_UP: "В этом приглашении больше нет мест.",
        TEACHER_OFF: "Кабинет преподавателя отключён."
      }[r.why] || "Приглашение не действует.";
      return res.status(409).json({ error: text });
    }
    const t = await store.teacherById(r.teacherId);
    dropCookie(res, INVITE_COOKIE);
    res.json({ ok: true, teacher: { name: t ? t.name : null, group: r.groupName || null } });
  } catch (e) {
    console.error("Привязка к преподавателю:", e);
    res.status(503).json({ error: "Не удалось присоединиться" });
  }
});

/* Кто мой преподаватель — для кабинета ученика. */
app.get("/api/me/teacher", async (req, res) => {
  const payload = verify(tokenFrom(req));
  const why = await checkSession(payload);
  if (why) return sessionError(res, why);
  if (!payload.code) return res.json({ teacher: null });
  try {
    const t = await store.teacherOfCode(payload.code);
    res.json({ teacher: t ? { name: t.name, group: t.groupName || null, joined: t.joined } : null });
  } catch (e) {
    res.json({ teacher: null });
  }
});

/* «Занимаюсь с репетитором»: две двери — завести кабинет и объяснение ученику. */
app.get(["/tutor", "/tutor.html"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "tutor.html"), "utf8");
    res.type("html").send(
      tpl.replace(/\{\{PRICE\}\}/g, String(priceOf("social")))
         .replace(/\{\{PRICE_REGULAR\}\}/g, String(PRICE_REGULAR))
         .replace(/\{\{BUILD\}\}/g, BUILD));
  } catch (e) {
    res.status(500).type("text").send("Страница временно недоступна");
  }
});

/* Страница заявок — только для владельца сайта. Сама страница открыта
   (на ней нет ничего, кроме формы ввода ключа), а данные за ней закрыты
   админ-ключом: его спрашивают на самой странице. */
app.get("/admin/teachers", (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "admin-teachers.html"), "utf8");
    res.type("html").send(tpl.replace(/\{\{BUILD\}\}/g, BUILD));
  } catch (e) {
    res.status(500).type("text").send("Страница временно недоступна");
  }
});

/* Реестр выплат — только для владельца сайта. Как и страница заявок:
   сама страница открыта, данные за ней закрыты админ-ключом. */
app.get("/admin/payouts", (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "admin-payouts.html"), "utf8");
    res.type("html").send(tpl.replace(/\{\{BUILD\}\}/g, BUILD));
  } catch (e) {
    res.status(500).type("text").send("Страница временно недоступна");
  }
});

/* Споры об оценке — только для владельца сайта. Как и две страницы выше:
   сама страница открыта, данные за ней закрыты админ-ключом. */
app.get("/admin/disputes", (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "admin-disputes.html"), "utf8");
    res.type("html").send(tpl.replace(/\{\{BUILD\}\}/g, BUILD));
  } catch (e) {
    res.status(500).type("text").send("Страница временно недоступна");
  }
});

/* Витрина преподавателей — открытая страница: на неё приходит тот, кто
   занимается сам и хочет живую проверку, но преподавателя у него нет. */
app.get(["/teachers", "/teachers.html"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "teachers.html"), "utf8");
    res.type("html").send(tpl.replace(/\{\{BUILD\}\}/g, BUILD));
  } catch (e) {
    res.status(500).type("text").send("Страница временно недоступна");
  }
});

/* Страница кабинета преподавателя. */
app.get(["/teacher", "/teacher.html"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "teacher.html"), "utf8");
    res.type("html").send(tpl.replace(/\{\{BUILD\}\}/g, BUILD));
  } catch (e) {
    res.status(500).type("text").send("Кабинет преподавателя временно недоступен");
  }
});

/* ---------- служебное: преподаватели (только с админ-ключом) ---------- */
app.post("/api/admin/teacher", adminLimiter, adminOnly, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 100);
  const email = String(req.body.email || "").trim().slice(0, 254) || null;
  if (!name) return res.status(400).json({ error: "Укажите имя преподавателя" });
  try {
    let t = null;
    for (let i = 0; i < 5 && !t; i++) {
      try {
        t = await store.teacherCreate({ id: "t_" + newToken(6), code: newTeacherKey(), name, email });
      } catch (e) {
        if (!/duplicate|unique/i.test(e.message)) throw e;   // коллизия кода — пробуем снова
      }
    }
    if (!t) throw new Error("не удалось выдать код: коллизии ключей");
    const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol) + "://" + req.get("host"));
    res.json({ id: t.id, code: t.code, name: t.name, cabinet: base.replace(/\/$/, "") + "/teacher" });
  } catch (e) {
    console.error("Создание преподавателя:", e);
    res.status(503).json({ error: "Не удалось создать кабинет" });
  }
});

/* ---------- оценки преподавателей (только с админ-ключом) ----------
   Снимать оценку приходится редко, но приходится: предвзятую ставят
   обиженные, а преподаватель не может защититься сам. Удаление всегда
   с причиной и остаётся в журнале. */
app.get("/api/admin/ratings", adminLimiter, adminOnly, async (req, res) => {
  try {
    res.json({
      ratings: await store.ratingsList({ limit: 300 }),
      removals: await store.ratingRemovals({ limit: 100 }),
      showFrom: RATING_SHOW_FROM
    });
  } catch (e) {
    console.error("Оценки:", e);
    res.status(503).json({ error: "Не удалось загрузить оценки" });
  }
});

app.post("/api/admin/rating/delete", adminLimiter, adminOnly, async (req, res) => {
  const teacherId = String(req.body.teacherId || "").trim();
  const code = String(req.body.code || "").trim();
  const reason = String(req.body.reason || "").trim().slice(0, 500);
  if (!teacherId || !code) return res.status(400).json({ error: "Не указана оценка" });
  if (reason.length < 3) return res.status(400).json({ error: "Напишите причину — она останется в журнале" });
  try {
    const r = await store.ratingDelete(teacherId, code, reason);
    if (r.error) return res.status(404).json({ error: "Оценка не найдена" });
    console.log("Снята оценка:", teacherId, "|", code, "| причина:", reason);
    res.json({ ok: true });
  } catch (e) {
    console.error("Снятие оценки:", e);
    res.status(503).json({ error: "Не удалось снять оценку" });
  }
});

/* ---------- реестр выплат (только с админ-ключом) ----------
   Деньги за проверки приходят на счёт владельца сайта. Доля
   преподавателя выплачивается вручную, а здесь видно, кому сколько
   и что уже отдано. */
app.get("/api/admin/payouts", adminLimiter, adminOnly, async (req, res) => {
  try {
    const rows = await store.payoutRegistry();
    const sum = f => rows.reduce((a, r) => a + Number(r[f] || 0), 0);
    res.json({
      teachers: rows,
      commission: TEACHER_COMMISSION,
      totals: {
        earned: sum("earned"), paid: sum("paid"), owed: sum("owed"),
        pending: sum("pending"), fee: sum("fee"),
        queued: sum("queued"), done: sum("done")
      }
    });
  } catch (e) {
    console.error("Реестр выплат:", e);
    res.status(503).json({ error: "Не удалось собрать реестр" });
  }
});

/* ---------- месячная сверка ----------
   Раз в месяц владелец сайта сверяет, кто сколько наработал, и
   переводит деньги. Реестр показывает состояние «на сейчас», а для
   перевода важно, что набежало за календарный месяц, — это считает
   payoutPeriod. Границы месяца берём по UTC: для месячной сводки
   трёхчасовой сдвиг ничего не меняет, а путаницы с зонами не будет. */
function monthBounds(tag) {
  let y, m;
  if (/^\d{4}-\d{1,2}$/.test(String(tag || ""))) {
    const p = String(tag).split("-");
    y = Number(p[0]); m = Number(p[1]) - 1;
  } else {
    const now = new Date();
    y = now.getUTCFullYear(); m = now.getUTCMonth() - 1;   // по умолчанию — прошлый месяц
    if (m < 0) { m = 11; y -= 1; }
  }
  const from = new Date(Date.UTC(y, m, 1));
  const to   = new Date(Date.UTC(m === 11 ? y + 1 : y, (m + 1) % 12, 1));
  return { from, to,
           label: from.toLocaleDateString("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" }) };
}

async function payoutReport(tag) {
  const { from, to, label } = monthBounds(tag);
  const rows = await store.payoutRegistry();
  const per  = await store.payoutPeriod(from.toISOString(), to.toISOString());

  const teachers = rows
    .map(r => {
      const m = per[r.id] || { done: 0, earned: 0, fee: 0, paid: 0 };
      return { id: r.id, name: r.name, email: r.email || null, month: m,
               owed: r.owed, queued: r.queued, pending: r.pending };
    })
    /* Молчаливые кабинеты в сводку не попадают: там читать нечего. */
    .filter(r => r.month.done || r.month.paid || r.owed || r.queued);

  const sum = f => teachers.reduce((a, r) => a + Number(r.month[f] || 0), 0);
  const totals = {
    done: sum("done"), earned: sum("earned"), fee: sum("fee"), paid: sum("paid"),
    owed: teachers.reduce((a, r) => a + Number(r.owed || 0), 0),
    pending: teachers.reduce((a, r) => a + Number(r.pending || 0), 0)
  };
  return { label, month: from.toISOString().slice(0, 7), teachers, totals };
}

function payoutReportText(rep) {
  const m = n => (Number(n) || 0).toLocaleString("ru-RU") + " \u20BD";
  if (!rep.teachers.length) return "Сводка за " + rep.label + ": проверок не было, выплачивать нечего.";

  const body = rep.teachers.map(r =>
    r.name +
    "\n   проверено за месяц: " + r.month.done +
    "\n   заработал за месяц: " + m(r.month.earned) +
    "\n   выплачено за месяц: " + m(r.month.paid) +
    "\n   К ВЫПЛАТЕ СЕЙЧАС: " + m(r.owed) +
    (r.queued ? "\n   в работе ещё " + r.queued + " " +
                plural(r.queued, "работа", "работы", "работ") + " на " + m(r.pending) : "")
  ).join("\n\n");

  return "Сводка за " + rep.label + "\n\n" + body +
    "\n\nИтого за месяц: " + rep.totals.done + " " +
    plural(rep.totals.done, "работа", "работы", "работ") +
    " · преподавателям " + m(rep.totals.earned) + " · сервису " + m(rep.totals.fee) +
    "\nК выплате сейчас всего: " + m(rep.totals.owed) +
    (SITE_URL ? "\nРеестр: " + SITE_URL.replace(/\/$/, "") + "/admin/payouts" : "");
}

/* Отдельный адрес, а не /api/admin/payouts/report: иначе его перехватит
   маршрут истории выплат с :id. */
app.get("/api/admin/payout-report", adminLimiter, adminOnly, async (req, res) => {
  try {
    /* По кнопке показываем текущий месяц: сверку чаще смотрят по ходу
       дела. Уведомление первого числа само просит прошлый. */
    const now = new Date();
    const thisMonth = now.getUTCFullYear() + "-" + (now.getUTCMonth() + 1);
    const rep = await payoutReport(req.query.month || thisMonth);
    res.json({ ...rep, text: payoutReportText(rep) });
  } catch (e) {
    console.error("Месячная сводка:", e);
    res.status(503).json({ error: "Не удалось собрать сводку" });
  }
});

/* Первого числа в девять утра по Москве сводка за прошлый месяц уходит
   уведомлением. Проверяем раз в десять минут и помечаем отправленный
   месяц: при перезапуске внутри этого окна сводка может прийти дважды —
   лишнее письмо безобиднее пропущенной выплаты. */
let lastReportMonth = null;
function scheduleMonthlyReport() {
  const tick = async () => {
    const local = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    if (local.getDate() !== 1 || local.getHours() !== 9) return;
    const tag = local.getUTCFullYear() + "-" + local.getMonth();
    if (lastReportMonth === tag) return;
    lastReportMonth = tag;
    try {
      const rep = await payoutReport(null);
      await monitor.deliver("Выплаты преподавателям: сверка за " + rep.label,
                            payoutReportText(rep));
      console.log("Месячная сводка отправлена:", rep.label);
    } catch (e) {
      console.error("Месячная сводка:", e.message);
    }
  };
  setInterval(tick, 10 * 60 * 1000);
}

/* История выплат одному преподавателю. */
app.get("/api/admin/payouts/:id", adminLimiter, adminOnly, async (req, res) => {
  try {
    const t = await store.teacherById(String(req.params.id || ""));
    if (!t) return res.status(404).json({ error: "Преподаватель не найден" });
    res.json({
      teacher: { id: t.id, name: t.name, email: t.email, price: t.price },
      money: await store.teacherMoney(t.id),
      payouts: await store.payoutsOf(t.id)
    });
  } catch (e) {
    console.error("История выплат:", e);
    res.status(503).json({ error: "Не удалось загрузить историю" });
  }
});

/* Отметить выплату. Сумму сверяем с долгом в самом store, внутри
   транзакции: отметить больше, чем заработано, нельзя. */
app.post("/api/admin/payout", adminLimiter, adminOnly, async (req, res) => {
  const id = String(req.body.teacherId || "").trim();
  const amount = Math.round(Number(req.body.amount));
  const note = String(req.body.note || "").trim().slice(0, 300);
  if (!id) return res.status(400).json({ error: "Не указан преподаватель" });
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "Сумма выплаты — целое число больше нуля" });
  }
  try {
    const r = await store.payoutAdd(id, { amount, note });
    if (r.error === "no_teacher") return res.status(404).json({ error: "Преподаватель не найден" });
    if (r.error === "too_much") {
      return res.status(409).json({
        error: "Больше, чем заработано и не выплачено: за вами " + r.owed + " ₽", owed: r.owed
      });
    }
    console.log("Выплата преподавателю", id, "|", amount, "₽ | остаток долга", r.owed, "₽");
    res.json({ ok: true, payout: r.payout, owed: r.owed });
  } catch (e) {
    console.error("Отметка выплаты:", e);
    res.status(503).json({ error: "Не удалось сохранить выплату" });
  }
});

/* Отмена ошибочной записи. */
app.delete("/api/admin/payout/:id", adminLimiter, adminOnly, async (req, res) => {
  try {
    const row = await store.payoutDelete(req.params.id);
    if (!row) return res.status(404).json({ error: "Запись не найдена" });
    console.log("Отменена выплата", row.id, "|", row.amount, "₽ |", row.teacherId);
    res.json({ ok: true, payout: row });
  } catch (e) {
    res.status(503).json({ error: "Не удалось отменить запись" });
  }
});

app.get("/api/admin/teachers", adminLimiter, adminOnly, async (req, res) => {
  try {
    res.json({ teachers: await store.teachersList() });
  } catch (e) {
    res.status(503).json({ error: "Не удалось прочитать список" });
  }
});

app.post("/api/admin/teacher/:id/active", adminLimiter, adminOnly, async (req, res) => {
  try {
    const ok = await store.teacherSetActive(String(req.params.id || ""), req.body.active !== false);
    if (!ok) return res.status(404).json({ error: "Преподаватель не найден" });
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ error: "Не удалось изменить кабинет" });
  }
});

/* Право проверять своих учеников бесплатно. Только владелец сайта:
   такие работы идут без оплаты и без комиссии. */
app.post("/api/admin/teacher/:id/free", adminLimiter, adminOnly, async (req, res) => {
  try {
    const t = await store.teacherSetFreeAllowed(String(req.params.id || ""), req.body.allowed === true);
    if (!t) return res.status(404).json({ error: "Преподаватель не найден" });
    console.log("Кабинет", t.id, t.freeAllowed ? "— разрешена бесплатная проверка" : "— бесплатная проверка запрещена");
    res.json({ ok: true, freeAllowed: t.freeAllowed });
  } catch (e) {
    res.status(503).json({ error: "Не удалось изменить кабинет" });
  }
});

/* Решение по заявке. Одобрили — код уходит письмом, и только тогда
   преподаватель может войти. Отклонили — письмо с причиной, если она
   вписана. Повторное решение по решённой заявке store не пропустит,
   так что случайный второй клик ничего не сломает. */
app.post("/api/admin/teacher/:id/decide", adminLimiter, adminOnly, async (req, res) => {
  const id = String(req.params.id || "");
  const approve = req.body.approve === true;
  const reason = String(req.body.reason || "").trim().slice(0, 500);
  try {
    const t = await store.teacherDecide(id, approve ? "approved" : "rejected", approve ? null : reason);
    if (!t) return res.status(409).json({ error: "Заявка не найдена или решение по ней уже принято" });

    console.log("Заявка", id, approve ? "одобрена" : "отклонена", "| почта:", t.email || "—");
    res.json({ ok: true, status: t.status, mailed: Boolean(t.email) });

    if (!t.email) return;
    const letter = approve
      ? mailer.sendTeacherCode(t.email, t.name, t.code, cabinetUrl(req))
      : mailer.sendTeacherRejected(t.email, t.name, reason);
    letter.then(sent => console.log("Заявка", id, "| письмо:", sent ? "отправлено" : "НЕ отправлено"))
          .catch(e => console.error("Письмо по заявке:", e.message));
  } catch (e) {
    console.error("Решение по заявке:", e);
    if (!res.headersSent) res.status(503).json({ error: "Не удалось сохранить решение" });
  }
});

/* Склонение числительных для сообщений: 1 проверка, 2 проверки, 5 проверок. */
function plural(n, one, few, many) {
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

/* Что должно быть настроено перед запуском продаж. */
function readiness() {
  const missing = [];
  if (!process.env.JWT_SECRET) missing.push("JWT_SECRET (постоянный секрет доступа)");
  if (!SITE_URL) missing.push("SITE_URL (адрес сайта для писем и ссылок)");
  if (!process.env.DATABASE_URL) missing.push("DATABASE_URL (база данных PostgreSQL)");
  if (!yookassa.isConfigured()) missing.push("YOOKASSA_SHOP_ID / YOOKASSA_SECRET_KEY (оплата)");
  if (!mailer.isConfigured()) missing.push("SMTP_HOST / SMTP_USER / SMTP_PASS (отправка писем)");
  if (!process.env.ADMIN_KEY) missing.push("ADMIN_KEY (ручная выдача кодов)");
  return { ok: missing.length === 0, missing };
}

/* ---------- проверка живости: заодно пингует базу ----------
   Открытый адрес, поэтому наружу отдаём только безопасное: никаких
   кодов, их количества, адреса базы и ссылок. Подробности —
   в /api/admin/health по админ-ключу. */
app.get("/api/health", async (req, res) => {
  try {
    await store.listCodes(1);               // пинг базы
    const r = readiness();
    res.json({
      ok: true,
      ready: r.ok,
      missing: r.missing,
      build: BUILD,
      pageBuild: pageBuild(),
      yookassa: yookassa.isConfigured(),
      mailer: mailer.isConfigured(),
      ai: { enabled: aiCheck.isConfigured(), limit: aiCheck.limit() },
      demo: { subject: DEMO.ticket.subject, tasks: DEMO.ticket.meta.count, maxPoints: DEMO.ticket.meta.maxPoints }
    });
  } catch (e) {
    console.error("health:", e);
    res.status(503).json({ ok: false, ready: false, error: "Хранилище недоступно" });
  }
});

/* Метка страницы читается из app.js: так видно, совпадают ли версии */
function pageBuild() {
  try {
    const f = fs.readFileSync(path.join(__dirname, "public", "app.js"), "utf8");
    const m = f.match(/const BUILD = "([^"]+)"/);
    return m ? m[1] : "нет метки (старая страница)";
  } catch (e) { return "app.js не найден"; }
}

/* ---------- служебное: создание кода (только с админ-ключом) ---------- */
function adminOnly(req, res, next) {
  const key = process.env.ADMIN_KEY;
  if (!key) return res.status(503).json({ error: "ADMIN_KEY не задан на сервере" });
  const given = req.headers["x-admin-key"];
  if (typeof given !== "string") return res.status(403).json({ error: "Нет доступа" });
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  if (a.length !== b.length) return res.status(403).json({ error: "Нет доступа" });
  if (!crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: "Нет доступа" });
  next();
}

/* Создать уникальный код доступа. Используется и админ-роутом, и вебхуком оплаты. */
/* Доступ действует год с момента покупки. Срок хранится у самого кода,
   поэтому продление токена его не отодвигает. */
const ACCESS_DAYS = 365;
function accessExpiry() {
  return new Date(Date.now() + ACCESS_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

function newKey() {
  // 24 символа base32 без похожих букв: подобрать перебором невозможно,
  // при этом ключ читаем и его можно переписать с экрана вручную.
  const ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const raw = crypto.randomBytes(24);
  let out = "";
  for (let i = 0; i < 24; i++) out += ABC[raw[i] % ABC.length];
  return "EGE-" + out.match(/.{1,6}/g).join("-");
}

async function generateCode({ subjects, maxActivations = null, expires = null, note = null }) {
  let rec = null;
  for (let i = 0; i < 5 && !rec; i++) {
    rec = await store.createCode(newKey(), { subjects, maxActivations, expires, note });
  }
  if (!rec) throw new Error("не удалось сгенерировать уникальный ключ доступа");
  return rec;
}

/* Ссылка для входа: человек переходит по ней из письма и сразу попадает
   в тренажёр — вводить ничего не нужно. */
function accessLink(code) {
  return (SITE_URL || "").replace(/\/$/, "") + "/go/" + encodeURIComponent(code);
}

app.post("/api/admin/code", adminLimiter, adminOnly, async (req, res) => {
  const subjects = Array.isArray(req.body.subjects) ? req.body.subjects : [];
  const known = Object.keys(BANK_ALL.BANK);
  const bad = subjects.filter(s => !known.includes(s));
  if (!subjects.length || bad.length) {
    return res.status(400).json({
      error: "Укажите предметы из списка: " + known.join(", "),
      unknown: bad
    });
  }
  try {
    const rec = await generateCode({
      subjects,
      maxActivations: req.body.maxActivations ?? 2,
      expires: req.body.expires || null,
      note: req.body.note || null,
    });
    res.json({ code: rec.code, subjects: rec.subjects, maxActivations: rec.maxActivations });
  } catch (e) {
    console.error("Ошибка создания кода:", e);
    res.status(503).json({ error: "Не удалось создать код" });
  }
});

/* Проверка, доходит ли Railway до api.yookassa.ru.
   Строгий вебхук выдаёт код ТОЛЬКО после успешной перепроверки, поэтому
   перед выкладкой надо убедиться, что исходящий запрос проходит.
   Ожидаемый нормальный ответ: reachable: true (ЮKassa отвечает 404 на
   несуществующий платёж — значит связь и ключи в порядке). */
app.get("/api/admin/selftest", adminLimiter, adminOnly, async (req, res) => {
  const out = { yookassaConfigured: yookassa.isConfigured(), reachable: false, detail: null };
  if (!out.yookassaConfigured) {
    out.detail = "YOOKASSA_SHOP_ID / YOOKASSA_SECRET_KEY не заданы";
    return res.json(out);
  }
  try {
    await yookassa.getPayment("00000000-0000-0000-0000-000000000000");
    out.reachable = true;
    out.detail = "ЮKassa ответила успехом (неожиданно, но связь есть)";
  } catch (e) {
    const msg = String(e.message || e);
    if (/getPayment (404|400)/.test(msg)) {
      out.reachable = true;
      out.detail = "Связь и ключи в порядке (ЮKassa вернула ошибку на тестовый id)";
    } else if (/getPayment 401/.test(msg)) {
      out.detail = "Связь есть, но ключи неверные: " + msg;
    } else {
      out.detail = "НЕТ СВЯЗИ с api.yookassa.ru: " + msg;
    }
  }
  res.json(out);
});

/* Подробная диагностика — только по админ-ключу. */
app.get("/api/admin/health", adminLimiter, adminOnly, async (req, res) => {
  try {
    const list = await store.listCodes(1000);
    res.json({
      ok: true,
      storage: store.kind,
      jwtSecretSet: Boolean(process.env.JWT_SECRET),
      siteUrl: SITE_URL || null,
      dbHost: (process.env.DATABASE_URL || "").replace(/^.*@/, "").split("/")[0] || null,
      codes: list.length,
      lastCodes: list.slice(0, 5).map(r => ({
        code: r.code, created: r.created, activations: r.activations, session: r.session,
        email: maskEmail(emailFromNote(r.note))
      })),
      errors: monitor.snapshot(),
      backup: backup.status(),
      ai: await aiSpendReport().catch(() => null)
    });
  } catch (e) {
    res.status(503).json({ ok: false, error: String(e.message || e) });
  }
});

/* Перевыпуск доступа: старая ссылка и код гаснут, новый код получает
   те же предметы, срок и весь прогресс ученика (replaceCode переносит
   строку progress). Применяется при утечке. Если email не передан,
   письмо уходит на адрес из заметки к коду (тот, что указан при оплате). */
async function reissueCode(oldCode, emailOverride) {
  const existing = await store.getCode(oldCode);
  if (!existing) return { status: 404, error: "Код не найден" };
  let rec = null;
  for (let i = 0; i < 5 && !rec; i++) rec = await store.replaceCode(oldCode, newKey());
  if (!rec) return { status: 500, error: "Не удалось перевыпустить доступ" };
  const email = String(emailOverride || "").trim() || emailFromNote(existing.note) || "";
  let mailed = false;
  if (email) {
    try { mailed = await mailer.sendCode(email, rec.code, rec.subjects, accessLink(rec.code)); }
    catch (e) { console.error("Письмо о перевыпуске:", e); }
  }
  console.log("Перевыпуск:", oldCode, "→", rec.code, "| письмо:", email ? (mailed ? "отправлено на " + maskEmail(email) : "НЕ отправлено") : "адреса нет");
  return { status: 200, body: { ok: true, oldCode, code: rec.code, link: accessLink(rec.code),
           subjects: rec.subjects, email: maskEmail(email), mailed } };
}

app.post("/api/admin/replace", adminLimiter, adminOnly, async (req, res) => {
  const oldCode = String(req.body.code || "").trim().toUpperCase();
  if (!oldCode) return res.status(400).json({ error: "Укажите текущий код" });
  try {
    const r = await reissueCode(oldCode, req.body.email);
    if (r.status !== 200) return res.status(r.status).json({ error: r.error });
    res.json(r.body);
  } catch (e) {
    console.error("Перевыпуск доступа:", e);
    res.status(503).json({ error: "Сервис временно недоступен" });
  }
});

/* ---------- резервные копии ---------- */
app.get("/api/admin/backup", adminLimiter, adminOnly, async (req, res) => {
  try {
    const { dump, gz } = await backup.dumpBuffer(store, BUILD);
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", 'attachment; filename="' + backup.fileName(dump.meta.at) + '"');
    res.setHeader("Cache-Control", "no-store");
    res.end(gz);
  } catch (e) {
    console.error("Выгрузка резервной копии:", e);
    res.status(503).json({ error: "Не удалось создать копию" });
  }
});
app.post("/api/admin/backup/send", adminLimiter, adminOnly, async (req, res) => {
  const r = await backup.sendByMail(store, mailer, BUILD);
  res.status(r.ok ? 200 : 503).json(r);
});
/* Проверка уведомлений: должно прийти сообщение в Telegram/на почту. */
/* Нагрузка прямо сейчас и пики за сутки — то же, что уходит в сводку. */
app.get("/api/admin/load", adminLimiter, adminOnly, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(loadwatch.snapshot());
});
app.post("/api/admin/alert-test", adminLimiter, adminOnly, async (req, res) => {
  const ok = await monitor.deliver("🧪 Тренажёр ЕГЭ: проверка уведомлений", "Если вы это читаете — мониторинг настроен. " + new Date().toISOString())
    .then(() => true).catch(() => false);
  res.json({ ok, configured: monitor.isConfigured(), telegram: monitor.snapshot().telegram, email: monitor.snapshot().email });
});

/* Массовый перевыпуск: {"codes":["EGE-…","EGE-…"]} или {"all":true} —
   все выданные коды разом (например, после утечки списка). Прогресс
   каждого ученика сохраняется, письма уходят на адреса из заметок. */
app.post("/api/admin/replace-all", adminLimiter, adminOnly, async (req, res) => {
  try {
    let codes = Array.isArray(req.body.codes) ? req.body.codes.map(c => String(c).trim().toUpperCase()).filter(Boolean) : [];
    if (req.body.all === true) codes = (await store.listCodes(1000)).map(r => r.code);
    if (!codes.length) return res.status(400).json({ error: "Передайте codes: [...] или all: true" });
    const results = [];
    for (const c of codes) {
      try {
        const r = await reissueCode(c);
        results.push(r.status === 200 ? r.body : { ok: false, oldCode: c, error: r.error });
      } catch (e) {
        results.push({ ok: false, oldCode: c, error: String(e.message || e) });
      }
    }
    res.json({ ok: true, replaced: results.filter(r => r.ok).length, total: codes.length, results });
  } catch (e) {
    console.error("Массовый перевыпуск:", e);
    res.status(503).json({ error: "Сервис временно недоступен" });
  }
});

app.get("/api/admin/codes", adminLimiter, adminOnly, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
    res.json(await store.listCodes(limit));
  } catch (e) {
    console.error("Ошибка чтения кодов:", e);
    res.status(503).json({ error: "Не удалось прочитать список кодов" });
  }
});

/* ============================================================
   ОПЛАТА через ЮKassa
   ============================================================ */

/* Сумма, которую МЫ ожидаем за этот набор предметов. */
function amountFor(subjects) {
  return subjects.reduce((s, k) => s + priceOf(k), 0);
}

/* Создать платёж: витрина шлёт выбранные предметы и email, получает ссылку на оплату. */
app.post("/api/payment/create", payLimiter, async (req, res) => {
  if (!yookassa.isConfigured()) {
    return res.status(503).json({ error: "Оплата пока не настроена" });
  }
  const subjects = [...new Set(Array.isArray(req.body.subjects) ? req.body.subjects : [])];
  const email = String(req.body.email || "").trim();
  const known = Object.keys(BANK_ALL.BANK);
  const bad = subjects.filter(s => !known.includes(s));
  if (!subjects.length || bad.length) {
    return res.status(400).json({ error: "Выберите предметы из списка" });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Укажите корректный email — на него придёт код" });
  }
  const amount = amountFor(subjects);
  const names = subjects.map(k => SUBJECT_TITLES[k] || k).join(", ");
  const base = SITE_URL || (req.headers.origin || "");
  if (!base) {
    console.error("Оплата: нет ни SITE_URL, ни Origin — некуда возвращать покупателя");
    return res.status(503).json({ error: "Оплата временно недоступна" });
  }
  try {
    const p = await yookassa.createPayment({
      amount,
      subjects,
      email,
      returnUrl: base + "/?paid=1",
      description: "Доступ к тренажёру ЕГЭ: " + names,
    });
    res.json({ confirmationUrl: p.confirmationUrl });
  } catch (e) {
    console.error("Ошибка создания платежа:", e.message);
    res.status(502).json({ error: "Не удалось создать платёж, попробуйте позже" });
  }
});

/* ---------- пакет: цена и оплата ---------- */

/* Витрина спрашивает цену на лету, пока человек двигает количество.
   Считает сервер, а не браузер: иначе на странице можно нарисовать
   любую сумму, а вебхук потом сверяет платёж именно с серверной. */
app.get("/api/pack/price", (req, res) => {
  /* Границы и скидки отдаём всегда, даже когда количество не названо
     или названо неверно: витрине они нужны, чтобы нарисовать поле
     и подсказку «от N до M» ещё до первого ввода. */
  const base = { min: PACK_MIN, max: PACK_MAX,
                 steps: PACK_DISCOUNTS, enabled: yookassa.isConfigured() };
  const n = parseInt(req.query.count, 10);
  if (!(n >= PACK_MIN && n <= PACK_MAX)) {
    return res.json({ ...base, error: "Количество — от " + PACK_MIN + " до " + PACK_MAX });
  }
  res.json({ ...packQuote(n), ...base });
});

app.post("/api/pack/create", payLimiter, async (req, res) => {
  if (!yookassa.isConfigured()) return res.status(503).json({ error: "Оплата пока не настроена" });

  const n = parseInt(req.body.count, 10);
  const email = String(req.body.email || "").trim();
  if (!(n >= PACK_MIN && n <= PACK_MAX)) {
    return res.status(400).json({ error: "Количество — от " + PACK_MIN + " до " + PACK_MAX });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Укажите корректный email — на него придут все коды" });
  }

  const q = packQuote(n);
  const base = SITE_URL || (req.headers.origin || "");
  if (!base) {
    console.error("Пакет: нет ни SITE_URL, ни Origin — некуда возвращать покупателя");
    return res.status(503).json({ error: "Оплата временно недоступна" });
  }
  try {
    const p = await yookassa.createPayment({
      amount: q.total,
      subjects: ["social"],
      email,
      returnUrl: base.replace(/\/$/, "") + "/?packpaid=1",
      description: "Доступ к тренажёру ЕГЭ: " + n + " " +
                   plural(n, "код", "кода", "кодов"),
      metadata: { kind: "pack", count: String(n), email },
    });
    res.json({ confirmationUrl: p.confirmationUrl, total: q.total });
  } catch (e) {
    console.error("Пакет: не удалось создать платёж:", e.message);
    res.status(502).json({ error: "Не удалось создать платёж, попробуйте позже" });
  }
});

/* Проверочный GET на вебхук: некоторые системы пингуют адрес методом GET
   перед отправкой POST. Отвечаем 200, чтобы адрес считался «живым». */
app.get("/api/payment/webhook", (req, res) => {
  res.status(200).json({ ok: true, method: "GET", note: "webhook ready, use POST" });
});

/* ============================================================
   Вебхук ЮKassa.

   ЮKassa не подписывает уведомления криптографически, поэтому защита
   строится на двух проверках, и обе — блокирующие:
     1. запрос пришёл с сети ЮKassa (webhook-guard.js);
     2. платёж перепроверен запросом к их API, и сумма совпала с нашей.

   Если перепроверка не удалась — код НЕ выдаётся, возвращается 500,
   и ЮKassa повторит доставку. Раньше здесь стоял fallback
   «доверяем данным вебхука», из-за которого любой POST извне
   выписывал бесплатный код на 700 ₽.
   ============================================================ */
app.post("/api/payment/webhook", requireYooKassaIp, async (req, res) => {
  const event = req.body && req.body.event;
  const obj = req.body && req.body.object;

  console.log("Вебхук: POST | event:", event || "?", "| id:", (obj && obj.id) || "?", "| ip:", req.ip);

  // Не наше событие — подтверждаем и выходим, повторы не нужны.
  if (event !== "payment.succeeded" || !obj || !obj.id) {
    return res.status(200).json({ ok: true, ignored: true });
  }
  const paymentId = String(obj.id);

  let claimed = false;
  try {
    // 1. Занимаем платёж. Занят — код уже выдан, повторную доставку игнорируем.
    claimed = await store.claimPayment(paymentId);
    if (!claimed) {
      console.log("Вебхук: платёж", paymentId, "уже обработан");
      return res.status(200).json({ ok: true, duplicate: true });
    }

    // 2. Перепроверяем платёж у ЮKassa. Не смогли — код не выдаём.
    const p = await yookassa.getPayment(paymentId);

    if (!p || p.status !== "succeeded" || p.paid !== true) {
      console.warn("Вебхук: платёж", paymentId, "не подтверждён ЮKassa (status:", p && p.status, ")");
      await store.releasePayment(paymentId);
      return res.status(200).json({ ok: true, ignored: true });
    }

    const meta = p.metadata || {};

    /* Докупка проверок нейросетью: новый код не выдаём, прибавляем
       проверки к уже существующему. */
    if (meta.kind === "ai") {
      const code = String(meta.code || "").trim().toUpperCase();
      const checks = parseInt(meta.checks, 10);
      const pack = packFor(checks);
      const rec = code ? await store.getCode(code) : null;
      if (!pack || !rec) {
        console.warn("Вебхук: платёж", paymentId, "за проверки — неизвестный пакет или код");
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const expectedAi = pack.price.toFixed(2);
      const actualAi = p.amount && String(p.amount.value);
      if (actualAi !== expectedAi || (p.amount && p.amount.currency) !== "RUB") {
        console.error("Вебхук: платёж", paymentId, "за проверки — сумма не сходится. Ожидали",
          expectedAi, "RUB, получили", actualAi, p.amount && p.amount.currency);
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      /* Начисление и отметка платежа — одной транзакцией: при падении
         процесса между ними ничего не потеряется и не задвоится. */
      const r = await store.fulfillPayment(paymentId, { aiPack: { code, checks: pack.checks } });
      console.log("Оплата", paymentId, "→ код", code, "| докуплено проверок:", pack.checks,
        "| теперь лимит:", aiCheck.limit() + (r ? r.extra : 0), "| израсходовано:", r ? r.used : "?");
      return res.status(200).json({ ok: true, aiChecks: pack.checks });
    }

    /* Проверки у живого преподавателя. Как и с пакетами нейросети,
       новый код не выдаём — проверки кладутся на пару «ученик +
       преподаватель». Сумму сверяем с ценой из metadata: ставку
       преподавателя могли поменять, пока ученик платил. */
    if (meta.kind === "tutor") {
      const code = String(meta.code || "").trim().toUpperCase();
      const teacherId = String(meta.teacher || "").trim();
      const count = parseInt(meta.count, 10);
      const price = parseInt(meta.price, 10);
      const rec = code ? await store.getCode(code) : null;
      const teacher = teacherId ? await store.teacherById(teacherId) : null;

      if (!rec || !teacher || !(count > 0) || !(price > 0) || !TUTOR_PACKS.includes(count)) {
        console.warn("Вебхук: платёж", paymentId, "за проверки преподавателя — неизвестный код, преподаватель или пакет");
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const expectedT = (price * count).toFixed(2);
      const actualT = p.amount && String(p.amount.value);
      if (actualT !== expectedT || (p.amount && p.amount.currency) !== "RUB") {
        console.error("Вебхук: платёж", paymentId, "за проверки преподавателя — сумма не сходится. Ожидали",
          expectedT, "RUB, получили", actualT, p.amount && p.amount.currency);
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const r = await store.fulfillPayment(paymentId, { tutorPack: { code, teacherId, count, price } });
      console.log("Оплата", paymentId, "→ код", code, "| проверок куплено:", count,
        "| у преподавателя", teacherId, "| остаток:", r ? r.left : "?");
      return res.status(200).json({ ok: true, tutorChecks: count });
    }

    /* Дополнительные проверки сверх дневного лимита бесплатных. Кладутся
       на ученика; количество и сумму берём из metadata и сверяем с
       фактически оплаченным. */
    if (meta.kind === "freeextra") {
      const code = String(meta.code || "").trim().toUpperCase();
      const count = parseInt(meta.count, 10);
      const price = parseInt(meta.price, 10);
      const rec = code ? await store.getCode(code) : null;
      if (!rec || !(count > 0) || !(price > 0)) {
        console.warn("Вебхук: платёж", paymentId, "за доп. проверки — неизвестный код или пакет");
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const expectedX = price.toFixed(2);
      const actualX = p.amount && String(p.amount.value);
      if (actualX !== expectedX || (p.amount && p.amount.currency) !== "RUB") {
        console.error("Вебхук: платёж", paymentId, "за доп. проверки — сумма не сходится. Ожидали",
          expectedX, "RUB, получили", actualX, p.amount && p.amount.currency);
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const r = await store.fulfillPayment(paymentId, { freeExtra: { code, count } });
      console.log("Оплата", paymentId, "→ код", code, "| доп. проверок куплено:", count,
        "| остаток:", r ? r.extra : "?");
      return res.status(200).json({ ok: true, extraChecks: count });
    }

    /* Пакет кодов: оплачен одной суммой, коды создаются партией
       и уходят одним письмом тому, кто платил. */
    if (meta.kind === "pack") {
      const n = parseInt(meta.count, 10);
      const mail = String(meta.email || "").slice(0, 254);
      if (!(n >= PACK_MIN && n <= PACK_MAX)) {
        console.warn("Вебхук: платёж", paymentId, "за пакет — неверное количество:", meta.count);
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const q = packQuote(n);
      const expectedP = q.total.toFixed(2);
      const actualP = p.amount && String(p.amount.value);
      if (actualP !== expectedP || (p.amount && p.amount.currency) !== "RUB") {
        console.error("Вебхук: платёж", paymentId, "за пакет — сумма не сходится. Ожидали",
          expectedP, "RUB, получили", actualP, p.amount && p.amount.currency);
        await store.releasePayment(paymentId);
        return res.status(200).json({ ok: true, ignored: true });
      }

      const tpl = {
        subjects: ["social"],
        maxActivations: null,            // как у одиночных: число входов не ограничено
        expires: accessExpiry(),
        note: "pack:" + paymentId + (mail ? " " + mail : ""),
      };
      let made = null;
      for (let i = 0; i < 5 && !made; i++) {
        const codes = Array.from({ length: n }, () => newKey());
        made = await store.fulfillPayment(paymentId, { pack: { codes, rec: tpl } });
      }
      if (!made) throw new Error("не удалось выдать пакет: коллизии ключей");
      if (made.recovered) console.warn("Вебхук: платёж", paymentId, "— пакет уже был выдан ранее");

      res.status(200).json({ ok: true, codes: made.codes.length });

      mailer.sendPackCodes(mail, made.codes, SITE_URL || "").then(sent => {
        console.log("Оплата", paymentId, "→ пакет из", made.codes.length,
          "кодов | письмо:", sent ? "отправлено" : "НЕ отправлено — коды ищи по примечанию pack:" + paymentId);
      }).catch(err => console.error("Пакет", paymentId, "| письмо:", err.message));
      return;
    }

    const known = Object.keys(BANK_ALL.BANK);
    const subjects = [...new Set(
      String(meta.subjects || "").split(",").filter(s => known.includes(s))
    )];
    const email = String(meta.email || "").slice(0, 254);

    if (!subjects.length) {
      console.warn("Вебхук: платёж", paymentId, "без корректных предметов в metadata");
      await store.releasePayment(paymentId);
      return res.status(200).json({ ok: true, ignored: true });
    }

    // 3. Сумма должна совпасть с нашим прайсом за эти предметы.
    const expected = amountFor(subjects).toFixed(2);
    const actual = p.amount && String(p.amount.value);
    const currency = p.amount && p.amount.currency;
    if (actual !== expected || currency !== "RUB") {
      console.error("Вебхук: платёж", paymentId, "сумма не сходится. Ожидали",
        expected, "RUB, получили", actual, currency);
      await store.releasePayment(paymentId);
      return res.status(200).json({ ok: true, ignored: true });
    }

    // 4. Выдаём код и отмечаем платёж ОДНОЙ транзакцией. Если этот же платёж
    //    уже получил код (процесс упал до отметки), fulfillPayment вернёт
    //    существующий код вместо второго.
    const recTpl = {
      subjects,
      maxActivations: null, // число входов не ограничено: работает всегда только последнее устройство
      expires: accessExpiry(),
      note: "yookassa:" + paymentId + (email ? " " + email : ""),
    };
    let rec = null;
    for (let i = 0; i < 5 && !rec; i++) {
      rec = await store.fulfillPayment(paymentId, { newCode: { code: newKey(), rec: recTpl } });
    }
    if (!rec) throw new Error("не удалось выдать код: коллизии ключей");
    if (rec.recovered) console.warn("Вебхук: платёж", paymentId, "— код", rec.code, "уже был выдан ранее, отметка восстановлена");

    res.status(200).json({ ok: true });

    // Письмо шлём после ответа: код уже создан и виден в /api/admin/codes.
    mailer.sendCode(email, rec.code, subjects, accessLink(rec.code)).then(sent => {
      console.log("Оплата", paymentId, "→ код", rec.code,
        "| предметы:", subjects.join(","),
        "| письмо:", sent ? "отправлено" : "НЕ отправлено — выдайте код вручную");
    }).catch(err => {
      console.error("Оплата", paymentId, "→ код", rec.code,
        "| письмо: ошибка отправки:", err.message);
    });
  } catch (e) {
    console.error("Вебхук: ошибка обработки платежа", paymentId, ":", e.message);
    if (claimed) {
      try { await store.releasePayment(paymentId); } catch (_) { /* повтор разберётся */ }
    }
    // 500 — просим ЮKassa повторить доставку. Деньги списаны, код обязан появиться.
    if (!res.headersSent) res.status(500).json({ ok: false });
  }
});

/* ---------- главная и служебные файлы для поисковиков ---------- */
app.get(["/", "/index.html"], (req, res) => sendIndex(req, res));
/* «Как работает тренажёр» — правила для ученика (ТЗ 19.09.2026, п. 6.2). */
app.get(["/how-it-works", "/how-it-works/"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "public", "how-it-works.html"));
});
/* Оферта — документ, в котором цена обязана совпадать со списываемой суммой.
   Поэтому она тоже шаблон с {{PRICE}}, а не число, набранное руками:
   при включённой акции в оферте было 990 ₽ против реальных 550 ₽. */
app.get(["/offer.html", "/offer"], (req, res) => {
  try {
    const tpl = fs.readFileSync(path.join(__dirname, "public", "offer.html"), "utf8");
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(
      tpl.replace(/\{\{PRICE\}\}/g, String(priceOf("social")))
         .replace(/\{\{PRICE_REGULAR\}\}/g, String(PRICE_REGULAR))
    );
  } catch (e) {
    res.status(500).type("text").send("Оферта временно недоступна");
  }
});
app.get("/robots.txt", (req, res) => {
  const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol) + "://" + req.get("host"));
  res.type("text/plain").send("User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /go/\nSitemap: " + base + "/sitemap.xml\n");
});
app.get("/sitemap.xml", (req, res) => {
  const base = SITE_URL || ((req.headers["x-forwarded-proto"] || req.protocol) + "://" + req.get("host"));
  const pages = ["/", "/how-it-works", "/offer.html", "/privacy.html", "/contacts.html"];
  res.type("application/xml").send(
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    pages.map(p => "  <url><loc>" + base + p + "</loc></url>").join("\n") + "\n</urlset>\n");
});

/* ---------- статика ---------- */
/* Скрипты и стили отдаём сжатыми: app.js весит больше 300 КБ, со сжатием —
   примерно вчетверо меньше, и на телефоне это секунды загрузки. Сжимаем
   один раз и помним, пока файл не изменился. */
const PUBLIC_DIR = path.join(__dirname, "public");
const GZ_TYPES = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json"
};
const staticGzCache = new Map();
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const type = GZ_TYPES[path.extname(req.path).toLowerCase()];
  if (!type || !/\bgzip\b/.test(req.headers["accept-encoding"] || "")) return next();
  let file;
  try { file = path.join(PUBLIC_DIR, path.normalize(decodeURIComponent(req.path))); }
  catch (e) { return next(); }
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return next();
  let st;
  try { st = fs.statSync(file); } catch (e) { return next(); }
  if (!st.isFile()) return next();

  const stamp = st.mtimeMs + ":" + st.size;
  let hit = staticGzCache.get(file);
  if (!hit || hit.stamp !== stamp) {
    try {
      const gz = zlib.gzipSync(fs.readFileSync(file), { level: 9 });
      hit = { stamp, gz, etag: '"' + crypto.createHash("sha1").update(gz).digest("base64url") + '"' };
      staticGzCache.set(file, hit);
    } catch (e) { return next(); }
  }
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("ETag", hit.etag);
  res.setHeader("Cache-Control", /[\\/]app\.js$/.test(file) ? "public, max-age=86400" : "public, max-age=3600");
  if (req.headers["if-none-match"] === hit.etag) return res.status(304).end();
  res.setHeader("Content-Length", hit.gz.length);
  return req.method === "HEAD" ? res.end() : res.end(hit.gz);
});
app.use(express.static(path.join(__dirname, "public"), {
  maxAge: "1h",
  index: false,
  setHeaders(res, filePath) {
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    else if (/[\\/]app\.js$/.test(filePath)) res.setHeader("Cache-Control", "public, max-age=86400");
    else if (/\.(jpg|png|svg|ico)$/.test(filePath)) res.setHeader("Cache-Control", "public, max-age=604800");
  }
}));

/* ---------- 404 и обработчик ошибок ---------- */
app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Не найдено" });
  sendIndex(req, res, 404);
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // Кривой JSON или слишком большое тело — вина клиента, не сбой сервера: без уведомления.
  if (err && (err.type === "entity.parse.failed" || err.type === "entity.too.large" || err.status === 400 || err.status === 413)) {
    return res.status(err.status || 400).json({ error: "Некорректный запрос" });
  }
  console.error("Необработанная ошибка в " + req.method + " " + req.path + ":", err);
  res.status(500).json({ error: "Внутренняя ошибка сервера" });
});

/* ---------- старт ---------- */
(async () => {
  try {
    await store.init();
  } catch (e) {
    console.error("Не удалось подготовить хранилище кодов:", e);
    process.exit(1);
  }

  if (COUNTER_MODE === "demo") {
    console.warn("!!! СЧЁТЧИК В РЕЖИМЕ ДЕМОНСТРАЦИИ: число не является статистикой покупок.");
    console.warn("!!! Для боевого сайта уберите COUNTER_MODE=demo.");
  }
  scheduleCounter();
  app.listen(PORT, () => {
    console.log("Тренажёр ЕГЭ запущен на порту " + PORT);
    console.log("Хранилище кодов: " + store.kind);
    if (store.kind === "file") {
      console.warn(
        "ВНИМАНИЕ: коды хранятся в файле. На Railway файл пропадёт при передеплое — " +
        "задайте DATABASE_URL, чтобы использовать PostgreSQL."
      );
    }
    console.log("Оплата ЮKassa: " + (yookassa.isConfigured() ? "настроена" : "НЕ настроена"));
    console.log("Почта: " + (mailer.isConfigured() ? "настроена" : "НЕ настроена — коды придётся выдавать вручную"));
    console.log("Предметы в банке: " + Object.keys(BANK_ALL.BANK).join(", "));
    console.log("Пробный билет: " + DEMO.ticket.meta.count + " заданий, " + DEMO.ticket.meta.maxPoints + " баллов");
    const r = readiness();
    if (!r.ok) console.warn("К ЗАПУСКУ НЕ ГОТОВО, не настроено: " + r.missing.join("; "));
    else console.log("Все переменные окружения для запуска заданы.");

    /* Уведомления и резервные копии */
    console.log("Уведомления об ошибках: " + (monitor.isConfigured()
      ? (monitor.snapshot().telegram ? "Telegram" : "почта") : "НЕ настроены (TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID или ALERT_EMAIL)"));
    console.log("Проверка части 2 нейросетью: " + (aiCheck.isConfigured()
      ? "включена, модель " + aiCheck.MODEL + ", лимит " + aiCheck.limit() + " на код"
      : "ВЫКЛЮЧЕНА (не задан ANTHROPIC_API_KEY)"));
    const bk = backup.status();
    console.log("Резервные копии: " + (mailer.isConfigured() && bk.target
      ? "ежедневно в " + bk.dailyAtUtc + " UTC письмом на " + bk.target : "НЕ настроены (нужны SMTP и BACKUP_EMAIL/SUPPORT_EMAIL)"));
    backup.schedule(store, mailer, BUILD, async (res) => {
      await monitor.sendDigest("Резервная копия: " +
        (res.ok ? "отправлена, " + res.bytes + " байт" : "НЕ отправлена — " + res.error) +
        (await usersDigestText()) + (await aiDigestText()) + (await verdictDigestText()) +
        loadwatch.digestText());
    });
    scheduleMonthlyReport();
    scheduleCleanup();
    loadwatch.start({ deliver: monitor.deliver, store });
    console.log("Наблюдение за нагрузкой: " + (String(process.env.LOAD_ALERTS || "").toLowerCase() === "off"
      ? "только сводка (LOAD_ALERTS=off)"
      : "включено" + (monitor.isConfigured() ? "" : " (предупреждения НЕ придут: уведомления не настроены)")));
    console.log("Сверка выплат: сводка за месяц — 1-го числа в 09:00 МСК" +
      (monitor.isConfigured() ? "" : " (НЕ придёт: уведомления не настроены)"));

    monitor.announceStart("Сборка " + BUILD + " · хранилище: " + store.kind +
      " · готовность: " + (r.ok ? "полная" : "не хватает: " + r.missing.join("; ")));
  });
})();
