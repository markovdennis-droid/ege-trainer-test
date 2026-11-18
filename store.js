/* ============================================================
   Хранилище кодов доступа.

   Две реализации с одинаковым интерфейсом:
     • PostgreSQL — если задана переменная окружения DATABASE_URL;
     • файл data/codes.json — если не задана (локальная разработка).

   Интерфейс:
     init()                     — подготовить хранилище (создать таблицу)
     createCode(code, rec)      — записать новый код
     getCode(code)              — прочитать код без изменений
     activate(code)             — атомарно засчитать активацию
     listCodes(limit)           — список кодов для админки
     kind                       — "postgres" | "file", для логов

   Устойчивость к обрывам (вариант PostgreSQL): пул ловит событие "error"
   (иначе процесс падает), держит соединения живыми и один раз повторяет
   запрос ЧТЕНИЯ, если связь с базой моргнула. Записи и всё, что связано
   с платежами, не повторяются — повтор там опаснее ошибки.
   ============================================================ */

const fs = require("fs");
const path = require("path");

const CODES_FILE = process.env.CODES_FILE || path.join(__dirname, "data", "codes.json");

/* Сводка по прогрессу ученика. Снимок прогресса — это то, что пишет
   браузер: { stats: { <предмет>: { <тема>: {pts,max,tasks,full} } } }.
   Чужие и повреждённые поля молча пропускаем: преподавательский журнал
   не должен падать из-за одного испорченного снимка. */
function summarizeProgress(data) {
  const out = { name: null, stats: { tasks: 0, full: 0, pts: 0, max: 0, bySubject: {} }, weak: [] };
  if (!data || typeof data !== "object") return out;
  const st = data.stats;
  if (!st || typeof st !== "object") return out;
  if (typeof st._name === "string") out.name = st._name.trim().slice(0, 100) || null;

  const topics = [];
  for (const subj of Object.keys(st)) {
    if (subj.startsWith("_")) continue;
    const byTopic = st[subj];
    if (!byTopic || typeof byTopic !== "object") continue;
    const acc = { tasks: 0, full: 0, pts: 0, max: 0 };
    for (const topic of Object.keys(byTopic)) {
      const t = byTopic[topic];
      if (!t || typeof t !== "object") continue;
      const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
      acc.tasks += n(t.tasks); acc.full += n(t.full);
      acc.pts += n(t.pts);     acc.max += n(t.max);
      if (n(t.max) >= 5) topics.push({ subject: subj, topic, pts: n(t.pts), max: n(t.max), tasks: n(t.tasks) });
    }
    out.stats.bySubject[subj] = acc;
    out.stats.tasks += acc.tasks; out.stats.full += acc.full;
    out.stats.pts += acc.pts;     out.stats.max += acc.max;
  }

  /* Слабые темы: ниже 60 % от максимума. Порог по 5 баллам отсекает
     темы, где решено одно задание — по ним выводов не делаем. */
  out.weak = topics
    .map(t => ({ ...t, share: t.max ? t.pts / t.max : 0 }))
    .filter(t => t.share < 0.6)
    .sort((a, b) => a.share - b.share)
    .slice(0, 5);
  return out;
}


/* ---------- результаты активации ---------- */
const OK = "ok";
const NOT_FOUND = "not_found";
const EXPIRED = "expired";
const USED_UP = "used_up";

/* ============================================================
   Реализация на PostgreSQL
   ============================================================ */
function pgStore(connectionString) {
  const { Pool } = require("pg");

  // Railway: внутренний адрес (*.railway.internal) идёт без SSL,
  // внешний (*.proxy.rlwy.net) — с SSL. Определяем автоматически,
  // при необходимости можно переопределить переменной PGSSL=on|off.
  let ssl = false;
  const forced = (process.env.PGSSL || "").toLowerCase();
  if (forced === "on") ssl = { rejectUnauthorized: false };
  else if (forced === "off") ssl = false;
  else if (/sslmode=require/.test(connectionString) || /proxy\.rlwy\.net|\.render\.com|neon\.tech|supabase/.test(connectionString))
    ssl = { rejectUnauthorized: false };

  /* Сколько соединений держать. Одно действие ученика — два-три запроса;
     пяти соединений хватало на десятки человек одновременно, на сотни
     нужно больше. Потолок задаёт тариф базы: если она отвечает
     «too many connections», уменьшите PG_POOL_MAX. */
  const POOL_MAX = Math.min(50, Math.max(2, parseInt(process.env.PG_POOL_MAX || "15", 10) || 15));
  const pool = new Pool({
    connectionString, ssl, max: POOL_MAX,
    /* Сколько ждать соединения, прежде чем признать базу недоступной.
       Без этого запрос может висеть минутами, и ученик смотрит на крутилку. */
    connectionTimeoutMillis: 10000,
    /* Простаивающее соединение закрываем сами, не дожидаясь, пока его
       молча оборвёт сеть или сама база. */
    idleTimeoutMillis: 30000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000
  });

  /* Обрыв простаивающего соединения — обычное дело в облаке: перезапуск базы,
     разрыв в приватной сети. Без этого обработчика Node считает событие "error"
     на пуле необработанным и роняет процесс целиком.
     Пишем в stderr, а не через console.error: тот перехвачен мониторингом, и
     каждый рядовой обрыв уходил бы уведомлением в Telegram. В логах видно. */
  pool.on("error", e => {
    process.stderr.write("postgres: соединение оборвано (" + (e && (e.code || e.message)) + ")\n");
  });

  /* Сбои, после которых имеет смысл повторить запрос: сеть отвалилась,
     база перезапускается, соединение закрыто с той стороны. */
  const TRANSIENT = new Set([
    "ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EHOSTUNREACH",
    "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
    "57P01",  // administrator_shutdown
    "57P02",  // crash_shutdown
    "57P03",  // cannot_connect_now
    "08000", "08003", "08006"  // ошибки соединения
  ]);
  function isTransient(e) {
    if (!e) return false;
    if (TRANSIENT.has(e.code)) return true;
    return /Connection terminated|timeout exceeded|connection error|server closed the connection/i.test(String(e.message || ""));
  }

  /* Запрос ТОЛЬКО ДЛЯ ЧТЕНИЯ с одним повтором: краткий обрыв связи не должен
     превращаться в ошибку на экране ученика. Повторять можно потому, что
     чтение ничего не меняет.
     Записи, активации кодов и всё, что касается платежей, идут через
     pool.query напрямую и НЕ повторяются: повтор там грозит задвоением —
     второй активацией, вторым начислением, вторым кодом за один платёж. */
  async function readQuery(text, params) {
    try {
      return await pool.query(text, params);
    } catch (e) {
      if (!isTransient(e)) throw e;
      process.stderr.write("postgres: повтор чтения после " + (e.code || e.message) + "\n");
      await new Promise(r => setTimeout(r, 300));
      return pool.query(text, params);
    }
  }

  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS access_codes (
        code             TEXT PRIMARY KEY,
        subjects         JSONB       NOT NULL DEFAULT '[]'::jsonb,
        created          TIMESTAMPTZ NOT NULL DEFAULT now(),
        activations      INTEGER     NOT NULL DEFAULT 0,
        max_activations  INTEGER,
        expires          TIMESTAMPTZ,
        last_used        TIMESTAMPTZ,
        note             TEXT,
        session          INTEGER     NOT NULL DEFAULT 0
      )
    `);
    // Старым базам колонку добавляем отдельно.
    await pool.query(`ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS session INTEGER NOT NULL DEFAULT 0`);
    // Счётчик проверок нейросетью: считаем на сервере, браузеру не доверяем.
    await pool.query(`ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS ai_used INTEGER NOT NULL DEFAULT 0`);
    // Докупленные проверки: прибавляются к базовому лимиту, расход не обнуляют.
    await pool.query(`ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS ai_extra INTEGER NOT NULL DEFAULT 0`);
    /* Ревизия счётчика проверок (сборка 909): растёт при каждом списании, возврате и докупке.
       По ней клиент отличает свежий остаток от запоздавшего ответа. */
    await pool.query(`ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS ai_rev INTEGER NOT NULL DEFAULT 0`);
    // Прогресс ученика: одна строка на код.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS progress (
        code     TEXT PRIMARY KEY REFERENCES access_codes(code) ON DELETE CASCADE,
        data     JSONB       NOT NULL DEFAULT '{}'::jsonb,
        updated  TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    /* Суточные срезы прогресса (сборка 2026-10-26). Храним итог за день
       по каждому ученику, чтобы в журнале отвечать на вопрос «что
       изменилось за неделю». Снимок прогресса один и перезаписывается,
       а вычесть прошлое из настоящего без истории нечем. Строка — пара
       сотен байт, на класс в год это копейки. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS progress_daily (
        code  TEXT  NOT NULL REFERENCES access_codes(code) ON DELETE CASCADE,
        day   DATE  NOT NULL DEFAULT current_date,
        stats JSONB NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (code, day)
      )
    `);

    /* Версия снимка прогресса (сборка 909): запись принимается, только если клиент
       основывался на текущей версии. Существующий прогресс сохраняется с версией 0. */
    await pool.query(`ALTER TABLE progress ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`CREATE INDEX IF NOT EXISTS access_codes_created_idx ON access_codes (created DESC)`);
    /* Журнал расхождений: что поставил себе ученик и что — виртуальный
       учитель. Ответы и персональные данные не пишем, только номера и баллы:
       по этому журналу видно, завышает модель или занижает. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_verdicts (
        id         BIGSERIAL PRIMARY KEY,
        at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        task_id    TEXT    NOT NULL,
        task_n     INTEGER NOT NULL,
        ai_score   INTEGER NOT NULL,
        max_score  INTEGER NOT NULL,
        self_score INTEGER,
        answer_len INTEGER
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS ai_verdicts_at ON ai_verdicts (at DESC)`);
    /* Несогласия с оценкой виртуального учителя: заявки на разбор.
       Оценку не меняют — её смотрит живой человек. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_disputes (
        id         BIGSERIAL PRIMARY KEY,
        at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        code       TEXT,
        task_id    TEXT    NOT NULL,
        task_n     INTEGER,
        answer     TEXT,
        ai_score   INTEGER,
        self_score INTEGER,
        max_score  INTEGER,
        summary    TEXT,
        criteria   JSONB,
        comment    TEXT,
        handled    BOOLEAN NOT NULL DEFAULT false
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS ai_disputes_at ON ai_disputes (at DESC)`);
    /* Балл, который ученик поставил себе сам, не согласившись с моделью.
       Колонка появилась позже таблицы — досоздаём на старых базах. */
    await pool.query(`ALTER TABLE ai_disputes ADD COLUMN IF NOT EXISTS self_score INTEGER`);
    /* История работ ученика. Раньше билет жил в одном слоте в браузере:
       начал новый — к прошлому вернуться нельзя, а с чисткой кэша
       пропадало всё. Теперь каждая работа — отдельная запись, привязанная
       к коду доступа; в браузере остаётся копия для скорости. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS works (
        id       TEXT PRIMARY KEY,
        code     TEXT NOT NULL,
        created  TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated  TIMESTAMPTZ NOT NULL DEFAULT now(),
        kind     TEXT,
        subject  TEXT,
        title    TEXT,
        summary  JSONB,
        payload  JSONB
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS works_code ON works (code, updated DESC)`);
    // Расход на проверки нейросетью по дням: число проверок и токены.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_usage (
        day     DATE   PRIMARY KEY,
        checks  INTEGER NOT NULL DEFAULT 0,
        input   BIGINT  NOT NULL DEFAULT 0,
        output  BIGINT  NOT NULL DEFAULT 0
      )
    `);
    /* ---------- кабинет преподавателя ----------
       Преподаватель входит по своему коду, как ученик. Пароля нет
       намеренно: доступ ученика привязан к одному устройству, и пароль
       эту защиту снял бы (один логин спокойно делится на класс). */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS teachers (
        id         TEXT PRIMARY KEY,
        code       TEXT        NOT NULL UNIQUE,
        name       TEXT        NOT NULL,
        email      TEXT,
        created    TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used  TIMESTAMPTZ,
        active     BOOLEAN     NOT NULL DEFAULT TRUE
      )
    `);
    /* Ставка преподавателя: сколько ученик платит за одну проверенную
       работу части 2. NULL — ставка не назначена, работы на проверку
       преподавателю отправлять нельзя. Целые рубли: копейки в такой
       цене не нужны, а округление при расчёте комиссии только путало бы. */
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS price INTEGER`);
    /* Заявка и её разбор. Кабинет открывается не сразу: преподаватель
       оставляет заявку, владелец сайта её одобряет или отклоняет, и только
       после «одобрено» код уходит письмом. Значение по умолчанию —
       'approved': кабинеты, заведённые до модерации, остаются рабочими. */
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved'`);
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS years INTEGER`);
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS proof TEXT`);
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS about TEXT`);
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS decided TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS reason TEXT`);
    /* Витрина (сборка 2026-10-26). Преподаватель сам решает, брать ли
       новых учеников со стороны: иначе к занятому придёт пятнадцать
       человек, и он начнёт отказывать живым людям. По умолчанию выключено —
       кабинет заводят, чтобы вести своих. */
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS open BOOLEAN NOT NULL DEFAULT FALSE`);
    /* Бесплатная проверка своим ученикам (сборка 2026-11-16). Право даёт
       владелец сайта конкретному преподавателю; без него флажки у учеников
       не действуют. По умолчанию выключено: проверка в обход оплаты —
       это проверка без комиссии сайта, раздавать её всем подряд нельзя. */
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS free_allowed BOOLEAN NOT NULL DEFAULT FALSE`);
    /* Классы (сборка 2026-11-18). Папки в журнале преподавателя. У ученика
       класс хранится в student_links.group_name, как раньше «группа»; здесь —
       список названий, чтобы класс существовал и пока в нём никого нет. */
    await pool.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS classes JSONB NOT NULL DEFAULT '[]'::jsonb`);

    /* Оценки. Одна на пару ученик–преподаватель, менять можно: мнение
       после двадцатой работы честнее, чем после пятой. Ставит только тот,
       кому реально проверяли работы, — это проверяет сервер. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ratings (
        teacher_id TEXT        NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        code       TEXT        NOT NULL REFERENCES access_codes(code) ON DELETE CASCADE,
        stars      INTEGER     NOT NULL,
        at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (teacher_id, code)
      )
    `);
    /* Журнал снятых оценок: удалять молча нельзя — ни преподаватель, ни
       владелец сайта потом не вспомнят, что и почему убрали. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rating_removals (
        id         BIGSERIAL PRIMARY KEY,
        teacher_id TEXT        NOT NULL,
        code       TEXT        NOT NULL,
        stars      INTEGER     NOT NULL,
        reason     TEXT        NOT NULL,
        at         TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    /* Имя ученика. Преподаватель вписывает его в персональном приглашении
       заранее — до того, как ученик вообще зайдёт. Если не вписал, имя
       возьмётся из прогресса (ученик называет себя сам в кабинете). */
    await pool.query(`ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS student_name TEXT`);
    /* Приглашения: ссылка в группу или персональная. Отзыв, срок и
       ограничение числа подключений — обязательные требования ТЗ. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS invites (
        token      TEXT PRIMARY KEY,
        teacher_id TEXT        NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        group_name TEXT,
        name       TEXT,
        max_uses   INTEGER,
        uses       INTEGER     NOT NULL DEFAULT 0,
        expires    TIMESTAMPTZ,
        revoked    BOOLEAN     NOT NULL DEFAULT FALSE,
        created    TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS invites_teacher ON invites (teacher_id, created DESC)`);
    /* Связь ученик–преподаватель отдельной записью: так преподавателя можно
       сменить, не создавая ученику новый кабинет. Отключение не удаляет
       строку, а ставит left_at — история остаётся. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS student_links (
        id         BIGSERIAL PRIMARY KEY,
        code       TEXT        NOT NULL REFERENCES access_codes(code) ON DELETE CASCADE,
        teacher_id TEXT        NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        group_name TEXT,
        invite     TEXT,
        joined     TIMESTAMPTZ NOT NULL DEFAULT now(),
        left_at    TIMESTAMPTZ,
        UNIQUE (code, teacher_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS student_links_teacher ON student_links (teacher_id)`);
    /* Флажок «проверяю бесплатно» ставит преподаватель конкретному
       ученику. Действует, только пока у преподавателя есть free_allowed. */
    await pool.query(`ALTER TABLE student_links ADD COLUMN IF NOT EXISTS free BOOLEAN NOT NULL DEFAULT FALSE`);
    /* Докупленные проверки сверх дневного лимита бесплатных. Лежат на
       ученике, не сгорают и тратятся только в те дни, когда дневной лимит
       уже выбран. */
    await pool.query(`ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS free_extra INTEGER NOT NULL DEFAULT 0`);

    /* Купленные проверки у конкретного преподавателя. Пара «ученик +
       преподаватель»: сменит преподавателя — остаток не перейдёт, и это
       правильно, деньги платились за работу именно этого человека.
       price — цена последней покупки, по ней считается начисление. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS check_credits (
        code       TEXT        NOT NULL REFERENCES access_codes(code) ON DELETE CASCADE,
        teacher_id TEXT        NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        bought     INTEGER     NOT NULL DEFAULT 0,
        used       INTEGER     NOT NULL DEFAULT 0,
        price      INTEGER,
        updated    TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (code, teacher_id)
      )
    `);

    /* Работа, отправленная преподавателю. Единица — часть 2 целиком:
       все девять заданий одного билета, 17–25. Ученик платит за билет,
       преподаватель проверяет его целиком, как эксперт на экзамене.

       Сами задания лежат в items: текст, критерии, график, ответ ученика,
       максимум и — после проверки — балл и комментарий по каждому.
       Копией, а не ссылкой на банк: банк меняется, а проверенная работа
       должна читаться через год такой же, какой была. Цена и комиссия
       тоже снимком — иначе смена ставки задним числом переписала бы
       начисления. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS submissions (
        id          BIGSERIAL PRIMARY KEY,
        code        TEXT        NOT NULL REFERENCES access_codes(code) ON DELETE CASCADE,
        teacher_id  TEXT        NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        task_id     TEXT,
        task_no     INTEGER,
        subject     TEXT,
        question    TEXT,
        source_text TEXT,
        criteria    TEXT,
        graph       TEXT,
        answer      TEXT,
        max_score   INTEGER,
        price       INTEGER     NOT NULL,
        fee         INTEGER     NOT NULL,
        score       INTEGER,
        comment     TEXT,
        status      TEXT        NOT NULL DEFAULT 'queued',
        created     TIMESTAMPTZ NOT NULL DEFAULT now(),
        checked     TIMESTAMPTZ
      )
    `);
    /* Исправление проверки (сборка 2026-10-26): прежняя версия разбора
       не затирается, а уезжает в revisions — преподаватель может
       ошибиться, но ученик уже прочитал первый вариант. */
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS revisions JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS revised TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS graph TEXT`);
    /* Задания билета одной строкой. Старые работы (одно задание на строку)
       остаются с пустым items и читаются по-прежнему. */
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS items JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS var_no INTEGER`);
    /* Работа отправлена за докупленную проверку, а не в счёт дневного
       лимита бесплатных: в дневной счётчик такие не входят. */
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS extra BOOLEAN NOT NULL DEFAULT FALSE`);
    /* Работа целиком не привязана к одному заданию: снимаем старые NOT NULL. */
    await pool.query(`ALTER TABLE submissions ALTER COLUMN task_id DROP NOT NULL`);
    await pool.query(`ALTER TABLE submissions ALTER COLUMN answer DROP NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS submissions_queue ON submissions (teacher_id, status, created)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS submissions_student ON submissions (code, created DESC)`);

    /* Выплаты преподавателям. Деньги за проверки приходят на счёт
       владельца сайта, он выплачивает долю преподавателя вручную и
       отмечает выплату здесь. Строка — одна выплата, а не состояние:
       так видно историю, а «сколько должен» считается вычитанием. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS payouts (
        id         BIGSERIAL PRIMARY KEY,
        teacher_id TEXT        NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        amount     INTEGER     NOT NULL,
        note       TEXT,
        at         TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS payouts_teacher ON payouts (teacher_id, at DESC)`);

    // Учёт обработанных платежей — чтобы повторный вебхук не выдал второй код.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS processed_payments (
        payment_id TEXT PRIMARY KEY,
        code       TEXT,
        created    TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
  }

  /* Платёж считается обработанным, только когда к нему привязан код
     (выдача завершена). Строка без кода — незавершённая попытка. */
  async function wasPaymentProcessed(paymentId) {
    const { rows } = await readQuery(
      "SELECT 1 FROM processed_payments WHERE payment_id = $1 AND code IS NOT NULL", [paymentId]);
    return rows.length > 0;
  }
  async function markPaymentProcessed(paymentId, code) {
    await pool.query(
      "UPDATE processed_payments SET code = $2 WHERE payment_id = $1", [paymentId, code]);
  }
  /* Занять платёж ДО выдачи кода. true — заняли мы, false — уже занят.
     Две одновременные доставки вебхука не смогут выдать два кода.
     Если предыдущая попытка зависла (процесс упал до отметки) и ей больше
     10 минут, её можно занять заново — так платёж не теряется. */
  async function claimPayment(paymentId) {
    const { rows } = await pool.query(
      `INSERT INTO processed_payments (payment_id) VALUES ($1)
       ON CONFLICT (payment_id) DO UPDATE SET created = now()
         WHERE processed_payments.code IS NULL
           AND processed_payments.created < now() - interval '10 minutes'
       RETURNING payment_id`, [paymentId]);
    return rows.length > 0;
  }
  /* Выдача результата платежа одной транзакцией:
       newCode: { code, rec } — создать код доступа и отметить платёж;
       aiPack:  { code, checks } — начислить проверки и отметить платёж.
     Если для этого платежа код уже был создан (прошлая попытка упала
     между созданием и отметкой), возвращаем его с recovered:true. */
  async function fulfillPayment(paymentId, { newCode, aiPack, tutorPack, pack, freeExtra }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let result = null;
      if (newCode) {
        const prev = await client.query(
          "SELECT * FROM access_codes WHERE note LIKE $1 LIMIT 1", ["yookassa:" + paymentId + "%"]);
        if (prev.rows[0]) {
          result = { ...rowToRec(prev.rows[0]), recovered: true };
        } else {
          const ins = await client.query(
            `INSERT INTO access_codes (code, subjects, created, activations, max_activations, expires, note)
             VALUES ($1, $2::jsonb, now(), 0, $3, $4, $5)
             ON CONFLICT (code) DO NOTHING RETURNING *`,
            [newCode.code, JSON.stringify(newCode.rec.subjects || []),
             newCode.rec.maxActivations ?? null, newCode.rec.expires || null, newCode.rec.note || null]);
          if (!ins.rows[0]) { await client.query("ROLLBACK"); return null; }   // коллизия ключа — вызывающий повторит
          result = rowToRec(ins.rows[0]);
        }
        await client.query("UPDATE processed_payments SET code = $2 WHERE payment_id = $1", [paymentId, result.code]);
      } else if (aiPack) {
        /* Счётчик начинается заново, остаток переносится (см. addAiChecks). */
        const upd = await client.query(
          "UPDATE access_codes SET ai_extra = ai_extra - ai_used + $2, ai_used = 0, ai_rev = ai_rev + 1 " +
          "WHERE code = $1 RETURNING ai_used, ai_extra, ai_rev",
          [aiPack.code, aiPack.checks]);
        result = upd.rows[0] ? { used: upd.rows[0].ai_used, extra: upd.rows[0].ai_extra, rev: upd.rows[0].ai_rev } : null;
        await client.query("UPDATE processed_payments SET code = $2 WHERE payment_id = $1", [paymentId, aiPack.code]);
      } else if (pack) {
        /* Пакет кодов: вся партия создаётся одной транзакцией. Либо все коды
           появились, либо ни одного — половина партии хуже, чем ничего:
           покупатель заплатил за класс, а получил бы часть.
           Повторная доставка вебхука находит уже выданные по примечанию
           и возвращает их, а не выписывает вторую партию. */
        const prev = await client.query(
          "SELECT code FROM access_codes WHERE note LIKE $1 ORDER BY created",
          ["pack:" + paymentId + "%"]);
        if (prev.rows.length) {
          result = { codes: prev.rows.map(r => r.code), recovered: true };
        } else {
          const made = [];
          for (const code of pack.codes) {
            const ins = await client.query(
              `INSERT INTO access_codes (code, subjects, created, activations, max_activations, expires, note)
               VALUES ($1, $2::jsonb, now(), 0, $3, $4, $5)
               ON CONFLICT (code) DO NOTHING RETURNING code`,
              [code, JSON.stringify(pack.rec.subjects || []),
               pack.rec.maxActivations ?? null, pack.rec.expires || null, pack.rec.note || null]);
            if (!ins.rows[0]) { await client.query("ROLLBACK"); return null; }  // коллизия ключа — вызывающий повторит
            made.push(ins.rows[0].code);
          }
          result = { codes: made };
        }
        await client.query("UPDATE processed_payments SET code = $2 WHERE payment_id = $1",
                           [paymentId, result.codes[0] || null]);
      } else if (tutorPack) {
        /* Проверки у живого преподавателя. Начисляем в той же транзакции,
           где отмечается платёж: оплата и проверки появляются вместе. */
        result = await creditsAdd(client, tutorPack.code, tutorPack.teacherId,
                                  tutorPack.count, tutorPack.price);
        await client.query("UPDATE processed_payments SET code = $2 WHERE payment_id = $1",
                           [paymentId, tutorPack.code]);
      } else if (freeExtra) {
        /* Докупленные проверки сверх дневного лимита бесплатных. */
        const upd = await client.query(
          "UPDATE access_codes SET free_extra = free_extra + $2 WHERE code = $1 RETURNING free_extra",
          [freeExtra.code, Number(freeExtra.count)]);
        result = upd.rows[0] ? { extra: Number(upd.rows[0].free_extra) } : null;
        await client.query("UPDATE processed_payments SET code = $2 WHERE payment_id = $1",
                           [paymentId, freeExtra.code]);
      }
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  /* Если выдача кода сорвалась — освобождаем, чтобы повтор вебхука сработал. */
  async function releasePayment(paymentId) {
    await pool.query(
      "DELETE FROM processed_payments WHERE payment_id = $1 AND code IS NULL", [paymentId]);
  }

  function rowToRec(r) {
    if (!r) return null;
    return {
      code: r.code,
      subjects: r.subjects || [],
      created: r.created ? r.created.toISOString() : null,
      activations: r.activations,
      maxActivations: r.max_activations,
      session: r.session || 0,
      aiUsed: r.ai_used || 0,
      aiExtra: r.ai_extra || 0,
      aiRev: r.ai_rev || 0,
      freeExtra: r.free_extra || 0,
      expires: r.expires ? r.expires.toISOString() : null,
      lastUsed: r.last_used ? r.last_used.toISOString() : null,
      note: r.note || null,
      studentName: r.student_name || null
    };
  }

  async function createCode(code, rec) {
    const { rows } = await pool.query(
      `INSERT INTO access_codes (code, subjects, created, activations, max_activations, expires, note)
       VALUES ($1, $2::jsonb, now(), 0, $3, $4, $5)
       ON CONFLICT (code) DO NOTHING
       RETURNING *`,
      [
        code,
        JSON.stringify(rec.subjects || []),
        rec.maxActivations ?? null,
        rec.expires || null,
        rec.note || null
      ]
    );
    return rowToRec(rows[0]);
  }

  async function getCode(code) {
    const { rows } = await readQuery(`SELECT * FROM access_codes WHERE code = $1`, [code]);
    return rowToRec(rows[0]);
  }

  /* Одним запросом: увеличиваем счётчик только если код действителен.
     Так два одновременных запроса не смогут пробить лимит активаций. */
  async function activate(code) {
    const { rows } = await pool.query(
      `UPDATE access_codes
          SET activations = activations + 1,
              session     = session + 1,
              last_used   = now()
        WHERE code = $1
          AND (expires IS NULL OR expires > now())
          AND (max_activations IS NULL OR activations < max_activations)
        RETURNING *`,
      [code]
    );
    if (rows[0]) return { status: OK, rec: rowToRec(rows[0]) };

    // Не обновилось — разбираемся почему, чтобы показать внятную ошибку.
    const rec = await getCode(code);
    if (!rec) return { status: NOT_FOUND };
    if (rec.expires && new Date(rec.expires).getTime() <= Date.now())
      return { status: EXPIRED, rec };
    return { status: USED_UP, rec };
  }

  async function listCodes(limit = 200) {
    const { rows } = await readQuery(
      `SELECT * FROM access_codes ORDER BY created DESC LIMIT $1`,
      [limit]
    );
    return rows.map(rowToRec);
  }

  async function close() {
    await pool.end();
  }

  async function currentSession(code) {
    const { rows } = await readQuery(`SELECT session FROM access_codes WHERE code = $1`, [code]);
    return rows[0] ? rows[0].session : null;
  }

  /* Замена кода доступа: старый перестаёт работать, новый получает те же
     предметы и весь накопленный прогресс. Нужна при утечке ссылки. */
  async function replaceCode(oldCode, newCode) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT * FROM access_codes WHERE code = $1`, [oldCode]);
      if (!rows[0]) { await client.query("ROLLBACK"); return null; }
      const r = rows[0];
      await client.query(
        `INSERT INTO access_codes (code, subjects, created, activations, max_activations, expires, note, session, ai_used, ai_extra, ai_rev, free_extra)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [newCode, JSON.stringify(r.subjects), r.created, r.activations,
         r.max_activations, r.expires, r.note, (r.session || 0) + 1, r.ai_used || 0, r.ai_extra || 0, r.ai_rev || 0,
         r.free_extra || 0]
      );
      await client.query(
        `INSERT INTO progress (code, data, updated, version)
         SELECT $1, data, now(), version FROM progress WHERE code = $2`,
        [newCode, oldCode]
      );
      await client.query(`DELETE FROM access_codes WHERE code = $1`, [oldCode]);
      await client.query("COMMIT");
      return { code: newCode, subjects: r.subjects, session: (r.session || 0) + 1 };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async function getProgress(code) {
    const { rows } = await readQuery(`SELECT data FROM progress WHERE code = $1`, [code]);
    return rows[0] ? rows[0].data : null;
  }
  /* Снимок прогресса вместе с версией. Нет строки — версия 0. */
  async function getProgressVersioned(code) {
    const { rows } = await readQuery(`SELECT data, version FROM progress WHERE code = $1`, [code]);
    return rows[0] ? { data: rows[0].data, version: rows[0].version || 0 } : { data: null, version: 0 };
  }

  /* Прежняя безусловная запись: оставлена для совместимости, маршруты её больше не используют. */
  /* Срез за сегодня. Сбой здесь не должен ронять сохранение прогресса:
     история в журнале полезна, но ответы ученика важнее. */
  async function snapDaily(code, data) {
    try {
      await pool.query(
        `INSERT INTO progress_daily (code, day, stats) VALUES ($1, current_date, $2)
           ON CONFLICT (code, day) DO UPDATE SET stats = EXCLUDED.stats`,
        [code, summarizeProgress(data).stats]);
    } catch (e) {
      process.stderr.write("Суточный срез прогресса: " + e.message + "\n");
    }
  }

  async function saveProgress(code, data) {
    await pool.query(
      `INSERT INTO progress (code, data, updated, version) VALUES ($1, $2, now(), 1)
         ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated = now(), version = progress.version + 1`,
      [code, data]
    );
    await snapDaily(code, data);
  }

  /* Условная запись (сборка 909): одним запросом, атомарно. Снимок принимается,
     только если текущая версия равна baseVersion; версия увеличивается на 1.
     Иначе ничего не меняется и возвращается текущее состояние сервера. */
  async function saveProgressIf(code, data, baseVersion) {
    const base = Number(baseVersion) || 0;
    const { rows } = await pool.query(
      `INSERT INTO progress (code, data, updated, version) VALUES ($1, $2, now(), $3::int + 1)
         ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated = now(), version = progress.version + 1
         WHERE progress.version = $3::int
       RETURNING version`,
      [code, data, base]
    );
    if (rows[0]) { await snapDaily(code, data); return { ok: true, version: rows[0].version }; }
    const cur = await getProgressVersioned(code);
    return { ok: false, version: cur.version, data: cur.data };
  }

  /* Сброс статистики: пустой снимок и новая версия. Запоздавшие записи
     со старой версией после этого отклоняются и не возвращают удалённое. */
  async function resetProgress(code) {
    const { rows } = await pool.query(
      `INSERT INTO progress (code, data, updated, version) VALUES ($1, '{}'::jsonb, now(), 1)
         ON CONFLICT (code) DO UPDATE SET data = '{}'::jsonb, updated = now(), version = progress.version + 1
       RETURNING version`,
      [code]
    );
    return rows[0] ? rows[0].version : 0;
  }

  /* ---------- проверки нейросетью ----------
     Занять проверку одним запросом: увеличиваем счётчик, только если
     лимит не исчерпан. Так два одновременных запроса не пролезут. */
  /* base — лимит, входящий в доступ; сверх него действуют докупленные. */
  async function takeAiCheck(code, base) {
    const { rows } = await pool.query(
      "UPDATE access_codes SET ai_used = ai_used + 1, ai_rev = ai_rev + 1 WHERE code = $1 AND ai_used < ($2 + ai_extra) " +
      "RETURNING ai_used, ai_extra, ai_rev", [code, base]);
    if (!rows.length) {
      const cur = await readQuery("SELECT ai_used, ai_extra, ai_rev FROM access_codes WHERE code = $1", [code]);
      const r = cur.rows[0] || {};
      return { ok: false, used: r.ai_used ?? base, extra: r.ai_extra || 0, rev: r.ai_rev || 0 };
    }
    return { ok: true, used: rows[0].ai_used, extra: rows[0].ai_extra || 0, rev: rows[0].ai_rev || 0 };
  }
  /* Вернуть проверку в лимит, если модель не ответила. */
  async function refundAiCheck(code) {
    const { rows } = await pool.query(
      "UPDATE access_codes SET ai_used = GREATEST(ai_used - 1, 0), ai_rev = ai_rev + 1 WHERE code = $1 RETURNING ai_used", [code]);
    return rows.length ? rows[0].ai_used : 0;
  }
  async function aiUsed(code) {
    const { rows } = await readQuery("SELECT ai_used FROM access_codes WHERE code = $1", [code]);
    return rows.length ? rows[0].ai_used : 0;
  }
  /* Докупка: прибавляем к лимиту, историю расхода не трогаем. */
/* При докупке счётчик проверок начинается заново: израсходованные
   списываются, а остаток переносится в новый пакет. Ученик видит
   «израсходовано 0 из N», а не накопительный итог за всё время.
   Остаток при этом не теряется: extra_new = extra - used + куплено. */
  async function addAiChecks(code, n) {
    const { rows } = await pool.query(
      "UPDATE access_codes SET ai_extra = ai_extra - ai_used + $2, ai_used = 0, ai_rev = ai_rev + 1 " +
      "WHERE code = $1 RETURNING ai_used, ai_extra, ai_rev", [code, n]);
    return rows.length ? { used: rows[0].ai_used, extra: rows[0].ai_extra, rev: rows[0].ai_rev } : null;
  }

  /* Записать расход одной проверки. */
  async function bumpAiUsage(input, output) {
    await pool.query(
      `INSERT INTO ai_usage (day, checks, input, output) VALUES (CURRENT_DATE, 1, $1, $2)
       ON CONFLICT (day) DO UPDATE SET checks = ai_usage.checks + 1,
         input = ai_usage.input + EXCLUDED.input, output = ai_usage.output + EXCLUDED.output`,
      [input || 0, output || 0]);
  }
  /* Расход: за сегодня, за 30 дней и за всё время. */
  async function aiUsageStats() {
    const { rows } = await readQuery(
      `SELECT
         COALESCE(SUM(checks) FILTER (WHERE day = CURRENT_DATE), 0) AS t_checks,
         COALESCE(SUM(input)  FILTER (WHERE day = CURRENT_DATE), 0) AS t_in,
         COALESCE(SUM(output) FILTER (WHERE day = CURRENT_DATE), 0) AS t_out,
         COALESCE(SUM(checks) FILTER (WHERE day > CURRENT_DATE - 30), 0) AS m_checks,
         COALESCE(SUM(input)  FILTER (WHERE day > CURRENT_DATE - 30), 0) AS m_in,
         COALESCE(SUM(output) FILTER (WHERE day > CURRENT_DATE - 30), 0) AS m_out,
         COALESCE(SUM(checks), 0) AS a_checks,
         COALESCE(SUM(input),  0) AS a_in,
         COALESCE(SUM(output), 0) AS a_out
       FROM ai_usage`);
    const r = rows[0] || {};
    const num = v => Number(v || 0);
    return {
      today: { checks: num(r.t_checks), input: num(r.t_in), output: num(r.t_out) },
      month: { checks: num(r.m_checks), input: num(r.m_in), output: num(r.m_out) },
      total: { checks: num(r.a_checks), input: num(r.a_in), output: num(r.a_out) }
    };
  }

  /* ---------- журнал расхождений ---------- */
  async function logVerdict(v) {
    await pool.query(
      `INSERT INTO ai_verdicts (task_id, task_n, ai_score, max_score, self_score, answer_len)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [v.taskId, v.taskN, v.aiScore, v.maxScore, v.selfScore ?? null, v.answerLen ?? null]);
  }
  /* Самооценка может прийти позже балла модели — дописываем её к последней
     записи по этому заданию, если она ещё пустая. */
  async function attachSelfScore(taskId, selfScore) {
    await pool.query(
      `UPDATE ai_verdicts SET self_score = $2
       WHERE id = (SELECT id FROM ai_verdicts WHERE task_id = $1 AND self_score IS NULL
                   ORDER BY at DESC LIMIT 1)`, [taskId, selfScore]);
  }

  /* ---------- история работ ----------
     Работа опознаётся парой «код + id»: чужую по одному id не открыть.
     Храним не больше WORKS_KEEP последних на код — иначе база растёт
     бесконечно, а дальше тридцатой работы всё равно никто не смотрит. */
  const WORKS_KEEP = Math.max(5, Number(process.env.WORKS_KEEP || 40));

  async function workSave(w) {
    await pool.query(
      `INSERT INTO works (id, code, kind, subject, title, summary, payload)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)
       ON CONFLICT (id) DO UPDATE
         SET updated = now(), title = EXCLUDED.title,
             summary = EXCLUDED.summary, payload = EXCLUDED.payload
       WHERE works.code = EXCLUDED.code`,
      [w.id, w.code, w.kind || null, w.subject || null, w.title || null,
       JSON.stringify(w.summary || {}), JSON.stringify(w.payload || {})]);
    /* Подрезаем хвост этого ученика, а не всю таблицу. */
    await pool.query(
      `DELETE FROM works WHERE code = $1 AND id NOT IN (
         SELECT id FROM works WHERE code = $1 ORDER BY updated DESC LIMIT $2)`,
      [w.code, WORKS_KEEP]);
    return true;
  }
  /* Список — без payload: он тяжёлый, а для карточек не нужен. */
  async function worksOf(code, limit = 40) {
    const { rows } = await readQuery(
      `SELECT id, created, updated, kind, subject, title, summary
         FROM works WHERE code = $1 ORDER BY updated DESC LIMIT $2`,
      [code, Math.min(100, Math.max(1, limit))]);
    return rows;
  }
  async function workGet(code, id) {
    const { rows } = await readQuery(
      `SELECT id, created, updated, kind, subject, title, summary, payload
         FROM works WHERE code = $1 AND id = $2`, [code, id]);
    return rows[0] || null;
  }
  async function workDelete(code, id) {
    const { rowCount } = await pool.query(
      `DELETE FROM works WHERE code = $1 AND id = $2`, [code, id]);
    return rowCount > 0;
  }

  /* ---------- несогласие с оценкой ----------
     Заявка на разбор, а не отмена балла: оценка остаётся прежней, пока
     живой человек не посмотрит. Храним весь контекст проверки — ответ
     ученика живёт только у него в браузере и пропадает с первой же
     новой попыткой, а без ответа разбирать нечего. */
  async function disputeAdd(d) {
    const { rows } = await pool.query(
      `INSERT INTO ai_disputes (code, task_id, task_n, answer, ai_score, self_score, max_score, summary, criteria, comment)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10) RETURNING id, at`,
      [d.code || null, d.taskId, d.taskN ?? null, d.answer || null,
       d.aiScore ?? null, d.selfScore ?? null, d.maxScore ?? null, d.summary || null,
       JSON.stringify(d.criteria || []), d.comment || null]);
    return rows[0] || null;
  }
  /* Сколько заявок по этому заданию у этого ученика за последний час:
     двойное нажатие и повторная отправка одного и того же не должны
     плодить записи. */
  async function disputeRecent(code, taskId, minutes = 60) {
    const { rows } = await readQuery(
      `SELECT COUNT(*)::int AS n FROM ai_disputes
        WHERE code = $1 AND task_id = $2 AND at > now() - ($3 || ' minutes')::interval`,
      [code || null, taskId, String(minutes)]);
    return Number((rows[0] || {}).n || 0);
  }
  async function disputesList(limit = 50) {
    const { rows } = await readQuery(
      `SELECT id, at, code, task_id, task_n, answer, ai_score, self_score, max_score, summary, criteria, comment, handled
         FROM ai_disputes ORDER BY at DESC LIMIT $1`, [Math.min(500, Math.max(1, limit))]);
    return rows;
  }
  async function disputeHandled(id, handled = true) {
    const { rowCount } = await pool.query(
      `UPDATE ai_disputes SET handled = $2 WHERE id = $1`, [id, !!handled]);
    return rowCount > 0;
  }
  async function verdictStats(days = 30) {
    const { rows } = await readQuery(
      `SELECT task_n,
              COUNT(*)::int AS n,
              COUNT(self_score)::int AS with_self,
              COUNT(*) FILTER (WHERE self_score = ai_score)::int AS same,
              COUNT(*) FILTER (WHERE self_score > ai_score)::int AS self_higher,
              COUNT(*) FILTER (WHERE self_score < ai_score)::int AS ai_higher,
              ROUND(AVG(ai_score)::numeric, 2)::float AS avg_ai,
              ROUND(AVG(self_score)::numeric, 2)::float AS avg_self
         FROM ai_verdicts WHERE at > now() - ($1 || ' days')::interval
        GROUP BY task_n ORDER BY task_n`, [String(days)]);
    return rows;
  }

  /* ---------- сводка по ученикам ----------
     Для суточного отчёта: сколько кодов выдано, сколько ещё действует,
     сколько человек реально заходило. Служебные коды с пометкой «тест»
     не считаем — так же, как их не считает счётчик на главной. */
  async function usersStats() {
    const { rows } = await readQuery(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE expires IS NULL OR expires > now())::int AS active,
        COUNT(*) FILTER (WHERE activations > 0)::int AS activated,
        COUNT(*) FILTER (WHERE last_used > now() - interval '1 day')::int AS day,
        COUNT(*) FILTER (WHERE last_used > now() - interval '7 days')::int AS week,
        COUNT(*) FILTER (WHERE created > now() - interval '1 day')::int AS new_day
      FROM access_codes
      WHERE note IS NULL OR note !~* '(тест|test)'`);
    const r = rows[0] || {};
    const n = v => Number(v || 0);
    return { total: n(r.total), active: n(r.active), activated: n(r.activated),
             day: n(r.day), week: n(r.week), newDay: n(r.new_day) };
  }

  /* ============================================================
     КАБИНЕТ ПРЕПОДАВАТЕЛЯ

     Коды и токены генерирует сервер и передаёт сюда готовыми — как и
     с кодами доступа. Хранилище само ничего не придумывает.
     ============================================================ */

  async function teacherCreate({ id, code, name, email, status, years, proof, about }) {
    const { rows } = await pool.query(
      `INSERT INTO teachers (id, code, name, email, status, years, proof, about)
       VALUES ($1,$2,$3,$4,COALESCE($5,'approved'),$6,$7,$8) RETURNING *`,
      [id, code, name, email || null, status || null,
       years == null ? null : Number(years), proof || null, about || null]);
    return teacherRow(rows[0]);
  }

  function teacherRow(r) {
    if (!r) return null;
    return {
      id: r.id, code: r.code, name: r.name, email: r.email || null,
      price: r.price == null ? null : Number(r.price),
      status: r.status || "approved",
      years: r.years == null ? null : Number(r.years),
      proof: r.proof || null, about: r.about || null,
      reason: r.reason || null,
      active: r.active !== false,
      open: r.open === true,
      freeAllowed: r.free_allowed === true,
      classes: Array.isArray(r.classes) ? r.classes : [],
      created: r.created ? r.created.toISOString() : null,
      decided: r.decided ? r.decided.toISOString() : null,
      lastUsed: r.last_used ? r.last_used.toISOString() : null
    };
  }

  /* Вход преподавателя. Отметку о входе ставим здесь же: по ней видно,
     пользуется человек кабинетом или код выдан впустую. */
  async function teacherByCode(code) {
    const { rows } = await pool.query(
      `UPDATE teachers SET last_used = now()
       WHERE code = $1 AND active AND status = 'approved' RETURNING *`, [code]);
    return teacherRow(rows[0]);
  }

  /* Регистрация по почте. Повторный ввод той же почты НЕ создаёт второй
     кабинет: возвращаем существующий. Иначе преподаватель, потерявший
     письмо, завёл бы себе пустого двойника и потерял учеников.
     Почту храним как есть, а ищем без учёта регистра. */
  async function teacherByEmail(email) {
    const { rows } = await readQuery(
      `SELECT * FROM teachers WHERE lower(email) = lower($1) ORDER BY created LIMIT 1`, [email]);
    return teacherRow(rows[0]);
  }

  /* Новый код взамен утёкшего. Ученики, приглашения и связи не трогаем. */
  async function teacherSetCode(id, code) {
    const { rows } = await pool.query(
      `UPDATE teachers SET code = $2 WHERE id = $1 RETURNING *`, [id, code]);
    return teacherRow(rows[0]);
  }

  async function teacherById(id) {
    const { rows } = await readQuery(`SELECT * FROM teachers WHERE id = $1`, [id]);
    return teacherRow(rows[0]);
  }

  /* Разбор заявки владельцем сайта. Повторное решение по уже решённой
     заявке не проходит: иначе случайный второй клик по «одобрить» выслал
     бы код второй раз, а по «отклонить» — закрыл бы работающий кабинет. */
  async function teacherDecide(id, status, reason) {
    const { rows } = await pool.query(
      `UPDATE teachers SET status = $2, reason = $3, decided = now()
       WHERE id = $1 AND status = 'new' RETURNING *`,
      [id, status, reason || null]);
    return teacherRow(rows[0]);
  }

  /* Ставка за проверку. null снимает ставку — преподаватель перестаёт
     принимать работы, но кабинет и ученики остаются при нём. */
  async function teacherSetPrice(id, price) {
    const { rows } = await pool.query(
      `UPDATE teachers SET price = $2 WHERE id = $1 RETURNING *`,
      [id, price == null ? null : Math.round(Number(price))]);
    return teacherRow(rows[0]);
  }

  async function teacherSetOpen(id, open) {
    const { rows } = await pool.query(
      `UPDATE teachers SET open = $2 WHERE id = $1 RETURNING *`, [id, Boolean(open)]);
    return teacherRow(rows[0]);
  }

  /* Право проверять своих учеников бесплатно. Включает и снимает
     только владелец сайта. Флажки у учеников при снятии не стираем:
     вернут право — вернётся и прежняя расстановка. */
  async function teacherSetFreeAllowed(id, allowed) {
    const { rows } = await pool.query(
      `UPDATE teachers SET free_allowed = $2 WHERE id = $1 RETURNING *`, [id, Boolean(allowed)]);
    return teacherRow(rows[0]);
  }

  /* ---------- витрина и оценки ---------- */

  /* Кто показывается в витрине: одобренный, не отключённый, со ставкой
     и готовый брать новых. Без ставки карточка бессмысленна — работу
     такому преподавателю отправить нельзя. */
  async function showcase() {
    const { rows } = await readQuery(`
      SELECT t.id, t.name, t.years, t.about, t.price,
             COALESCE(s.done, 0)::int    AS done,
             COALESCE(r.cnt, 0)::int     AS rating_count,
             r.avg                       AS rating_avg
      FROM teachers t
      LEFT JOIN (SELECT teacher_id, COUNT(*) AS done FROM submissions
                  WHERE status = 'done' GROUP BY teacher_id) s ON s.teacher_id = t.id
      LEFT JOIN (SELECT teacher_id, COUNT(*) AS cnt, AVG(stars)::numeric(3,2) AS avg
                   FROM ratings GROUP BY teacher_id) r ON r.teacher_id = t.id
      WHERE t.open = TRUE AND t.active = TRUE
        AND COALESCE(t.status, 'approved') = 'approved' AND t.price IS NOT NULL
      ORDER BY COALESCE(r.avg, 0) DESC, COALESCE(s.done, 0) DESC, t.name`);
    return rows.map(r => ({
      id: r.id, name: r.name,
      years: r.years == null ? null : Number(r.years),
      about: r.about || null, price: Number(r.price),
      done: Number(r.done),
      rating: { count: Number(r.rating_count),
                avg: r.rating_avg == null ? null : Number(r.rating_avg) }
    }));
  }

  async function ratingStats(teacherId) {
    const { rows } = await readQuery(
      `SELECT COUNT(*)::int AS cnt, AVG(stars)::numeric(3,2) AS avg FROM ratings WHERE teacher_id = $1`,
      [teacherId]);
    const r = rows[0] || {};
    return { count: Number(r.cnt || 0), avg: r.avg == null ? null : Number(r.avg) };
  }

  async function ratingOf(teacherId, code) {
    const { rows } = await readQuery(
      `SELECT stars, at FROM ratings WHERE teacher_id = $1 AND code = $2`, [teacherId, code]);
    if (!rows[0]) return null;
    return { stars: Number(rows[0].stars), at: rows[0].at ? rows[0].at.toISOString() : null };
  }

  async function ratingSet(teacherId, code, stars) {
    const n = Math.round(Number(stars));
    if (!(n >= 1 && n <= 5)) return { error: "bad_stars" };
    await pool.query(
      `INSERT INTO ratings (teacher_id, code, stars, at) VALUES ($1,$2,$3, now())
         ON CONFLICT (teacher_id, code) DO UPDATE SET stars = EXCLUDED.stars, at = now()`,
      [teacherId, code, n]);
    return { ok: true, stars: n };
  }

  /* Список для админки: кто кому что поставил. Нужен, чтобы снять
     предвзятую оценку, когда преподаватель пожаловался. */
  async function ratingsList({ limit = 300 } = {}) {
    const { rows } = await readQuery(`
      SELECT r.teacher_id, r.code, r.stars, r.at, t.name AS teacher_name, c.student_name
      FROM ratings r
      JOIN teachers t ON t.id = r.teacher_id
      LEFT JOIN access_codes c ON c.code = r.code
      ORDER BY r.at DESC LIMIT ${Number(limit) || 300}`);
    return rows.map(r => ({
      teacherId: r.teacher_id, teacherName: r.teacher_name, code: r.code,
      studentName: r.student_name || null, stars: Number(r.stars),
      at: r.at ? r.at.toISOString() : null
    }));
  }

  async function ratingDelete(teacherId, code, reason) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `DELETE FROM ratings WHERE teacher_id = $1 AND code = $2 RETURNING stars`,
        [teacherId, code]);
      if (!rows[0]) { await client.query("ROLLBACK"); return { error: "not_found" }; }
      await client.query(
        `INSERT INTO rating_removals (teacher_id, code, stars, reason) VALUES ($1,$2,$3,$4)`,
        [teacherId, code, Number(rows[0].stars), String(reason || "без причины").slice(0, 500)]);
      await client.query("COMMIT");
      return { ok: true };
    } catch (e) {
      await client.query("ROLLBACK"); throw e;
    } finally { client.release(); }
  }

  async function ratingRemovals({ limit = 100 } = {}) {
    const { rows } = await readQuery(`
      SELECT rm.*, t.name AS teacher_name FROM rating_removals rm
      LEFT JOIN teachers t ON t.id = rm.teacher_id
      ORDER BY rm.at DESC LIMIT ${Number(limit) || 100}`);
    return rows.map(r => ({
      id: Number(r.id), teacherId: r.teacher_id, teacherName: r.teacher_name || null,
      code: r.code, stars: Number(r.stars), reason: r.reason,
      at: r.at ? r.at.toISOString() : null
    }));
  }

  /* Подключение из витрины, без приглашения. Второго преподавателя не
     даём: ученик занимается с одним, и тихая пересадка сломала бы и
     журнал, и купленные проверки. */
  async function linkDirect(code, teacherId) {
    const { rows: tr } = await readQuery(
      `SELECT * FROM teachers WHERE id = $1`, [teacherId]);
    const t = tr[0];
    if (!t || t.active === false || (t.status || "approved") !== "approved" || t.open !== true
        || t.price == null) {
      return { ok: false, why: "NOT_AVAILABLE" };
    }
    const { rows: have } = await readQuery(
      `SELECT teacher_id FROM student_links WHERE code = $1 AND left_at IS NULL`, [code]);
    if (have[0]) {
      return have[0].teacher_id === teacherId
        ? { ok: true, already: true, teacher: teacherRow(t) }
        : { ok: false, why: "HAS_TEACHER" };
    }
    /* Вернулся к тому же преподавателю — оживляем прежнюю связь: строка
       с проставленным left_at осталась бы мёртвой, а вставка упёрлась бы
       в UNIQUE (code, teacher_id). */
    await pool.query(
      `INSERT INTO student_links (code, teacher_id, group_name, invite) VALUES ($1,$2,NULL,NULL)
         ON CONFLICT (code, teacher_id) DO UPDATE SET left_at = NULL, joined = now()`,
      [code, teacherId]);
    return { ok: true, teacher: teacherRow(t) };
  }

  async function teachersList() {
    const { rows } = await readQuery(`
      SELECT t.*, (SELECT COUNT(*)::int FROM student_links l
                   WHERE l.teacher_id = t.id AND l.left_at IS NULL) AS students
      FROM teachers t
      ORDER BY (t.status = 'new') DESC, t.created DESC`);
    return rows.map(r => ({ ...teacherRow(r), students: Number(r.students || 0) }));
  }

  async function teacherSetActive(id, active) {
    const { rowCount } = await pool.query(
      `UPDATE teachers SET active = $2 WHERE id = $1`, [id, Boolean(active)]);
    return rowCount > 0;
  }

  /* ---------- приглашения ---------- */

  async function inviteCreate({ token, teacherId, groupName, name, maxUses, expires }) {
    const { rows } = await pool.query(
      `INSERT INTO invites (token, teacher_id, group_name, name, max_uses, expires)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [token, teacherId, groupName || null, name || null,
       maxUses == null ? null : Number(maxUses), expires || null]);
    return inviteRow(rows[0]);
  }

  function inviteRow(r) {
    if (!r) return null;
    const expired = r.expires ? new Date(r.expires).getTime() <= Date.now() : false;
    const usedUp = r.max_uses != null && Number(r.uses) >= Number(r.max_uses);
    return {
      token: r.token, teacherId: r.teacher_id,
      groupName: r.group_name || null, name: r.name || null,
      maxUses: r.max_uses == null ? null : Number(r.max_uses),
      uses: Number(r.uses || 0),
      expires: r.expires ? r.expires.toISOString() : null,
      revoked: r.revoked === true,
      created: r.created ? r.created.toISOString() : null,
      teacherName: r.teacher_name || undefined,
      live: r.revoked !== true && !expired && !usedUp
    };
  }

  /* Приглашение вместе с именем преподавателя: страница приглашения
     показывает ученику, кто его зовёт, до всякой оплаты. */
  async function inviteGet(token) {
    const { rows } = await readQuery(
      `SELECT i.*, t.name AS teacher_name, t.active AS teacher_active
       FROM invites i JOIN teachers t ON t.id = i.teacher_id
       WHERE i.token = $1`, [token]);
    if (!rows[0]) return null;
    const inv = inviteRow(rows[0]);
    if (rows[0].teacher_active === false) inv.live = false;
    return inv;
  }

  async function invitesOf(teacherId) {
    const { rows } = await readQuery(
      `SELECT * FROM invites WHERE teacher_id = $1 ORDER BY created DESC LIMIT 100`, [teacherId]);
    return rows.map(inviteRow);
  }

  async function inviteRevoke(token, teacherId) {
    const { rowCount } = await pool.query(
      `UPDATE invites SET revoked = TRUE WHERE token = $1 AND teacher_id = $2`, [token, teacherId]);
    return rowCount > 0;
  }

  /* Удаление отработавшего приглашения. Разрешаем убрать только то,
     что уже не действует: отозванное, просроченное или использованное.
     Живое сначала отзывается — иначе одним кликом можно случайно
     оборвать ссылку, которую ученик вот-вот откроет.
     Связь ученика с преподавателем при этом не трогается: в
     student_links лежит лишь текстовая пометка, какой ссылкой он
     пришёл, и ссылки на приглашение там нет. */
  async function inviteDelete(token, teacherId) {
    const { rowCount } = await pool.query(
      `DELETE FROM invites
        WHERE token = $1 AND teacher_id = $2
          AND (revoked
               OR (expires IS NOT NULL AND expires <= now())
               OR (max_uses IS NOT NULL AND uses >= max_uses))`,
      [token, teacherId]);
    return rowCount > 0;
  }

  /* ---------- связь ученик–преподаватель ---------- */

  /* Привязка по приглашению. Одной транзакцией, потому что проверить
     приглашение и израсходовать его нужно неразрывно: иначе две
     одновременные оплаты пролезут в приглашение на одного человека.
     Повторный вызов с тем же кодом связь не задваивает и приглашение
     второй раз не расходует — вебхук ЮKassa может прийти дважды. */
  async function linkByInvite(token, code, studentName) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: ir } = await client.query(
        `SELECT i.*, t.active AS teacher_active FROM invites i
         JOIN teachers t ON t.id = i.teacher_id
         WHERE i.token = $1 FOR UPDATE OF i`, [token]);
      const inv = ir[0];
      if (!inv) { await client.query("ROLLBACK"); return { ok: false, why: "NOT_FOUND" }; }
      if (inv.teacher_active === false) { await client.query("ROLLBACK"); return { ok: false, why: "TEACHER_OFF" }; }
      if (inv.revoked) { await client.query("ROLLBACK"); return { ok: false, why: "REVOKED" }; }
      if (inv.expires && new Date(inv.expires).getTime() <= Date.now()) {
        await client.query("ROLLBACK"); return { ok: false, why: "EXPIRED" };
      }

      const { rows: have } = await client.query(
        `SELECT id, left_at FROM student_links WHERE code = $1 AND teacher_id = $2`,
        [code, inv.teacher_id]);

      if (!have[0]) {
        /* Лимит подключений проверяем только когда связь действительно новая:
           повторная доставка вебхука не должна упираться в исчерпанный лимит. */
        if (inv.max_uses != null && Number(inv.uses) >= Number(inv.max_uses)) {
          await client.query("ROLLBACK"); return { ok: false, why: "USED_UP" };
        }
        await client.query(
          `INSERT INTO student_links (code, teacher_id, group_name, invite)
           VALUES ($1,$2,$3,$4)`,
          [code, inv.teacher_id, inv.group_name || null, token]);
        await client.query(`UPDATE invites SET uses = uses + 1 WHERE token = $1`, [token]);
      } else if (have[0].left_at) {
        // Вернулся к тому же преподавателю: оживляем связь, приглашение не тратим.
        await client.query(`UPDATE student_links SET left_at = NULL, joined = now() WHERE id = $1`, [have[0].id]);
      }

      /* Имя: приоритет у того, что вписал преподаватель в приглашении,
         затем у того, что назвал ученик. Уже заполненное не перетираем. */
      const nm = (inv.name || studentName || "").trim().slice(0, 100);
      if (nm) {
        await client.query(
          `UPDATE access_codes SET student_name = $2 WHERE code = $1 AND (student_name IS NULL OR student_name = '')`,
          [code, nm]);
      }
      await client.query("COMMIT");
      return { ok: true, teacherId: inv.teacher_id, groupName: inv.group_name || null, name: nm || null };
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (_) { /* уже откатилось */ }
      throw e;
    } finally {
      client.release();
    }
  }

  /* Действующий преподаватель ученика. */
  async function teacherOfCode(code) {
    const { rows } = await readQuery(
      `SELECT t.*, l.group_name, l.joined, l.free AS link_free FROM student_links l
       JOIN teachers t ON t.id = l.teacher_id
       WHERE l.code = $1 AND l.left_at IS NULL
       ORDER BY l.joined DESC LIMIT 1`, [code]);
    if (!rows[0]) return null;
    return { ...teacherRow(rows[0]), groupName: rows[0].group_name || null,
             joined: rows[0].joined ? rows[0].joined.toISOString() : null,
             /* Бесплатно — только когда сошлись оба условия: право у
                преподавателя и его флажок у этого ученика. */
             freeCheck: rows[0].free_allowed === true && rows[0].link_free === true };
  }

  /* Отключение. Строку не удаляем: по ней видно, что ученик когда-то был. */
  async function unlinkStudent(code, teacherId) {
    const { rowCount } = await pool.query(
      `UPDATE student_links SET left_at = now(), free = FALSE
       WHERE code = $1 AND teacher_id = $2 AND left_at IS NULL`, [code, teacherId]);
    return rowCount > 0;
  }

  /* Флажок бесплатной проверки. Только для действующей связи: ушедшему
     ученику ставить нечего, а при отключении флажок снимается сам. */
  async function setLinkFree(code, teacherId, free) {
    const { rowCount } = await pool.query(
      `UPDATE student_links SET free = $3
       WHERE code = $1 AND teacher_id = $2 AND left_at IS NULL`,
      [code, teacherId, Boolean(free)]);
    return rowCount > 0;
  }

  async function setStudentName(code, name) {
    const { rowCount } = await pool.query(
      `UPDATE access_codes SET student_name = $2 WHERE code = $1`,
      [code, String(name || "").trim().slice(0, 100) || null]);
    return rowCount > 0;
  }

  async function teacherSetClasses(id, classes) {
    const { rows } = await pool.query(
      `UPDATE teachers SET classes = $2::jsonb WHERE id = $1 RETURNING *`, [id, JSON.stringify(classes || [])]);
    return teacherRow(rows[0]);
  }

  /* Переименование и удаление класса: переносим всех его учеников и
     приглашения разом. to = null — ученики остаются «без класса». */
  async function renameGroup(teacherId, from, to) {
    const name = String(to || "").trim().slice(0, 60) || null;
    const a = await pool.query(
      `UPDATE student_links SET group_name = $3 WHERE teacher_id = $1 AND group_name = $2`, [teacherId, from, name]);
    await pool.query(
      `UPDATE invites SET group_name = $3 WHERE teacher_id = $1 AND group_name = $2`, [teacherId, from, name]);
    return a.rowCount;
  }

  async function setLinkGroup(code, teacherId, groupName) {
    const { rowCount } = await pool.query(
      `UPDATE student_links SET group_name = $3 WHERE code = $1 AND teacher_id = $2`,
      [code, teacherId, String(groupName || "").trim().slice(0, 60) || null]);
    return rowCount > 0;
  }

  /* ---------- журнал преподавателя ----------
     Отдаём только своих учеников: отбор по teacher_id идёт в запросе,
     а не в браузере. Прогресс считаем здесь же, чтобы преподаватель
     видел цифры и у неактивного ученика. */
  /* ---------- проверки у преподавателя ---------- */

  async function creditsOf(code, teacherId) {
    const { rows } = await readQuery(
      `SELECT bought, used, price FROM check_credits WHERE code = $1 AND teacher_id = $2`,
      [code, teacherId]);
    const r = rows[0];
    if (!r) return { bought: 0, used: 0, left: 0, price: null };
    const bought = Number(r.bought || 0), used = Number(r.used || 0);
    return { bought, used, left: Math.max(0, bought - used),
             price: r.price == null ? null : Number(r.price) };
  }

  /* Начисление купленного пакета. Вызывается только из fulfillPayment,
     внутри её транзакции, поэтому отдельной защиты от повтора здесь нет. */
  async function creditsAdd(client, code, teacherId, count, price) {
    const { rows } = await client.query(
      `INSERT INTO check_credits (code, teacher_id, bought, price, updated)
       VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (code, teacher_id) DO UPDATE
         SET bought = check_credits.bought + EXCLUDED.bought,
             price = EXCLUDED.price, updated = now()
       RETURNING bought, used, price`,
      [code, teacherId, Number(count), price == null ? null : Number(price)]);
    const r = rows[0];
    return { bought: Number(r.bought), used: Number(r.used),
             left: Number(r.bought) - Number(r.used), price: Number(r.price) };
  }

  function submissionRow(r) {
    if (!r) return null;
    /* Работа целиком хранится в items. Старые работы (одно задание)
       разворачиваем в тот же вид на лету: кабинету и ученику всё равно,
       какого года запись. */
    let items = Array.isArray(r.items) ? r.items : [];
    if (!items.length && r.task_id) {
      items = [{
        taskId: r.task_id, taskNo: r.task_no == null ? null : Number(r.task_no),
        question: r.question || "", sourceText: r.source_text || "",
        criteria: r.criteria || "", graph: r.graph || null,
        answer: r.answer || "", maxScore: r.max_score == null ? null : Number(r.max_score),
        score: r.score == null ? null : Number(r.score), comment: r.comment || null
      }];
    }
    return {
      id: Number(r.id), code: r.code, teacherId: r.teacher_id,
      items,
      varNo: r.var_no == null ? null : Number(r.var_no),
      taskId: r.task_id, taskNo: r.task_no == null ? null : Number(r.task_no),
      subject: r.subject || null, question: r.question || "",
      sourceText: r.source_text || "", criteria: r.criteria || "",
      graph: r.graph || null,
      answer: r.answer || "", maxScore: r.max_score == null ? null : Number(r.max_score),
      price: Number(r.price), fee: Number(r.fee), share: Number(r.price) - Number(r.fee),
      score: r.score == null ? null : Number(r.score),
      comment: r.comment || null, status: r.status || "queued",
      created: r.created ? r.created.toISOString() : null,
      checked: r.checked ? r.checked.toISOString() : null,
      revised: r.revised ? r.revised.toISOString() : null,
      revisions: Array.isArray(r.revisions) ? r.revisions : [],
      studentName: r.student_name || null, teacherName: r.teacher_name || null
    };
  }

  /* Отправка работы. Списание проверки и создание строки — одной
     транзакцией: иначе при сбое между ними ученик терял бы проверку
     без работы в очереди либо отправлял бы работы бесплатно.
     FOR UPDATE держит строку остатка, пока считаем: два быстрых
     нажатия «отправить» не спишут одну и ту же проверку дважды. */
  /* Сколько бесплатных работ ученик отправил сегодня (сутки — по Москве).
     Бесплатная работа узнаётся по нулевой цене: платная дешевле минимальной
     ставки не бывает. Считаем по ученику, а не по паре с преподавателем. */
  async function freeUsedToday(code) {
    const { rows } = await readQuery(
      `SELECT COUNT(*)::int AS n FROM submissions
       WHERE code = $1 AND price = 0 AND extra = FALSE AND created >= date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'`, [code]);
    return Number((rows[0] || {}).n || 0);
  }

  /* Остаток докупленных проверок сверх дневного лимита. */
  async function freeExtraOf(code) {
    const { rows } = await readQuery(`SELECT free_extra FROM access_codes WHERE code = $1`, [code]);
    return Number((rows[0] || {}).free_extra || 0);
  }

  async function submissionCreate(sub) {
    const client = await pool.connect();
    let usedExtra = false;
    try {
      await client.query("BEGIN");
      /* Дневной лимит бесплатных работ. Замок на ученика держится до конца
         транзакции: два быстрых нажатия не пройдут мимо лимита вдвоём
         (строки остатка, которую можно было бы запереть, у бесплатной
         работы может и не быть). */
      if (sub.free && Number(sub.freeLimit) > 0) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ["free:" + sub.code]);
        const cnt = await client.query(
          `SELECT COUNT(*)::int AS n FROM submissions
           WHERE code = $1 AND price = 0 AND extra = FALSE AND created >= date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'`, [sub.code]);
        if (Number(cnt.rows[0].n) >= Number(sub.freeLimit)) {
          /* Дневной лимит выбран — берём докупленную проверку, если есть.
             Условие в UPDATE не даст уйти в минус при двух запросах сразу. */
          const took = await client.query(
            `UPDATE access_codes SET free_extra = free_extra - 1
             WHERE code = $1 AND free_extra > 0 RETURNING free_extra`, [sub.code]);
          if (!took.rows[0]) {
            await client.query("ROLLBACK");
            return { error: "free_limit" };
          }
          usedExtra = true;
        }
      }
      const { rows } = await client.query(
        `SELECT bought, used, price FROM check_credits
         WHERE code = $1 AND teacher_id = $2 FOR UPDATE`,
        [sub.code, sub.teacherId]);
      const c = rows[0];
      const left = c ? Number(c.bought) - Number(c.used) : 0;
      /* Бесплатная работа остаток не трогает: купленные раньше проверки
         остаются у ученика на случай, если флажок снимут. */
      if (!sub.free) {
        if (left <= 0) { await client.query("ROLLBACK"); return { error: "no_credits" }; }

        await client.query(
          `UPDATE check_credits SET used = used + 1, updated = now()
           WHERE code = $1 AND teacher_id = $2`, [sub.code, sub.teacherId]);
      }

      const ins = await client.query(
        `INSERT INTO submissions
           (code, teacher_id, subject, items, var_no, source_text, max_score, price, fee, extra)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [sub.code, sub.teacherId, sub.subject || null,
         JSON.stringify(sub.items || []), sub.varNo ?? null,
         sub.sourceText || "", sub.maxScore ?? null, Number(sub.price), Number(sub.fee), usedExtra]);

      await client.query("COMMIT");
      return { submission: submissionRow(ins.rows[0]), left: Math.max(0, sub.free ? left : left - 1), usedExtra };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async function submissionsOfTeacher(teacherId, { status = null, limit = 200 } = {}) {
    const { rows } = await readQuery(`
      SELECT s.*, c.student_name
      FROM submissions s
      LEFT JOIN access_codes c ON c.code = s.code
      WHERE s.teacher_id = $1 ${status ? "AND s.status = $2" : ""}
      ORDER BY (s.status = 'queued') DESC, s.created
      LIMIT ${Number(limit) || 200}`,
      status ? [teacherId, status] : [teacherId]);
    return rows.map(submissionRow);
  }

  async function submissionsOfStudent(code, { limit = 100 } = {}) {
    const { rows } = await readQuery(`
      SELECT s.*, t.name AS teacher_name
      FROM submissions s
      LEFT JOIN teachers t ON t.id = s.teacher_id
      WHERE s.code = $1 ORDER BY s.created DESC LIMIT ${Number(limit) || 100}`, [code]);
    return rows.map(submissionRow);
  }

  async function submissionById(id, teacherId) {
    const { rows } = await readQuery(`
      SELECT s.*, c.student_name FROM submissions s
      LEFT JOIN access_codes c ON c.code = s.code
      WHERE s.id = $1 AND s.teacher_id = $2`, [Number(id), teacherId]);
    return submissionRow(rows[0]);
  }

  /* Проверка. Условие status = 'queued' в самом UPDATE — защита от
     двойной отправки формы: вторая попытка ничего не найдёт и вернёт
     null, а начисление не задвоится. */
  async function submissionCheck(id, teacherId, { score, comment, items }) {
    const { rows } = await pool.query(
      `UPDATE submissions SET score = $3, comment = $4, status = 'done', checked = now(),
              items = COALESCE($5::jsonb, items)
       WHERE id = $1 AND teacher_id = $2 AND status = 'queued' RETURNING *`,
      [Number(id), teacherId, score == null ? null : Number(score), comment || null,
       items ? JSON.stringify(items) : null]);
    return submissionRow(rows[0]);
  }

  /* Исправление уже отправленной проверки. Прежний разбор уходит в
     revisions целиком, новый встаёт на его место, время правки
     запоминается — ученик увидит, что разбор уточняли. Деньги не
     меняются: платят за билет, а не за балл, и переписать историю
     в свою пользу нечем. */
  async function submissionRevise(id, teacherId, { score, comment, items }) {
    const { rows } = await pool.query(
      `UPDATE submissions
          SET revisions = revisions || jsonb_build_array(jsonb_build_object(
                'score', score, 'comment', comment, 'items', items,
                'at', COALESCE(revised, checked))),
              score   = $3,
              comment = $4,
              items   = COALESCE($5::jsonb, items),
              revised = now()
        WHERE id = $1 AND teacher_id = $2 AND status = 'done'
        RETURNING *`,
      [Number(id), teacherId, score == null ? null : Number(score), comment || null,
       items ? JSON.stringify(items) : null]);
    return submissionRow(rows[0]);
  }

  /* Деньги преподавателя: сколько в работе, сколько заработано,
     сколько уже выплачено и сколько за владельцем сайта. */
  async function teacherMoney(teacherId) {
    const { rows } = await readQuery(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'queued')::int            AS queued,
        COUNT(*) FILTER (WHERE status = 'done')::int              AS done,
        COALESCE(SUM(price - fee) FILTER (WHERE status = 'done'), 0)::int   AS earned,
        COALESCE(SUM(price - fee) FILTER (WHERE status = 'queued'), 0)::int AS pending,
        COALESCE(SUM(fee) FILTER (WHERE status = 'done'), 0)::int AS fee
      FROM submissions WHERE teacher_id = $1`, [teacherId]);
    const p = await readQuery(
      `SELECT COALESCE(SUM(amount),0)::int AS paid, MAX(at) AS last FROM payouts WHERE teacher_id = $1`,
      [teacherId]);
    const r = rows[0] || {};
    const n = v => Number(v || 0);
    const earned = n(r.earned), paid = n((p.rows[0] || {}).paid);
    return { queued: n(r.queued), done: n(r.done), earned,
             pending: n(r.pending), fee: n(r.fee),
             paid, owed: earned - paid,
             lastPayout: (p.rows[0] || {}).last ? p.rows[0].last.toISOString() : null };
  }

  /* ---------- выплаты преподавателям ---------- */

  /* Реестр: по всем преподавателям, у кого есть хоть одна работа или
     выплата. Считаем одним запросом, иначе на двух десятках кабинетов
     страница открывалась бы сорока. */
  async function payoutRegistry() {
    const { rows } = await readQuery(`
      SELECT t.id, t.name, t.email, t.price, t.active, t.status,
             COALESCE(s.queued, 0)::int  AS queued,
             COALESCE(s.done, 0)::int    AS done,
             COALESCE(s.earned, 0)::int  AS earned,
             COALESCE(s.pending, 0)::int AS pending,
             COALESCE(s.fee, 0)::int     AS fee,
             COALESCE(p.paid, 0)::int    AS paid,
             p.last AS last_payout
      FROM teachers t
      LEFT JOIN (
        SELECT teacher_id,
               COUNT(*) FILTER (WHERE status = 'queued')                      AS queued,
               COUNT(*) FILTER (WHERE status = 'done')                        AS done,
               SUM(price - fee) FILTER (WHERE status = 'done')                AS earned,
               SUM(price - fee) FILTER (WHERE status = 'queued')              AS pending,
               SUM(fee) FILTER (WHERE status = 'done')                        AS fee
        FROM submissions GROUP BY teacher_id
      ) s ON s.teacher_id = t.id
      LEFT JOIN (
        SELECT teacher_id, SUM(amount) AS paid, MAX(at) AS last
        FROM payouts GROUP BY teacher_id
      ) p ON p.teacher_id = t.id
      ORDER BY (COALESCE(s.earned,0) - COALESCE(p.paid,0)) DESC, t.name`);
    return rows.map(r => ({
      id: r.id, name: r.name, email: r.email || null,
      price: r.price == null ? null : Number(r.price),
      active: r.active !== false, status: r.status || "approved",
      queued: Number(r.queued), done: Number(r.done),
      earned: Number(r.earned), pending: Number(r.pending), fee: Number(r.fee),
      paid: Number(r.paid), owed: Number(r.earned) - Number(r.paid),
      lastPayout: r.last_payout ? r.last_payout.toISOString() : null
    }));
  }

  /* Срез за период: что преподаватели проверили и сколько получили
     между двумя датами. Нужен для месячной сверки — реестр показывает
     состояние «на сейчас», а для выплаты важно, что набежало за месяц. */
  async function payoutPeriod(from, to) {
    const { rows } = await readQuery(`
      SELECT teacher_id,
             COUNT(*)::int                      AS done,
             COALESCE(SUM(price - fee), 0)::int AS earned,
             COALESCE(SUM(fee), 0)::int         AS fee
      FROM submissions
      WHERE status = 'done' AND checked >= $1 AND checked < $2
      GROUP BY teacher_id`, [from, to]);
    const pay = await readQuery(`
      SELECT teacher_id, COALESCE(SUM(amount), 0)::int AS paid
      FROM payouts WHERE at >= $1 AND at < $2 GROUP BY teacher_id`, [from, to]);
    const out = {};
    rows.forEach(r => { out[r.teacher_id] = { done: Number(r.done), earned: Number(r.earned),
                                              fee: Number(r.fee), paid: 0 }; });
    pay.rows.forEach(r => {
      out[r.teacher_id] = out[r.teacher_id] || { done: 0, earned: 0, fee: 0, paid: 0 };
      out[r.teacher_id].paid = Number(r.paid);
    });
    return out;
  }

  function payoutRow(r) {
    if (!r) return null;
    return { id: Number(r.id), teacherId: r.teacher_id, amount: Number(r.amount),
             note: r.note || null, at: r.at ? r.at.toISOString() : null };
  }

  async function payoutsOf(teacherId, { limit = 100 } = {}) {
    const { rows } = await readQuery(
      `SELECT * FROM payouts WHERE teacher_id = $1 ORDER BY at DESC LIMIT ${Number(limit) || 100}`,
      [teacherId]);
    return rows.map(payoutRow);
  }

  /* Запись выплаты. Больше, чем за владельцем сайта числится, провести
     нельзя: такая сумма почти всегда опечатка, а не щедрость. Считаем
     долг внутри транзакции — две одновременные отметки не пройдут обе. */
  async function payoutAdd(teacherId, { amount, note }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: tr } = await client.query(
        "SELECT id FROM teachers WHERE id = $1 FOR UPDATE", [teacherId]);
      if (!tr.length) { await client.query("ROLLBACK"); return { error: "no_teacher" }; }

      const { rows: er } = await client.query(
        `SELECT COALESCE(SUM(price - fee) FILTER (WHERE status = 'done'), 0)::int AS earned
         FROM submissions WHERE teacher_id = $1`, [teacherId]);
      const { rows: pr } = await client.query(
        `SELECT COALESCE(SUM(amount),0)::int AS paid FROM payouts WHERE teacher_id = $1`, [teacherId]);
      const owed = Number(er[0].earned) - Number(pr[0].paid);
      if (Number(amount) > owed) {
        await client.query("ROLLBACK");
        return { error: "too_much", owed };
      }
      const ins = await client.query(
        `INSERT INTO payouts (teacher_id, amount, note) VALUES ($1,$2,$3) RETURNING *`,
        [teacherId, Math.round(Number(amount)), note || null]);
      await client.query("COMMIT");
      return { payout: payoutRow(ins.rows[0]), owed: owed - Math.round(Number(amount)) };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  /* Отмена ошибочной записи. Удаляем совсем: «выплата со звёздочкой»
     в реестре хуже, чем её отсутствие. */
  async function payoutDelete(id) {
    const { rows } = await pool.query(`DELETE FROM payouts WHERE id = $1 RETURNING *`, [Number(id)]);
    return payoutRow(rows[0]);
  }

  async function studentsOf(teacherId, { includeLeft = false } = {}) {
    const { rows } = await readQuery(`
      SELECT c.code, c.subjects, c.created, c.activations, c.expires, c.last_used,
             c.student_name, c.ai_used, c.ai_extra,
             l.group_name, l.joined, l.left_at, l.free,
             p.data AS progress, p.updated AS progress_updated,
             b7.stats AS base7, b30.stats AS base30, fs.since AS base_since
      FROM student_links l
      JOIN access_codes c ON c.code = l.code
      LEFT JOIN progress p ON p.code = l.code
      /* Для колонок «за неделю» и «за месяц»: самый свежий срез, снятый
         не позже начала периода. Разница с текущим и есть то, что
         ученик сделал за период. */
      LEFT JOIN LATERAL (
        SELECT stats FROM progress_daily d
         WHERE d.code = l.code AND d.day <= current_date - 7
         ORDER BY d.day DESC LIMIT 1) b7 ON true
      LEFT JOIN LATERAL (
        SELECT stats FROM progress_daily d
         WHERE d.code = l.code AND d.day <= current_date - 30
         ORDER BY d.day DESC LIMIT 1) b30 ON true
      LEFT JOIN LATERAL (
        SELECT MIN(day) AS since FROM progress_daily d WHERE d.code = l.code) fs ON true
      WHERE l.teacher_id = $1 ${includeLeft ? "" : "AND l.left_at IS NULL"}
      ORDER BY l.joined DESC`, [teacherId]);

    return rows.map(r => {
      const sum = summarizeProgress(r.progress);
      return {
        code: r.code,
        name: r.student_name || sum.name || null,
        subjects: r.subjects || [],
        group: r.group_name || null,
        free: r.free === true,
        joined: r.joined ? r.joined.toISOString() : null,
        leftAt: r.left_at ? r.left_at.toISOString() : null,
        activated: Number(r.activations || 0) > 0,
        expires: r.expires ? r.expires.toISOString() : null,
        lastUsed: r.last_used ? r.last_used.toISOString() : null,
        aiUsed: Number(r.ai_used || 0),
        aiExtra: Number(r.ai_extra || 0),
        progressUpdated: r.progress_updated ? r.progress_updated.toISOString() : null,
        stats: sum.stats,
        base: {
          since: r.base_since ? new Date(r.base_since).toISOString().slice(0, 10) : null,
          d7: r.base7 || null, d30: r.base30 || null
        },
        weak: sum.weak
      };
    });
  }

  /* Для суточной сводки: сколько преподавателей и привязанных учеников. */
  async function teacherStats() {
    const { rows } = await readQuery(`
      SELECT
        (SELECT COUNT(*)::int FROM teachers WHERE active) AS teachers,
        (SELECT COUNT(*)::int FROM student_links WHERE left_at IS NULL) AS linked,
        (SELECT COUNT(*)::int FROM student_links WHERE left_at IS NULL AND joined > now() - interval '1 day') AS linked_day,
        (SELECT COUNT(*)::int FROM invites WHERE NOT revoked
           AND (expires IS NULL OR expires > now())
           AND (max_uses IS NULL OR uses < max_uses)) AS invites`);
    const r = rows[0] || {};
    const n = v => Number(v || 0);
    return { teachers: n(r.teachers), linked: n(r.linked), linkedDay: n(r.linked_day), invites: n(r.invites) };
  }

  /* ---------- резервное копирование ---------- */
  async function exportAll() {
    const codes = (await readQuery(`SELECT * FROM access_codes ORDER BY created`)).rows.map(rowToRec);
    const progress = (await readQuery(`SELECT code, data, updated, version FROM progress`)).rows
      .map(r => ({ code: r.code, data: r.data, updated: r.updated ? r.updated.toISOString() : null, version: r.version || 0 }));
    const payments = (await readQuery(`SELECT payment_id, code, created FROM processed_payments`)).rows
      .map(r => ({ paymentId: r.payment_id, code: r.code, created: r.created ? r.created.toISOString() : null }));
    /* Кабинеты преподавателей тоже в копии: иначе при восстановлении
       ученики окажутся без преподавателя, а приглашения перестанут работать. */
    const iso = v => (v ? new Date(v).toISOString() : null);
    const teachers = (await readQuery(`SELECT * FROM teachers ORDER BY created`)).rows
      .map(r => ({ id: r.id, code: r.code, name: r.name, email: r.email || null,
                   active: r.active !== false, created: iso(r.created), lastUsed: iso(r.last_used),
                   price: r.price == null ? null : Number(r.price),
                   status: r.status || "approved",
                   years: r.years == null ? null : Number(r.years),
                   proof: r.proof || null, about: r.about || null, open: r.open === true,
                   freeAllowed: r.free_allowed === true,
                   classes: Array.isArray(r.classes) ? r.classes : [],
                   decided: iso(r.decided), reason: r.reason || null }));
    const invites = (await readQuery(`SELECT * FROM invites ORDER BY created`)).rows
      .map(r => ({ token: r.token, teacherId: r.teacher_id, groupName: r.group_name || null,
                   name: r.name || null, maxUses: r.max_uses, uses: Number(r.uses || 0),
                   expires: iso(r.expires), revoked: r.revoked === true, created: iso(r.created) }));
    const links = (await readQuery(`SELECT * FROM student_links ORDER BY joined`)).rows
      .map(r => ({ code: r.code, teacherId: r.teacher_id, groupName: r.group_name || null,
                   invite: r.invite || null, joined: iso(r.joined), leftAt: iso(r.left_at),
                   free: r.free === true }));
    /* Деньги тоже в копии. Без них восстановление стирало бы купленные
       проверки, проверенные работы и выплаты — то есть то, за что
       заплачено живыми деньгами. */
    const credits = (await readQuery(`SELECT * FROM check_credits`)).rows
      .map(r => ({ code: r.code, teacherId: r.teacher_id, bought: Number(r.bought || 0),
                   used: Number(r.used || 0), price: r.price == null ? null : Number(r.price),
                   updated: iso(r.updated) }));
    const submissions = (await readQuery(`SELECT * FROM submissions ORDER BY id`)).rows
      .map(r => ({ id: Number(r.id), code: r.code, teacherId: r.teacher_id,
                   items: Array.isArray(r.items) ? r.items : [], varNo: r.var_no == null ? null : Number(r.var_no),
                   taskId: r.task_id || null, taskNo: r.task_no == null ? null : Number(r.task_no),
                   subject: r.subject || null, question: r.question || null,
                   sourceText: r.source_text || null, criteria: r.criteria || null,
                   graph: r.graph || null, answer: r.answer || null,
                   maxScore: r.max_score == null ? null : Number(r.max_score),
                   price: Number(r.price), fee: Number(r.fee), extra: r.extra === true,
                   score: r.score == null ? null : Number(r.score), comment: r.comment || null,
                   status: r.status || "queued", created: iso(r.created), checked: iso(r.checked),
                   revisions: Array.isArray(r.revisions) ? r.revisions : [], revised: iso(r.revised) }));
    const payouts = (await readQuery(`SELECT * FROM payouts ORDER BY id`)).rows
      .map(r => ({ id: Number(r.id), teacherId: r.teacher_id, amount: Number(r.amount),
                   note: r.note || null, at: iso(r.at) }));
    const ratings = (await readQuery(`SELECT * FROM ratings ORDER BY at`)).rows
      .map(r => ({ teacherId: r.teacher_id, code: r.code, stars: Number(r.stars), at: iso(r.at) }));
    const ratingRemovals = (await readQuery(`SELECT * FROM rating_removals ORDER BY at`)).rows
      .map(r => ({ id: Number(r.id), teacherId: r.teacher_id, code: r.code,
                   stars: Number(r.stars), reason: r.reason, at: iso(r.at) }));
    return { codes, progress, payments, teachers, invites, links, credits, submissions, payouts,
             ratings, ratingRemovals };
  }
  /* Незавершённые билеты учеников для резервной копии. Они тяжёлые
     (до сотен килобайт каждый), поэтому сначала меряем общий размер:
     если он больше maxBytes, не выгружаем вовсе и возвращаем null —
     копия без черновиков лучше, чем процесс, упавший по памяти. */
  async function exportWorks({ maxBytes = 150 * 1024 * 1024 } = {}) {
    const size = await readQuery(
      `SELECT COALESCE(SUM(pg_column_size(payload) + pg_column_size(summary)), 0)::bigint AS b,
              COUNT(*)::int AS n FROM works`);
    const bytes = Number(size.rows[0].b || 0), count = Number(size.rows[0].n || 0);
    if (bytes > maxBytes) return { skipped: true, bytes, count, works: null };
    const { rows } = await readQuery(`SELECT * FROM works ORDER BY updated`);
    return { skipped: false, bytes, count, works: rows.map(r => ({
      id: r.id, code: r.code, kind: r.kind || null, subject: r.subject || null, title: r.title || null,
      created: r.created ? r.created.toISOString() : null,
      updated: r.updated ? r.updated.toISOString() : null,
      summary: r.summary || {}, payload: r.payload || {} })) };
  }

  /* Чистка того, что копится без предела. Деньги, работы на проверку,
     платежи и сам прогресс не трогаем никогда — только служебные хвосты:
       • суточные срезы прогресса старше dailyDays (журналу преподавателя
         нужны срезы за неделю и месяц);
       • журнал оценок виртуального учителя старше verdictDays (статистика
         расхождений смотрит максимум за год);
       • незавершённые билеты, к которым не возвращались worksDays дней. */
  async function cleanupOld({ dailyDays = 120, verdictDays = 400, worksDays = 180 } = {}) {
    const del = async (sql, days) => {
      const r = await pool.query(sql, [String(Math.max(30, Number(days) || 0))]);
      return r.rowCount || 0;
    };
    return {
      daily: await del(`DELETE FROM progress_daily WHERE day < current_date - ($1 || ' days')::interval`, dailyDays),
      verdicts: await del(`DELETE FROM ai_verdicts WHERE at < now() - ($1 || ' days')::interval`, verdictDays),
      works: await del(`DELETE FROM works WHERE updated < now() - ($1 || ' days')::interval`, worksDays)
    };
  }

  async function importAll(dump, { replace = false } = {}) {
    const client = await pool.connect();
    const out = { codes: 0, progress: 0, payments: 0 };
    try {
      await client.query("BEGIN");
      if (replace) {
        await client.query("DELETE FROM payouts");
        await client.query("DELETE FROM submissions");
        await client.query("DELETE FROM check_credits");
        await client.query("DELETE FROM student_links");
        await client.query("DELETE FROM invites");
        await client.query("DELETE FROM teachers");
        await client.query("DELETE FROM progress");
        await client.query("DELETE FROM processed_payments");
        await client.query("DELETE FROM access_codes");
      }
      for (const r of dump.codes || []) {
        await client.query(
          `INSERT INTO access_codes (code, subjects, created, activations, max_activations, expires, last_used, note, session, ai_used, ai_extra, ai_rev, student_name, free_extra)
           VALUES ($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (code) DO UPDATE SET subjects=EXCLUDED.subjects, created=EXCLUDED.created,
             activations=EXCLUDED.activations, max_activations=EXCLUDED.max_activations, expires=EXCLUDED.expires,
             last_used=EXCLUDED.last_used, note=EXCLUDED.note, session=EXCLUDED.session, ai_used=EXCLUDED.ai_used, ai_extra=EXCLUDED.ai_extra,
             ai_rev=GREATEST(access_codes.ai_rev, EXCLUDED.ai_rev) + 1,
             student_name=COALESCE(EXCLUDED.student_name, access_codes.student_name),
             free_extra=EXCLUDED.free_extra`,
          [r.code, JSON.stringify(r.subjects || []), r.created || new Date().toISOString(), r.activations || 0,
           r.maxActivations ?? null, r.expires || null, r.lastUsed || null, r.note || null, r.session || 0, r.aiUsed || 0, r.aiExtra || 0, r.aiRev || 0,
           r.studentName || null, Number(r.freeExtra) || 0]);
        out.codes++;
      }
      for (const r of dump.progress || []) {
        await client.query(
          `INSERT INTO progress (code, data, updated, version) VALUES ($1,$2,$3,$4::int + 1)
           ON CONFLICT (code) DO UPDATE SET data=EXCLUDED.data, updated=EXCLUDED.updated,
             version=GREATEST(progress.version, EXCLUDED.version) + 1`,
          [r.code, r.data || {}, r.updated || new Date().toISOString(), Number(r.version) || 0]);
        out.progress++;
      }
      for (const r of dump.payments || []) {
        await client.query(
          `INSERT INTO processed_payments (payment_id, code, created) VALUES ($1,$2,$3)
           ON CONFLICT (payment_id) DO UPDATE SET code=EXCLUDED.code`,
          [r.paymentId, r.code || null, r.created || new Date().toISOString()]);
        out.payments++;
      }
      /* Преподаватели идут до связей: связь ссылается на преподавателя
         и на код, поэтому порядок здесь обязателен. */
      for (const r of dump.teachers || []) {
        await client.query(
          `INSERT INTO teachers (id, code, name, email, created, last_used, active,
                                 price, status, years, proof, about, decided, reason, open, free_allowed, classes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
           ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code, name=EXCLUDED.name,
             email=EXCLUDED.email, last_used=EXCLUDED.last_used, active=EXCLUDED.active,
             price=EXCLUDED.price, status=EXCLUDED.status, years=EXCLUDED.years,
             proof=EXCLUDED.proof, about=EXCLUDED.about, decided=EXCLUDED.decided,
             reason=EXCLUDED.reason, open=EXCLUDED.open, free_allowed=EXCLUDED.free_allowed,
             classes=EXCLUDED.classes`,
          [r.id, r.code, r.name, r.email || null, r.created || new Date().toISOString(),
           r.lastUsed || null, r.active !== false,
           r.price ?? null, r.status || "approved", r.years ?? null,
           r.proof || null, r.about || null, r.decided || null, r.reason || null,
           r.open === true, r.freeAllowed === true, JSON.stringify(Array.isArray(r.classes) ? r.classes : [])]);
        out.teachers = (out.teachers || 0) + 1;
      }
      for (const r of dump.invites || []) {
        await client.query(
          `INSERT INTO invites (token, teacher_id, group_name, name, max_uses, uses, expires, revoked, created)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (token) DO UPDATE SET group_name=EXCLUDED.group_name, name=EXCLUDED.name,
             max_uses=EXCLUDED.max_uses, uses=GREATEST(invites.uses, EXCLUDED.uses),
             expires=EXCLUDED.expires, revoked=EXCLUDED.revoked`,
          [r.token, r.teacherId, r.groupName || null, r.name || null,
           r.maxUses ?? null, Number(r.uses) || 0, r.expires || null, r.revoked === true,
           r.created || new Date().toISOString()]);
        out.invites = (out.invites || 0) + 1;
      }
      for (const r of dump.links || []) {
        await client.query(
          `INSERT INTO student_links (code, teacher_id, group_name, invite, joined, left_at, free)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (code, teacher_id) DO UPDATE SET group_name=EXCLUDED.group_name,
             invite=EXCLUDED.invite, joined=EXCLUDED.joined, left_at=EXCLUDED.left_at,
             free=EXCLUDED.free`,
          [r.code, r.teacherId, r.groupName || null, r.invite || null,
           r.joined || new Date().toISOString(), r.leftAt || null, r.free === true]);
        out.links = (out.links || 0) + 1;
      }
      /* Деньги: остатки проверок, работы и выплаты. Идут после связей —
         ссылаются и на код, и на преподавателя. */
      for (const r of dump.credits || []) {
        await client.query(
          `INSERT INTO check_credits (code, teacher_id, bought, used, price, updated)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (code, teacher_id) DO UPDATE SET
             bought=GREATEST(check_credits.bought, EXCLUDED.bought),
             used=GREATEST(check_credits.used, EXCLUDED.used),
             price=EXCLUDED.price, updated=EXCLUDED.updated`,
          [r.code, r.teacherId, Number(r.bought) || 0, Number(r.used) || 0,
           r.price ?? null, r.updated || new Date().toISOString()]);
        out.credits = (out.credits || 0) + 1;
      }
      for (const r of dump.submissions || []) {
        await client.query(
          `INSERT INTO submissions (id, code, teacher_id, items, var_no, task_id, task_no,
             subject, question, source_text, criteria, graph, answer, max_score,
             price, fee, score, comment, status, created, checked, revisions, revised, extra)
           VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23,$24)
           ON CONFLICT (id) DO UPDATE SET items=EXCLUDED.items, score=EXCLUDED.score,
             comment=EXCLUDED.comment, status=EXCLUDED.status, checked=EXCLUDED.checked,
             revisions=EXCLUDED.revisions, revised=EXCLUDED.revised`,
          [r.id, r.code, r.teacherId, JSON.stringify(r.items || []), r.varNo ?? null,
           r.taskId || null, r.taskNo ?? null, r.subject || null, r.question || null,
           r.sourceText || null, r.criteria || null, r.graph || null, r.answer || null,
           r.maxScore ?? null, Number(r.price) || 0, Number(r.fee) || 0,
           r.score ?? null, r.comment || null, r.status || "queued",
           r.created || new Date().toISOString(), r.checked || null,
           JSON.stringify(r.revisions || []), r.revised || null, r.extra === true]);
        out.submissions = (out.submissions || 0) + 1;
      }
      for (const r of dump.payouts || []) {
        await client.query(
          `INSERT INTO payouts (id, teacher_id, amount, note, at) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (id) DO UPDATE SET amount=EXCLUDED.amount, note=EXCLUDED.note`,
          [r.id, r.teacherId, Number(r.amount) || 0, r.note || null,
           r.at || new Date().toISOString()]);
        out.payouts = (out.payouts || 0) + 1;
      }
      for (const r of dump.ratings || []) {
        await client.query(
          `INSERT INTO ratings (teacher_id, code, stars, at) VALUES ($1,$2,$3,$4)
           ON CONFLICT (teacher_id, code) DO UPDATE SET stars=EXCLUDED.stars, at=EXCLUDED.at`,
          [r.teacherId, r.code, Number(r.stars) || 0, r.at || new Date().toISOString()]);
        out.ratings = (out.ratings || 0) + 1;
      }
      /* Незавершённые билеты — если они были в копии. Чужому коду работу
         не приписываем: условие то же, что при обычном сохранении. */
      for (const r of dump.works || []) {
        const own = await client.query(`SELECT 1 FROM access_codes WHERE code = $1`, [r.code]);
        if (!own.rows[0]) continue;
        await client.query(
          `INSERT INTO works (id, code, created, updated, kind, subject, title, summary, payload)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)
           ON CONFLICT (id) DO UPDATE SET updated = EXCLUDED.updated, title = EXCLUDED.title,
             summary = EXCLUDED.summary, payload = EXCLUDED.payload
           WHERE works.code = EXCLUDED.code`,
          [r.id, r.code, r.created || new Date().toISOString(), r.updated || new Date().toISOString(),
           r.kind || null, r.subject || null, r.title || null,
           JSON.stringify(r.summary || {}), JSON.stringify(r.payload || {})]);
        out.works = (out.works || 0) + 1;
      }
      for (const r of dump.ratingRemovals || []) {
        await client.query(
          `INSERT INTO rating_removals (id, teacher_id, code, stars, reason, at)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
          [r.id, r.teacherId, r.code, Number(r.stars) || 0, r.reason || "", r.at || new Date().toISOString()]);
      }
      /* Счётчики id двигаем за импортом: иначе первая же новая работа
         встала бы на занятый номер. */
      await client.query(`SELECT setval(pg_get_serial_sequence('submissions','id'),
                                 GREATEST((SELECT COALESCE(MAX(id),0) FROM submissions), 1))`);
      await client.query(`SELECT setval(pg_get_serial_sequence('payouts','id'),
                                 GREATEST((SELECT COALESCE(MAX(id),0) FROM payouts), 1))`);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  return { kind: "postgres", init, createCode, getCode, activate, listCodes, close, pool,
           currentSession, getProgress, getProgressVersioned, saveProgress, saveProgressIf, resetProgress, replaceCode,
           wasPaymentProcessed, markPaymentProcessed, claimPayment, releasePayment, fulfillPayment,
           takeAiCheck, refundAiCheck, aiUsed, addAiChecks, bumpAiUsage, aiUsageStats,
           logVerdict, attachSelfScore, verdictStats, usersStats,
           disputeAdd, disputeRecent, disputesList, disputeHandled,
           workSave, worksOf, workGet, workDelete, exportWorks, cleanupOld,
           teacherCreate, teacherByCode, teacherByEmail, teacherById, teachersList,
           teacherSetActive, teacherSetCode, teacherSetPrice, teacherSetOpen, teacherSetFreeAllowed, teacherSetClasses, teacherDecide,
           showcase, linkDirect, ratingSet, ratingOf, ratingStats,
           ratingsList, ratingDelete, ratingRemovals,
           inviteCreate, inviteGet, invitesOf, inviteRevoke, inviteDelete,
           linkByInvite, teacherOfCode, unlinkStudent, setStudentName, setLinkGroup, renameGroup, setLinkFree,
           studentsOf, teacherStats,
           creditsOf, freeUsedToday, freeExtraOf, submissionCreate, submissionsOfTeacher, submissionsOfStudent,
           submissionById, submissionCheck, submissionRevise, teacherMoney,
           payoutRegistry, payoutPeriod, payoutsOf, payoutAdd, payoutDelete,
           exportAll, importAll };
}

/* ============================================================
   Реализация на файле (только для локальной разработки)
   ============================================================ */
function fileStore() {
  function load() {
    try {
      return JSON.parse(fs.readFileSync(CODES_FILE, "utf8"));
    } catch (e) {
      return {};
    }
  }
  function save(all) {
    fs.mkdirSync(path.dirname(CODES_FILE), { recursive: true });
    fs.writeFileSync(CODES_FILE, JSON.stringify(all, null, 2));
  }
  function toRec(code, r) {
    if (!r) return null;
    return {
      code,
      subjects: r.subjects || [],
      created: r.created || null,
      activations: r.activations || 0,
      maxActivations: r.maxActivations ?? null,
      expires: r.expires || null,
      lastUsed: r.lastUsed || null,
      note: r.note || null,
      session: r.session || 0,
      aiUsed: r.aiUsed || 0,
      aiExtra: r.aiExtra || 0,
      freeExtra: r.freeExtra || 0,
      aiRev: r.aiRev || 0,
      studentName: r.studentName || null
    };
  }

  async function init() {
    if (!fs.existsSync(CODES_FILE)) save({});
  }

  async function createCode(code, rec) {
    const all = load();
    if (all[code]) return null;
    all[code] = {
      subjects: rec.subjects || [],
      created: new Date().toISOString(),
      activations: 0,
      maxActivations: rec.maxActivations ?? null,
      expires: rec.expires || null,
      note: rec.note || null
    };
    save(all);
    return toRec(code, all[code]);
  }

  async function getCode(code) {
    return toRec(code, load()[code]);
  }

  async function activate(code) {
    const all = load();
    const r = all[code];
    if (!r) return { status: NOT_FOUND };
    if (r.expires && Date.now() > new Date(r.expires).getTime())
      return { status: EXPIRED, rec: toRec(code, r) };
    if (r.maxActivations && (r.activations || 0) >= r.maxActivations)
      return { status: USED_UP, rec: toRec(code, r) };

    r.activations = (r.activations || 0) + 1;
    r.session = (r.session || 0) + 1;
    r.lastUsed = new Date().toISOString();
    save(all);
    return { status: OK, rec: toRec(code, r) };
  }

  async function listCodes(limit = 200) {
    const all = load();
    return Object.keys(all)
      .filter(c => c !== "__payments")
      .map(c => toRec(c, all[c]))
      .sort((a, b) => String(b.created).localeCompare(String(a.created)))
      .slice(0, limit);
  }

  async function close() {}

  async function wasPaymentProcessed(paymentId) {
    const all = load();
    const p = all.__payments || {};
    return Boolean(p[paymentId] && p[paymentId].code);
  }
  async function markPaymentProcessed(paymentId, code) {
    const all = load();
    all.__payments = all.__payments || {};
    all.__payments[paymentId] = { code, at: new Date().toISOString() };
    save(all);
  }
  async function claimPayment(paymentId) {
    const all = load();
    all.__payments = all.__payments || {};
    const cur = all.__payments[paymentId];
    if (cur && (cur.code || Date.now() - Date.parse(cur.at || 0) < 10 * 60 * 1000)) return false;
    all.__payments[paymentId] = { code: null, at: new Date().toISOString() };
    save(all);
    return true;
  }
  async function fulfillPayment(paymentId, { newCode, aiPack, tutorPack, pack, freeExtra }) {
    const all = load();
    all.__payments = all.__payments || {};
    let result = null;
    if (newCode) {
      const prevCode = Object.keys(all).find(c => c !== "__payments" && String(all[c].note || "").startsWith("yookassa:" + paymentId));
      if (prevCode) {
        result = { ...toRec(prevCode, all[prevCode]), recovered: true };
      } else {
        if (all[newCode.code]) return null;
        all[newCode.code] = { subjects: newCode.rec.subjects || [], created: new Date().toISOString(), activations: 0,
          maxActivations: newCode.rec.maxActivations ?? null, expires: newCode.rec.expires || null,
          note: newCode.rec.note || null, session: 0, aiUsed: 0, aiExtra: 0 };
        result = toRec(newCode.code, all[newCode.code]);
      }
      all.__payments[paymentId] = { code: result.code, at: new Date().toISOString() };
    } else if (aiPack) {
      const rec = all[aiPack.code];
      if (rec) {
        /* Счётчик начинается заново, остаток переносится (см. addAiChecks). */
        rec.aiExtra = (rec.aiExtra || 0) - (rec.aiUsed || 0) + aiPack.checks;
        rec.aiUsed = 0;
        rec.aiRev = (rec.aiRev || 0) + 1;
        result = { used: 0, extra: rec.aiExtra, rev: rec.aiRev };
      }
      all.__payments[paymentId] = { code: aiPack.code, at: new Date().toISOString() };
    } else if (pack) {
      const note = "pack:" + paymentId;
      const prev = Object.keys(all).filter(c => c !== "__payments" &&
                     String(all[c].note || "").startsWith(note));
      if (prev.length) {
        result = { codes: prev, recovered: true };
      } else {
        for (const code of pack.codes) if (all[code]) return null;   // коллизия — вызывающий повторит
        for (const code of pack.codes) {
          all[code] = { subjects: pack.rec.subjects || [], created: new Date().toISOString(),
            activations: 0, maxActivations: pack.rec.maxActivations ?? null,
            expires: pack.rec.expires || null, note: pack.rec.note || null,
            session: 0, aiUsed: 0, aiExtra: 0 };
        }
        result = { codes: pack.codes.slice() };
      }
      all.__payments[paymentId] = { code: result.codes[0] || null, at: new Date().toISOString() };
    } else if (tutorPack) {
      const t = loadTeam();
      result = creditsAddFile(t, tutorPack.code, tutorPack.teacherId, tutorPack.count, tutorPack.price);
      saveTeam(t);
      all.__payments[paymentId] = { code: tutorPack.code, at: new Date().toISOString() };
    } else if (freeExtra) {
      const rec = all[freeExtra.code];
      if (rec) {
        rec.freeExtra = Number(rec.freeExtra || 0) + Number(freeExtra.count);
        result = { extra: rec.freeExtra };
      }
      all.__payments[paymentId] = { code: freeExtra.code, at: new Date().toISOString() };
    }
    save(all);
    return result;
  }
  async function releasePayment(paymentId) {
    const all = load();
    if (all.__payments && all.__payments[paymentId] && !all.__payments[paymentId].code) {
      delete all.__payments[paymentId];
      save(all);
    }
  }

  async function currentSession(code) {
    const r = load()[code];
    return r ? (r.session || 0) : null;
  }

  async function replaceCode(oldCode, newCode) {
    const all = load();
    const r = all[oldCode];
    if (!r) return null;
    all[newCode] = { ...r, session: (r.session || 0) + 1 };
    delete all[oldCode];
    save(all);
    const prog = loadProgress();
    if (prog[oldCode]) {
      prog[newCode] = prog[oldCode];
      delete prog[oldCode];
      fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
      fs.writeFileSync(PROGRESS_FILE, JSON.stringify(prog, null, 2));
    }
    return { code: newCode, subjects: r.subjects || [], session: all[newCode].session };
  }

  const PROGRESS_FILE = path.join(path.dirname(CODES_FILE), "progress.json");
  /* Кабинеты преподавателей для местной разработки: один файл на всё,
     структура та же, что таблицы в Postgres. */
  const TEAM_FILE = path.join(path.dirname(CODES_FILE), "team.json");
  function loadTeam() {
    try {
      const t = JSON.parse(fs.readFileSync(TEAM_FILE, "utf8"));
      return { teachers: t.teachers || {}, invites: t.invites || {},
               links: Array.isArray(t.links) ? t.links : [],
               credits: t.credits || {},
               subs: Array.isArray(t.subs) ? t.subs : [],
               subSeq: Number(t.subSeq || 0),
               payouts: Array.isArray(t.payouts) ? t.payouts : [],
               paySeq: Number(t.paySeq || 0),
               /* Перечисляем поля явно, поэтому всякое новое надо сюда
                  добавлять: забытое молча теряется при следующем чтении. */
               ratings: Array.isArray(t.ratings) ? t.ratings : [],
               ratingRemovals: Array.isArray(t.ratingRemovals) ? t.ratingRemovals : [] };
    } catch (e) {
      return { teachers: {}, invites: {}, links: [], credits: {}, subs: [], subSeq: 0,
               payouts: [], paySeq: 0, ratings: [], ratingRemovals: [] };
    }
  }
  function saveTeam(t) {
    fs.mkdirSync(path.dirname(TEAM_FILE), { recursive: true });
    fs.writeFileSync(TEAM_FILE, JSON.stringify(t, null, 2));
  }
  function loadProgress() {
    try { return JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf8")); } catch (e) { return {}; }
  }
  /* Запись в progress.json (сборка 909): { __v: версия, data: снимок }.
     Старые записи (просто снимок, без __v) читаются как версия 0 — прогресс сохраняется.
     Чтение, сравнение и запись идут синхронно, без await между ними, — атомарно. */
  function unwrapProgress(e) {
    if (e && typeof e === "object" && Object.prototype.hasOwnProperty.call(e, "__v") && Object.prototype.hasOwnProperty.call(e, "data"))
      return { data: e.data, version: Number(e.__v) || 0, updated: e.__u || null };
    return { data: e || null, version: 0, updated: null };
  }
  /* Суточные срезы в файловом хранилище: code → { "ГГГГ-ММ-ДД": итоги }. */
  const DAILY_FILE = path.join(path.dirname(CODES_FILE), "progress-daily.json");
  function loadDaily() { try { return JSON.parse(fs.readFileSync(DAILY_FILE, "utf8")); } catch (e) { return {}; } }
  function snapDaily(code, data) {
    try {
      const all = loadDaily();
      const day = new Date().toISOString().slice(0, 10);
      all[code] = all[code] || {};
      all[code][day] = summarizeProgress(data).stats;
      fs.mkdirSync(path.dirname(DAILY_FILE), { recursive: true });
      fs.writeFileSync(DAILY_FILE, JSON.stringify(all, null, 2));
    } catch (e) { /* история журнала не стоит падения сохранения */ }
  }
  /* Самый свежий срез не позже начала периода. */
  function baseOf(days, code, daily) {
    const edge = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const mine = daily[code] || {};
    const day = Object.keys(mine).filter(d => d <= edge).sort().pop();
    return day ? mine[day] : null;
  }

  function writeProgressFile(all) {
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(all, null, 2));
  }
  async function getProgress(code) {
    return unwrapProgress(loadProgress()[code]).data;
  }
  async function getProgressVersioned(code) {
    return unwrapProgress(loadProgress()[code]);
  }
  async function saveProgress(code, data) {
    const all = loadProgress();
    const cur = unwrapProgress(all[code]);
    all[code] = { __v: cur.version + 1, __u: new Date().toISOString(), data };
    writeProgressFile(all);
    snapDaily(code, data);
  }
  async function saveProgressIf(code, data, baseVersion) {
    const base = Number(baseVersion) || 0;
    const all = loadProgress();
    const cur = unwrapProgress(all[code]);
    if (cur.version !== base) return { ok: false, version: cur.version, data: cur.data };
    all[code] = { __v: base + 1, __u: new Date().toISOString(), data };
    writeProgressFile(all);
    snapDaily(code, data);
    return { ok: true, version: base + 1 };
  }
  async function resetProgress(code) {
    const all = loadProgress();
    const cur = unwrapProgress(all[code]);
    all[code] = { __v: cur.version + 1, __u: new Date().toISOString(), data: {} };
    writeProgressFile(all);
    return cur.version + 1;
  }

  /* ---------- проверки нейросетью ---------- */
  const AI_FILE = path.join(path.dirname(CODES_FILE), "ai-usage.json");
  function loadAi() { try { return JSON.parse(fs.readFileSync(AI_FILE, "utf8")); } catch (e) { return {}; } }
  async function bumpAiUsage(input, output) {
    const all = loadAi();
    const day = new Date().toISOString().slice(0, 10);
    const d = all[day] = all[day] || { checks: 0, input: 0, output: 0 };
    d.checks += 1; d.input += input || 0; d.output += output || 0;
    fs.mkdirSync(path.dirname(AI_FILE), { recursive: true });
    fs.writeFileSync(AI_FILE, JSON.stringify(all, null, 2));
  }
  async function aiUsageStats() {
    const all = loadAi();
    const today = new Date().toISOString().slice(0, 10);
    const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const sum = days => days.reduce((a, d) => ({ checks: a.checks + d.checks, input: a.input + d.input, output: a.output + d.output }),
      { checks: 0, input: 0, output: 0 });
    const days = Object.entries(all);
    return {
      today: sum(days.filter(([d]) => d === today).map(([, v]) => v)),
      month: sum(days.filter(([d]) => d > monthAgo).map(([, v]) => v)),
      total: sum(days.map(([, v]) => v))
    };
  }

  async function takeAiCheck(code, base) {
    const all = load();
    const rec = all[code];
    if (!rec) return { ok: false, used: base, extra: 0, rev: 0 };
    const used = rec.aiUsed || 0, extra = rec.aiExtra || 0;
    if (used >= base + extra) return { ok: false, used, extra, rev: rec.aiRev || 0 };
    rec.aiUsed = used + 1;
    rec.aiRev = (rec.aiRev || 0) + 1;
    save(all);
    return { ok: true, used: rec.aiUsed, extra, rev: rec.aiRev };
  }
  async function refundAiCheck(code) {
    const all = load();
    const rec = all[code];
    if (!rec) return 0;
    rec.aiUsed = Math.max((rec.aiUsed || 0) - 1, 0);
    rec.aiRev = (rec.aiRev || 0) + 1;
    save(all);
    return rec.aiUsed;
  }
  async function aiUsed(code) {
    const rec = load()[code];
    return rec ? (rec.aiUsed || 0) : 0;
  }
/* При докупке счётчик проверок начинается заново: израсходованные
   списываются, а остаток переносится в новый пакет. Ученик видит
   «израсходовано 0 из N», а не накопительный итог за всё время.
   Остаток при этом не теряется: extra_new = extra - used + куплено. */
  async function addAiChecks(code, n) {
    const all = load();
    const rec = all[code];
    if (!rec) return null;
    rec.aiExtra = (rec.aiExtra || 0) - (rec.aiUsed || 0) + n;
    rec.aiUsed = 0;
    rec.aiRev = (rec.aiRev || 0) + 1;
    save(all);
    return { used: 0, extra: rec.aiExtra, rev: rec.aiRev };
  }

  /* ---------- журнал расхождений (файловый вариант) ---------- */
  const V_FILE = path.join(path.dirname(CODES_FILE), "ai-verdicts.json");
  function loadV() { try { return JSON.parse(fs.readFileSync(V_FILE, "utf8")); } catch (e) { return []; } }
  function saveV(list) {
    fs.mkdirSync(path.dirname(V_FILE), { recursive: true });
    fs.writeFileSync(V_FILE, JSON.stringify(list.slice(-5000), null, 1));
  }
  async function logVerdict(v) {
    const list = loadV();
    list.push({ at: new Date().toISOString(), taskId: v.taskId, taskN: v.taskN,
                aiScore: v.aiScore, maxScore: v.maxScore, selfScore: v.selfScore ?? null, answerLen: v.answerLen ?? null });
    saveV(list);
  }
  async function attachSelfScore(taskId, selfScore) {
    const list = loadV();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].taskId === taskId && list[i].selfScore == null) { list[i].selfScore = selfScore; saveV(list); return; }
    }
  }

  /* ---------- история работ (файловый вариант) ---------- */
  const W_FILE = path.join(path.dirname(CODES_FILE), "works.json");
  const WORKS_KEEP = Math.max(5, Number(process.env.WORKS_KEEP || 40));
  function loadW() { try { return JSON.parse(fs.readFileSync(W_FILE, "utf8")); } catch (e) { return {}; } }
  function saveW(all) {
    fs.mkdirSync(path.dirname(W_FILE), { recursive: true });
    fs.writeFileSync(W_FILE, JSON.stringify(all));
  }
  async function workSave(w) {
    const all = loadW();
    const prev = all[w.id];
    if (prev && prev.code !== w.code) return false;     // чужая работа
    all[w.id] = { id: w.id, code: w.code,
                  created: (prev && prev.created) || new Date().toISOString(),
                  updated: new Date().toISOString(),
                  kind: w.kind || null, subject: w.subject || null,
                  title: w.title || null, summary: w.summary || {}, payload: w.payload || {} };
    const mine = Object.values(all).filter(r => r.code === w.code)
      .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
    for (const extra of mine.slice(WORKS_KEEP)) delete all[extra.id];
    saveW(all);
    return true;
  }
  async function worksOf(code, limit = 40) {
    return Object.values(loadW()).filter(r => r.code === code)
      .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
      .slice(0, Math.min(100, Math.max(1, limit)))
      .map(({ payload, ...rest }) => rest);
  }
  async function workGet(code, id) {
    const r = loadW()[id];
    return (r && r.code === code) ? r : null;
  }
  async function workDelete(code, id) {
    const all = loadW();
    if (!all[id] || all[id].code !== code) return false;
    delete all[id]; saveW(all); return true;
  }

  /* ---------- несогласие с оценкой (файловый вариант) ---------- */
  const D_FILE = path.join(path.dirname(CODES_FILE), "ai-disputes.json");
  function loadD() { try { return JSON.parse(fs.readFileSync(D_FILE, "utf8")); } catch (e) { return []; } }
  function saveD(list) {
    fs.mkdirSync(path.dirname(D_FILE), { recursive: true });
    fs.writeFileSync(D_FILE, JSON.stringify(list.slice(-2000), null, 1));
  }
  async function disputeAdd(d) {
    const list = loadD();
    const rec = { id: (list.length ? Number(list[list.length - 1].id || 0) : 0) + 1,
                  at: new Date().toISOString(), code: d.code || null,
                  task_id: d.taskId, task_n: d.taskN ?? null, answer: d.answer || null,
                  ai_score: d.aiScore ?? null, self_score: d.selfScore ?? null,
                  max_score: d.maxScore ?? null,
                  summary: d.summary || null, criteria: d.criteria || [],
                  comment: d.comment || null, handled: false };
    list.push(rec); saveD(list);
    return { id: rec.id, at: rec.at };
  }
  async function disputeRecent(code, taskId, minutes = 60) {
    const since = Date.now() - minutes * 60000;
    return loadD().filter(d => d.code === code && d.task_id === taskId && Date.parse(d.at) > since).length;
  }
  async function disputesList(limit = 50) {
    return loadD().slice(-Math.min(500, Math.max(1, limit))).reverse();
  }
  async function disputeHandled(id, handled = true) {
    const list = loadD();
    const r = list.find(d => Number(d.id) === Number(id));
    if (!r) return false;
    r.handled = !!handled; saveD(list); return true;
  }
  async function verdictStats(days = 30) {
    const since = Date.now() - days * 86400000;
    const by = {};
    for (const v of loadV()) {
      if (Date.parse(v.at) < since) continue;
      const b = by[v.taskN] = by[v.taskN] || { task_n: v.taskN, n: 0, with_self: 0, same: 0, self_higher: 0, ai_higher: 0, sum_ai: 0, sum_self: 0 };
      b.n++; b.sum_ai += v.aiScore;
      if (v.selfScore != null) {
        b.with_self++; b.sum_self += v.selfScore;
        if (v.selfScore === v.aiScore) b.same++;
        else if (v.selfScore > v.aiScore) b.self_higher++;
        else b.ai_higher++;
      }
    }
    return Object.values(by).sort((a, b) => a.task_n - b.task_n).map(b => ({
      task_n: b.task_n, n: b.n, with_self: b.with_self, same: b.same, self_higher: b.self_higher, ai_higher: b.ai_higher,
      avg_ai: b.n ? +(b.sum_ai / b.n).toFixed(2) : 0, avg_self: b.with_self ? +(b.sum_self / b.with_self).toFixed(2) : null
    }));
  }

  /* Сводка по ученикам — то же, что в варианте с PostgreSQL. */
  async function usersStats() {
    const all = load();
    const now = Date.now(), day = 86400000;
    const recs = Object.keys(all).filter(c => c !== "__payments").map(c => toRec(c, all[c]))
      .filter(r => !/(тест|test)/i.test(String(r.note || "")));
    const since = (v, ms) => v && (now - Date.parse(v)) < ms;
    return {
      total: recs.length,
      active: recs.filter(r => !r.expires || Date.parse(r.expires) > now).length,
      activated: recs.filter(r => (r.activations || 0) > 0).length,
      day: recs.filter(r => since(r.lastUsed, day)).length,
      week: recs.filter(r => since(r.lastUsed, 7 * day)).length,
      newDay: recs.filter(r => since(r.created, day)).length
    };
  }

  /* ---------- кабинет преподавателя (местная разработка) ---------- */

  function tRow(r) {
    if (!r) return null;
    return { id: r.id, code: r.code, name: r.name, email: r.email || null,
             price: r.price == null ? null : Number(r.price),
             status: r.status || "approved",
             years: r.years == null ? null : Number(r.years),
             proof: r.proof || null, about: r.about || null, reason: r.reason || null,
             active: r.active !== false, open: r.open === true,
             freeAllowed: r.freeAllowed === true,
             classes: Array.isArray(r.classes) ? r.classes : [], created: r.created || null,
             decided: r.decided || null, lastUsed: r.lastUsed || null };
  }
  function iRow(r) {
    if (!r) return null;
    const expired = r.expires ? Date.parse(r.expires) <= Date.now() : false;
    const usedUp = r.maxUses != null && Number(r.uses || 0) >= Number(r.maxUses);
    return { token: r.token, teacherId: r.teacherId, groupName: r.groupName || null, name: r.name || null,
             maxUses: r.maxUses ?? null, uses: Number(r.uses || 0), expires: r.expires || null,
             revoked: r.revoked === true, created: r.created || null,
             live: r.revoked !== true && !expired && !usedUp };
  }

  async function teacherCreate({ id, code, name, email, status, years, proof, about }) {
    const t = loadTeam();
    t.teachers[id] = { id, code, name, email: email || null, price: null, active: true,
                       status: status || "approved",
                       years: years == null ? null : Number(years),
                       proof: proof || null, about: about || null, reason: null,
                       created: new Date().toISOString(), decided: null, lastUsed: null };
    saveTeam(t);
    return tRow(t.teachers[id]);
  }
  async function teacherDecide(id, status, reason) {
    const t = loadTeam();
    const x = t.teachers[id];
    if (!x || (x.status || "approved") !== "new") return null;
    x.status = status; x.reason = reason || null; x.decided = new Date().toISOString();
    saveTeam(t);
    return tRow(x);
  }
  async function teacherByCode(code) {
    const t = loadTeam();
    const found = Object.values(t.teachers).find(x =>
      x.code === code && x.active !== false && (x.status || "approved") === "approved");
    if (!found) return null;
    found.lastUsed = new Date().toISOString();
    saveTeam(t);
    return tRow(found);
  }
  async function teacherByEmail(email) {
    const t = loadTeam();
    const mail = String(email || "").toLowerCase();
    const found = Object.values(t.teachers)
      .filter(x => String(x.email || "").toLowerCase() === mail)
      .sort((a, b) => String(a.created).localeCompare(String(b.created)))[0];
    return tRow(found);
  }
  async function teacherSetCode(id, code) {
    const t = loadTeam();
    if (!t.teachers[id]) return null;
    t.teachers[id].code = code;
    saveTeam(t);
    return tRow(t.teachers[id]);
  }
  async function teacherById(id) { return tRow(loadTeam().teachers[id]); }
  async function teacherSetPrice(id, price) {
    const t = loadTeam();
    if (!t.teachers[id]) return null;
    t.teachers[id].price = price == null ? null : Math.round(Number(price));
    saveTeam(t);
    return tRow(t.teachers[id]);
  }
  async function teacherSetOpen(id, open) {
    const t = loadTeam();
    if (!t.teachers[id]) return null;
    t.teachers[id].open = Boolean(open);
    saveTeam(t);
    return tRow(t.teachers[id]);
  }
  async function teacherSetFreeAllowed(id, allowed) {
    const t = loadTeam();
    if (!t.teachers[id]) return null;
    t.teachers[id].freeAllowed = Boolean(allowed);
    saveTeam(t);
    return tRow(t.teachers[id]);
  }

  /* ---------- витрина и оценки ---------- */
  function ratingsAll(t) { return (t.ratings = t.ratings || []); }
  function statsOf(t, id) {
    const mine = ratingsAll(t).filter(r => r.teacherId === id);
    if (!mine.length) return { count: 0, avg: null };
    const avg = mine.reduce((a, r) => a + Number(r.stars || 0), 0) / mine.length;
    return { count: mine.length, avg: Math.round(avg * 100) / 100 };
  }

  async function showcase() {
    const t = loadTeam();
    return Object.values(t.teachers)
      .filter(x => x.open === true && x.active !== false &&
                   (x.status || "approved") === "approved" && x.price != null)
      .map(x => ({
        id: x.id, name: x.name, years: x.years ?? null, about: x.about || null,
        price: Number(x.price),
        done: t.subs.filter(s => s.teacherId === x.id && s.status === "done").length,
        rating: statsOf(t, x.id)
      }))
      .sort((a, b) => (b.rating.avg || 0) - (a.rating.avg || 0) || b.done - a.done ||
                      String(a.name).localeCompare(String(b.name)));
  }

  async function ratingStats(teacherId) { return statsOf(loadTeam(), teacherId); }

  async function ratingOf(teacherId, code) {
    const r = ratingsAll(loadTeam()).find(x => x.teacherId === teacherId && x.code === code);
    return r ? { stars: Number(r.stars), at: r.at || null } : null;
  }

  async function ratingSet(teacherId, code, stars) {
    const n = Math.round(Number(stars));
    if (!(n >= 1 && n <= 5)) return { error: "bad_stars" };
    const t = loadTeam();
    const list = ratingsAll(t);
    const cur = list.find(x => x.teacherId === teacherId && x.code === code);
    if (cur) { cur.stars = n; cur.at = new Date().toISOString(); }
    else list.push({ teacherId, code, stars: n, at: new Date().toISOString() });
    saveTeam(t);
    return { ok: true, stars: n };
  }

  async function ratingsList({ limit = 300 } = {}) {
    const t = loadTeam();
    const all = load();
    return ratingsAll(t)
      .slice()
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, limit)
      .map(r => ({
        teacherId: r.teacherId, teacherName: (t.teachers[r.teacherId] || {}).name || null,
        code: r.code, studentName: (all[r.code] || {}).studentName || null,
        stars: Number(r.stars), at: r.at || null
      }));
  }

  async function ratingDelete(teacherId, code, reason) {
    const t = loadTeam();
    const list = ratingsAll(t);
    const i = list.findIndex(x => x.teacherId === teacherId && x.code === code);
    if (i < 0) return { error: "not_found" };
    const gone = list.splice(i, 1)[0];
    t.ratingRemovals = t.ratingRemovals || [];
    t.ratingRemovals.push({ id: (t.ratingRemovals.length + 1), teacherId, code,
                            stars: Number(gone.stars), reason: String(reason || "без причины").slice(0, 500),
                            at: new Date().toISOString() });
    saveTeam(t);
    return { ok: true };
  }

  async function ratingRemovals({ limit = 100 } = {}) {
    const t = loadTeam();
    return (t.ratingRemovals || [])
      .slice().sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit)
      .map(r => ({ ...r, teacherName: (t.teachers[r.teacherId] || {}).name || null }));
  }

  async function linkDirect(code, teacherId) {
    const t = loadTeam();
    const x = t.teachers[teacherId];
    if (!x || x.active === false || (x.status || "approved") !== "approved" ||
        x.open !== true || x.price == null) return { ok: false, why: "NOT_AVAILABLE" };
    const live = t.links.find(l => l.code === code && !l.leftAt);
    if (live) {
      return live.teacherId === teacherId
        ? { ok: true, already: true, teacher: tRow(x) }
        : { ok: false, why: "HAS_TEACHER" };
    }
    const old = t.links.find(l => l.code === code && l.teacherId === teacherId);
    if (old) { old.leftAt = null; old.joined = new Date().toISOString(); }
    else t.links.push({ code, teacherId, groupName: null, invite: null,
                        joined: new Date().toISOString(), leftAt: null });
    saveTeam(t);
    return { ok: true, teacher: tRow(x) };
  }

  async function teachersList() {
    const t = loadTeam();
    return Object.values(t.teachers)
      .map(x => ({ ...tRow(x), students: t.links.filter(l => l.teacherId === x.id && !l.leftAt).length }))
      .sort((a, b) => (a.status === "new" ? 0 : 1) - (b.status === "new" ? 0 : 1)
                   || String(b.created).localeCompare(String(a.created)));
  }
  async function teacherSetActive(id, active) {
    const t = loadTeam();
    if (!t.teachers[id]) return false;
    t.teachers[id].active = Boolean(active);
    saveTeam(t);
    return true;
  }

  async function inviteCreate({ token, teacherId, groupName, name, maxUses, expires }) {
    const t = loadTeam();
    t.invites[token] = { token, teacherId, groupName: groupName || null, name: name || null,
                         maxUses: maxUses == null ? null : Number(maxUses), uses: 0,
                         expires: expires || null, revoked: false, created: new Date().toISOString() };
    saveTeam(t);
    return iRow(t.invites[token]);
  }
  async function inviteGet(token) {
    const t = loadTeam();
    const inv = t.invites[token];
    if (!inv) return null;
    const teacher = t.teachers[inv.teacherId];
    const out = iRow(inv);
    out.teacherName = teacher ? teacher.name : null;
    if (!teacher || teacher.active === false) out.live = false;
    return out;
  }
  async function invitesOf(teacherId) {
    const t = loadTeam();
    return Object.values(t.invites).filter(i => i.teacherId === teacherId)
      .sort((a, b) => String(b.created).localeCompare(String(a.created))).map(iRow);
  }
  async function inviteRevoke(token, teacherId) {
    const t = loadTeam();
    const inv = t.invites[token];
    if (!inv || inv.teacherId !== teacherId) return false;
    inv.revoked = true;
    saveTeam(t);
    return true;
  }

  async function inviteDelete(token, teacherId) {
    const t = loadTeam();
    const inv = t.invites[token];
    if (!inv || inv.teacherId !== teacherId) return false;
    if (iRow(inv).live) return false;        // живое сначала отзывают
    delete t.invites[token];
    saveTeam(t);
    return true;
  }

  async function linkByInvite(token, code, studentName) {
    const t = loadTeam();
    const inv = t.invites[token];
    if (!inv) return { ok: false, why: "NOT_FOUND" };
    const teacher = t.teachers[inv.teacherId];
    if (!teacher || teacher.active === false) return { ok: false, why: "TEACHER_OFF" };
    if (inv.revoked) return { ok: false, why: "REVOKED" };
    if (inv.expires && Date.parse(inv.expires) <= Date.now()) return { ok: false, why: "EXPIRED" };

    const have = t.links.find(l => l.code === code && l.teacherId === inv.teacherId);
    if (!have) {
      if (inv.maxUses != null && Number(inv.uses || 0) >= Number(inv.maxUses)) return { ok: false, why: "USED_UP" };
      t.links.push({ code, teacherId: inv.teacherId, groupName: inv.groupName || null,
                     invite: token, joined: new Date().toISOString(), leftAt: null });
      inv.uses = Number(inv.uses || 0) + 1;
    } else if (have.leftAt) {
      have.leftAt = null;
      have.joined = new Date().toISOString();
    }
    saveTeam(t);

    const nm = String(inv.name || studentName || "").trim().slice(0, 100);
    if (nm) {
      const all = load();
      if (all[code] && !all[code].studentName) { all[code].studentName = nm; save(all); }
    }
    return { ok: true, teacherId: inv.teacherId, groupName: inv.groupName || null, name: nm || null };
  }

  async function teacherOfCode(code) {
    const t = loadTeam();
    const l = t.links.filter(x => x.code === code && !x.leftAt)
      .sort((a, b) => String(b.joined).localeCompare(String(a.joined)))[0];
    if (!l) return null;
    const teacher = t.teachers[l.teacherId];
    if (!teacher) return null;
    return { ...tRow(teacher), groupName: l.groupName || null, joined: l.joined || null,
             freeCheck: teacher.freeAllowed === true && l.free === true };
  }
  async function unlinkStudent(code, teacherId) {
    const t = loadTeam();
    const l = t.links.find(x => x.code === code && x.teacherId === teacherId && !x.leftAt);
    if (!l) return false;
    l.leftAt = new Date().toISOString();
    l.free = false;
    saveTeam(t);
    return true;
  }
  async function setLinkFree(code, teacherId, free) {
    const t = loadTeam();
    const l = t.links.find(x => x.code === code && x.teacherId === teacherId && !x.leftAt);
    if (!l) return false;
    l.free = Boolean(free);
    saveTeam(t);
    return true;
  }
  async function setStudentName(code, name) {
    const all = load();
    if (!all[code]) return false;
    all[code].studentName = String(name || "").trim().slice(0, 100) || null;
    save(all);
    return true;
  }
  async function teacherSetClasses(id, classes) {
    const t = loadTeam();
    if (!t.teachers[id]) return null;
    t.teachers[id].classes = Array.isArray(classes) ? classes : [];
    saveTeam(t);
    return tRow(t.teachers[id]);
  }
  async function renameGroup(teacherId, from, to) {
    const t = loadTeam();
    const name = String(to || "").trim().slice(0, 60) || null;
    let n = 0;
    for (const l of t.links) if (l.teacherId === teacherId && l.groupName === from) { l.groupName = name; n++; }
    for (const i of Object.values(t.invites)) if (i.teacherId === teacherId && i.groupName === from) i.groupName = name;
    saveTeam(t);
    return n;
  }
  async function setLinkGroup(code, teacherId, groupName) {
    const t = loadTeam();
    const l = t.links.find(x => x.code === code && x.teacherId === teacherId);
    if (!l) return false;
    l.groupName = String(groupName || "").trim().slice(0, 60) || null;
    saveTeam(t);
    return true;
  }

  /* ---------- проверки у преподавателя (файловая версия) ---------- */

  const creditKey = (code, teacherId) => code + "|" + teacherId;

  async function creditsOf(code, teacherId) {
    const c = loadTeam().credits[creditKey(code, teacherId)];
    if (!c) return { bought: 0, used: 0, left: 0, price: null };
    const bought = Number(c.bought || 0), used = Number(c.used || 0);
    return { bought, used, left: Math.max(0, bought - used),
             price: c.price == null ? null : Number(c.price) };
  }

  function creditsAddFile(t, code, teacherId, count, price) {
    const k = creditKey(code, teacherId);
    const c = t.credits[k] || { bought: 0, used: 0, price: null };
    c.bought = Number(c.bought || 0) + Number(count);
    c.price = price == null ? c.price : Number(price);
    c.updated = new Date().toISOString();
    t.credits[k] = c;
    return { bought: c.bought, used: Number(c.used || 0),
             left: c.bought - Number(c.used || 0), price: c.price };
  }

  function sRow(r, extra) {
    if (!r) return null;
    /* Старая работа (одно задание) разворачивается в тот же вид, что и
       новая: ниже по коду про два формата знать уже не нужно. */
    let items = Array.isArray(r.items) ? r.items : [];
    if (!items.length && r.taskId) {
      items = [{
        taskId: r.taskId, taskNo: r.taskNo ?? null, question: r.question || "",
        sourceText: r.sourceText || "", criteria: r.criteria || "", graph: r.graph || null,
        answer: r.answer || "", maxScore: r.maxScore ?? null,
        score: r.score ?? null, comment: r.comment || null
      }];
    }
    return { ...r, items, share: Number(r.price) - Number(r.fee), ...(extra || {}) };
  }

  /* Начало текущих суток по Москве (UTC+3, без перевода часов). */
  function mskDayStart() {
    const shifted = new Date(Date.now() + 3 * 3600000);
    return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 3 * 3600000;
  }
  function freeUsedIn(t, code) {
    const from = mskDayStart();
    return t.subs.filter(s => s.code === code && Number(s.price) === 0 && !s.extra && Date.parse(s.created) >= from).length;
  }
  async function freeUsedToday(code) { return freeUsedIn(loadTeam(), code); }
  async function freeExtraOf(code) { const r = load()[code]; return Number((r && r.freeExtra) || 0); }

  async function submissionCreate(sub) {
    const t = loadTeam();
    let usedExtra = false;
    if (sub.free && Number(sub.freeLimit) > 0 && freeUsedIn(t, sub.code) >= Number(sub.freeLimit)) {
      const all = load();
      const rec = all[sub.code];
      if (!rec || !(Number(rec.freeExtra || 0) > 0)) return { error: "free_limit" };
      rec.freeExtra = Number(rec.freeExtra) - 1;
      save(all);
      usedExtra = true;
    }
    const k = creditKey(sub.code, sub.teacherId);
    const c = t.credits[k];
    const left = c ? Number(c.bought || 0) - Number(c.used || 0) : 0;
    if (!sub.free) {
      if (left <= 0) return { error: "no_credits" };
      c.used = Number(c.used || 0) + 1;
    }
    t.subSeq = Number(t.subSeq || 0) + 1;
    const row = {
      id: t.subSeq, code: sub.code, teacherId: sub.teacherId,
      items: sub.items || [], varNo: sub.varNo ?? null,
      subject: sub.subject || null, sourceText: sub.sourceText || "",
      maxScore: sub.maxScore ?? null, price: Number(sub.price), fee: Number(sub.fee),
      score: null, comment: null, status: "queued", extra: usedExtra,
      created: new Date().toISOString(), checked: null
    };
    t.subs.push(row);
    saveTeam(t);
    return { submission: sRow(row), left: Math.max(0, sub.free ? left : left - 1), usedExtra };
  }

  function nameOfCode(code) {
    const all = load();
    const rec = all[code];
    if (rec && rec.studentName) return rec.studentName;
    const sum = summarizeProgress((loadProgress()[code] || {}).data ?? loadProgress()[code]);
    return sum.name || null;
  }

  async function submissionsOfTeacher(teacherId, { status = null, limit = 200 } = {}) {
    const t = loadTeam();
    return t.subs
      .filter(s => s.teacherId === teacherId && (!status || s.status === status))
      .sort((a, b) => (a.status === "queued" ? 0 : 1) - (b.status === "queued" ? 0 : 1)
                   || String(a.created).localeCompare(String(b.created)))
      .slice(0, limit)
      .map(s => sRow(s, { studentName: nameOfCode(s.code) }));
  }

  async function submissionsOfStudent(code, { limit = 100 } = {}) {
    const t = loadTeam();
    return t.subs
      .filter(s => s.code === code)
      .sort((a, b) => String(b.created).localeCompare(String(a.created)))
      .slice(0, limit)
      .map(s => sRow(s, { teacherName: (t.teachers[s.teacherId] || {}).name || null }));
  }

  async function submissionById(id, teacherId) {
    const t = loadTeam();
    const s = t.subs.find(x => x.id === Number(id) && x.teacherId === teacherId);
    return s ? sRow(s, { studentName: nameOfCode(s.code) }) : null;
  }

  async function submissionCheck(id, teacherId, { score, comment, items }) {
    const t = loadTeam();
    const s = t.subs.find(x => x.id === Number(id) && x.teacherId === teacherId && x.status === "queued");
    if (!s) return null;
    s.score = score == null ? null : Number(score);
    s.comment = comment || null;
    if (items) s.items = items;
    s.status = "done";
    s.checked = new Date().toISOString();
    saveTeam(t);
    return sRow(s);
  }

  async function submissionRevise(id, teacherId, { score, comment, items }) {
    const t = loadTeam();
    const s = t.subs.find(x => x.id === Number(id) && x.teacherId === teacherId && x.status === "done");
    if (!s) return null;
    if (!Array.isArray(s.revisions)) s.revisions = [];
    s.revisions.push({ score: s.score ?? null, comment: s.comment || null,
                       items: s.items || [], at: s.revised || s.checked || null });
    s.score = score == null ? null : Number(score);
    s.comment = comment || null;
    if (items) s.items = items;
    s.revised = new Date().toISOString();
    saveTeam(t);
    return sRow(s);
  }

  async function teacherMoney(teacherId) {
    const t = loadTeam();
    const mine = t.subs.filter(s => s.teacherId === teacherId);
    const sum = (list, f) => list.reduce((a, s) => a + f(s), 0);
    const done = mine.filter(s => s.status === "done");
    const queued = mine.filter(s => s.status === "queued");
    const mineP = (t.payouts || []).filter(p => p.teacherId === teacherId);
    const earned = sum(done, s => s.price - s.fee);
    const paid = mineP.reduce((a, p) => a + Number(p.amount || 0), 0);
    const last = mineP.map(p => p.at).sort().pop() || null;
    return {
      queued: queued.length, done: done.length,
      earned,
      pending: sum(queued, s => s.price - s.fee),
      fee: sum(done, s => s.fee),
      paid, owed: earned - paid, lastPayout: last
    };
  }

  /* ---------- выплаты преподавателям ---------- */
  async function payoutRegistry() {
    const t = loadTeam();
    const out = [];
    for (const [id, raw] of Object.entries(t.teachers)) {
      const tt = tRow(raw);
      const mine = t.subs.filter(s => s.teacherId === id);
      const sum = (list, f) => list.reduce((a, s) => a + f(s), 0);
      const done = mine.filter(s => s.status === "done");
      const queued = mine.filter(s => s.status === "queued");
      const mineP = (t.payouts || []).filter(p => p.teacherId === id);
      const earned = sum(done, s => s.price - s.fee);
      const paid = mineP.reduce((a, p) => a + Number(p.amount || 0), 0);
      out.push({
        id, name: tt.name, email: tt.email, price: tt.price,
        active: tt.active, status: tt.status,
        queued: queued.length, done: done.length,
        earned, pending: sum(queued, s => s.price - s.fee), fee: sum(done, s => s.fee),
        paid, owed: earned - paid,
        lastPayout: mineP.map(p => p.at).sort().pop() || null
      });
    }
    return out.sort((a, b) => b.owed - a.owed || String(a.name).localeCompare(String(b.name)));
  }

  async function payoutPeriod(from, to) {
    const t = loadTeam();
    const inRange = v => v && String(v) >= String(from) && String(v) < String(to);
    const out = {};
    const bucket = id => (out[id] = out[id] || { done: 0, earned: 0, fee: 0, paid: 0 });
    t.subs.filter(s => s.status === "done" && inRange(s.checked)).forEach(s => {
      const b = bucket(s.teacherId);
      b.done += 1; b.earned += Number(s.price) - Number(s.fee); b.fee += Number(s.fee);
    });
    (t.payouts || []).filter(p => inRange(p.at)).forEach(p => {
      bucket(p.teacherId).paid += Number(p.amount || 0);
    });
    return out;
  }

  async function payoutsOf(teacherId, { limit = 100 } = {}) {
    const t = loadTeam();
    return (t.payouts || [])
      .filter(p => p.teacherId === teacherId)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, limit);
  }

  async function payoutAdd(teacherId, { amount, note }) {
    const t = loadTeam();
    if (!t.teachers[teacherId]) return { error: "no_teacher" };
    if (!Array.isArray(t.payouts)) t.payouts = [];
    const done = t.subs.filter(s => s.teacherId === teacherId && s.status === "done");
    const earned = done.reduce((a, s) => a + (Number(s.price) - Number(s.fee)), 0);
    const paid = t.payouts.filter(p => p.teacherId === teacherId)
                          .reduce((a, p) => a + Number(p.amount || 0), 0);
    const owed = earned - paid;
    if (Number(amount) > owed) return { error: "too_much", owed };
    t.paySeq = Number(t.paySeq || 0) + 1;
    const row = { id: t.paySeq, teacherId, amount: Math.round(Number(amount)),
                  note: note || null, at: new Date().toISOString() };
    t.payouts.push(row);
    saveTeam(t);
    return { payout: row, owed: owed - row.amount };
  }

  async function payoutDelete(id) {
    const t = loadTeam();
    if (!Array.isArray(t.payouts)) return null;
    const i = t.payouts.findIndex(p => p.id === Number(id));
    if (i < 0) return null;
    const [row] = t.payouts.splice(i, 1);
    saveTeam(t);
    return row;
  }

  async function studentsOf(teacherId, { includeLeft = false } = {}) {
    const t = loadTeam();
    const all = load();
    const prog = loadProgress();
    const daily = loadDaily();
    return t.links
      .filter(l => l.teacherId === teacherId && (includeLeft || !l.leftAt))
      .sort((a, b) => String(b.joined).localeCompare(String(a.joined)))
      .map(l => {
        const r = all[l.code] || {};
        const snap = unwrapProgress(prog[l.code]);
        const sum = summarizeProgress(snap.data);
        return {
          code: l.code,
          name: r.studentName || sum.name || null,
          subjects: r.subjects || [],
          group: l.groupName || null,
          free: l.free === true,
          joined: l.joined || null,
          leftAt: l.leftAt || null,
          activated: Number(r.activations || 0) > 0,
          expires: r.expires || null,
          lastUsed: r.lastUsed || null,
          aiUsed: Number(r.aiUsed || 0),
          aiExtra: Number(r.aiExtra || 0),
          progressUpdated: snap.updated,
          stats: sum.stats,
          base: {
            since: Object.keys(daily[l.code] || {}).sort()[0] || null,
            d7: baseOf(7, l.code, daily), d30: baseOf(30, l.code, daily)
          },
          weak: sum.weak
        };
      });
  }

  async function teacherStats() {
    const t = loadTeam();
    const day = Date.now() - 86400000;
    return {
      teachers: Object.values(t.teachers).filter(x => x.active !== false).length,
      linked: t.links.filter(l => !l.leftAt).length,
      linkedDay: t.links.filter(l => !l.leftAt && Date.parse(l.joined || 0) > day).length,
      invites: Object.values(t.invites).filter(i => iRow(i).live).length
    };
  }

  async function exportAll() {
    const all = load();
    const codes = Object.keys(all).filter(c => c !== "__payments").map(c => toRec(c, all[c]));
    const prog = loadProgress();
    const progress = Object.keys(prog).map(code => { const e = unwrapProgress(prog[code]); return { code, data: e.data, updated: null, version: e.version }; });
    const p = all.__payments || {};
    const payments = Object.keys(p).map(id => ({ paymentId: id, code: p[id].code || null, created: p[id].at || null }));
    const team = loadTeam();
    const teachers = Object.values(team.teachers).map(tRow);
    const invites = Object.values(team.invites).map(r => ({
      token: r.token, teacherId: r.teacherId, groupName: r.groupName || null, name: r.name || null,
      maxUses: r.maxUses ?? null, uses: Number(r.uses || 0), expires: r.expires || null,
      revoked: r.revoked === true, created: r.created || null }));
    const links = team.links.map(l => ({ code: l.code, teacherId: l.teacherId,
      groupName: l.groupName || null, invite: l.invite || null, joined: l.joined || null, leftAt: l.leftAt || null }));
    /* Ключ остатка — «код|преподаватель»; в самом коде доступа чёрточки
       есть, а вертикальной черты нет, так что делим по последней. */
    const credits = Object.entries(team.credits || {}).map(([k, c]) => {
      const i = k.lastIndexOf("|");
      return { code: c.code || k.slice(0, i), teacherId: c.teacherId || k.slice(i + 1),
               bought: Number(c.bought || 0), used: Number(c.used || 0),
               price: c.price ?? null, updated: c.updated || null };
    });
    const submissions = (team.subs || []).map(s => ({ ...s }));
    const payouts = (team.payouts || []).map(p => ({ ...p }));
    const ratings = (team.ratings || []).map(r => ({ ...r }));
    const ratingRemovals = (team.ratingRemovals || []).map(r => ({ ...r }));
    return { codes, progress, payments, teachers, invites, links, credits, submissions, payouts,
             ratings, ratingRemovals };
  }
  async function exportWorks() {
    const works = Object.values(loadW()).map(r => ({ ...r }));
    return { skipped: false, bytes: JSON.stringify(works).length, count: works.length, works };
  }
  /* В файловом хранилище (местная разработка) чистить нечего. */
  async function cleanupOld() { return { daily: 0, verdicts: 0, works: 0 }; }

  async function importAll(dump, { replace = false } = {}) {
    const all = replace ? {} : load();
    const prog = replace ? {} : loadProgress();
    const team = replace
      ? { teachers: {}, invites: {}, links: [], credits: {}, subs: [], subSeq: 0, payouts: [], paySeq: 0 }
      : loadTeam();
    const out = { codes: 0, progress: 0, payments: 0, teachers: 0, invites: 0, links: 0,
                  credits: 0, submissions: 0, payouts: 0 };
    for (const r of dump.codes || []) {
      all[r.code] = { subjects: r.subjects || [], created: r.created || null, activations: r.activations || 0,
        maxActivations: r.maxActivations ?? null, expires: r.expires || null, lastUsed: r.lastUsed || null,
        note: r.note || null, session: r.session || 0, aiUsed: r.aiUsed || 0, aiExtra: r.aiExtra || 0,
        freeExtra: Number(r.freeExtra) || 0,
        aiRev: Math.max(Number(r.aiRev) || 0, (all[r.code] && all[r.code].aiRev) || 0) + 1,
        studentName: r.studentName || (all[r.code] && all[r.code].studentName) || null };
      out.codes++;
    }
    all.__payments = all.__payments || {};
    for (const r of dump.payments || []) { all.__payments[r.paymentId] = { code: r.code || null, at: r.created || null }; out.payments++; }
    for (const r of dump.progress || []) {
      const cur = unwrapProgress(prog[r.code]);
      prog[r.code] = { __v: Math.max(cur.version, Number(r.version) || 0) + 1, data: r.data || {} };
      out.progress++;
    }
    for (const r of dump.teachers || []) {
      team.teachers[r.id] = { id: r.id, code: r.code, name: r.name, email: r.email || null,
        active: r.active !== false, created: r.created || null, lastUsed: r.lastUsed || null,
        price: r.price ?? null, status: r.status || "approved", years: r.years ?? null,
        proof: r.proof || null, about: r.about || null, decided: r.decided || null,
        reason: r.reason || null, open: r.open === true, freeAllowed: r.freeAllowed === true,
        classes: Array.isArray(r.classes) ? r.classes : [] };
      out.teachers++;
    }
    for (const r of dump.invites || []) {
      const cur = team.invites[r.token];
      team.invites[r.token] = { token: r.token, teacherId: r.teacherId, groupName: r.groupName || null,
        name: r.name || null, maxUses: r.maxUses ?? null,
        uses: Math.max(Number(r.uses) || 0, (cur && Number(cur.uses)) || 0),
        expires: r.expires || null, revoked: r.revoked === true, created: r.created || null };
      out.invites++;
    }
    for (const r of dump.links || []) {
      const i = team.links.findIndex(l => l.code === r.code && l.teacherId === r.teacherId);
      const row = { code: r.code, teacherId: r.teacherId, groupName: r.groupName || null,
        invite: r.invite || null, joined: r.joined || null, leftAt: r.leftAt || null };
      if (i >= 0) team.links[i] = row; else team.links.push(row);
      out.links++;
    }
    /* Деньги: остатки проверок, работы и выплаты. */
    team.credits = team.credits || {};
    for (const r of dump.credits || []) {
      const k = creditKey(r.code, r.teacherId);
      const cur = team.credits[k] || {};
      team.credits[k] = { code: r.code, teacherId: r.teacherId,
        bought: Math.max(Number(r.bought) || 0, Number(cur.bought) || 0),
        used: Math.max(Number(r.used) || 0, Number(cur.used) || 0),
        price: r.price ?? null, updated: r.updated || null };
      out.credits++;
    }
    team.subs = team.subs || [];
    for (const r of dump.submissions || []) {
      const i = team.subs.findIndex(s => s.id === r.id);
      if (i >= 0) team.subs[i] = { ...r }; else team.subs.push({ ...r });
      team.subSeq = Math.max(Number(team.subSeq || 0), Number(r.id) || 0);
      out.submissions++;
    }
    team.payouts = team.payouts || [];
    for (const r of dump.payouts || []) {
      const i = team.payouts.findIndex(p => p.id === r.id);
      if (i >= 0) team.payouts[i] = { ...r }; else team.payouts.push({ ...r });
      team.paySeq = Math.max(Number(team.paySeq || 0), Number(r.id) || 0);
      out.payouts++;
    }
    team.ratings = team.ratings || [];
    for (const r of dump.ratings || []) {
      const i = team.ratings.findIndex(x => x.teacherId === r.teacherId && x.code === r.code);
      if (i >= 0) team.ratings[i] = { ...r }; else team.ratings.push({ ...r });
      out.ratings = (out.ratings || 0) + 1;
    }
    team.ratingRemovals = team.ratingRemovals || [];
    for (const r of dump.ratingRemovals || []) {
      if (!team.ratingRemovals.some(x => x.id === r.id)) team.ratingRemovals.push({ ...r });
    }
    if (Array.isArray(dump.works) && dump.works.length) {
      const w = replace ? {} : loadW();
      for (const r of dump.works) {
        if (!all[r.code]) continue;
        if (w[r.id] && w[r.id].code !== r.code) continue;
        w[r.id] = { ...r };
        out.works = (out.works || 0) + 1;
      }
      saveW(w);
    }
    save(all);
    saveTeam(team);
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(prog, null, 2));
    return out;
  }

  return { kind: "file", init, createCode, getCode, activate, listCodes, close,
           currentSession, getProgress, getProgressVersioned, saveProgress, saveProgressIf, resetProgress, replaceCode,
           wasPaymentProcessed, markPaymentProcessed, claimPayment, releasePayment, fulfillPayment,
           takeAiCheck, refundAiCheck, aiUsed, addAiChecks, bumpAiUsage, aiUsageStats,
           logVerdict, attachSelfScore, verdictStats, usersStats,
           disputeAdd, disputeRecent, disputesList, disputeHandled,
           workSave, worksOf, workGet, workDelete, exportWorks, cleanupOld,
           teacherCreate, teacherByCode, teacherByEmail, teacherById, teachersList,
           teacherSetActive, teacherSetCode, teacherSetPrice, teacherSetOpen, teacherSetFreeAllowed, teacherSetClasses, teacherDecide,
           showcase, linkDirect, ratingSet, ratingOf, ratingStats,
           ratingsList, ratingDelete, ratingRemovals,
           inviteCreate, inviteGet, invitesOf, inviteRevoke, inviteDelete,
           linkByInvite, teacherOfCode, unlinkStudent, setStudentName, setLinkGroup, renameGroup, setLinkFree,
           studentsOf, teacherStats,
           creditsOf, freeUsedToday, freeExtraOf, submissionCreate, submissionsOfTeacher, submissionsOfStudent,
           submissionById, submissionCheck, submissionRevise, teacherMoney,
           payoutRegistry, payoutPeriod, payoutsOf, payoutAdd, payoutDelete,
           exportAll, importAll };
}

/* ============================================================
   Выбор реализации
   ============================================================ */
function createStore() {
  const url = process.env.DATABASE_URL;
  return url ? pgStore(url) : fileStore();
}

module.exports = { createStore, OK, NOT_FOUND, EXPIRED, USED_UP, CODES_FILE };
