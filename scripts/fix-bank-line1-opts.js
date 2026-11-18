/* ============================================================
   Линия 1: перечень терминов переносится из текста задания в opts.
   Запуск: node scripts/fix-bank-line1-opts.js [--dry]  (идемпотентно)

   Зачем. Перечень вариантов хранился в банке двумя разными способами:
   у 499 заданий — отдельным списком opts, у 34 заданий линии 1 — прямо
   внутри текста. Из-за этого и появилась ошибка 28.09.2026: у восьми
   заданий перечень оказался сразу в обоих местах, показывались два списка
   с разной нумерацией, а ключ считался по второму. Пока представлений два,
   эта ошибка может вернуться. После переноса представление одно:
     text      — вводная фраза,
     opts      — пронумерованный перечень (единственный источник нумерации),
     postText  — инструкция «Найдите два термина…».
   Ключ при переносе не меняется: порядок пунктов сохраняется.
   ============================================================ */
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "bank.json");
const DRY = process.argv.includes("--dry");
const INLINE = /(1\)\s*[^;]+(?:;\s*\d+\)\s*[^;.]+)+\.?)/;
const stripNum = s => String(s).replace(/^\s*\d+\)\s*/, "").trim().replace(/\.$/, "");

const bank = JSON.parse(fs.readFileSync(FILE, "utf8"));
const all = [];
for (const s of Object.keys(bank.LINE_BANK || {})) for (const q of bank.LINE_BANK[s]) all.push(q);
for (const s of Object.keys(bank.BANK || {})) for (const q of (bank.BANK[s].questions || [])) all.push(q);

const log = [];
for (const q of all) {
  if (!q.text || q.opts || q.pairs) continue;
  const m = INLINE.exec(q.text);
  if (!m) continue;
  const items = m[1].split(";").map(stripNum).filter(Boolean);
  if (items.length < 3) { log.push(`! ${q.id}: перечень короче трёх пунктов — пропущен`); continue; }
  const before = q.text.slice(0, m.index).trim();
  const after = q.text.slice(m.index + m[1].length).trim();
  if (!before || !after) { log.push(`! ${q.id}: нет вводной или инструкции — правьте вручную`); continue; }
  /* ключ обязан остаться прежним: порядок пунктов не меняем */
  const maxDigit = Math.max(...String(q.answer).split("").map(Number));
  if (maxDigit > items.length) { log.push(`! ${q.id}: ключ ${q.answer} выходит за ${items.length} пунктов — пропущен`); continue; }
  q.text = before;
  q.opts = items.map((t, i) => `${i + 1}) ${t}`);
  q.postText = after;
  log.push(`~ ${q.id}: перечень (${items.length} пунктов) перенесён в opts, инструкция — в postText`);
}

if (!log.length) { console.log("Правок нет: перечни уже вынесены из текста."); process.exit(0); }
console.log(log.join("\n"));
console.log(`\nВсего правок: ${log.length}`);
if (DRY) { console.log("--dry: файл не записан."); process.exit(0); }
fs.writeFileSync(FILE, JSON.stringify(bank, null, 1) + "\n", "utf8");
console.log("data/bank.json перезаписан.");
