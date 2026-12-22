"use strict";
/* ======================================================================
 * Lab 마을 — 규칙 계산 (village-rules.js)  · build 는 village.html 이 ?v= 로 붙여 부른다
 * 2026-12-16 [stated] "유지보수 … 3번(village.html 쪼개기) 진행 … 무료 한도를 절대 간과하거나 넘어서면 안됩니다"
 *  - 화면(그리기·애니메이션·패널)은 village.html, **누가 무엇을 하는가(말풍선·감옥·바쁨·QA·시네마·나무)** 는 이 파일.
 *  - 브라우저에서는 village.html 의 본 스크립트와 **전역을 공유**하는 일반 <script> 다(모듈 아님).
 *    그래서 이 파일 최상위에서는 village.html 쪽 값(STATE·ORG·ME …)을 **읽지 않는다** — 함수 안에서만 쓴다.
 *  - 노드에서도 그대로 읽혀서 test/village_regress.js 가 화면 없이 규칙만 검사한다.
 *  - 무료 한도: 주소에 ?v=<빌드> 가 붙고 워커가 1년 캐시(immutable)로 내려 준다 → 사람당 **빌드마다 1번**만 요청.
 * ====================================================================== */
const ymd = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const pd = s => { const [y, m, d] = String(s).split("-").map(Number); return new Date(y, m - 1, d); };
const dd = (a, b) => Math.round((pd(a) - pd(b)) / 86400000);    // a - b (일)
const md = s => s ? s.slice(5).replace("-", "/") : "—";
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/* 마을을 쓰는 Lab (2026-12-16 클라이언트 Lab 추가) — 워커·index.html 의 VILLAGE_LABS 와 같은 목록.
   [stated] "클라이언트 lab에서도 사용하고 싶다는데 … 나는 관리자라서 그것도 들어갈 수 있어야하고 클라이언트 Lab lead는 지시할 수 있어야되"
   → 주소 ?lab=<Lab 이름>. 소속 Lab 만 열리고, 마스터·부관리자는 모든 Lab 을 고를 수 있다. */
/* ⚙ 실제 값은 deploy/village.json 한 곳 — 부팅 때 읽어 아래 변수를 덮는다(2026-12-16 [stated] "설정 한 곳으로 모으기").
   여기 값은 파일을 못 읽었을 때만 쓰는 비상용. */
let VILLAGE_LABS = ["BR 기획 1 Lab", "BR 클라이언트 Lab", "시네마 Production Lab"];
let PLAN_LAB = "BR 기획 1 Lab";                                  // 🧪 Lab 일정(labPlan)을 쓰는 Lab
/* 시네마 마을(2026-12-16) — [stated] "이 기반으로 시네마 마을도 만들어주세요" (분류 「시네마」 = 트렐로 시퀀스 제작 보드)
   말풍선은 부서 일정이 아니라 **시네마 Task 의 카드 멤버**로 뜬다(아래 addCine). */
let CINE_LAB = "시네마 Production Lab";
/* 명부에 Lab 직속으로 안 잡힌 Lab Lead (워커 VILLAGE_LEAD_EXTRA 와 같은 목록) — Lab 본부 집에 산다
   [stated] 2026-12-16 "현재 시네마 lab lead는 이동준입니다." */
let VILLAGE_LEAD_EXTRA = { "시네마 Production Lab":["samryudan@vicgamestudios.com"] };
const isCineLab = () => LAB_ROOT_NAME === CINE_LAB;
/* 모든 마을을 볼 수 있는 상위 직책자 — 역할(권한)과 무관하게 이메일로 연다. index.html 의 VILLAGE_ALL 과 같은 목록.
   [stated] 2026-12-16 "상위 직책자인 본부장님 이동준도 특별하게 모든 마을을 볼 수 있도록" */
let VILLAGE_ALL = ["samryudan@vicgamestudios.com"];   // 이동준 (BR Studio 총괄PD)
/* 마을에서 뺄 Cell(명부 부서 이름 그대로) — [stated] 2026-12-18 "기획 1 Lab 마을에서 콘텐츠 셀은 제거해줘 없어질 부서야" */
let VILLAGE_HIDE_CELLS = ["BR 기획 콘텐츠 Cell"];
async function loadVillageCfg(){
  try{
    const r = await fetch("/village.json?v=" + BUILD, { credentials:"same-origin" }); if(!r.ok) return;
    const c = await r.json(); if(!c || !Array.isArray(c.labs) || !c.labs.length) return;
    VILLAGE_LABS = c.labs.map(String);
    if(c.cineLab) CINE_LAB = String(c.cineLab);
    if(c.planLab) PLAN_LAB = String(c.planLab);
    VILLAGE_LEAD_EXTRA = (c.leadExtra && typeof c.leadExtra === "object") ? c.leadExtra : {};
    VILLAGE_ALL = Array.isArray(c.viewAll) ? c.viewAll.map(e => String(e).toLowerCase()) : [];
    if(Array.isArray(c.hideCells)) VILLAGE_HIDE_CELLS = c.hideCells.map(String);
  }catch(_){}
}
let LAB_ROOT_NAME = VILLAGE_LABS[0];
const labShort = n => n === CINE_LAB ? "시네마" : String(n || "").replace(/^BR\s*/, "").replace(/\s*Lab$/, "").trim();
const POLL_ACTIVE = 20000, POLL_IDLE = 60000, IDLE_AFTER = 5 * 60000, TICK = 3000;
const VOLW = { xl:3, l:2, m:1, s:0.5 };                 // [stated] 바쁨 = 볼륨 가중 점수
const MODE_OF = sc => sc <= 0 ? "stand" : sc <= 1 ? "stroll" : sc < 3 ? "walk" : "run";
/* [stated] 2026-12-16 "바쁨 점수는 일감 개수로 판단합시다" — 볼륨(VOLW)은 더 이상 바쁨에 쓰지 않는다.
   0 서 있음 · 1 서성임 · 2 걸음 · 3개 이상 제자리 질주. 「예정」·「일정 미정」은 세지 않는다. */
const busyOf = items => items.filter(x => !x.soon && !x.nos).length;
const MODE_TXT = { run:"제자리에서 헉헉대며 질주 중", walk:"걸어다니는 중", stroll:"천천히 서성이는 중", stand:"서 있음" };
/* 말풍선·패널 머리 글자 — [stated] 2026-12-16 "p3, p5와 같은 용어는 한글 기준 2글자로 재명명" */
const TAG = { 1:"경고", 2:"인계", 3:"임박", 4:"막힘", 5:"진행", 6:"여유", 7:"미정" };
const TIER = {
  1:{ name:"경고", desc:"마감 오늘·지남 = 빨간 깜빡임 · D-1 = 주황 — 둘 다 맨 위 고정 · 그 밖에 보드 마감과 다름", bg:"#dc2626", c:["#fee2e2","#7f1d1d","#b91c1c","solid"] },
  2:{ name:"조립 인계", desc:"내가 기획한 일감의 개발 마감 D-2 이내", bg:"#c2410c", c:["#ffedd5","#7c2d12","#c2410c","dashed"] },
  3:{ name:"마감 임박", desc:"마감 D-3 이내", bg:"#b45309", c:["#fef3c7","#78350f","#b45309","solid"] },
  4:{ name:"막힘 · 리뷰 요청", desc:"본인이 올린 신호 (4단계에서 열림)", bg:"#0f766e", c:["#ccfbf1","#134e4a","#0f766e","solid"] },
  5:{ name:"진행 · 예정", desc:"나머지 이번 주 일감 (마감 가까운 순) · 아직 시작 전이면 「예정」", bg:"#4b5563", c:["#fffaf0","#2a1a08","#3d2614","solid"] },
  7:{ name:"일정 미정", desc:"담당인데 부서 일정이 「일정 미정」인 일감 — 리더와 일정을 정하세요 (감옥 판정에서 빠지므로 드러낸다)", bg:"#7c3aed", c:["#f3e8ff","#4c1d95","#7c3aed","dashed"] },
  6:{ name:"도움 가능 · 완료", desc:"여유 신호와 완료 축하 (4단계에서 열림)", bg:"#0369a1", c:["#e0f2fe","#075985","#0369a1","solid"] },
  0:{ name:"", desc:"", bg:"#6b5e4c", c:["rgba(255,250,240,.78)","#5d5a52","#6b5e4c","dashed"] }
};

/* ---------------- 명부 ---------------- */
function orgIndex(o){
  const byId = {}, users = {}, kids = {};
  (o.depts || []).forEach(d => { byId[d.id] = d; (kids[d.parentId] = kids[d.parentId] || []).push(d); });
  Object.values(kids).forEach(a => a.sort((x, y) => (x.order || 0) - (y.order || 0)));
  (o.users || []).forEach(u => users[u.id] = u);
  const sub = id => { const out = new Set(); const walk = d => { (byId[d] && byId[d].members || []).forEach(m => out.add(m)); (kids[d] || []).forEach(k => walk(k.id)); }; walk(id); return out; };
  return { byId, users, kids, sub, depts:o.depts || [] };
}
function labRootId(){ const d = ORG.depts.find(x => x.name === LAB_ROOT_NAME); return d ? d.id : ""; }
const CELL_COLOR = { "전투":"#f87171", "시스템":"#60a5fa", "콘텐츠":"#34d399", "QA":"#fbbf24" };
function roster(){
  const rid = labRootId(); if(!rid) return null;
  const isLead = id => /lead|리드|셀장|팀장/i.test(String((ORG.users[id] || {}).resp || ""));
  const P = id => ({ name:(ORG.users[id] || {}).name || "", lead:isLead(id), email:(ORG.users[id] || {}).email || "" });
  const extraIds = (VILLAGE_LEAD_EXTRA[LAB_ROOT_NAME] || []).map(e => Object.keys(ORG.users).find(id => String(ORG.users[id].email || "").toLowerCase() === e)).filter(Boolean);
  const lead = Array.from(new Set((ORG.byId[rid].members || []).concat(extraIds))).map(P).filter(m => m.name).map(m => (m.lead = true, m));
  const cells = (ORG.kids[rid] || []).filter(d => !VILLAGE_HIDE_CELLS.includes(String(d.name || "").trim())).map(d => {
    const short = String(d.name || "").replace(/^BR\s*/, "").replace(/^(기획|클라이언트|시네마)\s*/, "").replace(/\s*Cell$/, "").trim();
    const ms = [...ORG.sub(d.id)].map(P).filter(m => m.name);
    ms.sort((a, b) => (b.lead ? 1 : 0) - (a.lead ? 1 : 0));
    return { id:d.id, short, color:CELL_COLOR[short] || "", members:ms };
  }).filter(c => c.members.length);
  const PAL = ["#f87171", "#60a5fa", "#34d399", "#fbbf24", "#f472b6", "#22d3ee"];   // 이름표에 없는 Cell 은 순서대로
  cells.forEach((c, i) => { if(!c.color) c.color = PAL.filter(x => !cells.some(o => o.color === x))[0] || PAL[i % PAL.length]; });
  return { lead, cells };
}

/* ---------------- 오늘 하는 일 (규칙) ---------------- */
/* 보드와 같은 판정: 트랙별 상태 목록의 done 플래그 + QA 단계(일반 말풍선에서는 빼고 QA Cell 규칙으로 따로 본다)
   ⚠⚠ **「검증」을 완료로 보면 안 된다** (2026-12-16 제보: "조립1에 배치돼 있고 12/16 마감인데 마을에 안 보인다").
   예전엔 `/qa|검증/i` 였는데 보드의 **「검증 및 조립」은 조립이 한창인 단계**다 — 그 상태로 넘어간 일감이
   통째로 마을에서 사라져 **조립 담당이 아무 데도 안 보였다**(M11 2건·M12 14건 규모).
   ⚠ 똑같은 함정을 2026121606 에 QA 쪽에서 한 번 밟고 `isQaStage` 만 고쳤는데 여기가 남아 있었다.
     → 이제 **판정을 `isQaStage` 하나로 모은다.** 「QA」가 들어간 이름만 QA 단계다. 규칙을 두 곳에 두지 말 것. */
const isQaName = s => /qa/i.test(String(s || ""));
const isDoneT = t => { const l = ((STATE.trackStatuses || {})[t.track] || []).find(x => x.key === t.status); return !!(l && l.done) || isQaStage(t); };
let MS = null;                                          // 선택한 마일스톤 id ("" = 전체). null = 아직 안 정함 → 진행 중인 것
const inMs = t => !MS || t.milestoneId === MS;
const visible = t => t && t.trelloCardId && !t.trelloClosed && !isDoneT(t) && inMs(t);
/* 보드와 같은 규칙 — ⚠ seg.sched===false(「일정 미정」)인 칸에는 예전 날짜가 남아 있을 수 있다.
   그걸 일정으로 읽으면 몇 달 전 날짜가 마감으로 잡혀 「마감 지남」이 쏟아진다(2026-12-15 실제 증상). */
const hasSched = seg => !!(seg && seg.on && seg.sched !== false);
function rangeOf(seg, name){
  if(!hasSched(seg)) return null;
  const own = seg.asgSched && seg.asgSched[name];
  if(own && YMD.test(own.sd || "") && YMD.test(own.ed || "")) return { sd:own.sd, ed:own.ed };
  if(YMD.test(seg.sd || "") && YMD.test(seg.ed || "")) return { sd:seg.sd, ed:seg.ed };
  return null;
}
/* 주말 날짜는 보드처럼 가장 가까운 영업일로 맞춰 비교한다(토→금, 일→월) — 같은 날을 「다르다」고 하지 않게 */
const snapWd = s => { const d = pd(s), w = d.getDay(); if(w === 6) d.setDate(d.getDate() - 1); if(w === 0) d.setDate(d.getDate() + 1); return ymd(d); };
/* 보드 labDiff 와 같은 판정: 그 사람이 담당인 부서(기획 우선) 하나만 보고, 마감일만 비교한다 */
function labDiffOf(t, who, ed){
  const D = t.depts || {}, keys = Object.keys(D).filter(k => D[k] && D[k].on && (D[k].assignees || []).includes(who));
  if(!keys.length) return "보드에 담당자로 없음";
  const seg = D[keys.includes("기획") ? "기획" : keys[0]], r = rangeOf(seg, who);
  if(!r) return "";                                         // 보드 일정 미정 = 비교할 마감이 없다(경고 아님)
  return snapWd(r.ed) !== snapWd(ed) ? "보드 마감 " + md(r.ed) + " · Lab " + md(ed) : "";
}
function boardRanges(t, name){            // 그 사람이 담당자로 들어간 부서 칸(완료 아닌 것)의 기간
  const D = t.depts || {}, out = [];
  Object.keys(D).forEach(k => { const g = D[k]; if(!g || !g.on || asgDone(g, name) || !(g.assignees || []).includes(name)) return; const r = rangeOf(g, name); if(r) out.push(Object.assign({ dep:k }, r)); });
  return out.sort((a, b) => (a.dep === "기획" ? -1 : 0) - (b.dep === "기획" ? -1 : 0));
}
/* 그 사람 몫이 끝났는가 — 그 사람이 담당자인 부서 칸이 전부 ✓(seg.done)이면 끝난 것.
   [stated] 2026-12-15 "기획 및 조립 일정이 완료 처리되었는데 말풍선이 노출" → Lab 일정 막대가 남아 있어도 숨긴다.
   담당 칸이 하나도 없으면(보드에 이름 없음) 판단할 근거가 없으니 숨기지 않는다. */
/* 보드 asgDone 과 같은 규칙 — 부서 완료(seg.done) 이거나, **개별 일정을 가진 사람의 개별 완료**(asgSched[이름].done).
   ⚠ 2026-12-15 사고: seg.done 만 봐서, 담당자별로 ✓ 한 일감이 계속 「오늘 마감」으로 떴다. */
function asgDone(seg, name){
  if(!seg) return false;
  if(seg.done) return true;
  const m = seg.asgSched && seg.asgSched[name];
  return !!(m && YMD.test(m.sd || "") && YMD.test(m.ed || "") && m.done);
}
function myPartDone(t, who){
  const D = t.depts || {}, mine = Object.keys(D).filter(k => D[k] && D[k].on && (D[k].assignees || []).includes(who));
  return mine.length > 0 && mine.every(k => asgDone(D[k], who));
}
/* 🧪 Lab 배치(labPlan)가 끝났는가 — Lab 일정은 **기획 1 Lab 의 기획 배치**다.
   [stated] 2026-12-22 "이동관 일감 중에 무기 각성 필요 재료는 기획 완료 체크했는데도 아직도 오늘 마감이 노출"
   ⚠ 예전엔 myPartDone(담당 부서 칸 **전부** ✓)만 봐서, 기획은 ✓ 했어도 같은 사람이 조립 등 다른 칸에도
     담당으로 있으면 Lab 배치가 계속 「오늘 마감」으로 떴다. 이제 기획 칸 기준으로 본다(labDiffOf 와 같은 칸).
   - 기획 칸이 부서 완료(✓)면 끝 — 그 사람이 기획 담당 명단에 없어도
   - 그 사람이 기획 담당이면 그 사람의 기획 완료(부서 또는 개별 ✓)로 판단
   - 기획 칸에 이름이 없으면 예전처럼 담당 칸 전부로 판단 */
function labPartDone(t, who){
  const P = (t && t.depts || {})["기획"];
  if(P && P.on && P.done) return true;
  if(P && P.on && (P.assignees || []).includes(who)) return asgDone(P, who);
  return myPartDone(t, who);
}
const isAsm = k => /^조립/.test(k), isPlan = k => k === "기획";
function handoff(t, today){                  // 내가 기획한 일감의 개발 현황 + 조립 인계
  const D = t.depts || {};
  const dev = Object.keys(D).filter(k => !isPlan(k) && !isAsm(k) && D[k] && D[k].on);
  if(!dev.length) return null;
  const st = dev.map(k => { const g = D[k], on = hasSched(g); const s = g.done ? "done" : (on && YMD.test(g.sd || "") && g.sd <= today ? "doing" : "todo"); return { k, s, ed:on ? (g.ed || "") : "" }; });
  const ends = st.map(x => x.ed).filter(e => YMD.test(e)).sort(); const devEnd = ends[ends.length - 1] || "";
  const asm = Object.keys(D).filter(k => isAsm(k) && D[k] && D[k].on).map(k => ({ k, who:(D[k].assignees || []).join("·") || "담당 미정", sd:hasSched(D[k]) ? (D[k].sd || "") : "" }));
  const allDone = st.every(x => x.s === "done");
  const left = devEnd ? dd(devEnd, today) : null;
  const soon = !!devEnd && !allDone && left <= 2;
  const a0 = asm[0];
  const txt = devEnd ? ("개발 마감 " + md(devEnd) + " (" + (left < 0 ? "지남 " + (-left) + "일" : "D-" + left) + ")" + (a0 ? " → " + a0.k + " " + a0.who + (a0.sd ? " " + md(a0.sd) + " 시작" : "") : " · 조립 부서 없음")) : "개발 일정 미정";
  return { st, devEnd, left, soon, txt, done:st.filter(x => x.s === "done").length, total:st.length };
}
function model(){
  const today = ymd(new Date());
  const R = roster(); if(!R) return null;
  const tasks = new Map((STATE.tasks || []).map(t => [t.id, t]));
  // 🧪 Lab 일정(labPlan)은 기획 1 Lab 전용 — 다른 Lab 은 보드 일정(부서 담당·일정)만으로 본다
  const lab = (LAB_ROOT_NAME === PLAN_LAB && STATE.labPlan && STATE.labPlan.items || []).filter(it => it && it.who && YMD.test(it.sd || "") && YMD.test(it.ed || ""));
  const people = [];
  /* 이번 주(월~일) — [stated] 2026-12-16 "이번주 기준의 일감들은 모두 보여주었으면 합니다. 물론 완료된 것은 제외"
     예전엔 「오늘이 막대 안」만 보였다. 이제 이번 주에 걸친 일감 전부 + (보드) 마감이 지난 미완료. 시작 전 = 「예정」.
     바쁨 점수는 **이미 시작한 것만** 센다 — 다음 주 초 일감 때문에 월요일부터 뛰어다니면 안 된다. */
  const wkMon = (() => { const d = pd(today), w = (d.getDay() + 6) % 7; d.setDate(d.getDate() - w); return ymd(d); })();
  const wkSun = (() => { const d = pd(wkMon); d.setDate(d.getDate() + 6); return ymd(d); })();
  const add = (m, cell) => {
    if(isCineLab()) return addCine(m, cell);
    if(cell === "QA") return addQa(m, cell);
    const name = m.name, items = [], seen = new Set();
    /* ① 보드(마일스톤 웹뷰)가 **먼저**다 — [stated] 2026-12-16 "보드를 우선순위로 잡아주세요"
       ⚠⚠ 예전엔 Lab 일정이 먼저였고 **Lab 배치가 하나라도 있으면 보드를 아예 안 봤다**(`if(!fromLab)`).
         그런데 **조립 일감은 Lab 일정(labPlan)에 없다** — Lab 일정은 기획 1 Lab 자체 배치다.
         그래서 기획자가 Lab 배치를 들고 있으면 그 사람의 **보드 조립 일감이 영영 안 보였다**
         (2026-12-16 제보 「전문구 조립1 12/16 마감인데 마을에 없다」의 두 번째 원인).
       이번 주 안에 시작한 그 사람 부서 칸(완료 아닌 것) 전부. 같은 일감이면 **보드 날짜가 이긴다.** */
    (STATE.tasks || []).forEach(t => {
      if(!visible(t) || seen.has(t.id)) return;
      const r = boardRanges(t, name).find(r => r.sd <= wkSun);           // 이번 주 안에 시작(이미 시작·지남 포함)
      if(!r) return;
      seen.add(t.id); items.push({ t, src:"board", sd:r.sd, ed:r.ed, diff:"" });
    });
    /* ② 🧪 Lab 일정 — **보드에 없는 배치만** 보충한다(기획 1 Lab 전용).
       Lab 에만 있는 배치를 잃지 않으면서, 겹치는 일감은 보드 값을 쓴다. */
    lab.filter(it => it.who === name && it.sd <= wkSun && wkMon <= it.ed).forEach(it => {
      const t = tasks.get(it.taskId); if(!visible(t) || seen.has(t.id) || labPartDone(t, name)) return; seen.add(t.id);
      const diff = labDiffOf(t, name, it.ed);
      items.push({ t, src:"lab", sd:it.sd, ed:it.ed, diff });
    });
    const fromLab = items.some(x => x.src === "lab");       /* Lab 배치가 섞여 있는가(화면 꼬리표용) */
    // ④ 일정 미정 — [stated] 2026-12-16 "일정 미정 드러나게 하는 것 좋은 생각" (감옥은 마감이 있어야만 가므로, 일정을 비워 두는 쪽이 유리하지 않게)
    //    담당 부서 칸이 켜져 있고 「일정 미정」(sched===false)인데 완료가 아닌 일감. 고른 마일스톤·트렐로 카드 있는 것만(다른 말풍선과 같은 범위)
    (STATE.tasks || []).forEach(t => {
      if(!visible(t) || seen.has(t.id)) return;
      const D = t.depts || {}, k = Object.keys(D).find(k => { const g = D[k]; return g && g.on && g.sched === false && !asgDone(g, name) && (g.assignees || []).includes(name); });
      if(!k) return; seen.add(t.id); items.push({ t, src:"nosched", dep:k, sd:"", ed:"", diff:"", nos:true });
    });
    // ③ 내가 기획한 일감 — 개발 현황(조립 인계)
    const planned = (STATE.tasks || []).filter(t => visible(t) && t.depts && t.depts["기획"] && (t.depts["기획"].assignees || []).includes(name))
      .map(t => ({ t, h:handoff(t, today) })).filter(x => x.h);
    const q = [];
    items.forEach(x => {
      if(x.nos){ x.tier = 7; x.left = 999; x.hot = false; q.push({ tier:7, tag:"미정", hot:false, dd:999, task:x.t.id, t:short(x.t.name) + " · " + x.dep + " 일정 미정" }); return; }
      // [stated] 말풍선은 그 사람의 일감만 — 조립 인계는 이름표 아래 별도 배지(handBadge)로 붙인다
      // [stated] 기획·조립 일정이 D-1 부터는 무조건 말풍선 맨 위 + 빨간 경고 (오늘 마감·지남 포함)
      const left = dd(x.ed, today), hot = left <= 1, tier = (hot || x.diff) ? 1 : left <= 3 ? 3 : 5, soon = x.sd > today;
      x.tier = tier; x.left = left; x.hot = hot; x.soon = soon;
      q.push({ tier, hot, dd:left, soon, tag:(tier === 5 && soon) ? "예정" : "", task:x.t.id, t: hot ? short(x.t.name) : tier === 1 ? short(x.t.name) + " · 보드와 다름" : soon && tier === 5 ? short(x.t.name) + " · " + md(x.sd) + " 시작" : short(x.t.name) + " · D-" + left });
    });
    q.sort((a, b) => (b.hot ? 1 : 0) - (a.hot ? 1 : 0) || a.tier - b.tier || (a.soon ? 1 : 0) - (b.soon ? 1 : 0) || a.dd - b.dd);
    const score = busyOf(items);
    const hidden = (STATE.tasks || []).filter(t => t && inMs(t) && !isDoneT(t) && !(t.trelloCardId && !t.trelloClosed) && (lab.some(it => it.who === name && it.taskId === t.id && it.sd <= wkSun && wkMon <= it.ed) || boardRanges(t, name).some(r => r.sd <= wkSun && wkMon <= r.ed))).length;
    /* ⛓ 감옥 — [stated] 2026-12-16 "일정이 넘어간 사람은 각 마을마다 감옥을 추가 배치해서 넣어주세요"
       = 말풍선 대상 일감 중 마감(Lab 일정 또는 보드 부서 일정의 종료일)이 오늘보다 앞인 것이 하나라도 있으면.
       완료(✓) 처리된 칸은 애초에 대상이 아니다. QA Cell·시네마는 날짜가 없어 해당 없음. */
    const late = items.filter(x => x.left < 0);
    /* 🌳 내 조립 일감 — [stated] 2026-12-16 "김유경과 배상준은 m11 기준으로 조립일감이 남아있는데 나무로 왔다갔다 하지 않습니다"
       = 고른 마일스톤의 미완료 Task 에서 조립 부서 칸 담당이 나인데 아직 ✓ 안 한 것 (일정 유무·트렐로 연결 무관) */
    const asm = (STATE.tasks || []).filter(t => t && inMs(t) && !isDoneT(t) && Object.keys(t.depts || {}).some(k => { const g = t.depts[k]; return isAsm(k) && g && g.on && (g.assignees || []).includes(name) && !asgDone(g, name); }));
    people.push({ name, email:m.email, lead:m.lead, cell, asm, items:items.sort((a, b) => a.tier - b.tier || a.left - b.left), q, planned, score, mode:MODE_OF(score), fromLab, hidden, jail:late.length > 0, late:late.length, lateMax:late.reduce((a, x) => Math.max(a, -x.left), 0) });
  };
  /* ===== QA Cell 만 다른 규칙 (2026-12-16) =====
     [stated] "QA cell Task 상태가 QA 검증으로 넘어가 있는 티켓에서 트렐로의 체크리스트를 확인하고 배정된 QA 담당자를
              찾아서 말풍선을 노출 … QA cell 만 다른 규칙 … QA 검증에 있냐 없냐만 따지면 됩니다."
     → Lab 일정·부서 일정·마감일을 **보지 않는다.** 상태가 QA 단계 + 그 카드의 체크리스트에 이 사람이 배정 = 말풍선.
       사람 ↔ 트렐로 멤버: 「내 일감」 계정 연결(users.trello_id) 우선, 없으면 이름으로 맞춘다. */
  const addQa = (m, cell) => {
    const name = m.name, tid = qaTrelloId(m), items = [];
    if(tid) (STATE.tasks || []).forEach(t => {
      // [stated] "해당 마일스톤의" — 상단에서 고른 마일스톤만(「전체」면 전부)
      if(!t || !t.trelloCardId || t.trelloClosed || !inMs(t) || !isQaStage(t)) return;
      if(!((QAI.cards || {})[t.trelloCardId] || []).includes(tid)) return;
      items.push({ t, src:"qa", sd:"", ed:"", diff:"", tier:5, left:999, hot:false });
    });
    items.sort((a, b) => String(a.t.name).localeCompare(String(b.t.name), "ko"));
    const q = items.map(x => ({ tier:5, tag:"검증", hot:false, dd:0, task:x.t.id, t:short(x.t.name) + " · QA 검증" }));
    const score = busyOf(items);
    const qaAll = (STATE.tasks || []).filter(t => t && t.trelloCardId && !t.trelloClosed && inMs(t) && isQaStage(t));
    const qaIds = new Set(R.cells.filter(c => c.short === "QA").flatMap(c => c.members).map(qaTrelloId).filter(Boolean));
    const qaNone = qaAll.filter(t => !((QAI.cards || {})[t.trelloCardId] || []).some(id => qaIds.has(id))).length;
    people.push({ name, email:m.email, lead:m.lead, cell, items, q, planned:[], score, mode:MODE_OF(score), fromLab:false, hidden:0, qa:true,
                  qaStat: "이 마일스톤 개발 · QA 검증 " + qaAll.length + "건 · 이 중 QA 체크리스트 담당이 없는 카드 " + qaNone + "건", qaNote: QAI.ok === false ? "트렐로 카드를 읽지 못했습니다" : !tid ? "트렐로 계정을 찾지 못했습니다 — 보드 「🙋 내 일감」에서 계정 연결" : "" });
  };
  /* ===== 시네마 마을 규칙 (2026-12-16) =====
     보드 분류 「시네마」 Task(트렐로 시퀀스 제작 보드에서 자동 등록) 중 **카드 멤버에 그 사람**이 있고,
     진행 리스트(레이아웃·연출/애니메이션 제작·이펙트)에 있는 것. 날짜가 없으므로 마감 경고 대신
     **2주 넘게 카드 활동이 없으면 「정체」**. 마일스톤 라벨이 없는 카드(미지정)는 어느 마일스톤을 골라도 함께 보인다. */
  const addCine = (m, cell) => {
    const name = m.name, items = [];
    (STATE.tasks || []).forEach(t => {
      if(!cineLive(t) || !(t.cineMembers || []).includes(name)) return;
      const idle = cineIdle(t, today), stale = idle != null && idle >= 14;
      items.push({ t, src:"cine", sd:"", ed:"", diff:"", idle, tier:stale ? 3 : 5, left:999, hot:false });
    });
    items.sort((a, b) => a.tier - b.tier || (b.idle || 0) - (a.idle || 0));
    const q = items.map(x => ({ tier:x.tier, tag:x.tier === 3 ? "정체" : "진행", hot:false, dd:-(x.idle || 0), task:x.t.id, t:short(x.t.name) + " · " + cineStage(x.t) + (x.tier === 3 ? " · " + x.idle + "일" : "") }));
    const score = busyOf(items);
    people.push({ name, email:m.email, lead:m.lead, cell, items, q, planned:[], score, mode:MODE_OF(score), fromLab:false, hidden:0, cine:true });
  };
  R.lead.forEach(m => add(m, "hq"));
  R.cells.forEach(c => c.members.forEach(m => add(m, c.short)));
  // 조립 나무: 보드 「마일스톤 탭」과 같은 범위 — 그 마일스톤의 **개발 분류** 일감 전부(트렐로 유무 무관, msTasksOf 와 동일).
  // 「전체」면 자유가 아닌 마일스톤에 들어간 개발 일감 전부. 완료 = 보드 상태의 done(QA 중은 미완료).
  const fin = t => { const l = ((STATE.trackStatuses || {})[t.track] || []).find(x => x.key === t.status); return !!(l && l.done); };
  const liveMs = new Set((STATE.milestones || []).filter(m => m && !m.free).map(m => m.id));
  // 시네마 마을: 나무 = 시네마 Task(숨김 제외) 중 고른 마일스톤 + 미지정, 완료 = 트렐로 「시퀀스·다이얼로그 완료」로 옮긴 것
  const scope = isCineLab() ? (STATE.tasks || []).filter(t => t && t.track === "시네마" && !t.cineOut && !t.trelloClosed && cineInMs(t))
    : (STATE.tasks || []).filter(t => t && t.track === "개발" && (MS ? t.milestoneId === MS : liveMs.has(t.milestoneId)));
  const done = scope.filter(fin).length, msObj = (STATE.milestones || []).find(m => m && m.id === MS);
  const tree = { total:scope.length, done, stage:stageOf(done, scope.length), scope: msObj ? (msObj.name || "마일스톤") : "전체 마일스톤" };
  return { today, R, people, tree, labCount:people.filter(p => p.fromLab).length };
}
/* QA 단계 = 보드 트랙 상태 이름에 QA·검증이 들어가고 완료가 아닌 것 (보드 qaStageOf 규칙 1과 같은 이름 규칙) */
/* ⚠ 「QA」가 들어간 상태만. 2026-12-16 사고: /qa|검증/ 로 잡았더니 「검증 및 조립」(조립 단계) 46건까지 QA 로 들어가 유영호 39건이 떴다. */
/* [stated] "개발 보드에서 해당 마일스톤의 QA 검증 단계에 있는 task에 연결된 트렐로의 join된 member만" → 개발 분류만 */
const isQaStage = t => { const l = ((STATE.trackStatuses || {})[t.track] || []).find(x => x.key === t.status); return t.track === "개발" && isQaName(t.status) && !(l && l.done); };
let QAI = { ok:null, cards:{}, members:[], links:{} }, QAKEY = "";
const qaNorm = x => String(x || "").toLowerCase().replace(/\([^)]*\)/g, "").replace(/[\s()[\]{}·.\-_]/g, "");
function qaTrelloId(m){
  const linked = (QAI.links || {})[String(m.email || "").toLowerCase()]; if(linked) return linked;
  const me = qaNorm(m.name); if(!me) return "";
  const hit = (QAI.members || []).find(x => qaNorm(x.name) === me) || (QAI.members || []).find(x => { const n = qaNorm(x.name); return n && (n.includes(me) || me.includes(n)); });
  return hit ? hit.id : "";
}
/* QA 단계 일감 목록이 바뀔 때만 다시 받는다(카드 담당은 서버가 3분 캐시) — 폴링 없음 */
async function loadQa(force){
  const key = (STATE.tasks || []).filter(t => t && t.trelloCardId && isQaStage(t)).map(t => t.trelloCardId).sort().join(",");
  if(!force && key === QAKEY) return false;
  QAKEY = key;
  try{ const j = await api("/api/village/qa"); QAI = j && j.ok ? j : { ok:false, cards:{}, members:[], links:{} }; }
  catch(e){ if(blocked) throw e; QAI = { ok:false, cards:{}, members:[], links:{} }; }
  return true;
}
/* 시네마 헬퍼 */
const cineFree = id => !!((STATE.milestones || []).find(m => m && m.id === id && m.free));
const cineInMs = t => !MS || t.milestoneId === MS || cineFree(t.milestoneId);
const cineLive = t => t && t.track === "시네마" && !t.cineOut && !t.trelloClosed && !isDoneT(t) && cineInMs(t);
const cineIdle = (t, today) => { const d = new Date(t.trelloActivity || ""); return isNaN(d) ? null : dd(today, ymd(d)); };
const cineStage = t => ({ "연출 / 애니메이션 제작":"연출·애니" }[t.status] || t.status || "");
function short(n){ n = String(n || ""); const m = n.match(/^(#\S+\s*)?(\[[^\]]*\]\s*)?(.*)$/); const body = (m && m[3]) || n; return body.length > 22 ? body.slice(0, 22) + "…" : body; }


const stageOf = (d, n) => !n ? 0 : d >= n ? 4 : d / n >= .7 ? 3 : d / n >= .45 ? 2 : d / n >= .2 ? 1 : 0;
