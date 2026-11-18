/* ============================================================
   Наблюдение за ошибками сервера.

   Что делает:
     • перехватывает console.error (все места, где сервер уже пишет об
       ошибках: вебхук, письма, база), необработанные исключения и
       отклонённые промисы;
     • шлёт уведомление в Telegram и/или на почту — с защитой от шторма:
       одна и та же ошибка не чаще раза в 15 минут, не больше 20
       уведомлений в час;
     • хранит последние 100 ошибок в памяти — они видны в
       /api/admin/health;
     • раз в сутки присылает сводку (сколько и каких ошибок было).

   Настройки (переменные окружения, все необязательные):
     TELEGRAM_BOT_TOKEN  токен бота (@BotFather)
     TELEGRAM_CHAT_ID    id чата/пользователя, куда слать (узнать: написать
                         боту и открыть https://api.telegram.org/bot<TOKEN>/getUpdates)
     ALERT_EMAIL         куда слать письма об ошибках; по умолчанию SUPPORT_EMAIL.
                         Работает, если настроен SMTP (см. mailer.js)
   Если не задано ни то ни другое — ошибки только копятся в памяти и логе.
   ============================================================ */

const MAX_KEEP = 100;
const SAME_ERROR_GAP_MS = 15 * 60 * 1000;
const MAX_PER_HOUR = 20;

const recent = [];                 // последние ошибки: { at, level, title, detail }
const lastSent = new Map();        // сигнатура -> время последней отправки
let sentThisHour = 0, hourStart = Date.now();
let counts = {};                   // сигнатура -> число за сутки (для сводки)
let mailer = null;                 // подставляется из server.js
let appName = "Тренажёр ЕГЭ";

function isConfigured() {
  return Boolean((process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) ||
                 (mailer && mailer.isConfigured() && (process.env.ALERT_EMAIL || process.env.SUPPORT_EMAIL)));
}

function fmt(v) {
  if (v instanceof Error) return (v.stack || v.message || String(v));
  if (typeof v === "object" && v !== null) { try { return JSON.stringify(v); } catch (e) { return String(v); } }
  return String(v);
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return false;
  try {
    const r = await fetch((process.env.TG_API_URL || "https://api.telegram.org") + "/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }),
    });
    return r.ok;
  } catch (e) {
    process.stderr.write("monitor: Telegram недоступен: " + e.message + "\n");
    return false;
  }
}

async function sendEmail(subject, text) {
  const to = process.env.ALERT_EMAIL || process.env.SUPPORT_EMAIL;
  if (!mailer || !mailer.isConfigured() || !to) return false;
  try { return await mailer.sendMail({ to, subject, text }); }
  catch (e) { process.stderr.write("monitor: письмо не ушло: " + e.message + "\n"); return false; }
}

async function deliver(subject, text) {
  const tg = await sendTelegram(subject + "\n\n" + text);
  if (!tg) await sendEmail(subject, text);
}

/* Основная точка: зарегистрировать ошибку и, если уместно, уведомить. */
function report(level, title, detail) {
  const at = new Date().toISOString();
  const det = fmt(detail).slice(0, 1500);
  recent.push({ at, level, title: String(title).slice(0, 200), detail: det });
  if (recent.length > MAX_KEEP) recent.shift();

  const sig = level + "|" + String(title).slice(0, 80);
  counts[sig] = (counts[sig] || 0) + 1;

  const now = Date.now();
  if (now - hourStart > 3600000) { hourStart = now; sentThisHour = 0; }
  const last = lastSent.get(sig) || 0;
  if (now - last < SAME_ERROR_GAP_MS) return;          // та же ошибка недавно уже уходила
  if (sentThisHour >= MAX_PER_HOUR) return;            // шторм — остальное попадёт в сводку
  lastSent.set(sig, now); sentThisHour++;

  const mark = level === "fatal" ? "🔴" : level === "error" ? "🟠" : "🟡";
  const subject = `${mark} ${appName}: ${title}`.slice(0, 200);
  const text = `Время: ${at}\nСборка: ${process.env.RAILWAY_GIT_COMMIT_SHA ? process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7) : "—"}\n` +
               (counts[sig] > 1 ? `Повтор: ${counts[sig]}-й раз за сутки\n` : "") + "\n" + det;
  deliver(subject, text).catch(() => {});
}

/* Перехват console.error: всё, что сервер уже пишет как ошибку, уходит в уведомления. */
function hookConsole() {
  const orig = console.error.bind(console);
  console.error = (...args) => {
    orig(...args);
    try {
      const title = args.map(a => (a instanceof Error ? a.message : typeof a === "string" ? a : "")).join(" ").trim().slice(0, 120) || "Ошибка";
      report("error", title, args.map(fmt).join(" "));
    } catch (e) { /* мониторинг не должен ронять сервер */ }
  };
}

function hookProcess() {
  process.on("unhandledRejection", (reason) => {
    report("error", "Необработанный промис: " + (reason && reason.message ? reason.message : String(reason)).slice(0, 100), reason);
  });
  process.on("uncaughtException", (err) => {
    process.stderr.write("uncaughtException: " + (err.stack || err) + "\n");
    report("fatal", "Сервер упал: " + (err.message || String(err)).slice(0, 100), err);
    // даём уведомлению уйти и выходим — Railway перезапустит процесс
    setTimeout(() => process.exit(1), 1500);
  });
}

/* Ежесуточная сводка. Отправляется даже когда ошибок не было — это
   заодно подтверждает, что сервер жив. */
async function sendDigest(extra) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const lines = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 15)
    .map(([sig, n]) => `${n} × ${sig.split("|")[1]}`);
  const text = (total ? `Ошибок за сутки: ${total}\n` + lines.join("\n") : "Ошибок за сутки не было.") +
               (extra ? "\n\n" + extra : "");
  counts = {};
  await deliver(`📋 ${appName}: сводка за сутки`, text);
}

/* Сообщение о запуске: если приходит без вашего деплоя — сервер перезапускался. */
function announceStart(info) {
  deliver(`🟢 ${appName}: сервер запущен`, info || "").catch(() => {});
}

function init({ mailer: m, name } = {}) {
  mailer = m || null;
  if (name) appName = name;
  hookConsole();
  hookProcess();
}

function snapshot() {
  const dayAgo = Date.now() - 86400000;
  return {
    configured: isConfigured(),
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    email: Boolean(mailer && mailer.isConfigured() && (process.env.ALERT_EMAIL || process.env.SUPPORT_EMAIL)),
    last24h: recent.filter(r => Date.parse(r.at) > dayAgo).length,
    recent: recent.slice(-10).reverse()
  };
}

module.exports = { init, report, sendDigest, announceStart, snapshot, isConfigured, deliver };
