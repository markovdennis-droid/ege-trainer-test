/* ============================================================
   Резервное копирование данных тренажёра.

   Данных немного (коды доступа, прогресс учеников, обработанные
   платежи), поэтому копия — это один сжатый JSON. Три способа:
     1. GET  /api/admin/backup        — скачать копию (админ-ключ);
     2. POST /api/admin/backup/send   — прислать копию письмом сейчас;
     3. автоматически раз в сутки письмом на BACKUP_EMAIL
        (по умолчанию SUPPORT_EMAIL), если настроен SMTP.
   Восстановление: node scripts/restore-backup.js файл.json.gz

   Это второй слой. Первый — штатные снимки Railway: в сервисе
   Postgres вкладка Backups → включить Daily (и, по желанию, PITR).
   ============================================================ */
const zlib = require("zlib");

const BACKUP_HOUR_UTC = Number(process.env.BACKUP_HOUR_UTC ?? 3);   // 03:00 UTC = 06:00 МСК
let last = { at: null, ok: null, bytes: 0, error: null, mailed: false };

/* Письмо с вложением больше этого размера почта, скорее всего, не примет
   (у Gmail предел 25 МБ, а вложение при пересылке раздувается на треть).
   Копию крупнее письмом не шлём — см. sendByMail. */
const MAIL_MAX_MB = Number(process.env.BACKUP_MAIL_MAX_MB);
const MAIL_MAX_BYTES = (MAIL_MAX_MB > 0 ? MAIL_MAX_MB : 15) * 1024 * 1024;

/* withWorks — класть ли в копию незавершённые билеты учеников. Они
   тяжёлые; если их слишком много, хранилище само откажется их отдавать
   (works: null), и это будет видно в meta.works. */
async function makeDump(store, build, { withWorks = true } = {}) {
  const data = await store.exportAll();
  let works = null, worksNote = "не включены";
  if (withWorks && store.exportWorks) {
    const w = await store.exportWorks();
    if (w.skipped) worksNote = "пропущены: слишком большой объём (" + Math.round(w.bytes / 1048576) + " МБ)";
    else { works = w.works; worksNote = "включены: " + w.count; }
  }
  return {
    meta: {
      app: "ege-trainer",
      build,
      storage: store.kind,
      at: new Date().toISOString(),
      counts: { codes: data.codes.length, progress: data.progress.length, payments: data.payments.length,
                works: works ? works.length : 0 },
      works: worksNote
    },
    ...data,
    ...(works ? { works } : {})
  };
}

async function dumpBuffer(store, build, opts) {
  const dump = await makeDump(store, build, opts);
  const raw = Buffer.from(JSON.stringify(dump));
  return { dump, gz: zlib.gzipSync(raw, { level: 9 }), raw };
}

function fileName(at) {
  return "ege-trainer-backup-" + at.replace(/[:.]/g, "-").slice(0, 19) + ".json.gz";
}

async function sendByMail(store, mailer, build) {
  const to = process.env.BACKUP_EMAIL || process.env.SUPPORT_EMAIL;
  if (!mailer.isConfigured() || !to) {
    last = { at: new Date().toISOString(), ok: false, bytes: 0, error: "SMTP или BACKUP_EMAIL не настроены", mailed: false };
    return last;
  }
  try {
    /* Сначала полная копия. Не влезает в письмо — пробуем без
       незавершённых билетов: коды, прогресс и деньги важнее черновиков.
       Не влезает и так — письмо без вложения было бы обманом («копия
       отправлена»), поэтому честно сообщаем, что копии сегодня нет. */
    let { dump, gz } = await dumpBuffer(store, build, { withWorks: true });
    if (gz.length > MAIL_MAX_BYTES) {
      ({ dump, gz } = await dumpBuffer(store, build, { withWorks: false }));
      dump.meta.works = "не включены: полная копия не помещается в письмо";
    }
    if (gz.length > MAIL_MAX_BYTES) {
      const mb = (gz.length / 1048576).toFixed(1);
      last = { at: dump.meta.at, ok: false, bytes: gz.length, mailed: false,
               error: "копия " + mb + " МБ не помещается в письмо — скачайте её вручную: GET /api/admin/backup, " +
                      "и включите ежедневные копии базы в панели хостинга" };
      console.error("Резервная копия НЕ отправлена: " + last.error);
      return last;
    }
    const c = dump.meta.counts;
    const ok = await mailer.sendMail({
      to,
      subject: `Резервная копия тренажёра ЕГЭ — ${dump.meta.at.slice(0, 10)} (кодов: ${c.codes}, прогресс: ${c.progress})`,
      text: `Автоматическая резервная копия базы тренажёра.\n\nСоздана: ${dump.meta.at}\nХранилище: ${dump.meta.storage}\nКодов доступа: ${c.codes}\nЗаписей прогресса: ${c.progress}\nОбработанных платежей: ${c.payments}\nНезавершённые билеты: ${dump.meta.works}\n\n` +
            `Восстановление: положить файл рядом с проектом и выполнить\n  node scripts/restore-backup.js ${fileName(dump.meta.at)}\n` +
            `(нужна переменная DATABASE_URL той базы, куда восстанавливаем).\n\nХраните письма с копиями: это ваша страховка на случай потери базы.`,
      attachments: [{ filename: fileName(dump.meta.at), content: gz, contentType: "application/gzip" }]
    });
    last = { at: dump.meta.at, ok, bytes: gz.length, error: ok ? null : "письмо не отправлено", mailed: ok };
  } catch (e) {
    last = { at: new Date().toISOString(), ok: false, bytes: 0, error: String(e.message || e), mailed: false };
    console.error("Резервная копия не создана:", e.message);
  }
  return last;
}

/* Планировщик: следующий запуск — ближайшие BACKUP_HOUR_UTC:00, потом каждые 24 ч. */
function schedule(store, mailer, build, onRun) {
  const msUntil = () => {
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), BACKUP_HOUR_UTC, 0, 0));
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
    return next - now;
  };
  const run = async () => {
    const r = await sendByMail(store, mailer, build);
    console.log("Резервная копия:", r.ok ? `отправлена (${r.bytes} байт)` : "НЕ отправлена — " + r.error);
    if (onRun) { try { await onRun(r); } catch (e) { /* сводка необязательна */ } }
    setTimeout(run, 24 * 3600 * 1000).unref();
  };
  const t = setTimeout(run, msUntil());
  if (t.unref) t.unref();
  return t;
}

function status() { return { ...last, dailyAtUtc: BACKUP_HOUR_UTC + ":00", target: process.env.BACKUP_EMAIL || process.env.SUPPORT_EMAIL || null }; }

module.exports = { makeDump, dumpBuffer, sendByMail, schedule, status, fileName };
