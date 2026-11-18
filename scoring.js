/* ============================================================
   Расчёт баллов части 2 — серверные правила.

   Здесь нет обращений к модели: только рубрики заданий и чистые
   функции «разметка модели → балл». Это позволяет тестировать правила
   без Claude (scripts/test-scoring.js) и менять их, не трогая промпты.

   Принцип: Claude определяет смысл, сервер определяет балл.
   Модель никогда не возвращает итоговый балл и агрегированные числа —
   только массивы объектов; сервер считает всё сам.

   Единственный источник истины по правилам — RUBRICS ниже. Текст
   критериев в data/bank.json должен им соответствовать (см. scripts/
   check-bank-rubrics.js). У конкретного задания можно переопределить
   рубрику полем task.rubric (например, другое число позиций в 25.2).
   ============================================================ */

const RUBRICS = {
  /* 17: три вопроса по тексту; 2 балла — все три, 1 — два, 0 — иначе */
  17: { kind: "elements", ladder: c => (c >= 3 ? 2 : c === 2 ? 1 : 0) },
  /* 18, 21, 22: балл за каждый элемент, максимум — баллы задания */
  18: { kind: "elements" },
  21: { kind: "elements" },
  22: { kind: "elements" },
  /* 19, 20 (ФИПИ-2026): если верных меньше требуемых трёх — балл равен числу
     верных; если верных три и более, дополнительные ошибочные сверх нормы
     снижают: один — до 2, два и более — до 0. */
  19: { kind: "items", required: 3, unit: "пример" },
  20: { kind: "items", required: 3, unit: "аргумент" },
  /* 23 (ФИПИ-2026): своя шкала — дополнительные ошибочные положения сверх
     требуемых трёх при 2–3 верных дают 1 балл, при 1 верном — 0. */
  23: { kind: "items", required: 3, unit: "положение" },
  /* 24: сложный план. essentialCandidates — содержательные направления темы
     (лежат в bank.json у каждого задания в поле rubric); любые три из них,
     раскрытые в подпунктах, дают максимум по 24.1. */
  /* underfilledScope — какие пункты с недостаточным числом подпунктов
     снижают 24.1 с 3 до 2. Это методический вопрос, не технический:
       "any"       — любой пункт, в котором есть подпункты, но их мало.
                     Так записан критерий у нас в банке: «хотя бы в одном
                     из детализируемых пунктов подпунктов недостаточно».
                     Сейчас действует это.
       "essential" — только пункты, раскрывающие тему по существу. Тогда
                     лишний или вводный пункт с двумя подпунктами балл
                     не снижает, если три раскрывающих тему детализированы.
     Переключается переменной окружения SCORE24_UNDERFILLED, без правки кода. */
  24: { kind: "plan", requiredEssential: 3, minSubpoints: 3,
        underfilledScope: (process.env.SCORE24_UNDERFILLED === "essential") ? "essential" : "any",
        criterion24_1: { max: 3 },
        criterion24_2: { max: 1, requiresCriterion24_1: 3 } },
  /* 25: обоснование / ответ на вопрос / примеры (шкала 25.3 — как у 23) */
  25: { kind: "essay",
        justification: { full: 2, partial: 1, none: 0 },
        answer: { required: 3, max: 1 },
        examples: { required: 3, max: 3 } }
};

function rubricFor(task) {
  const base = RUBRICS[Number(task.n)] || { kind: "elements" };
  return task.rubric ? deepMerge(base, task.rubric) : base;
}
function deepMerge(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b || {})) {
    out[k] = (b[k] && typeof b[k] === "object" && !Array.isArray(b[k]) && typeof a[k] === "object") ? deepMerge(a[k], b[k]) : b[k];
  }
  return out;
}
function kindFor(task) { return rubricFor(task).kind; }

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
const str = (v, n) => String(v == null ? "" : v).slice(0, n || 400);
const plural = (n, one, few, many) => { const a = n % 10, b = n % 100; return (a === 1 && b !== 11) ? one : (a >= 2 && a <= 4 && (b < 12 || b > 14)) ? few : many; };

/* ---------- строки критериев банка: элементы и примечания ---------- */
const NOTE_RE = /^(Засчитыва|Могут быть приведены|Допускаются|Критерий 24|Один из вариантов|Формулировки пунктов|Иные|Не засчитыва|Дополнительн)/i;
function stripTags(s) {
  return String(s || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim();
}
function splitCriteria(task) {
  const all = (task.criteria || []).map(stripTags).filter(Boolean);
  return { elements: all.filter(c => !NOTE_RE.test(c)), notes: all.filter(c => NOTE_RE.test(c)) };
}

/* ============================================================
   ВАЛИДАЦИЯ ответа модели. Structured Outputs гарантируют форму, но
   не смысл: проверяем массивы, enum, ссылки position_id, числа.
   Возвращает список проблем; пустой список — всё в порядке.
   ============================================================ */
class InvalidModelOutput extends Error {
  constructor(problems) { super("Ответ модели не прошёл проверку: " + problems.join("; ")); this.problems = problems; this.invalidOutput = true; }
}
function validate(kind, out, ctx) {
  const p = [];
  const isArr = (v, name) => { if (!Array.isArray(v)) { p.push(name + " не массив"); return false; } return true; };
  if (!out || typeof out !== "object") return ["ответ не объект"];
  if (kind === "elements") {
    if (isArr(out.elements, "elements")) {
      const seen = new Set();
      for (const e of out.elements) {
        if (!["correct", "wrong", "missing"].includes(e.status)) p.push("недопустимый status " + e.status);
        if (!Number.isInteger(e.n) || e.n < 1 || e.n > ctx.count) p.push("недопустимый номер элемента " + e.n);
        if (seen.has(e.n)) p.push("повтор номера " + e.n);
        seen.add(e.n);
      }
    }
  } else if (kind === "items") {
    if (isArr(out.items, "items")) for (const it of out.items) {
      if (typeof it.valid !== "boolean") p.push("valid не boolean");
      if (!str(it.text).trim()) p.push("пустой text элемента");
    }
  } else if (kind === "plan") {
    if (typeof out.is_plan_format !== "boolean") p.push("is_plan_format не boolean");
    if (isArr(out.plan_points, "plan_points")) {
      const ids = new Set();
      for (const pt of out.plan_points) {
        if (!str(pt.id).trim()) p.push("пустой id пункта плана");
        if (ids.has(pt.id)) p.push("повтор id пункта " + pt.id);
        ids.add(pt.id);
        if (pt.candidate_id && !ctx.candidateIds.has(pt.candidate_id)) p.push("candidate_id " + pt.candidate_id + " не из списка кандидатов");
        for (const f of ["reveals_topic", "has_subpoints", "two_subpoints_only_possible", "properly_detailed", "underfilled", "content_error"])
          if (typeof pt[f] !== "boolean") p.push(f + " не boolean");
        if (!Number.isInteger(pt.subpoints_count) || pt.subpoints_count < 0) p.push("subpoints_count не число ≥ 0");
      }
    }
    isArr(out.content_errors, "content_errors");
  } else if (kind === "essay") {
    if (!out.justification || !["full", "partial", "none"].includes(out.justification.status)) p.push("недопустимый justification.status");
    if (typeof out.answer_explicit !== "boolean") p.push("answer_explicit не boolean");
    const ids = new Set();
    if (isArr(out.positions, "positions")) for (const pos of out.positions) {
      if (!str(pos.id).trim()) p.push("пустой id позиции");
      if (ids.has(pos.id)) p.push("повтор id позиции " + pos.id);
      ids.add(pos.id);
      if (typeof pos.valid !== "boolean") p.push("valid позиции не boolean");
    }
    if (isArr(out.examples, "examples")) for (const ex of out.examples) {
      if (typeof ex.valid !== "boolean") p.push("valid примера не boolean");
      if (ex.position_id && !ids.has(ex.position_id)) p.push("position_id " + ex.position_id + " не найден среди позиций");
    }
  }
  return p;
}

/* ============================================================
   ПОДСЧЁТ. Каждая функция: (task, out, rubric) → { score, rows, explain }
   rows — строки для ученика { n, label, met, comment, pts?, ptsMax? }
   explain — одно-два предложения о том, как получился балл.
   ============================================================ */

/* 17, 18, 21, 22 */
function scoreElements(task, out, rubric, parts) {
  const got = new Map((out.elements || []).map(e => [Number(e.n), e]));
  const rows = parts.elements.map((_, i) => {
    const e = got.get(i + 1) || { status: "missing", comment: "Элемент не найден в ответе." };
    return { n: i + 1, label: "Элемент " + (i + 1), met: e.status === "correct", status: e.status, comment: str(e.comment) };
  });
  const correct = rows.filter(r => r.met).length;
  const score = rubric.ladder ? rubric.ladder(correct) : Math.min(task.points, correct);
  const explain = `Засчитано элементов: ${correct} из ${rows.length}.`;
  return { score: clamp(score, 0, task.points), rows, explain };
}

/* Сколько ошибочных элементов приведено СВЕРХ требуемого числа: ошибочный
   элемент внутри требуемого объёма (например, 2 верных + 1 ошибочный при
   норме 3) дополнительным не считается. */
function extraInvalid(valid, invalid, required) {
  const slotsNotFilledByCorrect = Math.max(0, required - Math.min(valid, required));
  return Math.max(0, invalid - slotsNotFilledByCorrect);
}
/* 19/20: штраф только когда норма верных набрана, а сверх неё есть ошибочные */
function score19or20(valid, invalid, required) {
  const base = Math.min(valid, required);
  if (valid >= required) {
    if (invalid >= 2) return 0;
    if (invalid === 1) return Math.max(0, base - 1);
  }
  return base;
}
/* 23 и 25.3: дополнительные ошибочные сверх нормы при 2–3 верных → 1, при 1 → 0 */
function scoreWithExtraPenalty(valid, invalid, required) {
  const base = Math.min(valid, required);
  const extra = extraInvalid(valid, invalid, required);
  if (extra === 0) return base;
  return base >= 2 ? 1 : 0;
}
function listExplain(valid, invalid, required, unit, score) {
  const F = {
    "пример":    n => `${n} ${plural(n, "ошибочный пример", "ошибочных примера", "ошибочных примеров")}`,
    "аргумент":  n => `${n} ${plural(n, "ошибочный аргумент", "ошибочных аргумента", "ошибочных аргументов")}`,
    "положение": n => `${n} ${plural(n, "ошибочное положение", "ошибочных положения", "ошибочных положений")}`
  }[unit] || (n => `${n} ${plural(n, "ошибочный элемент", "ошибочных элемента", "ошибочных элементов")}`);
  const extra = extraInvalid(valid, invalid, required);
  let s = `Засчитано верных: ${Math.min(valid, required)}${valid > required ? ` (учтены первые ${required})` : ""}.`;
  if (invalid > 0 && extra === 0) s += ` Есть ${F(invalid)} — в пределах требуемых ${required} элементов, балл равен числу верных.`;
  else if (extra > 0) s += ` Сверх требуемых ${required} приведено ${F(extra)}, поэтому по критерию итоговый балл снижен до ${score}.`;
  return s;
}

/* 19 и 20 */
function scoreTask19or20(task, out, rubric) {
  const items = (out.items || []).slice(0, 12);
  const valid = items.filter(x => x.valid).length;
  const invalid = items.filter(x => !x.valid).length;
  const score = score19or20(valid, invalid, rubric.required);
  const label = task.n === 20 ? "Аргумент" : "Пример";
  const rows = items.map((it, i) => ({
    n: i + 1, label: label + " " + (i + 1) + " — «" + str(it.text, 70).trim() + (str(it.text, 71).length > 70 ? "…" : "") + "»",
    met: it.valid, comment: str(it.reason)
  }));
  if (!rows.length) rows.push({ n: 1, label: "Элементы ответа", met: false, comment: "В ответе не найдено самостоятельных элементов, отвечающих заданию." });
  return { score: clamp(score, 0, task.points), rows, explain: listExplain(valid, invalid, rubric.required, rubric.unit, score) };
}

/* 23 — отдельная функция: своя шкала ФИПИ (см. scoreWithExtraPenalty) */
function scoreTask23(task, out, rubric) {
  const items = (out.items || []).slice(0, 12);
  const valid = items.filter(x => x.valid).length;
  const invalid = items.filter(x => !x.valid).length;
  const score = scoreWithExtraPenalty(valid, invalid, rubric.required);
  const rows = items.map((it, i) => ({
    n: i + 1, label: "Положение " + (i + 1) + " — «" + str(it.text, 70).trim() + (str(it.text, 71).length > 70 ? "…" : "") + "»",
    met: it.valid, comment: str(it.reason)
  }));
  if (!rows.length) rows.push({ n: 1, label: "Положения", met: false, comment: "В ответе не найдено положений, отвечающих заданию." });
  return { score: clamp(score, 0, task.points), rows, explain: listExplain(valid, invalid, rubric.required, "положение", score) };
}

/* Пункт плана считается полноценно детализированным, когда сходятся три
   условия: подпункты есть; их достаточно по формальному правилу (не меньше
   minSubpoints либо ровно два, когда больше объективно невозможно); и
   модель подтвердила properly_detailed=true — после исключения ошибочных
   и нерелевантных подпунктов корректных осталось достаточно.
   content_error сюда НЕ входит: 24.1 проверяет содержательную детализацию,
   24.2 — отсутствие ошибок. Пункт «3 корректных + 1 ошибочный подпункт»
   может быть proper, а ошибка обнулит только 24.2 (ТЗ от 2026-09-15).
   underfilled — только недостаточное КОЛИЧЕСТВО подпунктов. */
/* Классификации, для которых два подпункта — полная детализация. Задаются
   у задания в банке (rubric.twoSubpointCandidates) именами содержательных
   направлений — например, у P24-06 «Основные элементы социального
   контроля» (нормы, санкции) и «Формы социального контроля» (внешний,
   внутренний). Это исключение, а не отмена правила: для всех остальных
   пунктов по-прежнему нужно не менее трёх подпунктов. */
function twoSubpointsAllowed(pt, rubric) {
  const list = rubric.twoSubpointCandidates || [];
  if (!list.length || !pt.candidate_id) return false;
  const i = parseInt(String(pt.candidate_id).replace(/\D/g, ""), 10) - 1;
  const name = (rubric.essentialCandidates || [])[i];
  return !!name && list.includes(name);
}

function pointDetail(pt, rubric) {
  const cnt = clamp(pt.subpoints_count, 0, 30);
  const has = pt.has_subpoints === true && cnt > 0;
  const twoOk = twoSubpointsAllowed(pt, rubric);
  /* Исключение снимает ТОЛЬКО требование третьего подпункта: для этих
     классификаций два подпункта не считаются недобором по количеству.
     Содержание оно не оценивает. Полно ли раскрыт пункт — решает отдельная
     проверка содержания (properly_detailed): два корректных подпункта могут
     повторять одну сторону классификации («моральные нормы; правовые
     нормы» вместо «нормы; санкции») — такой пункт не детализирован, и
     замечание об этом остаётся видно ученику. */
  const enoughByCount = cnt >= rubric.minSubpoints ||
                        (cnt === 2 && (pt.two_subpoints_only_possible === true || twoOk));
  const proper = has && enoughByCount && pt.properly_detailed === true;
  const underfilled = has && !enoughByCount;               // подпунктов мало по количеству
  return { has, cnt, enoughByCount, proper, underfilled, twoOk };
}

/* 24.1 (ФИПИ-2026): считаем по всем пунктам плана ученика и набору
   содержательных кандидатов темы. Один кандидат засчитывается один раз. */
function scoreTask24Criterion1(out, rubric) {
  const points = (out.plan_points || []).slice(0, 40);
  const matched = new Set(), matchedDetailed = new Set(), matchedWithSub = new Set();
  let detailedTotal = 0, hasUnderfilled = false;
  for (const pt of points) {
    const d = pointDetail(pt, rubric);
    if (d.proper) detailedTotal++;
    /* Какие пункты с недобором подпунктов снижают балл — см. underfilledScope. */
    if (d.underfilled && (rubric.underfilledScope !== "essential" || (pt.reveals_topic && pt.candidate_id)))
      hasUnderfilled = true;
    if (pt.reveals_topic && pt.candidate_id && !matched.has(pt.candidate_id)) {
      matched.add(pt.candidate_id);
      if (d.proper) matchedDetailed.add(pt.candidate_id);
      if (d.has) matchedWithSub.add(pt.candidate_id);     // детализируется, пусть и с недобором
    }
  }
  const requiredPresent = matched.size, requiredDetailed = matchedDetailed.size;
  const R = rubric.requiredEssential;
  let score = 0, why;
  if (out.is_plan_format !== true) why = "ответ не оформлен как план";
  else if (requiredPresent < R) why = `пунктов, раскрывающих тему по существу, ${requiredPresent} из ${R}`;
  else if (requiredDetailed >= R && !hasUnderfilled) { score = 3; why = `раскрывающих тему пунктов ${requiredPresent}, детализированы ${requiredDetailed}`; }
  else if (requiredDetailed === 2 && detailedTotal >= 3) { score = 2; why = `детализированы два раскрывающих тему пункта, всего детализировано ${detailedTotal}`; }
  /* Критерий: «2 балла — …либо детализированы три раскрывающих тему пункта,
     но хотя бы в одном из детализируемых пунктов подпунктов недостаточно».
     «Детализированы» здесь — имеют подпункты: иначе фраза противоречила бы
     сама себе. Раньше условие требовало три ПОЛНОСТЬЮ детализированных
     пункта плюс ещё один с недобором — и план «3 + 3 + 2 подпункта»
     получал 0 вместо 2. Проверка: node scripts/check-24.js */
  else if (matchedWithSub.size >= R && hasUnderfilled) { score = 2; why = "все раскрывающие тему пункты детализированы, но в одном из пунктов подпунктов недостаточно"; }
  else if (requiredDetailed === 1 && detailedTotal >= 3) { score = 1; why = `детализирован один раскрывающий тему пункт, всего детализировано ${detailedTotal}`; }
  else why = `детализировано раскрывающих тему пунктов ${requiredDetailed}, всего детализировано ${detailedTotal} — недостаточно`;
  return { score: Math.min(rubric.criterion24_1.max, score), requiredPresent, requiredDetailed, detailedTotal, hasUnderfilled, why };
}
/* 24.2: ошибкой считаем и общий список content_errors, и отметку
   content_error у любого пункта плана — модель может указать ошибку
   только в одном из двух мест. */
function scoreTask24Criterion2(score24_1, out, rubric) {
  if (score24_1 !== rubric.criterion24_2.requiresCriterion24_1) return 0;
  const hasErrors = (out.content_errors || []).length > 0 ||
                    (out.plan_points || []).some(p => p.content_error === true);
  return hasErrors ? 0 : rubric.criterion24_2.max;
}
function scoreTask24(task, out, rubric) {
  const c1 = scoreTask24Criterion1(out, rubric);
  const c2 = scoreTask24Criterion2(c1.score, out, rubric);
  const errors = (out.content_errors || []).map(e => str(e, 200));
  const errorPoints = (out.plan_points || []).filter(p => p.content_error === true).map(p => "«" + str(p.text, 40) + "»");
  const cands = rubric.essentialCandidates || [];
  const points = (out.plan_points || []).slice(0, 40);
  const rows = [
    { n: 1, label: "Критерий 24.1 — раскрытие темы", met: c1.score === rubric.criterion24_1.max, pts: c1.score, ptsMax: rubric.criterion24_1.max,
      comment: `Пунктов: ${points.length}, из них раскрывают тему: ${c1.requiredPresent}, детализировано всего: ${c1.detailedTotal}; ${c1.why}.` },
    ...points.map((pt, i) => {
      const d = pointDetail(pt, rubric);
      const ci = pt.candidate_id ? parseInt(String(pt.candidate_id).replace(/\D/g, ""), 10) - 1 : -1;
      const cand = cands[ci] ? " → «" + str(cands[ci], 50) + "»" : "";
      return { n: 10 + i, label: "Пункт " + (i + 1) + " — «" + str(pt.text, 50) + "»" + cand, met: pt.reveals_topic && d.proper,
               comment: (pt.reveals_topic ? "Раскрывает тему. " : "Тему по существу не раскрывает. ") +
                        (d.proper ? `Подпунктов: ${d.cnt}${d.twoOk && d.cnt === 2 ? " — для этой классификации двух достаточно" : ""}. `
                          : !d.has ? "Подпунктов нет. "
                          : !d.enoughByCount ? `Подпунктов: ${d.cnt} — недостаточно. `
                          : pt.content_error === true ? `Подпунктов: ${d.cnt}, но без ошибочных корректной детализации недостаточно. `
                          : `Подпунктов: ${d.cnt}, но они не раскрывают пункт по существу. `) +
                        (d.proper && pt.content_error === true ? "В пункте есть ошибка/неточность — учитывается в критерии 24.2. " : "") +
                        /* Замечание модели показывается всегда: если пункт не засчитан,
                           ученик должен видеть почему. */
                        str(pt.reason, 200) };
    }),
    { n: 2, label: "Критерий 24.2 — корректность формулировок", met: c2 === rubric.criterion24_2.max, pts: c2, ptsMax: rubric.criterion24_2.max,
      comment: (c1.score !== rubric.criterion24_2.requiresCriterion24_1 ? `Выставляется только при ${rubric.criterion24_2.requiresCriterion24_1} баллах по критерию 24.1. ` : "") +
               (errors.length || errorPoints.length
                 ? "Ошибки в формулировках: " + [...errors, ...errorPoints].join("; ")
                 : "Формулировки корректны.") }
  ];
  return { score: clamp(c1.score + c2, 0, task.points), rows,
           explain: `24.1: ${c1.score} из ${rubric.criterion24_1.max}, 24.2: ${c2} из ${rubric.criterion24_2.max}.` };
}

/* 25 */
function scoreTask25(task, out, rubric) {
  const j = rubric.justification[out.justification && out.justification.status] ?? 0;
  const positions = (out.positions || []).slice(0, 10);
  const validPositions = positions.filter(x => x.valid).length;
  const invalidPositions = positions.filter(x => !x.valid).length;
  const a = (out.answer_explicit === true && validPositions >= rubric.answer.required && invalidPositions === 0) ? rubric.answer.max : 0;

  const validIds = new Set(positions.filter(x => x.valid).map(x => x.id));
  const examples = (out.examples || []).slice(0, 10);
  const byPosition = new Set();
  let invalidExamples = 0;
  const exRows = examples.map((ex, i) => {
    const pos = positions.find(p => p.id === ex.position_id);
    const ok = ex.valid === true && pos && validIds.has(ex.position_id);
    let note = "";
    if (!ex.valid) { invalidExamples++; }
    else if (!pos || !validIds.has(ex.position_id)) note = " Не учтён: относится к неверно названной позиции.";
    else if (byPosition.has(ex.position_id)) note = " Не учтён: к этой позиции пример уже засчитан.";
    else byPosition.add(ex.position_id);
    return { n: 20 + i, label: "Пример " + (i + 1) + (pos ? " — к позиции «" + str(pos.text, 50) + "»" : ""),
             met: ok, comment: str(ex.reason, 300) + note };
  });
  const e = scoreWithExtraPenalty(byPosition.size, invalidExamples, rubric.examples.required);

  const rows = [
    { n: 1, label: "Обоснование (25.1)", met: j === rubric.justification.full, pts: j, ptsMax: rubric.justification.full,
      comment: str(out.justification && out.justification.reason, 300) },
    { n: 2, label: "Ответ на вопрос (25.2)", met: a === rubric.answer.max, pts: a, ptsMax: rubric.answer.max,
      comment: `Верных позиций: ${validPositions} из ${rubric.answer.required}` + (invalidPositions ? `, ошибочных: ${invalidPositions} — балл не ставится.` : ".") +
               (out.answer_explicit === false ? " Ответ на вопрос не дан явно." : "") },
    ...positions.map((p, i) => ({ n: 10 + i, label: "Позиция " + (i + 1) + " — «" + str(p.text, 60) + "»", met: p.valid, comment: str(p.reason, 200) })),
    { n: 3, label: "Примеры (25.3)", met: e === rubric.examples.max, pts: e, ptsMax: rubric.examples.max,
      comment: listExplain(byPosition.size, invalidExamples, rubric.examples.required, "пример", e) },
    ...exRows
  ];
  return { score: clamp(j + a + e, 0, task.points), rows, explain: `25.1: ${j}, 25.2: ${a}, 25.3: ${e}.` };
}

/* Точка входа: разметка модели → результат */
function score(task, out) {
  const rubric = rubricFor(task);
  const parts = splitCriteria(task);
  const ctx = { count: parts.elements.length, requiredEssential: rubric.requiredEssential,
                candidateIds: new Set((rubric.essentialCandidates || []).map((_, i) => "c" + (i + 1))) };
  const problems = validate(rubric.kind, out, ctx);
  if (problems.length) throw new InvalidModelOutput(problems);
  switch (rubric.kind) {
    case "elements": return scoreElements(task, out, rubric, parts);
    case "items":    return Number(task.n) === 23 ? scoreTask23(task, out, rubric) : scoreTask19or20(task, out, rubric);
    case "plan":     return scoreTask24(task, out, rubric);
    case "essay":    return scoreTask25(task, out, rubric);
    default:         throw new InvalidModelOutput(["неизвестный тип рубрики " + rubric.kind]);
  }
}

module.exports = {
  RUBRICS, rubricFor, kindFor, splitCriteria, stripTags, validate, score, InvalidModelOutput,
  scoreElements, scoreTask19or20, scoreTask23, scoreTask24, scoreTask24Criterion1, scoreTask24Criterion2, scoreTask25,
  extraInvalid, score19or20, scoreWithExtraPenalty, pointDetail
};
