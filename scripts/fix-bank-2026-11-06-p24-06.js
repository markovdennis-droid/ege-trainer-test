#!/usr/bin/env node
/* ============================================================
   Правка задания P24-06 «Социальные нормы и социальный контроль»
   по решению от 06.11.2026.

   Запуск:  node scripts/fix-bank-2026-11-06-p24-06.js [--dry]

   Что меняется:
   1. В эталоне пункт «Социальный контроль и его элементы: нормы; санкции;
      самоконтроль» заменён на «Основные элементы социального контроля:
      а) социальные нормы; б) социальные санкции».
   2. Самоконтроль вынесен в отдельный пункт: «Формы социального контроля:
      а) внешний контроль; б) внутренний контроль (самоконтроль)».
      Следующие пункты эталона перенумерованы.
   3. Обе классификации добавлены в содержательные направления темы
      (rubric.essentialCandidates) и отмечены как допускающие два
      подпункта (rubric.twoSubpointCandidates): для них два корректных
      подпункта — достаточная детализация, третий не требуется.
   Общее правило о снижении за недостаточную детализацию не трогается:
   исключение действует только для этих двух классификаций.

   Как и остальные правки банка: задание меняется целиком или никак,
   исходные поля сверяются, при расхождении — разница и код выхода 1,
   повторный запуск ничего не меняет.
   После запуска:  node scripts/sim-groups.js --write
                   node scripts/check-24.js
   ============================================================ */
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "bank.json");
const DRY = process.argv.includes("--dry");
const J = v => JSON.stringify(v);

const bank = JSON.parse(fs.readFileSync(FILE, "utf8"));
let q = null;
for (const s of Object.keys(bank.PART2 || {})) for (const t of bank.PART2[s]) if (t.id === "P24-06") q = t;
if (!q) { console.log("Задания P24-06 нет в банке."); process.exit(1); }

const ELEMENTS = "Основные элементы социального контроля";
const FORMS = "Формы социального контроля";

/* Эталон: заменяем пункт 4, вставляем пункт 5, перенумеровываем 5 → 6 и 6 → 7.
   Остальные строки критериев (24.1, 24.2 и т. п.) не трогаются. */
const OLD_LINES = [
  "4. Социальный контроль и его элементы: а) социальные нормы; б) социальные санкции; в) самоконтроль.",
  "5. Виды санкций: а) формальные позитивные и негативные; б) неформальные позитивные и негативные.",
  "6. Отклоняющееся поведение и его виды."
];
const NEW_LINES = [
  "4. " + ELEMENTS + ": а) социальные нормы; б) социальные санкции.",
  "5. " + FORMS + ": а) внешний контроль; б) внутренний контроль (самоконтроль).",
  "6. Виды санкций: а) формальные позитивные и негативные; б) неформальные позитивные и негативные.",
  "7. Отклоняющееся поведение и его виды."
];
const OLD_CANDS = ["Виды социальных норм", "Функции социальных норм", "Социальный контроль и его элементы",
                   "Виды санкций", "Отклоняющееся поведение и его виды"];
/* Новый кандидат — в конец списка: коды прежних направлений (c1…c5)
   остаются теми же. */
const NEW_CANDS = ["Виды социальных норм", "Функции социальных норм", ELEMENTS,
                   "Виды санкций", "Отклоняющееся поведение и его виды", FORMS];

const at = q.criteria.indexOf(OLD_LINES[0]);
const already = q.criteria.includes(NEW_LINES[0]) && q.criteria.includes(NEW_LINES[1]) &&
                J((q.rubric || {}).essentialCandidates) === J(NEW_CANDS) &&
                J((q.rubric || {}).twoSubpointCandidates) === J([ELEMENTS, FORMS]);
if (already) { console.log("пропущено    P24-06 — уже исправлено\n\nПравок нет."); process.exit(0); }

const diff = [];
if (at < 0 || J(q.criteria.slice(at, at + 3)) !== J(OLD_LINES))
  diff.push(`эталон, пункты 4–6\n      ожидалось: ${J(OLD_LINES)}\n      в банке:   ${J(at < 0 ? q.criteria : q.criteria.slice(at, at + 3))}`);
if (J((q.rubric || {}).essentialCandidates) !== J(OLD_CANDS))
  diff.push(`rubric.essentialCandidates\n      ожидалось: ${J(OLD_CANDS)}\n      в банке:   ${J((q.rubric || {}).essentialCandidates)}`);
if (diff.length) {
  console.log("РАСХОЖДЕНИЯ — правка P24-06 НЕ внесена:\n    " + diff.join("\n    "));
  process.exit(1);
}

q.criteria.splice(at, 3, ...NEW_LINES);
q.rubric.essentialCandidates = NEW_CANDS;
q.rubric.twoSubpointCandidates = [ELEMENTS, FORMS];

console.log((DRY ? "поменяет     " : "исправлено   ") + "P24-06: эталон (пункт об элементах контроля, новый пункт о формах, нумерация)");
console.log((DRY ? "поменяет     " : "исправлено   ") + "P24-06: направления темы + исключение «два подпункта» для двух классификаций");
if (DRY) { console.log("\n--dry: файл не записан."); process.exit(0); }
fs.writeFileSync(FILE, JSON.stringify(bank, null, 1) + "\n", "utf8");
console.log("\nЗаписано в data/bank.json.");
console.log("Дальше: node scripts/sim-groups.js --write  и  node scripts/check-24.js");
