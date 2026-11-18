/* ============================================================
   Отправка письма с кодом доступа покупателю.

   Два способа отправки:

   1) Напрямую по SMTP (как раньше). Настройки:
        SMTP_HOST   например smtp.yandex.ru
        SMTP_PORT   обычно 465
        SMTP_USER   твой почтовый адрес (он же отправитель)
        SMTP_PASS   пароль приложения (НЕ обычный пароль от почты)
        MAIL_FROM   (необязательно) имя отправителя, по умолчанию SMTP_USER

   2) Через реле по HTTP — когда площадка закрывает исходящий SMTP
      (так на Timeweb App Platform: порты 25/465/587/2525 блокируются).
      Настройки:
        MAIL_RELAY_URL     адрес реле, например
                           https://ege-trainer-production.up.railway.app/relay/mail
        MAIL_RELAY_SECRET  тот же секрет, что RELAY_SECRET на реле
      Если заданы обе переменные — письма идут через реле, SMTP не
      используется и переменные SMTP_* на этом сервере не нужны.

   Если не настроено ни то ни другое, sendCode() не падает, а
   возвращает false — код всё равно покажется покупателю на экране.
============================================================ */

let nodemailer = null;
try { nodemailer = require("nodemailer"); } catch (e) { /* модуль не установлен */ }

const RELAY_URL = process.env.MAIL_RELAY_URL || "";
const RELAY_SECRET = process.env.MAIL_RELAY_SECRET || "";
/* Реле отвечает только после того, как письмо принял SMTP Яндекса, а
   подъём соединения с чужой площадки занимает иногда минуты. Оборвать
   ожидание нельзя: реле всё равно дошлёт письмо, а мы запишем в журнал
   «не отправлено» и скажем человеку неправду. Поэтому ждём долго —
   никто перед этим ожиданием не сидит, все письма уходят фоном. */
const RELAY_TIMEOUT_MS = Number(process.env.MAIL_RELAY_TIMEOUT_MS || 300000);

function relayConfigured() { return Boolean(RELAY_URL && RELAY_SECRET); }

function smtpConfigured() {
  return Boolean(
    nodemailer &&
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
}

function isConfigured() { return relayConfigured() || smtpConfigured(); }

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT, 10) || 465,
    secure: (parseInt(process.env.SMTP_PORT, 10) || 465) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transporter;
}

/* Вложения для реле едут в base64: Buffer через JSON не проходит. */
function packAttachments(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return undefined;
  return attachments.map(a => {
    const c = a.content;
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c == null ? "" : c), "utf8");
    return { filename: a.filename, contentType: a.contentType, contentBase64: buf.toString("base64") };
  });
}

/* Единая точка отправки: реле или SMTP. Возвращает true/false. */
async function deliver({ to, subject, text, html, attachments }) {
  if (relayConfigured()) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), RELAY_TIMEOUT_MS);
    try {
      const r = await fetch(RELAY_URL, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json", "x-relay-secret": RELAY_SECRET },
        body: JSON.stringify({ to, subject, text, html, attachments: packAttachments(attachments) }),
      });
      if (!r.ok) {
        const body = await r.text().catch(() => "");
        process.stderr.write("Реле почты вернуло " + r.status + ": " + body.slice(0, 200) + "\n");
        return false;
      }
      return true;
    } catch (e) {
      process.stderr.write("Реле почты недоступно: " + e.message + "\n");
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  if (!smtpConfigured()) return false;
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;
  try {
    await getTransporter().sendMail({
      from: '"Тренажёр ЕГЭ" <' + from + ">",
      to, subject, text, html, attachments,
    });
    return true;
  } catch (e) {
    // не console.error: иначе сбой почты уйдёт в мониторинг, который снова попробует почту
    process.stderr.write("Не удалось отправить письмо «" + subject + "»: " + e.message + "\n");
    return false;
  }
}

const SUBJECT_NAMES = { history: "История России", social: "Обществознание" };

/* Отправить код. Возвращает true при успехе, false если не удалось/не настроено. */
async function sendCode(email, code, subjects, link) {
  if (!isConfigured() || !email) return false;

  const list = (subjects || []).map(s => SUBJECT_NAMES[s] || s).join(", ");
  const support = process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";

  const text =
    "Спасибо за покупку доступа к тренажёру ЕГЭ.\n\n" +
    "Ваш код доступа: " + code + "\n" +
    "Открывает: " + list + "\n" +
    "Доступ действует 1 год с даты оплаты.\n\n" +
    (link ? "Ваша ссылка для входа:\n" + link + "\n\n" : "") +
    "СОХРАНИТЕ ЭТО ПИСЬМО — ссылка понадобится при каждом входе с нового устройства.\n\n" +
    "Как это работает\n" +
    (link
      ? "Перейдите по ссылке выше — тренажёр откроется сразу, вводить ничего не нужно.\n" +
        "Если ссылка не открывается, введите код вручную на сайте в поле\n" +
        "«Уже оплатили? Введите код доступа».\n"
      : "Введите код на сайте в поле «Уже оплатили? Введите код доступа».\n") +
    "Доступ действует на одном устройстве. Если вы войдёте с другого —\n" +
    "например, пересядете с компьютера на телефон, — прежнее устройство\n" +
    "отключится, и там понадобится ввести код заново. Ваши результаты при\n" +
    "этом сохраняются: они хранятся у нас и появятся на новом устройстве.\n\n" +
    "Ссылка и код предназначены для личного использования. Не пересылайте\n" +
    "письмо другим людям: одновременная работа под одним доступом невозможна.\n" +
    "Если ссылка попала к посторонним, напишите нам — выпустим новую, а прежняя\n" +
    "перестанет работать. Ваши результаты при этом сохранятся.\n\n" +
    "Если код не подошёл или возникли вопросы — напишите на " + support + ".\n\n" +
    "Удачной подготовки!";

  const html =
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">Доступ к тренажёру ЕГЭ</h2>' +
      "<p>Спасибо за покупку. Ваш код доступа:</p>" +
      '<p style="font-size:1.5rem;font-weight:bold;letter-spacing:2px;' +
      'background:#f5f3ee;padding:14px 18px;border-radius:8px;text-align:center">' +
      code + "</p>" +
      "<p>Открывает: <b>" + list + "</b><br>Доступ действует 1 год с даты оплаты.</p>" +
      (link
        ? '<p style="text-align:center;margin:22px 0"><a href="' + link + '" ' +
          'style="display:inline-block;background:#092556;color:#fff;text-decoration:none;' +
          'padding:14px 28px;border-radius:8px;font-size:1.05rem">Открыть тренажёр</a></p>' +
          '<p style="font-size:.85rem;color:#6b6b6b;word-break:break-all;text-align:center">' +
          link + "</p>"
        : "") +
      '<p style="background:#FFF7E0;border-left:3px solid #C9A227;padding:10px 14px;border-radius:0 6px 6px 0">' +
      "<b>Сохраните это письмо</b> — ссылка понадобится при каждом входе с нового устройства.</p>" +
      "<p><b>Как это работает.</b> " +
      (link ? "Перейдите по ссылке выше — тренажёр откроется сразу. Если ссылка не открывается, введите код вручную в поле «Уже оплатили? Введите код доступа». "
            : "Введите код на сайте в поле «Уже оплатили? Введите код доступа». ") +
      "Доступ действует на одном устройстве: если вы войдёте с другого — например, пересядете " +
      "с компьютера на телефон, — прежнее устройство отключится, и там понадобится ввести код заново. " +
      "Результаты при этом сохраняются: они хранятся у нас и появятся на новом устройстве.</p>" +
      "<p>Ссылка и код предназначены для личного использования. Не пересылайте письмо другим людям: " +
      "одновременная работа под одним доступом невозможна. Если ссылка попала к посторонним — " +
      "напишите нам, выпустим новую, а прежняя перестанет работать. Результаты при этом сохранятся.</p>" +
      '<p style="color:#6b6b6b">Если код не подошёл или возникли вопросы — напишите на ' +
      support + '.<br>Удачной подготовки!</p>' +
    "</div>";

  const ok = await deliver({ to: email, subject: "Ваш код доступа к тренажёру ЕГЭ", text, html });
  if (!ok) process.stderr.write("Не удалось отправить письмо с кодом покупателю " + email + "\n");
  return ok;
}

/* Письмо преподавателю с кодом от кабинета. Отдельно от sendCode:
   у преподавателя другой код, другой адрес входа и другой смысл —
   кабинет бесплатный, доступа к тренажёру он не даёт. */
async function sendTeacherCode(email, name, code, link, { again = false, rotated = false } = {}) {
  if (!isConfigured() || !email) return false;
  const support = process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";

  const lead = rotated
    ? "Вы выпустили новый код для кабинета преподавателя. Прежний код больше не работает."
    : again
      ? "Кабинет преподавателя на эту почту уже заведён — высылаем тот же код."
      : "Кабинет преподавателя готов.";

  const text =
    (name ? name + ", здравствуйте!\n\n" : "Здравствуйте!\n\n") +
    lead + "\n\n" +
    "Код для входа: " + code + "\n" +
    (link ? "Кабинет: " + link + "\n" : "") + "\n" +
    "СОХРАНИТЕ ЭТО ПИСЬМО — код понадобится при каждом входе.\n" +
    "Потеряете письмо — запросите его заново по этой же почте, код придёт тот же.\n" +
    "Если код попал к посторонним, выпустите новый прямо в кабинете: прежний\n" +
    "перестанет работать, а ученики и приглашения останутся при вас.\n\n" +
    "Что можно делать в кабинете\n" +
    "Приглашать учеников ссылкой, видеть их результаты и слабые темы,\n" +
    "назначать свою цену за проверку работ части 2.\n\n" +
    "Кабинет бесплатный. Доступ к самому тренажёру он не открывает —\n" +
    "ученики покупают его сами, и приглашение скидки не даёт.\n\n" +
    "Вопросы — пишите на " + support + ".";

  const html =
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">Кабинет преподавателя</h2>' +
      (name ? "<p>" + name + ", здравствуйте!</p>" : "<p>Здравствуйте!</p>") +
      "<p>" + lead + "</p>" +
      '<p style="font-size:1.35rem;font-weight:bold;letter-spacing:2px;' +
      'background:#f5f3ee;padding:14px 18px;border-radius:8px;text-align:center">' + code + "</p>" +
      (link
        ? '<p style="text-align:center;margin:22px 0"><a href="' + link + '" ' +
          'style="display:inline-block;background:#092556;color:#fff;text-decoration:none;' +
          'padding:14px 28px;border-radius:8px;font-size:1.05rem">Открыть кабинет</a></p>'
        : "") +
      '<p style="background:#FFF7E0;border-left:3px solid #C9A227;padding:10px 14px;border-radius:0 6px 6px 0">' +
      "<b>Сохраните это письмо</b> — код понадобится при каждом входе. Потеряете — " +
      "запросите заново по этой же почте, код придёт тот же.</p>" +
      "<p>Если код попал к посторонним, выпустите новый прямо в кабинете: прежний перестанет " +
      "работать, а ученики и приглашения останутся при вас.</p>" +
      "<p><b>Что можно делать.</b> Приглашать учеников ссылкой, видеть их результаты " +
      "и слабые темы, назначать свою цену за проверку работ части 2.</p>" +
      "<p>Кабинет бесплатный. Доступ к самому тренажёру он не открывает — ученики покупают " +
      "его сами, и приглашение скидки не даёт.</p>" +
      '<p style="color:#6b6b6b">Вопросы — пишите на ' + support + "</p>" +
    "</div>";

  const subject = rotated ? "Новый код кабинета преподавателя" : "Код кабинета преподавателя";
  const ok = await deliver({ to: email, subject, text, html });
  if (!ok) process.stderr.write("Не удалось отправить код кабинета преподавателю " + email + "\n");
  return ok;
}

/* ---------- заявка преподавателя ----------
   Три письма вокруг модерации: подтверждение заявителю, уведомление
   владельцу сайта и отказ. Письмо с кодом (sendTeacherCode выше)
   уходит только после «одобрено». */

/* Заявителю: заявка принята, ждите. Кода здесь нет намеренно. */
async function sendTeacherPending(email, name) {
  if (!isConfigured() || !email) return false;
  const support = process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";
  const text =
    (name ? name + ", здравствуйте!\n\n" : "Здравствуйте!\n\n") +
    "Заявка на кабинет преподавателя принята.\n\n" +
    "Мы проверяем каждого преподавателя вручную — так ученики видят\n" +
    "в списке только тех, кого действительно посмотрели. Обычно это\n" +
    "занимает день-два.\n\n" +
    "Когда заявку одобрят, код для входа придёт на эту почту.\n" +
    "Повторно отправлять заявку не нужно.\n\n" +
    "Вопросы — пишите на " + support + ".";
  const html =
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">Заявка принята</h2>' +
      (name ? "<p>" + name + ", здравствуйте!</p>" : "<p>Здравствуйте!</p>") +
      "<p>Мы проверяем каждого преподавателя вручную — так ученики видят в списке " +
      "только тех, кого действительно посмотрели. Обычно это занимает день-два.</p>" +
      "<p>Когда заявку одобрят, код для входа придёт на эту почту. " +
      "Повторно отправлять заявку не нужно.</p>" +
      '<p style="color:#6b6b6b">Вопросы — пишите на ' + support + "</p>" +
    "</div>";
  return deliver({ to: email, subject: "Заявка на кабинет преподавателя принята", text, html });
}

/* Владельцу сайта: пришла заявка, вот что человек о себе написал. */
async function sendTeacherRequest(to, t, link) {
  if (!isConfigured() || !to) return false;
  const lines = [
    "Новая заявка на кабинет преподавателя.",
    "",
    "Имя:   " + (t.name || "—"),
    "Почта: " + (t.email || "—"),
    "Стаж:  " + (t.years == null ? "—" : t.years + " лет"),
    "Ссылка: " + (t.proof || "—"),
    "",
    "О себе:",
    (t.about || "—"),
    "",
    link ? "Решить: " + link : ""
  ];
  const esc = s => String(s == null ? "" : s)
    .replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const html =
    '<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">Заявка преподавателя</h2>' +
      "<p><b>" + esc(t.name) + "</b><br>" + esc(t.email || "") + "<br>" +
      "Стаж: " + (t.years == null ? "—" : esc(t.years) + " лет") + "</p>" +
      (t.proof ? '<p>Подтверждение: <a href="' + esc(t.proof) + '">' + esc(t.proof) + "</a></p>" : "") +
      (t.about ? "<p>" + esc(t.about).replace(/\n/g, "<br>") + "</p>" : "") +
      (link ? '<p style="margin:22px 0"><a href="' + esc(link) + '" ' +
        'style="display:inline-block;background:#092556;color:#fff;text-decoration:none;' +
        'padding:12px 24px;border-radius:8px">Открыть заявки</a></p>' : "") +
    "</div>";
  return deliver({ to, subject: "Заявка преподавателя: " + (t.name || t.email || ""),
                   text: lines.join("\n"), html });
}

/* Отказ. Причину пишем, только если она указана: пустая строка здесь
   хуже молчания — человек гадает, что не так. */
async function sendTeacherRejected(email, name, reason) {
  if (!isConfigured() || !email) return false;
  const support = process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";
  const why = String(reason || "").trim();
  const text =
    (name ? name + ", здравствуйте!\n\n" : "Здравствуйте!\n\n") +
    "К сожалению, сейчас мы не можем открыть вам кабинет преподавателя.\n\n" +
    (why ? why + "\n\n" : "") +
    "Если считаете, что это ошибка, или появятся новые подтверждения стажа —\n" +
    "напишите на " + support + ", посмотрим ещё раз.";
  const html =
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">Заявка на кабинет преподавателя</h2>' +
      (name ? "<p>" + name + ", здравствуйте!</p>" : "<p>Здравствуйте!</p>") +
      "<p>К сожалению, сейчас мы не можем открыть вам кабинет преподавателя.</p>" +
      (why ? "<p>" + String(why).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]) + "</p>" : "") +
      "<p>Если считаете, что это ошибка, или появятся новые подтверждения стажа — " +
      "напишите на " + support + ", посмотрим ещё раз.</p>" +
    "</div>";
  return deliver({ to: email, subject: "Заявка на кабинет преподавателя", text, html });
}

/* Произвольное письмо (уведомления об ошибках, резервные копии).
   attachments — как у nodemailer: [{ filename, content, contentType }]. */
async function sendMail({ to, subject, text, html, attachments }) {
  if (!isConfigured() || !to) return false;
  return deliver({ to, subject, text, html, attachments });
}

/* ---------- пакет кодов ----------
   Уходит одним письмом тому, кто платил за группу. Коды списком, чтобы
   их можно было скопировать целиком и раздать: по одному из письма
   их выковыривать неудобно, а партия бывает и на шестьдесят человек. */
async function sendPackCodes(email, codes, site) {
  if (!isConfigured() || !email || !Array.isArray(codes) || !codes.length) return false;
  const support = process.env.SUPPORT_EMAIL || "trainingseller@yandex.ru";
  const base = String(site || "").replace(/\/$/, "");
  const n = codes.length;
  const word = n % 10 === 1 && n % 100 !== 11 ? "код"
             : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) ? "кода" : "кодов";

  const text =
    "Спасибо за покупку. Ниже " + n + " " + word + " доступа к тренажёру ЕГЭ\n" +
    "по обществознанию.\n\n" +
    "Доступ по каждому коду действует 1 год с даты оплаты.\n\n" +
    codes.join("\n") + "\n\n" +
    "Как раздать\n" +
    "Каждому ученику — один код. Он вводит его на сайте" +
    (base ? " " + base : "") + " в поле\n" +
    "«Уже оплатили? Введите код доступа». Тренажёр спросит имя — ученик\n" +
    "вписывает своё. Отдельной регистрации нет: код и есть вход.\n\n" +
    "Один код — один ученик. Число входов не ограничено, но работает\n" +
    "всегда только последнее устройство: если код окажется у двоих,\n" +
    "они будут выбивать друг друга.\n\n" +
    "СОХРАНИТЕ ЭТО ПИСЬМО — других копий кодов нет.\n\n" +
    "Вопросы — пишите на " + support + ".";

  const esc = v => String(v == null ? "" : v).replace(/[&<>]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;" })[c]);
  const html =
    '<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
      '<h2 style="color:#1E3A8A">' + n + " " + word + " доступа</h2>" +
      "<p>Спасибо за покупку. Доступ по каждому коду действует 1 год с даты оплаты.</p>" +
      '<pre style="font-family:ui-monospace,Menlo,monospace;font-size:14px;line-height:1.7;' +
        'background:#f5f3ee;padding:14px 18px;border-radius:8px;overflow-x:auto">' +
        esc(codes.join("\n")) + "</pre>" +
      "<p><b>Как раздать.</b> Каждому ученику — один код. Он вводит его " +
      (base ? 'на сайте <a href="' + esc(base) + '">' + esc(base.replace(/^https?:\/\//, "")) + "</a>" : "на сайте") +
      " в поле «Уже оплатили? Введите код доступа». Тренажёр спросит имя — ученик вписывает своё. " +
      "Отдельной регистрации нет: код и есть вход.</p>" +
      "<p>Один код — один ученик. Число входов не ограничено, но работает всегда только " +
      "последнее устройство: если код окажется у двоих, они будут выбивать друг друга.</p>" +
      '<p style="background:#FFF7E0;border-left:3px solid #C9A227;padding:10px 14px;border-radius:0 6px 6px 0">' +
      "<b>Сохраните это письмо</b> — других копий кодов нет.</p>" +
      '<p style="color:#6b6b6b">Вопросы — пишите на ' + support + "</p>" +
    "</div>";

  const ok = await deliver({ to: email, subject: n + " " + word + " доступа к тренажёру ЕГЭ", text, html });
  if (!ok) process.stderr.write("Не удалось отправить пакет кодов на " + email + "\n");
  return ok;
}

module.exports = {
  sendCode, sendPackCodes, sendTeacherCode,
  sendTeacherPending, sendTeacherRequest, sendTeacherRejected,
  sendMail, isConfigured
};
