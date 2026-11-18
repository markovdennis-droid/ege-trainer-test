#!/usr/bin/env node
/* ============================================================
   Проверка: попадают ли почти одинаковые задания в одну подборку.

   Повторяет то, что делает тренажёр в режиме «По блокам»: берёт все
   задания блока из обоих разделов банка (по линиям и тематические),
   перемешивает, набирает подборку и считает, сколько в ней пар из
   одной группы сходства — без защиты и с защитой.

   Нужны data/bank.json и data/sim-groups.json. Ничего не меняет.

   Запуск:
     node scripts/check-sim.js              по 50 подборок из 16 на блок
     node scripts/check-sim.js 200 20       200 подборок из 20 заданий
   ============================================================ */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const bank = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "bank.json"), "utf8"));
let groups = {};
try { groups = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "sim-groups.json"), "utf8")); }
catch (e) { console.error("Нет data/sim-groups.json — сначала: node scripts/sim-groups.js --write"); process.exit(1); }

const REPS = parseInt(process.argv[2], 10) || 50;
const SIZE = parseInt(process.argv[3], 10) || 16;

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
/* Та же логика, что dropSameGroup в public/app.js. */
function dropSameGroup(list, limit) {
  const used = new Set(), out = [], spare = [];
  for (const q of list) {
    if (out.length >= limit) break;
    const g = groups[q.id];
    if (g && used.has(g)) { spare.push(q); continue; }
    if (g) used.add(g);
    out.push(q);
  }
  let forced = 0;
  for (const q of spare) { if (out.length >= limit) break; out.push(q); forced++; }
  out.forced = forced;
  return out;
}
function dupPairs(list) {
  const seen = new Set(); let d = 0;
  for (const q of list) { const g = groups[q.id]; if (!g) continue; if (seen.has(g)) d++; else seen.add(g); }
  return d;
}

let totalBefore = 0, totalAfter = 0, totalShort = 0, totalForced = 0;
const rows = [];
for (const subject of Object.keys(bank.LINE_BANK || {})) {
  const all = [...((bank.BANK && bank.BANK[subject] && bank.BANK[subject].questions) || []),
               ...(bank.LINE_BANK[subject] || [])];
  const topics = [...new Set(all.map(q => q.topic))];
  for (const topic of topics) {
    const pool = all.filter(q => q.topic === topic && q.type !== "word");
    const n = Math.min(SIZE, pool.length);
    let before = 0, after = 0, short = 0, forced = 0;
    for (let r = 0; r < REPS; r++) {
      const sh = shuffle(pool.slice());
      before += dupPairs(sh.slice(0, n));
      const got = dropSameGroup(sh, n);
      after += dupPairs(got);
      forced += got.forced;
      if (got.length < n) short++;
    }
    rows.push({ topic, n: pool.length, before, after, short, forced });
    totalBefore += before; totalAfter += after; totalShort += short; totalForced += forced;
  }
}

console.log(`Подборок по ${SIZE} заданий, по ${REPS} на блок.\n`);
console.log("Блок".padEnd(24) + "Заданий".padStart(8) + "Было пар".padStart(10) + "Стало".padStart(7) + "Короче".padStart(8));
for (const r of rows) {
  console.log(r.topic.padEnd(24) + String(r.n).padStart(8) + String(r.before).padStart(10) +
              String(r.after).padStart(7) + String(r.short).padStart(8));
}
console.log("\nВсего: было " + totalBefore + " → стало " + totalAfter +
            " | подборок короче заказанной: " + totalShort +
            " | вынужденных повторов (материала не хватило): " + totalForced);
console.log("Числа немного меняются от запуска к запуску: подборки случайные.");
