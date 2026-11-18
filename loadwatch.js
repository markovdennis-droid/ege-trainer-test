/* ============================================================
   Наблюдение за нагрузкой.

   Раз в минуту снимает показатели сервера и предупреждает владельца
   (тем же путём, что и об ошибках: Telegram, запасной канал — почта),
   когда сайт подходит к пределу. Смысл — узнать о нехватке мощности
   до того, как её заметят ученики.

   Что измеряется:
     • процессор — доля одного ядра, занятая приложением;
     • память — сколько занимает процесс, в процентах от тарифа;
     • задержка цикла событий — насколько сервер «не успевает»:
       при перегрузке она растёт раньше всего остального;
     • очередь к базе — запросы, которым не хватило соединения;
     • учеников на сайте — сколько разных входов было за 5 минут;
     • запросов в минуту, медленных ответов и ответов с ошибкой сервера.

   Предупреждение уходит, только если показатель держится несколько
   минут подряд: одиночный всплеск — не повод будить человека. Одно и
   то же предупреждение повторяется не чаще раза в час.

   Настройки (все необязательные):
     LOAD_ALERTS          off — выключить предупреждения (сводка остаётся)
     LOAD_CPU_WARN        порог процессора, %          (по умолчанию 70)
     LOAD_MEM_LIMIT_MB    память по тарифу, МБ          (по умолчанию 2048)
     LOAD_MEM_WARN        порог памяти, % от тарифа     (по умолчанию 80)
     LOAD_LAG_WARN_MS     порог задержки, мс            (по умолчанию 200)
     LOAD_DB_WARN_MB      порог размера базы, МБ        (по умолчанию не задан)
     LOAD_SUSTAIN_MIN     сколько минут подряд          (по умолчанию 5)
     LOAD_SAMPLE_SEC      шаг измерения, с              (по умолчанию 60)
   ============================================================ */

const { monitorEventLoopDelay } = require("perf_hooks");

const num = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};

const CPU_WARN = num("LOAD_CPU_WARN", 70);
const MEM_LIMIT_MB = num("LOAD_MEM_LIMIT_MB", 2048);
const MEM_WARN = num("LOAD_MEM_WARN", 80);
const LAG_WARN_MS = num("LOAD_LAG_WARN_MS", 200);
const DB_WARN_MB = num("LOAD_DB_WARN_MB", 0);
const SUSTAIN = Math.max(1, Math.round(num("LOAD_SUSTAIN_MIN", 5)));
const SAMPLE_MS = Math.max(1, num("LOAD_SAMPLE_SEC", 60)) * 1000;
const ALERTS_ON = String(process.env.LOAD_ALERTS || "").toLowerCase() !== "off";
const REPEAT_GAP_MS = 60 * 60 * 1000;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const SLOW_MS = 2000;

let deliver = null;          // куда слать: monitor.deliver
let store = null;
let lag = null;
let lastCpu = null, lastAt = 0;
let reqs = 0, slow = 0, errors = 0;
const seen = new Map();      // отпечаток входа -> когда видели в последний раз
let last = null;             // последнее измерение
let dbSizeMb = null, dbCheckedAt = 0;

const streak = {};           // показатель -> сколько измерений подряд выше порога
const sentAt = {};           // показатель -> когда предупреждали
let peak = freshPeak();

function freshPeak() {
  return { cpu: 0, memMb: 0, lagMs: 0, online: 0, rpm: 0, waiting: 0, slow: 0, errors: 0, at: {} };
}

/* Считает запросы. Ученика узнаём по заголовку входа, не расшифровывая
   его: нужно лишь число разных людей, а не кто они. В память кладём не
   сам токен, а короткий отпечаток — токен в памяти лишний раз не держим. */
function middleware(req, res, next) {
  const t0 = Date.now();
  reqs++;
  const auth = req.headers.authorization;
  if (auth && auth.length > 20) seen.set(auth.slice(-24), t0);
  res.on("finish", () => {
    if (Date.now() - t0 > SLOW_MS) slow++;
    if (res.statusCode >= 500) errors++;
  });
  next();
}

function online(now) {
  let n = 0;
  for (const [k, at] of seen) {
    if (now - at > ONLINE_WINDOW_MS) seen.delete(k); else n++;
  }
  return n;
}

async function refreshDbSize(now) {
  if (!store || !store.pool || now - dbCheckedAt < 60 * 60 * 1000) return;
  dbCheckedAt = now;
  try {
    const r = await store.pool.query("SELECT pg_database_size(current_database()) AS b");
    dbSizeMb = Math.round(Number(r.rows[0].b) / 1048576);
  } catch (e) { /* размер базы — справочное число, без него обойдёмся */ }
}

function sample() {
  const now = Date.now();
  const cpu = process.cpuUsage();
  const elapsedMs = Math.max(1, now - lastAt);
  const usedMs = lastCpu ? ((cpu.user - lastCpu.user) + (cpu.system - lastCpu.system)) / 1000 : 0;
  lastCpu = cpu; lastAt = now;

  const lagMs = lag ? Math.round(lag.percentile(99) / 1e6) : 0;
  if (lag) lag.reset();

  const perMin = 60000 / elapsedMs;
  const pool = (store && store.pool) || null;
  const s = {
    at: new Date(now).toISOString(),
    cpu: Math.min(100, Math.round(usedMs / elapsedMs * 100)),
    memMb: Math.round(process.memoryUsage().rss / 1048576),
    memLimitMb: MEM_LIMIT_MB,
    lagMs,
    online: online(now),
    rpm: Math.round(reqs * perMin),
    slow, errors,
    dbConnections: pool ? pool.totalCount : null,
    dbWaiting: pool ? pool.waitingCount : 0,
    dbSizeMb
  };
  reqs = 0; slow = 0; errors = 0;
  return s;
}

/* Какие показатели сейчас выше порога. Отдельной функцией, чтобы правила
   можно было проверить без запуска сервера. */
function problems(s) {
  const out = [];
  if (s.cpu >= CPU_WARN) out.push({ key: "cpu", text: "процессор занят на " + s.cpu + " % (порог " + CPU_WARN + " %)" });
  const memPct = Math.round(s.memMb / s.memLimitMb * 100);
  if (memPct >= MEM_WARN) out.push({ key: "mem", text: "память: " + s.memMb + " МБ из " + s.memLimitMb + " (" + memPct + " %)" });
  if (s.lagMs >= LAG_WARN_MS) out.push({ key: "lag", text: "сервер отвечает с задержкой: " + s.lagMs + " мс" });
  if (s.dbWaiting > 0) out.push({ key: "db", text: "запросы ждут соединения с базой: " + s.dbWaiting + " в очереди" });
  return out;
}

const ADVICE = {
  cpu: "Если это повторяется по вечерам — пора увеличивать тариф приложения (процессор).",
  mem: "Если память не опускается после спада посещаемости — увеличьте тариф приложения (память).",
  lag: "Сервер не успевает обрабатывать запросы. Обычно это тот же процессор: смотрите график нагрузки.",
  db:  "Соединений с базой не хватает. Увеличьте PG_POOL_MAX, а если база отвечает «too many connections» — её тариф."
};

function describe(s) {
  return "Учеников на сайте (за 5 минут): " + s.online +
         "\nЗапросов в минуту: " + s.rpm +
         "\nПроцессор: " + s.cpu + " %" +
         "\nПамять: " + s.memMb + " МБ из " + s.memLimitMb +
         "\nЗадержка: " + s.lagMs + " мс" +
         "\nСоединений с базой: " + (s.dbConnections == null ? "—" : s.dbConnections) +
           (s.dbWaiting ? ", в очереди " + s.dbWaiting : "") +
         (s.dbSizeMb == null ? "" : "\nРазмер базы: " + s.dbSizeMb + " МБ") +
         (s.slow ? "\nМедленных ответов (дольше 2 с): " + s.slow : "") +
         (s.errors ? "\nОтветов с ошибкой сервера: " + s.errors : "");
}

/* Решает, о чём пора предупредить. Возвращает список ключей — тест
   смотрит на него, а сервер по нему шлёт сообщения. */
function evaluate(s, now = Date.now()) {
  const bad = problems(s);
  const hot = new Set(bad.map(b => b.key));
  for (const k of ["cpu", "mem", "lag", "db"]) streak[k] = hot.has(k) ? (streak[k] || 0) + 1 : 0;

  const due = bad.filter(b => streak[b.key] >= SUSTAIN && now - (sentAt[b.key] || 0) >= REPEAT_GAP_MS);
  for (const b of due) sentAt[b.key] = now;
  return due;
}

function trackPeak(s) {
  const up = (k, v) => { if (v > peak[k]) { peak[k] = v; peak.at[k] = s.at; } };
  up("cpu", s.cpu); up("memMb", s.memMb); up("lagMs", s.lagMs);
  up("online", s.online); up("rpm", s.rpm); up("waiting", s.dbWaiting);
  peak.slow += s.slow; peak.errors += s.errors;
}

async function tick() {
  try {
    const now = Date.now();
    await refreshDbSize(now);
    const s = sample();
    last = s;
    trackPeak(s);

    const due = evaluate(s, now);
    if (due.length && ALERTS_ON && deliver) {
      const text = due.map(d => "• " + d.text).join("\n") + "\n\n" + describe(s) + "\n\n" +
                   due.map(d => ADVICE[d.key]).filter((v, i, a) => a.indexOf(v) === i).join("\n");
      await deliver("🟡 Тренажёр ЕГЭ: высокая нагрузка", text);
    }

    /* Размер базы — отдельно и редко: растёт она медленно. */
    if (DB_WARN_MB && dbSizeMb != null && dbSizeMb >= DB_WARN_MB && ALERTS_ON && deliver &&
        now - (sentAt.dbsize || 0) >= 24 * 3600 * 1000) {
      sentAt.dbsize = now;
      await deliver("🟡 Тренажёр ЕГЭ: база данных растёт",
        "Размер базы: " + dbSizeMb + " МБ (порог " + DB_WARN_MB + " МБ).\n" +
        "Проверьте свободное место на диске базы в панели хостинга.");
    }
  } catch (e) {
    process.stderr.write("loadwatch: " + e.message + "\n");
  }
}

/* Строки для суточной сводки: пики за прошедшие сутки. По ним видно,
   сколько запаса осталось, даже когда предупреждений не было. */
function digestText({ reset = true } = {}) {
  const t = iso => (iso ? " (" + new Date(iso).toLocaleTimeString("ru-RU", {
    timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" }) + " МСК)" : "");
  const p = peak;
  if (reset) peak = freshPeak();
  return "\n\nНагрузка за сутки, пики:" +
    "\n• учеников на сайте одновременно: " + p.online + t(p.at.online) +
    "\n• запросов в минуту: " + p.rpm + t(p.at.rpm) +
    "\n• процессор: " + p.cpu + " %" + t(p.at.cpu) +
    "\n• память: " + p.memMb + " МБ из " + MEM_LIMIT_MB +
    "\n• задержка ответа: " + p.lagMs + " мс" +
    (p.waiting ? "\n• очередь к базе: до " + p.waiting : "") +
    (p.slow ? "\n• медленных ответов: " + p.slow : "") +
    (p.errors ? "\n• ответов с ошибкой сервера: " + p.errors : "") +
    (dbSizeMb == null ? "" : "\n• размер базы: " + dbSizeMb + " МБ");
}

function snapshot() {
  return {
    now: last,
    peakToday: { ...peak, at: { ...peak.at } },
    thresholds: { cpu: CPU_WARN, memPercent: MEM_WARN, memLimitMb: MEM_LIMIT_MB, lagMs: LAG_WARN_MS,
                  dbSizeMb: DB_WARN_MB || null, sustainMinutes: SUSTAIN },
    alerts: ALERTS_ON
  };
}

function start({ deliver: d, store: s } = {}) {
  deliver = d || null;
  store = s || null;
  try { lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable(); } catch (e) { lag = null; }
  lastCpu = process.cpuUsage(); lastAt = Date.now();
  const timer = setInterval(tick, SAMPLE_MS);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { start, middleware, snapshot, digestText, evaluate, problems, describe };
