/* ============================================================
   Тренажёр ЕГЭ по обществознанию — клиентская логика.

   Файл подключается из index.html. Все функции, которые вызываются
   из атрибутов onclick, объявлены на верхнем уровне и потому глобальны.

   Формат задания части 1:
   id      — уникальный код (есть у каждого задания банка)
   line    — номер линии КИМ (только у банка по линиям)
   topic   — блок кодификатора (для статистики)
   type    — "seq"  : последовательность цифр, порядок важен
             "multi": набор цифр, порядок не важен
             "word" : слово/словосочетание (в обществознании не используется)
   points  — 1 или 2 (при 2 баллах одна ошибка = 1 балл, как в ЕГЭ)
   text    — условие (\n сохраняются)
   pairs   — [лево[], право[]] для заданий на соответствие
   opts    — список вариантов
   answer  — эталонный ответ строкой ("312", "125")
   explain — разбор для ученика
   ============================================================ */
"use strict";

const BUILD = "2026-11-18-r1";     // метка сборки, видна в консоли и в /api/health
window.__BUILD = BUILD;

/* ---------- мелкие помощники ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function announce(text){
  const el = $("sr-live");
  if(!el) return;
  el.textContent = "";
  setTimeout(()=>{ el.textContent = text; }, 40);
}
function plural(n, one, few, many){
  const n10 = n % 10, n100 = n % 100;
  if(n10 === 1 && n100 !== 11) return one;
  if(n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}
function shuffle(a){ for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; }

/* ============================================================
   ГРАФИК СПРОСА И ПРЕДЛОЖЕНИЯ (задание 21) — inline SVG
   ============================================================ */
function buildSupplyDemand(kind){
  kind = kind || "S_right";
  const W=440,H=320,L=52,B=250,T=30,R=400;
  const ln=(a,c,w,d)=>`<line x1="${a[0]}" y1="${a[1]}" x2="${a[2]}" y2="${a[3]}" stroke="${c}" stroke-width="2.2"${d?' stroke-dasharray="5 4"':''}/>`;
  const S_L=[90,235,300,55], S_R=[160,235,370,55];       // предложение: левее / правее
  const D_L=[70,55,300,235],  D_R=[140,55,370,235];      // спрос: левее / правее
  const S_ST=[120,235,330,55], D_ST=[90,60,370,235];     // неподвижные кривые
  const moves = kind[0]==="S" ? "S" : "D";
  const right = kind.endsWith("right");
  const what = moves==="S" ? "предложения" : "спроса";
  let s=`<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="График: кривая ${what} сместилась ${right?"вправо":"влево"}">`;
  s+=`<defs><marker id="ar${kind}" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="#22304E"/></marker></defs>`;
  s+=`<line x1="${L}" y1="${T}" x2="${L}" y2="${B}" stroke="#22304E" stroke-width="1.5"/>`;
  s+=`<line x1="${L}" y1="${B}" x2="${R}" y2="${B}" stroke="#22304E" stroke-width="1.5"/>`;
  s+=`<text x="${L-8}" y="${T+4}" text-anchor="end" font-size="14" font-style="italic" fill="#22304E">P</text>`;
  s+=`<text x="${R+6}" y="${B+5}" font-size="14" font-style="italic" fill="#22304E">Q</text>`;
  const lbl=(x,y,t,sub,c)=>`<text x="${x}" y="${y}" font-size="14" font-style="italic" fill="${c}">${t}</text>` +
      (sub?`<text x="${x+10}" y="${y+5}" font-size="10" fill="${c}">1</text>`:"");
  if(moves==="S"){
    s+=ln(D_ST,"#C0392B",2.2)+lbl(374,240,"D",false,"#C0392B");
    s+=ln(right?S_L:S_R,"#1E3A8A",2.2)+ln(right?S_R:S_L,"#1E3A8A",2.2,true);
    s+=lbl(right?303:374,52,"S",false,"#1E3A8A");
    s+=lbl(right?374:303,52,"S",true,"#1E3A8A");
  } else {
    s+=ln(S_ST,"#1E3A8A",2.2)+lbl(333,52,"S",false,"#1E3A8A");
    s+=ln(right?D_L:D_R,"#C0392B",2.2)+ln(right?D_R:D_L,"#C0392B",2.2,true);
    s+=lbl(right?303:374,240,"D",false,"#C0392B");
    s+=lbl(right?374:303,240,"D",true,"#C0392B");
  }
  const y = moves==="S" ? 105 : 200;
  s+= right
    ? `<line x1="250" y1="${y}" x2="305" y2="${y}" stroke="#22304E" stroke-width="1.6" marker-end="url(#ar${kind})"/>`
    : `<line x1="305" y1="${y}" x2="250" y2="${y}" stroke="#22304E" stroke-width="1.6" marker-end="url(#ar${kind})"/>`;
  s+=`</svg>`;
  return `<div class="chart-box">${s}</div>`;
}

/* ============================================================
   ДИАГРАММЫ (линия 9): рисуются как inline SVG из данных опроса
   ============================================================ */
const CHART_FILLS = ["#1E3A8A","#4A8FD6","#7EC4A6","#E0A800","#C0392B"];
function buildChart(ch){
  const G = ch.groups, I = ch.items;
  const W=640, H=300, padL=46, padR=14, padT=14, padB=44;
  const plotW = W-padL-padR, plotH = H-padT-padB;
  const maxV = 60;
  const desc = I.map(it => it.label + ": " + G.map((g,gi)=>g+" "+it.values[gi]+"%").join(", ")).join("; ");
  let s = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Диаграмма результатов опроса. ${esc(desc)}">`;
  for(let v=0; v<=maxV; v+=10){
    const y = padT + plotH - plotH*v/maxV;
    s += `<line x1="${padL}" y1="${y}" x2="${W-padR}" y2="${y}" stroke="#D5DEEA" stroke-width="1"/>`;
    s += `<text x="${padL-8}" y="${y+4}" text-anchor="end" font-size="11" fill="#4A5B8C">${v}%</text>`;
  }
  const clusterW = plotW/G.length;
  const barW = Math.min(34, (clusterW-24)/I.length);
  G.forEach((g,gi)=>{
    const cx = padL + clusterW*gi + clusterW/2;
    const startX = cx - (barW*I.length)/2;
    I.forEach((it,ii)=>{
      const v = it.values[gi];
      const h = plotH*v/maxV;
      const x = startX + barW*ii;
      s += `<rect x="${x}" y="${padT+plotH-h}" width="${barW-3}" height="${h}" fill="${CHART_FILLS[ii%CHART_FILLS.length]}" rx="2"/>`;
    });
    s += `<text x="${cx}" y="${padT+plotH+20}" text-anchor="middle" font-size="13" fill="#22304E" font-weight="700">${g}</text>`;
  });
  s += `<line x1="${padL}" y1="${padT+plotH}" x2="${W-padR}" y2="${padT+plotH}" stroke="#4A5B8C" stroke-width="1.5"/></svg>`;
  const legend = I.map((it,ii)=>
    `<span class="lg"><i style="background:${CHART_FILLS[ii%CHART_FILLS.length]}"></i>${it.label}</span>`).join("");
  return `<div class="chart-box">${s}<div class="chart-legend">${legend}</div></div>`;
}

/* ---------- схемы и изображения (задел на историю; в обществознании не используются) ---------- */
function buildMap(subject, id){
  const m = ((MAPS && MAPS[subject]) || []).find(x => x.id === id);
  if(!m) return "";
  const src = m.img ? ("/api/map/" + encodeURIComponent(m.id) + "?t=" + encodeURIComponent(store.get(TOKEN_KEY) || "")) : "";
  const body = m.svg ? m.svg
    : (src ? `<img src="${src}" alt="${esc(m.title||"Историческая схема")}" class="map-img" onclick="zoomMap(this.src)">` : "");
  return `<div class="map-box">
      <div class="map-title">Рассмотрите схему и выполните задания</div>
      ${body}
      ${m.svg ? "" : `<div class="map-hint">Нажмите на схему, чтобы рассмотреть подробнее</div>`}
      ${m.credit ? `<div class="map-credit">${m.credit}</div>` : ""}
    </div>`;
}
function buildImage(subject, id){
  const m = ((IMAGES && IMAGES[subject]) || []).find(x => x.id === id);
  if(!m || !m.img) return "";
  const src = "/api/image/" + encodeURIComponent(m.id) + "?t=" + encodeURIComponent(store.get(TOKEN_KEY) || "");
  return `<div class="pic-box">
      <img src="${src}" alt="Изображение к заданию" class="pic-img" onclick="zoomMap(this.src)">
      <div class="map-hint">Нажмите на изображение, чтобы рассмотреть подробнее</div>
      ${m.credit ? `<div class="map-credit">${m.credit}</div>` : ""}
    </div>`;
}
function zoomMap(src){
  const box = document.createElement("div");
  box.className = "map-zoom";
  box.innerHTML = `<button class="close" aria-label="Закрыть">&times;</button><img src="${src}" alt="">`;
  const img = box.querySelector("img");
  img.onload = () => { img.style.width = (img.naturalWidth * 3) + "px"; };
  const close = () => box.remove();
  box.onclick = close;
  document.addEventListener("keydown", function escKey(e){
    if(e.key === "Escape"){ close(); document.removeEventListener("keydown", escKey); }
  });
  document.body.appendChild(box);
}

/* ============================================================
   ХРАНИЛИЩЕ (localStorage с запасным вариантом в памяти,
   чтобы страница работала и там, где localStorage недоступен)
   ============================================================ */
const memStore = {};
const store = {
  get(k){ try{ return localStorage.getItem(k) ?? memStore[k] ?? null }catch(e){ return memStore[k] ?? null } },
  set(k,v){ memStore[k]=v; try{ localStorage.setItem(k,v) }catch(e){} },
  del(k){ delete memStore[k]; try{ localStorage.removeItem(k) }catch(e){} }
};
const TOKEN_KEY     = "ege_token_v1";
const STATS_KEY     = "ege_stats_v1";
const SEEN_KEY      = "ege_seen_v1";
const VAR_COUNT_KEY = "ege_var_count_v1";   // сколько вариантов ПОЛНОСТЬЮ завершено (часть 1 + сохранённая часть 2)
const VAR_SEQ_KEY   = "ege_var_seq_v1";     // сквозной номер собираемого билета (не равен числу завершённых)
const REFRESH_KEY   = "ege_refreshed_at";
const TIMER_KEY     = "ege_timer_v1";       // "0" — часть 1 без таймера
const P2_BUCKET     = "Часть 2 (самопроверка)";   // отдельная строка статистики, не блок кодификатора
/* Режим «Часть 2 по номеру» (ТЗ 18.09.2026): своя история показанных заданий
   по каждому номеру 17–25, отдельно от seen полного варианта — целевые
   тренировки не «съедают» свежие задания для полных билетов.
   Формат: { [предмет]: { "17": [id текста, …], "24": [id задания, …] } } */
const P2NUM_KEY     = "ege_p2num_v1";
const P2NUM_BATCH   = 10;          // размер одной подборки
const P2NUM_LIST    = [17,18,19,20,21,22,23,24,25];

function loadStats(){ try{ return JSON.parse(store.get(STATS_KEY)) || {} }catch(e){ return {} } }
function saveStats(s){ store.set(STATS_KEY, JSON.stringify(s)); pushProgress(); }
function loadSeen(){ try{ return JSON.parse(store.get(SEEN_KEY)) || {} }catch(e){ return {} } }
/* Завершённым считается вариант, у которого сохранены обе части. Старые записи
   (до 17.09.2026) поля completed не имеют: у них признак — наличие p2/p2max. */
function completedVariants(all){
  return (all._variants || []).filter(v => v && (v.completed === true || (v.p1 != null && v.p2 != null)));
}
function variantsDone(){ return parseInt(store.get(VAR_COUNT_KEY) || "0", 10); }
/* Номер следующего собираемого билета: отдельный счётчик, чтобы два
   незаконченных варианта не получили одинаковый номер. */
function nextVariantNo(){
  const seq = parseInt(store.get(VAR_SEQ_KEY) || "0", 10);
  const no = Math.max(seq, variantsDone()) + 1;
  store.set(VAR_SEQ_KEY, String(no));
  return no;
}
/* Уникальные _uid заданий, которые есть в ТЕКУЩЕЙ версии банка предмета.
   Старые _uid из seen (задания, убранные из банка) в счётчик не идут. */
function currentUids(subject){
  const items = [
    ...((BANK[subject] && BANK[subject].questions) || []).filter(q => EXAM_FORMAT[subject].allowWord || q.type !== "word"),
    ...(LINE_BANK[subject] || []),
    ...(PART2[subject] || []),
    ...(READING[subject] || [])
  ];
  return new Set(items.map(q => q && q._uid).filter(Boolean));
}
function saveSeen(s){ store.set(SEEN_KEY, JSON.stringify(s)); pushProgress(); }

/* ---------- счётчик «заданий показано» (ТЗ 18.09.2026, п. 2) ----------
   Считаем уникальные ЗАДАНИЯ, а не объекты хранения: текст 17–20 — это
   четыре задания с каноническими ID вида R:subject:T-31:17.
   total — все актуальные задания, доступные ученику (word в обществознании
   исключены); shown — объединение двух историй: seen полного варианта и
   p2num режима «Часть 2 по номеру». Истории при этом НЕ смешиваются:
   объединение делается только здесь, для отображения. */
function readingTaskUid(subject, textId, n){ return "R:" + subject + ":" + textId + ":" + Number(n); }
function canonicalTaskIds(subject){
  const ids = new Set();
  const allowWord = (EXAM_FORMAT[subject] || {}).allowWord;
  for(const q of ((BANK[subject] && BANK[subject].questions) || [])) if(q._uid && (allowWord || q.type !== "word")) ids.add(q._uid);
  for(const q of (LINE_BANK[subject] || [])) if(q._uid) ids.add(q._uid);
  for(const q of (PART2[subject] || [])) if(q._uid) ids.add(q._uid);
  for(const r of (READING[subject] || [])) for(const t of (r.tasks || [])) ids.add(readingTaskUid(subject, r.id, t.n));
  return ids;
}
function shownTaskIds(subject, canonical){
  canonical = canonical || canonicalTaskIds(subject);
  const shown = new Set();
  const add = id => { if(canonical.has(id)) shown.add(id); };   // удалённые из банка — не учитываются
  const textById = {};
  for(const r of (READING[subject] || [])) textById[r._uid] = r;
  for(const uid of Object.keys((loadSeen()[subject]) || {})){
    const r = textById[uid];
    if(r) for(const t of (r.tasks || [])) add(readingTaskUid(subject, r.id, t.n));   // текст целиком → 4 задания
    else add(uid);
  }
  const hist = (loadP2Num()[subject]) || {};
  for(const n of Object.keys(hist)){
    const num = Number(n);
    for(const id of (Array.isArray(hist[n]) ? hist[n] : [])){
      if(num >= 17 && num <= 20) add(readingTaskUid(subject, id, num));   // только задание этого номера
      else add("P:" + subject + ":" + id);
    }
  }
  return shown;
}

/* ============================================================
   СОСТОЯНИЕ
   ============================================================ */
let state = { subject:"social", mode:"variant", topics:new Set(), test:null, timerId:null, secondsLeft:0 };

/* Формат части 1: обществознание — 16 заданий, ответ только цифрами.
   45 минут — рекомендуемое ТРЕНИРОВОЧНОЕ время, не официальная
   продолжительность части экзамена; таймер можно отключить. */
const EXAM_FORMAT = {
  history: { count:12, minutes:30, allowWord:true,
             hint:"Часть 1 ЕГЭ по истории — 12 заданий, 20 баллов. Ответ: последовательность цифр, число или слово." },
  social:  { count:16, minutes:45, allowWord:false,
             hint:"Часть 1 ЕГЭ по обществознанию — 16 заданий, ответ только цифрами." }
};
const TIMER_MINUTES = () => (EXAM_FORMAT[state.subject] || EXAM_FORMAT.social).minutes;
function timerWanted(){ return store.get(TIMER_KEY) !== "0"; }

/* ---------- банк заданий: приходит с сервера по токену ---------- */
let BANK = {}, LINE_BANK = {}, PART2 = {}, READING = {}, MAPS = {}, IMAGES = {};

async function loadBank(token){
  const r = await fetch("/api/bank", { headers: { "Authorization": "Bearer " + token } });
  if(!r.ok){
    if(r.status === 409){          // вход выполнен на другом устройстве
      let payload = null; try{ payload = await r.json(); }catch(e){}
      const err = new Error("Сеанс завершён");
      err.evicted = true; err.payload = payload;
      throw err;
    }
    const err = new Error("Не удалось загрузить задания");
    err.badToken = (r.status === 401);   // сеть и 5xx токен не порочат
    throw err;
  }
  const d = await r.json();
  BANK = d.BANK || {}; LINE_BANK = d.LINE_BANK || {}; PART2 = d.PART2 || {};
  READING = d.READING || {}; MAPS = d.MAPS || {}; IMAGES = d.IMAGES || {};
  tagUids();
}

/* ---------- учёт показанных заданий ----------
   У каждого задания есть устойчивый id (выдан в банке). По нему
   собираем ключ _uid и храним у ученика список показанных. Пока в
   выбранном наборе есть непоказанные задания — повторов не будет;
   когда набор исчерпан, круг начинается заново. */
function tagUids(){
  for(const s of Object.keys(BANK||{}))
    (BANK[s].questions||[]).forEach((q,i)=>{ q.id = q.id || ("B-"+(i+1)); q._uid = "B:"+s+":"+q.id; });
  for(const s of Object.keys(LINE_BANK||{}))
    (LINE_BANK[s]||[]).forEach((q,i)=>{ q.id = q.id || ("L"+q.line+"-"+i); q._uid = "L:"+s+":"+q.id; });
  for(const s of Object.keys(PART2||{}))
    (PART2[s]||[]).forEach((q,i)=>{ q.id = q.id || ("P"+q.n+"-"+i); q._uid = "P:"+s+":"+q.id; });
  for(const s of Object.keys(READING||{}))
    (READING[s]||[]).forEach((r,i)=>{
      r.id = r.id || ("T-"+i); r._uid = "R:"+s+":"+r.id;
      (r.tasks||[]).forEach(t=>{ t.id = t.id || (r.id+"-"+t.n); });
    });
}
function markSeen(items){
  const seen = loadSeen();
  const subj = seen[state.subject] = seen[state.subject] || {};
  for(const it of items) if(it && it._uid) subj[it._uid] = 1;
  saveSeen(seen);
  rememberShown(state.subject, items.flatMap(it => canonicalIdsOf(state.subject, it)));
}

/* ---------- shownEver: задания, КОГДА-ЛИБО выданные ученику (финальные замечания 19.09.2026, п. 2.1) ----------
   seen и p2num управляют только неповторами и очищаются при новом круге / исчерпании пула.
   Глобальный показатель «заданий показано» считается по shownEver, который только растёт:
   новый круг, сброс пула и исчерпание подборки его не уменьшают. Очищает его только
   «Сбросить статистику». Хранится компактно: «L:social:L1-31» → «L:L1-31» (лимит запроса 64 КБ). */
const SHOWN_KEY = "ege_shown_ever_v1";
function loadShown(){ try{ return JSON.parse(store.get(SHOWN_KEY)) || {} }catch(e){ return {} } }
function compactId(subject, id){ return id.replace(":" + subject + ":", ":"); }
function expandId(subject, c){ const i = c.indexOf(":"); return c.slice(0, i) + ":" + subject + ":" + c.slice(i + 1); }
/* Канонические ID задания или текста 17–20 (текст = 4 задания). */
function canonicalIdsOf(subject, it){
  if(!it || !it._uid) return [];
  if(Array.isArray(it.tasks) && it._uid.startsWith("R:")) return it.tasks.map(t => readingTaskUid(subject, it.id, t.n));
  return [it._uid];
}
function rememberShown(subject, ids){
  if(!ids || !ids.length) return;
  const all = loadShown();
  const list = Array.isArray(all[subject]) ? all[subject] : [];
  const set = new Set(list);
  let added = 0;
  for(const id of ids){ const c = compactId(subject, id); if(!set.has(c)){ set.add(c); list.push(c); added++; } }
  if(!added) return;
  all[subject] = list;
  store.set(SHOWN_KEY, JSON.stringify(all));
  pushProgress();
}
/* Для учеников, у которых shownEver ещё нет: один раз заполняем его из текущих историй. */
function ensureShownEver(subject){
  const all = loadShown();
  if(Array.isArray(all[subject])) return;
  all[subject] = [];
  store.set(SHOWN_KEY, JSON.stringify(all));
  rememberShown(subject, [...shownTaskIds(subject)]);
}
function shownEverIds(subject, canonical){
  ensureShownEver(subject);
  canonical = canonical || canonicalTaskIds(subject);
  const out = new Set();
  for(const c of (loadShown()[subject] || [])){ const id = expandId(subject, c); if(canonical.has(id)) out.add(id); }   // удалённые из банка — не считаем
  return out;
}
/* Случайное из ещё не показанных. Когда пул исчерпан — сбрасываем
   отметки именно этого пула и начинаем круг заново. */
/* ---------- группы смыслового сходства ----------
   Банк помечает задания, которые спрашивают одно и то же разными
   словами: «почти одинаковые примеры функций искусства, менялись
   порядок и нумерация». Для закрепления такой повтор полезен, в
   обычной подборке — съедает охват тем. Поэтому из одной группы в
   набор идёт одно задание, пока есть другой материал; когда другого
   нет, повтор допускается — лучше повтор, чем пустое место. */
function dropSameGroup(list, limit){
  const used = new Set();
  const out = [], spare = [];
  for(const q of list){
    if(out.length >= limit) break;
    const g = q && q.sim;
    if(g && used.has(g)){ spare.push(q); continue; }
    if(g) used.add(g);
    out.push(q);
  }
  /* Материала не хватило — добираем отложенными, иначе подборка
     окажется короче заказанной. Сколько добрали — запоминаем: об этом
     честно скажем ученику, а не будем делать вид, что всё разное. */
  let forced = 0;
  for(const q of spare){ if(out.length >= limit) break; out.push(q); forced++; }
  out.forced = forced;
  return out;
}

function pickFresh(pool){
  if(!pool || !pool.length) return null;
  const seen = (loadSeen()[state.subject]) || {};
  let fresh = pool.filter(q => q._uid && !seen[q._uid]);
  if(!fresh.length){
    const all = loadSeen();
    const subj = all[state.subject] || {};
    for(const q of pool) delete subj[q._uid];
    all[state.subject] = subj; saveSeen(all);
    fresh = pool;
  }
  return fresh[Math.floor(Math.random()*fresh.length)];
}
/* Сколько непоказанных заданий осталось в самом узком месте варианта */
function freshLeft(){
  const seen = (loadSeen()[state.subject]) || {};
  const left = arr => arr.filter(q=>!seen[q._uid]).length;
  const byLine = {};
  for(const q of (LINE_BANK[state.subject]||[])) (byLine[q.line]=byLine[q.line]||[]).push(q);
  const nums = Object.values(byLine).map(left);
  if((READING[state.subject]||[]).length) nums.push(left(READING[state.subject]));
  const byN = {};
  for(const q of (PART2[state.subject]||[])) (byN[q.n]=byN[q.n]||[]).push(q);
  for(const n of Object.keys(byN)) nums.push(left(byN[n]));
  return nums.length ? Math.min(...nums) : 0;
}

/* ---------- пулы для тренировок ---------- */
function currentPool(){
  const f = EXAM_FORMAT[state.subject];
  if(state.mode==="charts") return chartPool();
  const bankQs = (BANK[state.subject]?.questions||[]).map(q=>({...q}));
  const lineQs = (LINE_BANK[state.subject]||[]).map(q=>({...q}));
  return [...bankQs, ...lineQs].filter(q =>
    (state.topics.size===0 || state.topics.has(q.topic)) &&
    (f.allowWord || q.type!=="word")
  );
}
function currentPoolAll(){
  const f = EXAM_FORMAT[state.subject];
  return [...(BANK[state.subject]?.questions||[]), ...(LINE_BANK[state.subject]||[])]
    .filter(q => f.allowWord || q.type!=="word");
}
/* Задания с диаграммой или таблицей — линия 9 и всё, где есть исходные данные */
function chartPool(){
  const line = (LINE_BANK[state.subject]||[]).map(q=>({...q}));
  const bank = (BANK[state.subject]?.questions||[]).map(q=>({...q}));
  return [...line, ...bank].filter(q => q.chart || q.table);
}
/* Задания с графиком спроса и предложения — линия 21 */
function graphPool(){
  return (PART2[state.subject]||[]).filter(t => t.graph);
}
/* Сколько в пуле ещё не показанных */
function freshCount(pool){
  const seen = (loadSeen()[state.subject]) || {};
  return pool.filter(q => q._uid && !seen[q._uid]).length;
}

/* Продлить токен, не тратя активацию кода (раз в сутки). */
async function refreshToken(token){
  const last = +(store.get(REFRESH_KEY) || 0);
  if(Date.now() - last < 24*60*60*1000) return;
  try{
    const r = await fetch("/api/refresh", { method:"POST", headers:{ "Authorization": "Bearer " + token } });
    if(!r.ok) return;
    const d = await r.json();
    if(d.token){
      store.set(TOKEN_KEY, d.token);
      store.set(REFRESH_KEY, String(Date.now()));
    }
  }catch(e){ /* не критично: старый токен ещё действует */ }
}

/* ============================================================
   ВИТРИНА, ОПЛАТА И ДОСТУП
   Коды проверяет СЕРВЕР. Банк заданий приходит только после
   успешной проверки кода и только по оплаченным предметам.
   ============================================================ */
let CATALOG = {};
let cart = new Set();
let ownedSubjects = [];
let sessionError = "";

async function loadCatalog(){
  try{
    const r = await fetch("/api/catalog");
    CATALOG = r.ok ? await r.json() : {};
  }catch(e){ CATALOG = {}; }
}

async function tryRestoreSession(){
  const token = store.get(TOKEN_KEY);
  if(!token) return false;
  try{
    await loadBank(token);
    ownedSubjects = Object.keys(BANK);
    refreshToken(token);           // молча продлеваем
    await pullProgress();          // достижения приезжают с сервера
    /* Кто преподаватель и что он проверил — иначе при возврате по
       сохранённому доступу (а это обычный случай: код вводят один раз)
       кабинет не знает о преподавателе вовсе, и блок проверок вместе с
       отметкой на плашке не появляются до первого переключения вкладки.
       Не ждём ответа: кабинет должен открыться сразу, а блок дорисуется. */
    syncTutor(true);
    return ownedSubjects.length > 0;
  }catch(e){
    if(e && e.evicted){ handleEvicted(e.payload); return false; }
    if(e && e.badToken){
      store.del(TOKEN_KEY);
      store.del(REFRESH_KEY);
    } else {
      sessionError = "Не удалось связаться с сервером. Обновите страницу — код вводить не нужно.";
    }
    return false;
  }
}

/* Цена показывается из каталога: при акции — перечёркнутая старая и новая. */
/* Действующая цена одним числом — для кнопок и текста внутри тренажёра.
   Берётся из того же каталога, что и витрина: разойтись они не могут. */
function priceNow(){
  const c = CATALOG && CATALOG.social;
  return (c && Number(c.price)) || null;
}
function priceNowText(){
  const v = priceNow();
  return v ? v + " ₽" : "";
}
function priceHtml(c){
  return c && c.oldPrice && c.oldPrice > c.price
    ? `<span class="price-old">${c.oldPrice}&nbsp;₽<span class="promo-word">АКЦИЯ</span></span> <span class="price-new">${c.price}&nbsp;₽</span>`
    : `${c && c.price}&nbsp;₽`;
}
function paintPrices(){
  const c = CATALOG && CATALOG.social;
  if(!c) return;
  const hero = document.getElementById("hero-price");
  if(hero) hero.innerHTML = "Доступ на год —&nbsp;" + priceHtml(c);
  const card = document.getElementById("price-amount");
  if(card) card.innerHTML = priceHtml(c);
  const btn = document.getElementById("pay-btn");
  if(btn) btn.textContent = "Получить доступ за " + c.price + " ₽";
}
/* Счётчик на главной: показываем опубликованный серверный снимок.
   Нет данных или снимок устарел — блок скрыт. */
async function loadCounter(){
  const box = document.getElementById("counter-box");
  if(!box) return;
  try{
    const r = await fetch("/api/counter");
    const d = r.ok ? await r.json() : null;
    if(!d || !d.show || !Number.isFinite(d.value)){ box.hidden = true; return; }
    const num = String(d.value).replace(/\B(?=(\d{3})+(?!\d))/g, "\u00A0");
    document.getElementById("counter-value").textContent = num;
    document.getElementById("counter-label").textContent = d.label || "";
    box.setAttribute("aria-label", num + " " + (d.label || "") + ". Счётчик обновляется раз в сутки");
    box.hidden = false;
  }catch(e){ box.hidden = true; }
}

function renderLanding(){
  paintPrices();
  loadCounter();
  renderResume();
  /* Доступ уже открыт в этом браузере — звать «Войти» незачем. */
  const navLogin = $("nav-login");
  if(navLogin){
    const inside = ownedSubjects.length > 0;
    navLogin.textContent = inside ? "Мой кабинет" : "Войти";
    navLogin.onclick = inside
      ? (e)=>{ e.preventDefault(); safeEnterTrainer(); return false; }
      : (e)=>{ e.preventDefault(); goSec("login"); return false; };
  }
  if(sessionError){
    const m = $("code-msg");
    if(m){ m.textContent = sessionError; m.className = "code-msg err"; }
    sessionError = "";
  }
  const box = $("shop-items");
  box.innerHTML = "";
  const keys = Object.keys(CATALOG);
  if(!keys.length){
    box.style.display = "";
    box.innerHTML = '<div class="muted">Не удалось загрузить каталог. Обновите страницу.</div>';
    $("pay-btn").style.display = "none";
    $("enter-btn").style.display = ownedSubjects.length ? "" : "none";
    return;
  }
  /* Когда предмет один, выбирать нечего: отмечаем его сразу. */
  const single = keys.filter(k => !ownedSubjects.includes(k));
  if(keys.length === 1 && single.length === 1 && !cart.size) cart.add(single[0]);
  box.style.display = keys.length === 1 ? "none" : "";
  for(const key of keys){
    const c = CATALOG[key];
    const owned = ownedSubjects.includes(key);
    const on = cart.has(key);
    const d = document.createElement("button");
    d.type = "button";
    d.className = "shop-card" + (on ? " on" : "") + (owned ? " owned" : "");
    d.setAttribute("aria-pressed", on ? "true" : "false");
    d.innerHTML = `
      <div class="shop-top">
        <span class="shop-name">${esc(c.name)}</span>
        <span class="shop-price">${owned ? "открыто" : priceHtml(c)}</span>
      </div>
      <div class="shop-note">${c.hasPart2 ? "Полные варианты: часть 1 и часть 2" : "Тренировка по блокам"}</div>
      <div class="shop-stats">${c.total} заданий${c.hasVariants ? " · варианты по структуре КИМ" : ""}${c.hasPart2 ? " · часть 2 с критериями" : ""}</div>`;
    d.onclick = ()=>{ if(owned) return; cart.has(key) ? cart.delete(key) : cart.add(key); renderLanding(); };
    box.appendChild(d);
  }
  const items = [...cart];
  const total = items.reduce((s,k)=>s + (CATALOG[k]?.price || 0), 0);
  const totalOld = items.reduce((s,k)=>s + (CATALOG[k]?.oldPrice || CATALOG[k]?.price || 0), 0);
  const totalHtml = `<b>${total} ₽</b>`;   /* к оплате показываем только итоговую сумму */
  const one = keys.length === 1;
  $("shop-total").innerHTML = items.length
    ? (one ? ``
           : `Выбрано предметов: <b>${items.length}</b><div class="shop-sum">К оплате: ${totalHtml}</div>`)
    : (ownedSubjects.length
        ? `<span class="muted">Доступ открыт. Нажмите «Открыть тренажёр».</span>`
        : `<span class="muted">${one ? "" : "Отметьте предметы, которые нужно открыть."}</span>`);
  $("pay-btn").style.display = items.length ? "" : "none";
  const emailBox = $("pay-email-box");
  if (emailBox) emailBox.style.display = items.length ? "" : "none";
  $("enter-btn").style.display = ownedSubjects.length ? "" : "none";
}

async function goPay(){
  if(!cart.size) return;
  const msg = $("pay-msg");
  msg.className = "code-msg";
  const emailEl = $("pay-email");
  const email = (emailEl.value || "").trim();
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){
    msg.textContent = "Введите корректный email — на него придёт код доступа.";
    msg.className = "code-msg bad";
    emailEl.focus();
    return;
  }
  const consent = $("pay-consent");
  if(consent && !consent.checked){
    msg.textContent = "Отметьте согласие с офертой и политикой обработки персональных данных.";
    msg.className = "code-msg bad";
    consent.focus();
    return;
  }
  const btn = $("pay-btn");
  btn.disabled = true;
  msg.textContent = "Готовим оплату…";
  try{
    const r = await fetch("/api/payment/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subjects: [...cart], email }),
    });
    const data = await r.json().catch(()=>({}));
    if(!r.ok || !data.confirmationUrl){
      msg.textContent = data.error || "Не удалось начать оплату. Попробуйте позже.";
      msg.className = "code-msg bad";
      btn.disabled = false;
      return;
    }
    window.location.href = data.confirmationUrl;      // страница оплаты ЮKassa
  }catch(e){
    msg.textContent = "Сеть недоступна. Попробуйте ещё раз.";
    msg.className = "code-msg bad";
    btn.disabled = false;
  }
}

/* ============================================================
   ПОКУПКА НА КЛАСС

   Одним платежом берут сразу пачку кодов — школа, репетитор,
   родительский комитет. Сумму считает только сервер: скидка за
   объём задаётся переменными окружения, и если считать её ещё и
   здесь, два расчёта однажды разойдутся, а спорить с покупателем
   о сумме — последнее, чего хочется. Витрина лишь показывает,
   что ответил /api/pack/price.
   ============================================================ */
let packLimits = null;     /* {min,max} — приходят вместе с первой ценой */
let packQuoteNow = null;   /* последний посчитанный сервером расчёт */
let packTimer = null;      /* ввод руками — не дёргаем сервер на каждую цифру */

async function packInit(){
  const box = $("pack-box");
  if(!box) return;
  try{
    const r = await fetch("/api/pack/price");       // без count: только границы
    const d = await r.json().catch(()=>({}));
    if(!r.ok || d.enabled === false || !d.max) return;   // выключено — блока просто нет
    packLimits = { min: d.min, max: d.max };
    const inp = $("pack-count");
    if(inp){
      inp.min = String(d.min);
      inp.max = String(d.max);
      const v = Number(inp.value);
      if(!(v >= d.min && v <= d.max)) inp.value = String(d.min);
    }
    box.style.display = "";
    packRefresh();                                   // и сразу считаем сумму
  }catch(e){ /* нет сети — блок остаётся скрытым, обычная покупка работает */ }
}

function packShow(q){
  const el = $("pack-sum");
  if(!el) return;
  packQuoteNow = q;
  const per = q.pct
    ? ` · по <b>${q.perCode} ₽</b> за код <span class="pack-save">(−${q.pct}%)</span>`
    : ` · по <b>${q.perCode} ₽</b> за код`;
  el.innerHTML = `К оплате: <b>${q.total} ₽</b>${per}`;
}

function packRefresh(){
  const inp = $("pack-count"), el = $("pack-sum");
  if(!inp || !el || !packLimits) return;
  const n = parseInt(inp.value, 10);
  if(!n || n < packLimits.min || n > packLimits.max){
    packQuoteNow = null;
    el.innerHTML = `<span class="pack-bad">От ${packLimits.min} до ${packLimits.max} кодов в одном пакете.</span>`;
    return;
  }
  clearTimeout(packTimer);
  packTimer = setTimeout(async ()=>{
    try{
      const r = await fetch("/api/pack/price?count=" + n);
      const d = await r.json().catch(()=>({}));
      if(r.ok && d.total) packShow(d);
      else if(d.error) el.innerHTML = `<span class="pack-bad">${d.error}</span>`;
    }catch(e){ /* молча: сумму покажем при следующем вводе */ }
  }, 250);
}

async function packPay(){
  const msg = $("pack-msg"), btn = $("pack-btn");
  if(!msg || !btn) return;
  const bad = t => { msg.textContent = t; msg.className = "code-msg bad"; };
  msg.className = "code-msg";

  const n = parseInt(($("pack-count").value || ""), 10);
  if(!packLimits || !n || n < packLimits.min || n > packLimits.max){
    bad(`Сколько кодов нужно? От ${packLimits ? packLimits.min : 2} до ${packLimits ? packLimits.max : 100}.`);
    $("pack-count").focus();
    return;
  }
  const emailEl = $("pack-email");
  const email = (emailEl.value || "").trim();
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){
    bad("Введите корректный email — на него придут все коды одним письмом.");
    emailEl.focus();
    return;
  }
  const consent = $("pack-consent");
  if(consent && !consent.checked){
    bad("Отметьте согласие с офертой и политикой обработки персональных данных.");
    consent.focus();
    return;
  }

  btn.disabled = true;
  msg.textContent = "Готовим оплату…";
  try{
    const r = await fetch("/api/pack/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ count: n, email }),
    });
    const d = await r.json().catch(()=>({}));
    if(!r.ok || !d.confirmationUrl){
      bad(d.error || "Не удалось начать оплату. Попробуйте позже.");
      btn.disabled = false;
      return;
    }
    window.location.href = d.confirmationUrl;      // страница оплаты ЮKassa
  }catch(e){
    bad("Сеть недоступна. Попробуйте ещё раз.");
    btn.disabled = false;
  }
}

/* Обратная связь с лендинга. Письмо уходит владельцу сайта через ту же
   почту, что и коды доступа. Адрес отправителя в письме не подменяем —
   он идёт текстом внутри, иначе письмо попадёт в спам. */
async function sendFeedback(){
  const btn = $("fb-send"), msg = $("fb-msg");
  if(!btn || !msg) return;
  const name = ($("fb-name").value || "").trim();
  const email = ($("fb-mail").value || "").trim();
  const text = ($("fb-text").value || "").trim();
  const trap = ($("fb-trap").value || "").trim();

  const show = (t, bad) => { msg.textContent = t; msg.className = "code-msg" + (bad ? " bad" : " ok"); };

  if(!name){ show("Напишите, как к вам обращаться.", true); $("fb-name").focus(); return; }
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){ show("Проверьте адрес почты — на него придёт ответ.", true); $("fb-mail").focus(); return; }
  if(text.length < 10){ show("Опишите вопрос подробнее — так ответим по делу с первого раза.", true); $("fb-text").focus(); return; }

  btn.disabled = true;
  const was = btn.textContent;
  btn.textContent = "Отправляем…";
  show("", false);
  try{
    const r = await fetch("/api/feedback", {
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body: JSON.stringify({ name, email, message: text, trap })
    });
    const d = await r.json().catch(()=>({}));
    if(!r.ok){
      btn.disabled = false; btn.textContent = was;
      show(d.error || "Не удалось отправить. Попробуйте позже.", true);
      return;
    }
    $("fb-text").value = "";
    btn.textContent = "Отправлено";
    show("Сообщение принято. Ответим на " + email + " в течение суток.", false);
  }catch(e){
    btn.disabled = false; btn.textContent = was;
    show("Нет связи с сервером. Попробуйте ещё раз.", true);
  }
}

async function applyCode(){
  const el = $("code-input");
  const msg = $("code-msg");
  const code = (el.value||"").trim();
  if(!code){ el.focus(); return; }
  msg.textContent = "Проверяем код…";
  msg.className = "code-msg";
  try{
    const r = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code })
    });
    const d = await r.json().catch(()=>({}));
    if(!r.ok){
      msg.textContent = d.error || "Код не принят";
      msg.className = "code-msg bad";
      return;
    }
    store.set(TOKEN_KEY, d.token);
    store.set(REFRESH_KEY, String(Date.now()));
    if(d.expires) accessExpires = d.expires;
    evicted = false;
    await loadBank(d.token);
    ownedSubjects = Object.keys(BANK);
    await pullProgress();
    syncTutor(true);          // кто мой преподаватель и сколько проверок осталось
    cart = new Set();
    el.value = "";
    msg.textContent = "Доступ открыт. Открываем тренажёр…";
    msg.className = "code-msg ok";
    announce("Доступ открыт");
    renderLanding();
    setTimeout(safeEnterTrainer, 350);
  }catch(e){
    if(e && e.evicted){ handleEvicted(e.payload); return; }
    msg.textContent = "Сервер недоступен. Попробуйте позже.";
    msg.className = "code-msg bad";
  }
}

/* ---------- навигация по главной ---------- */
const SEC_MAP = { how:"sec-how", inside:"sec-inside", price:"pay-box", login:"sec-login", faq:"sec-faq" };
function goSec(key){
  if($("screen-landing").classList.contains("hidden")) backToShop();
  const el = $(SEC_MAP[key] || key);
  if(!el) return;
  el.scrollIntoView({behavior:"smooth", block:"start"});
  if(key === "login"){
    const inp = $("code-input");
    if(inp) setTimeout(()=>inp.focus({ preventScroll:true }), 450);
  }
  if(key === "price"){
    const inp = $("pay-email");
    if(inp && inp.offsetParent) setTimeout(()=>inp.focus({ preventScroll:true }), 450);
  }
}

/* Любой сбой при входе в кабинет раньше выглядел как «кнопка не работает».
   Теперь ошибка видна на экране и в консоли. */
function safeEnterTrainer(){
  try{
    enterTrainer();
  }catch(e){
    console.error("Не удалось открыть тренажёр:", e);
    const box = $("pay-msg");
    if(box){
      box.textContent = "Не удалось открыть тренажёр: " + e.message +
        ". Обновите страницу; если повторится — напишите нам.";
      box.className = "code-msg bad";
    }
  }
}

/* Кнопки режимов на главной. Доступ есть — открываем тренажёр
   сразу в нужном режиме; нет — ведём к блоку оплаты. */
function startPrep(mode){
  if(!ownedSubjects.length){ goSec("price"); return; }
  safeEnterTrainer();
  if(mode){
    const avail = { variant: Boolean((LINE_BANK[state.subject]||[]).length), train:1,
                    charts: chartPool().length, graphs: graphPool().length };
    if(avail[mode]){ state.mode = mode; applyFormatDefaults(); renderHome(); }
  }
}

/* Шапка сайта видна только на витрине, внутри тренажёра — рабочая. */
function syncHeaders(id){
  const wrap = document.querySelector(".wrap");
  if(wrap) wrap.style.maxWidth = (id === "screen-landing") ? "none" : "";
  const app  = $("app-head");
  const foot = $("app-foot");
  const onLanding = id === "screen-landing";
  if(app)  app.style.display  = onLanding ? "none" : "";
  if(foot) foot.style.display = onLanding ? "none" : "";
  document.body.classList.toggle("landing-on", onLanding);
}

/* ============================================================
   ПРОБНЫЙ БИЛЕТ
   Один общий шаблонный билет для всех: 16 заданий части 1 с
   автоматической проверкой. Открывается без оплаты и кода. Результат
   НЕ попадает в статистику и в список показанных заданий.
   ============================================================ */
let demoLoading = false;
async function startDemo(){
  if(demoLoading) return;
  demoLoading = true;
  announce("Загружаем пробный билет");
  document.body.style.cursor = "progress";
  try{
    const r = await fetch("/api/demo");
    if(!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    if(!d || !Array.isArray(d.questions) || !d.questions.length) throw new Error("пустой билет");
    clearInterval(state.timerId);
    part1Result = null; part2Scores = {}; part2AiScores = {}; part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {}; p2meta = null;
    state.subject = d.subject || "social";
    // Шаблонный билет одинаков у всех, поэтому варианты ответов не перемешиваем.
    clearCurrentTest();        // прежняя незавершённая попытка заменяется новой
    beginNewWork();             // пробный билет — не продолжение прежней работы
    state.test = { subject: state.subject, demo:true, name: d.name || "Обществознание",
                   questions: d.questions, answers:{} };
    renderTest();
    startTimer(timerWanted() ? TIMER_MINUTES()*60 : 0);
    show("screen-test");
    window.scrollTo(0,0);
  }catch(e){
    console.error("Пробный билет:", e);
    alert("Не удалось загрузить пробный билет. Проверьте соединение и попробуйте ещё раз.");
  }finally{
    demoLoading = false;
    document.body.style.cursor = "";
  }
}

/* ============================================================
   ПРОГРЕСС НА СЕРВЕРЕ
   Статистика и список показанных заданий хранятся у нас, а не в
   браузере: ученик пересаживается на другое устройство и видит
   свои достижения. localStorage — запасной вариант на случай обрыва.
   ============================================================ */
let accessEmail = null;    // замаскированная почта, на которую оформлен доступ
let accessExpires = null;  // до какой даты действует
/* Виртуальный учитель (проверка части 2): включён ли и сколько проверок израсходовано
   из лимита. Счёт ведёт сервер, здесь — только то, что он прислал.
   rev — серверная ревизия счётчика (сборка 909): растёт при списании, возврате и докупке. */
let ai = { enabled:false, used:0, limit:0, rev:null, canBuy:false, packs:[] };
function aiLeft(){ return Math.max(0, ai.limit - ai.used); }

/* Остаток проверок одинаков во всех вкладках. Источник истины — сервер.
   Сборка 909: каждое состояние приходит с ревизией; более старая ревизия
   (запоздавший ответ проверки, старый опрос, сообщение соседней вкладки)
   игнорируется. Math.max по расходу не берём: при возврате проверки расход
   законно уменьшается — это видно по более новой ревизии. */
const aiChannel = (typeof BroadcastChannel === "function") ? new BroadcastChannel("ege-ai") : null;
let aiSyncAt = 0;
function applyAiState(next){
  if(!next || next.used == null || next.limit == null) return false;
  const rev = (next.rev == null) ? null : Number(next.rev);
  if(ai.rev != null){
    if(rev == null) return false;          // без ревизии нельзя понять, что новее, — оставляем известное
    if(rev < ai.rev) return false;         // запоздавшее состояние
  }
  const clean = {};
  for(const k of ["enabled","used","limit","canBuy","packs"]) if(next[k] !== undefined) clean[k] = next[k];
  ai = { ...ai, ...clean, rev: rev != null ? rev : ai.rev };
  refreshAiLabels();
  return true;
}
function broadcastAi(){ try{ aiChannel && aiChannel.postMessage({ used: ai.used, limit: ai.limit, enabled: ai.enabled, rev: ai.rev }); }catch(e){} }
if(aiChannel) aiChannel.onmessage = ev => applyAiState(ev.data);
async function syncAiFromServer(force){
  const token = store.get(TOKEN_KEY);
  if(!token || (!force && Date.now() - aiSyncAt < 5000)) return false;
  aiSyncAt = Date.now();
  try{
    const r = await fetch("/api/progress", { headers:{ Authorization:"Bearer " + token } });
    if(!r.ok) return false;
    const d = await r.json();
    if(d.ai) applyAiState(d.ai);      // берём только остаток; статистику этот запрос не трогает
    return true;
  }catch(e){ return false; /* нет связи — оставляем текущее значение до следующей попытки */ }
}
document.addEventListener("visibilitychange", () => { if(!document.hidden) syncAiFromServer(); });
window.addEventListener("focus", () => syncAiFromServer());

/* ============================================================
   ПРОВЕРКА У ЖИВОГО ПРЕПОДАВАТЕЛЯ

   Отдельно от виртуального учителя: тот отвечает за секунды и стоит
   копейки, живой преподаватель — дольше и дороже, но он знает ученика.
   Блок появляется только у тех, к кому преподаватель подключён.
   ============================================================ */
let tutor = { teacher:null, price:null, left:0, free:false, freeLeft:null, freeLimit:null, extraLeft:0, extraPack:null, packs:[], canBuy:false, works:[],
              canRate:false, rateAfter:5, myRating:null };
let tutorSyncAt = 0;

async function syncTutor(force){
  const token = store.get(TOKEN_KEY);
  if(!token || (!force && Date.now() - tutorSyncAt < 5000)) return false;
  tutorSyncAt = Date.now();
  try{
    const r = await fetch("/api/tutor-check/info", { headers:{ Authorization:"Bearer " + token } });
    if(!r.ok) return false;
    const d = await r.json();
    tutor.teacher = d.teacher || null;
    tutor.price   = d.price == null ? null : Number(d.price);
    tutor.left    = Number(d.left || 0);
    tutor.free    = Boolean(d.free);
    tutor.freeLeft  = d.freeLeft == null ? null : Number(d.freeLeft);
    tutor.freeLimit = d.freeLimit == null ? null : Number(d.freeLimit);
    tutor.extraLeft = Number(d.extraLeft || 0);
    tutor.extraPack = d.extraPack || null;
    tutor.packs   = d.packs || [];
    tutor.canBuy  = Boolean(d.canBuy);
    tutor.canRate = Boolean(d.canRate);
    tutor.rateAfter = Number(d.rateAfter || 5);
    tutor.myRating  = d.myRating == null ? null : Number(d.myRating);
    if(tutor.teacher) await syncTutorWorks(token);
    refreshTutorPanel();
    /* Плашка на главной показывает состояние проверки, а список работ
       приходит позже входа — перерисуем, когда он пришёл. */
    renderResume();
    renderTutorWorks();
    /* Разбор мог прийти, пока ученик сидел на странице: тогда и строку
       итога надо перерисовать — в ней теперь балл преподавателя. */
    if(p2meta && p2meta.kind === "variant") updatePart2Total();
    return true;
  }catch(e){ return false; }
}

/* Свои работы. Работа — это часть 2 билета целиком, поэтому держим
   их списком: нужную находим по набору заданий текущего билета. */
async function syncTutorWorks(token){
  try{
    const r = await fetch("/api/tutor-check/mine", { headers:{ Authorization:"Bearer " + token } });
    if(!r.ok) return;
    const d = await r.json();
    tutor.works = Array.isArray(d.works) ? d.works : [];
  }catch(e){ /* оставляем известное */ }
}

/* Подпись билета — отсортированные номера заданий. По ней работа
   узнаётся, даже если номер варианта не сохранился. */
function tutorSign(ids){ return [...ids].sort().join("|"); }

function tutorCurrentKeys(){
  return (p2meta && p2meta.kind === "variant") ? p2meta.items.map(i => i.key) : [];
}

/* Работа преподавателя по набору заданий. Отдельно от
   tutorWorkForCurrent, потому что на главной открытого билета нет —
   там есть только сохранённый черновик. */
function tutorWorkByKeys(keys){
  if(!keys || !keys.length) return null;
  const sign = tutorSign(keys);
  for(const w of tutor.works){
    const ids = (w.items || []).map(i => i.taskId);
    if(ids.length && tutorSign(ids) === sign) return w;
  }
  return null;
}

function tutorWorkForCurrent(){
  const keys = tutorCurrentKeys();
  if(!keys.length) return null;
  const sign = tutorSign(keys);
  /* Свежая важнее старой: один и тот же билет можно прорешать дважды. */
  for(const w of tutor.works){
    const ids = (w.items || []).map(i => i.taskId);
    if(ids.length && tutorSign(ids) === sign) return w;
  }
  return null;
}

/* Что мешает отправке. Пустое поле и слишком короткий ответ — разные
   беды, и называть их одинаково нельзя: человек смотрит на заполненное
   поле и читает «не заполнено». */
function tutorBlockers(){
  const empty = [], short = [], long = [];
  for(const it of (p2meta ? p2meta.items : [])){
    const area = $("p2-ans-" + it.key);
    const v = area ? (area.value || "").trim() : "";
    const max = area ? p2Limit(area) : 0;
    if(!v.length) empty.push(it.n);
    else if(v.length < 30) short.push(it.n);
    else if(max && v.length > max) long.push(it.n);
  }
  return { empty, short, long, total: empty.length + short.length + long.length };
}

/* Одной строкой: что именно поправить. */
function tutorBlockText(b){
  const parts = [];
  if(b.empty.length) parts.push("не заполнены задания " + b.empty.join(", "));
  if(b.short.length) parts.push("слишком короткие ответы: " + b.short.join(", ") +
    " (нужно хотя бы 30 символов)");
  if(b.long.length) parts.push("превышена длина: " + b.long.join(", "));
  return parts.join(" · ");
}

/* Блок «Отправить на проверку» — один на всю часть 2. Ученик платит за
   билет целиком, поэтому и кнопка одна: отдельное задание преподавателю
   не отправляется. */
/* Короткая дата для отметки об уточнении разбора: «сегодня»,
   «вчера» или число с месяцем — год тут лишний. */
function whenShort(iso){
  if(!iso) return "";
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
  if(d <= 0) return "сегодня";
  if(d === 1) return "вчера";
  return new Date(iso).toLocaleDateString("ru-RU", { day:"numeric", month:"long" });
}

/* Предложение оценить преподавателя. Появляется после пятой проверенной
   работы: раньше ученик его ещё не знает, а средняя из двух мнений —
   случайность. Оценку можно менять: после двадцатой работы она честнее.
   Отказаться тоже можно — это предложение, а не шлагбаум. */
function tutorRateHtml(){
  if(!tutor.canRate) return "";
  const mine = tutor.myRating;
  const stars = [1,2,3,4,5].map(n =>
    `<button type="button" class="rate-star${mine && n <= mine ? " on" : ""}"
       onclick="rateTutor(${n})" title="${n} из 5" aria-label="${n} из 5">${mine && n <= mine ? "★" : "☆"}</button>`
  ).join("");
  return `<div class="tutor-rate" id="tutor-rate">
      <span>${mine ? "Ваша оценка преподавателю:" : "Оцените преподавателя:"}</span>
      <span class="rate-stars">${stars}</span>
      ${mine ? `<span class="hint">можно изменить</span>` : ""}
      <span class="rate-msg" id="rate-msg"></span>
    </div>`;
}

async function rateTutor(stars){
  const token = store.get(TOKEN_KEY);
  const msg = document.getElementById("rate-msg");
  if(!token) return;
  if(msg) msg.textContent = "Сохраняем…";
  try{
    const r = await fetch("/api/tutor-check/rate", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + token },
      body: JSON.stringify({ stars })
    });
    const d = await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.error || "Не удалось сохранить оценку");
    tutor.myRating = Number(d.stars);
    refreshTutorPanel();
    const m2 = document.getElementById("rate-msg");
    if(m2) m2.textContent = "Спасибо!";
  }catch(e){
    if(msg) msg.textContent = e.message;
  }
}

function tutorPanelHtml(){
  if(!p2meta || p2meta.kind !== "variant") return "";

  /* Преподавателя нет — зовём выбрать. Человек, который занимается сам,
     иначе и не узнает, что живую проверку вообще можно заказать. */
  if(!tutor.teacher){
    return `<div class="tutor-pick" id="tutor-panel">
      Хотите, чтобы развёрнутые ответы посмотрел человек? На части 2 это помогает
      больше всего: <a href="/teachers">выберите преподавателя</a> — он проверит билет
      целиком, поставит баллы по критериям и напишет разбор. Платите за каждый
      проверенный билет, подписки нет.
    </div>`;
  }

  const who = esc(tutor.teacher.name || "преподаватель");
  const w = tutorWorkForCurrent();

  if(w && w.status === "done"){
    const rows = (w.items || []).map(i => `
      <div class="tcheck-row">
        <b>№${i.taskNo}: ${i.score == null ? "—" : i.score} из ${i.maxScore == null ? "?" : i.maxScore}</b>
        ${i.comment ? `<div class="tcheck-note">${esc(i.comment)}</div>` : ""}
      </div>`).join("");
    /* Если преподаватель потом поправил разбор, ученик должен это
       видеть: иначе он помнит один балл, а на экране другой. */
    const fixed = w.revised
      ? `<div class="tcheck-note" style="margin-top:6px">Преподаватель уточнил разбор ${esc(whenShort(w.revised))}.</div>`
      : "";
    return `<div class="ai-box tcheck-box" id="tutor-panel">
      <div class="ai-result good">
        <b>${who} проверил работу: ${w.score == null ? "—" : w.score} из ${w.maxScore == null ? "?" : w.maxScore}</b>
        ${fixed}
        ${w.comment ? `<div class="tcheck-note" style="margin-top:8px">${esc(w.comment)}</div>` : ""}
        <div class="tcheck-rows">${rows}</div>
      </div>${tutorRateHtml()}</div>`;
  }
  if(w){
    return `<div class="ai-box tcheck-box" id="tutor-panel">
      <div class="ai-result">Работа отправлена ${who}. Ответ появится здесь — страницу можно закрыть.</div>
    </div>`;
  }

  const blockers = tutorBlockers();
  /* Бесплатных работ в день — не больше лимита; null — лимита нет. */
  const dayOut = tutor.free && tutor.freeLeft != null && tutor.freeLeft <= 0;
  /* Дневной лимит выбран, но есть докупленные проверки — отправлять можно. */
  const freeOut = dayOut && !(tutor.extraLeft > 0);
  const canSend = (tutor.free ? !freeOut : tutor.left > 0) && blockers.total === 0;

  /* Проверок нет — показываем, что купить. Если оплата сейчас недоступна,
     так и пишем: «закончились» про то, чего не покупали, только путает. */
  /* Лимит выбран и докупленных нет — предлагаем пакет дополнительных. */
  const buyExtra = (freeOut && tutor.extraPack)
    ? `<div class="tutor-buy">
        <span>Можно докупить дополнительные проверки — они не сгорают и тратятся только сверх дневного лимита:</span>
        <button class="btn secondary sm" type="button" onclick="buyTutorExtra()">ещё ${tutor.extraPack.count} ${plural(tutor.extraPack.count,"проверка","проверки","проверок")} · ${tutor.extraPack.price} ₽</button>
      </div>`
    : "";
  const buy = (!tutor.free && tutor.left <= 0 && tutor.canBuy && tutor.packs.length)
    ? `<div class="tutor-buy">
        <span>Проверка части 2 целиком, все девять заданий — ${tutor.price} ₽ за билет:</span>
        ${tutor.packs.map(p => `<button class="btn secondary sm" type="button"
            onclick="buyTutorPack(${p.count})">${p.count} ${plural(p.count,"работа","работы","работ")} · ${p.price} ₽</button>`).join("")}
      </div>`
    : "";

  let state;
  if(tutor.free){
    /* Преподаватель отметил ученика: проверка без оплаты и без остатка. */
    if(freeOut){
      state = `${who} · вы в лимите проверок: не более ${tutor.freeLimit} в день` +
        (tutor.extraPack ? "" : " — следующую можно отправить завтра");
    }else if(dayOut){
      const ex = `${who} · дневной лимит (${tutor.freeLimit}) выбран · дополнительных проверок осталось: ${tutor.extraLeft}`;
      state = blockers.total ? `${ex} · ${tutorBlockText(blockers)}` : ex;
    }else{
      const free = `${who} · проверяет ваши работы бесплатно` +
        (tutor.freeLeft != null ? ` · сегодня можно отправить ещё ${tutor.freeLeft} из ${tutor.freeLimit}` : "");
      state = blockers.total ? `${free} · ${tutorBlockText(blockers)}` : free;
    }
  }else if(tutor.left > 0){
    const left = `${who} · осталось ${tutor.left} ${plural(tutor.left,"проверка","проверки","проверок")}`;
    state = blockers.total ? `${left} · ${tutorBlockText(blockers)}` : left;
  }else if(tutor.price == null){
    state = `${who} · цена за проверку пока не назначена`;
  }else if(tutor.canBuy){
    state = `${who} · проверок нет`;
  }else{
    state = `${who} · проверок нет, оплата временно недоступна`;
  }

  return `<div class="ai-box tcheck-box" id="tutor-panel">
    <button class="btn secondary" type="button" id="tutor-send-btn"
      onclick="sendToTutor()"${canSend ? "" : " disabled"}>Отправить часть 2 на проверку</button>
    <span class="ai-left">${state}</span>
    ${buy}
    ${buyExtra}
    ${tutorRateHtml()}
    <div class="ai-result" id="tutor-res" role="status" aria-live="polite"></div>
  </div>`;
}

/* Перерисовываем блок на месте: ответ преподавателя мог прийти, пока
   ученик сидел на странице, и перезагружать весь билет ради этого глупо. */
function refreshTutorPanel(){
  const el = $("tutor-panel");
  if(!el) return;
  const fresh = tutorPanelHtml();
  /* Эту функцию дёргает каждое нажатие клавиши в любом из девяти полей.
     Если разметка не изменилась, узел не трогаем: иначе перерисовка на
     каждую букву съедала бы и текст в поле ошибки, и плавность ввода. */
  /* Преподавателя нет — на месте блока остаётся пустой div без рамки,
     а не жёлтая пустая коробка. */
  const next = fresh || '<div id="tutor-panel"></div>';
  if(el.outerHTML === next) return;
  el.outerHTML = next;
}

async function sendToTutor(){
  const btn = $("tutor-send-btn");
  const box = $("tutor-res");
  if(!btn || !box || !p2meta) return;

  const blockers = tutorBlockers();
  if(blockers.total){
    box.className = "ai-result bad";
    box.textContent = "На проверку уходит весь билет: " + tutorBlockText(blockers);
    return;
  }

  const answers = p2meta.items.map(it => {
    const area = $("p2-ans-" + it.key);
    return { taskId: it.key, answer: area ? (area.value || "").trim() : "" };
  });

  const who = (tutor.teacher && tutor.teacher.name) || "преподавателю";
  if(!confirm(`Отправить часть 2 на проверку?\n\n${who} увидит все девять заданий и ваши ответы. Исправить их после отправки будет нельзя${tutor.free ? "" : ", и одна проверка спишется"}.`)) return;

  btn.disabled = true;
  const wasLabel = btn.textContent;
  btn.textContent = "Отправляем…";
  box.className = "ai-result";
  box.textContent = "";
  try{
    const r = await fetch("/api/tutor-check/send", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + (store.get(TOKEN_KEY)||"") },
      body: JSON.stringify({ answers, varNo: p2meta.varNo ?? null })
    });
    if(r.status === 409){ handleEvicted(await r.json()); return; }
    const d = await r.json().catch(()=>({}));
    if(!r.ok){
      btn.disabled = false; btn.textContent = wasLabel;
      box.className = "ai-result bad";
      box.textContent = d.error || "Не удалось отправить работу.";
      if(d.left === 0) tutor.left = 0;
      if(d.freeLeft === 0){ tutor.freeLeft = 0; tutor.extraLeft = Number(d.extraLeft || 0); refreshTutorPanel(); }
      return;
    }
    tutor.left = Number(d.left || 0);
    if(d.freeLeft != null) tutor.freeLeft = Number(d.freeLeft);
    if(d.extraLeft != null) tutor.extraLeft = Number(d.extraLeft);
    tutor.works.unshift({ id: d.id, status: "queued",
      items: answers.map(a => ({ taskId: a.taskId })) });
    refreshTutorPanel();
  }catch(e){
    btn.disabled = false; btn.textContent = wasLabel;
    box.className = "ai-result bad";
    box.textContent = "Не удалось отправить: нет связи. Попробуйте ещё раз.";
  }
}

/* Покупка проверок. Уводит на ЮKassa тем же путём, что пакеты
   виртуального учителя: возврат на главную с пометкой об оплате. */
async function buyTutorPack(count){
  try{
    const r = await fetch("/api/tutor-check/buy", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + (store.get(TOKEN_KEY)||"") },
      body: JSON.stringify({ count })
    });
    const d = await r.json().catch(()=>({}));
    if(!r.ok || !d.confirmationUrl){ alert(d.error || "Не удалось перейти к оплате."); return; }
    location.href = d.confirmationUrl;
  }catch(e){ alert("Нет связи с сервером. Попробуйте позже."); }
}

/* Дополнительные проверки сверх дневного лимита бесплатных. */
async function buyTutorExtra(){
  try{
    const r = await fetch("/api/tutor-check/buy-extra", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + (store.get(TOKEN_KEY)||"") },
      body: "{}"
    });
    const d = await r.json().catch(()=>({}));
    if(!r.ok || !d.confirmationUrl){ alert(d.error || "Не удалось перейти к оплате."); return; }
    location.href = d.confirmationUrl;
  }catch(e){ alert("Нет связи с сервером. Попробуйте позже."); }
}

document.addEventListener("visibilitychange", () => { if(!document.hidden) syncTutor(); });
window.addEventListener("focus", () => syncTutor());

/* ============================================================
   СИНХРОНИЗАЦИЯ ПРОГРЕССА (сборка 909)
   Раньше: один флаг progressDirty в памяти вкладки снимался любым успешным
   ответом, а загрузка с сервера безусловно заменяла локальную статистику.
   Теперь:
   • у каждого локального изменения есть номер (seq); признак «есть
     несохранённые изменения» хранится на устройстве (ege_sync_meta_v1)
     и общий для всех вкладок этого доступа;
   • у снимка на сервере есть версия; запись передаёт версию, на которой
     основана, сервер принимает её атомарно только при совпадении;
   • признак снимается только после подтверждения именно отправленного
     состояния и только если с тех пор локально ничего не менялось;
   • отправки сериализованы между вкладками (Web Locks или аренда в localStorage);
   • при конфликте (HTTP 412) локальный результат не отбрасывается и старый
     снимок не повторяется: изменения, сделанные здесь с момента последней
     общей версии, переносятся поверх серверного снимка (трёхстороннее слияние),
     без двойного учёта. Отправленные, но не подтверждённые снимки помечаются
     идентификатором; если сервер их уже принял, это видно по списку sync.sids.
   ============================================================ */
const SYNC_META_KEY = "ege_sync_meta_v1";   // { owner, version, pending, seq, epoch, sig }
const SYNC_BASE_KEY = "ege_sync_base_v1";   // последний снимок, подтверждённый сервером
const SYNC_SENT_KEY = "ege_sync_sent_v1";   // { sid: снимок } — отправлено, ответа ещё нет
const SYNC_LEASE_KEY = "ege_sync_lease_v1"; // запасной замок между вкладками
const PROGRESS_KEYS = [STATS_KEY, SEEN_KEY, VAR_COUNT_KEY, VAR_SEQ_KEY, P2NUM_KEY, SHOWN_KEY];
let progressTimer = null;
let progressRetryTimer = null;

function stableStr(v){
  if(Array.isArray(v)) return "[" + v.map(stableStr).join(",") + "]";
  if(v && typeof v === "object") return "{" + Object.keys(v).sort().filter(k => v[k] !== undefined)
    .map(k => JSON.stringify(k) + ":" + stableStr(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
function hashStr(s){
  let h = 0x811c9dc5;
  for(let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}
function tokenOwner(token){
  try{
    const body = String(token || "").split(".")[0].replace(/-/g,"+").replace(/_/g,"/");
    const p = JSON.parse(atob(body));
    return p && p.code ? hashStr("owner:" + p.code) : null;
  }catch(e){ return null; }
}
const SYNC_META_DEFAULT = { owner:null, version:null, pending:false, seq:0, epoch:0, sig:null };
function loadMeta(){ try{ return { ...SYNC_META_DEFAULT, ...(JSON.parse(store.get(SYNC_META_KEY)) || {}) }; }catch(e){ return { ...SYNC_META_DEFAULT }; } }
function saveMeta(m){ store.set(SYNC_META_KEY, JSON.stringify(m)); }
function loadBase(){ try{ return JSON.parse(store.get(SYNC_BASE_KEY)); }catch(e){ return null; } }
function saveBase(b){ store.set(SYNC_BASE_KEY, JSON.stringify(b)); }
function loadSent(){ try{ return JSON.parse(store.get(SYNC_SENT_KEY)) || {}; }catch(e){ return {}; } }
function recordSent(sid, snap){
  const all = loadSent();
  all[sid] = snap;
  const ids = Object.keys(all);
  while(ids.length > 4) delete all[ids.shift()];
  store.set(SYNC_SENT_KEY, JSON.stringify(all));
}
function clearSent(){ store.del(SYNC_SENT_KEY); }
function newSid(){ return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8); }

/* Снимок прогресса в едином виде: так его отправляем, храним и сравниваем. */
function normSnap(d){
  d = (d && typeof d === "object") ? d : {};
  const obj = v => (v && typeof v === "object" && !Array.isArray(v)) ? v : {};
  return { stats: obj(d.stats), seen: obj(d.seen), vars: Number(d.vars) || 0, varSeq: Number(d.varSeq) || 0,
           p2num: obj(d.p2num), shownEver: obj(d.shownEver) };
}
function progressSnapshot(){
  return normSnap({
    stats: loadStats(),          // здесь же лежат _name и _nameAsked
    seen:  loadSeen(),
    vars:   parseInt(store.get(VAR_COUNT_KEY) || "0", 10),
    varSeq: parseInt(store.get(VAR_SEQ_KEY) || "0", 10),
    p2num:  loadP2Num(),
    shownEver: loadShown()
  });
}
function writeProgressLocal(d){
  d = normSnap(d);
  store.set(STATS_KEY, JSON.stringify(d.stats));
  store.set(SEEN_KEY, JSON.stringify(d.seen));
  store.set(VAR_COUNT_KEY, String(d.vars));
  store.set(VAR_SEQ_KEY, String(d.varSeq));
  store.set(P2NUM_KEY, JSON.stringify(d.p2num));
  store.set(SHOWN_KEY, JSON.stringify(d.shownEver));
}
function snapSig(d){ return hashStr(stableStr(normSnap(d))); }
function sameSnap(a, b){ return stableStr(normSnap(a)) === stableStr(normSnap(b)); }
function isEmptySnap(d){ return sameSnap(d, {}); }

/* ---------- трёхстороннее слияние: base — общая версия, local — здесь, server — на сервере ----------
   Результат = серверный снимок + то, что изменилось ЗДЕСЬ после base.
   Счётчики: server + (local − base). Множества: server + добавленное − удалённое.
   Так результат, уже учтённый на сервере, не попадает в сумму дважды. */
const isObj = v => v && typeof v === "object" && !Array.isArray(v);
function pick3(b, l, s){ return stableStr(l) === stableStr(b) ? s : l; }
function set3(b, l, s){
  const B = new Set(Array.isArray(b) ? b : []), L = new Set(Array.isArray(l) ? l : []);
  const out = [];
  const seen = new Set();
  for(const x of (Array.isArray(s) ? s : [])){ if(B.has(x) && !L.has(x)) continue; if(!seen.has(x)){ seen.add(x); out.push(x); } }
  for(const x of L){ if(!B.has(x) && !seen.has(x)){ seen.add(x); out.push(x); } }
  return out;
}
function mergeCounters(b, l, s){
  b = isObj(b) ? b : {}; l = isObj(l) ? l : {}; s = isObj(s) ? s : {};
  const out = { ...s };
  for(const f of new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(s)])){
    const nums = [b[f], l[f], s[f]].every(v => v === undefined || typeof v === "number");
    const v = nums ? Math.max(0, (s[f] || 0) + ((l[f] || 0) - (b[f] || 0))) : pick3(b[f], l[f], s[f]);
    if(v === undefined) delete out[f]; else out[f] = v;
  }
  return out;
}
function mergeList(b, l, s){
  const key = x => stableStr(x);
  const B = new Set((Array.isArray(b) ? b : []).map(key));
  const out = (Array.isArray(s) ? s : []).slice();
  const S = new Set(out.map(key));
  for(const x of (Array.isArray(l) ? l : [])){ const k = key(x); if(!B.has(k) && !S.has(k)){ S.add(k); out.push(x); } }
  return out;
}
function mergeStats(b, l, s){
  b = isObj(b) ? b : {}; l = isObj(l) ? l : {}; s = isObj(s) ? s : {};
  const out = { ...s };
  for(const k of new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(s)])){
    let v;
    if(k === "_variants"){
      v = mergeList(b[k], l[k], s[k]).sort((x, y) => ((x && x.at) || 0) - ((y && y.at) || 0));
      if(v.length > 50) v = v.slice(-50);
    } else if(k.startsWith("_") || !(isObj(b[k]) || isObj(l[k]) || isObj(s[k]))){
      v = pick3(b[k], l[k], s[k]);
    } else {
      const bb = isObj(b[k]) ? b[k] : {}, ll = isObj(l[k]) ? l[k] : {}, ss = isObj(s[k]) ? s[k] : {};
      v = { ...ss };
      for(const t of new Set([...Object.keys(bb), ...Object.keys(ll), ...Object.keys(ss)])){
        const tv = (t.startsWith("_") || !(isObj(bb[t]) || isObj(ll[t]) || isObj(ss[t])))
          ? pick3(bb[t], ll[t], ss[t]) : mergeCounters(bb[t], ll[t], ss[t]);
        if(tv === undefined) delete v[t]; else v[t] = tv;
      }
    }
    if(v === undefined) delete out[k]; else out[k] = v;
  }
  return out;
}
function mergeKeyed(b, l, s, depth){
  /* depth 1: { предмет: { ключ: 1 } } (seen); depth 2: { предмет: { номер: [id] } } (p2num);
     depth 0: { предмет: [id] } (shownEver) */
  b = isObj(b) ? b : {}; l = isObj(l) ? l : {}; s = isObj(s) ? s : {};
  const out = {};
  for(const subj of new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(s)])){
    if(!(subj in l) && !(subj in s)) continue;
    if(depth === 0){ out[subj] = set3(b[subj], l[subj], s[subj]); continue; }
    if(depth === 1){
      const keys = set3(Object.keys(isObj(b[subj]) ? b[subj] : {}), Object.keys(isObj(l[subj]) ? l[subj] : {}), Object.keys(isObj(s[subj]) ? s[subj] : {}));
      out[subj] = {}; for(const k of keys) out[subj][k] = 1;
      continue;
    }
    const bb = isObj(b[subj]) ? b[subj] : {}, ll = isObj(l[subj]) ? l[subj] : {}, ss = isObj(s[subj]) ? s[subj] : {};
    out[subj] = {};
    for(const n of new Set([...Object.keys(bb), ...Object.keys(ll), ...Object.keys(ss)])){
      if(!(n in ll) && !(n in ss)) continue;
      if(!(n in ll) && (n in bb)){ const rest = set3(bb[n], [], ss[n]); if(rest.length) out[subj][n] = rest; continue; }
      out[subj][n] = set3(bb[n], ll[n], ss[n]);
    }
  }
  return out;
}
function mergeProgress(base, local, server){
  const b = normSnap(base), l = normSnap(local), s = normSnap(server);
  return {
    stats: mergeStats(b.stats, l.stats, s.stats),
    seen: mergeKeyed(b.seen, l.seen, s.seen, 1),
    vars: Math.max(0, s.vars + (l.vars - b.vars)),
    varSeq: Math.max(s.varSeq, l.varSeq),
    p2num: mergeKeyed(b.p2num, l.p2num, s.p2num, 2),
    shownEver: mergeKeyed(b.shownEver, l.shownEver, s.shownEver, 0)
  };
}

/* ---------- замок: одна отправка за раз во всех вкладках ---------- */
let syncChain = Promise.resolve();
function withSyncLock(fn){
  const run = () => (navigator.locks && navigator.locks.request)
    ? navigator.locks.request("ege-progress-sync", () => fn())
    : leaseLock(fn);
  const p = syncChain.then(run, run);
  syncChain = p.catch(() => {});
  return p;
}
async function leaseLock(fn){
  const id = newSid();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const read = () => { try{ return JSON.parse(store.get(SYNC_LEASE_KEY)); }catch(e){ return null; } };
  for(let i = 0; i < 60; i++){
    const cur = read();
    if(!cur || cur.until < Date.now()){
      store.set(SYNC_LEASE_KEY, JSON.stringify({ id, until: Date.now() + 20000 }));
      await sleep(40);
      const mine = read();
      if(mine && mine.id === id){
        try{ return await fn(); }
        finally{ const c = read(); if(c && c.id === id) store.del(SYNC_LEASE_KEY); }
      }
    }
    await sleep(250);
  }
  return fn();   // договориться не удалось — от затирания всё равно защищает версия на сервере
}

/* Данные этого устройства относятся к текущему доступу; другой код — начинаем с чистого листа синхронизации. */
function adoptOwner(token){
  const owner = tokenOwner(token);
  const m = loadMeta();
  if(m.owner === owner) return;
  saveMeta({ ...SYNC_META_DEFAULT, owner, epoch: (m.epoch || 0) + 1 });
  store.del(SYNC_BASE_KEY);
  clearSent();
}
/* Локальное изменение: новый номер и признак «не сохранено». */
function markLocalChange(){
  const m = loadMeta();
  m.seq = (m.seq || 0) + 1;
  m.pending = true;
  m.sig = snapSig(progressSnapshot());
  saveMeta(m);
}
/* Прогресс изменён вкладкой старой сборки (она не ведёт номер изменений) —
   считаем это несохранённым изменением, чтобы оно не пропало при загрузке. */
function detectForeignChange(){
  const m = loadMeta();
  if(!m.sig) return false;
  if(m.sig === snapSig(progressSnapshot())) return false;
  markLocalChange();
  return true;
}
let foreignTimer = null;
window.addEventListener("storage", e => {
  if(!e.key || !PROGRESS_KEYS.includes(e.key) || !store.get(TOKEN_KEY)) return;
  clearTimeout(foreignTimer);
  foreignTimer = setTimeout(() => { if(detectForeignChange()) scheduleFlush(1500); }, 500);
});

function scheduleFlush(ms){
  clearTimeout(progressTimer);
  progressTimer = setTimeout(flushProgress, ms == null ? 1500 : ms);
}
function scheduleRetry(){
  clearTimeout(progressRetryTimer);
  progressRetryTimer = setTimeout(() => { if(loadMeta().pending) flushProgress(); }, 20000);
}
window.addEventListener("online", () => { if(loadMeta().pending) flushProgress(); });

async function pullProgress(){
  const token = store.get(TOKEN_KEY);
  if(!token) return;
  adoptOwner(token);
  detectForeignChange();
  const m0 = loadMeta();                              // локальная версия на момент начала загрузки
  try{
    const r = await fetch("/api/progress", { headers:{ Authorization:"Bearer "+token } });
    if(r.status === 409){ delete btn.dataset.busy; handleEvicted(await r.json()); return; }
    if(!r.ok) return;
    const d = await r.json();
    if(d.email) accessEmail = d.email;
    if(d.expires) accessExpires = d.expires;
    if(d.ai) applyAiState(d.ai);                      // AI-остаток и данные доступа — отдельно от статистики
    const m = loadMeta();
    /* Пока шёл GET, здесь что-то изменилось или сохранилось — ответ устарел, статистику не трогаем. */
    if(m.seq !== m0.seq || m.epoch !== m0.epoch || m.version !== m0.version || m.owner !== m0.owner) return;
    /* Есть несохранённые изменения — не затираем их; согласует отправка. */
    if(m.pending || Object.keys(loadSent()).length){ scheduleFlush(300); return; }
    const sv = Number(d.version) || 0;
    if(m.version != null && sv < m.version) return;   // сервер прислал более старую версию
    const hasData = d.data && typeof d.data === "object";
    if(!hasData){
      /* На сервере ничего нет: локальные данные не стираем, а отправляем. */
      m.version = sv;
      saveBase(normSnap({}));
      if(!isEmptySnap(progressSnapshot())){ m.seq++; m.pending = true; }
      m.sig = snapSig(progressSnapshot());
      saveMeta(m);
      if(m.pending) scheduleFlush(300);
      return;
    }
    const server = normSnap(d.data);
    let local = server;
    if(m.version == null){
      /* Первый запуск новой сборки на этом устройстве: как и раньше, берём серверный
         снимок, а shownEver объединяем с местным (он только растёт). */
      const mine = loadShown();
      const shown = { ...server.shownEver };
      for(const subj of Object.keys(mine)){
        const set = new Set(Array.isArray(shown[subj]) ? shown[subj] : []);
        for(const c of (Array.isArray(mine[subj]) ? mine[subj] : [])) set.add(c);
        shown[subj] = [...set];
      }
      local = { ...server, shownEver: shown };
    }
    writeProgressLocal(local);
    saveBase({ ...server, sync: d.data.sync || null });
    m.version = sv;
    if(!sameSnap(local, server)){ m.seq++; m.pending = true; }
    m.sig = snapSig(progressSnapshot());
    saveMeta(m);
    if(m.pending) scheduleFlush(300);
  }catch(e){ /* нет связи — работаем на локальных данных */ }
}

function pushProgress(){
  if(!store.get(TOKEN_KEY)) return;        // пробный билет и гости: сохранять нечего и некуда
  markLocalChange();
  scheduleFlush(1500);                     // не дёргаем сервер на каждый клик
}

/* true — на устройстве не осталось несохранённых изменений. */
function flushProgress(){
  if(!store.get(TOKEN_KEY)) return Promise.resolve(true);   // без аккаунта результат хранится только на устройстве
  if(!loadMeta().pending) return Promise.resolve(true);
  return withSyncLock(flushLocked);
}

/* Версия неизвестна (первый запуск новой сборки без связи с сервером): узнаём её.
   Общей версии нет, поэтому за основу берём серверный снимок — то есть, как и раньше,
   побеждают данные этого устройства. Это только однократный переход. */
async function learnServerVersion(token){
  try{
    const r = await fetch("/api/progress", { headers:{ Authorization:"Bearer "+token } });
    if(r.status === 409){ handleEvicted(await r.json()); return false; }
    if(!r.ok) return false;
    const d = await r.json();
    if(d.ai) applyAiState(d.ai);
    const m = loadMeta();
    if(m.version != null) return true;
    saveBase({ ...normSnap(d.data), sync: (d.data && d.data.sync) || null });
    m.version = Number(d.version) || 0;
    saveMeta(m);
    return true;
  }catch(e){ return false; }
}

function afterMergeRender(){
  const home = $("screen-home");
  if(home && !home.classList.contains("hidden")) renderHome();
}

async function flushLocked(){
  const token = store.get(TOKEN_KEY);
  if(!token) return true;
  for(let round = 0; round < 5; round++){
    let m = loadMeta();
    if(!m.pending) return true;
    const epoch = m.epoch;
    if(m.version == null){
      if(!(await learnServerVersion(token))){ scheduleRetry(); return false; }
      continue;
    }
    const base = loadBase() || { ...normSnap({}), sync: null };
    const snap = progressSnapshot();
    const sentSeq = m.seq;
    const sid = newSid();
    const baseSids = (base.sync && Array.isArray(base.sync.sids)) ? base.sync.sids : [];
    const data = { ...snap, sync: { sids: [...baseSids.filter(x => x !== sid), sid].slice(-20) } };
    recordSent(sid, snap);                            // до отправки: ответ может не дойти
    let r, d;
    try{
      r = await fetch("/api/progress", {
        method:"POST",
        headers:{ "Content-Type":"application/json", Authorization:"Bearer "+token },
        body: JSON.stringify({ data, baseVersion: m.version }),
        keepalive: true
      });
      if(r.status === 409){ handleEvicted(await r.json()); return false; }
      d = await r.json().catch(() => ({}));
    }catch(e){ scheduleRetry(); return false; /* ожидающие изменения остаются */ }
    m = loadMeta();
    if(m.epoch !== epoch) return false;               // во время отправки сбросили статистику или сменили доступ
    if(r.ok){
      clearSent();
      if(d.stored !== false){
        saveBase(data);
        if(d.version != null) m.version = Number(d.version);
      }
      if(m.seq === sentSeq) m.pending = false;       // подтверждено именно то, что есть сейчас
      saveMeta(m);
      continue;                                       // изменилось после отправки — отправляем свежую копию
    }
    if(r.status === 412 && d && d.version != null){
      const serverRaw = (d.data && typeof d.data === "object") ? d.data : {};
      const server = normSnap(serverRaw);
      const serverSync = serverRaw.sync || null;
      const sids = new Set((serverSync && Array.isArray(serverSync.sids)) ? serverSync.sids : []);
      const sent = loadSent();
      let mergeBase = base;
      for(const k of Object.keys(sent)) if(sids.has(k)){ mergeBase = sent[k]; break; }   // наш снимок уже учтён сервером
      const merged = mergeProgress(mergeBase, progressSnapshot(), server);
      writeProgressLocal(merged);
      saveBase({ ...server, sync: serverSync });
      clearSent();
      m.version = Number(d.version) || 0;
      m.seq = (m.seq || 0) + 1;
      m.pending = !sameSnap(merged, server);
      m.sig = snapSig(progressSnapshot());
      saveMeta(m);
      afterMergeRender();
      continue;
    }
    scheduleRetry();
    return false;
  }
  const left = loadMeta().pending;
  if(left) scheduleRetry();
  return !left;
}

/* Уход со страницы: ждать замок некогда, отправляем без него. Снимок помечен
   идентификатором, признак «не сохранено» не снимаем — следующая загрузка
   узнает по версии и списку sids, дошёл ли он, и не учтёт его дважды. */
function flushOnUnload(){
  const token = store.get(TOKEN_KEY);
  const m = loadMeta();
  if(!token || !m.pending || m.version == null) return;
  const base = loadBase() || { sync: null };
  const snap = progressSnapshot();
  const sid = newSid();
  const baseSids = (base.sync && Array.isArray(base.sync.sids)) ? base.sync.sids : [];
  recordSent(sid, snap);
  try{
    fetch("/api/progress", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer "+token },
      body: JSON.stringify({ data: { ...snap, sync: { sids: [...baseSids, sid].slice(-20) } }, baseVersion: m.version }),
      keepalive: true
    }).catch(() => {});
  }catch(e){}
}

/* Вход выполнен на другом устройстве: доступ здесь прекращается. */
let evicted = false;
function handleEvicted(payload){
  if(evicted) return;
  evicted = true;
  clearInterval(state.timerId);
  store.del(TOKEN_KEY);
  ownedSubjects = [];
  alert((payload && payload.error) ||
        "Вход выполнен на другом устройстве. Доступ действует только на одном — введите код заново.");
  backToShop();
}

window.addEventListener("beforeunload", () => { if(loadMeta().pending) flushOnUnload(); });
document.addEventListener("visibilitychange", () => { if(document.hidden && loadMeta().pending) flushProgress(); });

function enterTrainer(){
  if(!ownedSubjects.length) return;
  state.subject = ownedSubjects.includes("social") ? "social" : ownedSubjects[0];
  state.mode = (LINE_BANK[state.subject] && LINE_BANK[state.subject].length) ? "variant" : "train";
  applyFormatDefaults();
  renderHome();
  show("screen-home");
  window.scrollTo(0,0);
}

/* ============================================================
   ГЛАВНЫЙ ЭКРАН «МОЯ ПОДГОТОВКА»
   ============================================================ */
function applyFormatDefaults(){
  const f = EXAM_FORMAT[state.subject];
  if(state.mode === "variant") return;
  const c = $("qcount");
  const t = $("tmin");
  if(c) c.value = f.count;
  if(t) t.value = "0";
}

const MODES = [
  ["variant","Полный вариант","<img src=\"/img/3d/mode-variant.webp\" width=\"48\" height=\"48\" alt=\"\">","25 заданий по структуре экзамена"],
  ["train","По блокам","<img src=\"/img/3d/mode-blocks.webp\" width=\"48\" height=\"48\" alt=\"\">","Тренировка отдельных разделов"],
  ["charts","Диаграммы","<img src=\"/img/3d/mode-charts.webp\" width=\"48\" height=\"48\" alt=\"\">","Таблицы и статистические данные"],
  ["graphs","Графики","<img src=\"/img/3d/mode-graphs.webp\" width=\"48\" height=\"48\" alt=\"\">","Спрос и предложение"],
  ["part2num","Часть 2 по номеру","<img src=\"/img/3d/mode-part2.webp\" width=\"48\" height=\"48\" alt=\"\">","До 10 заданий за подход · 17–25 · без повторов внутри этого режима"]
];
const GO_LABEL = { variant:"Начать вариант", train:"Начать тренировку",
                   charts:"Начать тренировку", graphs:"Начать тренировку",
                   part2num:"Выберите номер задания" };

function renderHome(){
  renderResume();
  renderCabHeader();
  renderStats4();
  renderVirtualTeacher();
  renderTutorWorks();
  renderModes();
  renderPane();
  renderWeak();
  if(!CHEATS && !cheatsLoading) loadCheats().then(ok => { if(ok) renderWeak(); });
}

/* ---------- проверки преподавателя в кабинете ----------
   За разбор заплачено, и находиться он должен не только внутри открытого
   билета: тот живёт в браузере и пропадает, стоит очистить данные сайта
   или сесть за другой компьютер. Здесь — все работы, отправленные
   преподавателю, с баллами и разбором по каждому заданию. */
let tutorOpenWork = null;

function renderTutorWorks(){
  const box = $("tutor-card");
  if(!box) return;
  const works = (tutor.works || []).slice()
    .sort((a, b) => Date.parse(b.created || 0) - Date.parse(a.created || 0));
  if(!tutor.teacher || !works.length){ box.innerHTML = ""; return; }

  const who = esc(tutor.teacher.name || "преподаватель");
  const rows = works.map(w => {
    const done = w.status === "done";
    const when = w.created
      ? new Date(w.created).toLocaleDateString("ru-RU", { day:"numeric", month:"long" })
      : "";
    const head = `<div class="tw-head">
        <b>${w.varNo ? "Вариант №" + w.varNo : "Часть 2"}</b>
        <span class="tw-badge${done ? "" : " wait"}">${done
          ? (w.score == null ? "проверено" : w.score + " из " + (w.maxScore == null ? "?" : w.maxScore))
          : "ждёт проверки"}</span>
        <span class="muted">${esc(when)}</span>
        ${done ? `<button type="button" class="tw-open" onclick="toggleTutorWork(${w.id})">${
          tutorOpenWork === w.id ? "скрыть разбор" : "открыть разбор"}</button>` : ""}
      </div>`;
    if(!done || tutorOpenWork !== w.id) return `<div class="tw-row">${head}</div>`;

    const items = (w.items || []).map(i => `
      <div class="tw-item">
        <b>№${i.taskNo}: ${i.score == null ? "—" : i.score} из ${i.maxScore == null ? "?" : i.maxScore}</b>
        ${i.question ? `<div class="q">${esc(String(i.question).slice(0, 220))}</div>` : ""}
        <div class="c">${i.comment ? esc(i.comment) : "<span class=\"muted\">разбора нет</span>"}</div>
      </div>`).join("");
    const overall = w.comment ? `<div class="tw-item"><b>В целом по работе</b><div class="c">${esc(w.comment)}</div></div>` : "";
    const fixed = w.revised
      ? `<div class="tw-item"><div class="c muted">Преподаватель уточнил разбор ${esc(whenShort(w.revised))}.</div></div>`
      : "";
    return `<div class="tw-row">${head}<div class="tw-body">${fixed}${overall}${items}</div></div>`;
  }).join("");

  const waiting = works.filter(w => w.status !== "done").length;
  box.innerHTML = `<div class="tw-card">
      <h2>Проверки преподавателя</h2>
      <p class="tw-sub">${who}${waiting ? ` · ${waiting} ${plural(waiting,"работа ждёт","работы ждут","работ ждут")} проверки` : ""}</p>
      ${rows}
    </div>`;
}

function toggleTutorWork(id){
  tutorOpenWork = (tutorOpenWork === id) ? null : id;
  renderTutorWorks();
}

/* ---------- «Виртуальный учитель» в кабинете ----------
   Здесь же докупка проверок: ученик видит остаток заранее, а не в тот
   момент, когда упёрся в исчерпанный лимит посреди варианта. */
function renderVirtualTeacher(){
  const box = $("ai-card");
  if(!box) return;
  if(!ai.enabled){ box.innerHTML = ""; return; }
  const left = aiLeft();
  const pct = ai.limit ? Math.round(left / ai.limit * 100) : 0;
  const packs = (ai.canBuy && (ai.packs || []).length) ? ai.packs : [];
  box.innerHTML = `
    <div class="vt-card">
      <div class="vt-head">
        <h2><img class="vt-ico" src="/img/3d/teacher.webp" width="64" height="64" alt="">Виртуальный учитель</h2>
        <span class="vt-left">осталось <b>${left}</b> ${plural(left,"проверка","проверки","проверок")} из ${ai.limit}</span>
      </div>
      <p class="vt-sub">Проверяет ответы по официальным критериям ФИПИ.</p>
      <div class="vt-bar"><i style="width:${pct}%"></i></div>
      <p class="vt-body">Виртуальный учитель разбирает каждое задание части 2 по критериям, показывает, что засчитано, а что нет и почему, и автоматически выставляет учебный балл. Эталон и критерии для самостоятельной проверки остаются доступны всегда.</p>
      ${packs.length ? `<p class="vt-buy">${left ? "Дополнительные проверки виртуального учителя:" : "Проверки закончились. Дополнительные проверки виртуального учителя:"}</p>
      <div class="ai-packs">
        ${packs.map(aiPackButton).join("")}
      </div>
      <div class="ai-shop-msg" id="vt-msg" role="status" aria-live="polite"></div>` : ""}
    </div>`;
}

function renderCabHeader(){
  const name = (loadStats()._name || "").trim();
  $("cab-title").textContent = name ? "Моя подготовка, " + name : "Моя подготовка";
  const bits = [];
  if(accessEmail) bits.push("Доступ оформлен на " + esc(accessEmail));
  if(accessExpires){
    bits.push("активен до " + new Date(accessExpires).toLocaleDateString("ru-RU",
      { day:"numeric", month:"long", year:"numeric" }));
  }
  bits.push('<button type="button" class="lnk" onclick="askName()" style="background:none;border:0;padding:0;font:inherit">' +
            (name ? "изменить имя" : "указать имя") + "</button>");
  $("cab-sub").innerHTML = bits.join(" · ");
  const ask = $("ask-name");
  if(name){ if(ask) ask.style.display = "none"; }
  else if(!loadStats()._nameAsked) askName();
}

function askName(){
  const box = $("ask-name");
  box.style.display = "flex";
  const inp = $("nm-input");
  inp.value = (loadStats()._name || "");
  setTimeout(()=>inp.focus(), 50);
}
function hideAskName(markAsked){
  $("ask-name").style.display = "none";
  if(markAsked){
    const st = loadStats(); st._nameAsked = 1; saveStats(st);
  }
}
function saveName(){
  const v = $("nm-input").value.trim().slice(0,30);
  const st = loadStats();
  st._name = v; st._nameAsked = 1;
  saveStats(st);
  hideAskName(false);
  renderCabHeader();
}

/* Максимум баллов части 1 и части 2 — из банка, а не из константы */
function part1Max(subject){
  const perLine = {};
  for(const q of (LINE_BANK[subject]||[])) if(perLine[q.line] == null) perLine[q.line] = q.points;
  return Object.values(perLine).reduce((a,b)=>a+b, 0);
}
function part2Shape(subject){
  const byN = {};
  for(const t of (PART2[subject]||[])) if(byN[t.n] == null) byN[t.n] = t.points;
  const reading = (READING[subject]||[])[0];
  const readPts = reading ? reading.tasks.reduce((a,t)=>a+t.points, 0) : 0;
  const readCnt = reading ? reading.tasks.length : 0;
  return { count: readCnt + Object.keys(byN).length,
           max: readPts + Object.keys(byN).reduce((a,n)=>a + byN[n], 0) };
}

/* Четыре показателя сверху. Считаем по сохранённой статистике. */
function renderStats4(){
  const all = loadStats();
  const st = all[state.subject] || {};
  let pts = 0, max = 0;
  for(const k of Object.keys(st)){
    if(k.startsWith("_") || k === P2_BUCKET) continue;   // баллы части 2 в процент верных части 1 не смешиваем
    pts += st[k].pts || 0; max += st[k].max || 0;
  }
  const done = variantsDone();
  const pct = max ? Math.round(pts / max * 100) : 0;
  /* Средний балл за часть 1 — только по полностью завершённым вариантам. */
  const vs = completedVariants(all);
  const avgP1 = vs.length ? Math.round(vs.reduce((a,v)=>a+(v.p1||0), 0) / vs.length) : 0;
  const canonical = canonicalTaskIds(state.subject);
  const total = canonical.size;
  const solved = shownEverIds(state.subject, canonical).size;
  $("cab-stats").innerHTML =
    `<div class="st"><img class="st-ico" src="/img/3d/stat-variants.webp" width="52" height="52" alt=""><b>${done}</b><span>${plural(done,"вариант решён","варианта решено","вариантов решено")}</span></div>
     <div class="st"><img class="st-ico" src="/img/3d/stat-average.webp" width="52" height="52" alt=""><b>${vs.length ? avgP1 + " из " + part1Max(state.subject) : "—"}</b><span>средний балл за часть 1</span></div>
     <div class="st"><img class="st-ico" src="/img/3d/stat-percent.webp" width="52" height="52" alt=""><b>${max ? pct + "%" : "—"}</b><span>набранных баллов<small>из ${max} возможных по проверенным заданиям части 1</small></span></div>
     <div class="st"><img class="st-ico" src="/img/3d/stat-shown.webp" width="52" height="52" alt=""><b>${Math.min(solved,total)} из ${total}</b><span>заданий показано</span></div>`;
}

function renderModes(){
  const box = $("modes");
  const avail = { variant: (LINE_BANK[state.subject]||[]).length > 0, train: true,
                  charts: chartPool().length > 0, graphs: graphPool().length > 0,
                  part2num: P2NUM_LIST.some(n => p2numPool(n).length > 0) };
  box.innerHTML = MODES.filter(m => avail[m[0]]).map(([key,name,icon,desc]) =>
    `<button type="button" class="mbtn${state.mode===key ? " on" : ""}" aria-pressed="${state.mode===key}" onclick="pickMode('${key}')">
       <span class="mi" aria-hidden="true">${icon}</span>
       <span class="mt"><b>${name}</b><i>${desc}</i></span>
     </button>`).join("");
}

function pickMode(key){
  state.mode = key;
  state.trainCount = null;
  applyFormatDefaults();
  renderModes();
  renderPane();
}

function setTimerPref(on){
  store.set(TIMER_KEY, on ? "1" : "0");
}

/* Под карточками показываем только то, что относится к выбранному режиму. */
function renderPane(){
  const mode = state.mode;
  const fixed = $("pane-fixed");
  const blocks = $("pane-blocks");
  const setup = $("pane-setup");
  const hint = $("mode-hint");
  const info = $("variant-lines");
  $("startBtn").textContent = GO_LABEL[mode] || "Начать";

  fixed.style.display  = mode === "variant" ? "" : "none";
  blocks.style.display = mode === "train"   ? "" : "none";
  setup.style.display  = mode === "variant" ? "none" : "";
  info.style.display   = mode === "variant" ? "" : "none";

  if(mode === "variant"){
    hint.textContent = "";
    const nLines = Object.keys((LINE_BANK[state.subject]||[]).reduce((o,q)=>(o[q.line]=1,o),{})).length;
    const p1 = part1Max(state.subject);
    const p2 = part2Shape(state.subject);
    const mins = TIMER_MINUTES();
    fixed.innerHTML =
      `<div class="fixed3">
         <div><b>${nLines + p2.count}</b><span>заданий</span></div>
         <div><b>${p1 + p2.max}</b><span>первичных баллов</span></div>
         <div><b>${timerWanted() ? mins + " мин" : "без"}</b><span>тренировочный таймер</span></div>
       </div>
       <label class="opt-line" for="var-timer">
         <input type="checkbox" id="var-timer" ${timerWanted() ? "checked" : ""} onchange="setTimerPref(this.checked); renderPane()">
         <span>Тренировочный таймер на ${mins} минут для части 1. Это рекомендуемое время тренировки, а не официальная продолжительность части экзамена. При необходимости тренировку можно проходить без ограничения времени — снимите отметку.</span>
       </label>`;
    renderVariantInfo();
    return;
  }

  hint.textContent = "Нажмите на режим — ниже появятся его настройки.";
  const numChips = $("p2num-chips");
  if(numChips) numChips.style.display = mode === "part2num" ? "" : "none";
  $("startBtn").disabled = false;
  const inp = $("qcount");
  const tmin = $("tmin");
  const tip = $("setup-tip");
  const box = $("setup-fixed");
  tmin.value = "0";                       // в тренировках таймера нет

  if(mode === "train"){
    renderTopics();
    const pool = currentPool();
    const fresh = freshCount(pool);
    const n = Math.min(state.trainCount || 16, pool.length);
    inp.value = String(n);
    box.innerHTML =
      `<div><b>${n}</b><span>заданий в подборке</span></div>
       <div><b>${state.topics.size || "все"}</b><span>${state.topics.size ? "выбрано блоков" : "блоки"}</span></div>
       <div><b>${fresh} из ${pool.length}</b><span>ещё не показано</span></div>`;
    tip.textContent = "Часть 2 в подборку не входит: там развёрнутые ответы. " +
      (fresh === 0 && pool.length ? "Все задания по выбору уже показаны — начнётся новый круг." :
       fresh < n ? "Новых заданий меньше, чем в подборке: остальные повторятся." : "Повторов не будет, пока не показаны все задания.");
    return;
  }
  if(mode === "charts"){
    const pool = chartPool();
    const fresh = freshCount(pool);
    const n = Math.min(10, pool.length);
    inp.value = String(n);
    box.innerHTML =
      `<div><b>${n}</b><span>заданий в подборке</span></div>
       <div><b>${pool.length}</b><span>всего в банке</span></div>
       <div><b>${fresh}</b><span>ещё не показано</span></div>`;
    tip.textContent = "Чтение диаграмм и таблиц: проверяется автоматически, без таймера.";
    return;
  }
  if(mode === "graphs"){
    const pool = graphPool();
    const fresh = freshCount(pool);
    const n = Math.min(5, pool.length);
    inp.value = String(n);
    box.innerHTML =
      `<div><b>${n}</b><span>заданий в подборке</span></div>
       <div><b>${pool.length}</b><span>всего в банке</span></div>
       <div><b>${fresh}</b><span>ещё не показано</span></div>`;
    tip.textContent = "Ответ развёрнутый: пишете сами, потом сверяете с эталоном и критериями ФИПИ и ставите себе балл.";
    return;
  }
  if(mode === "part2num") renderPart2NumPane();
}

function renderTopics(){
  const el = $("topics");
  const counts = {};
  for(const q of currentPoolAll()) counts[q.topic] = (counts[q.topic] || 0) + 1;
  el.innerHTML = Object.keys(counts).sort().map(t =>
    `<button type="button" class="chip${state.topics.has(t) ? " on" : ""}" aria-pressed="${state.topics.has(t)}" onclick="toggleTopic('${t.replace(/'/g,"\\'")}')">
       ${esc(t)} <i>· ${counts[t]} ${plural(counts[t],"задание","задания","заданий")}</i></button>`).join("");
}
function toggleTopic(t){
  if(state.topics.has(t)) state.topics.delete(t); else state.topics.add(t);
  state.trainCount = null;
  renderTopics();
  renderPane();
}

function startFromCabinet(){
  if(state.mode === "variant") return startVariant();
  if(state.mode === "graphs")  return startGraphs();
  if(state.mode === "part2num") return startPart2NumberFromHome();
  return startTest();
}

/* ---------- слабые темы ----------
   Блок попадает в слабые, если по нему решено хотя бы 8 заданий И
   он либо ниже 60%, либо отстаёт от собственного среднего на 12 пунктов.
   Берём не больше трёх — список из семи не подсказка, а приговор.

   60% — тот же порог, что в журнале преподавателя. Раньше здесь было 50,
   и выходило, что ученику тема «нормальная», а преподаватель видит её
   слабой: на одном занятии два разных ответа на один вопрос. */
const WEAK_MIN_TASKS = 8, WEAK_FLOOR = 60, WEAK_GAP = 12, WEAK_MAX = 3;

function weakAnalysis(){
  const st = loadStats()[state.subject] || {};
  const rows = [], thin = [];
  let pts = 0, max = 0;
  for(const t of Object.keys(st)){
    if(t.startsWith("_")) continue;
    if(t === P2_BUCKET) continue;   // это не блок кодификатора
    const v = st[t];
    if(!v.max) continue;
    pts += v.pts; max += v.max;
    const pct = Math.round(v.pts / v.max * 100);
    (v.tasks >= WEAK_MIN_TASKS ? rows : thin).push({ t, pct, tasks: v.tasks || 0 });
  }
  const avg = max ? Math.round(pts / max * 100) : 0;
  rows.sort((a,b)=>a.pct-b.pct);
  const weak = rows.filter(r => r.pct < WEAK_FLOOR || r.pct <= avg - WEAK_GAP).slice(0, WEAK_MAX);
  return { rows, thin, avg, weak };
}

function renderWeak(){
  const { rows, thin, avg, weak } = weakAnalysis();
  const box = $("weak-bars");
  if(!rows.length && !thin.length){
    box.innerHTML = `<img class="empty-ico" src="/img/3d/empty-stats.webp" width="110" height="110" alt=""><p class="muted">Пока нет данных: решите первый билет, и здесь появится разбор по блокам.</p>`;
    $("weak-btn").disabled = true;
    return;
  }
  const weakSet = new Set(weak.map(w=>w.t));
  weakShown = weak.map(w => w.t);
  box.innerHTML =
    rows.map(r => {
      const cls = weakSet.has(r.t) ? "w1" : (r.pct < avg ? "w2" : "w3");
      const wi = weakShown.indexOf(r.t);
      return `<div class="wbar ${cls}"><div class="t"><span>${esc(r.t)}</span><b>${r.pct}%</b></div>
        <div class="track" role="progressbar" aria-label="${esc(r.t)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${r.pct}"><div class="fill" style="width:${r.pct}%"></div></div></div>` +
        (wi >= 0 ? `<div class="wact"><button type="button" onclick="trainTopic(${wi})" aria-label="Потренировать блок «${esc(r.t)}»: 10 заданий">Потренировать →</button>` +
          (cheatsTarget(r.t) ? `<button type="button" onclick="repeatTopic(${wi})" aria-label="Повторить блок «${esc(r.t)}» по шпаргалкам">Повторить →</button>` : "") +
          `</div>` : "");
    }).join("") +
    thin.map(r => `<div class="nodata"><b>${esc(r.t)}</b>
      <span>Решено только ${r.tasks} ${plural(r.tasks,"задание","задания","заданий")} — пока недостаточно данных</span></div>`).join("") +
    (weak.length
      ? `<div class="wtip">Слабее всего идёт <b>${esc(weak[0].t.toLowerCase())}</b>: ${weak[0].pct}% при вашем среднем ${avg}%. Соберите подборку по этому блоку.</div>`
      : "");
  $("weak-btn").disabled = weak.length === 0;
}

/* «Потренировать» у конкретной слабой темы: только этот блок, 10 заданий.
   Индекс, а не название в onclick — чтобы кавычки в названии ничего не ломали. */
let weakShown = [];
function trainTopic(i){
  const topic = typeof i === "number" ? weakShown[i] : i;
  if(!topic) return;
  state.mode = "train";
  state.topics = new Set([topic]);
  state.trainCount = 10;
  applyFormatDefaults();
  renderModes();
  renderPane();
  const pane = $("pane-blocks");
  if(pane){
    pane.classList.remove("pulse"); void pane.offsetWidth; pane.classList.add("pulse");
    if(pane.scrollIntoView) pane.scrollIntoView({ behavior:"smooth", block:"center" });
  }
  announce(`Выбран блок «${topic}»: 10 заданий`);
}

/* Собирает подборку только из проседающих блоков. */
function trainWeak(){
  const { weak } = weakAnalysis();
  if(!weak.length) return;
  state.mode = "train";
  state.trainCount = null;
  state.topics = new Set(weak.map(w=>w.t));
  applyFormatDefaults();
  renderModes();
  renderPane();
  const pool = currentPool().length;
  $("qcount").value = Math.min(pool, 12);
  const btn = $("startBtn");
  if(btn && btn.scrollIntoView) btn.scrollIntoView({ behavior:"smooth", block:"center" });
}

function openStats(){ statTab = statTab || state.subject; show("screen-stats"); renderStats(); }

/* Короткая строка под кнопкой: то, что меняется от прохода к проходу. */
function renderVariantInfo(){
  const done = variantsDone();
  const left = freshLeft();
  $("variant-lines").innerHTML =
    `Решено вариантов: <b>${done}</b> · новых заданий в запасе: <b>${left}</b> на каждую линию.`;
}

/* ============================================================
   СБОРКА ПОЛНОГО ВАРИАНТА
   Всегда: по одному заданию на КАЖДУЮ линию части 1 (16), один текст
   с заданиями 17–20 и по одному заданию 21–25 — 25 заданий, 58 баллов.
   Линия не пропускается ни при каких условиях.
   ============================================================ */
const MAP_LINES = [9,10,11,12];   // картографический блок (история)

function startVariant(){
  const all = LINE_BANK[state.subject] || [];
  if(!all.length){ alert("В банке нет заданий по линиям для этого предмета."); return; }
  const byLine = {};
  for(const q of all) (byLine[q.line] = byLine[q.line]||[]).push(q);
  const lines = Object.keys(byLine).map(Number).sort((a,b)=>a-b);

  /* Картографический блок относится к ОДНОЙ схеме. Берём только карту,
     у которой есть задания на все картографические линии банка; если
     такой нет — карту с максимальным покрытием, а недостающие линии
     заполняем обычными заданиями. Линия при этом никогда не выпадает. */
  const byMap = {};
  for(const q of all) if(q.map) (byMap[q.map] = byMap[q.map]||{})[q.line] = q;
  const mapLinesHere = MAP_LINES.filter(n => byLine[n]);
  let chosenMap = null;
  const mapIds = Object.keys(byMap);
  if(mapIds.length && mapLinesHere.length){
    const full = mapIds.filter(id => mapLinesHere.every(n => byMap[id][n]));
    const pool = full.length ? full
      : mapIds.sort((a,b)=> Object.keys(byMap[b]).length - Object.keys(byMap[a]).length).slice(0,1);
    chosenMap = byMap[pool[Math.floor(Math.random()*pool.length)]];
  }

  const picked = lines.map(n => {
    if(chosenMap && chosenMap[n]) return chosenMap[n];
    const pool = (chosenMap && MAP_LINES.includes(n)) ? byLine[n].filter(q => !q.map) : byLine[n];
    return pickFresh(pool.length ? pool : byLine[n]);
  });
  /* Вариант собирается по одной задаче на линию, и подменить задание
     можно только другим из той же линии. Если две линии дали задания
     из одной группы, вторую линию переспрашиваем — но не бесконечно:
     когда замены нет, оставляем как есть. */
  {
    const used = new Set();
    for(let i = 0; i < picked.length; i++){
      const q = picked[i];
      if(!q || !q.sim){ if(q && q.sim) used.add(q.sim); continue; }
      if(!used.has(q.sim)){ used.add(q.sim); continue; }
      const alt = (byLine[lines[i]] || []).filter(x => !x.sim || !used.has(x.sim));
      if(alt.length){
        const pick = pickFresh(alt);
        if(pick){ picked[i] = pick; if(pick.sim) used.add(pick.sim); continue; }
      }
      used.add(q.sim);
    }
  }

  if(picked.some(q => !q) || picked.length !== lines.length){
    console.error("Сборка варианта: не заполнены линии", lines.filter((n,i)=>!picked[i]));
    alert("Не удалось собрать вариант: в банке не хватает заданий. Напишите нам.");
    return;
  }

  /* Часть 2 выбираем сразу, чтобы вариант был единым целым. */
  const readings = READING[state.subject] || [];
  const reading = readings.length ? pickFresh(readings) : null;
  const byN = {};
  for(const t of (PART2[state.subject]||[])) (byN[t.n] = byN[t.n]||[]).push(t);
  const p2tasks = Object.keys(byN).map(Number).sort((a,b)=>a-b).map(n => pickFresh(byN[n]));

  markSeen([...picked, reading, ...p2tasks]);
  const varNo = nextVariantNo();   // номер билета; «решён» он станет только после сохранения части 2
  beginNewWork();      // отдельная работа: прежняя остаётся в истории
  part1Result = null; part2Scores = {}; part2AiScores = {}; part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {}; p2meta = null;
  state.test = {
    subject: state.subject, variant:true, varNo, answers:{},
    questions: picked.map(l => shuffleTask({...l})),
    part2: { reading, tasks: p2tasks }, p2built:false
  };
  checkVariantShape(state.test);
  clearCurrentTest();          // прежняя незавершённая попытка заменяется новой
  renderTest();
  startTimer(timerWanted() ? TIMER_MINUTES()*60 : 0);
  show("screen-test");
  window.scrollTo(0,0);
}

/* Контроль структуры собранного варианта (в консоль). */
function checkVariantShape(t){
  const n1 = t.questions.length, max1 = t.questions.reduce((s,q)=>s+q.points,0);
  const n2 = (t.part2.reading ? t.part2.reading.tasks.length : 0) + t.part2.tasks.length;
  const max2 = (t.part2.reading ? t.part2.reading.tasks.reduce((s,x)=>s+x.points,0) : 0) +
               t.part2.tasks.reduce((s,x)=>s+x.points,0);
  const lines = new Set(t.questions.map(q=>q.line));
  const ok = lines.size === n1;
  console.info(`Вариант №${t.varNo}: часть 1 — ${n1} заданий, ${max1} б.; часть 2 — ${n2} заданий, ${max2} б.; всего ${n1+n2}/${max1+max2}${ok?"":" — ВНИМАНИЕ: линии повторяются"}`);
  return ok;
}

/* Плашка над вариантом: цифры берём из собранного билета. */
function variantNote(t){
  const n1 = t.questions.length;
  const max1 = t.questions.reduce((s,q)=>s+q.points,0);
  const rd = t.part2 && t.part2.reading;
  const n2 = (rd ? rd.tasks.length : 0) + (t.part2 ? t.part2.tasks.length : 0);
  const max2 = (rd ? rd.tasks.reduce((s,x)=>s+x.points,0) : 0) + (t.part2 ? t.part2.tasks.reduce((s,x)=>s+x.points,0) : 0);
  return `Часть 1 — ${n1} заданий с кратким ответом, ${max1} баллов, проверяется автоматически. ` +
         `После проверки откроется часть 2: ${n2} заданий с развёрнутым ответом, ещё ${max2} баллов — их вы проверяете сами по эталону и критериям ФИПИ. ` +
         `Всего в работе ${n1+n2} заданий и ${max1+max2} баллов.` +
         (timerWanted() ? ` Тренировочный таймер — ${TIMER_MINUTES()} минут; его можно убрать кнопкой в шапке.` : "");
}

/* ---------- перетасовка вариантов ответа ----------
   Задание хранится в банке в одном порядке, а ученику показывается
   в случайном — ключ пересчитывается. Задания с диаграммой не трогаем. */
const stripNum = s => String(s).replace(/^\s*\d+\)\s*/, "").trim();
const stripLet = s => String(s).replace(/^\s*[А-Я]\)\s*/, "").trim();
const LETTERS = "АБВГДЕЖЗИК";

const INLINE_LIST_RE = /(1\)\s*[^;]+(?:;\s*\d+\)\s*[^;.]+)+\.?)/;
/* Перечень вариантов должен лежать ровно в одном месте: либо внутри текста
   задания, либо в opts. Если он окажется в обоих, ученик увидит два списка,
   а перетасовка перенумерует только opts — ключ разойдётся с тем списком,
   который читают первым. Поэтому лишний перечень из текста убираем до
   перетасовки и пишем в консоль, какое задание чинить в банке. */
function dedupeOptionList(q){
  if(!q.opts || !q.text) return q;
  const m = INLINE_LIST_RE.exec(q.text);
  if(!m) return q;
  const inline = m[1].split(";").map(stripNum).filter(Boolean);
  const opts = q.opts.map(stripNum);
  const same = inline.length === opts.length && inline.every((x,i)=>x===opts[i]);
  console.warn("Банк: у задания " + (q.id || "?") + " перечень вариантов задан дважды — в тексте и в opts" +
               (same ? "" : ", причём списки РАЗНЫЕ"));
  q.text = q.text.replace(m[1], "").replace(/\n{3,}/g, "\n\n").trim();
  return q;
}
/* ---------- ссылки на номера вариантов внутри пояснения ----------
   Пояснения часто устроены так: «…поэтому 3 неверно». После перетасовки
   вариант под номером 3 уже другой, и разбор начинает противоречить тому,
   что ученик видит на экране. Поэтому цифры-ссылки переставляем вместе с
   вариантами — но только когда можем доказать, что это действительно
   ссылка: рядом с цифрой стоит слово-вердикт, и вердикт сходится с ключом
   («3 неверно» — значит 3 нет в ключе). Если хотя бы одна цифра не
   проверяется, задание не перемешиваем вовсе: постоянный порядок вариантов
   безобиднее, чем разбор, противоречащий номерам. */
const EXPL_NEG = /неверн|ошибочн|не\s+относ|не\s+подход|отпада|лишн|исключ|противореч|меняют|переставля|не\s+являет|не\s+явля/i;
const EXPL_POS = /верн|правильн|засчит|относятся|подход|описыва|характериз/i;
const EXPL_LEGAL = /(ст\.|стать\w*|глав\w*|раздел\w*|№|п\.|ч\.|абзац\w*)\s*$/i;
const EXPL_GROUP = /[1-6](?:\s*(?:,|и)\s*[1-6])*/g;

/* Разбор пояснения: список найденных ссылок и признак «всё проверено».
   ok === false означает «не трогать это задание». */
function explainRefs(q){
  const e = String(q.explain || "");
  const out = { refs: [], ok: true };
  if(!e) return out;
  const key = new Set(String(q.answer || "").split(""));
  if(!key.size) return out;
  const re = new RegExp(EXPL_GROUP.source, "g");
  let m;
  while((m = re.exec(e)) !== null){
    const s0 = m.index, t0 = s0 + m[0].length;
    const chBefore = s0 > 0 ? e.charAt(s0 - 1) : "";
    const chAfter  = e.charAt(t0);
    /* цифра внутри другого числа, процента, слова — не ссылка и не мешает */
    if(/[0-9.,%A-Za-zА-Яа-яЁё]/.test(chBefore) || /[0-9.,%]/.test(chAfter)) continue;
    const before = e.slice(Math.max(0, s0 - 40), s0);
    const after  = e.slice(t0, t0 + 50);
    /* Номер статьи или главы закона — это не ссылка на вариант: его не
       переставляют, он к перетасовке отношения не имеет. Просто пропускаем
       такую цифру и смотрим дальше. Раньше здесь задание целиком снималось
       с перетасовки, хотя ссылок на варианты в нём могло не быть вовсе. */
    if(EXPL_LEGAL.test(before)) continue;
    const digits = m[0].match(/[1-6]/g) || [];
    const allIn  = digits.every(d => key.has(d));
    const allOut = digits.every(d => !key.has(d));
    const iNeg = after.search(EXPL_NEG), iPos = after.search(EXPL_POS);
    let pol = null;
    if(iNeg >= 0 && iPos >= 0) pol = iNeg < iPos ? "neg" : "pos";
    else if(iNeg >= 0) pol = "neg";
    else if(iPos >= 0) pol = "pos";
    else {
      const tail = before.slice(-35);
      if(EXPL_NEG.test(tail)) pol = "neg";
      else if(EXPL_POS.test(tail)) pol = "pos";
    }
    /* Тематический банк ссылается на варианты иначе — голой скобкой:
       «…стандартизирована (1, 3, 5). …признак народной культуры (2)».
       Слова-вердикта рядом нет, но скобка сама по себе — уже ссылка, а
       направление доказывает ключ: либо все цифры группы в ключе, либо
       все вне его. Смешанная группа ссылкой не считается. Голую цифру
       БЕЗ скобок так не трактуем: «включает 3 элемента» — не ссылка. */
    if(!pol && chBefore === "(" && chAfter === ")" && (allIn !== allOut)) pol = allIn ? "pos" : "neg";
    if(!pol){ out.ok = false; return out; }
    const fits = pol === "neg" ? allOut : allIn;
    if(!fits){ out.ok = false; return out; }
    out.refs.push({ start: s0, end: t0, text: m[0], pol: pol });
  }
  return out;
}

/* Переставить цифры-ссылки в пояснении по той же карте, что и варианты. */
function remapExplain(q, refs, remap){
  if(!refs.length) return q.explain;
  let e = String(q.explain || ""), shift = 0;
  for(const r of refs){
    const src = e.slice(r.start + shift, r.end + shift);
    /* Каждую цифру заменяем на месте и НЕ сортируем группу. Пробовал
       расставлять по возрастанию — «(3, 5, 4)» выглядит опрятнее, — но в
       пояснении порядок цифр может быть привязан к перечислению рядом
       («верны 1 и 3: определение и функции»), и сортировка эту привязку
       рвёт. Проверка перестановок это и показала. Лучше неровный порядок,
       чем ссылка не на тот вариант. */
    const dst = src.replace(/[1-6]/g, ch => String(remap[+ch] || ch));
    e = e.slice(0, r.start + shift) + dst + e.slice(r.end + shift);
    shift += dst.length - src.length;
  }
  return e;
}

/* Проверка после перестановки: разбор снова обязан сходиться с новым ключом.
   Не сошёлся — возвращаем задание в исходном виде, без перетасовки. */
function explainStillValid(q){
  return explainRefs(q).ok;
}

function shuffleTask(task){
  const q = dedupeOptionList(JSON.parse(JSON.stringify(task)));
  if(q.chart || q.table || q.graph) return q;
  if(q.pairs) return withoutPairPattern(q);
  /* у соответствий пояснение ссылается на буквы, а не на номера вариантов,
     поэтому проверка ниже касается только заданий со списком */
  const ex = explainRefs(q);
  if(!ex.ok) return q;                       // пояснение не проверяется — не перемешиваем
  if(q.opts)  return withCheckedExplain(q, src => shuffleOpts(src, ex));
  if(q.text && INLINE_LIST_RE.test(q.text)) return withCheckedExplain(q, src => shuffleInline(src, ex));
  return q;
}
/* ---------- ответ не должен выглядеть узором ----------
   Перестановка честно случайная, но случай щедр на «123», «345» и «56»:
   при выборе двух верных из шести подряд идущие номера выпадают в трети
   случаев, при трёх из шести — в каждом двадцатом. Ученик такое замечает
   быстрее, чем учит теорию: ответ читается с листа, не открывая задание.
   Поэтому перестановку, давшую узор, переигрываем — обычно хватает двух
   попыток. Если за дюжину попыток узор не ушёл (бывает, когда вариантов
   всего три), берём что есть: лучше узор, чем задание без перемешивания. */
const SHUFFLE_TRIES = 12;

/* Ответ списком всегда идёт по возрастанию — это формат ФИПИ. Узором
   считаем подряд идущие номера: 12, 123, 345. */
function listAnswerPattern(ans){
  const a = String(ans == null ? "" : ans).split("").map(Number);
  if(a.length < 2 || a.some(isNaN)) return false;
  return a.every((c, i) => i === 0 || c === a[i - 1] + 1);
}
/* У соответствий ответ не сортируется, и узор другой: все цифры
   одинаковые (11111) или идут блоками по возрастанию/убыванию (11222). */
function pairAnswerPattern(ans){
  const a = String(ans == null ? "" : ans).split("").map(Number);
  if(a.length < 3 || a.some(isNaN)) return false;
  if(new Set(a).size === 1) return true;
  const up = a.every((c, i) => i === 0 || c >= a[i - 1]);
  const down = a.every((c, i) => i === 0 || c <= a[i - 1]);
  return up || down;
}

/* ---------- ответ, названный в пояснении прямо ----------
   Обычно пояснение описывает ответ словами («с изоляцией связаны лишение
   свободы и арест») — такое переживает любую перестановку. Но бывает, что
   ответ назван номерами: «Ответ: 12121», «Верны суждения 1, 2 и 4»,
   «А, В и Д соответствуют позиции 1, Б и Г — позиции 2». После перемешивания
   это неправда: на экране другие номера и буквы. Такие места переписываем
   под показанный порядок.
   Сначала сверяем: названное в исходном пояснении обязано совпадать с
   исходным ключом. Не совпало — значит, пояснение и ключ расходятся уже в
   банке; тогда задание не перемешиваем (и это ловит check-bank-part1.js). */
const STATED_ANSWER_RE = /Ответ:\s*(\d{2,})/g;
const STATED_LIST_RE = /(Верн[а-яё]*\s+(?:суждени|утверждени|ответ)[а-яё]*\s+)(\d(?:\s*(?:,|и)\s*\d)*)/g;
const STATED_PAIR_RE = /([А-Д](?:\s*,\s*[А-Д])*(?:\s+и\s+[А-Д])?)(\s+(?:соответству[а-яё]+\s+)?(?:[—–-]\s*)?позици[а-яё]*\s+)(\d)/g;
function hasStatedAnswer(q){
  const e = String((q && q.explain) || "");
  return /Ответ:\s*\d{2,}/.test(e) ||
         /Верн[а-яё]*\s+(?:суждени|утверждени|ответ)[а-яё]*\s+\d/.test(e) ||
         (!!(q && q.pairs) && /[А-Д]\s+(?:соответству[а-яё]+\s+)?(?:[—–-]\s*)?позици/.test(e));
}
function sayList(items){
  return items.length < 2 ? items.join("") : items.slice(0, -1).join(", ") + " и " + items[items.length - 1];
}
const sortedDigits = x => String(x).replace(/\D/g, "").split("").sort().join("");
/* Совпадает ли названное в пояснении с ключом задания. */
function statedMatchesKey(q){
  const e = String(q.explain || ""), key = String(q.answer);
  let ok = true;
  e.replace(STATED_ANSWER_RE, (m, d) => { if(d !== key) ok = false; return m; });
  e.replace(STATED_LIST_RE, (m, pre, grp) => { if(sortedDigits(grp) !== sortedDigits(key)) ok = false; return m; });
  if(q.pairs) e.replace(STATED_PAIR_RE, (m, letters, mid, n) => {
    const want = [...key].map((d, i) => d === n ? LETTERS[i] : null).filter(Boolean).join("");
    if((letters.match(/[А-Д]/g) || []).join("") !== want) ok = false;
    return m;
  });
  return ok;
}
/* Переписать названный ответ под перемешанное задание res. */
function restateAnswer(res){
  const key = String(res.answer);
  let e = String(res.explain || "");
  e = e.replace(STATED_ANSWER_RE, () => "Ответ: " + key);
  e = e.replace(STATED_LIST_RE, (m, pre) => pre + sayList(sortedDigits(key).split("")));
  if(res.pairs && res._rMap) e = e.replace(STATED_PAIR_RE, (m, letters, mid, n) => {
    const nn = String(res._rMap[n] || n);
    const lets = [...key].map((d, i) => d === nn ? LETTERS[i] : null).filter(Boolean);
    return sayList(lets) + mid + nn;
  });
  res.explain = e;
  delete res._rMap;
  return res;
}

/* Страховка: если после перестановки разбор перестал сходиться с ключом,
   отдаём задание как есть. Ученик увидит неперемешанный список, но верный разбор.
   Перемешиваем НЕЗАВИСИМУЮ копию: shuffleOpts и shuffleInline меняют объект на
   месте, и без копии «возврат к исходному» возвращал бы уже изменённое задание —
   то есть страховка не срабатывала вовсе. */
function withCheckedExplain(orig, fn){
  /* Пояснение называет ответ, но расходится с ключом — не перемешиваем. */
  const stated = hasStatedAnswer(orig);
  if(stated && !statedMatchesKey(orig)) return orig;
  let fallback = null;
  for(let i = 0; i < SHUFFLE_TRIES; i++){
    let res = fn(JSON.parse(JSON.stringify(orig)));
    if(!explainStillValid(res)) continue;       // разбор разъехался — эта попытка не в счёт
    if(stated) res = restateAnswer(res);        // «Верны суждения …» — под показанный порядок
    if(!listAnswerPattern(res.answer)) return res;
    if(!fallback) fallback = res;               // узор, но хоть перемешано
  }
  return fallback || orig;
}
/* То же для соответствий: там своя перестановка и свой узор. */
function withoutPairPattern(orig){
  /* Пояснение называет ответ, но расходится с ключом — не перемешиваем. */
  const stated = hasStatedAnswer(orig);
  if(stated && !statedMatchesKey(orig)) return orig;
  let fallback = null;
  for(let i = 0; i < SHUFFLE_TRIES; i++){
    let res = shufflePairs(JSON.parse(JSON.stringify(orig)));
    res = stated ? restateAnswer(res) : (delete res._rMap, res);
    if(!pairAnswerPattern(res.answer)) return res;
    if(!fallback) fallback = res;
  }
  return fallback || orig;
}
function shuffleInline(q, ex){
  const m = q.text.match(INLINE_LIST_RE);
  if(!m) return q;
  const block = m[1];
  const body = block.split(";").map(p=>stripNum(p.trim().replace(/\.$/,""))).filter(Boolean);
  if(body.length < 3) return q;
  const order = shuffle(body.map((_,i)=>i));
  const rebuilt = order.map((j,i)=>`${i+1}) ${body[j]}`).join("; ") + ".";
  q.text = q.text.replace(block, rebuilt);
  const remap = {};
  order.forEach((oldIdx,newIdx)=>{ remap[oldIdx+1] = newIdx+1; });
  if(ex && ex.refs.length) q.explain = remapExplain(q, ex.refs, remap);
  q.answer = String(q.answer).split("").map(c=>remap[+c]).sort((a,b)=>a-b).join("");
  return q;
}
function shuffleOpts(q, ex){
  const body = q.opts.map(stripNum);
  const order = shuffle(body.map((_,i)=>i));
  q.opts = order.map((j,i)=>`${i+1}) ${body[j]}`);
  const remap = {};
  order.forEach((oldIdx,newIdx)=>{ remap[oldIdx+1] = newIdx+1; });
  if(ex && ex.refs.length) q.explain = remapExplain(q, ex.refs, remap);
  q.answer = String(q.answer).split("").map(c=>remap[+c]).sort((a,b)=>a-b).join("");
  return q;
}
function shufflePairs(q){
  let left  = q.pairs[0].map(stripLet);
  let right = q.pairs[1].map(stripNum);
  let ans   = String(q.answer).split("").map(Number);
  if(ans.length !== left.length) return q;
  const rOrder = shuffle(right.map((_,i)=>i));
  const rMap = {};
  rOrder.forEach((oldIdx,newIdx)=>{ rMap[oldIdx+1] = newIdx+1; });
  right = rOrder.map(j=>right[j]);
  ans = ans.map(a=>rMap[a]);
  const lOrder = shuffle(left.map((_,i)=>i));
  left = lOrder.map(j=>left[j]);
  ans  = lOrder.map(j=>ans[j]);
  q.pairs = [
    left.map((t,i)=>`${LETTERS[i]}) ${t}`),
    right.map((t,i)=>`${i+1}) ${t}`)
  ];
  q.answer = ans.join("");
  q._rMap = rMap;                 // старый номер справа → новый; нужен, чтобы переписать пояснение
  return q;
}

/* ---------- тренировка по блокам / диаграммы ----------
   Сначала берём ещё не показанные задания; повторы появляются, только
   когда непоказанных на всю подборку не хватает. Если непоказанных нет
   вовсе — круг начинается заново. */
function startTest(){
  const pool = currentPool();
  if(pool.length===0){ alert("По выбранным темам нет заданий."); return; }
  const n = Math.min(parseInt($("qcount").value)||EXAM_FORMAT[state.subject].count, pool.length);
  let seenNow = (loadSeen()[state.subject]) || {};
  if(!pool.some(q => q._uid && !seenNow[q._uid])){
    const all = loadSeen();
    const subj = all[state.subject] || {};
    for(const q of pool) delete subj[q._uid];
    all[state.subject] = subj; saveSeen(all);
    seenNow = subj;
  }
  const fresh = shuffle(pool.filter(q => q._uid && !seenNow[q._uid]));
  const rest  = shuffle(pool.filter(q => !q._uid || seenNow[q._uid]));
  const chosen = dropSameGroup([...fresh, ...rest], n);
  const simRepeats = chosen.forced || 0;
  markSeen(chosen);
  beginNewWork();      // отдельная работа: прежняя остаётся в истории
  /* Сбрасываем ВСЁ, что осталось от прошлого билета. Раньше здесь обнулялся
     только part1Result, а p2meta с оценками прошлого варианта доживал до
     следующего сохранения — и на главной появлялась карточка вида
     «Билет из 16 заданий · часть 2 — 28 из 30», где заголовок от одной
     работы, а балл от другой. */
  part1Result = null; part2Scores = {}; part2AiScores = {};
  part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {}; p2meta = null;
  clearCurrentTest();          // прежняя незавершённая попытка заменяется новой
  state.test = { subject: state.subject, questions: chosen.map(shuffleTask), answers:{},
                 repeats: Math.max(0, n - fresh.length), simRepeats };
  renderTest();
  startTimer(0);
  show("screen-test");
  window.scrollTo(0,0);
}

/* ============================================================
   ЭКРАН РЕШЕНИЯ ЧАСТИ 1
   ============================================================ */
/* Буквы А, Б, В… из левого столбца задания на соответствие. */
function matchLetters(q){
  if(!q.pairs || !Array.isArray(q.pairs[0])) return [];
  return q.pairs[0].map(x => (String(x).match(/^\s*([А-ЯЁA-Z])\s*[).]/) || [])[1] || "");
}
/* Соседняя клетка того же задания (обёртки .cell-wrap ломают parentElement). */
function siblingCell(el, step){
  const row = el.closest(".cells");
  if(!row) return null;
  return row.querySelector(`.cell[data-i="${+el.dataset.i + step}"]`);
}
/* Эталонный ответ в читаемом виде: «А-1 Б-2 В-1 Г-2 Д-1» вместо «12121». */
function answerWithLetters(q){
  const letters = matchLetters(q);
  if(!letters.length || letters.length !== String(q.answer).length) return q.answer;
  return String(q.answer).split("").map((d,i)=>`${letters[i]}-${d}`).join("  ");
}
/* Эталон в том же виде, в каком показан ответ ученика. */
function correctAnswerHtml(q){
  const letters = matchLetters(q);
  const correct = String(q.answer);
  if(letters.length && letters.length === correct.length){
    return correct.split("").map((d,i)=>`<span class="ans-cell">${letters[i]}-${esc(d)}</span>`).join(" ");
  }
  return esc(correct);
}
/* Ответ ученика: для соответствий — по буквам и с подсветкой той буквы, где
   ошибка, чтобы её не приходилось искать глазами при «1 балл из 2». */
function userAnswerHtml(q, user, verdict){
  const val = String(user || "");
  if(!val) return `<span class="your bad">—</span>`;
  const letters = matchLetters(q);
  const correct = String(q.answer);
  if(letters.length && letters.length === correct.length && val.length === correct.length){
    const cells = val.split("").map((d,i)=>
      d === BLANK
        ? `<span class="ans-cell blank">${letters[i]}-<span class="ans-empty" aria-label="не заполнено">—</span></span>`
        : `<span class="ans-cell ${d === correct[i] ? "ok" : "wrong"}">${letters[i]}-${esc(d)}</span>`).join(" ");
    /* cells-view снимает зачёркивание: ошибка показана в конкретной букве */
    return `<span class="your cells-view ${verdict==="ok" ? "" : "bad"}">${cells}</span>`;
  }
  return `<span class="your ${verdict==="ok" ? "" : "bad"}">${esc(val.split(BLANK).join("—"))}</span>`;
}
/* Пояснение к самой проверке. Для «верных суждений» важен набор цифр, а не их
   порядок: без этой строки засчитанный ответ, записанный иначе, выглядит как
   ошибка проверки. */
function answerNote(q, user, verdict){
  if(q.type !== "multi") return "";
  const val = String(user || "");
  const differs = val && val !== String(q.answer);
  const txt = (verdict === "ok" && differs)
    ? "Ответ засчитан: порядок цифр значения не имеет, важен сам набор."
    : "Порядок цифр в ответе значения не имеет — важен сам набор.";
  return `<div class="ans-note">${txt}</div>`;
}
function taskBody(q, subject){
  let inner = `<div class="task-text">${q.text}</div>`;
  if(q.pairs){
    inner += `<div class="match"><div>${q.pairs[0].map(x=>`<div>${x}</div>`).join("")}</div><div>${q.pairs[1].map(x=>`<div>${x}</div>`).join("")}</div></div>`;
  }
  if(q.map){ inner += buildMap(subject, q.map); }
  if(q.img){ inner += buildImage(subject, q.img); }
  if(q.chart){ inner += buildChart(q.chart); }
  const optsHtml = q.opts ? `<div class="opts">${q.opts.map(o=>`<div>${o}</div>`).join("")}</div>` : "";
  /* Порядок как в бланке ЕГЭ. У заданий с диаграммой или схемой сначала идёт
     картинка, потом инструкция «Найдите в приведённом списке…» и только потом
     список. У обычных заданий наоборот: сперва перечень, потом инструкция
     «Найдите два термина, выпадающих из общего ряда». */
  const listFirst = !(q.chart || q.table || q.map || q.img);
  if(listFirst) inner += optsHtml;
  if(q.postText){ inner += `<div class="task-text">${q.postText}</div>`; }
  if(!listFirst) inner += optsHtml;
  return inner;
}

/* ---------- клетки ответа ----------
   Для «верных суждений» длина ответа — часть задания, показывать её нельзя.
   Поэтому клетки растут: всегда видна ровно одна пустая клетка после
   последней заполненной, но не меньше двух и не больше числа вариантов. */
const BLANK = "_";          // метка пустой клетки в ответе на соответствие
const ANSWER_MIN_CELLS = 2;
const ANSWER_MAX_CELLS = 6;
function optionCount(q){
  if(q.opts) return q.opts.length;
  const m = q.text && INLINE_LIST_RE.exec(q.text);
  if(m) return m[1].split(";").filter(x => x.trim()).length;
  return ANSWER_MAX_CELLS;
}
function addCell(row){
  const i = row.querySelectorAll(".cell").length;
  const wrap = document.createElement("div");
  wrap.className = "cell-wrap";
  wrap.innerHTML = `<input class="cell" maxlength="1" inputmode="numeric" autocomplete="off" data-q="${esc(row.dataset.q)}" data-i="${i}" aria-label="Цифра ${i+1}">`;
  row.appendChild(wrap);
  const inp = wrap.querySelector(".cell");
  bindCell(inp);
  return inp;
}
function syncCells(row){
  if(!row || row.dataset.grow !== "1") return;
  const max = Number(row.dataset.max) || ANSWER_MAX_CELLS;
  let cells = [...row.querySelectorAll(".cell")];
  let last = -1;
  cells.forEach((c,i)=>{ if(c.value) last = i; });
  const want = Math.min(max, Math.max(ANSWER_MIN_CELLS, last + 2));
  while(row.querySelectorAll(".cell").length < want) addCell(row);
  cells = [...row.querySelectorAll(".cell")];
  for(let i = cells.length - 1; i >= want; i--){
    if(cells[i].value || document.activeElement === cells[i]) break;
    cells[i].closest(".cell-wrap").remove();
  }
}
function bindCell(c){
  c.addEventListener("input", e=>{
    e.target.value = e.target.value.replace(/[^0-9]/g,"");
    const row = e.target.closest(".cells");
    syncCells(row);
    if(e.target.value){ const nxt = siblingCell(e.target, +1); if(nxt) nxt.focus(); }
  });
  c.addEventListener("keydown", e=>{
    if(e.key==="Backspace" && !e.target.value){ const prev = siblingCell(e.target, -1); if(prev){ prev.focus(); } }
  });
  c.addEventListener("blur", ()=>{ syncCells(c.closest(".cells")); updateProgress(); });
}

function renderTest(){
  const t = state.test;
  const subjName = (BANK[t.subject] && BANK[t.subject].name) || t.name || "Обществознание";
  $("test-title").textContent = t.demo
    ? "Пробный билет · " + subjName.toLowerCase() + " · часть 1"
    : t.variant
      ? subjName + " · вариант №" + t.varNo + " · часть 1 из 2"
      : subjName + " · билет из " + t.questions.length + " заданий";
  const demoNote = $("demo-note");
  if(demoNote){
    demoNote.style.display = t.demo ? "" : "none";
    demoNote.innerHTML = t.demo
      ? `Это общий пробный билет: ${t.questions.length} заданий части 1 с автоматической проверкой. ` +
        `Результат не сохраняется в статистику. В полном доступе варианты собираются заново из банка в 1021 задание, ` +
        `есть часть 2 с эталонами и критериями ФИПИ, тренировка по блокам и статистика по темам.` +
        (timerWanted() ? ` Тренировочный таймер — ${TIMER_MINUTES()} минут; его можно убрать кнопкой в шапке.` : "")
      : "";
  }
  const note = $("part-note");
  if(note){
    let txt = "";
    if(t.variant) txt = variantNote(t);
    else {
      const bits = [];
      if(t.repeats) bits.push(`В подборке ${t.repeats} ${plural(t.repeats,"задание, которое уже показывалось","задания, которые уже показывались","заданий, которые уже показывались")}: новых по выбору осталось меньше.`);
      /* Блок маленький, а подборка большая: разных по смыслу заданий
         в нём меньше, чем заказано. Говорим прямо — иначе похожее
         задание выглядит как ошибка тренажёра. */
      if(t.simRepeats) bits.push(`${t.simRepeats === 1 ? "Одно задание" : t.simRepeats + " " + plural(t.simRepeats,"задание","задания","заданий")} близко по смыслу к другому в этой подборке: в блоке не хватило разного материала на ${t.questions.length}. Для закрепления это полезно; хотите без повторов — возьмите подборку поменьше.`);
      txt = bits.join(" ");
    }
    note.innerHTML = txt;
    note.style.display = txt ? "" : "none";
  }
  const p2btn = $("to-part2");
  if(p2btn) p2btn.style.display = t.variant ? "" : "none";
  /* «Часть 1» есть только у полного варианта и пробного билета. В тренировке
     по блокам, диаграммах и подборке после шпаргалки никакой части 1 нет. */
  const finishBtn = $("finish-btn");
  if(finishBtn) finishBtn.textContent = (t.variant || t.demo) ? "Завершить часть 1 и проверить" : "Завершить и проверить";
  const box = $("tasks");
  box.innerHTML = "";
  const showLine = t.variant || t.demo;
  t.questions.forEach((q,i)=>{
    const d = document.createElement("div");
    d.className = "task";
    const num = showLine ? (q.line || i+1) : i+1;
    const tag = showLine ? (q.label || q.topic) : q.topic;
    let inner = `<div class="task-head"><span class="task-num" aria-label="Задание ${num}">${num}</span><span class="task-topic">${esc(tag)}</span>` +
      `<span class="task-topic">${q.points} ${plural(q.points,"балл","балла","баллов")}</span></div>` + taskBody(q, t.subject);
    inner += `<div class="answer-label" id="lbl-${esc(q.id)}">Ответ:</div>`;
    if(q.type==="word"){
      inner += `<input class="word-input" data-q="${esc(q.id)}" autocomplete="off" spellcheck="false" aria-labelledby="lbl-${esc(q.id)}">`;
    } else {
      const letters = matchLetters(q);
      if(letters.length){
        inner += `<div class="answer-hint">Под каждой буквой запишите цифру из второго столбца. Сами буквы вводить не нужно.</div>`;
      }
      /* Соответствие: клеток ровно столько, сколько букв слева — это видно из
         условия и подсказкой не является. «Верные суждения» и «выбор из списка»:
         число цифр — часть задания, поэтому поле начинается с двух клеток и
         добавляет следующую по мере ввода. Раньше клеток всегда было пять, и
         ученик читал это как «нужно пять цифр». */
      const grow = !letters.length;
      const len = grow ? ANSWER_MIN_CELLS : String(q.answer).length;
      const maxCells = grow ? Math.max(ANSWER_MIN_CELLS, Math.min(optionCount(q), ANSWER_MAX_CELLS)) : len;
      inner += `<div class="cells" data-q="${esc(q.id)}" data-grow="${grow ? 1 : 0}" data-max="${maxCells}" role="group" aria-label="Ответ на задание ${num}">` +
        Array.from({length:len},(_,k)=>
          `<div class="cell-wrap">` +
          (letters.length ? `<span class="cell-letter" aria-hidden="true">${letters[k] || ""}</span>` : "") +
          `<input class="cell" maxlength="1" inputmode="numeric" autocomplete="off" data-q="${esc(q.id)}" data-i="${k}" aria-label="${letters.length ? "Цифра под буквой " + (letters[k]||"") : "Цифра " + (k+1)}"></div>`
        ).join("") + `</div>`;
    }
    d.innerHTML = inner;
    box.appendChild(d);
  });
  box.querySelectorAll(".cell").forEach(bindCell);
  /* слушатель вешаем один раз на контейнер: renderTest вызывается на каждый
     билет, а раньше каждый вызов добавлял ещё один — после десятка билетов
     пересчёт заполненности шёл на каждое нажатие клавиши столько же раз. */
  if(!box.dataset.bound){ box.addEventListener("input", updateProgress); box.dataset.bound = "1"; }
  const pg = $("progress");
  if(pg) pg.setAttribute("aria-valuemax", String(t.questions.length));
  updateProgress();
  saveCurrentTest();
}

function updateProgress(){
  const el = $("progress");
  if(!el || !state.test) return;
  const total = state.test.questions.length;
  const ans = collectAnswers();
  const filled = state.test.questions.filter(q => (ans[q.id]||"").length>0).length;
  el.querySelector(".pg-text").textContent = `Заполнено ${filled} из ${total}`;
  el.querySelector(".pg-bar i").style.width = (filled/total*100) + "%";
  el.setAttribute("aria-valuenow", String(filled));
  el.setAttribute("aria-valuetext", `Заполнено ${filled} из ${total}`);
  scheduleSaveCurrent();
}

function scrollToFirstEmpty(){
  const ans = collectAnswers();
  const q = state.test.questions.find(x => !(ans[x.id]||"").length);
  if(!q){ announce("Все задания заполнены"); return; }
  const el = document.querySelector(`[data-q="${CSS.escape(q.id)}"]`);
  if(el){ el.closest(".task").scrollIntoView({behavior:"smooth", block:"center"}); const inp = el.matches("input") ? el : el.querySelector("input"); if(inp) inp.focus({preventScroll:true}); }
}

function collectAnswers(){
  const res = {};
  for(const q of state.test.questions){
    if(q.type==="word"){
      const el = document.querySelector(`.word-input[data-q="${CSS.escape(q.id)}"]`);
      res[q.id] = normWord(el?.value||"");
    } else {
      const cells = [...document.querySelectorAll(`.cell[data-q="${CSS.escape(q.id)}"]`)];
      const row = cells.length ? cells[0].closest(".cells") : null;
      if(row && row.dataset.grow === "0"){
        /* Соответствие: клетка привязана к своей букве, и пустая клетка означает
           «под этой буквой ответа нет», а не «символа нет». Если её выбросить,
           остальные цифры съезжают влево: ответ А-1 Б-2 В-… Г-2 Д-1 превращался
           в «1221», то есть в разборе ученику показывали ответ, которого он не
           давал, и разбирали не его ошибку. Поэтому пустую позицию сохраняем
           меткой BLANK. Заодно встаёт на место правило ФИПИ: «только один символ
           отсутствует» — это одна ошибка, то есть 1 балл из 2. */
        const v = cells.map(c => (c.value||"").trim() || BLANK).join("");
        res[q.id] = v.split(BLANK).join("") ? v : "";   // всё пусто — значит ответа нет
      } else {
        res[q.id] = cells.map(c=>(c.value||"").trim()).filter(Boolean).join("");
      }
    }
  }
  return res;
}

/* ---------- тренировочный таймер ---------- */
let lowAnnounced = false;
function startTimer(seconds){
  clearInterval(state.timerId);
  const el = $("timer");
  const off = $("timer-off");
  lowAnnounced = false;
  if(!seconds){ el.style.display="none"; if(off) off.style.display="none"; return; }
  state.secondsLeft = seconds;
  el.style.display="block"; el.classList.remove("low");
  if(off) off.style.display = "";
  const tick = ()=>{
    const m = String(Math.floor(state.secondsLeft/60)).padStart(2,"0");
    const s = String(state.secondsLeft%60).padStart(2,"0");
    el.textContent = `${m}:${s}`;
    if(state.secondsLeft<=60){
      el.classList.add("low");
      if(!lowAnnounced){ lowAnnounced = true; announce("Осталась одна минута тренировочного времени"); }
    }
    if(state.secondsLeft % 10 === 0) saveCurrentTest();   // остаток времени тоже восстанавливается
    if(state.secondsLeft<=0){
      clearInterval(state.timerId);
      announce("Тренировочное время вышло");
      /* Таймер тренировочный: ученик сам решает — проверить сейчас или продолжить. */
      if(confirm(`Тренировочное время (${TIMER_MINUTES()} минут) вышло. Завершить часть 1 и проверить?\n\nНажмите «Отмена», чтобы продолжить без таймера.`)) finishTest(true);
      else dropTimer();
      return;
    }
    state.secondsLeft--;
  };
  tick();
  state.timerId = setInterval(tick,1000);
}
function dropTimer(){
  clearInterval(state.timerId);
  const el = $("timer"), off = $("timer-off");
  if(el) el.style.display = "none";
  if(off) off.style.display = "none";
  announce("Таймер убран, тренировка без ограничения времени");
}

/* ---------- проверка ---------- */
function normWord(v){
  return String(v).toUpperCase().replace(/Ё/g,"Е").replace(/[\s\-–—.,'"«»]/g,"");
}
function normAnswer(q, val){
  if(q.type==="word") return normWord(val);
  if(q.type==="multi") return val.split("").sort().join("");
  return val;
}
function grade(q, userVal){
  const correct = normAnswer(q, String(q.answer).toUpperCase());
  const user = normAnswer(q, (userVal||"").toUpperCase());
  if(user===correct) return {pts:q.points, verdict:"ok"};
  if(q.accept && q.accept.some(a => normAnswer(q, String(a).toUpperCase())===user)) return {pts:q.points, verdict:"ok"};
  /* Частичный балл — только у двухбалльных заданий (правило ФИПИ).
     Формулировка ФИПИ для заданий с выбором нескольких цифр: «1 балл, если
     только один из символов, указанных в ответе, не соответствует эталону
     (в том числе есть один лишний символ наряду с остальными верными) или
     только один символ отсутствует». Отсюда три случая на 1 балл:
       лишняя цифра при всех верных   — 134 → 1345
       не указана одна из нужных цифр — 134 → 13
       одна цифра заменена на другую  — 134 → 135
     Последний случай раньше давал 0: складывались «лишняя» и «пропущенная»,
     получалось две ошибки. Две настоящие ошибки (134 → 125) по-прежнему 0. */
  if(q.points===2 && q.type!=="word" && user){
    if(q.type==="multi"){
      /* Считаем ВХОЖДЕНИЯ, а не множества. Раньше здесь стояли Set, и они
         схлопывали повторы: ответ 13444 при ключе 134 выглядел как ровно
         верный набор и получал 1 балл, хотя лишних символов в нём два.
         Теперь повтор верной цифры — такой же лишний символ, как неверная. */
      const cs = new Set(String(q.answer).split(""));
      const seen = new Set();
      let hit = 0;                        // сколько РАЗНЫХ верных цифр названо
      for(const ch of user){ if(cs.has(ch) && !seen.has(ch)){ hit++; seen.add(ch); } }
      const extra   = user.length - hit;  // неверные цифры и повторы верных
      const missing = cs.size - hit;      // не указанные
      if(extra<=1 && missing<=1) return {pts:1, verdict:"part"};
    } else if(user.length===correct.length){
      /* Соответствие: сравниваем позиционно. Незаполненная клетка приходит
         меткой BLANK и совпасть не может, поэтому считается одной ошибкой —
         это и есть случай ФИПИ «только один символ отсутствует». */
      let diff=0;
      for(let i=0;i<correct.length;i++) if(user[i]!==correct[i]) diff++;
      if(diff===1) return {pts:1, verdict:"part"};
    }
  }
  return {pts:0, verdict:"bad"};
}

/* Краткая статистика по темам этого билета */
function topicSummary(results){
  const by = {};
  for(const r of results){
    const t = r.q.topic || "Без темы";
    (by[t] = by[t] || {got:0, max:0, n:0}).got += r.pts;
    by[t].max += r.q.points; by[t].n += 1;
  }
  const rows = Object.entries(by)
    .map(([t,v]) => ({t, pct: v.max ? Math.round(v.got/v.max*100) : 0, got:v.got, max:v.max, n:v.n}))
    .sort((a,b) => a.pct - b.pct);
  return `<div class="card" style="padding:14px 16px;margin:0 0 16px">
    <h3 style="font-family:var(--ff-display);font-weight:400;font-size:1.02rem;color:var(--ink);margin:0 0 6px">Статистика по темам этого билета</h3>
    ${rows.map(x => `<div class="stat-row"><span class="stat-name">${esc(x.t)} <span class="muted">· ${x.n} ${plural(x.n,"задание","задания","заданий")}</span></span>
      <span class="bar" role="progressbar" aria-label="${esc(x.t)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${x.pct}"><i class="${x.pct<WEAK_FLOOR?"weak":x.pct<75?"mid":""}" style="width:${x.pct}%"></i></span>
      <span class="stat-pct">${x.got} из ${x.max}</span></div>`).join("")}
  </div>`;
}

/* Что повторить: считаем по этому билету, какие блоки просели. */
function weakTopicsBlock(results){
  const by = {};
  for(const r of results){
    const t = r.q.topic || "Без темы";
    (by[t] = by[t] || {got:0, max:0}).got += r.pts;
    by[t].max += r.q.points;
  }
  const weak = Object.entries(by)
    .map(([t,v]) => ({t, pct: v.max ? Math.round(v.got/v.max*100) : 0, got:v.got, max:v.max}))
    .filter(x => x.pct < 75)
    .sort((a,b) => a.pct - b.pct);
  if(!weak.length){
    return `<div class="weak-box" style="border-left-color:var(--green);background:#F3FAF5">
      <h4>Слабых тем в этом билете нет</h4>
      <p class="ok">По каждому блоку набрано не меньше 75% баллов. Разбор ниже — чтобы закрепить.</p></div>`;
  }
  return `<div class="weak-box">
    <h4>Что стоит повторить</h4>
    <ul>${weak.map(x=>`<li><b>${esc(x.t)}</b> — ${x.got} из ${x.max} баллов (${x.pct}%)</li>`).join("")}</ul>
  </div>`;
}

/* Выйти из билета, не засчитывая его. */
function cancelTest(){
  if(!confirm("Выйти из билета? Результат не сохранится.")) return;
  clearCurrentTest();
  state.p2Saved = null;
  clearInterval(state.timerId);
  const t = $("timer"); if(t) t.style.display = "none";
  const wasDemo = state.test && state.test.demo;
  state.test = null;
  part1Result = null;
  part2Scores = {};
  part2AiScores = {};
  part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {};
  p2meta = null;
  if(wasDemo || !ownedSubjects.length){ backToShop(); return; }
  show("screen-home");
  renderHome();
}

function finishTest(auto){
  if(!state.test) return;
  if(state.test.finished && !state.test.demo){ show("screen-review"); return; }
  state.test.finished = true;
  clearInterval(state.timerId);
  $("timer").style.display="none";
  const off = $("timer-off"); if(off) off.style.display = "none";
  const answers = collectAnswers();
  state.test.answers = answers;      // нужны для восстановления разбора после перезагрузки
  let got=0, max=0;
  const results = state.test.questions.map(q=>{
    const r = grade(q, answers[q.id]);
    got += r.pts; max += q.points;
    return {q, user: answers[q.id], ...r};
  });

  /* Часть, к которой не притронулись, — это «не выполнена», а не «решено
     на ноль». Разница не косметическая: ноль тянет вниз средний балл и
     красит темы в слабые, хотя заданий ученик даже не открывал. Так
     бывает каждый раз, когда с экрана решения сразу уходят в часть 2:
     кнопка «Часть 2 →» молча проверяет пустую часть 1. */
  const touched = results.some(r => String(r.user || "").trim());
  state.test.p1skipped = !touched;
  /* Итог части 1 храним в самом билете — у тренировки part1Result нет,
     а «Мои работы» должны отличать решённую подборку от пустой. */
  if(touched) state.test.p1result = { got, max }; else delete state.test.p1result;

  if(state.test.demo){
    /* Пробный билет: ничего не сохраняем, статистику не трогаем. */
    part1Result = {got, max, demo:true};
    renderReview(results, got, max, auto);
    releaseTestScreen();          // ответы уже собраны, экран решения больше не нужен
    show("screen-review");
    saveCurrentTest();
    window.scrollTo(0,0);
    return;
  }

  if(touched){
    const stats = loadStats();
    const subj = state.test.subject;
    stats[subj] = stats[subj] || {};
    for(const r of results){
      const t = stats[subj][r.q.topic] = stats[subj][r.q.topic] || {pts:0,max:0,tasks:0,full:0};
      t.pts += r.pts; t.max += r.q.points; t.tasks += 1; if(r.verdict==="ok") t.full += 1;
    }
    /* Вариант засчитывается только после сохранения части 2 (savePart2).
       Здесь результат части 1 держим временно, в _variants ничего не пишем. */
    /* Исключение: часть 2 уже сохранена, а часть 1 ученик дорешал потом.
       Тогда запись варианта уже есть — дописываем в неё часть 1, и только
       сейчас вариант становится решённым. */
    const stash = p2Stash();
    const meta = p2meta || (stash && stash.meta);
    if(state.test.variant && meta && meta.savedSnapshot){
      const rec = (stats._variants || []).find(v => v && v.att === meta.attempt);
      if(rec && rec.p1 == null){
        rec.p1 = got; rec.p1max = max; rec.completed = true; rec.at = Date.now();
        store.set(VAR_COUNT_KEY, String(variantsDone() + 1));
      }
    }
    saveStats(stats);
  }
  renderReview(results, got, max, auto);
  releaseTestScreen();            // ответы уже собраны, экран решения больше не нужен
  show("screen-review");
  saveCurrentTest();
  window.scrollTo(0,0);
}

function renderReview(results, got, max, auto, silent){
  lastReview = { results, got, max, auto };
  const pct = max ? Math.round(got/max*100) : 0;
  const t = state.test;
  const isVar = t && t.variant;
  const isDemo = t && t.demo;
  if(isVar){ part1Result = {got, max, varNo: t.varNo, skipped: !!t.p1skipped}; }
  const nav = $("review-nav");
  if(nav){
    nav.innerHTML = isDemo
      ? `<button class="btn" type="button" onclick="goSec('price')">Купить тренажёр сегодня${priceNow() ? " за " + priceNowText() : ""}</button>
         <button class="btn secondary" type="button" onclick="backToShop()">На главную</button>`
      : (isVar && t.part2 && (t.part2.tasks.length || t.part2.reading)
        ? (t.p1skipped ? `<button class="btn" type="button" onclick="reopenPart1()">Решить часть 1</button>` : "") +
          `<button class="btn${t.p1skipped ? " secondary" : ""}" type="button" onclick="startPart2()">Перейти к части 2 →</button>
           <button class="btn secondary" type="button" onclick="goHome()">Закончить</button>`
        : t && t.p1skipped
        ? `<button class="btn" type="button" onclick="reopenPart1()">Решить эти задания</button>
           <button class="btn secondary" type="button" onclick="goHome()">В кабинет</button>`
        : `<button class="btn" type="button" onclick="goHome()">Новый билет</button>
           <button class="btn secondary" type="button" onclick="goHome()">В кабинет</button>
           <button class="btn secondary" type="button" onclick="showStats()">Статистика по темам</button>`);
  }
  /* Часть 1 пропущена: ноль показывать нельзя — его никто не набирал.
     Пишем честно и сразу предупреждаем, что в статистику это не пойдёт. */
  const skipped = !!(t && t.p1skipped && !isDemo);
  $("score-line").innerHTML = skipped
    ? ico3d("empty-stats", "result-ico", 72) + `<span>Часть 1 <b>не выполнена</b></span>`
    : ico3d(pct>=80 ? "result-high" : pct>=50 ? "result-mid" : "result-low", "result-ico", 72) + `<span>Результат: <b>${got} из ${max}</b> первичных баллов (${pct}%)</span>`;
  $("score-sub").textContent = skipped
    ? "Ни одного ответа не было, поэтому в статистику билет не попал — нулями она не портится. Задания и верные ответы ниже: можно разобрать их и вернуться к части 2."
    : (auto ? "Время вышло — билет завершён автоматически. " : "") +
      (pct>=80 ? "Отличный результат, так держать!" : pct>=50 ? "Хорошо. Разберите ошибки ниже — и слабые темы подтянутся." : "Не расстраивайтесь: разбор ниже покажет, что именно повторить.");
  const box = $("review");
  const demoCta = isDemo ? `
    <div class="demo-cta">
      <h3>${ico3d("demo-ticket","h-ico3",44)}Это был пробный билет</h3>
      <p>Так выглядит часть 1 полного варианта: ${results.length} заданий, автоматическая проверка, разбор и статистика по темам. В полном доступе на год за ${priceHtml(CATALOG && CATALOG.social)}:</p>
      <ul>
        <li>полные варианты из 25 заданий — 16 в части 1 и 9 в части 2, 58 первичных баллов;</li>
        <li>часть 2 с эталонами и критериями ФИПИ для самопроверки;</li>
        <li>1021 задание: тренажёр не повторяет задание, пока не покажет остальные;</li>
        <li>тренировка по блокам кодификатора, диаграммы, графики спроса и предложения;</li>
        <li>статистика по темам и подсказка, что повторить.</li>
      </ul>
      <div class="nav-links" style="margin:0">
        <button class="btn" type="button" onclick="goSec('price')">Купить тренажёр сегодня${priceNow() ? " за " + priceNowText() : ""}</button>
        <button class="btn secondary" type="button" onclick="goSec('login')">У меня есть код</button>
      </div>
    </div>` : "";
  box.innerHTML = demoCta + topicSummary(results) + weakTopicsBlock(results) +
    `<button class="exp-all" type="button" onclick="toggleAllExplains(this)">Раскрыть все пояснения</button>`;
  const showLine = isVar || isDemo;
  results.forEach((r,i)=>{
    const v = r.verdict==="ok" ? `<span class="verdict ok">${ico3d("verdict-ok","v-ico",22)}Верно · +${r.pts}</span>`
          : r.verdict==="part" ? `<span class="verdict part">${ico3d("verdict-part","v-ico",22)}Частично · +${r.pts} из ${r.q.points}</span>`
          : `<span class="verdict bad">${ico3d("verdict-bad","v-ico",22)}Неверно · 0 из ${r.q.points}</span>`;
    const userShown = userAnswerHtml(r.q, r.user, r.verdict);
    const num = showLine ? (r.q.line || i+1) : i+1;
    const d = document.createElement("div");
    d.className = "task";
    d.innerHTML = `
      <div class="task-head"><span class="task-num" aria-label="Задание ${num}">${num}</span><span class="task-topic">${esc(r.q.topic)}</span>${v}</div>
      ${taskBody(r.q, t.subject)}
      <div class="review-answers">
        Ваш ответ: ${userShown}<br>
        Правильный ответ: <span class="correct">${correctAnswerHtml(r.q)}</span>
        ${answerNote(r.q, r.user, r.verdict)}
      </div>
      ${r.q.explain ? `<details class="exp-fold"><summary><span class="fold-show">Показать пояснение</span><span class="fold-hide">Скрыть пояснение</span></summary>
        <div class="exp-body">${r.q.explain}</div></details>` : ""}`;
    box.appendChild(d);
  });
  if(!silent) announce(`Результат: ${got} из ${max} первичных баллов`);
}
/* Пересобрать разбор части 1 после того, как его DOM был очищен ради памяти. */
function ensureReviewBuilt(){
  const box = $("review");
  if(!box || box.childElementCount || !lastReview) return;
  renderReview(lastReview.results, lastReview.got, lastReview.max, lastReview.auto, true);
}

/* Кнопка «Раскрыть все пояснения» на экране разбора части 1 */
function toggleAllExplains(btn){
  const all = [...document.querySelectorAll("#review details.exp-fold")];
  if(!all.length) return;
  const open = all.some(d => !d.open);
  all.forEach(d => { d.open = open; });
  btn.textContent = open ? "Скрыть все пояснения" : "Раскрыть все пояснения";
  btn.setAttribute("aria-expanded", open ? "true" : "false");
}

/* ============================================================
   ЧАСТЬ 2 — задания с развёрнутым ответом (17–25).
   Машина такие ответы не проверяет: ученик пишет ответ, открывает
   эталон и критерии ФИПИ и сам выставляет себе балл. Тот же экран
   используется режимом «Графики» (только задания 21).
   ============================================================ */
let part2Scores = {};     // ключ задания -> ТОЛЬКО ручная самооценка ученика
let part2AiScores = {};   // ключ задания -> ТОЛЬКО балл виртуального учителя (приходит с сервера)
/* Текст, К КОТОРОМУ относится оценка учителя, и сырой ответ сервера.
   Без первого интерфейс не отличал оценку прежнего текста от текущего:
   ученик правил ответ во время проверки, приходил балл за старый текст и
   молча вставал рядом с новым. Второе нужно, чтобы восстановить разбор
   после перезагрузки, не тратя проверку заново. */
let part2AiAnswer = {};
let part2AiRaw = {};
/* Задания, где ученик не согласился с виртуальным учителем и поставил
   балл сам. Его балл и идёт в итог; балл модели остаётся рядом — для
   разбора, но в сумму не входит. Спорить с учеником машина не должна. */
let part2AiOff = {};
/* Каждая подборка части 2 — отдельная попытка. Ответ сервера, пришедший
   с опозданием, применяется только если попытка та же: иначе балл мог
   попасть в другую подборку, где встретился тот же ключ задания. */
function newAttemptId(){ return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8); }
/* Оценка устарела: она получена для другого текста, чем сейчас в поле. */
function aiScoreStale(key){
  if(part2AiScores[key] == null) return false;
  const area = $("p2-ans-" + key);
  if(!area) return false;
  return (area.value || "").trim() !== (part2AiAnswer[key] || "");
}
/* Балл задания для итога части 2: оценка виртуального учителя, если проверка
   уже была; иначе ручная самооценка; иначе null. Самооценка никогда
   не перекрывает оценку виртуального учителя. */
function effectivePart2Score(key){
  /* Ученик не согласился с виртуальным учителем — считается его
     собственный балл, и только он. Балл модели сохранён в part2AiScores
     для заявки на разбор, но в сумму не идёт. */
  if(part2AiOff[key]) return part2Scores[key] != null ? part2Scores[key] : null;
  if(part2AiScores[key] != null) return part2AiScores[key];
  if(part2Scores[key] != null) return part2Scores[key];
  return null;
}
let part1Result = null;   // { got, max, varNo } после проверки части 1
let p2meta = null;        // { kind:"variant"|"graphs", items:[{key,points,n}], max, label, saved, varNo }

/* Кнопка «Часть 2 →» на экране решения: часть 2 открывается только
   после проверки части 1, поэтому сначала проверяем. */
function goToPart2(){
  const t = state.test;
  if(!t || !t.variant) return;
  if(!t.finished){
    if(!confirm("Часть 2 открывается после проверки части 1. Завершить часть 1 и проверить сейчас?")) return;
    finishTest(false);
  }
  startPart2();
}

/* ---------- вернуться к пустой части 1 ----------
   Ученик ушёл в часть 2, не решив часть 1, — кнопка «Часть 2 →» при этом
   закрывала часть 1 насовсем: вернуться можно было только в разбор, а не
   к заполнению. Теперь пустую часть 1 можно открыть заново в том же билете.
   Часть 2 при этом не теряется: её тексты, оценки и сохранённый итог
   откладываются в сторону и возвращаются на место, когда ученик снова
   откроет часть 2. Открыть заново можно только пустую часть: решённая
   уже в статистике, и вторая её проверка задвоила бы баллы. */
function reopenPart1(){
  const t = state.test;
  if(!t || !t.p1skipped || t.demo) return;
  saveCurrentTest();                         // свежие тексты части 2 — в снимок
  const d = loadCurrentTest();
  p2StashSet((d && d.id === state.workId && d.p2) ? d.p2 : p2Stash());
  t.finished = false;
  delete t.p1skipped;
  delete t.p1result;
  part1Result = null;
  releaseAllScreens();                       // заодно t.p2built = false
  renderTest();
  applyAnswers(t.answers || {});
  startTimer(0);
  show("screen-test");
  saveCurrentTest();
  window.scrollTo(0,0);
  announce("Часть 1 открыта. Ответы части 2 сохранены и вернутся, когда вы к ней перейдёте.");
}

function startPart2(){
  const t = state.test;
  if(!t || !t.variant || !t.part2) return;
  if(!t.finished){ goToPart2(); return; }
  if(!t.p2built){
    buildPart2(t); t.p2built = true;
    /* Часть 2 уже была начата, пока решалась часть 1, — возвращаем её
       целиком: тексты, оценки, разборы, сохранённый итог. */
    const stash = p2Stash();
    if(stash){ restorePart2State(stash); state.p2Saved = null; }
  }
  releaseReviewScreen();          // разбор части 1 соберём заново, если ученик вернётся
  show("screen-part2");
  saveCurrentTest();
  window.scrollTo(0,0);
  announce("Часть 2 открыта");
}

/* Графа «Оценка виртуального учителя» в билете: только для чтения,
   значение приходит с сервера. До первой проверки — «— из N». */
function p2GradeHtml(score, max, stale, own){
  if(own && own.off){
    return `Засчитан ваш балл: <b>${own.mine != null ? own.mine : "—"} из ${max}</b>` +
           (score != null ? ` <span class="ai-stale">· виртуальный учитель ставил ${score}</span>` : "");
  }
  return `Оценка виртуального учителя: <b>${score != null ? score : "—"} из ${max}</b>` +
         (stale ? ` <span class="ai-stale">— за прежний текст ответа</span>` : "");
}
/* Состояние кнопки проверки собирается в одном месте, а не расставляется
   по ходу дела: иначе поздний ответ сервера успевал заблокировать кнопку
   уже для другого текста. */
function refreshAiButton(key){
  const btn = $("ai-btn-" + key);
  if(!btn) return;
  if(btn.dataset.busy) return;                      // проверка идёт — не трогаем
  const has = part2AiScores[key] != null;
  const stale = aiScoreStale(key);
  btn.classList.toggle("done", has && !stale);
  if(has && !stale){
    btn.textContent = "✓ Проверено";
    btn.disabled = true;
    delete btn.dataset.recheck;
  }else{
    btn.textContent = has ? "Проверить заново" : "Проверить у виртуального учителя";
    btn.disabled = aiLeft() <= 0;
    if(has) btn.dataset.recheck = "1"; else delete btn.dataset.recheck;
  }
}
/* Перерисовать графу с баллом с учётом того, устарела ли оценка. */
function refreshAiGrade(key){
  const el = $("grade-" + key);
  if(!el || !p2meta) return;
  const it = p2meta.items.find(x => x.key === key);
  if(!it) return;
  el.innerHTML = p2GradeHtml(part2AiScores[key], it.points, aiScoreStale(key),
                             { off: !!part2AiOff[key], mine: part2Scores[key] });
}

/* Разметка одного задания части 2 */
function p2TaskHtml(task, key, num, tag){
  const k = esc(key);
  const maxLen = aiMaxLength(task.n);
  const crit = (task.criteria||[]).map(c=>`<li style="margin-bottom:6px">${c}</li>`).join("");
  return `
    <div class="task" id="p2-${k}">
      <div class="task-head">
        <span class="task-num" aria-label="Задание ${num}">${num}</span>
        <span class="task-topic">${esc(tag || task.label || "")}</span>
        <span class="task-topic">${task.points} ${plural(task.points,"балл","балла","баллов")}</span>
      </div>
      <div class="task-text">${task.text}</div>
      ${task.graph ? buildSupplyDemand(task.graph) : ""}
      <label class="answer-label" for="p2-ans-${k}">${ico3d("p2-write","lbl-ico",28)}Ваш ответ:</label>
      <textarea class="p2-area" id="p2-ans-${k}" rows="6" placeholder="Напишите ответ своими словами — по пунктам, как в бланке"
        ${maxLen ? `maxlength="${maxLen}" data-max="${maxLen}" data-n="${Number(task.n)}" data-key="${k}" aria-describedby="p2-cnt-${k}"` : ""} oninput="p2Touched('${k}')"></textarea>
      ${maxLen ? `<div class="p2-counter" id="p2-cnt-${k}">0 / ${maxLen} символов</div>
      <div class="p2-limit-msg" id="p2-lim-${k}" role="alert"></div>` : ""}
      <div class="p2-status" id="p2-st-${k}" role="status" aria-live="polite"></div>
      <div style="margin-top:10px">
        <button class="btn secondary" type="button" id="crit-btn-${k}" aria-expanded="false" aria-controls="crit-${k}" onclick="toggleCriteria('${k}')">${ico3d("p2-criteria","btn-ico",24)}Показать эталон и критерии ФИПИ</button>
      </div>
      <div class="explain hidden" id="crit-${k}">
        <b>Содержание верного ответа</b> (допускаются иные формулировки, не искажающие смысл):
        <ul style="margin:8px 0 8px 18px">${crit}</ul>
        <b>Оценивание:</b> ${task.scale || ""}
        <div class="p2-score" id="score-${k}" role="group" aria-label="Моя самооценка за задание ${num} (необязательно)">
          <span>Моя самооценка (необязательно):</span>
          ${Array.from({length:task.points+1},(_,i)=>`<button type="button" class="sc-btn" aria-pressed="false" onclick="setScore('${k}',${i},${task.points})">${i}</button>`).join("")}
        </div>
      </div>
      ${ai.enabled ? `<div class="p2-final-grade" id="grade-${k}" role="status" aria-live="polite">${p2GradeHtml(part2AiScores[key], task.points)}</div>` : ""}
      ${ai.enabled ? `<div class="ai-box" id="ai-box-${k}">
        <button class="btn ai-btn" type="button" id="ai-btn-${k}" onclick="runAiCheck('${k}')">Проверить у виртуального учителя</button>
        <span class="ai-left" id="ai-left-${k}"></span>
        <div class="ai-result" id="ai-res-${k}" role="status" aria-live="polite"></div>
      </div>` : ""}
    </div>`;
}
/* ---------- жёсткие лимиты длины ответа части 2 (ТЗ 16.09.2026) ----------
   Те же числа, что в ai-limits.js на сервере (совпадение проверяет
   scripts/test-ai-limits.js). Лимит действует и через maxlength, и в JS:
   превышение не обрезается молча, а блокируется с понятным сообщением.
   Сервер перепроверяет длину сам — интерфейсу он не доверяет. */
const AI_ANSWER_MAX_LENGTH = {
  17: 1500, 18: 1200, 19: 1200, 20: 1200,
  21: 800, 22: 1200, 23: 1500, 24: 2500, 25: 3000
};
function aiMaxLength(n){ return AI_ANSWER_MAX_LENGTH[Number(n)] || 0; }
function aiTooLongText(n, max){
  return `Ответ слишком длинный. Для задания №${n} разрешено максимум ${max} символов. Сократите ответ и отправьте повторно. Проверка не списана.`;
}
function p2Limit(area){ return area && area.dataset && Number(area.dataset.max) || 0; }
function p2ShowLimitMsg(area, on){
  const msg = $("p2-lim-" + area.dataset.key);
  if(msg) msg.textContent = on ? aiTooLongText(area.dataset.n, p2Limit(area)) : "";
}
function p2UpdateCounter(area){
  const max = p2Limit(area);
  const cnt = $("p2-cnt-" + area.dataset.key);
  if(!max || !cnt) return;
  const len = area.value.length;
  cnt.textContent = `${len} / ${max} символов`;
  cnt.classList.toggle("full", len >= max);
}
/* Сколько символов будет в поле, если заменить выделение вставкой text. */
function p2LengthAfter(area, text){
  const sel = Math.max(0, (area.selectionEnd || 0) - (area.selectionStart || 0));
  return area.value.length - sel + String(text || "").replace(/\r\n?/g, "\n").length;
}
let p2DragSource = null;
function p2GuardInsert(e){
  const area = e.target;
  if(!area || !area.classList || !area.classList.contains("p2-area")) return;
  const max = p2Limit(area);
  if(!max) return;
  let after = null;
  if(e.type === "paste"){
    after = p2LengthAfter(area, (e.clipboardData || window.clipboardData)?.getData("text") || "");
  } else if(e.type === "drop"){
    const text = e.dataTransfer ? e.dataTransfer.getData("text") : "";
    // перетаскивание внутри того же поля длину не меняет
    after = (p2DragSource === area) ? area.value.length : area.value.length + text.replace(/\r\n?/g, "\n").length;
  } else if(e.type === "beforeinput"){
    const t = e.inputType || "";
    if(t === "insertFromPaste" || t === "insertFromDrop" || !t.startsWith("insert")) return;
    after = p2LengthAfter(area, e.data != null ? e.data : "\n");
  }
  if(after != null && after > max){
    e.preventDefault();
    p2ShowLimitMsg(area, true);
  }
}
document.addEventListener("paste", p2GuardInsert, true);
document.addEventListener("drop", p2GuardInsert, true);
document.addEventListener("beforeinput", p2GuardInsert, true);
document.addEventListener("dragstart", e => { p2DragSource = e.target; }, true);
document.addEventListener("dragend", () => { p2DragSource = null; }, true);

/* F-05 (ТЗ 19.09.2026): понятный статус каждого ответа части 2.
   Приоритет — как у баллов: оценка виртуального учителя главнее самооценки. */
function p2Status(key){
  const el = $("p2-st-" + key);
  if(!el) return;
  const area = $("p2-ans-" + key);
  let cls = "", txt = "";

  /* Проверка преподавателя старше всех: она платная и окончательная.
     Без этого после разбора на 2 из 3 рядом висело «Черновик — ответ
     ещё не оценён», и ученик не понимал, кому верить. */
  const w = (p2meta && p2meta.kind === "variant") ? tutorWorkForCurrent() : null;
  if(w && w.status === "done"){
    const it = (w.items || []).filter(i => i.taskId === key)[0];
    if(it && it.score != null){
      el.className = "p2-status teacher";
      el.textContent = "Проверено преподавателем: " + it.score +
                       (it.maxScore == null ? "" : " из " + it.maxScore);
      return;
    }
  }

  if(part2AiOff[key]){
    el.className = "p2-status self";
    el.textContent = part2Scores[key] != null
      ? "Оценено вами: не согласны с виртуальным учителем"
      : "Поставьте балл сами — вы не согласились с виртуальным учителем";
    return;
  }

  if(part2AiScores[key] != null && aiScoreStale(key)){
    cls = "draft"; txt = "Ответ изменён после проверки — оценка относится к прежнему тексту";
  }
  else if(part2AiScores[key] != null){ cls = "ai"; txt = "Проверено виртуальным учителем"; }
  else if(part2Scores[key] != null){ cls = "self"; txt = "Оценено самостоятельно"; }
  else if(area && area.value.trim()){ cls = "draft"; txt = "Черновик — ответ ещё не оценён"; }
  el.className = "p2-status" + (cls ? " " + cls : "");
  el.textContent = txt;
}
function p2Touched(key){
  p2Status(key);
  const area = $("p2-ans-" + key);
  /* Жалоба «напишите развёрнутый ответ» относилась к прежнему пустому
     полю и висела после того, как человек уже всё написал. Убираем её,
     как только текст изменился: сообщение об ошибке должно описывать
     то, что на экране сейчас. */
  const box = $("ai-res-" + key);
  if(box && box.classList.contains("bad") && area && area.value.trim().length >= 30){
    box.textContent = ""; box.className = "ai-result";
  }
  /* Кнопка отправки преподавателю оживает, только когда заполнены все
     девять заданий, — значит её состояние зависит от любого из них. */
  refreshTutorPanel();
  /* Ответ изменили — кнопка и графа с баллом пересчитываются сами:
     оценка прежнего текста перестаёт выглядеть оценкой текущего. */
  refreshAiButton(key);
  refreshAiGrade(key);
  updatePart2Total();
  scheduleSaveCurrent();
  const max = p2Limit(area);
  if(!max) return;
  /* Страховка для браузеров, где вставка обошла проверку выше:
     не обрезаем текст, а возвращаем поле к последнему допустимому
     состоянию и объясняем, почему. */
  if(area.value.length > max){
    const prev = area.dataset.prev || "";
    area.value = prev.length <= max ? prev : "";
    p2ShowLimitMsg(area, true);
  } else {
    area.dataset.prev = area.value;
    if(area.value.length < max) p2ShowLimitMsg(area, false);
  }
  p2UpdateCounter(area);
}

function buildPart2(t){
  const rd = t.part2.reading;
  const items = [];
  let html = "";
  if(rd){
    html += `<div class="source-text">
      <div class="source-head">Прочитайте текст и выполните задания 17–20${rd.title ? " · «" + esc(rd.title) + "»" : ""}</div>
      ${(rd.body||[]).map(p=>`<p>${p}</p>`).join("")}
      ${rd.source ? `<div class="source-note">${rd.source}</div>` : ""}
    </div>`;
    for(const task of rd.tasks){
      const key = task.id || (rd.id + "-" + task.n);
      items.push({ key, points: task.points, n: task.n });
      html += p2TaskHtml(task, key, task.n, task.label);
    }
  }
  for(const task of t.part2.tasks){
    const key = task.id;
    items.push({ key, points: task.points, n: task.n });
    html += p2TaskHtml(task, key, task.n, task.label);
  }
  /* Блок отправки преподавателю — один на весь билет, в самом конце:
     платят за билет целиком, и кнопка должна стоять там, где ученик
     заканчивает работу, а не под каждым заданием. */
  html += `<div id="tutor-panel"></div>`;
  $("part2-tasks").innerHTML = html;
  part2Scores = {};
  part2AiScores = {};
  part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {};
  p2meta = { kind:"variant", items, max: items.reduce((s,i)=>s+i.points,0),
             label:"Итог за часть 2", saved:false, savedSnapshot:null,
             attempt: newAttemptId(), varNo: t.varNo };
  refreshTutorPanel();
  syncTutor(true);
  const subjName = (BANK[t.subject] && BANK[t.subject].name) || "Обществознание";
  $("part2-title").textContent = subjName + " · вариант №" + t.varNo + " · часть 2 из 2";
  $("part2-intro").innerHTML = part2IntroHtml() +
    (!part1Result ? ""
      : part1Result.skipped
        ? `<br>Часть 1 этого билета не выполнена — её баллы пока не входят в итог. <button type="button" class="lnk-btn" onclick="reopenPart1()">Решить часть 1</button>`
        : `<br>Часть 1 уже проверена: ${part1Result.got} из ${part1Result.max} баллов.`);
  refreshAiLabels();
  $("p2-back").style.display = "";
  const save = $("p2-save"); save.disabled = false; save.textContent = "Сохранить результат";
  $("p2-saved").style.display = "none";
  const allBtn = $("p2-all"); allBtn.textContent = "Раскрыть все пояснения"; allBtn.setAttribute("aria-expanded","false");
  updatePart2Total();
}

/* Режим «Графики»: подборка заданий 21 на том же экране */
function startGraphs(){
  const want = parseInt($("qcount")?.value || "5", 10) || 5;
  const all = graphPool();
  if(!all.length){ alert("В банке нет заданий с графиками."); return; }
  let seenNow = (loadSeen()[state.subject]) || {};
  if(!all.some(q => !seenNow[q._uid])){
    const s = loadSeen(); const subj = s[state.subject] || {};
    for(const q of all) delete subj[q._uid];
    s[state.subject] = subj; saveSeen(s); seenNow = subj;
  }
  const fresh = shuffle(all.filter(q => !seenNow[q._uid]));
  const rest  = shuffle(all.filter(q => seenNow[q._uid]));
  const pool = [...fresh, ...rest].slice(0, want);
  markSeen(pool);
  clearCurrentTest();
  clearInterval(state.timerId);
  $("timer").style.display = "none";
  state.test = null; part1Result = null; part2Scores = {}; part2AiScores = {}; part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {};
  const items = [];
  $("part2-tasks").innerHTML = pool.map((task,i)=>{
    const key = task.id || ("G-"+i);
    items.push({ key, points: task.points, n: task.n });
    return p2TaskHtml(task, key, i+1, "График спроса и предложения");
  }).join("");
  p2meta = { kind:"graphs", items, max: items.reduce((s,i)=>s+i.points,0),
             label:"Итог по графикам", saved:false, savedSnapshot:null,
             attempt: newAttemptId() };
  $("part2-title").textContent = "Графики спроса и предложения · " + pool.length + " " + plural(pool.length,"задание","задания","заданий");
  $("part2-intro").innerHTML = "Задание 21 ЕГЭ: опишите изменение равновесной цены, назовите фактор и объясните его влияние. " + part2IntroHtml();
  rememberP2Screen("Графики спроса и предложения");
  refreshAiLabels();
  $("p2-back").style.display = "none";
  const save = $("p2-save"); save.disabled = false; save.textContent = "Сохранить результат";
  $("p2-saved").style.display = "none";
  const allBtn = $("p2-all"); allBtn.textContent = "Раскрыть все пояснения"; allBtn.setAttribute("aria-expanded","false");
  updatePart2Total();
  show("screen-part2");
  window.scrollTo(0,0);
}

/* ============================================================
   ШПАРГАЛКИ (этап 3)
   Контент — data/cheatsheets.json (единый источник для кабинета и
   будущих SEO-страниц), отдаётся маршрутом /api/cheatsheets.
   Чтение шпаргалок не меняет статистику, seen, p2num и баллы.
   ============================================================ */
let CHEATS = null;          // { blocks, algorithmsBlock, topicToBlock, cards }
let cheatsLoading = null;   // промис текущей загрузки
const cheatsView = { block: null, focus: null, open: new Set() };

function loadCheats(){
  if(CHEATS) return Promise.resolve(true);
  if(cheatsLoading) return cheatsLoading;
  cheatsLoading = fetch("/api/cheatsheets")
    .then(r => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
    .then(d => {
      if(!d || !Array.isArray(d.cards)) throw new Error("Неверный формат шпаргалок");
      CHEATS = d; return true;
    })
    .catch(e => { console.warn("Шпаргалки не загрузились:", e.message); return false; })
    .finally(() => { cheatsLoading = null; });
  return cheatsLoading;
}
function cheatsCards(block){ return CHEATS ? CHEATS.cards.filter(c => c.block === block) : []; }

/* Куда ведёт «Повторить» для блока статистики: блок шпаргалок и, при
   необходимости, конкретная карточка (например, «Познание» живёт в блоке
   «Человек и общество»). Если карточек нет — null, кнопку не показываем. */
function cheatsTarget(topic){
  if(!CHEATS) return null;
  const map = (CHEATS.topicToBlock || {})[topic];
  const block = map ? map.block : topic;
  if(!cheatsCards(block).length) return null;
  return { block, card: map ? map.card : null };
}
function repeatTopic(i){
  const topic = typeof i === "number" ? weakShown[i] : i;
  const t = cheatsTarget(topic);
  if(!t) return;
  openCheats(t.block, t.card);
}

async function openCheats(block, focusId){
  show("screen-cheats");
  window.scrollTo(0,0);
  if(!CHEATS){
    $("cheats-list").innerHTML = `<p class="muted">Загружаем шпаргалки…</p>`;
    const ok = await loadCheats();
    if(!ok){
      $("cheats-list").innerHTML = `<p class="muted">Не удалось загрузить шпаргалки. Проверьте интернет и попробуйте ещё раз.</p>
        <button class="btn secondary" type="button" onclick="openCheats()">Повторить загрузку</button>`;
      return;
    }
  }
  if(block && !cheatsCards(block).length) block = null;
  cheatsView.block = block || cheatsView.block || CHEATS.blocks[0];
  cheatsView.focus = focusId || null;
  cheatsView.open = new Set(focusId ? [focusId] : []);
  renderCheats();
  if(focusId){
    const el = $("cs-" + focusId);
    if(el && el.scrollIntoView) el.scrollIntoView({ behavior:"smooth", block:"start" });
  }
  announce(`Шпаргалки: ${cheatsView.block}`);
}
function pickCheatsBlock(i){
  const all = CHEATS.blocks.concat([CHEATS.algorithmsBlock]);
  cheatsView.block = all[i];
  cheatsView.focus = null;
  cheatsView.open = new Set();
  renderCheats();
}
function pickCheatsAlg(id){
  cheatsView.block = CHEATS.algorithmsBlock;
  cheatsView.focus = id;
  cheatsView.open = new Set([id]);
  renderCheats();
  const el = $("cs-" + id);
  if(el && el.scrollIntoView) el.scrollIntoView({ behavior:"smooth", block:"start" });
}
function toggleCheat(id){
  if(cheatsView.open.has(id)) cheatsView.open.delete(id); else cheatsView.open.add(id);
  const el = $("cs-" + id);
  if(el){
    const on = cheatsView.open.has(id);
    el.classList.toggle("open", on);
    const h = el.querySelector(".cs-head"); if(h) h.setAttribute("aria-expanded", String(on));
  }
}
function cheatTrainLabel(c){
  if(c.train && c.train.type === "number") return `Потренировать №${c.train.value} — 10 заданий`;
  return "Проверить себя — 10 заданий по теме";
}
function cheatHtml(c){
  const open = cheatsView.open.has(c.id);
  const ege = c.ege || {};
  const nums = (ege.numbers || []).length ? `Задания ${ege.numbers.join(", ")}. ` : "";
  return `<article class="cs${open ? " open" : ""}${cheatsView.focus === c.id ? " focus" : ""}" id="cs-${esc(c.id)}">
    <button type="button" class="cs-head" aria-expanded="${open}" aria-controls="csb-${esc(c.id)}" onclick="toggleCheat('${esc(c.id)}')">
      <span>${esc(c.title)}</span><span class="arr" aria-hidden="true">›</span></button>
    <div class="cs-body" id="csb-${esc(c.id)}">
      <ul>${(c.points || []).map(p => `<li>${esc(p)}</li>`).join("")}</ul>
      ${(c.dontConfuse || []).length ? `<div class="cs-box dc"><b>Не путай</b>${c.dontConfuse.map(t => `<p>${esc(t)}</p>`).join("")}</div>` : ""}
      ${c.example ? `<div class="cs-box ex"><b>Мини-пример</b><p>${esc(c.example)}</p></div>` : ""}
      <div class="cs-box ege"><b>На ЕГЭ</b><p>${esc(nums + (ege.note || ""))}</p></div>
      ${c.source || c.updatedAt ? `<p class="cs-meta">${c.source ? "Основание: " + esc(c.source) + ". " : ""}${c.updatedAt ? "Актуально на " + esc(formatDateRu(c.updatedAt)) + "." : ""}</p>` : ""}
      ${c.train ? `<button class="btn" type="button" onclick="cheatTrain('${esc(c.id)}')">${esc(cheatTrainLabel(c))}</button>` : ""}
    </div></article>`;
}
function formatDateRu(iso){
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso || "");
}
/* 3D-иконки блоков шпаргалок и алгоритмов части 2 */
const CHEAT_ICONS = {
  "Человек и общество":"block-person", "Духовная культура":"block-culture", "Экономика":"block-economy",
  "Социальные отношения":"block-social", "Политика":"block-politics", "Право":"block-law"
};
function ico3d(name, cls, size){
  return name ? `<img class="${cls}" src="/img/3d/${name}.webp" width="${size}" height="${size}" alt="" aria-hidden="true">` : "";
}
function renderCheats(){
  if(!CHEATS) return;
  const cur = cheatsView.block;
  const isAlg = cur === CHEATS.algorithmsBlock;
  $("cheats-blocks").innerHTML = CHEATS.blocks.map((b, i) => {
    const n = cheatsCards(b).length;
    return `<button type="button" class="chip${b === cur ? " on" : ""}" aria-pressed="${b === cur}" ${n ? "" : "disabled"}
      onclick="pickCheatsBlock(${i})">${ico3d(CHEAT_ICONS[b],"chip-ico",28)}${esc(b)}<i>${n}</i></button>`;
  }).join("");
  $("cheats-algs").innerHTML = cheatsCards(CHEATS.algorithmsBlock).map(c => {
    const on = isAlg && cheatsView.open.has(c.id);
    const n = c.train && c.train.type === "number" ? c.train.value : "";
    return `<button type="button" class="chip num${on ? " on" : ""}" aria-pressed="${on}" onclick="pickCheatsAlg('${esc(c.id)}')" aria-label="${esc(c.title)}">${n ? ico3d("alg-"+n,"chip-ico",28) : ""}№${n}</button>`;
  }).join("");
  const cards = cheatsCards(cur);
  $("cheats-title").innerHTML = ico3d(isAlg ? "alg-25" : CHEAT_ICONS[cur], "title-ico", 56) + esc(isAlg ? "Шпаргалки · алгоритмы части 2" : `Шпаргалки · ${cur}`);
  const trainTopicName = !isAlg ? cheatsTopicFor(cur) : null;
  $("cheats-list").innerHTML =
    `<p class="muted" style="margin:14px 0 4px">${cards.length} ${plural(cards.length,"карточка","карточки","карточек")} · нажмите на заголовок, чтобы открыть</p>` +
    cards.map(cheatHtml).join("") +
    (trainTopicName ? `<div class="cs-foot"><button class="btn" type="button" onclick="cheatTrainTopic('${esc(trainTopicName)}')">Проверить себя — 10 заданий по теме «${esc(trainTopicName)}»</button></div>` : "");
}
/* Тема тренировки для блока шпаргалок совпадает с названием блока банка. */
function cheatsTopicFor(block){ return (LINE_BANK[state.subject] || []).some(q => q.topic === block) ? block : null; }

/* «Проверить себя»: существующий режим «По блокам», одна тема, 10 заданий —
   отдельной системы тренировок нет. Для алгоритмов — «Часть 2 по номеру». */
function cheatTrain(id){
  const c = CHEATS && CHEATS.cards.find(x => x.id === id);
  if(!c || !c.train) return;
  if(c.train.type === "number"){
    goHome();
    state.mode = "part2num"; state.trainCount = null;
    state.part2Number = Number(c.train.value);
    applyFormatDefaults(); renderModes(); renderPane();
    startPart2NumberFromHome();
    return;
  }
  cheatTrainTopic(c.train.value);
}
function cheatTrainTopic(topic){
  goHome();
  trainTopic(topic);
  startFromCabinet();
}

/* ============================================================
   РЕЖИМ «ЧАСТЬ 2 ПО НОМЕРУ» (17–25)
   Подборки до 10 ранее не показанных заданий одного номера. История
   ведётся отдельно по каждому номеру и не смешивается с seen полного
   варианта. Когда пул номера исчерпан, повторы не начинаются сами:
   новый круг — только по явному действию ученика и только для этого номера.
   ============================================================ */
const P2NUM_ABOUT = {
  17: "Ответы на три вопроса по тексту: информация берётся из самого текста.",
  18: "Признаки понятия из обществоведческих знаний и объяснение связи, названной в задании.",
  19: "Три развёрнутых примера, иллюстрирующих положения текста.",
  20: "Три аргумента — распространённые предложения, подтверждающие суждение.",
  21: "Изменение равновесной цены, фактор сдвига кривой с объяснением и прогноз при новом условии.",
  22: "Задача: ответы на четыре вопроса с опорой на условие и обществоведческие знания.",
  23: "Три подтверждения с опорой на конкретные положения Конституции РФ.",
  24: "Сложный план: не менее трёх пунктов, раскрывающих тему, каждый детализирован в подпунктах.",
  25: "Обоснование, ответ на вопрос и примеры к каждой названной позиции."
};

function loadP2Num(){ try{ return JSON.parse(store.get(P2NUM_KEY)) || {} }catch(e){ return {} } }
function saveP2Num(o){ store.set(P2NUM_KEY, JSON.stringify(o)); pushProgress(); }
function p2numHistory(n){
  const all = loadP2Num();
  const list = (all[state.subject] && all[state.subject][String(n)]) || [];
  return new Set(Array.isArray(list) ? list : []);
}
function p2numRemember(n, keys){
  const all = loadP2Num();
  const subj = all[state.subject] = all[state.subject] || {};
  const set = new Set(Array.isArray(subj[String(n)]) ? subj[String(n)] : []);
  for(const k of keys) set.add(k);
  subj[String(n)] = [...set];
  saveP2Num(all);
  const num = Number(n);
  rememberShown(state.subject, keys.map(k => num >= 17 && num <= 20 ? readingTaskUid(state.subject, k, num) : "P:" + state.subject + ":" + k));
}
/* Сброс истории только выбранного номера: другие номера и seen полного варианта не трогаем. */
function p2numForget(n){
  const all = loadP2Num();
  if(all[state.subject]) delete all[state.subject][String(n)];
  saveP2Num(all);
}

/* Пул номера. Элемент: { key, task, reading }.
   17–20 — по одному заданию нужного номера из каждого текста, ключ — id текста
   (один и тот же текст не повторяется для этого номера до исчерпания);
   21–25 — задания части 2 с этим номером, ключ — id задания. */
function p2numPool(n){
  n = Number(n);
  if(n >= 17 && n <= 20){
    return (READING[state.subject] || [])
      .map(r => ({ key: r.id, reading: r, task: (r.tasks || []).find(t => Number(t.n) === n) }))
      .filter(x => x.key && x.task);
  }
  return (PART2[state.subject] || [])
    .filter(q => Number(q.n) === n && q.id)
    .map(q => ({ key: q.id, task: q, reading: null }));
}
/* Сколько показано и сколько ещё не показано — по актуальному банку
   (id заданий, убранных из банка, в счёт не идут). */
function p2numProgress(n){
  const pool = p2numPool(n);
  const hist = p2numHistory(n);
  const done = pool.filter(x => hist.has(x.key)).length;
  return { total: pool.length, done, left: pool.length - done };
}
function p2numNextSize(n){ return Math.min(P2NUM_BATCH, p2numProgress(n).left); }
function p2numStartLabel(n){
  const pr = p2numProgress(n);
  if(!pr.total) return "Заданий этого номера пока нет";
  if(!pr.left) return `Начать новый круг №${n}`;
  const k = Math.min(P2NUM_BATCH, pr.left);
  return pr.done === 0 ? `Начать: ${k} ${plural(k,"задание","задания","заданий")} №${n}`
                       : `Ещё ${k} ${plural(k,"задание","задания","заданий")} №${n}`;
}
function p2numProgressText(n){
  const pr = p2numProgress(n);
  return pr.left ? `Показано: ${pr.done} из ${pr.total} · Осталось новых: ${pr.left}`
                 : `Показано: ${pr.total} из ${pr.total} · все задания этого номера уже были показаны`;
}

/* Настройки режима на главной: чипы 17–25 и счётчики выбранного номера. */
function renderPart2NumPane(){
  const chips = $("p2num-chips");
  const box = $("setup-fixed");
  const tip = $("setup-tip");
  const btn = $("startBtn");
  const n = state.part2Number;
  chips.innerHTML = P2NUM_LIST.map(k => {
    const cnt = p2numPool(k).length;
    return `<button type="button" class="chip num${n===k ? " on" : ""}" aria-pressed="${n===k}" ${cnt ? "" : "disabled"}
      onclick="pickPart2Number(${k})" aria-label="Задание ${k}">${k}</button>`;
  }).join("");
  if(!n){
    box.innerHTML = `<div><b>17–25</b><span>номера части 2</span></div>
      <div><b>до ${P2NUM_BATCH}</b><span>заданий за подход</span></div>
      <div><b>без</b><span>повторов</span></div>`;
    tip.textContent = "Выберите один номер: система выдаст до 10 заданий только этого номера, которые ещё не показывались в этом режиме. Следующая подборка продолжит с ещё не показанных, пока они не закончатся.";
    btn.textContent = GO_LABEL.part2num;
    btn.disabled = true;
    return;
  }
  const pr = p2numProgress(n);
  const k = Math.min(P2NUM_BATCH, pr.left);
  box.innerHTML = `<div><b>${pr.left ? k : 0}</b><span>заданий в подборке</span></div>
    <div><b>${pr.done} из ${pr.total}</b><span>показано №${n}</span></div>
    <div><b>${pr.left}</b><span>ещё не показано</span></div>`;
  tip.innerHTML = esc(P2NUM_ABOUT[n] || "") + " " + (pr.left
    ? (n <= 20 ? "К каждому заданию показывается исходный текст; тексты не повторяются, пока не будут показаны все."
               : "Повторов не будет, пока не будут показаны все задания этого номера.")
    : `<b>Все ${pr.total} ${plural(pr.total,"задание","задания","заданий")} №${n} уже были показаны.</b> Новый круг сбросит историю только для №${n}; другие номера и полные варианты он не затронет.`);
  btn.textContent = p2numStartLabel(n);
  btn.disabled = pr.total === 0;
}
function pickPart2Number(n){
  state.part2Number = Number(n);
  renderPane();
}

/* Кнопка на главной: новая подборка или — если пул исчерпан — новый круг. */
function startPart2NumberFromHome(){
  const n = state.part2Number;
  if(!n) return;
  if(p2numProgress(n).left === 0) return p2numNewRound(n);
  startPart2Number(n);
}
/* Новый круг — только после явного подтверждения. */
function p2numNewRound(n){
  const pr = p2numProgress(n);
  if(!pr.total) return;
  if(!confirm(`Все ${pr.total} ${plural(pr.total,"задание","задания","заданий")} №${n} уже были показаны. Начать новый круг? История показанных заданий сбросится только для №${n}: другие номера и полные варианты это не затронет.`)) return;
  p2numForget(n);
  startPart2Number(n);
}
/* Переход к следующей подборке с экрана части 2: несохранённый результат
   не теряем молча. */
function p2numContinue(){
  if(!p2meta || p2meta.kind !== "number") return;
  const n = p2meta.practiceN;
  if(!p2meta.saved && p2Totals().scored > 0 &&
     !confirm("Результат этой подборки не сохранён. Перейти к следующей без сохранения?")) return;
  if(p2numProgress(n).left === 0) return p2numNewRound(n);
  startPart2Number(n);
}

function startPart2Number(n){
  n = Number(n);
  const pool = p2numPool(n);
  if(!pool.length){ alert(`В банке нет заданий №${n}.`); return; }
  const hist = p2numHistory(n);
  const fresh = pool.filter(x => !hist.has(x.key));
  if(!fresh.length){ state.part2Number = n; renderPane(); return; }   // новый круг — только явным действием
  const take = shuffle(fresh.slice()).slice(0, Math.min(P2NUM_BATCH, fresh.length));
  p2numRemember(n, take.map(x => x.key));
  state.part2Number = n;

  clearInterval(state.timerId);
  $("timer").style.display = "none";
  state.test = null; part1Result = null; part2Scores = {}; part2AiScores = {}; part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {};
  const items = [];
  const total = take.length;
  $("part2-tasks").innerHTML = take.map((x, i) => {
    const task = x.task;
    const key = task.id || (x.key + "-" + n);
    items.push({ key, points: task.points, n: task.n });
    const tag = `${task.label || ""} · ${i + 1} из ${total}`;
    if(!x.reading) return p2TaskHtml(task, key, n, tag);
    const rd = x.reading;
    return `<div class="source-text">
        <div class="source-head">Прочитайте текст и выполните задание ${n}${rd.title ? " · «" + esc(rd.title) + "»" : ""}</div>
        ${(rd.body || []).map(par => `<p>${par}</p>`).join("")}
        ${rd.source ? `<div class="source-note">${rd.source}</div>` : ""}
      </div>` + p2TaskHtml(task, key, n, tag);
  }).join("");
  p2meta = { kind:"number", practiceN:n, items, max: items.reduce((s,i)=>s+i.points,0),
             label:`Задание №${n}`, saved:false, savedSnapshot:null,
             attempt: newAttemptId() };
  $("part2-title").textContent = `Часть 2 · задание №${n} · ${total} ${plural(total,"задание","задания","заданий")}`;
  $("part2-intro").innerHTML = esc(P2NUM_ABOUT[n] || "") + " " + part2IntroHtml();
  rememberP2Screen(`Часть 2 · задание №${n}`);
  refreshAiLabels();
  $("p2-back").style.display = "none";
  const save = $("p2-save"); save.disabled = false; save.textContent = "Сохранить результат";
  $("p2-saved").style.display = "none";
  const allBtn = $("p2-all"); allBtn.textContent = "Раскрыть все пояснения"; allBtn.setAttribute("aria-expanded","false");
  updatePart2Total();
  show("screen-part2");
  window.scrollTo(0,0);
  announce(`Подборка №${n}: ${total} ${plural(total,"задание","задания","заданий")}`);
}

/* Блок под итогом подборки: прогресс по всему пулу номера и следующий шаг. */
function renderP2NumNext(){
  const box = $("p2num-next");
  if(!box) return;
  if(!p2meta || p2meta.kind !== "number"){ box.style.display = "none"; box.innerHTML = ""; return; }
  const n = p2meta.practiceN;
  const pr = p2numProgress(n);
  box.style.display = "";
  box.innerHTML = pr.left
    ? `<button class="btn" type="button" onclick="p2numContinue()">${esc(p2numStartLabel(n))}</button>`
    : `<p class="p2num-done"><b>Все ${pr.total} ${plural(pr.total,"задание","задания","заданий")} №${n} уже были показаны.</b> Повторы сами не начнутся.</p>
       <button class="btn secondary" type="button" onclick="p2numContinue()">Начать новый круг</button>`;
}

/* Пояснение в начале части 2: как проверить ответ. */
function part2IntroHtml(){
  const base = "Эти задания на экзамене проверяют эксперты, а не компьютер. Напишите ответ своими словами, а потом проверьте его" +
    (ai.enabled ? " одним из двух способов: " : ": ");
  const self = "<b>самостоятельно</b> — раскройте пояснение, сравните свой ответ с эталоном и критериями ФИПИ и поставьте себе балл";
  if(!ai.enabled) return base + self + ". Сравнение с эталоном и есть главная тренировка.";
  return base + self + " (необязательно); или у <b>виртуального учителя</b> — он разберёт ответ по каждому критерию, объяснит, что не засчитано, и сам выставит учебный балл. " +
    `Проверок в вашем доступе: <span id="ai-intro-count">${aiIntroCountText()}</span>.`;
}
/* Число проверок во вводном тексте — отдельный элемент: его обновляет refreshAiLabels,
   остальной текст part2-intro (пояснение режима) не перерисовывается. */
function aiIntroCountText(){ return `${ai.limit}, израсходовано ${ai.used}`; }

/* Единая функция отображения остатка виртуального учителя (сборка 909): вводный текст
   части 2, подписи и доступность кнопок ai-left-*, итог ai-total, магазин и кабинет. */
function refreshAiLabels(){
  const intro = $("ai-intro-count");
  if(intro) intro.textContent = aiIntroCountText();
  if(ai.enabled && p2meta){
    for(const it of p2meta.items){
      const left = $("ai-left-" + it.key);
      if(left) left.textContent = `израсходовано ${ai.used} из ${ai.limit}`;
      refreshAiButton(it.key);
    }
    const total = $("ai-total");
    if(total) total.textContent = `Виртуальный учитель: израсходовано ${ai.used} ${plural(ai.used,"проверка","проверки","проверок")} из ${ai.limit}` +
      (aiLeft() ? "" : (ai.canBuy ? " — можно докупить или проверять ответы по критериям самому"
                                  : " — проверяйте ответы по критериям сами"));
    renderAiShop();
  }
  renderVirtualTeacher();
}
/* После ответа на проверку (успешного или нет) уточняем остаток у сервера,
   обновляем все блоки и сообщаем соседним вкладкам. Не ждём возвращения фокуса. */
async function aiResyncAfterCheck(){
  await syncAiFromServer(true);
  refreshAiLabels();
  broadcastAi();
}

/* Кнопка пакета дополнительных проверок: одна разметка для кабинета и части 2.
   Пакеты и цены приходят с сервера (AI_PACKS): 5 — 350 ₽, 10 — 600 ₽, 20 — 1100 ₽. */
function aiPackButton(p){
  const word = plural(p.checks,"проверка","проверки","проверок");
  return `<button type="button" class="ai-pack" onclick="buyAiPack(${p.checks})"
      aria-label="Купить ${p.checks} ${plural(p.checks,"дополнительную проверку","дополнительные проверки","дополнительных проверок")} виртуального учителя за ${p.price} рублей">
      <b>+${p.checks} ${word}</b>
      <em>виртуального учителя</em>
      <span>${p.price} &#8381;</span>
      <i>${Math.round(p.price/p.checks)} ₽ за проверку</i>
    </button>`;
}

/* Кнопки докупки проверок. Показываем, когда проверки кончились или
   осталась последняя, — раньше предлагать незачем. */
function renderAiShop(){
  const box = $("ai-shop");
  if(!box) return;
  const packs = ai.packs || [];
  if(!ai.enabled || !ai.canBuy || !packs.length || aiLeft() > 1){ box.innerHTML = ""; return; }
  box.innerHTML = `
    <div class="ai-shop">
      <b>${aiLeft() ? "Осталась последняя проверка" : "Проверки у виртуального учителя закончились"}</b>
      <p>Самопроверка по эталону и критериям ФИПИ остаётся доступной всегда и бесплатно. Если хотите, чтобы ответы и дальше разбирал виртуальный учитель, докупите пакет — проверки добавятся к вашему коду доступа сразу после оплаты.</p>
      <div class="ai-packs">
        ${packs.map(aiPackButton).join("")}
      </div>
      <div class="ai-shop-msg" id="ai-shop-msg" role="status" aria-live="polite"></div>
    </div>`;
}

/* Оплата пакета: уводим на страницу ЮKassa, назад вернёмся по /?aipaid=1 */
/* Сообщение об оплате показываем там, где нажали: в кабинете или в части 2. */
function shopMsg(){ return $("vt-msg") || $("ai-shop-msg"); }

async function buyAiPack(checks){
  const msg = shopMsg();
  if(msg){ msg.className = "ai-shop-msg"; msg.textContent = "Готовим оплату…"; }
  try{
    const r = await fetch("/api/ai-packs/buy", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + (store.get(TOKEN_KEY)||"") },
      body: JSON.stringify({ checks })
    });
    if(r.status === 409){ handleEvicted(await r.json()); return; }
    const d = await r.json().catch(()=>({}));
    if(!r.ok || !d.confirmationUrl){
      if(msg){ msg.className = "ai-shop-msg bad"; msg.textContent = d.error || "Не удалось начать оплату. Попробуйте позже."; }
      return;
    }
    window.location.href = d.confirmationUrl;
  }catch(e){
    console.error("Докупка проверок:", e);
    if(msg){ msg.className = "ai-shop-msg bad"; msg.textContent = "Сеть недоступна. Попробуйте ещё раз."; }
  }
}

/* Проверка одного ответа у виртуального учителя. */
async function runAiCheck(key){
  const btn = $("ai-btn-" + key);
  const box = $("ai-res-" + key);
  const area = $("p2-ans-" + key);
  if(!btn || !box || !area) return;
  const answer = (area.value || "").trim();
  const maxLen = aiMaxLength(area.dataset.n);
  if(!maxLen){
    box.className = "ai-result bad";
    box.textContent = "Проверка у виртуального учителя доступна только для заданий 17–25.";
    return;
  }
  if(answer.length > maxLen){
    // запрос не отправляется вовсе — проверка не списывается
    box.className = "ai-result bad";
    box.textContent = aiTooLongText(area.dataset.n, maxLen);
    p2ShowLimitMsg(area, true);
    return;
  }
  if(answer.length < 30){
    box.className = "ai-result bad";
    box.textContent = "Сначала напишите развёрнутый ответ — проверять пока нечего.";
    return;
  }
  if(btn.dataset.recheck === "1"){
    const left = aiLeft();
    if(!confirm(`Повторная проверка спишет ещё одну проверку виртуального учителя. Осталось ${left} ${plural(left,"проверка","проверки","проверок")}. Отправить ответ заново?`)) return;
  }
  /* Запоминаем, К ЧЕМУ относится этот запрос: к какой попытке и к какому
     тексту. Оба значения проверяются при получении ответа. */
  const attempt = p2meta && p2meta.attempt;
  const sentAnswer = answer;
  const wasLabel = btn.textContent;
  btn.disabled = true; btn.dataset.busy = "1";
  btn.textContent = "Проверяем…";
  box.className = "ai-result";
  box.textContent = "Виртуальный учитель читает ответ, это занимает несколько секунд.";
  try{
    const r = await fetch("/api/ai-check", {
      method:"POST",
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + (store.get(TOKEN_KEY)||"") },
      body: JSON.stringify({ taskId: key, answer })
    });
    if(r.status === 409){ handleEvicted(await r.json()); return; }
    const d = await r.json().catch(()=>({}));
    /* Остаток из ответа применяется, только если его ревизия не старее известной:
       ответ более ранней проверки, пришедший позже, расход не откатывает. */
    if(d.used != null && d.limit != null) applyAiState({ used: d.used, limit: d.limit, rev: d.rev });
    delete btn.dataset.busy;
    if(!r.ok){
      box.className = "ai-result bad";
      box.textContent = d.error || "Не удалось проверить ответ.";
      btn.textContent = wasLabel;
      refreshAiButton(key);
      refreshAiLabels();
      aiResyncAfterCheck();
      return;
    }
    /* Подборка уже сменилась — этот балл относится к другой попытке.
       Расход проверок при этом уже учтён выше, а результат не применяем:
       иначе поздний ответ приписал бы балл чужому заданию с тем же ключом. */
    if(!p2meta || p2meta.attempt !== attempt){
      refreshAiLabels();
      aiResyncAfterCheck();
      return;
    }
    renderAiResult(key, d);
    /* Балл виртуального учителя — только из ответа сервера и только в part2AiScores.
       setScore() не вызываем: он для ручной самооценки.
       Вместе с баллом запоминаем текст, за который он выставлен. */
    part2AiScores[key] = Number(d.score);
    part2AiAnswer[key] = sentAnswer;
    part2AiRaw[key] = d;
    const stale = aiScoreStale(key);   // ученик правил ответ, пока шла проверка
    p2Status(key);
    refreshAiGrade(key);
    updatePart2Total();
    /* Кнопка гаснет только если оценка относится к тому тексту, который сейчас
       в поле. Если ответ успели изменить, кнопка остаётся доступной и
       спрашивает подтверждение: платная проверка не списывается молча. */
    refreshAiButton(key);
    refreshAiLabels();
    saveCurrentTest();
    announce(stale
      ? `Виртуальный учитель оценил прежний текст: ${d.score} из ${d.max}. Ответ был изменён — можно проверить заново.`
      : `Виртуальный учитель оценил ответ: ${d.score} из ${d.max}`);
    aiResyncAfterCheck();
  }catch(e){
    console.error("Проверка у виртуального учителя:", e);
    delete btn.dataset.busy;
    box.className = "ai-result bad";
    /* Сборка 909: запрос мог дойти до сервера, поэтому не обещаем, что проверка не списана. */
    box.textContent = "Не удалось получить ответ виртуального учителя: связь прервалась. Если запрос успел дойти до сервера, проверка могла быть списана — остаток уточняется у сервера и обновится, когда связь восстановится.";
    btn.textContent = wasLabel;
    refreshAiButton(key);
    aiResyncAfterCheck();
  }
}

function renderAiResult(key, d){
  const box = $("ai-res-" + key);
  const rows = (d.criteria||[]).map(c => {
    const label = c.label ? esc(c.label) : "критерий " + c.n;
    const verdict = (c.ptsMax != null)
      ? `<b class="${c.pts === c.ptsMax ? "" : "part"}">${c.pts} из ${c.ptsMax}</b>`
      : `<b>${c.met ? "засчитано" : "не засчитано"}</b>`;
    return `<li class="${c.met ? "met" : "unmet"}">${verdict} — ${label}${c.comment ? ": " + esc(c.comment) : ""}</li>`;
  }).join("");
  box.className = "ai-result ok";
  box.innerHTML = `<div class="ai-score">Виртуальный учитель: <b>${d.score} из ${d.max}</b></div>` +
    (d.summary ? `<p class="ai-sum">${esc(d.summary)}</p>` : "") +
    `<ul class="ai-crit">${rows}</ul>` +
    aiDisputeHtml(key, d);
}

/* ---------- «Не согласен с оценкой» ----------
   Машина с учеником не спорит. Не согласен — ставит балл сам, и в итог
   идёт его балл; промолчал — засчитывается то, что поставил виртуальный
   учитель. Повторной проверки нет: если модель пересматривает собственную
   оценку по жалобе, она почти всегда уступает, и балл превращается в торг.

   Заявка при этом сохраняется целиком — ответ, оба балла, критерии и
   объяснение, — потому что ответ живёт только в этом браузере и пропадёт
   с первой же новой попыткой, а разбирать спор потом будет не на чем. */
/* Два разных события — и показываем их раздельно:
   1) балл ученика засчитан — сразу, это его оценка;
   2) заявка принята сервером — только когда сервер ответил «да».
   Раньше «заявка ушла на разбор» появлялась до отправки, а ошибка связи
   проглатывалась: ученик думал, что его услышали, а заявка терялась. */
function aiDisputeStatusHtml(key, d){
  if(d._disputeSent) return `<span class="disp-st ok">Заявка принята — преподаватель посмотрит.</span>`;
  if(d._disputePending){
    return d._disputeBusy
      ? `<span class="disp-st">Отправляем заявку…</span>`
      : `<span class="disp-st bad">Заявка не дошла до сервера.</span>
         <button type="button" class="lnk-btn" onclick="aiDisputeDeliver('${key}')">Отправить ещё раз</button>`;
  }
  return "";
}
function aiDisputeHtml(key, d){
  if(part2AiOff[key]){
    const mine = part2Scores[key];
    return `<div class="ai-disp done" id="disp-${key}">` +
      (mine != null
        ? `Засчитан ваш балл: <b>${mine} из ${d.max}</b>. Виртуальный учитель ставил ${d.score}.`
        : `Балл виртуального учителя снят. Поставьте свой — он и пойдёт в итог.`) +
      `<div class="disp-state" id="disp-st-${key}">${aiDisputeStatusHtml(key, d)}</div></div>`;
  }
  return `<div class="ai-disp" id="disp-${key}">
      <button class="btn secondary" type="button" onclick="aiDisputeOpen('${key}')">Не согласен с оценкой</button>
    </div>`;
}

function aiDisputeOpen(key){
  const box = $("disp-" + key);
  const d = part2AiRaw[key];
  if(!box || !d) return;
  const max = Number(d.max) || 0;
  const buttons = Array.from({ length: max + 1 }, (_, i) =>
    `<button type="button" class="sc-btn" id="disp-sc-${key}-${i}" aria-pressed="false"
             onclick="aiDisputePick('${key}',${i})">${i}</button>`).join("");
  box.innerHTML = `
    <p class="disp-lead">Виртуальный учитель поставил <b>${d.score} из ${max}</b>.
      Не согласны — поставьте балл сами, по эталону и критериям ФИПИ. В итог пойдёт ваш балл.</p>
    <div class="p2-score disp-score" id="disp-row-${key}" role="group" aria-label="Мой балл за это задание">
      <span>Мой балл:</span>${buttons}
    </div>
    <label class="disp-label" for="disp-text-${key}">С чем именно не согласны? (необязательно)</label>
    <textarea id="disp-text-${key}" class="p2-area disp-area" rows="3"
      placeholder="Например: второй пункт плана раскрыт, а балл за него не поставлен."></textarea>
    <div class="disp-row">
      <button class="btn" type="button" id="disp-send-${key}" onclick="aiDisputeSend('${key}')">Засчитать мой балл</button>
      <button class="btn secondary" type="button" onclick="aiDisputeCancel('${key}')">Отмена</button>
    </div>
    <div class="disp-msg" id="disp-msg-${key}"></div>
    <p class="disp-note">Проверку это не возвращает и заново ничего не проверяет. Ваш ответ, оба балла и критерии сохранятся — преподаватель посмотрит.</p>`;
}

/* Выбор балла в форме. Пока ничего не применяем: всё решает отправка. */
let disputePick = {};
function aiDisputePick(key, n){
  disputePick[key] = n;
  const row = $("disp-row-" + key);
  if(row) row.querySelectorAll(".sc-btn").forEach((b, i) => {
    b.classList.toggle("on", i === n);
    b.setAttribute("aria-pressed", i === n ? "true" : "false");
  });
  const msg = $("disp-msg-" + key);
  if(msg){ msg.textContent = ""; msg.className = "disp-msg"; }
}

function aiDisputeCancel(key){
  delete disputePick[key];
  const box = $("disp-" + key);
  if(box) box.innerHTML = `<button class="btn secondary" type="button" onclick="aiDisputeOpen('${key}')">Не согласен с оценкой</button>`;
}

async function aiDisputeSend(key){
  const box = $("disp-" + key), msg = $("disp-msg-" + key);
  const d = part2AiRaw[key];
  if(!box || !d) return;
  const bad = t => { if(msg){ msg.textContent = t; msg.className = "disp-msg bad"; } };

  const mine = disputePick[key];
  if(mine == null){
    bad("Поставьте свой балл — он и пойдёт в итог вместо балла виртуального учителя.");
    return;
  }
  const comment = (($("disp-text-" + key) || {}).value || "").trim();
  /* Отправляем именно тот текст, за который выставлен балл, а не то, что
     сейчас в поле: ученик мог начать править ответ, пока писал заявку. */
  const answer = part2AiAnswer[key] || (($("p2-ans-" + key) || {}).value || "");
  if(String(answer).trim().length < 10){
    bad("Не нашли ответ, к которому относится оценка.");
    return;
  }

  /* Балл ученика применяем сразу и не ждём сервера: это его оценка, и
     она не должна зависеть от того, дошла ли заявка. */
  part2AiOff[key] = true;
  const it = p2meta && p2meta.items.find(x => x.key === key);
  setScore(key, mine, it ? it.points : d.max);
  refreshAiGrade(key);
  delete disputePick[key];

  /* Заявку кладём в работу ДО отправки: не дойдёт — переживёт перезагрузку
     страницы, и её можно будет отправить ещё раз. */
  d._disputePending = { answer, comment, mine };
  delete d._disputeSent;
  box.outerHTML = aiDisputeHtml(key, d);
  saveCurrentTest();
  announce(`Засчитан ваш балл: ${mine} из ${d.max}`);
  aiDisputeDeliver(key);
}

/* Доставка заявки. «Принята» пишем только по ответу сервера «да». */
async function aiDisputeDeliver(key){
  const d = part2AiRaw[key];
  if(!d || !d._disputePending || d._disputeBusy) return;
  const q = d._disputePending;
  const paint = () => { const el = $("disp-st-" + key); if(el) el.innerHTML = aiDisputeStatusHtml(key, d); };
  d._disputeBusy = true; paint();
  let ok = false;
  try{
    const r = await fetch("/api/ai-dispute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + (store.get(TOKEN_KEY) || "") },
      body: JSON.stringify({ taskId: key, answer: q.answer, comment: q.comment,
                             /* своё имя поля, не то, что у самооценки: самооценка
                                по правилам проекта не уходит в проверку учителя */
                             score: d.score, max: d.max, studentScore: q.mine,
                             summary: d.summary || "", criteria: d.criteria || [] })
    });
    ok = r.ok;
  }catch(e){ ok = false; }
  d._disputeBusy = false;
  if(ok){ d._disputeSent = true; delete d._disputePending; announce("Заявка принята"); }
  else announce("Заявка не дошла до сервера. Можно отправить ещё раз.");
  paint();
  saveCurrentTest();
}


function setCritOpen(key, open){
  const el = $("crit-"+key), btn = $("crit-btn-"+key);
  if(!el) return;
  el.classList.toggle("hidden", !open);
  if(btn){ btn.innerHTML = ico3d("p2-criteria","btn-ico",24) + (open ? "Скрыть эталон и критерии" : "Показать эталон и критерии ФИПИ"); btn.setAttribute("aria-expanded", open ? "true" : "false"); }
}
function toggleCriteria(key){
  const el = $("crit-"+key);
  if(!el) return;
  setCritOpen(key, el.classList.contains("hidden"));
}
/* «Раскрыть все пояснения» на экране части 2 */
function toggleAllCriteria(btn){
  if(!p2meta) return;
  const open = p2meta.items.some(it => { const el = $("crit-"+it.key); return el && el.classList.contains("hidden"); });
  for(const it of p2meta.items) setCritOpen(it.key, open);
  btn.textContent = open ? "Скрыть все пояснения" : "Раскрыть все пояснения";
  btn.setAttribute("aria-expanded", open ? "true" : "false");
}

/* Ручная самооценка: меняет только part2Scores и никогда — оценку виртуального учителя. */
function setScore(key, k, max){
  part2Scores[key] = k;
  const row = $("score-"+key);
  if(row) row.querySelectorAll(".sc-btn").forEach((b,i)=>{ b.classList.toggle("on", i===k); b.setAttribute("aria-pressed", i===k ? "true" : "false"); });
  p2Status(key);
  updatePart2Total();
  saveCurrentTest();
}

function p2Totals(){
  if(!p2meta) return { got:0, max:0, scored:0 };
  let got = 0, scored = 0;
  for(const it of p2meta.items){
    const score = effectivePart2Score(it.key);
    if(score != null){ got += Math.min(score, it.points); scored++; }
  }
  return { got, max: p2meta.max, scored };
}
function updatePart2Total(){
  if(!p2meta) return;
  const { got, max, scored } = p2Totals();
  const n = p2meta.items.length;
  let html = p2meta.kind === "number"
    ? `<span class="p2num-total">${p2meta.label}: ${n} ${plural(n,"задание","задания","заданий")} <span class="muted">· Проверено: ${scored} из ${n}</span> · набрано <b>${got} из ${max}</b></span>` +
      `<div class="muted" style="font-family:var(--ff-body);font-size:.9rem;margin-top:4px">${p2numProgressText(p2meta.practiceN)}</div>`
    : scored
      ? `${p2meta.label}: <b>${got} из ${max}</b> <span class="muted">· Проверено: ${scored} из ${n}</span>`
      /* Ноль и «не оценивал» — разные вещи: «0 из 30» при нуле проверенных
         читается как провал, хотя ученик просто ещё не брался. */
      : `${p2meta.label}: <b>не оценено</b> <span class="muted">· ни одно из ${n} заданий ещё не проверено</span>`;
  /* Если преподаватель уже проверил этот билет, его балл ставим рядом:
     иначе «Итог за часть 2: 0 из 30» висит прямо под разбором на 25
     баллов и читается как противоречие. Самооценка остаётся своей
     строкой — это разные вещи. */
  const checked = (p2meta.kind === "variant") ? tutorWorkForCurrent() : null;
  if(checked && checked.status === "done"){
    const who = esc((tutor.teacher && tutor.teacher.name) || "преподаватель");
    html = `${p2meta.label} — ${who}: <b>${checked.score == null ? "—" : checked.score} из ${checked.maxScore == null ? max : checked.maxScore}</b>` +
      `<div class="muted" style="font-family:var(--ff-body);font-size:.9rem;margin-top:4px">` +
      `Ваша самооценка: ${scored ? `${got} из ${max} · проверено ${scored} из ${n}` : "не выполнена"}</div>`;
  }
  if(p2meta.kind === "variant" && part1Result && !part1Result.demo && part1Result.skipped){
    html += `<div class="muted" style="font-family:var(--ff-body);font-size:.9rem;margin-top:4px">Часть 1 этого билета не выполнена, поэтому общий итог за вариант не считается. Часть 2 — <b>${got} из ${max}</b>.</div>`;
  } else if(p2meta.kind === "variant" && part1Result && !part1Result.demo){
    html += `<div class="muted" style="font-family:var(--ff-body);font-size:.9rem;margin-top:4px">Итог варианта: часть 1 — ${part1Result.got} из ${part1Result.max}, часть 2 — ${got} из ${max}, всего <b>${part1Result.got+got} из ${part1Result.max+max}</b> первичных баллов.</div>`;
  }
  if(p2SavedOutdated()){
    const was = p2meta.savedSnapshot;
    html += `<div class="p2-outdated">На экране ${got} из ${max}, а в статистике записано ${was.got} из ${was.max}. Нажмите «Обновить сохранённый результат».</div>`;
  }
  if(ai.enabled) html += `<div class="ai-total" id="ai-total"></div><div id="ai-shop"></div>`;
  $("part2-total").innerHTML = html;
  renderP2NumNext();
  refreshAiLabels();
  refreshSaveButton();
}

/* Сохранение итога части 2 в статистику (отдельная строка, не блок кодификатора):
   по каждому заданию — оценка виртуального учителя, а без неё — самооценка. */
/* Вклад текущей подборки в статистику — то, что должно лежать на сервере. */
function p2Contribution(){
  const { got, max } = p2Totals();
  return { got, max, n: p2meta.items.length,
           full: p2meta.items.filter(it => effectivePart2Score(it.key) === it.points).length };
}
/* Совпадает ли то, что на экране, с тем, что уже записано в статистику. */
function p2SavedOutdated(){
  if(!p2meta || !p2meta.savedSnapshot) return false;
  const cur = p2Contribution(), was = p2meta.savedSnapshot;
  return cur.got !== was.got || cur.full !== was.full;
}
/* Кнопка сохранения: до сохранения — «Сохранить», после — «Сохранено»,
   а если балл с тех пор изменился (пришёл ответ учителя, правилась
   самооценка) — «Обновить сохранённый результат». Раньше кнопка гасла
   навсегда, и экранный итог тихо расходился с сохранённым. */
function refreshSaveButton(){
  const btn = $("p2-save");
  if(!btn || !p2meta) return;
  if(!p2meta.savedSnapshot){ btn.disabled = false; btn.textContent = "Сохранить результат"; }
  else {
    const out = p2SavedOutdated();
    btn.disabled = !out;
    btn.textContent = out ? "Обновить сохранённый результат" : "Сохранено";
  }
  renderP2Bar();
}

/* ---------- полоса навигации по части 2 ----------
   Девять-десять заданий на одной длинной странице: до итога и кнопки
   сохранения приходилось прокручивать всё. Номер оценённого задания
   зеленеет — видно, что осталось, не поднимаясь наверх. */
function renderP2Bar(){
  const box = $("p2-bar");
  if(!box) return;
  if(!p2meta || !(p2meta.items || []).length){
    box.innerHTML = "";
    document.body.classList.remove("p2-bar-on");
    return;
  }
  const { got, max, scored } = p2Totals();
  const n = p2meta.items.length;
  /* В билете номера заданий разные — ими и подписываем. В подборке
     одного номера все десять заданий — «21», и десять одинаковых кнопок
     ничего не говорят: там нумеруем позиции. */
  const nums = p2meta.items.map(it => it.n).filter(v => v != null);
  const sameNumber = nums.length === p2meta.items.length &&
                     new Set(nums).size === 1;
  const jumps = p2meta.items.map((it, i) => {
    const on = effectivePart2Score(it.key) != null;
    const label = sameNumber ? (i + 1) : (it.n || (i + 1));
    const title = sameNumber
      ? `Задание №${nums[0]} · ${i + 1} из ${p2meta.items.length}`
      : `Задание ${it.n || (i + 1)}`;
    return `<button type="button" class="${on ? "on" : ""}" onclick="jumpToP2('${esc(it.key)}')"
      title="${esc(title)}" aria-label="${esc(title)}">${label}</button>`;
  }).join("");
  const btn = $("p2-save");
  const label = btn ? btn.textContent : "Сохранить результат";
  const off = btn ? btn.disabled : false;
  box.innerHTML = `<div class="p2bar"><div class="p2bar-in">
      <div class="p2jump">${jumps}</div>
      <div class="p2bar-end">
        <span class="muted">${scored ? `${got} из ${max} · оценено ${scored} из ${n}` : `оценено 0 из ${n}`}</span>
        <button class="btn" type="button" onclick="savePart2()"${off ? " disabled" : ""}>${esc(label)}</button>
      </div>
    </div></div>`;
  document.body.classList.add("p2-bar-on");
}

function jumpToP2(key){
  const el = $("p2-ans-" + key) || $("p2-st-" + key);
  if(!el) return;
  const y = el.getBoundingClientRect().top + window.pageYOffset - 90;
  window.scrollTo({ top: y, behavior: "smooth" });
  if(el.focus) setTimeout(() => el.focus({ preventScroll: true }), 400);
}

function savePart2(){
  if(!p2meta) return;
  const cur = p2Contribution();
  const { scored } = p2Totals();
  const n = cur.n;

  /* Идёт проверка — её балл ещё не в итоге. Раньше такой итог записывался
     молча, а пришедший следом балл уже никуда не попадал. */
  const busy = p2meta.items.filter(it => { const b = $("ai-btn-" + it.key); return b && b.dataset.busy; }).length;
  if(busy && !confirm(`${busy === 1 ? "Одна проверка" : busy + " проверки"} у виртуального учителя ещё не завершена. Её балл в этот итог не войдёт — после ответа можно будет обновить результат. Сохранить сейчас?`)) return;

  /* Оценка за текст, который ученик уже переписал. */
  const stale = p2meta.items.filter(it => aiScoreStale(it.key)).length;
  if(stale && !confirm(`У ${stale} ${plural(stale,"задания","заданий","заданий")} оценка относится к прежнему тексту ответа. Сохранить как есть?`)) return;

  if(!p2meta.savedSnapshot && scored < n){
    const left = n - scored;
    if(!confirm(`Не ${plural(left,"оценено","оценено","оценено")} ${left} ${plural(left,"задание","задания","заданий")} — они будут засчитаны как 0 баллов. Сохранить результат?`)) return;
  }

  const stats = loadStats();
  const subj = state.subject;
  stats[subj] = stats[subj] || {};
  const b = stats[subj][P2_BUCKET] = stats[subj][P2_BUCKET] || {pts:0,max:0,tasks:0,full:0};
  const was = p2meta.savedSnapshot;

  if(!was){
    b.pts += cur.got; b.max += cur.max; b.tasks += cur.n; b.full += cur.full;
  }else{
    /* Повторное сохранение той же попытки: правим её вклад, а не добавляем
       новый. Число заданий и максимум не меняются — они те же. */
    b.pts += cur.got - was.got;
    b.full += cur.full - was.full;
  }

  if(p2meta.kind === "variant"){
    stats._variants = stats._variants || [];
    const idx = stats._variants.findIndex(v => v && v.att === p2meta.attempt);
    if(idx >= 0){
      stats._variants[idx].p2 = cur.got;
      stats._variants[idx].p2max = cur.max;
      stats._variants[idx].at = Date.now();
    }else{
      /* Невыполненная часть 1 записывается как null, а не как ноль баллов:
         иначе «решено вариантов» растёт от половины работы, а средний балл
         за часть 1 считается по нулям, которых ученик не набирал. */
      const p1done = !!(part1Result && !part1Result.skipped);
      stats._variants.push({
        no: p2meta.varNo, att: p2meta.attempt,
        p1: p1done ? part1Result.got : null,
        p1max: p1done ? part1Result.max : null,
        p2: cur.got, p2max: cur.max,
        at: Date.now(), completed: p1done
      });
      if(stats._variants.length > 50) stats._variants = stats._variants.slice(-50);
      /* Счётчик решённых вариантов двигает только полностью закрытый билет. */
      if(p1done) store.set(VAR_COUNT_KEY, String(variantsDone() + 1));
    }
  }
  saveStats(stats);
  p2meta.saved = true;
  p2meta.savedSnapshot = cur;
  saveCurrentTest();
  updatePart2Total();
  p2SyncSaved(cur.got, cur.max);
}
/* Итог уже записан в статистику на устройстве; здесь — подтверждение сервера.
   При ошибке сети ничего не теряется: ответы остаются на экране, итог — в статистике,
   «Повторить» ещё раз отправляет его на сервер (повторно в статистику не добавляет). */
async function p2SyncSaved(got, max){
  const el = $("p2-saved");
  el.style.display = ""; el.className = "p2-saved pending"; el.textContent = "Сохраняем…";
  clearTimeout(progressTimer);
  const ok = await flushProgress();
  if(ok){
    el.className = "p2-saved"; el.textContent = "Результат сохранён";
    announce(`Результат сохранён: ${got} из ${max} баллов за часть 2`);
  }else{
    el.className = "p2-saved err";
    el.innerHTML = `Не сохранено. <button type="button" class="linklike" onclick="p2SyncSaved(${got}, ${max})">Повторить</button>`;
    announce("Результат не сохранён на сервере: нет связи. Нажмите «Повторить».");
  }
}

/* Возврат к разбору части 1 (для варианта) или на главную */
function backToPart1(){
  const t = state.test;
  if(t && t.variant && t.finished){ ensureReviewBuilt(); show("screen-review"); window.scrollTo(0,0); return; }
  goHome();
}

/* ============================================================
   СТАТИСТИКА
   ============================================================ */
let statTab = null;
function showStats(){
  statTab = statTab || state.subject;
  renderStats();
  show("screen-stats");
  window.scrollTo(0,0);
}
function renderStats(){
  const tabs = $("stat-tabs");
  tabs.innerHTML = "";
  for(const key of Object.keys(BANK)){
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tab" + (statTab===key ? " on":"");
    b.setAttribute("role","tab"); b.setAttribute("aria-selected", statTab===key ? "true" : "false");
    b.textContent = BANK[key].name;
    b.onclick = ()=>{ statTab=key; renderStats(); };
    tabs.appendChild(b);
  }
  const all = loadStats();
  const stats = all[statTab] || {};
  const body = $("stat-body");
  const topics = Object.keys(stats).filter(t => !t.startsWith("_") && stats[t] && stats[t].max);
  const vs = completedVariants(all);
  const done = variantsDone();
  if(topics.length===0){
    body.innerHTML = `<p class="muted">Пока нет данных по этому предмету. Решите хотя бы один билет — и здесь появится статистика по темам: процент набранных баллов и слабые места.</p>`;
    return;
  }
  topics.sort((a,b)=> (stats[a].pts/stats[a].max) - (stats[b].pts/stats[b].max));
  /* В списке показываем и незаконченные работы: ученику важно видеть, что
     билет существует и какая его часть осталась. Но в «решено вариантов»
     такие не попадают — там только полностью закрытые. */
  const recent = (all._variants || []).filter(Boolean).slice(-5).reverse();
  const varLine = v => {
    const one = v.p1 == null ? "часть 1 не выполнена" : `часть 1 — ${v.p1} из ${v.p1max}`;
    const two = v.p2 == null ? "часть 2 не выполнена" : `часть 2 — ${v.p2} из ${v.p2max}`;
    return `№${v.no || "?"} — ${one}, ${two}`;
  };
  const varsHtml = recent.length ? `<div class="muted" style="margin-bottom:12px">Решено вариантов: <b>${done}</b>. Последние: ` +
      recent.map(varLine).join("; ") + `.</div>` : "";
  body.innerHTML = varsHtml + topics.map(t=>{
    const s = stats[t];
    const pct = Math.round(s.pts/s.max*100);
    const cls = pct<WEAK_FLOOR ? "weak" : pct<75 ? "mid" : "";
    return `<div class="stat-row">
      <span class="stat-name">${esc(t)}</span>
      <span class="bar" role="progressbar" aria-label="${esc(t)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i class="${cls}" style="width:${pct}%"></i></span>
      <span class="stat-pct">${pct}% · ${s.tasks} зад.</span>
    </div>`;
  }).join("") + `<p class="muted" style="margin-top:12px">Темы отсортированы от слабых к сильным. Красным — меньше ${WEAK_FLOOR}% баллов: соберите билет только по этим темам. Тот же порог видит преподаватель в своём журнале. «${P2_BUCKET}» — баллы за задания 17–25: балл преподавателя, если он проверял работу, иначе оценка виртуального учителя, а если проверки не было — ваша самооценка.</p>`;
}

/* Сброс: удаляем статистику, список показанных заданий и счётчик
   вариантов — в браузере и на сервере. Имя оставляем. */
async function resetStats(){
  if(!confirm("Сбросить всю накопленную статистику? Будут удалены результаты по темам, счётчик решённых вариантов и список показанных заданий — и в браузере, и на сервере. Отменить будет нельзя.")) return;
  const msg = $("stats-msg");
  let text = "Статистика сброшена.";
  let cls = "code-msg ok";
  let wasEvicted = false;
  clearTimeout(progressTimer);
  const token = store.get(TOKEN_KEY);
  /* Сборка 909: сброс идёт под тем же замком, что и отправки. Новая «эпоха» отменяет
     отправки и загрузки, начатые до сброса; сервер при сбросе повышает версию, поэтому
     запоздавшая запись со старой версией отклоняется и удалённое не воскрешает. */
  await withSyncLock(async () => {
    const old = loadStats();
    const keep = {};
    if(old._name) keep._name = old._name;
    if(old._nameAsked) keep._nameAsked = old._nameAsked;
    store.del(STATS_KEY); store.del(SEEN_KEY); store.del(VAR_COUNT_KEY); store.del(VAR_SEQ_KEY); store.del(P2NUM_KEY); store.del(SHOWN_KEY);
    store.set(STATS_KEY, JSON.stringify(keep));
    const m = loadMeta();
    m.epoch = (m.epoch || 0) + 1;
    m.seq = (m.seq || 0) + 1;
    m.pending = false;
    m.sig = snapSig(progressSnapshot());
    saveMeta(m);
    clearSent();
    if(!token) return;
    try{
      const r = await fetch("/api/progress", { method:"DELETE", headers:{ Authorization:"Bearer "+token } });
      if(r.status === 409){ wasEvicted = true; handleEvicted(await r.json()); return; }
      if(!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json().catch(() => ({}));
      const m2 = loadMeta();
      if(d.version != null) m2.version = Number(d.version);
      saveBase({ ...normSnap({}), sync: null });                  // на сервере теперь пустой снимок
      m2.seq = (m2.seq || 0) + 1;
      m2.pending = !isEmptySnap(progressSnapshot());              // имя отправляем отдельно
      m2.sig = snapSig(progressSnapshot());
      saveMeta(m2);
      if(!(await flushLocked())) throw new Error("не удалось записать");   // на сервере остаётся только имя
    }catch(e){
      console.error("Сброс статистики на сервере:", e);
      text = "В браузере статистика сброшена, но сервер недоступен: после обновления страницы она может вернуться. Попробуйте ещё раз позже.";
      cls = "code-msg bad";
    }
  });
  if(wasEvicted) return;
  statTab = state.subject;
  renderStats();
  renderHome();
  if(msg){ msg.textContent = text; msg.className = cls; }
  announce(text);
}

/* ============================================================
   НАВИГАЦИЯ
   ============================================================ */
const SCREENS = ["screen-landing","screen-home","screen-test","screen-review","screen-stats","screen-part2","screen-cheats","screen-works"];
/* ---------- разгрузка экранов ----------
   Полный вариант держал в DOM сразу три тяжёлых экрана: 16 заданий части 1,
   разбор тех же 16 заданий и 9 заданий части 2 вместе с разборами
   виртуального учителя — и всё это поверх витрины. На слабых машинах вкладка
   упиралась в предел памяти и переставала отвечать (чаще всего на «Сохранить
   результат», когда собран уже весь набор). Поэтому пройденный экран
   очищаем, а при возврате собираем заново. Ответы части 2 не трогаем:
   они живут в textarea, пока ученик находится в части 2. */
let lastReview = null;    // {results, got, max, auto} — чтобы пересобрать разбор части 1
function clearBox(id){ const el = $(id); if(el) el.innerHTML = ""; }
function releaseTestScreen(){ clearBox("tasks"); }
function releaseReviewScreen(){ clearBox("review"); }
function releaseAllScreens(){
  clearBox("tasks"); clearBox("review"); clearBox("part2-tasks"); clearBox("cheats-list");
  lastReview = null;
  /* часть 2 очищена — при следующем открытии её нужно собрать заново */
  if(state && state.test) state.test.p2built = false;
}
/* Заголовок вкладки идёт за экраном: видно, что открыто, в списке вкладок и в истории. */
const SITE_TITLE = "Тренажёр ЕГЭ по обществознанию — подготовка к экзамену 2027";
function setDocTitle(id){
  const t = state.test;
  let title = SITE_TITLE;
  if(id === "screen-home") title = "Моя подготовка · Тренажёр ЕГЭ";
  else if(id === "screen-test") title = (t && t.demo) ? "Пробный билет · часть 1"
      : (t && t.variant) ? `Вариант №${t.varNo} · часть 1` : "Билет · часть 1";
  else if(id === "screen-review") title = lastReview ? `Результат: ${lastReview.got} из ${lastReview.max}` : "Разбор части 1";
  else if(id === "screen-part2") title = (t && t.variant) ? `Вариант №${t.varNo} · часть 2` : "Часть 2 · развёрнутые ответы";
  else if(id === "screen-cheats") title = "Шпаргалки · Тренажёр ЕГЭ";
  else if(id === "screen-stats") title = "Статистика по темам · Тренажёр ЕГЭ";
  else if(id === "screen-works") title = "Мои работы · Тренажёр ЕГЭ";
  document.title = title;
}
/* ============================================================
   НЕЗАВЕРШЁННАЯ ПОПЫТКА
   Билет жил только в памяти вкладки: обновление страницы, случайно
   закрытая вкладка или выгруженная системой вкладка на телефоне —
   и сорок пять минут работы исчезали вместе с ответами.
   Теперь текущая попытка лежит в браузере и восстанавливается целиком:
   те же задания в том же порядке вариантов, ответы части 1 с пустыми
   клетками, остаток таймера, тексты части 2, самооценки и уже
   полученные разборы виртуального учителя.
   Восстановление ничего не пересчитывает и не отправляет: баллы части 1
   уже записаны в статистику при проверке, а платные проверки не
   повторяются — их результат сохранён вместе с текстом, за который он
   выставлен.
   Режимы «Графики» и «Часть 2 по номеру» сюда не попадают: они не
   опираются на объект билета. Для них попытка по-прежнему теряется.
   ============================================================ */
const CUR_KEY = "ege_current_test_v1";
let curSaveTimer = null;

/* ============================================================
   МОИ РАБОТЫ

   Снимок попытки выше умеет восстанавливать билет целиком — но слот
   был один: начал новый билет, и к прошлому уже не вернуться. Теперь
   каждая работа получает свой идентификатор и живёт двумя копиями:
   на сервере (привязана к коду доступа, переживает чистку кэша и
   смену устройства) и в браузере (список открывается мгновенно и
   работает без сети).

   Формат работы — тот же снимок, что и у текущей попытки. Это не
   экономия: любое расхождение между «как сохраняем» и «как открываем»
   рано или поздно даёт работу, которая не открывается.
   ============================================================ */
const WORKS_KEY = "ege_works_v1";
const WORKS_LOCAL_FULL = 8;    // столько последних работ держим в браузере целиком
let worksSyncTimer = null;
let worksPending = new Set();  // что не успели отправить на сервер

/* ---------- значок сохранения ----------
   Три состояния, и все честные: «сохраняем», «сохранено в браузере»
   (на сервер ещё не ушло — например, нет сети) и «сохранено» (лежит
   на сервере). Обещать «сохранено» до ответа сервера нельзя. */
let savePillState = "";
function savePill(kind){
  const el = $("save-pill");
  if(!el) return;
  savePillState = kind;
  const when = new Date().toLocaleTimeString("ru-RU", { hour:"2-digit", minute:"2-digit" });
  const text = {
    busy:  `Сохраняем…`,
    local: `Сохранено в браузере<span class="sp-long"> · отправим на сервер, когда будет связь</span>`,
    ok:    `Сохранено<span class="sp-long"> · ${when}</span>`
  }[kind];
  if(!text){ el.style.display = "none"; return; }
  el.className = "save-pill " + kind;
  el.innerHTML = text;
  const scr = currentScreenId();
  el.style.display = (scr === "screen-test" || scr === "screen-part2") ? "" : "none";
}

/* ---------- отложенная часть 2 ----------
   Пока часть 2 не на экране (ученик дорешивает часть 1 или смотрит её
   разбор), её тексты и оценки лежат здесь. Копия ПРИВЯЗАНА к работе:
   чужой работе она не отдаётся никогда — даже если где-то забудут её
   сбросить, при другой работе она просто не найдётся. */
function p2StashSet(p2){ state.p2Saved = p2 ? { workId: state.workId, p2 } : null; }
function p2Stash(){
  const s = state.p2Saved;
  if(!s) return null;
  if(s.workId !== state.workId){ state.p2Saved = null; return null; }
  return s.p2;
}
/* Начало любой новой работы: новый идентификатор и никаких хвостов
   от прежней. Одно место вместо россыпи присваиваний — чтобы новый
   способ начать работу не смог забыть сбросить отложенное. */
function beginNewWork(){
  state.workId = newWorkId();
  state.p2Saved = null;
}

/* Тексты части 2 для снимка. Пока часть 2 на странице — берём из полей.
   Если полей нет (экран части 2 разгружен), берём из прежнего снимка
   этой же работы: иначе сохранение записало бы пустые тексты поверх
   настоящих. */
function part2TextsSafe(){
  if(!p2meta) return {};
  const onPage = p2meta.items.some(it => $("p2-ans-" + it.key));
  if(onPage) return part2Texts();
  const prev = loadCurrentTest();
  return (prev && prev.id === state.workId && prev.p2 && prev.p2.texts) ? prev.p2.texts : {};
}

function newWorkId(){
  const rnd = (Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 8));
  return "w" + Date.now().toString(36) + rnd;
}
function loadWorks(){ try{ return JSON.parse(store.get(WORKS_KEY)) || {} }catch(e){ return {} } }
/* Работа, которая ещё не дошла до сервера, существует только здесь.
   Её содержимое нельзя выбрасывать ни при подрезке старых работ, ни при
   нехватке места: это была бы молча потерянная работа ученика. */
function workUnsent(w){ return !!(w && w.payload && w.synced !== true); }

function saveWorks(all){
  /* Браузерное хранилище не резиновое. Если не влезло — выбрасываем
     содержимое самых старых работ, оставляя карточки: список не
     развалится, а работа откроется с сервера. */
  const write = obj => store.set(WORKS_KEY, JSON.stringify(obj));
  try{ write(all); return true; }
  catch(e){
    const byAge = Object.values(all).sort((a,b)=> Date.parse(b.updated||0) - Date.parse(a.updated||0));
    /* Режем только то, что уже лежит на сервере, — от старых к новым. */
    for(const w of byAge.slice().reverse()){
      if(!w.payload || workUnsent(w)) continue;
      w.payload = null;
      try{ write(all); return true; }catch(e2){ /* режем дальше */ }
    }
    try{ write(all); return true; }catch(e3){ return false; }
  }
}

/* Короткая выжимка для карточки: что это за работа и в каком она состоянии.
   Её не пересчитывают при открытии списка — она лежит рядом с работой. */
function workSummary(d){
  const t = d.test;
  const p2 = d.p2 && d.p2.meta;
  const snap = p2 && p2.savedSnapshot;
  const n2 = p2 && p2.items ? p2.items.length : 0;
  const scored2 = (p2 && p2.items)
    ? p2.items.filter(i => (d.p2.scores && d.p2.scores[i.key] != null) ||
                           (d.p2.ai && d.p2.ai[i.key] != null)).length
    : 0;
  /* Часть 1 решена, если проверена И в ней были ответы. Берём из самого
     билета: у тренировки part1Result не заводится вовсе. */
  const r1 = (t && t.p1result) || (d.part1Result && !d.part1Result.skipped ? d.part1Result : null);
  const p1done = !!r1;
  const p1skipped = !!((t && t.p1skipped) || (d.part1Result && d.part1Result.skipped));
  return {
    at: d.at || Date.now(),
    screen: d.screen,
    variant: !!(t && t.variant), varNo: t && t.varNo,
    p2only: !!d.p2only,
    questions: t ? t.questions.length : 0,
    p1: p1done ? r1.got : null,
    p1max: p1done ? r1.max : (t && t.variant ? part1Max(d.subject || state.subject) : null),
    p1skipped: !p1done && p1skipped,
    p2saved: !!(p2 && (p2.saved || p2.savedSnapshot)),
    p2: snap ? snap.got : null, p2max: snap ? snap.max : (p2 ? p2.max : null),
    p2n: n2, p2scored: scored2
  };
}

function workTitle(d){
  const t = d.test;
  if(d.p2only) return (d.p2 && d.p2.meta && d.p2.meta.shortTitle) || "Подборка части 2";
  if(!t) return "Работа";
  if(t.demo) return "Пробный билет";
  if(t.variant) return "Вариант №" + t.varNo;
  return "Тренировка: " + t.questions.length + " " + plural(t.questions.length, "задание", "задания", "заданий");
}

/* Разметку части 2 в историю не кладём: для билета она собирается заново
   из самого билета, а весит больше всего остального вместе взятого.
   Для подборок части 2 (графики, задания по номеру) билета нет —
   там разметка и есть работа, её оставляем. */
function workPayload(d){
  if(d.p2only || !d.p2 || !d.p2.meta) return d;
  const meta = { ...d.p2.meta };
  delete meta.html; delete meta.intro; delete meta.title;
  return { ...d, p2: { ...d.p2, meta } };
}

/* Записать текущий снимок в историю. Вызывается оттуда же, откуда
   сохраняется текущая попытка, — чтобы история не отставала. */
function workTouch(d){
  if(!d || !d.id) return;
  if(d.test && d.test.demo) return;          // пробный билет работой не считаем
  const all = loadWorks();
  const prev = all[d.id] || {};
  all[d.id] = {
    id: d.id, updated: new Date().toISOString(),
    created: prev.created || new Date().toISOString(),
    kind: d.p2only ? "p2only" : (d.test && d.test.variant ? "variant" : "train"),
    subject: d.subject || state.subject,
    title: workTitle(d),
    summary: workSummary(d),
    payload: workPayload(d),
    synced: false                       // станет true только после ответа сервера
  };
  /* В браузере целиком держим только последние, остальным хватает
     карточки — но неотправленные не трогаем, сколько бы их ни было. */
  const byAge = Object.values(all).sort((a,b)=> Date.parse(b.updated||0) - Date.parse(a.updated||0));
  byAge.slice(WORKS_LOCAL_FULL).forEach(w => { if(!workUnsent(w)) w.payload = null; });
  const keep = {};
  byAge.forEach((w, i) => { if(i < 40 || workUnsent(w)) keep[w.id] = w; });
  saveWorks(keep);
  worksPending.add(d.id);
  scheduleWorksSync();
}

/* После перезагрузки страницы очередь в памяти пуста, а неотправленные
   работы лежат в браузере. Собираем очередь заново из них. */
function worksQueueFromStorage(){
  for(const w of Object.values(loadWorks())) if(workUnsent(w) && !w.tooBig) worksPending.add(w.id);
  if(worksPending.size) scheduleWorksSync();
}

function scheduleWorksSync(){
  clearTimeout(worksSyncTimer);
  worksSyncTimer = setTimeout(syncWorks, 4000);
}
/* Отправка на сервер. Молчаливая: не вышло — работа осталась в браузере
   и уедет при следующей попытке. Ученику про это знать незачем. */
async function syncWorks(){
  if(!store.get(TOKEN_KEY)){ return; }
  if(!worksPending.size){ if(savePillState === "local") savePill("ok"); return; }
  let failed = false;
  for(const id of [...worksPending]){
    const w = loadWorks()[id];
    if(!w || !w.payload){ worksPending.delete(id); continue; }
    const sentAt = w.updated;                // какую версию отправляем
    let status = 0;
    try{
      const r = await fetch("/api/works/" + encodeURIComponent(id), {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + store.get(TOKEN_KEY) },
        body: JSON.stringify({ kind: w.kind, subject: w.subject, title: w.title,
                               summary: w.summary, payload: w.payload })
      });
      status = r.status;
    }catch(e){ status = 0; }                 // нет сети

    if(status >= 200 && status < 300){
      /* «Отправлено» ставим только той версии, что ушла. Если ученик
         успел что-то поменять, пока шёл запрос, — новая версия остаётся
         неотправленной и уедет следующим заходом. */
      const all = loadWorks();
      if(all[id] && all[id].updated === sentAt){ all[id].synced = true; saveWorks(all); worksPending.delete(id); }
      if(id === state.workId) savePill(worksPending.has(id) ? "local" : "ok");
    }else if(status === 413){
      /* Сервер не примет эту работу никогда: она слишком велика. Повторять
         бессмысленно, а выбрасывать нельзя — помечаем, копия остаётся. */
      const all = loadWorks();
      if(all[id]){ all[id].tooBig = true; saveWorks(all); }
      worksPending.delete(id);
      if(id === state.workId) savePill("local");
    }else if(status === 409){
      worksPending.delete(id);               // чужая работа — не наша забота
    }else{
      /* Сеть, 5xx, 429, что угодно ещё — работа остаётся в очереди. */
      failed = true;
      if(id === state.workId) savePill("local");
    }
  }
  if(failed) scheduleWorksRetry(); else worksRetryDelay = 30000;
}
/* Повтор при любой неудаче: 30 секунд, потом дольше — до пяти минут,
   чтобы лежащий сервер не засыпать запросами. Дождаться следующего нажатия
   клавиши мало — ученик мог уже дописать и сидеть над текстом. */
let worksRetryTimer = null;
let worksRetryDelay = 30000;
function scheduleWorksRetry(){
  clearTimeout(worksRetryTimer);
  worksRetryTimer = setTimeout(syncWorks, worksRetryDelay);
  worksRetryDelay = Math.min(worksRetryDelay * 2, 300000);
}
/* Вернулась сеть — не ждём таймера. */
window.addEventListener("online", () => { if(worksPending.size) syncWorks(); });

/* Список для экрана: карточки из браузера, дополненные тем, что есть
   на сервере. Сервер — источник правды о том, какие работы вообще есть;
   браузер даёт мгновенный ответ, пока сервер отвечает. */
async function worksList(){
  const local = loadWorks();
  const out = {};
  for(const w of Object.values(local)) out[w.id] = { ...w, local: !!w.payload };
  try{
    const r = await fetch("/api/works", { headers: { Authorization: "Bearer " + (store.get(TOKEN_KEY)||"") } });
    if(r.ok){
      const d = await r.json();
      for(const w of (d.items || [])){
        const has = out[w.id];
        /* Версия в браузере, ещё не дошедшая до сервера, — самая свежая:
           ученик только что дорешал часть или сохранил итог. Серверная
           копия старше, и показывать её — значит показать прошлый статус. */
        if(has && workUnsent(has)) continue;
        out[w.id] = { ...w, local: !!(has && has.local),
                      payload: has ? has.payload : null,
                      synced: true,
                      updated: w.updated || (has && has.updated) };
      }
    }
  }catch(e){ /* офлайн — покажем то, что в браузере */ }
  return Object.values(out).sort((a,b)=> Date.parse(b.updated||0) - Date.parse(a.updated||0));
}

let worksTab = "open";     // open | done
let worksType = "all";     // all | variant | train | p2only
let worksUnchecked = false;// только с неоценёнными заданиями части 2
let worksCache = null;

/* Фильтры — те, что просила преподаватель: тип работы и «есть неоценённые
   ответы». Состояние уже разведено вкладками, дата — сортировкой (свежие
   сверху), поэтому отдельных кнопок под них не заводим. */
function workMatches(w){
  const s = w.summary || {};
  const kind = s.p2only ? "p2only" : s.variant ? "variant" : "train";
  if(worksType !== "all" && kind !== worksType) return false;
  if(worksUnchecked){
    const n = s.p2n || 0, done = s.p2scored || 0;
    if(!(n > 0 && done < n)) return false;
  }
  return true;
}
function worksFilterHtml(all){
  const count = t => all.filter(w => {
    const s = w.summary || {};
    const k = s.p2only ? "p2only" : s.variant ? "variant" : "train";
    return t === "all" || k === t;
  }).length;
  const chip = (key, name) => {
    const n = count(key);
    if(key !== "all" && !n) return "";          // пустую категорию не показываем
    return `<button type="button" class="chip-f${worksType === key ? " on" : ""}" aria-pressed="${worksType === key}"
              onclick="worksType='${key}'; renderWorks(false)">${name}</button>`;
  };
  return `<div class="works-filter">
    ${chip("all", "Все")}${chip("variant", "Варианты")}${chip("train", "Тренировки")}${chip("p2only", "Часть 2")}
    <label><input type="checkbox" ${worksUnchecked ? "checked" : ""}
       onchange="worksUnchecked=this.checked; renderWorks(false)"> есть неоценённые задания части 2</label>
  </div>`;
}

function showWorks(){
  releaseAllScreens();
  show("screen-works");
  window.scrollTo(0,0);
  renderWorks(true);
}

/* Состояние работы одной строкой. Пустую часть не выдаём за ноль —
   «не выполнена» и «0 баллов» это разные вещи. */
function workStateHtml(w){
  const s = w.summary || {};
  if(s.p2only){
    const n = s.p2n || 0, done = s.p2scored || 0;
    return `<span class="part">${done} из ${n} ${plural(n,"задание","задания","заданий")} оценено</span>`;
  }
  const one = s.p1 != null ? `часть 1 — <b>${s.p1} из ${s.p1max}</b>`
            : s.p1skipped ? `<span class="none">часть 1 не выполнена</span>`
            : `<span class="none">часть 1 не проверена</span>`;
  const two = !s.variant ? ""
            : s.p2 != null ? `часть 2 — <b>${s.p2} из ${s.p2max}</b>`
            : s.p2scored ? `<span class="none">часть 2 — оценено ${s.p2scored} из ${s.p2n}</span>`
            : `<span class="none">часть 2 не выполнена</span>`;
  return `<span class="part">${one}</span>` + (two ? `<span class="part">${two}</span>` : "");
}

/* Завершена — значит, всё, что в работе есть, сделано:
   у варианта — решена часть 1 И сохранена часть 2;
   у тренировки — часть 1 проверена и в ней были ответы;
   у подборки части 2 — все задания оценены.
   Проверенная пустая часть — это «не выполнена», а не «завершена». */
function workIsDone(w){
  const s = w.summary || {};
  if(s.p2only) return !!(s.p2n && s.p2scored >= s.p2n);
  if(s.variant) return s.p1 != null && s.p2saved === true;
  return s.p1 != null;
}

function workCardHtml(w){
  const s = w.summary || {};
  const when = new Date(w.updated || s.at || Date.now())
    .toLocaleString("ru-RU", { day:"numeric", month:"long", hour:"2-digit", minute:"2-digit" });
  const done = workIsDone(w);
  const tag = done ? `<span class="work-tag ok">завершена</span>`
                   : `<span class="work-tag">в процессе</span>`;
  return `<div class="work">
    <div class="work-head"><b>${esc(w.title || "Работа")}</b>${tag}<small>${when}</small></div>
    <div class="work-state">${workStateHtml(w)}</div>
    <div class="work-acts">
      ${!done && s.p1skipped
        ? `<button class="btn" type="button" onclick="openWork('${esc(w.id)}', true)">Решить часть 1</button>`
        : ""}
      <button class="btn${!done && s.p1skipped ? " secondary" : ""}" type="button" onclick="openWork('${esc(w.id)}')">${done ? "Посмотреть ответы и разбор" : s.variant && s.p1skipped ? "Открыть часть 2" : "Продолжить"}</button>
      ${done && s.variant ? `<button class="btn secondary" type="button" onclick="retryWork('${esc(w.id)}')">Решить заново</button>` : ""}
      <button class="btn secondary work-del" type="button" onclick="deleteWork('${esc(w.id)}')">Удалить</button>
    </div>
  </div>`;
}

async function renderWorks(reload){
  const body = $("works-body"), tabs = $("works-tabs"), msg = $("works-msg");
  if(!body) return;
  if(msg) msg.textContent = "";
  if(reload || !worksCache){
    body.innerHTML = `<p class="muted">Загружаем…</p>`;
    try{ worksCache = await worksList(); }
    catch(e){ worksCache = []; }
  }
  const every = worksCache || [];
  const all = every.filter(workMatches);
  const open = all.filter(w => !workIsDone(w));
  const done = all.filter(w => workIsDone(w));
  const list = worksTab === "done" ? done : open;
  const filtered = worksType !== "all" || worksUnchecked;

  if(tabs){
    tabs.innerHTML = "";
    for(const [key, name, n] of [["open","В процессе",open.length],["done","Завершённые",done.length]]){
      const b = document.createElement("button");
      b.className = "tab" + (worksTab===key ? " on" : "");
      b.type = "button";
      b.setAttribute("role","tab");
      b.setAttribute("aria-selected", worksTab===key ? "true" : "false");
      b.textContent = name + (n ? " · " + n : "");
      b.onclick = ()=>{ worksTab = key; renderWorks(false); };
      tabs.appendChild(b);
    }
  }

  body.innerHTML = (every.length > 1 ? worksFilterHtml(every) : "") + (list.length
    ? list.map(workCardHtml).join("")
    : `<div class="works-empty">${filtered
        ? "Под выбранный фильтр работ нет."
        : worksTab === "done"
        ? "Завершённых работ пока нет. Работа считается завершённой, когда обе части закрыты."
        : "Незавершённых работ нет. Начните билет — он появится здесь и не потеряется."}</div>`);
}

/* Открыть работу из истории. Снимок кладём в текущий слот и
   восстанавливаем теми же средствами, что и прерванную попытку:
   другого пути восстановления нет и быть не должно. */
async function openWork(id, toPart1){
  const msg = $("works-msg");
  if(msg){ msg.textContent = "Открываем…"; msg.className = "code-msg"; }
  try{
    const d = await workLoad(id);
    if(!d || (!d.test && !d.p2only)) throw new Error("Работа сохранена не полностью");
    if(d.subject && !ownedSubjects.includes(d.subject) && !(d.test && d.test.demo)){
      throw new Error("Доступ к этому предмету закрыт");
    }
    releaseAllScreens();
    store.set(CUR_KEY, JSON.stringify(d));
    restoreCurrentTest(d);
    /* «Решить часть 1» из списка: открываем ту же работу и сразу —
       к заполнению пустой части 1. */
    if(toPart1 && state.test && state.test.p1skipped) reopenPart1();
    if(msg) msg.textContent = "";
  }catch(e){
    if(msg){ msg.textContent = e.message || "Не удалось открыть работу"; msg.className = "code-msg bad"; }
  }
}

/* Решить тот же билет заново. Прежняя работа остаётся нетронутой: новая
   попытка — это новая запись, а не переписанная старая. Иначе первый
   результат исчезал бы ровно в тот момент, когда с ним хочется сравнить. */
async function retryWork(id){
  const msg = $("works-msg");
  /* Локальное имя намеренно не show: глобальный show переключает экраны. */
  const say = (t, bad) => { if(msg){ msg.textContent = t; msg.className = "code-msg" + (bad ? " bad" : ""); } };
  try{
    const d = await workLoad(id);
    if(!d || !d.test || !d.test.variant) throw new Error("Эту работу нельзя решить заново");
    if(!confirm("Решить этот билет заново? Прежняя работа со всеми ответами останется в списке.")) return;

    /* Тот же набор заданий, но пустой: ответы, оценки и разборы не
       переносим — это другая попытка, а не продолжение прежней. */
    const fresh = JSON.parse(JSON.stringify(d.test));
    fresh.answers = {}; fresh.finished = false; fresh.p2built = false;
    delete fresh.p1skipped;

    releaseAllScreens();
    clearInterval(state.timerId);
    state.subject = d.subject || state.subject;
    beginNewWork();
    part1Result = null; part2Scores = {}; part2AiScores = {};
    part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {}; p2meta = null;
    state.test = fresh;
    clearCurrentTest();
    renderTest();
    startTimer(timerWanted() ? TIMER_MINUTES() * 60 : 0);
    say("");
    show("screen-test");
    window.scrollTo(0, 0);
    saveCurrentTest();
    announce("Билет открыт заново");
  }catch(e){ say(e.message || "Не удалось начать заново", true); }
}

/* Удалить работу: и с сервера, и из браузера. Спрашиваем один раз —
   восстановить будет неоткуда. */
async function deleteWork(id){
  if(!confirm("Удалить работу? Ответы и оценки исчезнут навсегда.")) return;
  const msg = $("works-msg");
  try{
    await fetch("/api/works/" + encodeURIComponent(id), {
      method: "DELETE",
      headers: { Authorization: "Bearer " + (store.get(TOKEN_KEY) || "") }
    });
  }catch(e){ /* сервер недоступен — из браузера всё равно уберём */ }
  const all = loadWorks();
  delete all[id];
  saveWorks(all);
  worksPending.delete(id);
  /* Если удалили ту работу, что открыта сейчас, убираем и плашку «продолжить». */
  try{
    const cur = loadCurrentTest();
    if(cur && cur.id === id) clearCurrentTest();
  }catch(e){ /* не страшно */ }
  if(msg){ msg.textContent = "Работа удалена"; msg.className = "code-msg"; }
  worksCache = null;
  renderWorks(true);
}

async function workLoad(id){
  const local = loadWorks()[id];
  if(local && local.payload) return local.payload;
  const r = await fetch("/api/works/" + encodeURIComponent(id), {
    headers: { Authorization: "Bearer " + (store.get(TOKEN_KEY)||"") } });
  if(!r.ok) throw new Error((await r.json().catch(()=>({}))).error || "Работа не открывается");
  const d = await r.json();
  return d.payload;
}


function part2Texts(){
  const out = {};
  if(!p2meta) return out;
  for(const it of p2meta.items){
    const a = $("p2-ans-" + it.key);
    if(a && a.value) out[it.key] = a.value;
  }
  return out;
}
/* Что сейчас на экране — по нему и восстанавливаем. */
function currentScreenId(){
  for(const id of SCREENS) if(!$(id).classList.contains("hidden")) return id;
  return null;
}
/* «Графики» и «Часть 2 по номеру» не опираются на объект билета: их подборка
   собирается из пулов прямо в разметку. Чтобы попытка переживала перезагрузку,
   запоминаем саму разметку подборки вместе с заголовком — восстанавливать
   тогда нечего пересобирать, возвращается ровно то же. Ответы, самооценки и
   разборы учителя, как и везде, хранятся отдельно. */
function rememberP2Screen(title){
  if(!p2meta) return;
  p2meta.html = $("part2-tasks").innerHTML;
  p2meta.title = $("part2-title").textContent;
  p2meta.intro = $("part2-intro").innerHTML;
  p2meta.shortTitle = title;
  beginNewWork();  // отдельная работа: прежняя остаётся в истории
  clearCurrentTest();          // прежняя незавершённая попытка заменяется этой
  /* Экран части 2 показывают уже после этого вызова, а сохранение
     узнаёт подборку именно по открытому экрану. Сохраняем следующим
     тактом — иначе подборка попадала в «Мои работы» только после
     первого набранного символа, а не сразу, как билет. */
  setTimeout(saveCurrentTest, 0);
}
function saveCurrentTest(){
  try{
    const t = state.test;
    const screen = currentScreenId();
    /* подборка части 2 без билета — сохраняем её отдельно */
    if(!t && screen === "screen-part2" && p2meta && p2meta.html){
      const snapP2 = {
        v: 1, id: state.workId || (state.workId = newWorkId()),
        at: Date.now(), build: BUILD, subject: state.subject,
        screen: "screen-part2", p2only: true,
        p2: { meta: p2meta, scores: part2Scores, ai: part2AiScores, aiOff: part2AiOff,
              aiAns: part2AiAnswer, aiRaw: part2AiRaw, texts: part2TextsSafe() }
      };
      store.set(CUR_KEY, JSON.stringify(snapP2));
      workTouch(snapP2);
      if(savePillState !== "ok" || worksPending.size) savePill("local");
      return;
    }
    if(!t || !["screen-test","screen-review","screen-part2"].includes(screen)) return;
    const snap = {
      v: 1, id: state.workId || (state.workId = newWorkId()),
      at: Date.now(), build: BUILD,
      subject: state.subject, screen,
      test: t,
      /* На экране разбора и части 2 клетки уже выгружены ради памяти,
         поэтому ответы берём из билета, куда их положила проверка. */
      answers: screen === "screen-test" ? collectAnswers() : (t.answers || {}),
      secondsLeft: state.timerId ? state.secondsLeft : 0,
      part1Result,
      /* Пока ученик дорешивает часть 1, разметки части 2 на странице нет,
         и собрать её тексты из полей нельзя — они бы записались пустыми.
         Берём отложенную копию. */
      p2: (screen !== "screen-part2" && p2Stash()) ? p2Stash()
        : p2meta ? {
        meta: p2meta, scores: part2Scores, ai: part2AiScores, aiOff: part2AiOff,
        aiAns: part2AiAnswer, aiRaw: part2AiRaw, texts: part2TextsSafe()
      } : null
    };
    store.set(CUR_KEY, JSON.stringify(snap));
    workTouch(snap);
    if(savePillState !== "ok" || worksPending.size) savePill("local");
  }catch(e){ /* переполнение хранилища не должно ломать решение билета */ }
}
function scheduleSaveCurrent(){
  savePill("busy");
  clearTimeout(curSaveTimer);
  curSaveTimer = setTimeout(saveCurrentTest, 800);
}
function loadCurrentTest(){
  try{
    const d = JSON.parse(store.get(CUR_KEY) || "null");
    if(!d || d.v !== 1) return null;
    if(d.p2only){ return (d.p2 && d.p2.meta && d.p2.meta.html) ? d : null; }
    if(!d.test || !Array.isArray(d.test.questions)) return null;
    return d;
  }catch(e){ return null; }
}
function clearCurrentTest(){ clearTimeout(curSaveTimer); store.del(CUR_KEY); }

/* Разложить сохранённые ответы части 1 по клеткам. */
function applyAnswers(ans){
  for(const q of state.test.questions){
    const val = ans[q.id];
    if(val == null) continue;
    if(q.type === "word"){
      const el = document.querySelector(`.word-input[data-q="${CSS.escape(q.id)}"]`);
      if(el) el.value = val;
      continue;
    }
    const row = document.querySelector(`.cells[data-q="${CSS.escape(q.id)}"]`);
    if(!row) continue;
    const chars = String(val).split("");
    if(row.dataset.grow === "1"){ while(row.querySelectorAll(".cell").length < chars.length) addCell(row); }
    const cells = [...row.querySelectorAll(".cell")];
    cells.forEach((c,i)=>{ const ch = chars[i]; c.value = (ch && ch !== BLANK) ? ch : ""; });
    syncCells(row);
  }
  updateProgress();
}
/* Пересобрать результаты части 1 из сохранённых ответов, НЕ трогая статистику:
   баллы за часть 1 были записаны в момент проверки. */
function reviewResultsFrom(ans){
  let got = 0, max = 0;
  const results = state.test.questions.map(q=>{
    const r = grade(q, ans[q.id]);
    got += r.pts; max += q.points;
    return { q, user: ans[q.id], ...r };
  });
  return { results, got, max };
}
/* Вернуть тексты, самооценки и разборы учителя в уже построенную разметку части 2. */
function restorePart2State(p2){
  p2meta = p2.meta;
  part2Scores = p2.scores || {};
  part2AiScores = p2.ai || {};
  part2AiAnswer = p2.aiAns || {};
  part2AiRaw = p2.aiRaw || {};
  part2AiOff = p2.aiOff || {};
  for(const it of p2meta.items){
    const area = $("p2-ans-" + it.key);
    if(area && p2.texts && p2.texts[it.key] != null){
      area.value = p2.texts[it.key];
      area.dataset.prev = area.value;
      p2UpdateCounter(area);
    }
    if(part2Scores[it.key] != null){
      const row = $("score-" + it.key);
      if(row) row.querySelectorAll(".sc-btn").forEach((b,i)=>{
        b.classList.toggle("on", i === part2Scores[it.key]);
        b.setAttribute("aria-pressed", i === part2Scores[it.key] ? "true" : "false");
      });
    }
    if(part2AiRaw[it.key]){
      /* Страницу закрыли посреди отправки заявки — отметка «отправляем»
         осталась в снимке. Снимаем её, иначе заявка зависнет навсегда. */
      delete part2AiRaw[it.key]._disputeBusy;
      renderAiResult(it.key, part2AiRaw[it.key]);
      /* Недошедшую заявку сразу пробуем отправить ещё раз. */
      if(part2AiRaw[it.key]._disputePending) setTimeout(() => aiDisputeDeliver(it.key), 1500);
    }
    p2Status(it.key);
    refreshAiGrade(it.key);
    refreshAiButton(it.key);
  }
  updatePart2Total();
  if(p2meta.savedSnapshot){
    const el = $("p2-saved");
    if(el){ el.style.display = ""; el.className = "p2-saved"; el.textContent = "Результат сохранён"; }
  }
}
function restoreCurrentTest(d){
  clearInterval(state.timerId);
  state.subject = d.subject || state.subject;
  /* Продолжаем ту же работу, а не заводим новую: иначе в истории
     появлялся бы дубль на каждое возвращение к билету. */
  state.workId = d.id || newWorkId();

  /* Подборка части 2 без билета: «Графики», «Часть 2 по номеру». */
  if(d.p2only){
    state.test = null; part1Result = null;
    $("part2-tasks").innerHTML = d.p2.meta.html;
    $("part2-title").textContent = d.p2.meta.title || "Часть 2";
    $("part2-intro").innerHTML = d.p2.meta.intro || "";
    $("p2-back").style.display = "none";
    $("p2-saved").style.display = "none";
    const allBtn = $("p2-all");
    if(allBtn){ allBtn.textContent = "Раскрыть все пояснения"; allBtn.setAttribute("aria-expanded","false"); }
    restorePart2State(d.p2);
    show("screen-part2");
    window.scrollTo(0,0);
    announce("Незавершённая подборка части 2 восстановлена");
    return;
  }

  state.test = d.test;
  /* Отметка «часть 2 собрана на странице» в снимке — про прошлую страницу.
     После перезагрузки на этой странице не собрано ничего; поверив отметке,
     переход к части 2 открывал пустой экран. */
  state.test.p2built = false;
  part1Result = d.part1Result || null;
  part2Scores = {}; part2AiScores = {}; part2AiAnswer = {}; part2AiRaw = {}; part2AiOff = {}; p2meta = null;
  /* Часть 2 уже начата, а билет открывается не на ней — на решении
     части 1 (ученик вернулся её дорешать) или на разборе части 1 (дорешал,
     или просто нажал «← Вернуться к части 1»). В любом из этих случаев
     откладываем часть 2: она вернётся на место при переходе к ней. */
  p2StashSet((d.screen !== "screen-part2" && d.p2) ? d.p2 : null);

  if(d.screen === "screen-test"){
    state.test.finished = false;
    renderTest();
    applyAnswers(d.answers || {});
    startTimer(d.secondsLeft > 0 ? d.secondsLeft : 0);
    show("screen-test");
  }else{
    state.test.finished = true;
    const { results, got, max } = reviewResultsFrom(d.answers || {});
    renderReview(results, got, max, false, true);
    if(d.screen === "screen-part2" && d.p2 && state.test.part2){
      state.test.p2built = false;
      buildPart2(state.test);            // заново строит разметку и задаёт p2meta
      state.test.p2built = true;
      restorePart2State(d.p2);           // возвращаем ту же попытку и её снимок сохранения
      releaseReviewScreen();
      show("screen-part2");
    }else{
      releaseTestScreen();
      show("screen-review");
    }
  }
  window.scrollTo(0,0);
  announce("Незавершённый билет восстановлен");
}
/* Плашка на главной кабинета. Диалогом не спрашиваем: ученик мог открыть
   тренажёр просто посмотреть статистику. */
function renderResume(){
  const boxes = ["resume-box", "resume-box-l"].map($).filter(Boolean);
  if(!boxes.length) return;
  const hide = () => boxes.forEach(b => { b.style.display = "none"; b.innerHTML = ""; });
  const d = loadCurrentTest();
  /* Пробный билет восстанавливаем и без доступа: это те же сорок пять минут работы. */
  const allowed = d && (d.p2only ? ownedSubjects.includes(d.subject) : (d.test.demo || ownedSubjects.includes(d.subject)));
  if(!allowed){ hide(); return; }
  const t = d.test;
  const what = d.p2only ? (d.p2.meta.shortTitle || "Подборка части 2")
             : t.demo ? "Пробный билет"
             : t.variant ? ("Вариант №" + t.varNo)
             : ("Билет из " + t.questions.length + " заданий");

  /* Сохранённую работу из хранилища не убираем: разбор преподавателя
     приходит на следующий день и открывается в том же билете. Но и
     называть её «незавершённой» нельзя — ученик нажал «сохранить» и
     видит на главной, будто ничего не произошло. */
  const done = !!(d.p2 && d.p2.meta && (d.p2.meta.saved || d.p2.meta.savedSnapshot));
  const snap = done ? d.p2.meta.savedSnapshot : null;

  /* Отправленную преподавателю работу показываем по её состоянию:
     ждёт проверки или проверена. Иначе ученик не понимает, чего ждать,
     и открывает билет наугад. */
  const work = done && !d.p2only
    ? tutorWorkByKeys((d.p2.meta.items || []).map(i => i.key))
    : null;
  const waiting = !!(work && work.status !== "done");
  const checked = !!(work && work.status === "done");

  /* Если часть 1 этого билета не выполнялась, об этом надо сказать прямо
     на карточке: иначе «билет сохранён» выглядит как законченная работа. */
  const p1skipped = !d.p2only && !!(d.part1Result && d.part1Result.skipped);
  const p1note = p1skipped ? "часть 1 не выполнена · " : "";
  const where = d.p2only ? (p2SnapScored(d) + " из " + d.p2.meta.items.length + " оценено")
             : checked ? (p1note + "часть 2 — " + (work.score == null ? "—" : work.score) +
                          " из " + (work.maxScore == null ? (snap ? snap.max : "?") : work.maxScore) +
                          " от преподавателя")
             : done ? (p1note + (snap ? ("часть 2 — " + snap.got + " из " + snap.max) : "часть 2 сохранена"))
             : d.screen === "screen-part2" ? (p1note + "часть 2")
             : d.screen === "screen-review" ? "разбор части 1" : "часть 1";
  const when = new Date(d.at).toLocaleString("ru-RU", { day:"numeric", month:"long", hour:"2-digit", minute:"2-digit" });

  const title = checked ? "Проверено преподавателем"
              : waiting ? "Ждёт проверки преподавателя"
              : done ? (d.p2only ? "Подборка сохранена" : "Билет сохранён")
              : (d.p2only ? "Незавершённая подборка" : "Незавершённый билет");

  const note = checked ? "Откройте, чтобы прочитать разбор по каждому заданию."
             : waiting ? "Разбор появится в этом же билете — обычно в течение суток."
             : done ? "Результат уже в статистике. Откройте, чтобы вернуться к ответам и эталону."
             : "";

  const mood = checked ? " done" : waiting ? " waiting" : done ? " done" : "";

  const html = `<div class="resume-card${mood}">
      <div><b>${title}</b><span>${esc(what)} · ${where} · ${esc(when)}</span>${
        note ? `<span class="resume-note">${note}</span>` : ""
      }</div>
      <div class="nav-links" style="margin:0">
        <button class="btn" type="button" onclick="resumeTest()">${done ? "Открыть" : "Продолжить"}</button>
        ${waiting ? "" :
          `<button class="btn secondary" type="button" onclick="dropResume()">${done ? "Убрать" : "Начать заново"}</button>`}
      </div>
    </div>`;
  boxes.forEach(b => { b.style.display = ""; b.innerHTML = html; });
}
function p2SnapScored(d){
  const sc = d.p2.scores || {}, ai = d.p2.ai || {};
  return d.p2.meta.items.filter(it => ai[it.key] != null || sc[it.key] != null).length;
}
function resumeTest(){
  const d = loadCurrentTest();
  if(!d){ renderResume(); return; }
  restoreCurrentTest(d);
}
function dropResume(){
  const d = loadCurrentTest();
  const done = !!(d && d.p2 && d.p2.meta && (d.p2.meta.saved || d.p2.meta.savedSnapshot));
  /* Сохранённую работу убираем без страшилок: результат уже в
     статистике, теряются только ответы и разбор на экране. */
  const msg = done
    ? "Убрать с главной?\n\nРезультат останется в статистике. Ответы и разбор по этому билету больше не откроются."
    : (d && d.p2only)
      ? "Незавершённая подборка будет удалена вместе с ответами. Начать заново?"
      : "Незавершённый билет будет удалён вместе с ответами. Начать заново?";
  if(!confirm(msg)) return;
  clearCurrentTest();
  renderResume();
}

function show(id){
  /* Полоса части 2 живёт только на своём экране: на главной она
     перекрывала бы низ страницы ни за чем. */
  if(id !== "screen-part2") document.body.classList.remove("p2-bar-on");
  for(const s of SCREENS) $(s).classList.toggle("hidden", s!==id);
  const pill = $("save-pill");
  if(pill) pill.style.display = (savePillState && (id === "screen-test" || id === "screen-part2")) ? "" : "none";
  syncHeaders(id);
  setDocTitle(id);
  const timerBox = $("timer");
  if(id !== "screen-test" && timerBox){ /* таймер виден только на решении */
    timerBox.style.display = "none";
    const off = $("timer-off"); if(off) off.style.display = "none";
  } else if(id === "screen-test" && state.timerId && timerBox && state.secondsLeft > 0){
    timerBox.style.display = "block";
    const off = $("timer-off"); if(off) off.style.display = "";
  }
}
function goHome(){
  clearInterval(state.timerId);
  $("timer").style.display="none";
  releaseAllScreens();
  if(!ownedSubjects.length){ backToShop(); return; }
  const msg = $("stats-msg"); if(msg) msg.textContent = "";
  renderHome();
  show("screen-home");
  window.scrollTo(0,0);
}
function backToShop(){
  clearInterval(state.timerId);
  $("timer").style.display="none";
  releaseAllScreens();
  renderLanding();
  show("screen-landing");
  window.scrollTo(0,0);
}

(async function init(){
  console.info("Тренажёр ЕГЭ, сборка " + BUILD);
  const params = new URLSearchParams(location.search);
  await loadCatalog();
  packInit();                 // блок «на класс»: цену и границы даёт сервер
  await tryRestoreSession();
  worksQueueFromStorage();    // неотправленные работы — снова в очередь
  renderLanding();
  show("screen-landing");
  if(params.get("paid") === "1"){
    const el = $("code-msg");
    if(el){ el.textContent = "Оплата обрабатывается. Код придёт на email в течение минуты — введите его здесь или перейдите по ссылке из письма."; el.className = "code-msg ok"; }
    history.replaceState(null, "", location.pathname);
    setTimeout(()=>goSec("login"), 300);
  } else if(params.get("tutorpaid") === "1"){
    history.replaceState(null, "", location.pathname);
    /* Проверки начисляет вебхук — обычно за несколько секунд. */
    await syncTutor(true);
    if(tutor.left <= 0) setTimeout(()=>syncTutor(true), 6000);
    const el = $("code-msg");
    if(el){
      el.textContent = tutor.left > 0
        ? `Оплата прошла. Проверок у преподавателя доступно: ${tutor.left}. Откройте тренажёр и отправляйте работы.`
        : "Оплата обрабатывается. Проверки появятся в течение минуты — откройте тренажёр и обновите страницу, если их пока не видно.";
      el.className = "code-msg ok";
    }
  } else if(params.get("extrapaid") === "1"){
    history.replaceState(null, "", location.pathname);
    /* Дополнительные проверки начисляет вебхук — обычно за несколько секунд. */
    await syncTutor(true);
    if(tutor.extraLeft <= 0) setTimeout(()=>syncTutor(true), 6000);
    const el = $("code-msg");
    if(el){
      el.textContent = tutor.extraLeft > 0
        ? `Оплата прошла. Дополнительных проверок у преподавателя: ${tutor.extraLeft}. Откройте тренажёр и отправляйте работы.`
        : "Оплата обрабатывается. Дополнительные проверки появятся в течение минуты — откройте тренажёр и обновите страницу, если их пока не видно.";
      el.className = "code-msg ok";
    }
  } else if(params.get("aipaid") === "1"){
    history.replaceState(null, "", location.pathname);
    /* Проверки прибавляются вебхуком, обычно за несколько секунд. */
    /* Сборка 909: после оплаты уточняем только AI-остаток; прогресс уже загружен при входе. */
    await syncAiFromServer(true);
    if(aiLeft() <= 0){
      setTimeout(async ()=>{ await syncAiFromServer(true); refreshAiLabels(); renderVirtualTeacher(); broadcastAi(); }, 6000);
    }
    const el = $("code-msg");
    if(el){
      el.textContent = aiLeft() > 0
        ? `Оплата прошла. Проверок у виртуального учителя доступно: ${aiLeft()}. Откройте тренажёр и продолжайте.`
        : "Оплата обрабатывается. Проверки появятся в течение минуты — откройте тренажёр и обновите страницу, если их пока не видно.";
      el.className = "code-msg ok";
    }
  } else if(params.get("packpaid") === "1"){
    history.replaceState(null, "", location.pathname);
    /* Коды выдаёт вебхук и сразу отправляет письмом. На сайте их не
       показываем: письмо — единственная копия, и так покупателю
       сразу ясно, где их искать. */
    const el = $("code-msg");
    if(el){
      el.textContent = "Оплата обрабатывается. Все коды придут одним письмом в течение минуты — сохраните его.";
      el.className = "code-msg ok";
    }
    setTimeout(()=>goSec("price"), 300);
  } else if(params.get("demo") === "1"){
    history.replaceState(null, "", location.pathname);
    startDemo();
  } else if(location.hash === "#sec-login" || location.hash === "#sec-price" || location.hash === "#sec-faq"){
    const key = location.hash === "#sec-price" ? "price" : location.hash === "#sec-faq" ? "faq" : "login";
    setTimeout(()=>goSec(key), 200);
  }
  /* Вкладку могут закрыть или выгрузить в любой момент — записываем сразу. */
  window.addEventListener("pagehide", saveCurrentTest);
  document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState === "hidden") saveCurrentTest(); });
  $("code-input").addEventListener("keydown", e => { if(e.key === "Enter") applyCode(); });
  $("pay-email").addEventListener("keydown", e => { if(e.key === "Enter") goPay(); });
  $("nm-input").addEventListener("keydown", e => { if(e.key === "Enter") saveName(); });
})();
