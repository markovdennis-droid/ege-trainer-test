/* ============================================================
   РЕЛЕ (посредник) для тренажёра ЕГЭ.

   Зачем: основной сайт работает на сервере в Москве, а оттуда
   недоступны api.anthropic.com (отказ по стране), SMTP (порты
   закрыты платформой) и api.telegram.org. Это реле живёт за
   границей (Railway), принимает запросы от московского сервера
   и выполняет их от своего имени.

   Запускается ВМЕСТО server.js — командой: node relay-server.js
   Сайтом не является: отдаёт только служебные роуты.

   Переменные окружения (на реле):
     ANTHROPIC_API_KEY  ключ Anthropic — он же пароль для /relay/anthropic
     TELEGRAM_BOT_TOKEN токен бота — он же пароль для /relay/telegram
     RELAY_SECRET       общий секрет для /relay/mail (придумать длинный)
     SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASS MAIL_FROM — почта
     PORT               задаёт платформа

   Роуты:
     GET  /relay/health                          проверка живости
     POST /relay/anthropic/v1/messages           → api.anthropic.com
     POST /relay/telegram/bot<TOKEN>/sendMessage → api.telegram.org
     POST /relay/mail                            → отправка письма по SMTP
============================================================ */

const express = require("express");

let nodemailer = null;
try { nodemailer = require("nodemailer"); } catch (e) { /* модуль не установлен */ }

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
/* Бэкапы базы уходят письмом вложением — поэтому лимит щедрый. */
app.use(express.json({ limit: "30mb" }));

const PORT = process.env.PORT || 3000;
const ANTHROPIC_URL = process.env.ANTHROPIC_UPSTREAM || "https://api.anthropic.com";
const TELEGRAM_URL = process.env.TELEGRAM_UPSTREAM || "https://api.telegram.org";
const TIMEOUT_MS = 90000;

function smtpConfigured() {
  return Boolean(nodemailer && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  const port = parseInt(process.env.SMTP_PORT, 10) || 465;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transporter;
}

/* Сравнение секретов без утечки времени: длина и побайтовое равенство. */
const crypto = require("crypto");
function sameSecret(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string" || !expected) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* ---------- проверка живости ---------- */
app.get("/relay/health", (req, res) => {
  res.json({
    ok: true,
    role: "relay",
    anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN),
    mail: smtpConfigured(),
    mailSecret: Boolean(process.env.RELAY_SECRET),
  });
});

/* ---------- Anthropic ----------
   Московский сервер зовёт этот адрес вместо api.anthropic.com
   (переменная AI_API_URL). Пароль — сам ключ: чужой его не знает. */
app.post("/relay/anthropic/v1/messages", async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ error: "ANTHROPIC_API_KEY не задан на реле" });
  if (!sameSecret(req.headers["x-api-key"], key)) return res.status(403).json({ error: "Нет доступа" });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(ANTHROPIC_URL + "/v1/messages", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": req.headers["anthropic-version"] || "2023-06-01",
      },
      body: JSON.stringify(req.body),
    });
    const text = await r.text();
    res.status(r.status).type(r.headers.get("content-type") || "application/json").send(text);
  } catch (e) {
    console.error("relay/anthropic:", e.message);
    res.status(502).json({ error: "Не удалось обратиться к Anthropic: " + e.message });
  } finally {
    clearTimeout(timer);
  }
});

/* ---------- Telegram ----------
   monitor.js зовёт <TG_API_URL>/bot<TOKEN>/sendMessage.
   Пароль — сам токен бота. */
app.post("/relay/telegram/bot:token/sendMessage", async (req, res) => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return res.status(503).json({ ok: false, description: "TELEGRAM_BOT_TOKEN не задан на реле" });
  if (!sameSecret(String(req.params.token || ""), token)) return res.status(403).json({ ok: false, description: "Нет доступа" });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(TELEGRAM_URL + "/bot" + token + "/sendMessage", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body),
    });
    const text = await r.text();
    res.status(r.status).type("application/json").send(text);
  } catch (e) {
    res.status(502).json({ ok: false, description: "Telegram недоступен: " + e.message });
  } finally {
    clearTimeout(timer);
  }
});

/* ---------- Почта ----------
   mailer.js на московском сервере шлёт сюда готовое письмо,
   реле отправляет его по SMTP. Вложения приходят в base64. */
app.post("/relay/mail", async (req, res) => {
  if (!sameSecret(req.headers["x-relay-secret"], process.env.RELAY_SECRET || "")) {
    return res.status(403).json({ ok: false, error: "Нет доступа" });
  }
  if (!smtpConfigured()) return res.status(503).json({ ok: false, error: "SMTP не настроен на реле" });

  const { to, subject, text, html, attachments } = req.body || {};
  if (!to || !subject) return res.status(400).json({ ok: false, error: "Нужны поля to и subject" });

  const from = process.env.MAIL_FROM || process.env.SMTP_USER;
  const files = Array.isArray(attachments)
    ? attachments.map(a => ({
        filename: a.filename,
        contentType: a.contentType,
        content: a.contentBase64 ? Buffer.from(a.contentBase64, "base64") : a.content,
      }))
    : undefined;

  try {
    await getTransporter().sendMail({
      from: '"Тренажёр ЕГЭ" <' + from + ">",
      to, subject, text, html,
      attachments: files,
    });
    res.json({ ok: true });
  } catch (e) {
    process.stderr.write("relay/mail: " + e.message + "\n");
    res.status(502).json({ ok: false, error: e.message });
  }
});

/* Всё остальное — не сайт. */
app.use((req, res) => res.status(404).type("text").send("relay"));

app.listen(PORT, () => {
  console.log("Реле запущено на порту " + PORT);
  console.log("Anthropic: " + (process.env.ANTHROPIC_API_KEY ? "ключ задан" : "КЛЮЧА НЕТ"));
  console.log("Telegram:  " + (process.env.TELEGRAM_BOT_TOKEN ? "токен задан" : "токена нет"));
  console.log("Почта:     " + (smtpConfigured() ? "настроена" : "НЕ НАСТРОЕНА"));
  console.log("RELAY_SECRET: " + (process.env.RELAY_SECRET ? "задан" : "НЕ ЗАДАН — /relay/mail работать не будет"));
});
