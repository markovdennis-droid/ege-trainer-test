/* ============================================================
   Интеграция с ЮKassa (yookassa.ru)
   Отвечает за две вещи:
     1. createPayment() — создать платёж и получить ссылку на оплату
     2. getPayment()    — проверить статус платежа НАПРЯМУЮ у ЮKassa
                          (не доверяем вебхуку на слово — защита от подделки)

   Ключи берутся из переменных окружения:
     YOOKASSA_SHOP_ID     — идентификатор магазина
     YOOKASSA_SECRET_KEY  — секретный ключ (live_… или test_…)
   ============================================================ */

const crypto = require("crypto");

const API = process.env.YOOKASSA_API_URL || "https://api.yookassa.ru/v3";

function creds() {
  const shopId = process.env.YOOKASSA_SHOP_ID;
  const secret = process.env.YOOKASSA_SECRET_KEY;
  if (!shopId || !secret) {
    throw new Error("YOOKASSA_SHOP_ID / YOOKASSA_SECRET_KEY не заданы");
  }
  return "Basic " + Buffer.from(shopId + ":" + secret).toString("base64");
}

function isConfigured() {
  return Boolean(process.env.YOOKASSA_SHOP_ID && process.env.YOOKASSA_SECRET_KEY);
}

/* Создать платёж.
   amount   — сумма в рублях (число)
   subjects — массив предметов, за которые платят (["history"] и т.п.)
   email    — почта покупателя (для чека и отправки кода)
   returnUrl — куда вернуть пользователя после оплаты
   Возвращает { id, confirmationUrl }. */
async function createPayment({ amount, subjects, email, returnUrl, description, metadata }) {
  const idempotenceKey = crypto.randomUUID();

  const body = {
    amount: { value: amount.toFixed(2), currency: "RUB" },
    capture: true,
    confirmation: { type: "redirect", return_url: returnUrl },
    description: description || "Доступ к тренажёру ЕГЭ",
    // metadata возвращается в вебхуке — по ней узнаём, что и кому выдать
    metadata: Object.assign({ subjects: (subjects || []).join(","), email: email || "" }, metadata || {}),
  };

  // Чек по 54-ФЗ: ЮKassa сформирует его сама, если в кабинете включена касса
  if (email) {
    body.receipt = {
      customer: { email },
      items: [{
        description: (description || "Доступ к тренажёру ЕГЭ").slice(0, 128),
        quantity: "1.00",
        amount: { value: amount.toFixed(2), currency: "RUB" },
        vat_code: 1,              // без НДС (для НПД/УСН)
        payment_mode: "full_payment",
        payment_subject: "service",
      }],
    };
  }

  const r = await fetch(API + "/payments", {
    method: "POST",
    headers: {
      "Authorization": creds(),
      "Idempotence-Key": idempotenceKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!r.ok) {
    const text = await r.text();
    throw new Error("ЮKassa createPayment " + r.status + ": " + text);
  }
  const data = await r.json();
  return {
    id: data.id,
    status: data.status,
    confirmationUrl: data.confirmation && data.confirmation.confirmation_url,
  };
}

/* Проверить платёж напрямую у ЮKassa по его id.
   Используется в вебхуке: доверяем не телу уведомления, а этому ответу. */
async function getPayment(id) {
  const r = await fetch(API + "/payments/" + encodeURIComponent(id), {
    headers: { "Authorization": creds() },
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error("ЮKassa getPayment " + r.status + ": " + text);
  }
  return r.json();
}

module.exports = { createPayment, getPayment, isConfigured };
