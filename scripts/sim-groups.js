#!/usr/bin/env node
/* ============================================================
   Группы смыслового сходства заданий части 1.

   Зачем: в одной подборке попадались задания, которые отличаются
   только порядком вариантов — «почти одинаковые примеры функций
   искусства, менялись порядок и нумерация». Для закрепления это
   полезно, но в обычной тренировке съедает охват тем.

   Что делает: сравнивает задания одной линии между собой и
   объединяет близкие в группы. Сравниваются не слова вообще, а
   варианты ответа целиком: именно их повторение и создаёт
   ощущение «то же самое другими словами». Для заданий без списка
   сравнивается текст.

   Результат — data/sim-groups.json: { "L5-03": "g12", ... }.
   Банк не трогаем: его правят руками, а это пересчитывается.

   Запуск:
     node scripts/sim-groups.js             посмотреть, что получится
     node scripts/sim-groups.js --write     записать файл
     node scripts/sim-groups.js --порог 0.5 другой порог близости
   ============================================================ */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const BANK = path.join(ROOT, "data", "bank.json");
/* Сколько общих редких слов делает два задания одной подтемой. */
const RARE_SHARED = Number(process.env.RARE_SHARED || 3);
/* Какую долю редких слов меньшего задания должны составлять общие. */
const RARE_PART = Number(process.env.RARE_PART || 0.6);
/* «Редкое» — встречается не больше чем в этой доле заданий темы. */
const RARE_SHARE_OF_TOPIC = Number(process.env.RARE_SHARE || 0.04);
const OUT  = path.join(ROOT, "data", "sim-groups.json");
/* Ручные группы — для того, что поймал глазами человек, а текст не выдаёт:
   задания на одну подтему в совсем разных формулировках. Одна строка —
   одна группа: ["L2-08", "L3-06", "L2-26"]. */
const MANUAL = path.join(ROOT, "data", "sim-manual.json");

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const THRESHOLD = (() => {
  const i = args.findIndex(a => a === "--порог" || a === "--threshold");
  const v = i >= 0 ? parseFloat(args[i + 1]) : NaN;
  return (v > 0 && v < 1) ? v : 0.55;
})();

/* Нормализация: нас интересует смысл, а не падежи и знаки. Грубое
   усечение окончаний работает здесь лучше словаря: сравниваются
   короткие однородные формулировки, а не связный текст. */
const STOP = new Set(("и в во не на с со а то все она так его но да ты к у же вы за бы по " +
  "только ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если или " +
  "быть был была были есть это этот эта эти тот та те для при над под без про между также " +
  "который которая которые чего чему что как кто где куда").split(/\s+/));

function norm(s){
  return String(s == null ? "" : s)
    .toLowerCase().replace(/ё/g, "е")
    .replace(/^\s*\d+\s*[)\.]\s*/, "")      // «1) » в начале варианта
    .replace(/[^a-zа-я0-9\s-]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w))
    .map(w => w.length > 6 ? w.slice(0, w.length - 2) : w)   // грубое усечение окончания
    .sort().join(" ")
    .trim();
}
function words(s){ return new Set(norm(s).split(" ").filter(Boolean)); }

/* Отпечаток задания: множество нормализованных вариантов ответа.
   Для соответствий берём оба столбца, для заданий без списка — слова текста. */
function fingerprint(q){
  const parts = [];
  if (Array.isArray(q.opts)) parts.push(...q.opts);
  if (Array.isArray(q.pairs)) for (const col of q.pairs) parts.push(...col);
  if (q.text && /\d\s*\)/.test(String(q.text))) {
    for (const piece of String(q.text).split(/;|\n/)) if (/\d\s*\)/.test(piece)) parts.push(piece);
  }
  const set = new Set(parts.map(norm).filter(x => x.length > 3));
  /* Условие без списка вариантов: два задания с дословно одинаковым
     условием — это одно и то же задание с переставленными вариантами,
     каким бы ни было пересечение самих вариантов. */
  const stem = norm(String(q.text || "").replace(/\d\s*\)[^;\n]*/g, " "));
  /* Словарь задания целиком: условие, варианты, оба столбца соответствия.
     По нему ловим задания на одну узкую подтему в разных форматах:
     «суждения о массовой и элитарной культуре» и «соответствие примеров
     формам культуры» почти не совпадают дословно, зато держатся на одних
     и тех же редких словах. */
  const vocab = words([q.text || "", ...(q.opts || []),
                       ...(Array.isArray(q.pairs) ? q.pairs.flat() : [])].join(" "));
  return { opts: set, text: words((q.text || "") + " " + (q.label || "")), stem, vocab };
}

/* Близость: доля общих вариантов от меньшего набора. Так задание из
   шести вариантов и его укороченная версия из четырёх считаются
   похожими, а пересечение «два одинаковых слова» — нет. */
function overlap(a, b){
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const x of a) if (b.has(x)) hit++;
  return hit / Math.min(a.size, b.size);
}

const bank = JSON.parse(fs.readFileSync(BANK, "utf8"));
const groups = {};        // id задания → имя группы
let gcount = 0, pairsFound = 0;
const examples = [];

/* Подборка «По блокам» тянет задания из двух разделов банка сразу:
   задания по линиям (LINE_BANK) и тематические (BANK.<предмет>.questions).
   Дубль может сидеть и между ними, поэтому сравниваем всё вместе. */
const subjects = new Set([...Object.keys(bank.LINE_BANK || {}), ...Object.keys(bank.BANK || {})]);
for (const subject of subjects) {
  const tasks = [...(bank.LINE_BANK[subject] || []),
                 ...((bank.BANK && bank.BANK[subject] && bank.BANK[subject].questions) || [])]
    .filter(q => q && q.id);
  /* Сравниваем внутри темы, а не внутри линии. Преподаватель поймал
     дубль между заданиями 9 и 14 — это разные линии, но один блок
     «Духовная культура», и в тематическую подборку они попадают
     вместе. Внутри линии сравнение тоже выходит: одна линия всегда
     лежит в одной теме. */
  const byTopic = {};
  for (const q of tasks) (byTopic[q.topic || "—"] = byTopic[q.topic || "—"] || []).push(q);

  for (const topic of Object.keys(byTopic)) {
    const list = byTopic[topic];
    const fp = list.map(fingerprint);
    const seen = list.map(() => null);

    /* Редкое слово — то, что встречается не больше чем в RARE_MAX
       заданиях темы. «Культура» есть почти везде и ничего не значит,
       «элитарная» — в трёх, и это уже подтема. */
    const df = {};
    for (const f of fp) for (const w of f.vocab) df[w] = (df[w] || 0) + 1;
    const RARE_MAX = Math.max(3, Math.round(list.length * RARE_SHARE_OF_TOPIC));
    const rare = f => new Set([...f.vocab].filter(w => df[w] >= 2 && df[w] <= RARE_MAX));
    const rareSets = fp.map(rare);

    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const byOpts = overlap(fp[i].opts, fp[j].opts);
        const byText = overlap(fp[i].text, fp[j].text);
        const sameStem = fp[i].stem.length > 25 && fp[i].stem === fp[j].stem;
        let rareHit = 0;
        for (const w of rareSets[i]) if (rareSets[j].has(w)) rareHit++;
        /* Мало совпасть редкими словами — они должны быть основой обоих
           заданий, а не случайной парой слов в длинном условии. */
        const smaller = Math.min(rareSets[i].size, rareSets[j].size) || 1;
        const sameSubtopic = rareHit >= RARE_SHARED && rareHit / smaller >= RARE_PART;
        const close = sameStem || sameSubtopic || byOpts >= THRESHOLD ||
                      (fp[i].opts.size === 0 && byText >= 0.75);
        if (!close) continue;
        pairsFound++;
        const g = seen[i] || seen[j] || ("g" + (++gcount));
        seen[i] = seen[j] = g;
        if (examples.length < 8) {
          const where = q => q.line ? "линия " + q.line : "тематическое";
          examples.push(`${topic}: ${list[i].id} (${where(list[i])}) ≈ ${list[j].id} (${where(list[j])}) — ${Math.round(byOpts * 100)}%`);
        }
      }
    }
    /* Группа из одного задания смысла не имеет — записываем только пары и больше. */
    const used = {};
    seen.forEach(g => { if (g) used[g] = (used[g] || 0) + 1; });
    seen.forEach((g, i) => { if (g && used[g] > 1) groups[list[i].id] = g; });
  }
}

/* Ручные группы поверх найденных. Если кто-то из группы уже состоит в
   найденной — вливаем всех туда, чтобы не разрезать одну подтему на две. */
let manualCount = 0;
try {
  const manual = JSON.parse(fs.readFileSync(MANUAL, "utf8"));
  const known = new Set();
  for (const subject of Object.keys(bank.LINE_BANK || {}))
    for (const q of bank.LINE_BANK[subject]) known.add(q.id);
  for (const subject of Object.keys(bank.BANK || {}))
    for (const q of ((bank.BANK[subject] || {}).questions || [])) known.add(q.id);
  manual.forEach((ids, k) => {
    if (!Array.isArray(ids)) return;
    const real = ids.filter(id => known.has(id));
    const missing = ids.filter(id => !known.has(id));
    if (missing.length) console.log("Ручная группа " + (k + 1) + ": нет в банке — " + missing.join(", "));
    if (real.length < 2) return;
    const existing = real.map(id => groups[id]).find(Boolean);
    const g = existing || ("m" + (k + 1));
    /* Всех, кто уже был в той найденной группе, тоже держим вместе. */
    for (const id of real) {
      const old = groups[id];
      if (old && old !== g) for (const [x, gg] of Object.entries(groups)) if (gg === old) groups[x] = g;
      groups[id] = g;
    }
    manualCount++;
  });
} catch (e) { /* файла нет — значит, ручных групп нет */ }

const sizes = {};
for (const g of Object.values(groups)) sizes[g] = (sizes[g] || 0) + 1;
const bySize = Object.values(sizes).sort((a, b) => b - a);

console.log("Порог близости: " + Math.round(THRESHOLD * 100) + "%");
console.log("Похожих пар найдено: " + pairsFound);
console.log("Групп: " + Object.keys(sizes).length + " | заданий в группах: " + Object.keys(groups).length);
console.log("Самая большая группа: " + (bySize[0] || 0) + " заданий");
if (manualCount) console.log("Ручных групп добавлено: " + manualCount + " (data/sim-manual.json)");
if (examples.length) console.log("\nПримеры:\n  " + examples.join("\n  "));

if (WRITE) {
  fs.writeFileSync(OUT, JSON.stringify(groups, null, 1));
  console.log("\nЗаписано: " + OUT);
} else {
  console.log("\nФайл не записан. Чтобы записать: node scripts/sim-groups.js --write");
}
