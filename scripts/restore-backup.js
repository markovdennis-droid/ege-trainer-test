/* ============================================================
   Восстановление данных из резервной копии (.json.gz или .json).

   node scripts/restore-backup.js путь/к/файлу.json.gz            — добавить/обновить
   node scripts/restore-backup.js путь/к/файлу.json.gz --replace  — сначала очистить базу

   Куда восстанавливать, определяет DATABASE_URL (PostgreSQL);
   без неё — в файлы data/codes.json и data/progress.json.
   Без --replace существующие записи с теми же кодами перезаписываются,
   остальные остаются.
   ============================================================ */
const fs = require("fs");
const zlib = require("zlib");
const path = require("path");
const { createStore } = require(path.join(__dirname, "..", "store"));

(async () => {
  const file = process.argv[2];
  const replace = process.argv.includes("--replace");
  if (!file) { console.error("Укажите файл копии: node scripts/restore-backup.js backup.json.gz [--replace]"); process.exit(1); }
  let buf = fs.readFileSync(file);
  if (file.endsWith(".gz")) buf = zlib.gunzipSync(buf);
  const dump = JSON.parse(buf.toString("utf8"));
  if (!dump || !Array.isArray(dump.codes)) { console.error("Файл не похож на копию тренажёра"); process.exit(1); }
  console.log("Копия от", dump.meta && dump.meta.at, "| кодов:", dump.codes.length,
    "| прогресс:", (dump.progress || []).length, "| платежей:", (dump.payments || []).length);

  const store = createStore();
  await store.init();
  console.log("Хранилище:", store.kind, replace ? "(с очисткой)" : "(слияние)");
  const r = await store.importAll(dump, { replace });
  console.log("Готово. Восстановлено кодов:", r.codes, "| прогресс:", r.progress, "| платежей:", r.payments,
    "| незавершённых билетов:", r.works || 0);
  if (store.close) await store.close();
})().catch(e => { console.error("Восстановление не удалось:", e); process.exit(1); });
