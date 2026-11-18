/* ============================================================
   Разовая утилита: выдать устойчивые идентификаторы всем заданиям
   банка. Нужна, чтобы тренажёр помнил, какие задания уже показывал,
   независимо от порядка в файле (индекс в массиве меняется при любой
   правке банка, а id — нет).

   Формат идентификаторов:
     • тематический банк  — сохраняем существующие (s1, s2, …);
     • банк по линиям     — L{линия}-{порядковый номер}: L1-01, L12-35;
     • часть 2 (21–25)    — P{номер задания}-{порядковый номер}: P21-01;
     • тексты (17–20)     — T-{порядковый номер}, задания внутри —
                            T-{номер текста}-{номер задания}: T-03-17.

   Запуск: node scripts/assign-ids.js
   Повторный запуск ничего не ломает: уже выданные id не меняются.
   ============================================================ */
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "bank.json");
const bank = JSON.parse(fs.readFileSync(FILE, "utf8"));
const pad = n => String(n).padStart(2, "0");
let added = 0;

for (const s of Object.keys(bank.BANK || {})) {
  const seen = new Set();
  (bank.BANK[s].questions || []).forEach((q, i) => {
    if (!q.id || seen.has(q.id)) { q.id = "B-" + pad(i + 1); added++; }
    seen.add(q.id);
  });
}
for (const s of Object.keys(bank.LINE_BANK || {})) {
  const counters = {};
  const seen = new Set();
  for (const q of bank.LINE_BANK[s]) {
    if (q.id && !seen.has(q.id)) { seen.add(q.id); continue; }
    let id;
    do {
      counters[q.line] = (counters[q.line] || 0) + 1;
      id = "L" + q.line + "-" + pad(counters[q.line]);
    } while (seen.has(id));
    q.id = id; seen.add(id); added++;
  }
}
for (const s of Object.keys(bank.PART2 || {})) {
  const counters = {};
  const seen = new Set();
  for (const q of bank.PART2[s]) {
    if (q.id && !seen.has(q.id)) { seen.add(q.id); continue; }
    let id;
    do {
      counters[q.n] = (counters[q.n] || 0) + 1;
      id = "P" + q.n + "-" + pad(counters[q.n]);
    } while (seen.has(id));
    q.id = id; seen.add(id); added++;
  }
}
for (const s of Object.keys(bank.READING || {})) {
  const seen = new Set();
  bank.READING[s].forEach((r, i) => {
    if (!r.id || seen.has(r.id)) { r.id = "T-" + pad(i + 1); added++; }
    seen.add(r.id);
    for (const t of r.tasks || []) {
      if (!t.id) { t.id = r.id + "-" + t.n; added++; }
    }
  });
}

fs.writeFileSync(FILE, JSON.stringify(bank, null, 1) + "\n");
console.log("Готово. Выдано новых идентификаторов: " + added);
