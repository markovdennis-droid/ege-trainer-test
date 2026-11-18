#!/usr/bin/env node
/* ============================================================
   Проверка подсчёта балла за задание 24 (сложный план).

   Виртуальный учитель балл не ставит: он размечает план (какие пункты
   раскрывают тему, сколько подпунктов, есть ли ошибки), а балл по этой
   разметке считает scoring.js. Здесь — готовые разметки типовых планов
   и балл, который программа за них ставит. Модель и банк не нужны.

   Запуск:
     node scripts/check-24.js
     SCORE24_UNDERFILLED=essential node scripts/check-24.js   другое правило

   Каждая строка: что за план → сколько поставила программа и почему.
   Колонка «ожидаю» — то, что следует из критерия в банке; методист
   может с ней не согласиться — тогда это и есть предмет решения.
   ============================================================ */
const path = require("path");
const scoring = require(path.join(__dirname, "..", "scoring.js"));

/* Задание P24-06 «Социальные нормы и социальный контроль» берём ИЗ БАНКА:
   так проверяется настоящая настройка задания (направления темы и
   исключение «двух подпунктов достаточно»), а не её копия в тесте.
   Если банка рядом нет — встроенная копия той же настройки. */
const fs = require("fs");
const BANK = path.join(__dirname, "..", "data", "bank.json");
let task = null;
if (fs.existsSync(BANK)) {
  const bank = JSON.parse(fs.readFileSync(BANK, "utf8"));
  for (const s of Object.keys(bank.PART2 || {})) for (const t of bank.PART2[s]) if (t.id === "P24-06") task = t;
}
const FROM_BANK = !!task;
if (!task) task = {
  id: "P24-06", n: 24, points: 4,
  text: "Составьте сложный план по теме «Социальные нормы и социальный контроль».",
  criteria: ["Один из вариантов плана.", "Критерий 24.1 (до 3 баллов).", "Критерий 24.2 (1 балл)."],
  scale: "Максимум 4 балла.",
  rubric: { kind: "plan", requiredEssential: 3,
    essentialCandidates: ["Виды социальных норм", "Функции социальных норм", "Основные элементы социального контроля",
                          "Виды санкций", "Отклоняющееся поведение и его виды", "Формы социального контроля"],
    twoSubpointCandidates: ["Основные элементы социального контроля", "Формы социального контроля"] }
};
/* Коды направлений: c1 виды норм, c2 функции норм, c3 ОСНОВНЫЕ ЭЛЕМЕНТЫ
   контроля, c4 виды санкций, c5 отклоняющееся поведение, c6 ФОРМЫ контроля.
   Для c3 и c6 два подпункта — полная детализация. */
const code = name => "c" + (task.rubric.essentialCandidates.indexOf(name) + 1);
const ELEM = code("Основные элементы социального контроля");
const FORM = code("Формы социального контроля");

/* Пункт плана в той разметке, которую возвращает модель. */
const pt = (id, cand, n, extra = {}) => Object.assign({
  id, text: "Пункт " + id, candidate_id: cand,
  reveals_topic: !!cand, has_subpoints: n > 0, subpoints_count: n,
  two_subpoints_only_possible: false, properly_detailed: n >= 3,
  underfilled: n > 0 && n < 3, content_error: false, reason: ""
}, extra);
const plan = (points, errors = []) => ({ is_plan_format: true, plan_points: points, content_errors: errors, summary: "" });

/* Как модель размечает пункт из двух подпунктов.
   twoOK      — подпункты верны и раскрывают классификацию, модель поставила
                флаг «двух достаточно» (так велит подсказка);
   twoOKnoFlag — содержание модель подтвердила (properly_detailed=true), но флаг
                забыла и отметила «мало по количеству»: тут работает исключение
                в подсчёте — третий подпункт не требуется;
   twoBad     — «моральные нормы; правовые нормы»: обе — про нормы, санкций нет.
                Ошибки в фактах нет, но пункт не раскрыт: properly_detailed=false;
   twoShort   — модель сняла properly_detailed и отметила underfilled, ошибок нет.
                По разметке не отличить «мало по количеству» от «не раскрыто», и
                подсчёт обязан поверить модели, а не засчитать пункт сам. */
const twoOK       = { two_subpoints_only_possible: true,  properly_detailed: true,  underfilled: false };
const twoOKnoFlag = { two_subpoints_only_possible: false, properly_detailed: true,  underfilled: true  };
const twoBad      = { two_subpoints_only_possible: true,  properly_detailed: false, underfilled: false,
                      reason: "Оба подпункта — разновидности норм; санкций нет, пункт раскрыт недостаточно" };
const twoShort    = { two_subpoints_only_possible: false, properly_detailed: false, underfilled: true,
                      reason: "Не указаны санкции, пункт раскрыт недостаточно" };

const cases = [
  /* ---------- решение от 06.11: «двух подпунктов достаточно» — только по количеству ---------- */
  ["РЕШЕНИЕ 1. Три раскрытых по 3 + «Основные элементы: нормы; санкции» → 4/4",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", ELEM, 2, twoOK)]), 4],
  ["РЕШЕНИЕ 1а. То же, модель подтвердила содержание, но не поставила флаг → 4/4 (третий не требуется)",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", ELEM, 2, twoOKnoFlag)]), 4],
  ["РЕШЕНИЕ 2. Три раскрытых по 3 + «Формы: внешний; внутренний контроль» → 4/4",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", FORM, 2, twoOK)]), 4],
  ["РЕШЕНИЕ 2а. «Элементы» и «Формы» по 2 верных — сами в тройке раскрывающих тему → 4/4",
    plan([pt("p1", "c1", 3), pt("p2", ELEM, 2, twoOKnoFlag), pt("p3", FORM, 2, twoOKnoFlag)]), 4],
  ["РЕШЕНИЕ 3. «Виды социальных норм» (нужно ≥3) указаны только два → снижение остаётся",
    plan([pt("p1", "c1", 2), pt("p2", "c2", 3), pt("p3", "c4", 3)]), 2],
  ["РЕШЕНИЕ 3а. Три по 3 + «Элементы» по 2 верных + «Функции норм» по 2 → снижение за функции остаётся",
    plan([pt("p1", "c1", 3), pt("p2", "c4", 3), pt("p3", "c5", 3), pt("p4", ELEM, 2, twoOK), pt("p5", "c2", 2)]), 2],

  /* ---------- отрицательные: исключение не оценивает содержание ---------- */
  ["НЕТ 1. «Элементы: моральные нормы; правовые нормы» в тройке → пункт не детализирован → 0",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", ELEM, 2, twoBad)]), 0],
  ["НЕТ 2. Модель: underfilled и properly_detailed=false, ошибок нет — подсчёт НЕ засчитывает сам → 0",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", ELEM, 2, twoShort)]), 0],
  ["НЕТ 3. «Моральные; правовые» лишним пунктом при трёх детализированных — балл держат три других, пункт не засчитан",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", ELEM, 2, twoBad)]), 4],
  ["НЕТ 4. «Элементы» только с одним подпунктом → недобор, снижение есть",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", ELEM, 1, twoShort)]), 2],
  ["НЕТ 5. «Элементы» по 2, но в подпункте ошибка → 24.2 = 0",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3),
          pt("p4", ELEM, 2, { ...twoShort, content_error: true })]), 3],

  /* ---------- прежние проверки: общее правило не изменилось ---------- */
  ["Три раскрывающих пункта, у каждого по 3 подпункта",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3)]), 4],
  ["Три раскрывающих по 3 + вводный пункт без подпунктов",
    plan([pt("p0", "", 0), pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3)]), 4],
  /* Лишний пункт не по теме с 2 подпунктами: исключение на него не
     распространяется — он не относится к двум классификациям. Зависит
     только от переключателя: «any» — снижает, «essential» — нет. */
  ["Три по 3 + лишний пункт НЕ по теме с 2 подпунктами",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", "", 2)]),
    process.env.SCORE24_UNDERFILLED === "essential" ? 4 : 2],
  ["Два раскрывающих по 3 + третий раскрывающий с 2 подпунктами",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 2)]), 2],
  ["Три по 3, но в формулировке ошибка",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3, { content_error: true })]), 3],
  ["Один раскрывающий по 3 + два раскрывающих по 2",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 2), pt("p3", "c4", 2)]), 2],
  ["Три раскрывающих пункта без подпунктов",
    plan([pt("p1", "c1", 0), pt("p2", "c2", 0), pt("p3", "c4", 0)]), 0],
  ["Только два раскрывающих пункта",
    plan([pt("p1", "c1", 3), pt("p2", "c2", 3)]), 0],
  ["Не план, а сплошной текст",
    { ...plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3)]), is_plan_format: false }, 0]
];

console.log("Задание P24-06: " + (FROM_BANK ? "из data/bank.json" : "встроенная копия (банка рядом нет)") +
  " | два подпункта достаточно: " + (task.rubric.twoSubpointCandidates || []).join(", "));
console.log("Правило недобора подпунктов: " +
  (process.env.SCORE24_UNDERFILLED === "essential"
    ? "«essential» — снижают только пункты, раскрывающие тему"
    : "«any» — снижает любой пункт с недобором (как в критерии банка)") + "\n");

let mismatch = 0;
for (const [name, out, expect] of cases) {
  const r = scoring.score(task, out);
  const why = (r.rows[0] && r.rows[0].comment || "").replace(/^.*?;\s*/, "");
  const mark = r.score === expect ? "  " : "≠ ";
  if (r.score !== expect) mismatch++;
  console.log(`${mark}${r.score} из 4 (ожидаю ${expect})  ${name}`);
  console.log(`      ${r.explain} ${why}`);
}
/* Что видит ученик в строке пункта.
   Верные «нормы; санкции» — засчитаны, «двух достаточно».
   «Моральные; правовые» — НЕ засчитаны, и замечание модели не спрятано. */
{
  const rowOf = (out, n) => scoring.score(task, out).rows.find(r => new RegExp("Пункт " + n).test(r.label));
  const good = rowOf(plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", ELEM, 2, twoOKnoFlag)]), 4);
  const ok1 = good && good.met === true && /двух достаточно/.test(good.comment);
  const bad = rowOf(plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", "c4", 3), pt("p4", ELEM, 2, twoBad)]), 4);
  const ok2 = bad && bad.met === false && /санкций нет/.test(bad.comment);
  const shrt = rowOf(plan([pt("p1", "c1", 3), pt("p2", "c2", 3), pt("p3", ELEM, 2, twoShort)]), 3);
  const ok3 = shrt && shrt.met === false && /Не указаны санкции/.test(shrt.comment);
  for (const [ok, name, row] of [[ok1, "«нормы; санкции» засчитан, «двух достаточно»", good],
                                  [ok2, "«моральные; правовые» не засчитан, замечание видно", bad],
                                  [ok3, "underfilled без ошибок — не засчитан, замечание видно", shrt]]) {
    if (!ok) mismatch++;
    console.log(`${ok ? "  " : "≠ "}${name}: «${row ? row.comment : "—"}»`);
  }
}

console.log("\n" + (mismatch
  ? `Расхождений с ожиданием: ${mismatch}. Строки с «≠» — то, что меняет выбранное правило.`
  : "Всё совпало с ожиданием."));
process.exit(mismatch ? 1 : 0);
