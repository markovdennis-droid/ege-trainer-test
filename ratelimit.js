/* ============================================================
   Ограничитель частоты запросов. Без внешних зависимостей:
   счётчики живут в памяти процесса, чего достаточно для одного
   инстанса на Railway.

   Зачем: без него код доступа перебирается со скоростью ~150
   попыток в секунду, а форма оплаты позволяет забить кабинет
   ЮKassa мусорными платежами.
   ============================================================ */

/* keyFn(req) — по чему считать. По умолчанию по IP, но у школы, центра и
   у мобильных операторов один адрес на десятки человек: там, где ученик
   уже вошёл, считаем по его коду. Вернёт пусто — считаем по IP.

   countOnlyFailures — для входа по коду: удачный вход попытку не тратит.
   Защита от перебора остаётся (считаются промахи), а класс из тридцати
   человек с одного адреса спокойно входит. */
function rateLimit({ windowMs, max, message, keyPrefix = "", keyFn = null, countOnlyFailures = false }) {
  const hits = new Map();   // ключ -> { count, resetAt }

  // Раз в минуту выкидываем протухшие записи, чтобы Map не рос вечно.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, 60_000);
  if (sweeper.unref) sweeper.unref();

  return function limiter(req, res, next) {
    const now = Date.now();
    let own = null;
    if (keyFn) { try { own = keyFn(req); } catch (e) { own = null; } }
    const key = keyPrefix + "|" + (own || req.ip || "?");
    let rec = hits.get(key);

    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + windowMs };
      hits.set(key, rec);
    }
    rec.count++;
    if (countOnlyFailures) {
      res.on("finish", () => { if (res.statusCode < 400 && rec.count > 0) rec.count--; });
    }

    const left = Math.max(0, max - rec.count);
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(left));
    res.setHeader("RateLimit-Reset", String(Math.ceil((rec.resetAt - now) / 1000)));

    if (rec.count > max) {
      const wait = Math.ceil((rec.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(wait));
      return res.status(429).json({
        error: message || `Слишком много запросов. Попробуйте через ${wait} с.`
      });
    }
    next();
  };
}

module.exports = { rateLimit };
