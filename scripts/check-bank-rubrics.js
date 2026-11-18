/* ============================================================
   Сверка текста критериев в data/bank.json с серверными рубриками
   (scoring.js). Запускать после правок банка:
     node scripts/check-bank-rubrics.js
   Проверяет, что текст, который видят ученик и модель, говорит то же,
   что считает сервер. Выход с кодом 1, если найдены расхождения.
   ============================================================ */
const path = require("path");
const S = require(path.join(__dirname, "..", "scoring"));
const bank = require(path.join(__dirname, "..", "data", "bank.json"));
const strip = S.stripTags;
const problems = [];
const check = (cond, msg) => { if (!cond) problems.push(msg); };

for (const s of Object.keys(bank.PART2 || {})) {
  for (const t of bank.PART2[s]) {
    const rub = S.rubricFor(t);
    const scale = strip(t.scale).toLowerCase();
    const crit = (t.criteria || []).map(strip).join(" ");
    if (t.n === 24) {
      check(Boolean(t.rubric && t.rubric.kind === "plan"), `${t.id}: нет структурированной рубрики rubric.kind = "plan"`);
      const cands = (t.rubric && t.rubric.essentialCandidates) || [];
      /* Исключение «двух подпунктов достаточно» задаётся названиями направлений.
         Опечатка молча выключила бы его — поэтому каждое название обязано
         совпасть с одним из направлений темы. */
      for (const name of ((t.rubric && t.rubric.twoSubpointCandidates) || []))
        check(cands.includes(name), `${t.id}: twoSubpointCandidates «${name}» нет среди essentialCandidates`);
      check(cands.length >= rub.requiredEssential, `${t.id}: содержательных кандидатов ${cands.length}, нужно не меньше ${rub.requiredEssential}`);
      check(cands.every(c => String(c).trim().length > 3), `${t.id}: пустой или слишком короткий кандидат`);
      check(!cands.some(c => /^Понятие\b/i.test(String(c)) && !/[:(]/.test(String(c))), `${t.id}: формальный пункт «Понятие …» не должен быть кандидатом`);
      check(/не менее трёх/.test(strip(t.text)) && /детализированных в подпунктах/.test(strip(t.text)), `${t.id}: в условии старая формулировка про «два или более детализированы»`);
      check(/3 балла/.test(crit) && /2 балла/.test(crit) && /1 балл/.test(crit) && /0 баллов/.test(crit), `${t.id}: критерий 24.1 описан не по полной шкале`);
      check(/подпунктов недостаточно/.test(crit), `${t.id}: в критерии нет случая «подпунктов недостаточно» (2 балла)`);
      check(/только при 3 баллах/.test(crit), `${t.id}: критерий 24.2 не оговаривает зависимость от 24.1`);
      check(t.points === rub.criterion24_1.max + rub.criterion24_2.max, `${t.id}: баллы ${t.points} ≠ ${rub.criterion24_1.max + rub.criterion24_2.max}`);
    }
    if (t.n === 23) check(/сверх/.test(scale) && /ошибочн/.test(scale), `${t.id}: шкала не описывает правило для ошибочных сверх требуемых`);
    if (t.n === 25) {
      check(/сверх/.test(scale) && /ошибочн/.test(scale), `${t.id}: шкала 25.3 не описывает правило для ошибочных сверх требуемых`);
      check(t.points === rub.justification.full + rub.answer.max + rub.examples.max, `${t.id}: баллы ${t.points} ≠ сумме рубрики`);
    }
    if (["elements"].includes(rub.kind) && t.n !== 17) {
      check(S.splitCriteria(t).elements.length === t.points, `${t.id}: элементов ${S.splitCriteria(t).elements.length}, баллов ${t.points}`);
    }
  }
}
for (const s of Object.keys(bank.READING || {})) {
  for (const r of bank.READING[s]) for (const t of r.tasks || []) {
    const scale = strip(t.scale).toLowerCase();
    if (t.n === 19 || t.n === 20) check(/сверх/.test(scale) && /ошибочн/.test(scale), `${t.id}: шкала не описывает штраф за ошибочные сверх требуемых`);
    if (t.n === 17) check(S.splitCriteria(t).elements.length === 3, `${t.id}: у задания 17 должно быть 3 элемента`);
    if (t.n === 18) check(S.splitCriteria(t).elements.length === 2, `${t.id}: у задания 18 должно быть 2 элемента`);
  }
}
if (problems.length) { console.log("Расхождения банка и рубрик:\n  " + problems.join("\n  ")); process.exit(1); }
console.log("Банк согласован с рубриками scoring.js.");
