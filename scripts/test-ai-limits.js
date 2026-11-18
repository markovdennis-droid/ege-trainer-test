/* ============================================================
   Тесты жёстких лимитов длины ответа для ИИ-проверки (ТЗ 16.09.2026).

   Что проверяется:
     • лимиты 17–25 совпадают с ТЗ и одинаковы на сервере и в интерфейсе;
     • ai-check.check() не вызывает API при превышении и для заданий вне 17–25;
     • ответ передаётся в промпт целиком, без обрезания;
     • через настоящий server.js (с заглушкой Anthropic): ответ ровно на
       лимите принимается, лимит + 1 — HTTP 400 до вызова модели и без
       списания проверки; задание части 1 модель не вызывает.

   Настоящий Anthropic API не вызывается, ключ не нужен.
   Запуск: node scripts/test-ai-limits.js
   ============================================================ */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const limits = require(path.join(ROOT, "ai-limits"));
const bank = require(path.join(ROOT, "data", "bank.json"));

let fails = 0, total = 0;
function eq(name, got, want) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails++;
  console.log((ok ? "  OK   " : "  FAIL ") + name + " → " + JSON.stringify(got).slice(0, 160) + (ok ? "" : "   (ожидалось " + JSON.stringify(want) + ")"));
}

const TZ = { 17: 1500, 18: 1200, 19: 1200, 20: 1200, 21: 800, 22: 1200, 23: 1500, 24: 2500, 25: 3000 };
const NUMS = Object.keys(TZ).map(Number);

/* Задания банка по номеру: 17–20 из текста, 21–25 из PART2. */
const reading = bank.READING.social[0];
const taskByN = n => (n <= 20 ? reading.tasks.find(t => t.n === n) : bank.PART2.social.find(t => t.n === n));

(async () => {
  console.log("\nлимиты: значения и совпадение сервера с интерфейсом");
  eq("ai-limits.js совпадает с утверждённой таблицей лимитов", { ...limits.AI_ANSWER_MAX_LENGTH }, TZ);
  eq("нет лимита для части 1 (задание 16)", limits.maxLengthFor(16), null);
  eq("нет лимита для 26", limits.maxLengthFor(26), null);

  const appSrc = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const m = appSrc.match(/const AI_ANSWER_MAX_LENGTH = (\{[^}]+\})/);
  const appLimits = m ? Function("return " + m[1])() : null;
  eq("public/app.js: те же лимиты, что на сервере", appLimits, TZ);
  const fm = appSrc.match(/function aiTooLongText\(n, max\)\{[\s\S]*?\n\}/);
  const appMsg = fm ? Function(fm[0] + "; return aiTooLongText;")() : null;
  eq("текст ошибки в интерфейсе = текст ТЗ (задание 25)", appMsg && appMsg(25, 3000),
     "Ответ слишком длинный. Для задания №25 разрешено максимум 3000 символов. Сократите ответ и отправьте повторно. Проверка не списана.");
  eq("текст ошибки на сервере совпадает с интерфейсом для всех 17–25", NUMS.every(n => appMsg && appMsg(n, TZ[n]) === limits.tooLongMessage(n, TZ[n])), true);
  eq("textarea получает maxlength из того же лимита", /maxlength="\$\{maxLen\}"/.test(appSrc) && /const maxLen = aiMaxLength\(task\.n\)/.test(appSrc), true);
  eq("счётчик вида «N / лимит символов»", /\$\{len\} \/ \$\{max\} символов/.test(appSrc), true);

  const aiSrc = fs.readFileSync(path.join(ROOT, "ai-check.js"), "utf8");
  eq("ai-check.js: ответ ученика нигде не обрезается slice", /student_answer:\s*String\(answer\)\.slice/.test(aiSrc), false);
  const srvSrc = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const route = srvSrc.slice(srvSrc.indexOf('app.post("/api/ai-check"'));
  eq("server.js: лимит проверяется раньше списания проверки", route.indexOf("maxLengthFor") > 0 && route.indexOf("maxLengthFor") < route.indexOf("takeAiCheck"), true);
  eq("server.js: лимит проверяется раньше вызова модели", route.indexOf("maxLengthFor") < route.indexOf("aiCheck.check("), true);
  const offerSrc = fs.readFileSync(path.join(ROOT, "public", "offer.html"), "utf8");
  eq("в код доступа входит 15 проверок (ai-check.js)", /process\.env\.AI_CHECK_LIMIT \|\| 15\)/.test(aiSrc), true);
  eq("оферта обещает те же 15 проверок", /В стоимость доступа включено 15 проверок\./.test(offerSrc), true);
  const landing = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  eq("главная: указано, что в доступ входит 15 проверок", /Виртуальный учитель: 15 проверок части 2 включено/.test(landing) && /[Вв] доступ входит 15 проверок/.test(landing), true);
  eq("главная и оферта: цены пакетов = значения по умолчанию на сервере (15:300,30:450,50:650)",
     /15:300,30:450,50:650/.test(srvSrc) && /15&nbsp;проверок&nbsp;—&nbsp;300&nbsp;&#8381;, 30&nbsp;—&nbsp;450&nbsp;&#8381;, 50&nbsp;—&nbsp;650&nbsp;&#8381;/.test(landing) &&
     /15 дополнительных проверок<\/td><td>300 ₽/.test(offerSrc) && /30 дополнительных проверок<\/td><td>450 ₽/.test(offerSrc) && /50 дополнительных проверок<\/td><td>650 ₽/.test(offerSrc), true);
  eq("под результатом ИИ-проверки нет приписки «может ошибаться»", /class="ai-note"/.test(appSrc), false);
  eq("в кабинете и в части 2 нет приписок «может ошибаться» / «не оценка эксперта»", /может ошибаться|не оценка эксперта|а не оценка эксперта/.test(appSrc), false);
  const privacySrc = fs.readFileSync(path.join(ROOT, "public", "privacy.html"), "utf8");
  const aiWords = /искусственн|нейросет|\bИИ\b|ИИ-|может ошибаться|допускать ошибки|не оценка эксперт/i;
  eq("сайт (главная, интерфейс, оферта, политика) не упоминает ИИ/нейросеть и «может ошибаться»",
     [landing, appSrc, offerSrc, privacySrc, limits.tooLongMessage(25, 3000), limits.ONLY_PART2_MESSAGE].some(t => aiWords.test(t)), false);
  eq("сообщения сервера ученику не упоминают нейросеть", /error:\s*"[^"]*нейросет/.test(srvSrc), false);
  console.log("\nоценка виртуального учителя в билете (ТЗ 17.09.2026)");
  eq("app.js: самооценка и оценка учителя — разные объекты", /let part2AiScores = \{\}/.test(appSrc) && /function effectivePart2Score\(key\)/.test(appSrc), true);
  eq("app.js: запрос /api/ai-check без selfScore", /body: JSON\.stringify\(\{ taskId: key, answer \}\)/.test(appSrc) && !/selfScore/.test(appSrc), true);
  eq("app.js: /api/ai-selfscore не вызывается", /ai-selfscore/.test(appSrc), false);
  eq("app.js: нет обязательной самооценки перед проверкой", /Сначала поставьте себе балл/.test(appSrc), false);
  eq("app.js: результат учителя не пишется в самооценку (нет setScore с d.score)", /setScore\([^)]*d\.score/.test(appSrc), false);
  eq("app.js: итог и сохранение части 2 через effectivePart2Score", (appSrc.match(/effectivePart2Score\(it\.key\)/g) || []).length >= 2, true);
  eq("app.js: нет сравнения «Вы поставили себе…»", /Вы поставили себе|В статистику идёт ваш балл|Ваша оценка совпала/.test(appSrc), false);
  eq("server.js: selfScore не читается из запроса, /api/ai-selfscore удалён", /req\.body\.selfScore/.test(srvSrc) || /app\.post\("\/api\/ai-selfscore"/.test(srvSrc), false);
  eq("оферта: нет обязательной самооценки, есть перенос остатка проверок",
     !/Пользователь\s+выставляет себе самостоятельно/.test(offerSrc) &&
     /неиспользованный остаток проверок сохраняется и переносится\s+на новый код/.test(offerSrc) &&
     /неиспользованный остаток проверок «Виртуального учителя» сохраняются/.test(offerSrc) &&
     /предварительная самооценка не является условием/.test(offerSrc), true);
  eq("главная: учитель выставляет учебный балл", /автоматически выставит учебный балл/.test(landing), true);
  eq("исходники не содержат ключ Anthropic", [aiSrc, srvSrc, appSrc].some(s => /sk-ant-[A-Za-z0-9]/.test(s)), false);

  console.log("\nai-check.check(): модель не вызывается при нарушении лимита");
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "test-not-a-key";
  const ai = require(path.join(ROOT, "ai-check"));
  let fetchCalls = 0;
  const realFetch = global.fetch;
  global.fetch = async () => { fetchCalls++; return { ok: false, status: 599, text: async () => "stub" }; };
  for (const n of NUMS) {
    const t = taskByN(n);
    fetchCalls = 0;
    let err = null;
    try { await ai.check(t, "а".repeat(TZ[n] + 1), ""); } catch (e) { err = e; }
    eq(`${n}: лимит+1 → отказ без вызова API`, [Boolean(err && err.rejectedBeforeModel), fetchCalls], [true, 0]);
    fetchCalls = 0; err = null;
    try { await ai.check(t, "а".repeat(TZ[n]), ""); } catch (e) { err = e; }
    eq(`${n}: ровно лимит → доходит до API`, [Boolean(err && err.rejectedBeforeModel), fetchCalls], [false, 1]);
  }
  const part1 = (bank.LINE_BANK.social || [])[0];
  fetchCalls = 0;
  try { await ai.check({ ...part1, n: part1.line }, "а".repeat(100), ""); } catch (e) { /* ожидаемо */ }
  eq("задание части 1 не вызывает API", fetchCalls, 0);
  global.fetch = realFetch;

  const long25 = "б".repeat(3000);
  const pr = ai.buildPrompt(taskByN(25), long25, "");
  eq("промпт содержит ответ на 3000 символов целиком", JSON.parse(pr.slice(pr.lastIndexOf("\n") + 1)).student_answer.length, 3000);

  console.log("\nserver.js + заглушка Anthropic: граничные значения по HTTP");
  const mock = { calls: 0, lastLen: -1, lastModel: "" };
  const mockSrv = http.createServer((req, res) => {
    let b = ""; req.on("data", c => b += c); req.on("end", () => {
      mock.calls++;
      const body = JSON.parse(b);
      const prompt = body.messages[0].content;
      mock.lastModel = body.model;
      mock.lastLen = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)).student_answer.length;
      const props = Object.keys(body.output_config.format.schema.properties || {});
      let out;
      if (props.includes("elements")) {
        const block = prompt.split("КРИТЕРИИ — ЭЛЕМЕНТЫ ОТВЕТА:")[1] || "";
        const cnt = block.split("\n").filter(l => /^\d+\) /.test(l)).length;
        out = { elements: Array.from({ length: cnt }, (_, i) => ({ n: i + 1, status: "missing", comment: "" })), summary: "" };
      } else if (props.includes("items")) out = { items: [], summary: "" };
      else if (props.includes("plan_points")) out = { is_plan_format: false, plan_points: [], content_errors: [], summary: "" };
      else out = { justification: { status: "none", reason: "" }, answer_explicit: false, positions: [], examples: [], summary: "" };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(out) }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  await new Promise(r => mockSrv.listen(0, r));
  const mockPort = mockSrv.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-limits-"));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), AI_API_URL: "http://127.0.0.1:" + mockPort, ANTHROPIC_API_KEY: "test-not-a-key",
                JWT_SECRET: "test-secret", ADMIN_KEY: "test-admin", SITE_URL: "http://127.0.0.1:" + port, AI_CHECK_LIMIT: "100",
                /* Ограничитель частоты считает по коду ученика, а тест шлёт десятки
                   проверок одним кодом за секунды — поднимаем потолок на время прогона. */
                AI_RATE_PER_MIN: "1000",
                CODES_FILE: path.join(tmp, "codes.json"), DATABASE_URL: "" };
  const srv = spawn(process.execPath, [path.join(ROOT, "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; srv.stdout.on("data", d => log += d); srv.stderr.on("data", d => log += d);
  const stop = () => { try { srv.kill(); } catch (e) {} mockSrv.close(); fs.rmSync(tmp, { recursive: true, force: true }); };

  try {
    const base = "http://127.0.0.1:" + port;
    for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch (e) {} await new Promise(r => setTimeout(r, 200)); }
    let ipN = 1;
    const call = async (url, opt = {}) => {
      const r = await fetch(base + url, { ...opt, headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0." + (ipN++ % 250 + 1), ...(opt.headers || {}) } });
      const t = await r.text(); let d; try { d = JSON.parse(t); } catch (e) { d = t; }
      return { status: r.status, d };
    };
    const code = (await call("/api/admin/code", { method: "POST", headers: { "X-Admin-Key": "test-admin" }, body: JSON.stringify({ subjects: ["social"] }) })).d.code;
    const token = (await call("/api/auth", { method: "POST", body: JSON.stringify({ code }) })).d.token;
    const H = { Authorization: "Bearer " + token };
    const used = async () => (await call("/api/progress", { headers: H })).d.ai.used;
    const check = (taskId, answer) => call("/api/ai-check", { method: "POST", headers: H, body: JSON.stringify({ taskId, answer, selfScore: 0 }) });
    eq("сервер поднялся, код выдан, вход выполнен", Boolean(code && token), true);

    for (const n of NUMS) {
      const t = taskByN(n), max = TZ[n];
      let u0 = await used(), c0 = mock.calls;
      const ok = await check(t.id, "а".repeat(max));
      eq(`${n} (${t.id}): ровно ${max} → 200, модель вызвана 1 раз, списана 1 проверка, ответ дошёл целиком`,
         [ok.status, mock.calls - c0, (await used()) - u0, mock.lastLen, typeof ok.d.score], [200, 1, 1, max, "number"]);
      u0 = await used(); c0 = mock.calls;
      const bad = await check(t.id, "а".repeat(max + 1));
      eq(`${n}: ${max + 1} → 400 answer_too_long, модель не вызвана, проверка не списана`,
         [bad.status, bad.d.code, mock.calls - c0, (await used()) - u0], [400, "answer_too_long", 0, 0]);
      eq(`${n}: текст ошибки`, bad.d.error, limits.tooLongMessage(n, max));
    }
    eq("модель в запросе — claude-opus-5", mock.lastModel, "claude-opus-5");

    let u0 = await used(), c0 = mock.calls;
    const huge = await check(taskByN(25).id, "в".repeat(30000));
    eq("прямой запрос на 30 000 символов → 4xx, модель не вызвана, не списано",
       [huge.status >= 400 && huge.status < 500, mock.calls - c0, (await used()) - u0], [true, 0, 0]);

    u0 = await used(); c0 = mock.calls;
    const p1 = await check((bank.LINE_BANK.social || [])[0].id, "а".repeat(200));
    eq("задание части 1 через /api/ai-check → отказ, модель не вызвана, не списано",
       [p1.status >= 400, mock.calls - c0, (await used()) - u0], [true, 0, 0]);

    u0 = await used(); c0 = mock.calls;
    const short = await check(taskByN(25).id, "коротко");
    eq("короткий ответ по-прежнему отклоняется без списания", [short.status, mock.calls - c0, (await used()) - u0], [400, 0, 0]);
  } catch (e) {
    fails++; console.log("  FAIL интеграционный прогон упал: " + e.message + "\n" + log.slice(-800));
  } finally {
    stop();
  }

  console.log(`\n${fails ? "ПРОВАЛЕНО: " + fails + " из " + total : "Все " + total + " проверок пройдены"}`);
  process.exit(fails ? 1 : 0);
})();
