/* ============================================================
   Проверка части 1: целостность банка + тест перестановок.
   Запуск: node scripts/check-bank-part1.js

   Ловит ошибку, из-за которой 28.09.2026 задание линии 1 не
   засчитывало верный ответ: перечень вариантов лежал и в тексте
   задания, и в opts, перетасовка перенумеровала только opts.

   Что проверяется:
   1. Перечень вариантов задан ровно один раз (текст ИЛИ opts).
   2. Ключ не выходит за число вариантов, цифры не повторяются.
   3. Баллы по линиям совпадают с LOGIC.md (сумма части 1 = 28).
   4. Задания на соответствие: длина ключа = числу букв слева,
      цифры ключа не больше числа позиций справа.
   5. Перестановки: 200 прогонов shuffleTask() на каждое задание —
      ответ, верный по смыслу, обязан остаться верным, а показанный
      перечень обязан совпадать с тем, по которому считается ключ.
   Выход с кодом 1, если найдены расхождения.
   ============================================================ */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const bank = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "bank.json"), "utf8"));

/* ---- берём НАСТОЯЩИЙ код перетасовки из public/app.js ---- */
const appSrc = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
const from = appSrc.indexOf("/* ---------- перетасовка вариантов ответа ----------");
const to = appSrc.indexOf("/* ---------- тренировка по блокам / диаграммы ----------");
if (from < 0 || to < 0 || to < from) {
  console.error("Не найден блок перетасовки в public/app.js — проверьте комментарии-маркеры.");
  process.exit(1);
}
const shuffleSrc = appSrc.slice(from, to);
const sandbox = { console: { warn(){}, log(){}, error(){} } };
const factory = new Function("console", `
  function shuffle(a){ for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; }
  ${shuffleSrc}
  return { shuffleTask, stripNum, stripLet, INLINE_LIST_RE, explainRefs, withCheckedExplain,
           hasStatedAnswer, statedMatchesKey, LETTERS };
`);
const { shuffleTask, stripNum, stripLet, INLINE_LIST_RE, explainRefs, withCheckedExplain,
        hasStatedAnswer, statedMatchesKey, LETTERS } = factory(sandbox.console);

const problems = [];
const bad = (id, msg) => problems.push(`${id}: ${msg}`);

/* ---- LOGIC.md, п. 2 ---- */
const POINTS_BY_LINE = { 1:1, 2:2, 3:1, 4:2, 5:2, 6:2, 7:2, 8:2, 9:1, 10:2, 11:2, 12:1, 13:2, 14:2, 15:2, 16:2 };
const PART1_MAX = Object.values(POINTS_BY_LINE).reduce((a, b) => a + b, 0);

const lineQs = [];
for (const s of Object.keys(bank.LINE_BANK || {})) for (const q of bank.LINE_BANK[s]) lineQs.push(q);
const themeQs = [];
for (const s of Object.keys(bank.BANK || {})) for (const q of (bank.BANK[s].questions || [])) themeQs.push(q);

/* ---- 1–4: статические проверки ---- */
for (const q of lineQs.concat(themeQs)) {
  const id = q.id || "(без id)";
  const inlineList = q.text && INLINE_LIST_RE.exec(q.text);

  /* Единое представление: перечень вариантов живёт только в opts (или в pairs
     у соответствий) и нигде больше. Пока представлений два, легко получить
     два списка с разной нумерацией — та самая ошибка от 28.09.2026. */
  if (q.opts && inlineList) bad(id, "перечень вариантов задан дважды — и в тексте, и в opts");
  if (q.pairs && inlineList) bad(id, "перечень вариантов задан и в тексте, и в pairs");
  if (inlineList && !q.opts && !q.pairs) bad(id, "перечень вариантов внутри текста задания — перенесите его в opts (scripts/fix-bank-line1-opts.js)");
  if (q.type === "multi" && !q.opts && !inlineList && !q.chart && !q.table) {
    bad(id, "задание multi без перечня вариантов");
  }

  const ans = String(q.answer || "");
  if (q.type === "multi") {
    if (!/^\d+$/.test(ans)) bad(id, `ключ «${ans}» — не набор цифр`);
    if (new Set(ans.split("")).size !== ans.length) bad(id, `ключ «${ans}» содержит повтор цифры`);
    const n = q.opts ? q.opts.length : (inlineList ? inlineList[1].split(";").filter(x => x.trim()).length : 0);
    if (n && ans.split("").some(c => +c < 1 || +c > n)) bad(id, `ключ «${ans}» выходит за ${n} вариантов`);
  }
  if (q.type === "seq" && q.pairs) {
    const left = q.pairs[0].length, right = q.pairs[1].length;
    if (ans.length !== left) bad(id, `ключ «${ans}» длиной ${ans.length}, а слева ${left} позиций`);
    if (ans.split("").some(c => +c < 1 || +c > right)) bad(id, `ключ «${ans}» выходит за ${right} позиций справа`);
  }
  /* однозначность: одинаковых вариантов внутри задания быть не должно */
  const lists = [];
  if (q.opts) lists.push(["opts", q.opts]);
  if (q.pairs) { lists.push(["левый столбец", q.pairs[0]]); lists.push(["правый столбец", q.pairs[1]]); }
  if (inlineList) lists.push(["перечень в тексте", inlineList[1].split(";").filter(x => x.trim())]);
  for (const [name, list] of lists) {
    const seen = new Set();
    for (const raw of list) {
      const v = stripLet(stripNum(String(raw))).toLowerCase().replace(/[\s.]+$/, "");
      if (!v) continue;
      if (seen.has(v)) bad(id, `${name}: вариант «${v.slice(0, 50)}» повторяется`);
      seen.add(v);
    }
  }

  if (q.line && POINTS_BY_LINE[q.line] && q.points !== POINTS_BY_LINE[q.line]) {
    bad(id, `линия ${q.line}: баллов ${q.points}, по LOGIC.md ${POINTS_BY_LINE[q.line]}`);
  }
}

/* диаграммы: легенда, значения и число утверждений должны описывать одну картинку */
let chartsChecked = 0;
for (const q of lineQs.concat(themeQs)) {
  if (!q.chart) continue;
  const id = q.id || "(без id)";
  const c = q.chart;
  chartsChecked++;
  if (!Array.isArray(c.groups) || !c.groups.length) { bad(id, "у диаграммы нет групп"); continue; }
  if (!Array.isArray(c.items) || !c.items.length) { bad(id, "у диаграммы нет рядов"); continue; }
  for (const it of c.items) {
    if (!it.label) bad(id, "ряд диаграммы без подписи в легенде");
    if (!Array.isArray(it.values) || it.values.length !== c.groups.length) {
      bad(id, `ряд «${it.label}»: значений ${it.values ? it.values.length : 0}, а групп ${c.groups.length}`);
      continue;
    }
    if (it.values.some(v => typeof v !== "number" || v < 0 || v > 100)) bad(id, `ряд «${it.label}»: значение вне 0–100%`);
  }
  for (let g = 0; g < c.groups.length; g++) {
    const sum = c.items.reduce((s, it) => s + (it.values[g] || 0), 0);
    if (sum !== 100) bad(id, `группа «${c.groups[g]}»: сумма долей ${sum}%, а не 100%`);
  }
  /* диаграммы не перемешиваются — иначе легенда разойдётся с утверждениями */
  const sq = shuffleTask(q);
  if (JSON.stringify(sq.opts || null) !== JSON.stringify(q.opts || null)) bad(id, "задание с диаграммой было перемешано");
}

/* сумма части 1 */
const perLine = {};
for (const q of lineQs) if (perLine[q.line] == null) perLine[q.line] = q.points;
const sum = Object.values(perLine).reduce((a, b) => a + b, 0);
if (sum !== PART1_MAX) problems.push(`Сумма баллов части 1 = ${sum}, по LOGIC.md ${PART1_MAX}`);

/* ---- 5: перестановки ---- */
const RUNS = 200;
/* Что должно сохраняться при любой перестановке: множество ТЕКСТОВ
   правильных вариантов. Сравниваем его до и после. */
function optionTexts(q) {
  if (q.opts) return q.opts.map(stripNum);
  const m = q.text && INLINE_LIST_RE.exec(q.text);
  if (m) return m[1].split(";").map(s => stripNum(s.trim().replace(/\.$/, ""))).filter(Boolean);
  return null;
}
function correctTexts(q) {
  const opts = optionTexts(q);
  if (!opts) return null;
  return String(q.answer).split("").map(c => opts[+c - 1]).sort();
}

/* ---- 5а: пояснение и номера вариантов ----
   «…поэтому 3 неверно» после перетасовки должно ссылаться на тот же вариант.
   Задания, где это недоказуемо, обязаны остаться неперемешанными. */
let explRemapped = 0, explFrozen = 0;
for (const q of lineQs.concat(themeQs)) {
  if (q.chart || q.table || q.graph || q.pairs || q.type !== "multi") continue;
  const id = q.id || "(без id)";
  const ex = explainRefs(q);
  if (!ex.ok) {
    explFrozen++;
    for (let i = 0; i < 20; i++) {
      const sq = shuffleTask(q);
      if (JSON.stringify(sq.opts || null) !== JSON.stringify(q.opts || null) || sq.text !== q.text || sq.answer !== q.answer) {
        bad(id, "пояснение не проверяется, но задание всё равно перемешано");
        break;
      }
    }
    continue;
  }
  if (!ex.refs.length) continue;
  explRemapped++;
  for (let i = 0; i < RUNS; i++) {
    const sq = shuffleTask(q);
    const after = explainRefs(sq);
    if (!after.ok) { bad(id, "после перестановки разбор перестал сходиться с ключом"); break; }
    if (after.refs.length !== ex.refs.length) { bad(id, "после перестановки в пояснении изменилось число ссылок"); break; }
    /* ссылка обязана указывать на тот же по СМЫСЛУ вариант */
    const wasOpts = optionTexts(q), nowOpts = optionTexts(sq);
    if (wasOpts && nowOpts) {
      const wasTargets = ex.refs.map(r => (r.text.match(/[1-6]/g) || []).map(d => wasOpts[+d - 1]).join("|")).join(" / ");
      const nowTargets = after.refs.map(r => (r.text.match(/[1-6]/g) || []).map(d => nowOpts[+d - 1]).join("|")).join(" / ");
      if (wasTargets !== nowTargets) {
        bad(id, `ссылка в пояснении уехала на другой вариант: было [${wasTargets}], стало [${nowTargets}]`);
        break;
      }
    }
  }
}

let permChecked = 0;
for (const q of lineQs.concat(themeQs)) {
  if (q.chart || q.table || q.graph || q.map || q.img) continue;
  const id = q.id || "(без id)";

  if (q.type === "multi") {
    const want = correctTexts(q);
    if (!want || want.some(x => x == null)) { bad(id, "ключ ссылается на несуществующий вариант"); continue; }
    for (let i = 0; i < RUNS; i++) {
      const sq = shuffleTask(q);
      /* после перетасовки перечень обязан быть ровно один */
      if (sq.opts && INLINE_LIST_RE.test(sq.text || "")) { bad(id, "после перетасовки перечень остался в двух местах"); break; }
      const got = correctTexts(sq);
      if (!got || got.join("|") !== want.join("|")) {
        bad(id, `перестановка ломает ключ: было [${want.join(", ")}], стало [${(got || []).join(", ")}]`);
        break;
      }
    }
    permChecked++;
  }

  if (q.type === "seq" && q.pairs) {
    const L0 = q.pairs[0].map(stripLet), R0 = q.pairs[1].map(stripNum);
    const want = L0.map((l, i) => l + " ⇒ " + R0[+String(q.answer)[i] - 1]).sort();
    for (let i = 0; i < RUNS; i++) {
      const sq = shuffleTask(q);
      const L = sq.pairs[0].map(stripLet), R = sq.pairs[1].map(stripNum);
      const got = L.map((l, j) => l + " ⇒ " + R[+String(sq.answer)[j] - 1]).sort();
      if (got.join("|") !== want.join("|")) { bad(id, "перестановка ломает соответствие А–Д"); break; }
    }
    permChecked++;
  }
}

/* ---- 6: оценивание на пяти случаях ----
   Берём настоящую функцию grade() из public/app.js и проверяем пять исходов,
   которые должны различаться: полностью верный ответ, одна ошибка, лишняя
   цифра, пропущенная цифра, пустой ответ. Правило ФИПИ: частичный балл
   бывает только у двухбалльных заданий и только при ровно одной ошибке. */
const gFrom = appSrc.indexOf("/* ---------- проверка ---------- */");
const gTo = appSrc.indexOf("/* Краткая статистика по темам этого билета */");
if (gFrom < 0 || gTo < 0) {
  problems.push("Не найден блок проверки ответов в public/app.js");
} else {
  const grade = new Function(appSrc.slice(gFrom, gTo) + "\nreturn grade;")();
  const cases = [];
  const say = (name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`оценивание · ${name}: ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`); else cases.push(name); };

  const m2 = { type: "multi", points: 2, answer: "134" };
  say("multi 2 балла · верно", grade(m2, "134"), { pts: 2, verdict: "ok" });
  say("multi 2 балла · другой порядок", grade(m2, "431"), { pts: 2, verdict: "ok" });
  say("multi 2 балла · одна неверная цифра", grade(m2, "135"), { pts: 1, verdict: "part" });
  say("multi 2 балла · лишняя цифра", grade(m2, "1345"), { pts: 1, verdict: "part" });
  say("multi 2 балла · пропущена цифра", grade(m2, "13"), { pts: 1, verdict: "part" });
  say("multi 2 балла · две ошибки", grade(m2, "125"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · две лишние цифры", grade(m2, "13456"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · пропущены две цифры", grade(m2, "1"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · одна замена и одна лишняя", grade(m2, "1356"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · пусто", grade(m2, ""), { pts: 0, verdict: "bad" });

  say("multi 2 балла · повтор верной цифры (13444)", grade(m2, "13444"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · один повтор при всех верных (1344)", grade(m2, "1344"), { pts: 1, verdict: "part" });
  say("multi 2 балла · два повтора (11344)", grade(m2, "11344"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · повтор неверной цифры (13455)", grade(m2, "13455"), { pts: 0, verdict: "bad" });
  say("multi 2 балла · всё из одной цифры (444)", grade(m2, "444"), { pts: 0, verdict: "bad" });

  const m1 = { type: "multi", points: 1, answer: "35" };
  say("multi 1 балл · верно", grade(m1, "35"), { pts: 1, verdict: "ok" });
  say("multi 1 балл · одна ошибка (частичного балла нет)", grade(m1, "34"), { pts: 0, verdict: "bad" });
  say("multi 1 балл · пусто", grade(m1, ""), { pts: 0, verdict: "bad" });

  const sq = { type: "seq", points: 2, answer: "12121" };
  say("seq 2 балла · верно", grade(sq, "12121"), { pts: 2, verdict: "ok" });
  say("seq 2 балла · одна буква неверна", grade(sq, "12122"), { pts: 1, verdict: "part" });
  say("seq 2 балла · две буквы неверны", grade(sq, "12212"), { pts: 0, verdict: "bad" });
  say("seq 2 балла · переставлены цифры (порядок важен)", grade(sq, "21212"), { pts: 0, verdict: "bad" });
  say("seq 2 балла · короче ключа", grade(sq, "1212"), { pts: 0, verdict: "bad" });
  say("seq 2 балла · пусто", grade(sq, ""), { pts: 0, verdict: "bad" });

  say("seq 2 балла · одна клетка не заполнена", grade(sq, "12_21"), { pts: 1, verdict: "part" });
  say("seq 2 балла · две клетки не заполнены", grade(sq, "1_1_1"), { pts: 0, verdict: "bad" });
  say("seq 2 балла · пустая клетка и ошибка", grade(sq, "12_22"), { pts: 0, verdict: "bad" });
  say("seq 2 балла · пустая первая клетка", grade(sq, "_2121"), { pts: 1, verdict: "part" });

  const sq1 = { type: "seq", points: 1, answer: "12121" };
  say("seq 1 балл · одна ошибка (частичного балла нет)", grade(sq1, "12122"), { pts: 0, verdict: "bad" });
  say("seq 1 балл · одна клетка не заполнена", grade(sq1, "12_21"), { pts: 0, verdict: "bad" });

  const w = { type: "word", points: 1, answer: "СОЦИАЛИЗАЦИЯ" };
  say("word · верно", grade(w, "социализация"), { pts: 1, verdict: "ok" });
  say("word · с буквой ё и пробелами", grade(w, " Социaлизация ".replace("a", "а")), { pts: 1, verdict: "ok" });
  say("word · неверно", grade(w, "адаптация"), { pts: 0, verdict: "bad" });
  say("word · пусто", grade(w, ""), { pts: 0, verdict: "bad" });

  console.log(`Оценивание: проверено ${cases.length} случаев (верно, одна ошибка, лишняя цифра, пропуск, пустой ответ).`);
}

/* ---- 7: страховка перетасовки действительно возвращает ИСХОДНОЕ задание ----
   Прогоняем отказную ветку: преобразование намеренно ломает ключ, поэтому
   разбор перестаёт сходиться. Должно вернуться нетронутое задание, а сам
   исходный объект — остаться неизменным. */
{
  const orig = { id: "T-guard", type: "multi", points: 2, answer: "13",
                 text: "Условие.", opts: ["1) а", "2) б", "3) в"],
                 explain: "поэтому 2 неверно" };
  const snapshot = JSON.stringify(orig);
  const res = withCheckedExplain(orig, src => {
    /* ключ меняем так, чтобы вердикт в пояснении ему противоречил:
       «2 неверно», а двойка теперь в ключе — проверка обязана отказать */
    src.opts = src.opts.slice().reverse();
    src.answer = "12";
    src.text = "Испорчено.";
    return src;
  });
  if (JSON.stringify(orig) !== snapshot) problems.push("страховка перетасовки: исходное задание было изменено на месте");
  if (JSON.stringify(res) !== snapshot) problems.push("страховка перетасовки: вернулось изменённое задание вместо исходного");
  /* и наоборот: корректное преобразование должно проходить */
  const good = withCheckedExplain(orig, src => src);
  if (JSON.stringify(good) !== snapshot) problems.push("страховка перетасовки: корректный результат не прошёл");
  console.log("Страховка перетасовки: отказная ветка возвращает исходное задание.");
}

/* ---- 8: содержательные проверки — ключ ВЕРЕН, а не только сохранён ----
   Проверки 1–7 ловят поломку ключа при перемешивании, но не ловят ключ,
   который неверен с самого начала: перемешивание честно переносит и
   ошибку. Здесь ответ строится НЕЗАВИСИМО от ключа банка — по смыслу пар,
   записанному прямо в тесте по Конституции, УК и закону № 138-ФЗ, — и
   должен получать полный балл: в исходном порядке и после каждой из
   1000 случайных перестановок. Правки части 1 от 05.11.2026. */
{
  const grade = new Function(appSrc.slice(gFrom, gTo) + "\nreturn grade;")();
  const all = {}; for (const q of [...lineQs, ...themeQs]) all[q.id] = q;
  const low = t => String(t || "").replace(/<[^>]+>/g, "").toLowerCase().replace(/ё/g, "е");
  const left = t => low(stripLet(String(t)));
  const right = t => low(stripNum(String(t)));
  const checked = [];
  const fail = (id, msg) => problems.push(`${id} · по смыслу: ${msg}`);

  /* Ответ по смыслу: для каждого пункта слева — номер того пункта справа,
     который ему соответствует по правилу meaning(левый, правый). */
  function meaningAnswer(q, meaning) {
    const L = q.pairs[0].map(left), R = q.pairs[1].map(right);
    return L.map(l => {
      const hits = R.map((r, j) => meaning(l, r) ? j + 1 : 0).filter(Boolean);
      return hits.length === 1 ? String(hits[0]) : "?";
    }).join("");
  }
  function checkPairs(id, meaning, expectKey, runs) {
    const q = all[id];
    if (!q || !q.pairs) { fail(id, "задания нет или это не соответствие"); return; }
    const a0 = meaningAnswer(q, meaning);
    if (a0.includes("?")) { fail(id, `смысл пар не однозначен: ${a0}`); return; }
    if (a0 !== expectKey) fail(id, `ответ по смыслу ${a0}, ожидался ${expectKey}`);
    if (String(q.answer) !== a0) fail(id, `ключ в банке ${q.answer}, а по смыслу ${a0}`);
    const g0 = grade(q, a0);
    if (g0.pts !== q.points) fail(id, `верный по смыслу ответ ${a0} получает ${g0.pts} из ${q.points}`);
    let bad = 0;
    for (let i = 0; i < runs; i++) {
      const s = shuffleTask(JSON.parse(JSON.stringify(q)));
      const a = meaningAnswer(s, meaning);
      if (a.includes("?") || grade(s, a).pts !== q.points) bad++;
    }
    if (bad) fail(id, `верный по смыслу ответ не засчитан в ${bad} перестановках из ${runs}`);
    checked.push(`${id} (${runs} перестановок)`);
  }

  /* L13-02 — ст. 102, 103, 114 Конституции РФ. */
  checkPairs("L13-02", (l, r) =>
      (/бюджет|федеральной собственност/.test(l) && /правительств/.test(r)) ||
      (/амнист|уполномоченн/.test(l)             && /дума/.test(r)) ||
      (/границ/.test(l)                          && /совет федерации/.test(r)),
    "32132", 1000);

  /* L15-28 — ст. 44, 54, 56 УК РФ: изоляция от общества — лишение свободы и арест. */
  checkPairs("L15-28", (l, r) => {
      const isolated = /лишение свободы|арест/.test(l);
      const rIsolated = !/не связан/.test(r);
      return isolated === rIsolated;
    }, "21212", 1000);

  /* s2, s11 — «называется …» требует творительного падежа: обе формы верны. */
  for (const [id, forms] of [["s2", ["социализация", "социализацией", " СОЦИАЛИЗАЦИЕЙ "]],
                             ["s11", ["инфляция", "инфляцией"]]]) {
    const q = all[id];
    if (!q) { fail(id, "задания нет"); continue; }
    for (const f of forms) {
      const g = grade(q, f.trim().toUpperCase());
      if (g.pts !== q.points) fail(id, `ответ «${f.trim()}» получает ${g.pts} из ${q.points}`);
    }
    checked.push(`${id} (${forms.length} формы)`);
  }

  /* L16-10 — ст. 12 закона № 138-ФЗ: рождение, приём, признание, оптация. */
  {
    const q = all["L16-10"];
    if (!q || !q.opts) fail("L16-10", "задания нет");
    else {
      const lawful = /по рождению|при[её]м в гражданство|признание гражданином|оптаци/;
      const right = q.opts.map((o, i) => lawful.test(low(o)) ? String(i + 1) : "").join("");
      if (right !== "1246") fail("L16-10", `законные основания стоят под номерами ${right}, ожидалось 1246`);
      if (String(q.answer) !== right) fail("L16-10", `ключ ${q.answer}, а по закону ${right}`);
      if (/восстановлен/.test(low(q.explain)) || q.opts.some(o => /восстановлен/.test(low(o))))
        fail("L16-10", "осталось «восстановление в гражданстве» как основание");
      checked.push("L16-10");
    }
  }

  /* L13-14, L13-22 — ст. 83, 103: Дума УТВЕРЖДАЕТ кандидатуру, а не «даёт согласие». */
  for (const id of ["L13-14", "L13-22"]) {
    const q = all[id];
    if (!q) { fail(id, "задания нет"); continue; }
    const txt = low([...(q.pairs ? q.pairs.flat() : []), q.explain].join(" "));
    if (/с согласия государственной думы|дача согласия|да[её]т согласие/.test(txt))
      fail(id, "осталась прежняя формулировка «согласие Государственной Думы»");
    checked.push(id);
  }

  /* ---- правки 06.11: пять заданий, ожидаемые ответы — по смыслу ---- */

  /* L15-11 — ст. 22 ТК РФ: права — требовать, поощрять, привлекать к ответственности. */
  checkPairs("L15-11", (l, r) => {
      const isRight = /требовать|поощрять|привлекать/.test(l);
      return isRight === /право/.test(r);
    }, "12121", 1000);

  /* L3-28 — абсолютная: полнота, неопровержимость, достоверно установленный факт;
     относительная: достоверное, но неполное, уточняемое знание. */
  checkPairs("L3-28", (l, r) => {
      const abs = /полное, исчерпывающее|не может быть опровергнуто|достоверно установленный факт/.test(l);
      const rel = /неполное|отдельных сторонах/.test(l);
      return (abs && /абсолютн/.test(r)) || (rel && /относительн/.test(r));
    }, "12121", 1000);
  if (all["L3-28"] && /истина вообще/i.test(JSON.stringify(all["L3-28"])))
    fail("L3-28", "осталась удалённая категория «истина вообще»");

  /* L15-12 — виды договоров по существу примера. */
  checkPairs("L15-12", (l, r) =>
      (/нежилое помещение.*временное пользование за плату/.test(l) && /аренд/.test(r)) ||
      (/в обмен на деньги/.test(l)                              && /купл/.test(r)) ||
      (/изготовить/.test(l)                                      && /подряд/.test(r)) ||
      (/денежные средства.*процент/.test(l)                      && /кредит/.test(r)) ||
      (/безвозмездно/.test(l)                                    && /дарени/.test(r)),
    "12345", 1000);

  /* Задания со списком: верные суждения определяются по их смыслу,
     номер берётся из показанного порядка. */
  function checkList(id, isTrue, expectKey, runs) {
    const q = all[id];
    if (!q || !q.opts) { fail(id, "задания нет или это не список"); return; }
    const pick = qq => qq.opts.map((o, i) => isTrue(low(stripNum(o))) ? String(i + 1) : "").join("");
    const a0 = pick(q);
    if (a0 !== expectKey) fail(id, `верные по смыслу суждения ${a0}, ожидалось ${expectKey}`);
    if (String(q.answer) !== a0) fail(id, `ключ в банке ${q.answer}, а по смыслу ${a0}`);
    if (grade(q, a0).pts !== q.points) fail(id, `верный по смыслу ответ ${a0} получает ${grade(q, a0).pts} из ${q.points}`);
    let bad = 0;
    for (let i = 0; i < runs; i++) {
      const s = shuffleTask(JSON.parse(JSON.stringify(q)));
      if (grade(s, pick(s)).pts !== q.points) bad++;
    }
    if (bad) fail(id, `верный по смыслу ответ не засчитан в ${bad} перестановках из ${runs}`);
    checked.push(`${id} (${runs} перестановок)`);
  }
  /* L5-04 — акция: доля в капитале, дивиденд; облигация — долговые отношения. */
  checkList("L5-04", t => /участие в капитале|долю .*в капитале|долговые отношения|дивиденд/.test(t) &&
                         !/гарантирует|участвует в управлении/.test(t), "124", 1000);
  /* L5-11 — функции денег и инфляция; золотое обеспечение и «не влияет на цены» неверны. */
  checkList("L5-11", t => /мера стоимости|средство обращения|покупательная способность .*снижается/.test(t), "123", 1000);

  console.log(`Ключи по смыслу (правки 05.11 и 06.11): ${checked.join(", ")}.`);
}

/* ---- 9: пояснение, называющее ответ, обязано совпадать с показанным ----
   Обычно пояснение описывает ответ словами — это переживает любую
   перестановку. Но если ответ назван номерами («Ответ: 12121», «Верны
   суждения 1, 2 и 4», «А, В и Д соответствуют позиции 1»), тренажёр должен
   переписать его под показанный порядок. Проверяем весь банк: в исходном
   порядке названное совпадает с ключом, и в каждой из 300 перестановок —
   с показанным ключом. */
{
  const all9 = [...lineQs, ...themeQs].filter(q => hasStatedAnswer(q));
  const say = x => x.length < 2 ? x.join("") : x.slice(0, -1).join(", ") + " и " + x[x.length - 1];
  const statedOk = s => {
    const key = String(s.answer), e = String(s.explain || "");
    for (const m of e.matchAll(/Ответ:\s*(\d{2,})/g)) if (m[1] !== key) return `«${m[0]}», а показан ключ ${key}`;
    for (const m of e.matchAll(/Верн[а-яё]*\s+(?:суждени|утверждени|ответ)[а-яё]*\s+(\d(?:\s*(?:,|и)\s*\d)*)/g)) {
      const want = say(key.split("").sort());
      if (m[1] !== want) return `«${m[0]}», а показаны верными ${want}`;
    }
    if (s.pairs) for (const m of e.matchAll(/([А-Д](?:\s*,\s*[А-Д])*(?:\s+и\s+[А-Д])?)(\s+(?:соответству[а-яё]+\s+)?(?:[—–-]\s*)?позици[а-яё]*\s+)(\d)/g)) {
      const want = say([...key].map((d, i) => d === m[3] ? LETTERS[i] : null).filter(Boolean));
      if (m[1] !== want) return `«${m[0]}», а по показанному ключу ${key} это ${want}`;
    }
    return null;
  };
  let runs9 = 0;
  for (const q of all9) {
    if (!statedMatchesKey(q)) { bad(q.id, "пояснение называет ответ, не совпадающий с ключом банка"); continue; }
    for (let i = 0; i < 300; i++) {
      const s = shuffleTask(JSON.parse(JSON.stringify(q)));
      const why = statedOk(s);
      if (why) { bad(q.id, `после перестановки пояснение неверно: ${why}`); break; }
      runs9++;
    }
  }
  console.log(`Пояснения с прямо названным ответом: ${all9.length} (${all9.map(q => q.id).join(", ") || "нет"}) — ${runs9} перестановок, ответ в пояснении совпадает с показанным.`);
}

console.log(`Заданий части 1: ${lineQs.length} по линиям + ${themeQs.length} тематических.`);
console.log(`Диаграммы: ${chartsChecked} заданий — легенда, доли (сумма 100%) и запрет перетасовки.`);
console.log(`Прогон перестановок: ${permChecked} заданий × ${RUNS}.`);
console.log(`Пояснения с номерами вариантов: ${explRemapped} переставляются вместе с вариантами, ${explFrozen} заданий не перемешиваются (ссылку нельзя проверить).`);
if (problems.length) {
  console.error(`\nНайдено проблем: ${problems.length}\n` + problems.map(p => "  • " + p).join("\n"));
  process.exit(1);
}
console.log("Часть 1 банка в порядке: перечни не дублируются, ключи в диапазоне, перестановки ключ не ломают.");
