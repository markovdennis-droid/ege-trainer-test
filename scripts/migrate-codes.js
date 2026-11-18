#!/usr/bin/env node
/* ============================================================
   Перенос кодов из data/codes.json в PostgreSQL.

   Запуск (локально, с подключением к базе Railway):
     DATABASE_URL="postgresql://..." node scripts/migrate-codes.js

   Скрипт безопасен для повторного запуска: коды, которые уже есть
   в базе, пропускаются, счётчики активаций не сбрасываются.

   Флаг --dry-run — только показать, что будет сделано.
   ============================================================ */

const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const FILE = process.env.CODES_FILE || path.join(__dirname, "..", "data", "codes.json");

if (!process.env.DATABASE_URL) {
  console.error("Не задана переменная DATABASE_URL — переносить некуда.");
  console.error('Пример: DATABASE_URL="postgresql://..." node scripts/migrate-codes.js');
  process.exit(1);
}

let raw;
try {
  raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
} catch (e) {
  console.error("Не удалось прочитать " + FILE + ": " + e.message);
  process.exit(1);
}

const codes = Object.keys(raw);
if (!codes.length) {
  console.log("В файле нет кодов — переносить нечего.");
  process.exit(0);
}

const { createStore } = require("../store");
const store = createStore();

if (store.kind !== "postgres") {
  console.error("Хранилище определилось как " + store.kind + ", ожидался postgres.");
  process.exit(1);
}

(async () => {
  await store.init();

  let added = 0, skipped = 0;

  for (const code of codes) {
    const r = raw[code] || {};
    const exists = await store.getCode(code);

    if (exists) {
      console.log("· " + code + " — уже в базе, пропускаю");
      skipped++;
      continue;
    }

    console.log(
      (DRY ? "→ " : "+ ") + code +
      " [" + (r.subjects || []).join(", ") + "]" +
      " активаций: " + (r.activations || 0) + "/" + (r.maxActivations ?? "∞")
    );

    if (DRY) { added++; continue; }

    await store.createCode(code, {
      subjects: r.subjects || [],
      maxActivations: r.maxActivations ?? null,
      expires: r.expires || null,
      note: r.note || "перенесён из codes.json"
    });

    // Переносим уже израсходованные активации и дату последнего входа,
    // иначе покупатель получил бы лишние активации сверх оплаченных.
    if (r.activations || r.lastUsed || r.created) {
      await store.pool.query(
        `UPDATE access_codes
            SET activations = $2,
                last_used   = COALESCE($3::timestamptz, last_used),
                created     = COALESCE($4::timestamptz, created)
          WHERE code = $1`,
        [code, r.activations || 0, r.lastUsed || null, r.created || null]
      );
    }
    added++;
  }

  console.log(
    "\nГотово. " + (DRY ? "Будет добавлено" : "Добавлено") + ": " + added +
    ", пропущено: " + skipped + "."
  );
  if (DRY) console.log("Это был пробный прогон, база не изменилась.");

  await store.close();
})().catch(e => {
  console.error("Ошибка переноса:", e);
  process.exit(1);
});
