/* ============================================================
   Контрольная выборка для «Виртуального учителя».

   Прогоняет заранее оценённые ответы через ту же проверку, что и сайт,
   и сравнивает балл модели с баллом эксперта. Это и приёмочный тест перед
   включением проверки для учеников, и regression-тест после любой правки
   промпта или правил подсчёта.

   Запуск:
     ANTHROPIC_API_KEY=… node scripts/ai-eval.js путь/к/выборке.json

   DEV-УТИЛИТА. Приложение этот скрипт не вызывает и при старте не запускает;
   сам по себе он запросов не делает — только по явному запуску с файлом.
   Выборки в production-сборку НЕ входят: храните их у разработчика вне
   проекта (или в tests/ai-eval/ — папка целиком в .gitignore).
   Если хотя бы у одной записи пустой answer, платный прогон не начинается.
   Ключи:
     --only 24,25     проверить только эти номера заданий
     --limit 10       первые N ответов
     --dry            ничего не отправлять: показать, какие задания найдены
     --out файл.json  куда сохранить подробный результат
                      (по умолчанию ai-eval-результат-<дата>.json в текущей папке)

   Формат файла выборки — массив записей:
     { "taskId": "P24-03",              id задания из data/bank.json
       "answer": "…текст ответа…",      ответ ученика как есть
       "expected": 3,                   балл эксперта
       "note": "план без детализации" } комментарий (необязательно)
   Для заданий 17–20 taskId вида T-05-18 (текст 05, задание 18).
   Стоимость прогона: примерно $0,03 за ответ на Opus.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const aiCheck = require(path.join(__dirname, "..", "ai-check"));
const bank = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "bank.json"), "utf8"));

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith("--"));
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const only = (opt("--only", "") || "").split(",").map(s => parseInt(s, 10)).filter(Boolean);
const limit = parseInt(opt("--limit", "0"), 10) || 0;
const dry = args.includes("--dry");
const outFile = opt("--out", path.join(process.cwd(), "ai-eval-результат-" + new Date().toISOString().slice(0, 10) + ".json"));

if (!file) { console.error("Укажите файл выборки: node scripts/ai-eval.js путь/к/выборке.json"); process.exit(1); }
if (!dry && !aiCheck.isConfigured()) { console.error("Не задан ANTHROPIC_API_KEY. Для сухого прогона добавьте --dry."); process.exit(1); }

function findTask(id) {
  for (const s of Object.keys(bank.PART2 || {})) {
    for (const task of bank.PART2[s]) if (task.id === id) return { task, sourceText: "" };
    for (const r of (bank.READING[s] || [])) {
      for (const task of r.tasks || []) if (task.id === id) {
        const body = Array.isArray(r.body) ? r.body.join("\n\n") : String(r.body || "");
        return { task, sourceText: (r.title ? r.title + "\n\n" : "") + body };
      }
    }
  }
  return null;
}

(async () => {
  let items = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(items)) { console.error("Файл выборки должен содержать массив записей"); process.exit(1); }
  items = items.filter(it => it && it.taskId);   // записи без answer НЕ выкидываем молча — их поймает защита ниже
  if (only.length) items = items.filter(it => only.includes(Number((findTask(it.taskId) || {}).task && findTask(it.taskId).task.n)));
  if (limit) items = items.slice(0, limit);
  /* Защита от случайного платного прогона по незаполненному шаблону. */
  const empty = items.filter(it => typeof it.answer !== "string" || !it.answer.trim());   // пустой, null или поля нет
  if (!items.length) { console.error("В выборке нет ни одной записи с taskId — запускать нечего."); process.exit(1); }
  if (empty.length && dry) console.log(`Внимание: ${empty.length} из ${items.length} записей без заполненного answer — платный прогон с этим файлом не запустится.\n`);
  if (empty.length && !dry) {
    console.error(`В выборке ${empty.length} из ${items.length} записей без заполненного answer — платный прогон отменён. ` +
                  "Заполните ответы или уберите пустые записи (проверить файл можно с --dry).");
    process.exit(1);
  }
  console.log(`Выборка: ${items.length} ответов${dry ? " (сухой прогон)" : ", модель " + aiCheck.MODEL}\n`);

  const results = [];
  let exact = 0, within1 = 0, done = 0, cost = 0;
  const byTask = {};
  for (const it of items) {
    const found = findTask(it.taskId);
    if (!found) { console.log(`?? ${it.taskId}: задание не найдено в банке`); continue; }
    const { task, sourceText } = found;
    if (dry) { console.log(`   ${it.taskId} (задание ${task.n}, ${task.points} б., evaluator ${aiCheck.evaluatorFor(task.n)}${sourceText ? ", с текстом" : ""}) ожидается ${it.expected}`); continue; }
    let r;
    try {
      r = await aiCheck.check(task, it.answer, sourceText);
    } catch (e) {
      console.log(`!! ${it.taskId}: ошибка — ${e.message}`);
      results.push({ ...it, n: task.n, error: e.message });
      continue;
    }
    done++;
    cost += r.usage.cost;
    const diff = r.score - Number(it.expected);
    if (diff === 0) exact++;
    if (Math.abs(diff) <= 1) within1++;
    const bt = byTask[task.n] = byTask[task.n] || { n: 0, exact: 0, within1: 0, over: 0, under: 0 };
    bt.n++; if (diff === 0) bt.exact++; if (Math.abs(diff) <= 1) bt.within1++; if (diff > 0) bt.over++; if (diff < 0) bt.under++;
    const mark = diff === 0 ? "OK " : diff > 0 ? "▲  " : "▼  ";
    console.log(`${mark} ${it.taskId} (зад. ${task.n}): эксперт ${it.expected}, модель ${r.score} из ${r.max}` +
      (diff ? ` (${diff > 0 ? "+" : ""}${diff})` : "") + (it.note ? ` · ${it.note}` : ""));
    if (diff) {
      console.log("     " + r.summary);
      for (const row of r.criteria) console.log(`     ${row.met ? "✓" : "✗"} ${row.label}${row.ptsMax != null ? " " + row.pts + "/" + row.ptsMax : ""}: ${row.comment}`);
    }
    results.push({ ...it, n: task.n, got: r.score, max: r.max, diff, summary: r.summary, criteria: r.criteria, usage: r.usage });
  }
  if (dry) return;

  console.log("\n================ ИТОГ ================");
  console.log(`Проверено: ${done} · точное совпадение: ${done ? Math.round(exact / done * 100) : 0}% · в пределах ±1: ${done ? Math.round(within1 / done * 100) : 0}% · стоимость: $${cost.toFixed(2)}`);
  console.log("По заданиям:");
  for (const n of Object.keys(byTask).sort((a, b) => a - b)) {
    const b = byTask[n];
    console.log(`  ${n}: ${b.n} отв., точно ${b.exact}, ±1 ${b.within1}, завышено ${b.over}, занижено ${b.under}`);
  }
  const over = results.filter(r => r.diff > 0).length, under = results.filter(r => r.diff < 0).length;
  if (over > under * 2 && over >= 3) console.log("\nМодель систематически ЗАВЫШАЕТ — стоит ужесточить формулировки в промпте (ai-check.js, SYSTEM / GUIDE).");
  if (under > over * 2 && under >= 3) console.log("\nМодель систематически ЗАНИЖАЕТ — проверьте, не требуют ли инструкции дословного совпадения с эталоном.");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), model: aiCheck.MODEL, exact, within1, done, cost, byTask, results }, null, 1));
  console.log("\nПодробный результат сохранён: " + outFile);
})().catch(e => { console.error("Сбой:", e); process.exit(1); });
