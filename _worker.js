/* =====================================================================
 *  _worker.js — 단일 파일 버전 (Cloudflare Pages 고급 모드)
 *  이 파일 하나만 저장소 최상위에 올리면 모든 /api/* 서버 기능이 동작합니다.
 *  (functions 폴더가 필요 없습니다. 정적 파일은 env.ASSETS 가 서빙)
 *  필요한 환경변수: GOOGLE_CLIENT_ID, COMPANY_DOMAIN, SESSION_SECRET, D1 바인딩 DB
 * ===================================================================== */
const enc = new TextEncoder();
const dec = new TextDecoder();
const SESSION_TTL = 60 * 60 * 12; // 12시간
const SNAPSHOT_MIN_GAP_MS = 10 * 60 * 1000;   // 히스토리 스냅샷 최소 간격(10분)
/* ===== 앱 버전(단일 소스) =====
 * 이 숫자 하나만 올리면 됩니다. 호환을 깨는(구버전이 데이터를 망칠 수 있는) 배포일 때만 올리세요.
 * - 서버는 index.html 을 서빙할 때 __APP_BUILD__ 자리에 이 값을 자동 주입 → 클라이언트 APP_VERSION.
 * - 이 값보다 낮은(=오래된) 클라이언트는 /api/state 접속이 차단됩니다.
 * 형식: YYYYMMDDNN (날짜 8자리 + 그날의 배포 순번 2자리). 자릿수를 줄이면 대소 비교가 깨지니
 *       앞으로도 반드시 10자리로 쓸 것. 예: 2026-08-19 세 번째 배포 → 2026081903
 * 기능이 추가/변경될 때마다 올린다. */
const APP_BUILD = 2026122310;
/* ===== 호환 분기점 (2026-12-02, build 2026120215) =====================================
   [stated] "기능이 추가될 경우에는 db랑 상관 없기 때문에 작업 중인 데이터가 소실될 수 있습니다.
            그러므로, 새로고침을 해야한다고 유저들에게 알려주고 유저에게 선택권을 주었으면 합니다.
            그치만 영향을 주는 콘텐츠는 무조건 강제 새로고침하고요"
   그전까지는 `clientVersion < APP_BUILD` 면 **무조건 426 차단**이었다 → UI 만 바뀐 빌드에도
   전원이 4초 뒤 강제로 튕겼다. 이제 두 갈래다:
     · clientVersion < APP_MIN_BUILD           → 426 차단 (강제 새로고침)
     · APP_MIN_BUILD ≤ clientVersion < APP_BUILD → 차단 안 함. 클라이언트가 배너만 띄운다(선택)
   ⚠ **APP_MIN_BUILD 를 올릴 때 = 구버전과 호환이 깨질 때만.** 판정 기준:
     올린다  — state 필드 추가·삭제·의미 변경 / mergeState3 변경 / 서버 가드 변경 / 트렐로 동기화 로직 변경
     그대로 — UI·테마·새 모달·읽기 전용 기능 (영입 시뮬·획득처·캐릭터 뷰어가 전부 여기)
   지금 값 2026120210 = dpEdit 서버 가드가 들어간 빌드(마지막으로 저장 경로가 바뀐 지점). */
const APP_MIN_BUILD = 2026120210;
function clientVersion(request){ const v = parseInt(request.headers.get("X-App-Version") || "0", 10); return isNaN(v) ? 0 : v; }

function b64urlFromBytes(buf){ let s = btoa(String.fromCharCode(...new Uint8Array(buf))); return s.replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); }
function b64urlFromStr(str){ return b64urlFromBytes(enc.encode(str)); }
function bytesFromB64url(s){ s = s.replace(/-/g,"+").replace(/_/g,"/"); while(s.length%4) s += "="; const bin = atob(s); const a = new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) a[i]=bin.charCodeAt(i); return a; }
async function hmacKey(secret){ return crypto.subtle.importKey("raw", enc.encode(secret), { name:"HMAC", hash:"SHA-256" }, false, ["sign","verify"]); }
function json(o, s=200, h={}){ return new Response(JSON.stringify(o), { status:s, headers:{ "content-type":"application/json", ...h } }); }

/* D1 표가 없으면 자동 생성 + 최초 행 보장 (schema.sql 미실행이어도 동작)
 * ※ 최적화(2026-08-22): 예전엔 모든 요청마다 이 함수를 돌렸다. CREATE TABLE IF NOT EXISTS·ALTER TABLE 이
 *   매번 내부 스키마를 훑어 읽기 행 수와 Worker CPU를 크게 잡아먹었다. 지금은 "표/열 없음" 오류가
 *   났을 때만 1회 실행하고 재시도한다(withDb). 정상 운영 중에는 한 번도 호출되지 않는다. */
let DB_READY = false;
async function ensureDb(env){
  if(DB_READY) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS app_state (id TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, updated_by TEXT)").run();
  await env.DB.prepare("INSERT OR IGNORE INTO app_state (id,data,version,updated_at,updated_by) VALUES ('main','{\"tasks\":[],\"milestones\":[]}',0,datetime('now'),NULL)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, name TEXT, last_seen TEXT, role TEXT DEFAULT 'viewer', requested INTEGER DEFAULT 0, trello_id TEXT)").run();
  try{ await env.DB.prepare("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'viewer'").run(); }catch(_){}
  try{ await env.DB.prepare("ALTER TABLE users ADD COLUMN trello_id TEXT").run(); }catch(_){}   // 「내 일감」 계정 연결(2026-11-23)
  try{ await env.DB.prepare("ALTER TABLE users ADD COLUMN requested INTEGER DEFAULT 0").run(); }catch(_){}
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, version INTEGER, saved_by TEXT, saved_at TEXT)").run();
  /* 접속 집계(2026-11-18) — 사람·날짜 1건. users.last_seen 은 덮어쓰기라 과거 이력이 남지 않아
     별도 표가 필요했다. 표를 처음 만들 때 last_seen 으로 1인 1건만 씨딩한다(소급 불가). */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS visit_days (email TEXT NOT NULL, d TEXT NOT NULL, PRIMARY KEY (email, d))").run();
  try{ await env.DB.prepare("INSERT OR IGNORE INTO visit_days (email,d) SELECT email, date(last_seen,'+9 hours') FROM users WHERE last_seen IS NOT NULL").run(); }catch(_){}
  /* 시뮬레이션 요청(2026-12-15) — 요청 1건 = 행 1개(통째 JSON). 목록은 열 때 1회, 쓰기는 건별. 폴링 없음 */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sim_requests (id TEXT PRIMARY KEY, no INTEGER, owner TEXT, data TEXT NOT NULL, ver INTEGER NOT NULL DEFAULT 1, updated_at TEXT, updated_by TEXT)").run();
  /* Lab 마을 캐릭터 꾸미기(2026-12-16) — 사람 1명 = 행 1개. 보드 state·히스토리와 분리(lab-village) */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS avatars (email TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT)").run();
  /* Lab 마을 지시 게시판(2026-12-16) — 지시 1건 = 행 1개. 보드 state·히스토리와 분리 */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS village_orders (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT, updated_at TEXT)").run();
  /* 일정(마감) 변경 이력(2026-12-16) — 변경 1건 = 행 1개. 최근 3000건 유지 */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sched_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, data TEXT NOT NULL)").run();
  /* 🐾 데스크톱 펫 연결(2026-12-16) — 펫 앱이 만든 1회용 코드 ↔ 브라우저에서 로그인한 사람. 10분 안에 펫이 가져가면 지운다 */
  /* 마을 캐릭터 배치(2026-12-16) — Lab 1개 = 행 1개. {이름:{rx,ry}} = Cell 구역 안 상대 위치(0~1) */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS village_pos (lab TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT, updated_by TEXT)").run();
  /* SVN 커밋 제한 해제 요청(2026-12-18) — 요청 1건 = 행 1개. status 는 열로 빼서 「진행 중」만 바로 고른다 */
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS svn_requests (id TEXT PRIMARY KEY, email TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT, updated_at TEXT)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS svn_req_st_upd ON svn_requests(status, updated_at)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS pet_links (code TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, at INTEGER NOT NULL)").run();
  DB_READY = true;
}
/* 표/열이 없어서 실패한 경우에만 ensureDb 후 1회 재시도 */
async function withDb(env, fn){
  try{ return await fn(); }
  catch(e){
    const m=String(e && e.message || e);
    if(!/no such table|no such column|has no column/i.test(m)) throw e;
    DB_READY=false; await ensureDb(env); return await fn();
  }
}
/* ===== 내 일감 (2026-11-23) ============================================
 * [stated] "dev, qa trello board 에 내가 join 되어 있는 티켓들을 필터링해서 보여 주고 싶어.
 *           기획 및 개발자 본인이 어떤 업무를 해야하는지 모르더라고"
 * 설계 원칙
 *  - **읽기 전용.** 트렐로 카드를 건드리지 않고 app_state 에도 아무것도 저장하지 않는다.
 *  - 사람마다 긁지 않는다. **보드 단위로 한 번 긁어 캐시**(3분)하고 전원이 그 결과를 나눠 쓴다
 *    → 사람이 늘어도 트렐로 호출은 그대로. (free_tier_budget)
 *  - 체크리스트는 **Dev 보드만** 긁는다. QA 보드는 카드가 많아 checkItems=all 응답이 너무 커진다.
 *    (점검 기능도 Dev 보드만 본다 — trello_audit)
 *  - 트렐로 계정 ↔ 보드 계정은 users.trello_id 1칸. 이름으로 추천하고 본인이 1회 확인한다. */
const trelloQaBoardId = env => String(env.TRELLO_BOARD_QA || "NqVTDdgX").trim();
const MINE_TTL_MS = 3*60*1000;
/* 「끝난 것」 판정 = 리스트 이름 (2026-11-23 사용자 선택). 환경변수로 덧붙일 수 있다. */
const MINE_DONE_WORDS = ["done","complete","completed","완료","종료","resolved","closed","deploy","배포","released"];
function mineDone(env, listName){
  const n=String(listName||"").toLowerCase();
  if(!n) return false;
  const extra=String(env.TRELLO_DONE_LISTS||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
  return MINE_DONE_WORDS.concat(extra).some(w=>n.includes(w));
}
/* ⚠⚠ **요청 사이에 Promise 를 공유하지 말 것** (2026-12-08, build 2026120823)
   예전에는 동시 스캔을 막으려고 모듈 수준 `mineBusy` 에 진행 중 Promise 를 담아 두고
   다음 요청이 `await mineBusy` 로 얹혀 갔다. Cloudflare 가 이것을 막는다:
     "This promise was created by a request that has since ended, so it can never settle."
     (handle_cross_request_promise_resolution 호환 플래그)
   → 「내 일감」이 **500** 으로 죽었다(2026-12-08 제보). `mineBusy` 를 걷어냈다.
   **결과 캐시(`mineCache`, 그냥 객체)는 공유해도 된다** — 금지되는 것은 Promise 다.
   동시에 둘이 열면 스캔이 두 번 돌 수 있지만 3분 캐시가 있어 실사용에서는 드물다. */
let mineCache={ at:0, data:null };
async function mineScanBoards(env, force){
  if(!force && mineCache.data && Date.now()-mineCache.at < MINE_TTL_MS) return mineCache.data;
  {
    const boards=[{ key:"dev", name:"Dev", id:trelloBoardId(env),   chk:true  },
                  { key:"qa",  name:"QA",  id:trelloQaBoardId(env), chk:false }];
    const out={ at:new Date().toISOString(), boards:[], cards:[], items:[], members:[] };
    for(const b of boards){
      let lists, cards, mems;
      try{
        if(b.key === "qa"){
          /* ⚠⚠ QA 보드는 보드 전체 카드(/boards/{id}/cards)로 받지 않는다 (2026-12-16)
             [stated] "지금 제 QA 일감을 봣는데, 제대로 갱신되고 있지 않은 것 같습니다"
             QA 보드는 Closed·Resolved 리스트에 **열린 카드가 계속 쌓인다**(내 카드만 50건 중 24건이 Closed).
             보드 전체를 한 번에 받으면 양이 너무 많아 최근 카드가 빠지거나 응답이 무거워진다.
             → 리스트를 먼저 받고, **끝나지 않은(열린·완료 아닌) 리스트만** 리스트별로 받는다. 끝난 카드는 「내 일감」에서도 어차피 기본 숨김. */
          [lists, mems] = await Promise.all([
            trelloFetch(env, `/boards/${b.id}/lists?fields=id,name,closed&filter=all`),
            trelloFetch(env, `/boards/${b.id}/members?fields=fullName,username`).catch(()=>[]),
          ]);
          const live = (lists||[]).filter(l => l && l.id && !l.closed && !mineDone(env, l.name)).slice(0, 20);
          const per = await Promise.all(live.map(l => trelloFetch(env, `/lists/${l.id}/cards?fields=id,name,idList,idMembers,due,dueComplete,shortUrl,labels,dateLastActivity`).catch(() => [])));
          cards = [].concat(...per);
        } else {
          [lists, cards, mems] = await Promise.all([
            /* ⚠ 리스트는 **filter=all**. open 만 받으면 보관된 리스트에 남아 있는 열린 카드가
               이름을 못 찾아 「(리스트 없음)」 으로 뭉친다(2026-11-23 실제로 16건). */
            trelloFetch(env, `/boards/${b.id}/lists?fields=id,name,closed&filter=all`),
            trelloFetch(env, `/boards/${b.id}/cards?fields=id,name,idList,idMembers,due,dueComplete,shortUrl&filter=open`),
            trelloFetch(env, `/boards/${b.id}/members?fields=fullName,username`).catch(()=>[]),
          ]);
        }
      }catch(e){ out.boards.push({ key:b.key, name:b.name, error:String(e && e.message || e) }); continue; }
      const lname={}, lpos={}, lclosed={};
      (lists||[]).forEach((l,i)=>{ if(l && l.id){ lname[l.id]=(l.name||"")+(l.closed?" (보관됨)":""); lpos[l.id]=i;
                                                   lclosed[l.id]=!!l.closed; } });
      (mems||[]).forEach(m=>{ if(m && m.id) out.members.push({ id:m.id, name:m.fullName||m.username||"", user:m.username||"" }); });
      const mine=[];
      (cards||[]).forEach(c=>{
        if(!c || !c.id) return;
        const ln=lname[c.idList]||"";
        /* lc = **보관된 리스트**에 남아 있는 카드. 트렐로는 리스트를 보관해도 카드는 열린 채로 둔다
           → filter=open 에 그대로 섞여 들어온다. 화면에서 기본으로 숨기려고 깃발을 같이 보낸다.
           (2026-12-08, build 2026120820 — [stated] "아카이브된 리스트도 노출되는 것 같습니다") */
        mine.push({ id:c.id, b:b.key, n:c.name||"", l:ln, o:(lpos[c.idList]!==undefined?lpos[c.idList]:999), m:c.idMembers||[],
                    due:c.due?String(c.due).slice(0,10):"", u:c.shortUrl||"",
                    lc: !!lclosed[c.idList],
                    done: !!c.dueComplete || mineDone(env, ln),
                    ...(b.key === "qa" ? { lb:(c.labels||[]).map(x => x && x.name || "").filter(Boolean), a:String(c.dateLastActivity||"").slice(0,10) } : {}) });
      });
      let nItems=0;
      if(b.chk){
        let chks=[];
        try{ chks = await trelloFetch(env, `/boards/${b.id}/checklists?fields=idCard,name&checkItems=all&checkItem_fields=name,state,due,idMember`); }catch(_){ chks=[]; }
        const byCard={}; mine.forEach(c=>{ byCard[c.id]=c; });
        (chks||[]).forEach(cl=>{
          const c=byCard[cl && cl.idCard]; if(!c) return;
          (cl.checkItems||[]).forEach(ci=>{
            if(!ci || !ci.idMember) return;
            /* x = 완료된 체크 항목. 「내 일감」은 미완료만 쓰고(아래 /api/mine 에서 거른다),
               Lab 마을 QA 담당 찾기는 완료 여부와 상관없이 **배정만** 본다 (2026-12-16) */
            const x = ci.state==="complete";
            out.items.push({ b:b.key, card:c.id, cn:c.n, u:c.u, n:ci.name||"",
                             due:ci.due?String(ci.due).slice(0,10):"", m:ci.idMember, x, cl:cl.name||"" });
            if(!x) nItems++;
          });
        });
      }
      out.cards.push(...mine);
      out.boards.push({ key:b.key, name:b.name, cards:mine.length, lists:(lists||[]).length, items:nItems });
    }
    const seen={}; out.members = out.members.filter(m=>{ if(seen[m.id]) return false; seen[m.id]=1; return true; })
                                            .sort((a,b)=>String(a.name).localeCompare(String(b.name),"ko"));
    mineCache={ at:Date.now(), data:out };
    return out;
  }
}
/* 이름으로 트렐로 계정 추천 — 공백·괄호를 지우고 견준다. 정확히 같으면 1순위. */
function mineSuggest(members, myName){
  const norm=x=>String(x||"").toLowerCase().replace(/[\s()[\]{}·.\-_]/g,"");
  const me=norm(myName); if(!me) return [];
  const exact=[], part=[];
  (members||[]).forEach(m=>{ const n=norm(m.name), u=norm(m.user);
    if(n===me || u===me) exact.push(m);
    else if(n && (n.includes(me) || me.includes(n))) part.push(m); });
  return exact.concat(part).slice(0, 8);
}

/* ===== 접속 집계 (2026-11-18) ==========================================
 * [stated] "최근 접속자 수를 통계 내도록해줘. 월별 누적 총 누적 / 관리자만 볼 수 있어"
 * 날짜는 **한국 시간(KST)** 으로 묶는다 — 오전 8시 출근은 UTC 로는 전날이다.
 * 쓰기 비용: 사람당 **하루 1건**. 하트비트(약 1분)마다 날짜만 비교하고(읽기 1건) 날이
 * 바뀐 첫 번째에만 쓴다. app_state(JSON)와 무관한 표라 폴링 전송량은 0 증가. */
function kstDay(ms){ return new Date((ms||Date.now()) + 9*3600*1000).toISOString().slice(0,10); }
async function markVisit(env, email, name){
  const today = kstDay();
  const prev = await env.DB.prepare("SELECT date(last_seen,'+9 hours') AS d FROM users WHERE email=?").bind(email).first();
  await env.DB.prepare("INSERT INTO users (email,name,last_seen) VALUES (?,?,datetime('now')) ON CONFLICT(email) DO UPDATE SET last_seen=datetime('now'), name=excluded.name").bind(email, name||"").run();
  if(prev && prev.d === today) return;                 // 오늘 이미 기록됨 → 쓰기 0건
  await env.DB.prepare("INSERT OR IGNORE INTO visit_days (email,d) VALUES (?,?)").bind(email, today).run();
}

/* ===== 권한 5단계 (2026-10-30) =========================================
 *   master   마스터 관리자 — ADMIN_EMAILS 환경변수. **1명**. 부관리자 임명/해임, 되돌리기,
 *                            트렐로 관리, 강제 새로고침은 여기만.
 *   admin    부관리자 — 마스터가 임명. 편집 권한·매니저 승인 · 마일스톤 설정 · 히스토리 열람.
 *                       부관리자를 임명하거나 강등하지는 못한다.
 *   manager  매니저 — **담당자 배정과 부서 일정(t.depts)을 고칠 수 있는 유일한 등급**.
 *                     마스터·부관리자가 임명. (2026-10-30 "누군가 일정을 변경해버리네요")
 *   editor   보드 편집 — Task 생성·상태·메모·라벨은 되지만 담당자/일정은 못 건드린다.
 *   viewer   열람만 (로그인 기본값)
 * 역할을 더 보탤 때는 isMaster/isAdmin/isManager/canEdit 네 함수만 고치면 된다. */
function isMasterEmail(env, email){ const list=(env.ADMIN_EMAILS||"").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean); return list.includes((email||"").toLowerCase()); }
async function effectiveRole(env, email){
  if(isMasterEmail(env, email)) return "master";
  const r=await env.DB.prepare("SELECT role FROM users WHERE email=?").bind(email).first();
  const role=(r && r.role) || "viewer";
  return role==="master" ? "admin" : role;        // DB 로는 master 를 줄 수 없다(환경변수 전용)
}
const isMaster  = role => role==="master";
const isAdmin   = role => role==="admin" || role==="master";            // 부관리자 이상
const isManager = role => role==="manager" || isAdmin(role);            // 매니저 이상 = 담당자·일정 가능
function canEdit(role){ return role === "editor" || isManager(role); }

/* ===== 카카오워크 알림 =====
 *  KAKAO_BOT_KEY(봇 App Key)가 있으면 등록된 멤버(state.notifyEmails)에게 개인 DM.
 *  없으면 KAKAO_WEBHOOK_URL(단톡방)으로 폴백. */
async function dmKakao(env, st, text, blocks){
  return dmKakaoList(env, (st && st.notifyEmails) || [], text, blocks);
}
/* 받는 사람을 직접 지정하는 판. 「기획 문의」 알림은 알림 멤버가 아니라 **부관리자 이상**에게 간다.
   ⚠ KAKAO_BOT_KEY 가 없으면 DM 자체가 불가능해서 단톡방 웹훅으로 떨어진다 — 그 경우 수신 범위가
   넓어진다는 점을 사용자에게 알렸다(2026-11-05). */
async function dmKakaoList(env, emails, text, blocks){
  const blk = blocks || [{ type:"text", text, markdown:true }];
  const key = env.KAKAO_BOT_KEY;
  if(key){
    for(const email of (emails||[])){
      try{
        const ur = await fetch("https://api.kakaowork.com/v1/users.find_by_email?email=" + encodeURIComponent(email), { headers:{ Authorization:"Bearer " + key } });
        const uj = await ur.json(); const uid = uj && uj.user && uj.user.id; if(!uid) continue;
        const cr = await fetch("https://api.kakaowork.com/v1/conversations.open", { method:"POST", headers:{ Authorization:"Bearer " + key, "content-type":"application/json" }, body: JSON.stringify({ user_id: uid }) });
        const cj = await cr.json(); const cid = cj && cj.conversation && cj.conversation.id; if(!cid) continue;
        /* 블록이 거부되면(새 inline 속성 등) **글자만으로 한 번 더** 보낸다 — 알림을 통째로 잃지 않게 */
        const sr = await fetch("https://api.kakaowork.com/v1/messages.send", { method:"POST", headers:{ Authorization:"Bearer " + key, "content-type":"application/json" }, body: JSON.stringify({ conversation_id: cid, text, blocks: blk }) });
        let ok = sr && sr.ok;
        if(ok){ try{ const sj = await sr.json(); if(sj && sj.success === false) ok = false; }catch(_){} }
        if(!ok){ try{ await fetch("https://api.kakaowork.com/v1/messages.send", { method:"POST", headers:{ Authorization:"Bearer " + key, "content-type":"application/json" }, body: JSON.stringify({ conversation_id: cid, text }) }); }catch(_){} }
      }catch(_){}
    }
    return;
  }
  if(env.KAKAO_WEBHOOK_URL){ try{
    const wr = await fetch(env.KAKAO_WEBHOOK_URL, { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ text, blocks: blk }) });
    if(!(wr && wr.ok)) await fetch(env.KAKAO_WEBHOOK_URL, { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ text }) });
  }catch(_){} }
}
/* 부관리자 이상(= 마스터 + admin) 이메일. ADMIN_EMAILS(마스터) + users 테이블의 admin/master.
   effectiveRole 이 DB 의 master 를 admin 으로 낮춰 보므로 두 값을 다 긁는다. */
async function adminEmailsOf(env){
  const out = new Set((env.ADMIN_EMAILS||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean));
  try{
    const r = await env.DB.prepare("SELECT email FROM users WHERE role IN ('admin','master')").all();
    (r && r.results || []).forEach(x=>{ if(x && x.email) out.add(String(x.email).toLowerCase()); });
  }catch(_){}
  return [...out];
}
/* ===== 날짜별 알림 — 한 사람에게 보내고 **결과를 돌려준다** (2026-12-09, build 2026120901) ==========
   [stated] "제가 지정한 일감의 해당 담당자에게 보내지고, 해당 담당자는 해당 일감의 내용만 알림을 받아야합니다."
   ⚠ dmKakaoList 는 실패를 **조용히 삼킨다** — 자동 알림이라 그래도 됐다. 이건 사람이 버튼을 눌러 보내는
     기능이라 "누구에게 갔고 누가 실패했는지"를 돌려줘야 한다. 그래서 따로 짰다.
     **dmKakaoList 는 건드리지 않는다** — 신규·완료·기획문의 알림이 전부 그걸 쓰고 있다. */
async function dmKakaoOne(env, email, make){
  const key = env.KAKAO_BOT_KEY;
  if(!key) return { ok:false, reason:"no-key" };
  const H = { Authorization:"Bearer " + key, "content-type":"application/json" };
  try{
    const ur = await fetch("https://api.kakaowork.com/v1/users.find_by_email?email=" + encodeURIComponent(email), { headers:{ Authorization:"Bearer " + key } });
    const uj = await ur.json(); const uid = uj && uj.user && uj.user.id;
    if(!uid) return { ok:false, reason:"no-user" };
    /* 받는 사람 이름은 **카카오워크가 준 값**을 쓴다 — 명부(org.json)가 오래됐어도 맞는다.
       본문에 이름이 들어가므로 사람을 찾은 **뒤에** 만든다. */
    const name = String((uj.user.display_name || uj.user.name || "")).trim() || String(email).split("@")[0];
    const body = make(name);
    const text = body.text, blocks = body.blocks;
    const cr = await fetch("https://api.kakaowork.com/v1/conversations.open", { method:"POST", headers:H, body: JSON.stringify({ user_id: uid }) });
    const cj = await cr.json(); const cid = cj && cj.conversation && cj.conversation.id;
    if(!cid) return { ok:false, reason:"no-conv" };
    const sr = await fetch("https://api.kakaowork.com/v1/messages.send", { method:"POST", headers:H, body: JSON.stringify({ conversation_id: cid, text, blocks }) });
    let ok = sr && sr.ok;
    if(ok){ try{ const sj = await sr.json(); if(sj && sj.success === false) ok = false; }catch(_){} }
    if(ok) return { ok:true, name };
    /* 블록이 거부됐을 수 있다 → **글자만으로 한 번 더** (dmKakaoList 와 같은 안전망) */
    const r2 = await fetch("https://api.kakaowork.com/v1/messages.send", { method:"POST", headers:H, body: JSON.stringify({ conversation_id: cid, text }) });
    let ok2 = r2 && r2.ok;
    if(ok2){ try{ const j2 = await r2.json(); if(j2 && j2.success === false) ok2 = false; }catch(_){} }
    return ok2 ? { ok:true, plain:true, name } : { ok:false, reason:"send", name };
  }catch(e){ return { ok:false, reason:"fetch" }; }
}
const DN_DOW = ["일","월","화","수","목","금","토"];
/* ⚠ 지남 일수는 **영업일**로 센다 — 보드의 「지연 N일」 칩(taskLateDays)이 영업일 인덱스 차이라서
   달력일로 세면 같은 일감에 두 숫자가 따로 뜬다. 클라이언트 dayOverOf 와 같은 셈법이다.
   보드의 WORKDAYS 는 **월~금**만 담는다(공휴일은 빼지 않는다 — 표시만 한다).
   주말 날짜는 가까운 평일로 당긴다(토→금, 일→월) — nearestWorkdayIndex 와 같은 결과. */
function dnSnapWd(ymd){
  const t = Date.parse(ymd + "T00:00:00Z"); const w = new Date(t).getUTCDay();
  if(w === 6) return t - 86400000;        /* 토 → 금 */
  if(w === 0) return t + 86400000;        /* 일 → 월 */
  return t;
}
/* 1970-01-01(목) 부터 그날까지(포함) 평일 수 */
function dnWdIndex(ms){
  const d = Math.floor(ms / 86400000), wk = Math.floor(d / 7), rem = ((d % 7) + 7) % 7;
  return wk * 5 + [1,2,2,2,3,4,5][rem];   /* rem 0..6 = 목,금,토,일,월,화,수 */
}
function dnOverDays(ed, date){
  if(ed >= date) return 0;
  return Math.max(0, dnWdIndex(dnSnapWd(date)) - dnWdIndex(dnSnapWd(ed)));
}
/* 그 사람의 마감일 — 개별 일정(seg.asgSched)이 있으면 그것, 없으면 부서 마감일 (2026-12-11).
   ⚠ 개별 일정의 저장값도 **날짜(sd/ed)** 다. 인덱스(s/e)는 클라이언트가 그릴 때 쓰는 파생값이라
     서버에서는 절대 쓰지 않는다 — ORIGIN 이 바뀌면 인덱스가 가리키는 날짜가 달라진다. */
function dnAsgEnd(g, who){
  const RE = /^\d{4}-\d{2}-\d{2}$/;
  const m = who && g && g.asgSched && g.asgSched[who];
  const own = (m && typeof m.ed === "string" && RE.test(m.ed)) ? m.ed : "";
  if(own) return own;
  const dep = String((g && g.ed) || "");
  return RE.test(dep) ? dep : "";
}
/* 한 사람이 받는 본문. rows 는 **그 사람 줄만** 들어온다 — 남의 일감은 섞이지 않는다. */
function dayNotifyBody(date, rows, origin, who){
  const d = new Date(date + "T00:00:00Z");
  const dd = (d.getUTCMonth()+1) + "/" + d.getUTCDate() + "(" + DN_DOW[d.getUTCDay()] + ")";
  const over  = rows.filter(r => r.over > 0).sort((a,b) => b.over - a.over);
  const today = rows.filter(r => r.over <= 0);
  /* 머리글 = **푸시 미리보기 첫 줄**이다. 여기서 「지남」과 「오늘 마감」이 갈려야
     잠금화면만 보고도 급한 건지 안다. 둘 다 있으면 개수를 나란히 적는다. (2026-12-09)
     받는 사람 이름을 넣는다 — 여러 봇 알림 중 '나한테 온 것'임이 바로 보이게. */
  const nm = who ? `${who} 님 · ` : "";
  const head = over.length && today.length ? `🔴 【지남 ${over.length} · 오늘 ${today.length}】 ${nm}${dd} 기준`
             : over.length                 ? `🔴 【지남】 ${nm}${over.length}건 · ${dd} 기준`
             :                               `🟡 【오늘 마감】 ${nm}${today.length}건 · ${dd} 기준`;
  const blocks = [ textBlock([{ text:head, bold:true }]), { type:"divider" } ];
  const preview = [head];
  const push = (title, list, dot, red) => {
    if(!list.length) return;
    const h = [{ text:title, bold:true }]; if(red) h[0].color = "red";
    blocks.push(textBlock(h)); preview.push(title);
    list.forEach(r=>{
      const segs = [ { text:`${dot} ` },
                     { text:r.name, bold:true },
                     { text:` — ${r.dep}`, italic:true, color:"grey" } ];
      if(r.over > 0) segs.push({ text:` (지연 ${r.over}일)`, bold:true, color:"red" });
      if(r.trello){ segs.push({ text:`\n📋 Trello `, italic:true, color:"grey" });
                    segs.push({ text:"[LINK]", url:r.trello }); }
      if(origin){ segs.push({ text:`\n🔗 `, italic:true, color:"grey" });
                  segs.push({ text:"[바로가기]", url:`${origin}/?task=${encodeURIComponent(r.id)}` }); }
      blocks.push(textBlock(segs)); preview.push(segs.map(x=>x.text).join(""));
    });
    blocks.push({ type:"divider" });
  };
  push(`🔴 지남 ${over.length}건`, over, "🔴", true);
  push(`🟡 오늘 마감 ${today.length}건`, today, "🟡", false);
  if(blocks[blocks.length-1].type === "divider") blocks.pop();
  return { text:preview.join("\n"), blocks };
}
/* 세그먼트 배열 → 카카오워크 Text Block(inlines). url 있으면 link(짧은 라벨), 없으면 styled.
   styled 인라인은 bold·italic·strike·color(blue|default|grey|red) 를 받는다 (2026-12-08, build 2026120816).
   [stated] "볼드랑 기울임도 추가해주세요."
   ⚠ 값이 **있을 때만** 넣는다 — undefined 를 그대로 실어 보내면 거부당할 수 있다.
   ⚠ 혹시 블록이 거부돼도 알림이 통째로 날아가지 않도록 dmKakaoList 가 **글자만으로 한 번 더** 보낸다. */
function textBlock(segs){
  return { type:"text", text: segs.map(s=>s.text).join(""),
    inlines: segs.map(s=>{
      if(s.url) return { type:"link", text:s.text, url:s.url };
      const o = { type:"styled", text:s.text };
      if(s.bold)   o.bold = true;
      if(s.italic) o.italic = true;
      if(s.color)  o.color = s.color;
      return o;
    }) };
}
/* ===== 새 일감 알림 =====
   **신규 티켓이 생길 때만** 카카오워크가 나간다 (2026-12-02 사용자 지시, build 2026120204).
   그 전에는 상태가 '진행 중·검토·이슈·완료'로 바뀔 때마다 나갔다(notifyStatusChanges) —
   사용자: "카카오워크로 날라가는 것은 신규 티켓 생성시에만 날라가게 해주는 것으로 변경해줘."
   · 보드에서 ＋Task 로 만든 것   → 저장(/api/state) 경로의 notifyNewTasks
   · 트렐로에 새 카드가 올라온 것 → 웹훅 createCard 경로에서 sendNewTaskMail 직접 호출
   ⚠ 되살릴 일이 생기면 git 이력의 notifyStatusChanges 를 꺼내 쓸 것. */
const NEW_TASK_MAX_NOTIFY = 20;
/* 날짜별 알림 상한 — 한 번에 쏟아지지 않게 (2026-12-09). 사람 수 · 줄 수 · 한 사람이 받는 항목 수. */
const DN_MAX_PEOPLE = 30, DN_MAX_ITEMS = 200, DN_MAX_ROWS = 30;   // 이보다 많이 한 번에 늘면 복원·일괄가져오기로 보고 알리지 않는다
async function notifyNewTasks(env, oldStr, newStr, who, origin){
  if(!env.KAKAO_BOT_KEY && !env.KAKAO_WEBHOOK_URL) return;
  let o, n; try{ o=JSON.parse(oldStr||"{}"); n=JSON.parse(newStr||"{}"); }catch(_){ return; }
  const had = new Set((o.tasks||[]).map(t=> t && t.id).filter(Boolean));
  const fresh = (n.tasks||[]).filter(t=> t && t.id && !had.has(t.id));
  if(!fresh.length || fresh.length > NEW_TASK_MAX_NOTIFY) return;
  await sendTaskMail(env, "new", fresh, (n.notifyEmails||[]), who, origin, n);
}
/* ===== 완료 알림 (2026-12-08, build 2026120815) =====
   [stated] "BR 일감 관리 Bot 현재 신규 생성만 보내고 있는데 완료도 보내줘."
   사용자 선택: **모양은 신규와 같게(A안)**, 다만 **신규/완료가 한눈에 구분되게** 머리글을 세웠다.
   받는 사람도 신규와 같은 `state.notifyEmails` 전원.
   판정: 저장 **전에는 완료가 아니었는데** 저장 후 완료가 된 것만. 완료를 **되돌리면 안 보낸다**.
     · 개발·네러티브 → 상태 묶음(state.trackStatuses[track])의 done 플래그
     · 아트·전투     → t.done 체크
     · 묶음 정보가 없으면 상태 이름이 "완료" 인지로 떨어진다(안전망)
   새로 만들면서 바로 완료인 것은 **신규 알림만** 나간다(두 통 가지 않게). */
function taskIsDone(t, st){
  if(!t) return false;
  const tr = t.track || "";
  if(tr==="아트" || tr==="전투") return !!t.done;
  const list = (((st||{}).trackStatuses)||{})[tr];
  if(Array.isArray(list) && list.length){
    const c = list.find(x=> x && x.key === t.status);
    return !!(c && c.done);
  }
  return String(t.status||"") === "완료";
}
async function notifyDoneTasks(env, oldStr, newStr, who, origin){
  if(!env.KAKAO_BOT_KEY && !env.KAKAO_WEBHOOK_URL) return;
  let o, n; try{ o=JSON.parse(oldStr||"{}"); n=JSON.parse(newStr||"{}"); }catch(_){ return; }
  const before = new Map();
  (o.tasks||[]).forEach(t=>{ if(t && t.id) before.set(t.id, t); });
  const justDone = (n.tasks||[]).filter(t=>{
    if(!t || !t.id) return false;
    const b = before.get(t.id);
    if(!b) return false;                       /* 신규는 신규 알림이 맡는다 */
    return !taskIsDone(b, o) && taskIsDone(t, n);
  });
  if(!justDone.length || justDone.length > NEW_TASK_MAX_NOTIFY) return;
  await sendTaskMail(env, "done", justDone, (n.notifyEmails||[]), who, origin, n);
}
/* 실제 발송 — 신규/완료가 같은 틀을 쓴다. 저장 경로와 트렐로 웹훅이 같이 쓴다.
   st 는 마일스톤 이름을 붙이려고 받는다. */
async function sendTaskMail(env, kind, tasks, emails, who, origin, st){
  if(!tasks || !tasks.length) return;
  const done = (kind === "done");
  const msName={}; (((st||{}).milestones)||[]).forEach(m=>{ if(m) msName[m.id]=m.name; });
  /* 머리글이 **푸시 미리보기 첫 줄**이다 → 신규/완료를 맨 앞에 세운다 */
  const head = (done ? `✅ 【완료】 일감 ${tasks.length}건` : `🆕 【신규】 일감 ${tasks.length}건`)
             + (who ? ` · ${who}` : "");
  const dot  = done ? "🟢" : "🟣";
  /* 머리글은 **굵게** — 푸시 미리보기 첫 줄이자 신규/완료를 가르는 줄이다 */
  const blocks=[ textBlock([{ text:head, bold:true }]), { type:"divider" } ];
  const preview=[head];
  tasks.slice(0,10).forEach(t=>{
    /* 마일스톤 이름이 이미 「[M11]」 처럼 대괄호를 달고 있다 → 덧씌우면 [[M11]] 이 된다 */
    const ms0=msName[t.milestoneId]||"-";
    const ms=/^\[.*\]$/.test(ms0) ? ms0 : "["+ms0+"]";
    const trello=(t.links && t.links.trello)||"";
    const segs=[
      { text:`${dot} ` },
      { text:ms, bold:true, color:"grey" },                      /* 마일스톤 — 굵게, 흐리게 */
      { text:` ${t.name||"(제목 없음)"}`, bold:true },           /* 제목 — 굵게 */
      { text:`\n📋 Trello `, italic:true, color:"grey" }         /* 라벨 — 기울임 */
    ];
    segs.push(trello ? { text:"[LINK]", url:trello } : { text:"링크 없음", italic:true, color:"grey" });
    if(origin){ segs.push({ text:`\n🔗 `, italic:true, color:"grey" });
                segs.push({ text:"[바로가기]", url:`${origin}/?task=${encodeURIComponent(t.id)}` }); }
    blocks.push(textBlock(segs)); blocks.push({ type:"divider" });
    preview.push(segs.map(x=>x.text).join(""));
  });
  if(blocks[blocks.length-1].type==="divider") blocks.pop();
  if(tasks.length>10){ const more=`… 외 ${tasks.length-10}건`; blocks.push({ type:"text", text:more }); preview.push(more); }
  await dmKakaoList(env, emails, preview.join("\n"), blocks);
}
/* 트렐로 웹훅이 부르던 이름 — 그대로 둔다 */
async function sendNewTaskMail(env, tasks, emails, who, origin, st){
  return sendTaskMail(env, "new", tasks, emails, who, origin, st);
}
/* 「기획 문의」가 새로 올라오면 **부관리자 이상**에게 알린다 (2026-11-05 사용자 지시).
   상태 변경·완료일 기입은 알리지 않는다 — 그건 올린 사람이 보드에서 보면 된다. */
/* ===== Lab 마을 지시 → 받는 사람에게 카카오워크 DM (2026-12-16) =====
   [stated] "지시가 생성되면, 타겟팅한 유저에게 카카오워크 메시지가 날라가게해주세요."
   ⚠ **봇 키(개인 DM)가 있을 때만** 보낸다. 키가 없으면 dmKakaoList 가 단톡방 웹훅으로 떨어지는데,
     개인에게 준 지시가 단톡방 전체에 퍼지면 안 된다 → 그 경우는 아예 보내지 않는다.
   ⚠ 발송 실패는 지시 저장에 영향을 주지 않는다(ctx.waitUntil 로 응답 뒤에 보낸다). */
async function notifyVillageOrder(env, d, extra, origin){
  if(!env.KAKAO_BOT_KEY) return;
  const who = d.byName || "Lab Lead";
  const head = `📢 【지시】 ${who} → ${extra.toNames || (d.to||[]).length + "명"}`;
  const segs = [{ text: head + "\n", bold:true }, { text: d.text + "\n" }];
  if(extra.taskName){
    segs.push({ text:"📌 " }); segs.push({ text: extra.taskName, bold:true });
    if(extra.cardId){ segs.push({ text:"  📋 Trello ", italic:true, color:"grey" }); segs.push({ text:"[LINK]", url:`https://trello.com/c/${extra.cardId}` }); }
    segs.push({ text:"\n" });
  }
  if(d.due) segs.push({ text:`⏰ 기한 ${d.due.slice(5).replace("-","/")}\n` });
  if(origin){ segs.push({ text:"🔗 마을에서 「확인」 ", italic:true, color:"grey" }); segs.push({ text:"[바로가기]", url:`${origin}/village?lab=${encodeURIComponent(d.lab||"")}` }); }
  await dmKakaoList(env, d.to || [], segs.map(x=>x.text).join(""), [textBlock(segs)]);
  /* [stated] 2026-12-16 "지시할 때 관리자한테도 메시지를 보내주세요. 확인 차원에서" → 받는 사람: **지시를 쓴 본인**(사용자 선택).
     같은 본문에 머리글만 「발송 확인」으로 바꾼다. 본인이 받는 사람에 들어 있으면 이미 받았으니 생략. */
  if(d.by && !(d.to || []).includes(d.by)){
    const copy = [{ text:`📋 【지시 발송 확인】 → ${extra.toNames || (d.to||[]).length + "명"}\n`, bold:true }].concat(segs.slice(1));
    await dmKakaoList(env, [d.by], copy.map(x=>x.text).join(""), [textBlock(copy)]);
  }
}
async function notifyNewAsks(env, oldStr, newStr, who, origin){
  if(!env.KAKAO_BOT_KEY && !env.KAKAO_WEBHOOK_URL) return;
  let o, n; try{ o=JSON.parse(oldStr||"{}"); n=JSON.parse(newStr||"{}"); }catch(_){ return; }
  const had = new Set((o.asks||[]).map(a=>a&&a.id).filter(Boolean));
  const fresh = (n.asks||[]).filter(a=> a && a.id && !had.has(a.id));
  if(!fresh.length) return;
  const blocks=[{ type:"text", text:`💬 기획 문의 ${fresh.length}건 (${who})` }];
  const preview=[`💬 기획 문의 ${fresh.length}건 (${who})`];
  fresh.slice(0,10).forEach(a=>{
    const segs=[{ text:`🟡 [${a.dept||"-"}] ${a.title||"(제목 없음)"}\n` }];
    const body=String(a.body||"").replace(/\s+/g," ").slice(0,120);
    if(body) segs.push({ text:`${body}\n` });
    segs.push({ text:`📋 Trello ` });
    segs.push(a.trelloUrl ? { text:"[LINK]", url:a.trelloUrl } : { text:"링크 없음" });
    if(origin){ segs.push({ text:`\n🔗 ` }); segs.push({ text:"[바로가기]", url:`${origin}/?ask=${encodeURIComponent(a.id)}` }); }
    blocks.push(textBlock(segs)); blocks.push({ type:"divider" });
    preview.push(segs.map(x=>x.text).join(""));
  });
  if(blocks[blocks.length-1].type==="divider") blocks.pop();
  await dmKakaoList(env, await adminEmailsOf(env), preview.join("\n"), blocks);
}

/* 「기획 문의」 상태가 바뀌면 **요청자 + 그 문의의 추가 멤버(a.cc)** 에게 알린다 (2026-11-06 사용자 지시).
   · 사용자 선택: **상태 변경만** 알린다. 완료일·담당·답변은 안 알린다 — 보드에서 보면 된다.
   · 바꾼 본인에게는 안 보낸다.
   · 새 문의 알림(notifyNewAsks)은 부관리자 이상, 이쪽은 요청자 쪽 — 받는 사람이 서로 다르다. */
async function notifyAskStatus(env, oldStr, newStr, actorEmail, actorName, origin){
  if(!env.KAKAO_BOT_KEY && !env.KAKAO_WEBHOOK_URL) return;
  let o, n; try{ o=JSON.parse(oldStr||"{}"); n=JSON.parse(newStr||"{}"); }catch(_){ return; }
  const was={}; (o.asks||[]).forEach(a=>{ if(a&&a.id) was[a.id]=String(a.status||"new"); });
  const NAME={ new:"접수", rev:"검토 중", hold:"보류", done:"완료" };
  const DOT ={ new:"🟡", rev:"🔵", hold:"⚪", done:"🟢" };
  const me=String(actorEmail||"").toLowerCase();
  /* 받는 사람이 서로 다르므로 **사람별로 묶어서** 한 통씩 보낸다 */
  const bucket=new Map();                       // email -> [segs…]
  (n.asks||[]).forEach(a=>{
    if(!a || !a.id) return;
    const prev=was[a.id], cur=String(a.status||"new");
    if(prev===undefined || prev===cur) return;
    const to=new Set();
    const owner=String((a.by&&a.by.email)||"").toLowerCase(); if(owner) to.add(owner);
    (Array.isArray(a.cc)?a.cc:[]).forEach(e=>{ const v=String(e||"").trim().toLowerCase(); if(v) to.add(v); });
    to.delete(me);
    if(!to.size) return;
    const segs=[{ text:`${DOT[cur]||"•"} ${a.title||"(제목 없음)"}\n${NAME[prev]||prev} → ${NAME[cur]||cur}` }];
    if(a.due) segs.push({ text:` · 기획서 완료일 ${a.due}` });
    segs.push({ text:`\n` });
    if(a.trelloUrl){ segs.push({ text:`📋 Trello ` }); segs.push({ text:"[LINK]", url:a.trelloUrl }); segs.push({ text:`\n` }); }
    if(origin){ segs.push({ text:`🔗 ` }); segs.push({ text:"[바로가기]", url:`${origin}/?ask=${encodeURIComponent(a.id)}` }); }
    to.forEach(e=>{ if(!bucket.has(e)) bucket.set(e,[]); bucket.get(e).push(segs); });
  });
  for(const [email, list] of bucket){
    const head=`🔄 기획 문의 상태 변경 ${list.length}건 (${actorName||""})`;
    const blocks=[{ type:"text", text:head }];
    const preview=[head];
    list.slice(0,10).forEach(segs=>{ blocks.push(textBlock(segs)); blocks.push({ type:"divider" });
      preview.push(segs.map(x=>x.text).join("")); });
    if(blocks[blocks.length-1].type==="divider") blocks.pop();
    await dmKakaoList(env, [email], preview.join("\n"), blocks);
  }
}

/* 🐾 펫 토큰 — [stated] 2026-12-16 "펫 작업은 2안(윈도우 프로그램)" · "로그인 처리는 괜찮습니다"
   PC 를 밤새 끄면 12시간 세션은 끊긴다 → 펫은 90일짜리 **읽기 전용** 토큰(pet:1)을 쓴다. 서버가 GET 몇 개 외엔 막는다(handleApi). */
const PET_TTL = 60 * 60 * 24 * 90;
async function createSessionToken(user, env, pet){
  const payload = { email:user.email, name:user.name||"", exp:Math.floor(Date.now()/1000)+(pet ? PET_TTL : SESSION_TTL) };
  if(pet) payload.pet = 1;
  const p = b64urlFromStr(JSON.stringify(payload));
  const key = await hmacKey(env.SESSION_SECRET);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(p));
  return p + "." + b64urlFromBytes(sig);
}
function sessionCookie(t, pet){ return `session=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${pet ? PET_TTL : SESSION_TTL}`; }
function clearCookie(){ return `session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`; }
/* 세션 연장 — 페이지를 계속 열어 두면 폴링이 쿠키를 갱신해 준다.
 * 예전엔 로그인 때 딱 한 번만 발급해서 12시간이 지나면 /api/state 가 401 을 내고,
 * 클라이언트는 조용히 갱신을 멈춘 채 낡은 화면을 보여 줬다(2026-09-11 수정).
 * 요청 수는 늘지 않는다 — 기존 응답에 Set-Cookie 를 얹을 뿐이다. */
const SESSION_RENEW_AT = SESSION_TTL / 2;      // 남은 시간이 절반 아래면 재발급
async function renewHeader(user, env){
  if(!user || !user.exp) return {};
  if(user.exp - Math.floor(Date.now()/1000) > (user.pet ? PET_TTL / 2 : SESSION_RENEW_AT)) return {};
  try{ return { "Set-Cookie": sessionCookie(await createSessionToken(user, env, user.pet), user.pet) }; }catch(_){ return {}; }
}
async function verifySession(request, env){
  const c = request.headers.get("Cookie") || ""; const m = c.match(/(?:^|;\s*)session=([^;]+)/); if(!m) return null;
  const [p, sig] = m[1].split("."); if(!p||!sig) return null;
  const key = await hmacKey(env.SESSION_SECRET); let ok = false;
  try{ ok = await crypto.subtle.verify("HMAC", key, bytesFromB64url(sig), enc.encode(p)); }catch(_){ return null; }
  if(!ok) return null;
  let pl; try{ pl = JSON.parse(dec.decode(bytesFromB64url(p))); }catch(_){ return null; }
  if(!pl.exp || pl.exp < Math.floor(Date.now()/1000)) return null;
  return { email:pl.email, name:pl.name, exp:pl.exp, pet:!!pl.pet };
}

let JWKS = { keys:null, exp:0 };
async function googleKeys(){
  const now = Date.now(); if(JWKS.keys && JWKS.exp > now) return JWKS.keys;
  const r = await fetch("https://www.googleapis.com/oauth2/v3/certs"); const j = await r.json();
  JWKS = { keys:j.keys, exp:now + 3600000 }; return j.keys;
}
async function verifyGoogleIdToken(idToken, env){
  const parts = idToken.split("."); if(parts.length !== 3) throw new Error("malformed token");
  const header = JSON.parse(dec.decode(bytesFromB64url(parts[0])));
  const payload = JSON.parse(dec.decode(bytesFromB64url(parts[1])));
  const keys = await googleKeys(); const jwk = keys.find(k=>k.kid===header.kid); if(!jwk) throw new Error("signing key not found");
  const pub = await crypto.subtle.importKey("jwk", jwk, { name:"RSASSA-PKCS1-v1_5", hash:"SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, bytesFromB64url(parts[2]), enc.encode(parts[0]+"."+parts[1]));
  if(!ok) throw new Error("bad signature");
  const now = Math.floor(Date.now()/1000);
  if(payload.exp < now) throw new Error("token expired");
  if(payload.iss !== "https://accounts.google.com" && payload.iss !== "accounts.google.com") throw new Error("bad iss");
  if(payload.aud !== env.GOOGLE_CLIENT_ID) throw new Error("bad aud (client id mismatch)");
  if(payload.email_verified !== true && payload.email_verified !== "true") throw new Error("email not verified");
  const domain = (env.COMPANY_DOMAIN || "").trim();
  if(domain){ const ed = (payload.email||"").split("@")[1]; if(payload.hd !== domain && ed !== domain) throw new Error("domain not allowed"); }
  return { email:payload.email, name:payload.name };
}

/* 구글 로그인 성공 뒤 공통 처리 — 사용자 upsert · 접속 집계 · 세션 쿠키 (2026-12-18, build 2026121809).
   ⚠⚠ JSON 방식(/api/auth/google)과 리디렉션 방식(/api/auth/google/redirect)이 **반드시 이것 하나를 같이 쓴다.**
      둘로 갈라 두면 한쪽만 고치는 사고가 난다(권한 승격·접속 집계가 한쪽에서만 도는 식). */
async function finishGoogleLogin(user, env){
  try{
    if(isMasterEmail(env, user.email)) await env.DB.prepare("INSERT INTO users (email,name,last_seen,role) VALUES (?,?,datetime('now'),'admin') ON CONFLICT(email) DO UPDATE SET name=excluded.name, last_seen=datetime('now'), role='admin'").bind(user.email, user.name||"").run();
    else await env.DB.prepare("INSERT INTO users (email,name,last_seen) VALUES (?,?,datetime('now')) ON CONFLICT(email) DO UPDATE SET name=excluded.name, last_seen=datetime('now')").bind(user.email, user.name||"").run();
  }catch(_){}
  try{ await env.DB.prepare("INSERT OR IGNORE INTO visit_days (email,d) VALUES (?,?)").bind(user.email, kstDay()).run(); }catch(_){}
  return sessionCookie(await createSessionToken(user, env));
}


/* =====================================================================
 *  Trello 동기화 (2026-08-26)
 *  - 대상: 보드(TRELLO_BOARD)의 리스트 중 "마일스톤 이름과 같은 이름"의 리스트. 예) 리스트 M10 → 마일스톤 [M10]
 *  - 트렐로 카드 생성/이름변경 → 보드 Task 생성/이름 갱신 (분류는 항상 "개발")
 *  - 트렐로 카드 삭제·보관(archive) → 보드 Task 삭제
 *  - 보드에서 연결된 Task 삭제 → 트렐로 카드 삭제
 *  - 보드에서 만든 Task 는 트렐로로 보내지 않는다(단방향 생성)
 *  - 카드를 대상 밖 리스트로 옮겨도 Task 는 그대로 둔다(오조작 방지)
 *  필요한 환경변수: TRELLO_KEY, TRELLO_TOKEN, TRELLO_SECRET(웹훅 서명 검증), TRELLO_BOARD(선택)
 * ===================================================================== */
const TRELLO_API = "https://api.trello.com/1";
const TRELLO_MAX_AUTO_DELETE = 10;   // 한 번에 이 개수를 넘는 삭제는 트렐로에 반영하지 않는다(사고 방지)
const trelloReady = env => !!(env.TRELLO_KEY && env.TRELLO_TOKEN);
const trelloBoardId = env => String(env.TRELLO_BOARD || "NfAsSWHN").trim();
async function trelloFetch(env, path, init){
  const sep = path.includes("?") ? "&" : "?";
  const auth = `key=${encodeURIComponent(env.TRELLO_KEY)}&token=${encodeURIComponent(env.TRELLO_TOKEN)}`;
  const r = await fetch(`${TRELLO_API}${path}${sep}${auth}`, init);
  const txt = await r.text();
  if(!r.ok) throw new Error(`trello ${r.status} ${path.split("?")[0]} :: ${txt.slice(0,180)}`);
  try{ return JSON.parse(txt); }catch(_){ return txt; }
}
/* === 카드 상세 읽기 (2026-10-14) — 좌측 슬롯의 「트렐로 카드」 뷰가 쓴다 ===
   · **읽기 전용.** 트렐로를 고치지 않는다. 수정은 카드 주소로 열어서 한다.
   · **노출 범위: 전원**(viewer 포함) — 사용자 결정. 좁히려면 아래 TRELLO_CARD_EDITOR_ONLY 만 true 로.
   · 중첩 파라미터(list/members/checklists/actions/attachments)를 한 번에 붙여 **트렐로 호출 1회**로 끝낸다.
   · 60초 메모리 캐시. Workers 아이솔레이트가 살아 있는 동안만 유효한 best-effort 다. [[free-tier-budget]] */
const TRELLO_CARD_EDITOR_ONLY = false;
const CARD_TTL_MS = 60000;
const CARD_CACHE = new Map();                       // cardId -> { at, data }
function cardCacheGet(id){ const e=CARD_CACHE.get(id); if(!e) return null;
  if(Date.now()-e.at > CARD_TTL_MS){ CARD_CACHE.delete(id); return null; } return e.data; }
function cardCachePut(id, data){ if(CARD_CACHE.size > 200) CARD_CACHE.clear(); CARD_CACHE.set(id, { at:Date.now(), data }); }
function shapeCard(c){
  const mem = {};
  (c.members||[]).forEach(m=>{ mem[m.id] = m.fullName || m.username || ""; });
  const checklists = (c.checklists||[]).map(cl=>({
    name: cl.name||"",
    items: (cl.checkItems||[]).sort((a,b)=>(a.pos||0)-(b.pos||0)).map(it=>({
      name: it.name||"", done: it.state==="complete", due: it.due||"",
      member: mem[it.idMember] || (it.idMember?"(외부)":"") })),
  }));
  const total = checklists.reduce((n,cl)=>n+cl.items.length,0);
  const done  = checklists.reduce((n,cl)=>n+cl.items.filter(i=>i.done).length,0);
  return {
    id: c.id, name: c.name||"", desc: c.desc||"", url: c.shortUrl||"",
    list: (c.list && c.list.name) || "", closed: !!c.closed,
    due: c.due||"", dueComplete: !!c.dueComplete, at: c.dateLastActivity||"",
    labels: (c.labels||[]).map(l=>({ name:l.name||"", color:l.color||"" })),
    members: Object.values(mem).filter(Boolean),
    checklists, checkDone: done, checkTotal: total,
    comments: (c.actions||[]).filter(a=>a.type==="commentCard").slice(0,10).map(a=>({
      by: (a.memberCreator && (a.memberCreator.fullName||a.memberCreator.username)) || "",
      text: (a.data && a.data.text) || "", at: a.date||"" })),
    attachments: (c.attachments||[]).map(a=>({ name:a.name||a.url||"", url:a.url||"" })).slice(0,10),
  };
}
/* 웹훅의 idModel 은 짧은 링크(NfAsSWHN)를 받지 않고 24자리 보드 ID만 받는다.
 * 목록·카드 조회는 짧은 링크로도 되므로, 웹훅 등록 때만 실제 ID로 바꿔서 쓴다. */
const TRELLO_ID_CACHE = {};
async function trelloRealBoardId(env){
  const raw = trelloBoardId(env);
  if(/^[0-9a-f]{24}$/i.test(raw)) return raw;
  if(TRELLO_ID_CACHE[raw]) return TRELLO_ID_CACHE[raw];
  const b = await trelloFetch(env, `/boards/${raw}?fields=id`);
  const id = b && b.id;
  if(id) TRELLO_ID_CACHE[raw] = id;
  return id || raw;
}

/* "[M10]" 과 "M10" 을 같은 것으로 본다 */
/* ⚠⚠ 이모지·기호를 먼저 지운다 (2026-12-21, build 2026122102).
   [stated] "M11 폴리싱 혹은 M11 overdue 타겟으로 trello에서 일감 생성해도 마일스톤 웹뷰에 노출되도록"
   리스트 이름이 **「🛠️[M11] 폴리싱」처럼 이모지로 시작**하면 첫 낱말이 `🛠️[M11]` 이 돼
   `[M11]` 과 매칭되지 않았다 — 그래서 그 리스트 카드가 보드에 안 들어왔다.
   ⚠ `⭕`·`🚧`·`✅`·`📌` 도 같이 지워진다. 「🚧QA 요청」→「QA」 같은 후보가 생기지만
     마일스톤 이름이 `[M9]`~`[M15]` 라 오탐이 없다 — **마일스톤을 「QA」·「검증」 같은 이름으로 만들면 다시 볼 것.** */
const msKey = v => String(v||"")
  .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu,"")
  .replace(/[\[\]()\s_·-]/g,"").toUpperCase();
/* 리스트 이름에 메모가 붙어도 마일스톤을 찾아낸다. 위에서부터 순서대로 시도:
 *   1) 이름 전체        "M10"          → [M10]
 *   2) 괄호 안 제거      "M10 (9/18)"   → [M10]
 *   4) 대괄호 안        "폴리싱 [M11]" → [M11]   (2026-12-21 추가)
 *   3) 첫 낱말만        "M10 - 9/18"   → [M10]
 * 마일스톤 이름 쪽도 같은 방식으로 정리해서 비교한다. */
function msVariants(v){
  const raw = String(v||"");
  const br = (raw.match(/\[([^\]]+)\]/)||[])[1] || "";            /* 4) 대괄호 안 — "폴리싱 [M11]" → [M11] */
  const out = [msKey(raw), msKey(raw.replace(/\([^)]*\)/g," ")), msKey(raw.trim().split(/\s+/)[0]||""), msKey(br)];
  return out.filter((x,i)=>x && out.indexOf(x)===i);
}
function msIdForList(st, listName){
  const ks = msVariants(listName); if(!ks.length) return null;
  const list = (st.milestones||[]).filter(x => x && !x.free);
  for(const k of ks){
    const m = list.find(x => msVariants(x.name).includes(k));
    if(m) return m.id;
  }
  return null;
}
/* 이름 대조용 키: 앞뒤 공백·연속 공백·대소문자 무시 */
const nameKey = v => String(v||"").replace(/\s+/g," ").trim().toLowerCase();
/* 웹훅 payload 의 card 에는 shortUrl 이 없고 shortLink 만 온다. 없으면 카드 ID로 URL 을 만든다. */
const cardUrl = c => (c && (c.shortUrl || c.url ||
  (c.shortLink ? "https://trello.com/c/"+c.shortLink : (c.id ? "https://trello.com/c/"+c.id : "")))) || "";
/* 연결된 Task 에 트렐로 링크가 비어 있으면 채워 준다 */
function fillCardLink(t, c){
  if(!t) return false;
  if(!t.links) t.links = { plan:"", trello:"" };
  const u = cardUrl(c);
  if(u && !t.links.trello){ t.links.trello = u; return true; }
  return false;
}
const firstDevStatus = st => {
  const l = st && st.trackStatuses && st.trackStatuses["개발"];
  return (Array.isArray(l) && l.length && l[0] && l[0].key) || "대기";
};
function taskFromCard(st, card, listName){
  const msId = msIdForList(st, listName);
  const fb = ((st.milestones||[]).find(m=>m && !m.free) || {}).id;
  return { id: "tr_"+card.id, name: (card.name||"").trim() || "(제목 없음)",
    track: "개발", status: firstDevStatus(st), milestoneId: msId || fb, kickoff: "예정",
    links: { plan:"", trello: cardUrl(card) }, depts: {},
    trelloCardId: card.id, trelloList: listName || "" };
}
/* 카드 1장을 상태에 반영: 이름이 같은(아직 연결 안 된) 개발 Task 가 딱 하나면 그 Task 에 연결하고,
 * 없으면 새로 만든다. 같은 이름이 둘 이상이면 어느 것인지 알 수 없으므로 아무것도 하지 않는다.
 * 반환: "linked" | "added" | "ambiguous" | false */
function attachOrCreate(st, card, listName){
  if(!Array.isArray(st.tasks)) st.tasks = [];
  if(st.tasks.some(t => t && t.trelloCardId === card.id)) return false;
  const nm = (card.name||"").trim() || "(제목 없음)";
  const k = nameKey(nm);
  let cands = st.tasks.filter(t => t && !t.trelloCardId && (t.track||"개발")==="개발" && nameKey(t.name)===k);
  if(cands.length > 1){
    const msId = msIdForList(st, listName);
    const same = cands.filter(t => t.milestoneId === msId);
    if(same.length === 1) cands = same;
  }
  if(cands.length > 1) return "ambiguous";
  if(cands.length === 1){
    const t = cands[0];
    t.trelloCardId = card.id; t.trelloList = listName || "";
    t.name = nm;                                  // 이름은 트렐로가 기준 (공백·대소문자 차이도 즉시 맞춘다)
    fillCardLink(t, card);
    return "linked";
  }
  st.tasks.unshift(taskFromCard(st, card, listName));
  return "added";
}

/* 붙여넣은 트렐로 카드 주소에서 식별자(shortLink 또는 24자리 id)를 뽑는다.
 *   https://trello.com/c/AbCdEfGh/123-카드이름  → AbCdEfGh
 *   생 id 나 shortLink 만 붙여넣어도 받아 준다. */
function trelloCardKey(v){
  const s0 = String(v||"").trim(); if(!s0) return "";
  const m = s0.match(/trello\.com\/c\/([A-Za-z0-9]+)/i);
  if(m) return m[1];
  if(/^[A-Za-z0-9]{8,24}$/.test(s0)) return s0;
  return "";
}
/* Task 1건을 카드와 맞춘다. 이름·리스트·링크를 트렐로 기준으로 갱신. */
function applyCardToTask(st, t, card, listName){
  let ch=false;
  const nm=(card.name||"").trim() || "(제목 없음)";
  if(t.trelloCardId !== card.id){ t.trelloCardId = card.id; ch=true; }
  if((t.trelloList||"") !== (listName||"")){ t.trelloList = listName||""; ch=true; }
  if(t.name !== nm){ t.name = nm; ch=true; }                    // 이름은 트렐로가 기준
  if(!t.links) t.links={plan:"",trello:""};
  const u=cardUrl(card);
  if(u && t.links.trello !== u){ t.links.trello = u; ch=true; }
  return ch;
}

/* 「🗄 보관됨」 표시를 **카드의 지금 값**으로 맞춘다 (2026-12-21, build 2026122103)
   웹훅은 순서를 보장하지 않는다. 담당자가 보관했다가 몇 초 만에 되돌리면 해제 웹훅이 먼저 처리되어
   (플래그가 아직 없으니) 공회전하고, 뒤이어 도착한 보관 웹훅이 플래그를 박아 **낡은 값으로 영구히 남는다.**
   실제 사고: 카드 6af17703… 12/21 13:44:19 보관 → 13:44:21 해제 → 보드에만 「보관됨」 이 남았다.
   Task 단위 동기화는 카드를 직접 읽어 오므로 card.closed 가 진실이다 — 리스트 범위와 무관하게 고친다.
   바뀌었으면 "set"/"clear", 그대로면 "" 를 돌려준다. */
function syncArchFlag(t, card){
  if(card && card.closed){ if(!t.trelloClosed){ t.trelloClosed = true; return "set"; } return ""; }
  if(t.trelloClosed){ delete t.trelloClosed; return "clear"; }
  return "";
}

/* 상태를 읽어 고치고 저장(낙관적 잠금 재시도). fn(st) 이 true 를 돌려주면 저장한다. */
async function mutateState(env, who, fn){
  for(let i=0;i<4;i++){
    const cur = await env.DB.prepare("SELECT data, version FROM app_state WHERE id='main'").first();
    if(!cur) return { ok:false, reason:"no-state" };
    let st; try{ st = JSON.parse(cur.data); }catch(_){ return { ok:false, reason:"bad-state" }; }
    const changed = await fn(st);
    if(!changed) return { ok:true, changed:false };
    const res = await env.DB.prepare("UPDATE app_state SET data=?, version=version+1, updated_at=datetime('now'), updated_by=? WHERE id='main' AND version=?")
      .bind(JSON.stringify(st), who, cur.version).run();
    if(res && res.meta && res.meta.changes) return { ok:true, changed:true };
  }
  return { ok:false, reason:"conflict" };
}
/* 트렐로 웹훅 서명 검증: base64(HMAC-SHA1(secret, body + callbackURL)) */
async function trelloSigOk(request, env, bodyText, callbackUrl){
  const secret = env.TRELLO_SECRET; if(!secret) return false;
  const sig = request.headers.get("x-trello-webhook") || "";
  if(!sig) return false;
  try{
    const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name:"HMAC", hash:"SHA-1" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", k, enc.encode(bodyText + callbackUrl));
    return sig === btoa(String.fromCharCode(...new Uint8Array(mac)));
  }catch(_){ return false; }
}
const trelloCallbackUrl = (env, url) => String(env.TRELLO_CALLBACK || (url.origin + "/api/trello/webhook"));

/* ===== QA 보드 Closed 알림 (2026-12-23, build 2026122301) =====
   [stated] "QA Board에 티켓이 Closed되면 특정 인원에게 카카오 알람이 갔으면 합니다." · 받는 사람은 "추가할 수 있도록"
   · 판정: QA 보드 카드가 **「Closed」 리스트로 옮겨진 순간**(updateCard + listAfter). 카드 보관(archive)·Resolved·이슈 아님은 아니다.
   · 받는 사람은 app_state 의 **별도 행**(id='qa_closed', data={emails:[…]})에 둔다 — 보드 state 에 필드를 더하면
     APP_MIN_BUILD 를 올려 전원을 강제 새로고침시켜야 하고, 웹훅마다 큰 state 를 읽게 된다.
   · 봇 키(개인 DM)가 있을 때만 보낸다 — 단톡방 웹훅으로 퍼지지 않게(svnNotify 와 같은 규칙).
   · 상한 12명: 웹훅 1건이 한 사람당 외부 요청 3~4건을 쓴다(무료 플랜은 요청당 50건). */
const QA_REAL_FALLBACK = "61014a91912af68de47648fb";            // NqVTDdgX 의 실제 id (2026-12-23 확인)
const QA_CLOSED_MAX = 12;
async function qaRealBoardId(env){
  const raw = trelloQaBoardId(env);
  if(/^[0-9a-f]{24}$/i.test(raw)) return raw;
  if(raw === "NqVTDdgX") return QA_REAL_FALLBACK;
  if(TRELLO_ID_CACHE[raw]) return TRELLO_ID_CACHE[raw];
  try{ const b = await trelloFetch(env, `/boards/${raw}?fields=id`); if(b && b.id) return (TRELLO_ID_CACHE[raw] = b.id); }catch(_){}
  return raw;
}
const qaIsClosedList = n => String(n||"").replace(/[^A-Za-z가-힣]/g,"").toLowerCase() === "closed";
async function qaClosedRow(env){
  const r = await env.DB.prepare("SELECT data, version FROM app_state WHERE id='qa_closed'").first();
  let emails = []; try{ const j = JSON.parse(r.data); if(Array.isArray(j.emails)) emails = j.emails; }catch(_){}
  return { emails, version: r ? r.version : null };
}
/* 넣고 빼기 — 통째 덮어쓰기가 아니라 **더할 것·뺄 것**만 받는다(둘이 동시에 고쳐도 서로 지우지 않게) */
async function qaClosedEdit(env, who, add, remove){
  for(let i=0;i<4;i++){
    const cur = await qaClosedRow(env);
    const rm = new Set(remove);
    const next = cur.emails.filter(e => !rm.has(e));
    add.forEach(e => { if(!next.includes(e)) next.push(e); });
    if(next.length > QA_CLOSED_MAX && next.length > cur.emails.length) return { err:"too-many", emails:cur.emails };
    const data = JSON.stringify({ emails: next });
    const res = cur.version === null
      ? await env.DB.prepare("INSERT OR IGNORE INTO app_state (id,data,version,updated_at,updated_by) VALUES ('qa_closed',?,1,datetime('now'),?)").bind(data, who).run()
      : await env.DB.prepare("UPDATE app_state SET data=?, version=version+1, updated_at=datetime('now'), updated_by=? WHERE id='qa_closed' AND version=?").bind(data, who, cur.version).run();
    if(res && res.meta && res.meta.changes) return { emails: next };
  }
  return { err:"conflict" };
}
async function applyQaAction(env, act){
  const d = (act && act.data) || {}, card = d.card || {};
  if(!act || act.type !== "updateCard" || !d.listAfter || !card.id) return false;
  if(!qaIsClosedList(d.listAfter.name) || qaIsClosedList(d.listBefore && d.listBefore.name)) return false;
  if(!env.KAKAO_BOT_KEY) return false;
  const { emails } = await qaClosedRow(env);
  if(!emails.length) return false;
  const mc = act.memberCreator || {}, who = mc.fullName || mc.username || "";
  const segs = [{ text:`✅ 【QA Closed】${who ? " " + who : ""}\n`, bold:true }, { text:`${(card.name||"").trim() || "(제목 없음)"}\n`, bold:true }];
  if(d.listBefore && d.listBefore.name) segs.push({ text:`${d.listBefore.name} → ${d.listAfter.name}\n`, color:"grey" });
  segs.push({ text:"📋 Trello ", italic:true, color:"grey" }, { text:"[LINK]", url:`https://trello.com/c/${card.shortLink || card.id}` });
  const text = segs.map(x=>x.text).join("");
  let n = 0;
  for(const email of emails){ const r = await dmKakaoOne(env, email, () => ({ text, blocks:[textBlock(segs)] })); if(r && r.ok) n++; }
  return n > 0;
}

/* 웹훅 액션 1건 반영 */
async function applyTrelloAction(env, act, origin){
  const type = act && act.type, d = (act && act.data) || {};
  /* QA 보드는 Closed 알림만 — 아래 Task 동기화로 절대 흘려보내지 않는다 (2026-12-23) */
  if(d.board && d.board.id && d.board.id === await qaRealBoardId(env)) return applyQaAction(env, act);
  /* 시네마 보드 이벤트는 따로 처리한다 — 개발 보드 규칙(리스트=마일스톤)과 섞이면 안 된다 */
  if(d.board && d.board.id && d.board.id === await cineRealBoardId(env)) return applyCineAction(env, act);
  const card = d.card || {}; if(!card.id) return false;
  const listName = (d.list && d.list.name) || (d.listAfter && d.listAfter.name) || "";
  const findIdx = st => (st.tasks||[]).findIndex(t => t && t.trelloCardId === card.id);

  if(type === "deleteCard"){
    return (await mutateState(env, "trello", st => {
      const i = findIdx(st); if(i < 0) return false; st.tasks.splice(i,1); return true; })).changed;
  }
  if(type === "createCard" || type === "copyCard" || type === "moveCardToBoard"){
    /* 새 카드로 **Task 가 생긴 경우에만** 카카오워크 알림 (2026-12-02, build 2026120204).
       "linked"(기존 Task 에 카드만 붙은 것)는 신규 티켓이 아니므로 알리지 않는다. */
    let made = null, mails = [], snap = null;
    const res = await mutateState(env, "trello", st => {
      if(!msIdForList(st, listName)) return false;            // 대상 리스트가 아니면 무시
      const r = attachOrCreate(st, card, listName);            // 같은 이름 Task 가 있으면 중복 생성 대신 연결
      if(r === "added"){ made = st.tasks[0]; mails = (st.notifyEmails||[]).slice(); snap = st; }
      return r === "linked" || r === "added"; });
    if(res && res.changed && made){
      try{ await sendNewTaskMail(env, [made], mails, "트렐로", origin||"", snap); }catch(_){}
    }
    return res && res.changed;
  }
  if(type === "updateCard"){
    const old = d.old || {};
    /* 보관(archive) → **Task 를 지우지 않는다** (2026-11-25, build 2026112503)
       사용자 제보: "담당자들이 실수로 아카이브했다가 바로 되돌리는데, 그때 웹뷰 값이 전부 날아간다."
       예전엔 여기서 splice 로 지웠고, 보관을 풀면 attachOrCreate 가 **빈 Task 를 새로 만들었다**
       → 부서·담당자·일정·우선순위·볼륨·라벨·메모·킥오프가 전부 초기화. 이제 표시만 남긴다. */
    if(old.closed === false && card.closed === true){
      return (await mutateState(env, "trello", st => {
        const i = findIdx(st); if(i < 0) return false;
        if(st.tasks[i].trelloClosed) return false;
        st.tasks[i].trelloClosed = true; return true; })).changed;
    }
    if(old.closed === true && card.closed === false){        // 보관 해제 → 표시만 지우면 값이 그대로 돌아온다
      return (await mutateState(env, "trello", st => {
        const i = findIdx(st);
        if(i >= 0){ if(!st.tasks[i].trelloClosed) return false; delete st.tasks[i].trelloClosed; return true; }
        const ln = listName || (d.list && d.list.name) || "";
        if(!msIdForList(st, ln)) return false;
        const r = attachOrCreate(st, card, ln);
        return r === "linked" || r === "added"; })).changed;
    }
    if(Object.prototype.hasOwnProperty.call(old, "name")){    // 이름 변경 → 트렐로가 기준
      return (await mutateState(env, "trello", st => {
        const i = findIdx(st); if(i < 0) return false;
        const nm = (card.name||"").trim() || "(제목 없음)";
        const filled = fillCardLink(st.tasks[i], card);        // 링크가 비어 있으면 이 참에 채운다
        if(st.tasks[i].name === nm) return filled;
        st.tasks[i].name = nm; return true; })).changed;
    }
    if(d.listAfter){                                          // 리스트 이동
      return (await mutateState(env, "trello", st => {
        const i = findIdx(st);
        const after = d.listAfter.name || "";
        if(i < 0){                                            // 밖에 있던 카드가 대상 리스트로 들어옴 → 등록
          if(!msIdForList(st, after)) return false;
          const r = attachOrCreate(st, card, after);
          return r === "linked" || r === "added";
        }
        if(st.tasks[i].trelloList === after) return false;     // 밖으로 나가도 Task 는 그대로 둔다
        st.tasks[i].trelloList = after;
        const ms = msIdForList(st, after); if(ms) st.tasks[i].milestoneId = ms;
        return true; })).changed;
    }
  }
  return false;
}

/* 전체 가져오기 — 웹훅이 놓친 것 복구 + 최초 1회 도입용
 *  opts.dry       : true 면 계산만 하고 저장하지 않는다(미리보기)
 *  opts.linkByName: true(기본) 면 "이름이 같은 기존 Task" 를 새로 만들지 않고 그 Task에 카드를 연결한다.
 *                   같은 이름이 2개 이상이면 어느 것인지 알 수 없으므로 아무것도 하지 않고 보고만 한다. */
async function trelloImportAll(env, who, opts){
  const dry = !!(opts && opts.dry);
  const linkByName = !opts || opts.linkByName !== false;
  const board = trelloBoardId(env);
  const lists = await trelloFetch(env, `/boards/${board}/lists?fields=id,name&filter=open`);
  const cards = await trelloFetch(env, `/boards/${board}/cards?fields=id,name,idList,shortUrl&filter=open`);
  const byId = {}; (lists||[]).forEach(l => byId[l.id] = l.name);
  const summary = { dry, linkByName, added:0, linked:0, renamed:0, removed:0, skippedRemoval:0,
                    lists:[], linkedNames:[], addedNames:[], ambiguous:[], removedNames:[] };
  await mutateState(env, who, st => {
    const scope = (lists||[]).filter(l => msIdForList(st, l.name));
    summary.lists = scope.map(l => l.name);
    const scopeIds = new Set(scope.map(l => l.id));
    const inScope = (cards||[]).filter(c => scopeIds.has(c.idList));
    if(!Array.isArray(st.tasks)) st.tasks = [];
    let changed = false;

    /* 보드에서 일부러 지운 Task 의 카드가 가져오기로 되살아나지 않게 한다(2026-09-12) */
    const ignored = new Set(Array.isArray(st.trelloIgnored) ? st.trelloIgnored : []);
    const skipped = new Set();                             // Set 으로 세야 재시도 때 중복 집계되지 않는다
    inScope.forEach(c => {
      if(ignored.has(c.id)){ skipped.add(c.id); summary.ignored = skipped.size; return; }
      const nm = (c.name||"").trim() || "(제목 없음)";
      const listName = byId[c.idList];
      const i = st.tasks.findIndex(t => t && t.trelloCardId === c.id);
      if(i >= 0){                                            // 이미 연결됨 → 이름·링크만 맞춘다
        if(st.tasks[i].trelloClosed){ delete st.tasks[i].trelloClosed; summary.reopened=(summary.reopened||0)+1; changed = true; }
        if(fillCardLink(st.tasks[i], c)) changed = true;
        if(st.tasks[i].name !== nm){ st.tasks[i].name = nm; summary.renamed++; changed = true; }
        return;
      }
      if(!linkByName){                                       // 이름 연결을 끄면 무조건 새로 만든다
        st.tasks.unshift(taskFromCard(st, c, listName));
        summary.added++; if(summary.addedNames.length < 50) summary.addedNames.push(nm);
        changed = true; return;
      }
      const r = attachOrCreate(st, c, listName);
      if(r === "ambiguous"){ summary.ambiguous.push({ name:nm, list:listName }); return; }
      if(r === "linked"){ summary.linked++; if(summary.linkedNames.length < 50) summary.linkedNames.push(nm); changed = true; return; }
      if(r === "added"){ summary.added++; if(summary.addedNames.length < 50) summary.addedNames.push(nm); changed = true; }
    });

    /* 보드에서 사라진(삭제·보관) 카드에 연결된 Task — **지우지 않고 「보관됨」 표시만** 한다.
       (2026-11-25) 가져오기는 열린 카드만 받으므로 보관된 카드가 전부 여기로 떨어진다.
       예전엔 10건까지 자동 삭제했는데, 그 길로 실수 보관 한 건에 값이 통째로 날아갔다.
       진짜로 뺄 Task 는 보드에서 직접 지운다(카드는 그대로 — trelloIgnored 로 다시 안 들어온다). */
    const openIds = new Set((cards||[]).map(c => c.id));      // 보드의 열린 카드 전체(대상 밖 리스트 포함)
    const dead = st.tasks.filter(t => t && t.trelloCardId && t.track !== CINE_TRACK && !openIds.has(t.trelloCardId) && !t.trelloClosed);
    if(dead.length){
      dead.forEach(t => { t.trelloClosed = true; });
      summary.closedMarked = dead.length;
      summary.closedNames = dead.slice(0,50).map(t => t.name);
      changed = true;
    }
    return dry ? false : changed;                            // 미리보기면 저장하지 않는다
  });
  return summary;
}


/* =====================================================================
 * 분류 「시네마」 — 트렐로 「Project_R [시퀀스 제작]」 보드(mUN5GOkj) 자동 등록 (2026-12-16)
 * [stated] "이거 전용 분류를 만들어야 … 명칭 「시네마」 … 트렐로 카드리스트에 포함된 것 기반으로 자동으로 등록
 *          … 시네마쪽 분류는 관리가 제 주체가 아니라서 꼼꼼하게 신경쓰지 않을 것 같거든요"
 * [stated] 진행 = 레이아웃 · 연출/애니메이션 제작 · 이펙트 / 완료 = 시퀀스 완료 · 다이얼로그 완료 / 나머지 리스트 제외
 * [stated] 마일스톤 = 카드 라벨(M11·M12…), 처음 가져오기는 진행 리스트만, 막대 없이 「리스트 단계·담당·마지막 활동일」
 *
 *  - **트렐로가 기준**: 이름·상태(=리스트)·담당(=카드 멤버)·마지막 활동일을 카드에서 그대로 받는다.
 *  - 새 Task 는 **진행 리스트 카드만** 만든다. 완료 리스트에서 처음 보는 카드는 만들지 않는다(옛 완료 180여 장 제외).
 *  - 제외 리스트(보류·탬플릿·리깅 등)로 옮겨지면 지우지 않고 `cineOut` 표시 → 화면에서 숨김. 돌아오면 다시 보인다.
 *  - 마일스톤: 라벨 중 마일스톤 이름과 맞는 것(msIdForList 규칙) — 없으면 손대지 않는다(새 Task 는 「마일스톤 미지정」).
 *  - 개발 보드 동기화(attachOrCreate · 가져오기의 보관 표시)와 섞이지 않게 track 「시네마」 로 갈라 둔다.
 *  - 요청: 웹훅 1건당 카드 1장 읽기(+D1 1회). 가져오기는 트렐로 3회. [[free-tier-budget]]
 * ===================================================================== */
const CINE_TRACK = "시네마";
const cineBoardId = env => String(env.TRELLO_BOARD_CINE || "mUN5GOkj").trim();
const CINE_REAL_FALLBACK = "6826bf6ba9e1b24b5a8feafd";            // mUN5GOkj 의 실제 id (2026-12-16 확인)
const cineNorm = v => String(v||"").replace(/[\s\/·_-]/g,"");
const CINE_STATUSES = [
  { key:"레이아웃", color:"#8b5cf6" },
  { key:"연출 / 애니메이션 제작", color:"#ec4899" },
  { key:"이펙트", color:"#f59e0b" },
  { key:"완료", color:"#10b981", done:true },
];
const CINE_ACTIVE = { "레이아웃":"레이아웃", "연출애니메이션제작":"연출 / 애니메이션 제작", "이펙트":"이펙트" };
const CINE_DONE = ["시퀀스완료","다이얼로그완료"];
const cineListKind = ln => { const k = cineNorm(ln); return CINE_ACTIVE[k] ? "active" : CINE_DONE.includes(k) ? "done" : ""; };
async function cineRealBoardId(env){
  const raw = cineBoardId(env);
  if(/^[0-9a-f]{24}$/i.test(raw)) return raw;
  if(TRELLO_ID_CACHE[raw]) return TRELLO_ID_CACHE[raw];
  if(raw === "mUN5GOkj") return (TRELLO_ID_CACHE[raw] = CINE_REAL_FALLBACK);
  try{ const b = await trelloFetch(env, `/boards/${raw}?fields=id`); if(b && b.id) return (TRELLO_ID_CACHE[raw] = b.id); }catch(_){}
  return raw;
}
/* 상태 목록 보장 — 사용자가 이름·색을 바꿔도 덮지 않고, 빠진 키만 완료 앞에 넣는다 */
function cineEnsureStatuses(st){
  if(!st.trackStatuses || typeof st.trackStatuses !== "object") st.trackStatuses = {};
  let l = st.trackStatuses[CINE_TRACK];
  if(!Array.isArray(l) || !l.length){ st.trackStatuses[CINE_TRACK] = CINE_STATUSES.map(x=>({ ...x })); return true; }
  let ch = false;
  CINE_STATUSES.filter(x=>!x.done).forEach(x=>{
    if(l.some(y=>y && y.key===x.key)) return;
    const di = l.findIndex(y=>y && y.done); l.splice(di<0 ? l.length : di, 0, { ...x }); ch = true; });
  if(!l.some(y=>y && y.done)){ l.push({ ...CINE_STATUSES[CINE_STATUSES.length-1] }); ch = true; }
  return ch;
}
const cineDoneKey = st => ((st.trackStatuses[CINE_TRACK]||[]).find(x=>x && x.done) || {}).key || "완료";
/* 라벨 → 마일스톤. 여러 개면 마일스톤 목록에서 뒤쪽(최신) 것 */
function cineMsFromLabels(st, labels){
  const ms = (st.milestones||[]).filter(x=>x && !x.free);
  let best = -1;
  (labels||[]).forEach(l=>{ const id = msIdForList(st, l && l.name); if(!id) return;
    const i = ms.findIndex(x=>x.id===id); if(i > best) best = i; });
  return best >= 0 ? ms[best].id : null;
}
const cineFreeId = st => ((st.milestones||[]).find(m=>m && m.free) || {}).id || "__free";
/* 카드 1장 반영. c = { id, name, closed, shortUrl|shortLink, dateLastActivity, labels:[{name}], memberNames:[...] }
   반환 "added" | "updated" | false */
function cineApply(st, c, listName, allowCreate){
  if(!Array.isArray(st.tasks)) st.tasks = [];
  const statusCh = cineEnsureStatuses(st);
  const kind = cineListKind(listName);
  let t = st.tasks.find(x => x && x.trelloCardId === c.id);
  if(t && (t.track||"개발") !== CINE_TRACK) return statusCh ? "updated" : false;   // 개발 Task 에 손으로 붙인 카드 — 건드리지 않는다
  let added = false;
  if(!t){
    if(!allowCreate || kind !== "active" || c.closed) return statusCh ? "updated" : false;
    if(Array.isArray(st.trelloIgnored) && st.trelloIgnored.includes(c.id)) return statusCh ? "updated" : false;
    t = { id:"cn_"+c.id, name:"", track:CINE_TRACK, status:"", milestoneId:cineFreeId(st), kickoff:"Skip",
          links:{ plan:"", trello:"" }, depts:{}, trelloCardId:c.id, trelloList:"" };
    st.tasks.unshift(t); added = true;
  }
  let ch = added || statusCh;
  const set = (k, v) => { if(JSON.stringify(t[k]) !== JSON.stringify(v)){ t[k] = v; ch = true; } };
  const del = k => { if(k in t){ delete t[k]; ch = true; } };
  set("name", (c.name||"").trim() || "(제목 없음)");
  set("trelloList", listName || "");
  if(kind === "active") set("status", CINE_ACTIVE[cineNorm(listName)]);
  else if(kind === "done") set("status", cineDoneKey(st));
  if(kind) del("cineOut"); else set("cineOut", true);
  if(c.closed) set("trelloClosed", true); else del("trelloClosed");
  set("cineMembers", (c.memberNames||[]).filter(Boolean));
  if(c.dateLastActivity) set("trelloActivity", c.dateLastActivity);
  const ms = cineMsFromLabels(st, c.labels); if(ms) set("milestoneId", ms);
  if(!t.links) t.links = { plan:"", trello:"" };
  const u = cardUrl(c); if(u && t.links.trello !== u){ t.links.trello = u; ch = true; }
  return added ? "added" : (ch ? "updated" : false);
}
const CINE_FETCH_TYPES = new Set(["createCard","copyCard","moveCardToBoard","updateCard","addMemberToCard","removeMemberFromCard",
  "addLabelToCard","removeLabelFromCard","commentCard","convertToCardFromCheckItem","addAttachmentToCard","addChecklistToCard","updateCheckItemStateOnCard"]);
async function applyCineAction(env, act){
  const type = act && act.type, d = (act && act.data) || {};
  const card = d.card || {}; if(!card.id) return false;
  if(type === "deleteCard"){
    return (await mutateState(env, "trello-cine", st => {
      const i = (st.tasks||[]).findIndex(t => t && t.trelloCardId === card.id && t.track === CINE_TRACK);
      if(i < 0) return false; st.tasks.splice(i,1); return true; })).changed;
  }
  if(type === "moveCardFromBoard"){
    return (await mutateState(env, "trello-cine", st => {
      const t = (st.tasks||[]).find(x => x && x.trelloCardId === card.id && x.track === CINE_TRACK);
      if(!t || t.cineOut) return false; t.cineOut = true; return true; })).changed;
  }
  if(!CINE_FETCH_TYPES.has(type)) return false;
  /* 새로 만들어지는 카드가 진행 리스트가 아니면 읽지 않는다(트렐로 호출 절약) */
  if((type === "createCard" || type === "copyCard" || type === "convertToCardFromCheckItem") && cineListKind((d.list||{}).name) !== "active") return false;
  let c;
  try{ c = await trelloFetch(env, `/cards/${card.id}?fields=id,name,closed,shortUrl,dateLastActivity,labels,idList&list=true&list_fields=name&members=true&member_fields=fullName`); }
  catch(_){ return false; }
  if(!c || !c.id) return false;
  c.memberNames = (c.members||[]).map(m => m && (m.fullName||m.username)).filter(Boolean);
  const ln = (c.list && c.list.name) || "";
  return (await mutateState(env, "trello-cine", st => !!cineApply(st, c, ln, true))).changed;
}
/* 전체 가져오기 — 최초 도입 + 웹훅이 놓친 것 복구. 진행 리스트 카드만 새로 만들고, 이미 있는 것은 전부 맞춘다. */
async function cineImportAll(env, who, dry){
  const b = cineBoardId(env);
  const [lists, cards, members] = await Promise.all([
    trelloFetch(env, `/boards/${b}/lists?fields=id,name&filter=open`),
    trelloFetch(env, `/boards/${b}/cards?fields=id,name,idList,closed,shortUrl,dateLastActivity,labels,idMembers&filter=open`),
    trelloFetch(env, `/boards/${b}/members?fields=fullName,username`).catch(()=>[]) ]);
  const lname = {}; (lists||[]).forEach(l => lname[l.id] = l.name);
  const mname = {}; (members||[]).forEach(m => mname[m.id] = m.fullName || m.username || "");
  const summary = { dry, added:0, updated:0, closedMarked:0, addedNames:[],
    lists:(lists||[]).map(l => ({ name:l.name, kind:cineListKind(l.name) || "제외", cards:(cards||[]).filter(c=>c.idList===l.id).length })) };
  await mutateState(env, who, st => {
    let changed = false;
    (cards||[]).forEach(c => {
      c.memberNames = (c.idMembers||[]).map(id => mname[id]).filter(Boolean);
      const r = cineApply(st, c, lname[c.idList] || "", true);
      if(r === "added"){ summary.added++; if(summary.addedNames.length < 60) summary.addedNames.push(c.name); changed = true; }
      else if(r === "updated"){ summary.updated++; changed = true; }
    });
    const open = new Set((cards||[]).map(c => c.id));
    (st.tasks||[]).forEach(t => { if(t && t.track === CINE_TRACK && t.trelloCardId && !open.has(t.trelloCardId) && !t.trelloClosed){
      t.trelloClosed = true; summary.closedMarked++; changed = true; } });
    summary.total = (st.tasks||[]).filter(t => t && t.track === CINE_TRACK).length;
    return dry ? false : changed;
  });
  return summary;
}

/* 보드에서 연결된 Task 를 지우면 트렐로 카드도 삭제 (PUT /api/state 이후 백그라운드) */
/* Lab 마을 지시 게시판 — 「Lab Lead」 = 명부(org.json)의 「BR 기획 1 Lab」 부서에 **직접** 속한 사람.
   [stated] 2026-12-16 "지시는 우선 저만 쓸 수 있게 … 추후에 셀 리드도 영역을 넓히도록" → 하위 Cell 사람은 포함하지 않는다.
   org.json 은 정적 파일이라 ASSETS 로 읽고 10분 캐시(Promise 가 아니라 결과 객체만 — mineBusy 사고 참고). */
/* ===== 마을 설정은 **deploy/village.json 한 곳** (2026-12-16) =====
   [stated] "설정 한 곳으로 모으기 좋습니다" — 예전엔 Lab 목록·Lead 지정·전체 열람 인원이 워커·village.html·index.html
   세 파일에 따로 박혀 있었다. 이제 세 곳 모두 /village.json 을 읽는다. 아래 값은 **파일을 못 읽었을 때만** 쓰는 비상용.
   { labs:[Lab 부서 이름…], cineLab, leadExtra:{Lab:[email]}, viewAll:[email] } — 10분 캐시 */
let VILLAGE_LABS = ["BR 기획 1 Lab", "BR 클라이언트 Lab", "시네마 Production Lab"];
let VCFG_AT = 0;
async function villageCfg(env, url){
  if(Date.now() - VCFG_AT < 10*60*1000) return;
  VCFG_AT = Date.now();
  try{
    const r = await env.ASSETS.fetch(new Request(new URL("/village.json", url).toString()));
    const c = r.ok ? await r.json() : null;
    if(c && Array.isArray(c.labs) && c.labs.length){
      VILLAGE_LABS = c.labs.map(String);
      VILLAGE_LEAD_EXTRA = (c.leadExtra && typeof c.leadExtra === "object") ? c.leadExtra : {};
      VLEAD = { at:0, map:{} };                               // Lead 판정도 새 설정으로 다시
    }
  }catch(_){}
}
const vLab = x => VILLAGE_LABS.includes(String(x||"")) ? String(x) : VILLAGE_LABS[0];   // 옛 지시(lab 없음) = 기획 1 Lab
/* 명부에 Lab 직속으로 안 잡힌 Lab Lead — 이메일로 지정 (village.html 의 VILLAGE_LEAD_EXTRA 와 같은 목록)
   [stated] 2026-12-16 "현재 시네마 lab lead는 이동준입니다." */
let VILLAGE_LEAD_EXTRA = { "시네마 Production Lab":["samryudan@vicgamestudios.com"] };
let VLEAD = { at:0, map:{} };
/* 그 Lab 부서에 **직접** 속한 사람 = 그 Lab 의 Lead (Cell 사람은 아님) */
async function villageLeads(env, url, lab){
  if(!(Date.now() - VLEAD.at < 10*60*1000 && Object.keys(VLEAD.map).length)){
    try{
      const r = await env.ASSETS.fetch(new Request(new URL("/org.json", url).toString()));
      const o = r.ok ? await r.json() : null;
      const byId = {}; ((o && o.users) || []).forEach(u => { byId[u.id] = u; });
      const map = {};
      VILLAGE_LABS.forEach(nm => { const d = o && (o.depts||[]).find(x => x && x.name === nm);
        let ids = (d && d.members) || [];
        /* Lab 부서에 직접 속한 사람이 없으면(시네마 Production Lab — 2026-12-16 명부 기준 0명)
           하위 Cell 의 Lead(직책 resp 에 Lead/리드)가 지시를 쓴다 — 아무도 못 쓰는 게시판이 되지 않게 */
        const extra = VILLAGE_LEAD_EXTRA[nm] || [];
        if(d && !ids.length && !extra.length){
          const kids = (o.depts||[]).filter(x => x && x.parentId === d.id);
          ids = kids.flatMap(k => k.members || []).filter(id => /lead|리드|셀장|팀장/i.test(String((byId[id]||{}).resp||"")));
        }
        map[nm] = Array.from(new Set(ids.map(id => String((byId[id]||{}).email||"").toLowerCase()).filter(Boolean).concat(extra.map(e => e.toLowerCase())))); });
      VLEAD = { at:Date.now(), map };
    }catch(_){}
  }
  return VLEAD.map[vLab(lab)] || [];
}
function ordClean(b){
  const text = String((b && b.text) || "").trim().slice(0, 300);
  const to = Array.from(new Set(((b && b.to) || []).map(x => String(x||"").toLowerCase().trim()).filter(x => /^[^@\s]+@[^@\s]+$/.test(x)))).slice(0, 30);
  const taskId = String((b && b.taskId) || "").slice(0, 80);
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String((b && b.due) || "")) ? b.due : "";
  return { text, to, taskId, due };
}
/* ===== 일정 변경 기록 (2026-12-16) =====
   [stated] "일정이 필요하다면 미리 리더에게 요청해서 미루는 것이 정답 … 그것이 또 공유되어야" → 부서 칸 종료일(마감)이
   바뀔 때마다 한 줄씩 남긴다. 보드 저장(PUT /api/state) 뒤 백그라운드(waitUntil)라 저장 속도에 영향 없음.
   · 부서 칸 공통 일정(seg.ed)과 사람별 일정(asgSched[이름].ed) 둘 다. 「일정 미정」으로 돌린 것도 to:"미정".
   · 누가 바꿨는지(by·byRole)를 같이 남긴다 — 매니저 이상(리더)이 바꾼 건 「리더 조정」으로 보일 수 있게.
   · 표는 최근 3000건만 유지. */
async function recordSchedChanges(env, prevText, nextText, user, role){
  let A, B; try{ A = JSON.parse(prevText || "{}"); B = JSON.parse(nextText || "{}"); }catch(_){ return; }
  const old = new Map((A.tasks||[]).filter(t=>t&&t.id).map(t=>[t.id,t]));
  const YM = /^\d{4}-\d{2}-\d{2}$/, out = [];
  const edOf = g => (g && g.on && g.sched !== false && YM.test(g.ed||"")) ? g.ed : (g && g.on && g.sched === false ? "미정" : "");
  for(const t of (B.tasks||[])){
    const o = t && old.get(t.id); if(!o) continue;
    const D = t.depts||{}, OD = o.depts||{};
    for(const k of Object.keys(D)){
      const g = D[k], og = OD[k]; if(!g || !og || !g.on || !og.on || g.done) continue;
      const a = edOf(og), b = edOf(g);
      if(a && b && a !== b && a !== "미정") out.push({ taskId:t.id, task:t.name||"", track:t.track||"개발", ms:t.milestoneId||"", dept:k, who:(g.assignees||[]).slice(0,8), from:a, to:b });
      const AS = g.asgSched||{}, OA = og.asgSched||{};
      for(const n of Object.keys(AS)){
        const x = AS[n], y = OA[n]; if(!x || !y || x.done) continue;
        if(YM.test(x.ed||"") && YM.test(y.ed||"") && x.ed !== y.ed) out.push({ taskId:t.id, task:t.name||"", track:t.track||"개발", ms:t.milestoneId||"", dept:k, who:[n], from:y.ed, to:x.ed, own:true });
      }
    }
  }
  if(!out.length) return;
  const at = new Date().toISOString(), by = String(user.email||"").toLowerCase(), byName = user.name||"", byRole = role||"";
  try{
    await withDb(env, async () => {
      for(const d of out.slice(0, 60)) await env.DB.prepare("INSERT INTO sched_changes (at,data) VALUES (?,?)").bind(at, JSON.stringify({ ...d, by, byName, byRole })).run();
      if(Math.random() < .05) await env.DB.prepare("DELETE FROM sched_changes WHERE id NOT IN (SELECT id FROM sched_changes ORDER BY id DESC LIMIT 3000)").run();
    });
  }catch(_){}
}
/* 캐릭터 꾸미기 값 — village.html 의 AV_OPT 와 **같은 목록**이어야 한다(값이 늘면 둘 다 고칠 것) */
const AV_OPT = { hair:["short","spiky","bob","long","pony","sidepart","twin","bun","curly"], face:["round","dot","smile","sharp","sleepy"],
                 top:["tee","hoodie","jacket","shirt","knit","dress"], bottom:["pants","shorts","skirt","longskirt"],
                 acc:["none","glasses","cap","headphones","sunglasses","beanie","ribbon","catears"], hairColor:8, skin:4, topColor:11, bottomColor:8 };
function avClean(a){
  if(!a || typeof a !== "object") return null;
  const o = {};
  ["hair","face","top","bottom","acc"].forEach(k=>{ o[k] = AV_OPT[k].includes(a[k]) ? a[k] : AV_OPT[k][0]; });
  ["hairColor","skin","topColor","bottomColor"].forEach(k=>{ const n = Number(a[k]); o[k] = (Number.isInteger(n) && n>=0 && n<AV_OPT[k]) ? n : 0; });
  return o;
}
/* ===== SVN 커밋 제한 해제 요청 — 설정·알림 (2026-12-18) =====================================
   권한자 목록은 deploy/svn.json { approvers:[email…] } 한 곳. 아래 값은 파일을 못 읽었을 때만 쓰는 비상용.
   [stated] 권한자 = 김정남 (yirang@vicgamestudios.com) */
let SVN_APPROVERS = ["yirang@vicgamestudios.com"];
/* 고를 수 있는 브랜치 — [stated] 2026-12-18 "브랜치는 svn://10.10.0.253/Project_R/tags/0.0.1375.280732_M11 이거만 선택할 수 있도록"
   · "svn://10.10.0.253/Project_R/tags/ 폴더를 참조해서 진행" — 워커는 사내망(10.10.0.253)에 닿지 않아 tags 를 읽을 수 없다
     → svn.json 의 branches 목록 한 곳에서 관리한다(새 태그가 생기면 거기에 한 줄 추가 + 배포). 아래는 비상용. */
let SVN_BRANCHES = ["svn://10.10.0.253/Project_R/tags/0.0.1375.280732_M11"];
let SVN_CFG_AT = 0;
async function svnCfg(env, url){
  if(Date.now() - SVN_CFG_AT < 10*60*1000) return;
  SVN_CFG_AT = Date.now();
  try{
    const r = await env.ASSETS.fetch(new Request(new URL("/svn.json", url).toString()));
    const c = r.ok ? await r.json() : null;
    if(c && Array.isArray(c.approvers) && c.approvers.length) SVN_APPROVERS = c.approvers.map(x=>String(x).trim().toLowerCase()).filter(Boolean);
    if(c && Array.isArray(c.branches) && c.branches.length) SVN_BRANCHES = c.branches.map(x=>String(x).trim()).filter(Boolean);
    if(c && c.svnIds && typeof c.svnIds === "object"){ const m = {}; for(const [k,v] of Object.entries(c.svnIds)){ const id = String(v||"").trim().toLowerCase(); if(k && !k.startsWith("_") && /^[a-z0-9._-]{2,64}$/.test(id)) m[String(k).trim().toLowerCase()] = id; } SVN_IDS = m; }
  }catch(_){}
}
/* [stated] 2026-12-18 "신청 사유에 명확한 사유를 입력하지 않으면 승인 요청이 진행되지 않도록" — 서버(_worker.js)와 화면(svn.html)에 같은 규칙.
   ⚠ 두 곳의 함수 본문을 같이 고칠 것(한쪽만 고치면 화면은 통과하는데 서버가 거절하는 「조용한 실패」가 된다).
   막는 것: ① 공백·기호를 뺀 글자가 10자 미만 ② 자음·모음·숫자만 ③ 같은 글자 반복(서로 다른 글자 3개 이하)
            ④ 막연한 말(머지·커밋·급함·테스트·요청·부탁…)과 브랜치 이름을 빼면 5자도 안 남는 것 */
const SVN_REASON_MIN = 10;
const SVN_VAGUE = ["브랜치머지","branchmerge","머지요청","커밋요청","해제요청","부탁드립니다","부탁드려요","부탁합니다","필요합니다","해주세요","해주십시오","머지","merge","커밋","commit","테스트","test","급함","급해요","급합니다","긴급","확인","요청","작업","수정","반영","부탁","필요","브랜치","branch","트렁크","trunk","svn","해제","제한","request","please","pls","asap","urgent","update","need","fix","ㅈㅅ","ㅠ","ㅜ"];
function svnReasonProblem(reason, branch){
  const s = String(reason == null ? "" : reason).trim();
  if(!s) return "empty";
  const bare = s.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  if(bare.length < SVN_REASON_MIN) return "short";
  if(/^[ㄱ-ㅎㅏ-ㅣ0-9]+$/.test(bare)) return "jamo";
  if(new Set(bare).size <= 3) return "repeat";
  let rest = bare;
  const br = String(branch == null ? "" : branch).replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  if(br.length >= 3) rest = rest.split(br).join("");
  for(const w of SVN_VAGUE) rest = rest.split(w).join("");
  if(rest.replace(/[0-9]/g, "").length < 5) return "vague";
  return "";
}
/* 트렐로 카드 확인 (2026-12-18) — [stated] "실제 트렐로 링크만 별도로 … 트렐로 링크를 안넣으면 신청이 안되도록"
   · 주소 모양(trello.com/c/<id>)이 아니면 거절 · 트렐로가 「없다」고 하면(404·400) 거절 · 보관된 카드면 거절
   · 트렐로가 응답하지 않거나 연동 키가 없을 때는 **모양만 맞으면 받는다**(checked:false) — 트렐로 장애로 머지가 막히지 않게
   · 트렐로 호출 1회, 60초 캐시(cardCache 공용). 붙여넣을 때 미리보기 1회 + 신청 때 1회(대개 캐시) */
const svnTrelloUrlOk = u => /^https?:\/\/(www\.)?trello\.com\/c\/[A-Za-z0-9]{6,24}(\/|$|\?|#)/i.test(String(u||"").trim());
async function svnTrelloCheck(env, u){
  if(!svnTrelloUrlOk(u)) return { ok:false, why:"trello-bad" };
  const cid = trelloCardKey(u);
  const hit = cardCacheGet("svn:" + cid); if(hit) return hit;
  if(!trelloReady(env)) return { ok:true, checked:false, id:cid, url:String(u).trim(), name:"", list:"" };
  let raw;
  try{ raw = await trelloFetch(env, `/cards/${encodeURIComponent(cid)}?fields=name,shortUrl,closed&list=true&list_fields=name`); }
  catch(e){
    const m = String(e && e.message || e);
    if(/trello (404|400)\b/.test(m)) return { ok:false, why:"trello-none" };
    return { ok:true, checked:false, id:cid, url:String(u).trim(), name:"", list:"" };
  }
  if(raw && raw.closed) return { ok:false, why:"trello-closed", name: raw.name || "" };
  const out = { ok:true, checked:true, id: raw.id || cid, url: raw.shortUrl || String(u).trim(), name: raw.name || "", list: (raw.list && raw.list.name) || "" };
  cardCachePut("svn:" + cid, out);
  return out;
}
/* 기록을 볼 수 있는 사람 — [stated] 2026-12-18 "관리자 외에는 기록은 아예 보이지 않게" → 권한자 + 보드 마스터·부관리자 */
async function svnCanSeeHistory(env, email){ return svnIsApprover(email) || isAdmin(await effectiveRole(env, email)); }
/* SVN 리비전 — [stated] 2026-12-18 "커밋 완료 승인 보낼때 svn revision을 필수로 입력하게"
   「48211」「r48211」「48211, 48212」(여러 개: 쉼표·공백) 를 받는다. 숫자가 아닌 것이 섞이면 null(거절).
   ⚠ 서버(_worker.js)와 화면(svn.html)에 같은 함수 — 같이 고칠 것. */
function svnParseRevisions(s){
  const toks = String(s == null ? "" : s).split(/[\s,;]+/).map(x=>x.trim()).filter(Boolean);
  if(!toks.length || toks.length > 20) return null;
  const out = [];
  for(const t of toks){ const m = t.match(/^r?(\d{1,9})$/i); if(!m) return null; const n = Number(m[1]); if(!n) return null; if(!out.includes(n)) out.push(n); }
  return out;
}
/* 한국 시간 날짜 ↔ UTC ISO 범위. updated_at 은 toISOString()(UTC) 이라 문자열 비교로 범위를 자른다 */
let SVN_IDX = false;
function svnKstDay(ms){ return new Date((ms || Date.now()) + 9*3600000).toISOString().slice(0,10); }
function svnDayRange(day){ const t = Date.parse(day + "T00:00:00Z") - 9*3600000; return [new Date(t).toISOString(), new Date(t + 86400000).toISOString()]; }
const svnIsApprover = email => SVN_APPROVERS.includes(String(email||"").toLowerCase());
/* [stated] "사내 이메일로만 접속" — 로그인 자체가 COMPANY_DOMAIN 으로 막혀 있지만, 펫 토큰처럼 다른 길로 들어온 세션도 있으니 한 번 더 본다 */
function svnDomainOk(env, email){ const dom = (env.COMPANY_DOMAIN || "").trim().toLowerCase(); return !dom || String(email||"").toLowerCase().split("@")[1] === dom; }
/* 카카오워크를 누구에게 보냈는지(실패 포함)를 그 단계 기록에 남긴다 — 나중에 「알림이 갔었나?」를 확인할 수 있게.
   상태는 건드리지 않고 data 만 고친다(쓰기 1건). 알림이 없던 단계(확인·커밋 후 재제한)는 쓰지 않는다. */
async function svnSaveNotify(env, id, d, notify){
  if(!notify || !Array.isArray(d.ev) || !d.ev.length) return null;
  const last = d.ev[d.ev.length - 1];
  last.kakao = notify.reason === "no-key" ? { off:true } : { to: notify.sent || [], fail: notify.failed || [] };
  try{
    await env.DB.prepare("UPDATE svn_requests SET data=? WHERE id=?").bind(JSON.stringify(d), id).run();
    const now = await env.DB.prepare("SELECT id,email,status,data,created_at,updated_at FROM svn_requests WHERE id=?").bind(id).first();
    return now ? svnRow(now) : null;
  }catch(_){ return null; }
}
function svnRow(r){
  if(!r) return null;
  let d = {}; try{ d = JSON.parse(r.data) || {}; }catch(_){}
  return { id:r.id, email:String(r.email||"").toLowerCase(), status:r.status, name:d.name||"", dept:d.dept||"", branch:d.branch||"", reason:d.reason||"", trello:d.trello||null, revisions:Array.isArray(d.revisions)?d.revisions:[], svn:(d.svn&&typeof d.svn==="object")?d.svn:null, ev:Array.isArray(d.ev)?d.ev:[], remind:d.remindAt?{ at:d.remindAt, n:Number(d.remindN)||1 }:null, nudge:d.nudgeAt?{ at:d.nudgeAt, by:d.nudgeBy||"" }:null, createdAt:r.created_at, updatedAt:r.updated_at };
}
/* SVN 아이디 = 회사 이메일 @ 앞부분 ([stated] 2026-12-18 사용자 확인) */
/* 예외 — [stated] 2026-12-23 "김민승 님의 svn id가 rla0606" → 이메일 앞부분과 다른 사람은 svn.json 의 svnIds 에 「이메일: 아이디」로 적는다 (build 2026122310)
   화면도 /api/svn 응답의 svnIds 로 같은 규칙을 쓴다 — 중계기에 보내는 아이디와 서버 대조가 어긋나지 않게 */
let SVN_IDS = {};
function svnIdOf(email){ const e = String(email||"").toLowerCase(); return SVN_IDS[e] || e.split("@")[0]; }
/* 「해제 완료」「커밋 제한」에 붙어 오는 중계기 결과(권한자 PC 의 svnhelper → SVN Authz Manager 화이트리스트)를 정리한다 (build 2026121810).
   mode auto   = 중계기가 화이트리스트에 넣거나 뺐다 (ok 여야 한다. already = 원래 명단에 있어 손대지 않음 · absent = 이미 없음)
   mode manual = 중계기 없이 권한자가 Authz Manager 에서 직접 처리했다고 확인
   ⚠ 서버는 사내망에 닿지 못해 결과를 검증할 수 없다 — 기록일 뿐이다. 그래서 아이디가 신청자와 맞는지만 본다. */
function svnRelayOf(b, email){
  const r = b && b.relay;
  if(!r || typeof r !== "object") return { err:"relay-required" };
  const user = svnIdOf(email);
  if(r.mode === "manual") return { v:{ mode:"manual", user } };
  if(r.mode !== "auto") return { err:"relay-bad" };
  if(r.ok !== true || String(r.user||"").toLowerCase() !== user) return { err:"relay-bad" };
  return { v: Object.assign({ mode:"auto", user }, r.already === true ? { already:true } : {}, r.absent === true ? { absent:true } : {}) };
}
/* 받는 사람 · 머리글. ack(승인 중으로) 는 알리지 않는다 — 곧 「승인 완료」 알림이 가므로 소음만 된다.
   ⚠ 봇 키(개인 DM)가 있을 때만 보낸다 — 키가 없으면 dmKakaoList 가 단톡방 웹훅으로 떨어져 개인 요청이 퍼진다.
   ⚠ dmKakaoOne 으로 사람마다 결과를 받아 **화면에 돌려준다** — 「보냈다고 생각했는데 안 갔다」를 막는다. */
async function svnNotify(env, kind, row, actorName, origin, note){
  const SPEC = {
    request:     { to:"approvers", head:`🔓 【SVN 커밋 제한 해제 요청】 ${row.name}${row.dept?` (${row.dept})`:""}` },
    cancel:      { to:"approvers", head:`↩ 【요청 취소】 ${row.name} 님이 커밋 제한 해제 요청을 취소했습니다` },
    unlock:      { to:"owner",     head:`✅ 【커밋 제한 해제】 ${actorName} 님이 커밋 제한을 풀었습니다` },
    reject:      { to:"owner",     head:`⛔ 【요청 반려】 ${actorName} 님이 커밋 제한 해제 요청을 반려했습니다` },
    commit:      { to:"approvers", head:`📦 【커밋 완료】 ${row.name} 님이 커밋을 마쳤습니다 — 다시 커밋 제한을 걸어 주세요` },
    relockEarly: { to:"owner",     head:`🔒 【커밋 제한】 ${actorName} 님이 커밋 제한을 다시 걸었습니다` },
    nudge:       { to:"owner",     head:`📣 【커밋 완료 요청】 ${actorName} 님이 「커밋 완료」를 눌러 달라고 요청했습니다` },
    remind:      { to:"owner",     head:`⏰ 【커밋 완료 확인】 커밋 제한이 풀린 지 ${svnElapsed(row.updatedAt)} 지났습니다` },
  };
  const S = SPEC[kind];
  if(!S) return null;
  if(!env.KAKAO_BOT_KEY) return { sent:[], failed:[], reason:"no-key" };
  const to = S.to === "owner" ? [row.email] : SVN_APPROVERS.slice();
  const segs = [{ text: S.head + "\n", bold:true }];
  segs.push({ text:"🌿 브랜치  " }); segs.push({ text: row.branch + "\n", bold:true });
  if(row.reason) segs.push({ text:"📝 사유  " + row.reason + "\n" });
  if(row.trello && row.trello.url){ segs.push({ text:"📋 Trello  " + (row.trello.name ? row.trello.name + " " : "") }); segs.push({ text:"[LINK]", url: row.trello.url }); segs.push({ text:"\n" }); }
  if(note) segs.push({ text:"💬 " + note + "\n", italic:true });
  if(kind === "commit" && row.revisions && row.revisions.length){ segs.push({ text:"🔢 리비전  " }); segs.push({ text: row.revisions.map(n=>"r"+n).join(", ") + "\n", bold:true }); }
  if(kind === "unlock") segs.push({ text:"커밋을 마치면 웹에서 「커밋 완료」를 눌러 주세요.\n" });
  if(kind === "nudge") segs.push({ text:`커밋 제한이 풀린 지 ${svnElapsed(row.updatedAt)} 지났습니다. 커밋을 마쳤다면 아래 바로가기에서 「📦 커밋 완료」(리비전 입력)를 눌러 주세요 — 눌러야 권한자가 다시 제한을 걸 수 있습니다.\n` });
  if(kind === "remind") segs.push({ text:"커밋을 마쳤다면 아래 바로가기에서 「📦 커밋 완료」(리비전 입력)를 눌러 주세요. 눌러야 권한자가 다시 제한을 걸 수 있습니다.\n아직 작업 중이면 이 알림은 넘기셔도 됩니다 — 커밋 완료를 누를 때까지 근무 시간에 2시간마다 다시 알려 드립니다.\n", bold:false });
  if(origin){ segs.push({ text:"🔗 ", italic:true, color:"grey" }); segs.push({ text:"[바로가기]", url:`${origin}/svn` }); }
  const text = segs.map(x=>x.text).join("");
  const sent = [], failed = [];
  for(const email of to){
    const r = await dmKakaoOne(env, email, () => ({ text, blocks:[textBlock(segs)] }));
    (r && r.ok ? sent : failed).push(r && r.name ? r.name : email);
  }
  return { sent, failed };
}

/* ══ 커밋 완료 리마인드 (2026-12-21, build 2026122104) ══════════════════════════════════════
   [stated] "요청 해두고, 작업 담당자가 커밋 완료된 것을 놓치는 경우가 있습니다. 주기적으로 카카오워크로 보내서 눌르게"
   · 대상: status='approved' — 제한이 풀렸는데 신청자가 아직 「커밋 완료」를 안 누른 요청. 받는 사람은 신청자 본인.
   · 해제 후 SVN_REMIND_FIRST(1시간) 뒤 첫 알림, 그 뒤 SVN_REMIND_EVERY(2시간)마다. 평일 10~19시(한국)에만.
   · Pages 워커에는 크론이 없다 → 로그인한 /api 요청이 들어올 때 곁가지(waitUntil)로 검사한다.
     근무 시간에는 보드·/svn 폴링이 늘 있으니 사실상 몇 분 안에 돈다. 아무도 접속 안 하면 그동안은 안 간다.
   · 무료 한도: isolate 마다 5분에 한 번 D1 읽기(approved 행만). 보낼 때만 쓰기 1건. 하루 수백 건 수준.
   · 중복 방지: 「읽은 data 그대로일 때만」 바꾸는 조건부 UPDATE 로 먼저 차지한 쪽만 보낸다(여러 isolate 동시 실행 대비).
   · 기록(ev)에는 남기지 않는다 — data.remindAt / remindN 만 둔다(팝업에 「⏰ 알림 N회」로 보인다). updated_at 은 건드리지 않는다. */
const SVN_REMIND_FIRST = 60*60*1000, SVN_REMIND_EVERY = 2*60*60*1000, SVN_REMIND_TICK = 5*60*1000;
let SVN_REMIND_AT = 0;
function svnWorkHour(ms){ const k = new Date(ms + 9*3600000); const d = k.getUTCDay(), h = k.getUTCHours(); return d >= 1 && d <= 5 && h >= 10 && h < 19; }
function svnElapsed(iso){ const m = Math.max(0, Math.round((Date.now() - (Date.parse(iso) || Date.now()))/60000)); if(m < 60) return m + "분"; const h = Math.floor(m/60); if(h < 24) return h + "시간"; return Math.floor(h/24) + "일 " + (h%24) + "시간"; }
function svnRemindDue(raw, d, now){
  const since = Date.parse(raw.updated_at) || 0;          /* 해제 시각 — updated_at 은 상태가 바뀔 때만 바뀐다 */
  const last = Date.parse(d.remindAt || "") || 0;
  return now >= (last >= since ? last + SVN_REMIND_EVERY : since + SVN_REMIND_FIRST);
}
function svnRemindTick(env, url, ctx){
  const now = Date.now();
  if(now - SVN_REMIND_AT < SVN_REMIND_TICK) return;
  SVN_REMIND_AT = now;
  if(!env.KAKAO_BOT_KEY || !env.DB || !svnWorkHour(now)) return;   /* 봇 키 없으면 안 보낸다(단톡방 웹훅으로 퍼지지 않게) */
  const job = svnRemindRun(env, url, now).catch(()=>{});
  if(ctx && ctx.waitUntil) ctx.waitUntil(job);
}
async function svnRemindRun(env, url, now){
  let r; try{ r = await env.DB.prepare("SELECT id,email,status,data,created_at,updated_at FROM svn_requests WHERE status='approved' LIMIT 50").all(); }catch(_){ return 0; }
  let n = 0;
  for(const raw of (r && r.results) || []){
    let d; try{ d = JSON.parse(raw.data) || {}; }catch(_){ continue; }
    if(!svnRemindDue(raw, d, now)) continue;
    const nd = Object.assign({}, d, { remindAt: new Date(now).toISOString(), remindN: (Number(d.remindN) || 0) + 1 });
    const up = await env.DB.prepare("UPDATE svn_requests SET data=? WHERE id=? AND status='approved' AND data=?").bind(JSON.stringify(nd), raw.id, raw.data).run();
    if(!up || !up.meta || !up.meta.changes) continue;      /* 다른 isolate 가 먼저 보냈거나 그 사이 상태가 바뀌었다 */
    await svnNotify(env, "remind", svnRow(Object.assign({}, raw, { data: JSON.stringify(nd) })), "", url.origin);
    n++;
  }
  return n;
}

async function handleApi(request, env, url, ctx){
  const p = url.pathname;

  if(p === "/api/config" && request.method === "GET"){
    return json({ googleClientId: env.GOOGLE_CLIENT_ID || "", companyDomain: env.COMPANY_DOMAIN || "" });
  }
  /* 트렐로 웹훅 — 로그인 없이 들어온다. HEAD 는 트렐로의 콜백 URL 검증용. */
  if(p === "/api/trello/webhook"){
    if(request.method === "HEAD" || request.method === "GET") return new Response("ok", { status:200 });
    if(request.method !== "POST") return json({ error:"method" }, 405);
    if(!trelloReady(env)) return json({ error:"trello not configured" }, 200);
    const bodyText = await request.text();
    if(!(await trelloSigOk(request, env, bodyText, trelloCallbackUrl(env, url)))){
      return json({ error:"bad signature" }, 401);
    }
    let body; try{ body = JSON.parse(bodyText); }catch(_){ return json({ ok:true }); }
    if(ctx && ctx.waitUntil) ctx.waitUntil(applyTrelloAction(env, body && body.action, url.origin).catch(()=>{}));
    else { try{ await applyTrelloAction(env, body && body.action, url.origin); }catch(_){} }
    return json({ ok:true });
  }

  if(p === "/api/auth/google" && request.method === "POST"){
    try{
      const b = await request.json(); const idt = b.credential || b.id_token; if(!idt) return json({ error:"missing credential" }, 400);
      const user = await verifyGoogleIdToken(idt, env);
      const ck = await finishGoogleLogin(user, env);
      return json({ ok:true, user:{ email:user.email, name:user.name } }, 200, { "Set-Cookie": ck });
    }catch(e){ return json({ error:"auth failed", detail:String(e && e.message || e) }, 401); }
  }
  /* ══ 리디렉션 로그인 — 팝업 없이 같은 창이 구글에 갔다 온다 (2026-12-18, build 2026121809) ══════
     [stated] "마일스톤 웹뷰 로그인할 때 팝업이 뜨니깐 팝업이 가려져서 못 찾는 사람이 있다" · [stated] "pc 입니당"
     구글이 id_token 을 **폼 POST** 로 여기에 보낸다(JSON 이 아니다). 검증·DB·세션은 위와 같은 함수를 쓴다.
     ⚠ 구글 콘솔 「승인된 리디렉션 URI」에 이 주소가 등록돼 있어야 한다 — 없으면 400 redirect_uri_mismatch.
       https://milestone-board.pages.dev/api/auth/google/redirect  (2026-12-18 등록 확인)
     ⚠ 교차 사이트 POST 라 우리 쿠키는 안 온다. 구글이 심는 g_csrf_token 은 SameSite=None 이라 **올 때만** 대조한다.
     ⚠⚠ 돌아갈 때 `?a=1` 을 반드시 단다 — cloud.js 의 「탭마다 한 번 로그인」 표식(ms_authed_tab)을 찍게 하는 신호다.
        빼면 세션이 멀쩡해도 입장 화면이 다시 떠 **무한 반복**이 된다. */
  if(p === "/api/auth/google/redirect" && request.method === "POST"){
    const fail = (code, msg) => new Response(null, { status:303, headers:{ Location:
      "/?login_err=" + encodeURIComponent(code) + (msg ? "&login_msg=" + encodeURIComponent(String(msg).slice(0,200)) : "") } });
    try{
      const f = await request.formData();
      const idt = String(f.get("credential") || ""); if(!idt) return fail("missing");
      const ck = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)g_csrf_token=([^;]+)/);
      if(ck && f.get("g_csrf_token") && ck[1] !== String(f.get("g_csrf_token"))) return fail("csrf");
      const user = await verifyGoogleIdToken(idt, env);
      return new Response(null, { status:303, headers:{ Location:"/?a=1", "Set-Cookie": await finishGoogleLogin(user, env) } });
    }catch(e){ return fail("auth", e && e.message); }
  }

  /* 🐾 펫이 연결 코드를 가져간다(로그인 전). 코드는 펫 앱이 만든 128비트 난수 — 브라우저에서 /pet-link 로 승인된 것만 통한다.
     펫은 3초마다 최대 3분 묻는다(연결할 때 한 번뿐이라 무료 한도 영향 없음). */
  if(p === "/api/pet/claim" && request.method === "POST"){
    let code = ""; try{ code = String((await request.clone().json()).code || ""); }catch(_){}   // clone: 표가 없어 withDb 가 다시 부를 때도 본문을 읽을 수 있게
    if(!/^[0-9a-f]{32}$/.test(code)) return json({ error:"bad code" }, 400);
    const row = await env.DB.prepare("SELECT email,name,at FROM pet_links WHERE code=?").bind(code).first();
    if(!row) return json({ pending:true });
    await env.DB.prepare("DELETE FROM pet_links WHERE code=? OR at < ?").bind(code, Date.now() - 600000).run();
    if(Date.now() - row.at > 600000) return json({ error:"expired" }, 410);
    { const dom = (env.COMPANY_DOMAIN || "").trim(); if(dom && String(row.email || "").split("@")[1] !== dom) return json({ error:"company account only" }, 403); }
    const tok = await createSessionToken({ email:row.email, name:row.name || "" }, env, true);
    return json({ ok:true, user:{ email:row.email, name:row.name || "" } }, 200, { "Set-Cookie": sessionCookie(tok, true) });
  }

  // 여기부터는 로그인 필요
  const user = await verifySession(request, env);
  if(!user) return json({ error:"unauthorized" }, 401);
  svnRemindTick(env, url, ctx);   /* 커밋 완료 리마인드 — 5분에 한 번, 평일 근무 시간만 (build 2026122104) */
  /* 🐾 펫 토큰은 읽기 전용 — 마을이 읽는 GET 만 (쓰기·관리·다른 기능 전부 403) */
  if(user.pet && !(request.method === "GET" && (p === "/api/me" || p === "/api/state" || p === "/api/avatars" || p.startsWith("/api/village/"))))
    return json({ error:"pet token: read only" }, 403);
  /* 🐾 브라우저(일반 로그인)에서 펫 연결 승인 — /pet-link 페이지가 부른다 */
  if(p === "/api/pet/link" && request.method === "POST"){
    if(user.pet) return json({ error:"forbidden" }, 403);
    { const dom = (env.COMPANY_DOMAIN || "").trim(); if(dom && String(user.email || "").split("@")[1] !== dom) return json({ error:"company account only" }, 403); }
    let code = ""; try{ code = String((await request.clone().json()).code || ""); }catch(_){}   // clone: 표가 없어 withDb 가 다시 부를 때도 본문을 읽을 수 있게
    if(!/^[0-9a-f]{32}$/.test(code)) return json({ error:"bad code" }, 400);
    await env.DB.prepare("INSERT OR REPLACE INTO pet_links (code,email,name,at) VALUES (?,?,?,?)").bind(code, user.email, user.name || "", Date.now()).run();
    return json({ ok:true });
  }

  if(p === "/api/me" && request.method === "GET"){ const role=await effectiveRole(env, user.email); return json({ user:{ email:user.email, name:user.name, role } }); }
  if(p === "/api/logout" && request.method === "POST") return json({ ok:true }, 200, { "Set-Cookie": clearCookie() });

  // 편집 권한 요청 / 권한 관리(관리자)
  if(p === "/api/request-edit" && request.method === "POST"){
    await env.DB.prepare("INSERT INTO users (email,name,requested) VALUES (?,?,1) ON CONFLICT(email) DO UPDATE SET requested=1, name=excluded.name").bind(user.email, user.name||"").run();
    return json({ ok:true });
  }
/* 보드 구성원 이름 목록 — 「기획 문의」의 '같이 받을 사람'을 **이름으로** 고르게 하려고 쓴다.
     이름만으로는 카카오워크 DM 을 못 보내므로(이메일로 찾는다) 화면은 이름, 저장은 이메일이다.
     편집 권한이면 누구나. 역할·요청 상태는 안 준다(그건 /api/access, 부관리자 전용). (2026-11-06) */
  if(p === "/api/members" && request.method === "GET"){
    if(!canEdit(await effectiveRole(env, user.email))) return json({ error:"forbidden" }, 403);
    const { results } = await env.DB.prepare("SELECT email,name,trello_id FROM users ORDER BY name LIMIT 500").all();
    /* tl = 트렐로 계정을 연결했는지(불리언만). 「내 일감 · 사람 바꾸기」 목록에서 쓴다 — id 자체는 주지 않는다. */
    return json({ members: (results||[]).map(u=>({ email:u.email, name:u.name||"", tl: !!(u.trello_id||"") })) });
  }
  if(p === "/api/access" && request.method === "GET"){
    const me = await effectiveRole(env, user.email);
    if(!isAdmin(me)) return json({ error:"forbidden" }, 403);
    const { results } = await env.DB.prepare("SELECT email,name,role,requested FROM users ORDER BY requested DESC, role DESC, name").all();
    const list = (results||[]).map(u=>({ email:u.email, name:u.name, requested:u.requested,
      role: isMasterEmail(env, u.email) ? "master" : ((u.role||"viewer")==="master" ? "admin" : (u.role||"viewer")) }));
    return json({ users: list, me, adminEmails: env.ADMIN_EMAILS || "" });
  }
/* 접속 통계 — **부관리자 이상**(2026-11-18 사용자 선택). 숫자는 visit_days(사람·하루 1건)에서 뽑는다.
     · 월별 '접속자' = 그 달에 한 번이라도 들어온 **고유 인원**, '접속 일수' = 행 수(인원 x 날)
     · 합계의 '접속자' 도 전체 기간 **고유 인원**이라 월별 합과 다르다(같은 사람이 여러 달 등장).
     집계 쿼리 4개뿐이고 열어 볼 때만 돈다 — 무료 읽기 한도(2,500만/일)에 영향 없음. */
  /* ===== Lab 마을 캐릭터 꾸미기 (2026-12-16) ===================================================
     [stated] "유저=캐릭터 별로 커스터마이징 … 이부분만 사용자들이 직접 제어" · 저장은 "별도 작은 저장소" ·
              "헤어 / 상의 / 하의 3개의 파츠" · Lab Lead 초기화 권한 "없음"
     · 보드 state 에 넣지 않는다 — viewer 쓰기 예외 · 히스토리 50개 밀림 · 3-way 병합 위험을 피하려고.
     · 쓰기는 **세션 이메일의 행 하나만**(남의 것은 바꿀 수 없다). 값은 아래 목록 안에서만 — 나머지는 버린다.
     · 요청 수: 마을을 열 때 GET 1회 + 저장할 때 PUT 1회. 폴링 없음(free_tier_budget) */
  /* ===== Lab 마을 지시 게시판 (2026-12-16) =====================================================
     [stated] "받은 사람이 확인을 누르게해주세요. 지시는 우선 저만 쓸수 있게"
     · 쓰기·고치기·닫기·지우기 = Lab Lead(villageLeads) 만. 받은 사람은 **자기 확인(ack)만** 찍을 수 있다.
     · 요청 수: 마을을 열 때 + 3분마다 GET 1회(보일 때만), 행동마다 1회. 보드 /api/state 와 무관. */
  if(p.startsWith("/api/village/")) await villageCfg(env, url);
  /* 일정 변경 이력 — 마을·보드가 읽는다. 기본 최근 21일, 최대 800건 */
  if(p === "/api/village/sched" && request.method === "GET"){
    const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 21));
    const since = new Date(Date.now() - days*86400000).toISOString();
    const { results } = await env.DB.prepare("SELECT id,at,data FROM sched_changes WHERE at >= ? ORDER BY id DESC LIMIT 800").bind(since).all();
    const items = []; for(const r of (results||[])){ try{ const d = JSON.parse(r.data); d.id = r.id; d.at = r.at; items.push(d); }catch(_){} }
    return json({ ok:true, items });
  }
  if(p === "/api/village/orders" && request.method === "GET"){
    /* 도시(1뎁스) 요약 — Lab 별 열린 지시 수 · 아직 확인 안 한 사람 수. 한 번 호출로 전 Lab (2026-12-16) */
    if(url.searchParams.get("summary") === "1"){
      const { results } = await env.DB.prepare("SELECT data FROM village_orders ORDER BY created_at DESC LIMIT 400").all();
      const labs = {}; VILLAGE_LABS.forEach(l => labs[l] = { open:0, pending:0 });
      for(const r of (results||[])){ try{ const d = JSON.parse(r.data); if(d.closed) continue; const L = labs[vLab(d.lab)]; L.open++;
        L.pending += (d.to||[]).filter(e => !(d.acks||{})[e]).length; }catch(_){} }
      return json({ ok:true, labs });
    }
    const lab = vLab(url.searchParams.get("lab"));
    const { results } = await env.DB.prepare("SELECT id,data FROM village_orders ORDER BY created_at DESC LIMIT 400").all();
    const items = []; for(const r of (results||[])){ try{ const d = JSON.parse(r.data); d.id = r.id; if(vLab(d.lab) === lab) items.push(d); }catch(_){} }
    const lead = (await villageLeads(env, url, lab)).includes(String(user.email).toLowerCase());
    /* 캐릭터 배치도 여기 얹는다 — 마을이 열 때·3분마다 이미 부르는 요청이라 요청 수가 늘지 않는다 */
    let pos = {}; try{ const r = await env.DB.prepare("SELECT data FROM village_pos WHERE lab=?").bind(lab).first(); if(r) pos = JSON.parse(r.data) || {}; }catch(e){ if(/no such table/i.test(String(e && e.message || e))) throw e; }
    return json({ ok:true, items, lead, pos });
  }
  /* ✋ 캐릭터 배치 저장 — [stated] 2026-12-16 "이거 나만 옮기게 할 수 있나 … 우선은 저만 옮기게 해주시고, 각 셀에서만 옮길 수 있게"
     마스터만. 값은 Cell 구역 안 상대 위치라 서버는 범위(0~1)만 확인한다. 빈 객체 = 자동 배치로 되돌림 */
  if(p === "/api/village/pos" && request.method === "PUT"){
    if(!isMaster(await effectiveRole(env, user.email))) return json({ error:"마스터만 배치를 바꿀 수 있습니다." }, 403);
    const lab = vLab(url.searchParams.get("lab"));
    let b; try{ b = await request.clone().json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const out = {}; let n = 0;
    Object.entries((b && b.pos) || {}).forEach(([k, v]) => { if(n >= 300 || !v) return; const rx = Number(v.rx), ry = Number(v.ry);
      if(String(k).length <= 40 && rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1){ out[String(k)] = { rx:Math.round(rx * 1000) / 1000, ry:Math.round(ry * 1000) / 1000 }; n++; } });
    await env.DB.prepare("INSERT INTO village_pos (lab,data,updated_at,updated_by) VALUES (?,?,datetime('now'),?) ON CONFLICT(lab) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, updated_by=excluded.updated_by").bind(lab, JSON.stringify(out), user.email).run();
    return json({ ok:true, pos:out });
  }
  if(p === "/api/village/orders" && request.method === "POST"){
    let b; try{ b = await request.json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const lab = vLab(b && b.lab);
    if(!(await villageLeads(env, url, lab)).includes(String(user.email).toLowerCase())) return json({ error:"forbidden", reason:"lead-only" }, 403);
    const o = ordClean(b); if(!o.text || !o.to.length) return json({ error:"bad order", reason:"text-and-to" }, 400);
    const id = "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const d = { ...o, lab, by:String(user.email).toLowerCase(), byName:user.name||"", at:new Date().toISOString(), acks:{}, closed:false };
    await env.DB.prepare("INSERT INTO village_orders (id,data,created_at,updated_at) VALUES (?,?,datetime('now'),datetime('now'))").bind(id, JSON.stringify(d)).run();
    d.id = id;
    /* 알림용 꼬리 정보 — 저장하지 않는다(보드 state 를 읽지 않으려고 화면이 이름·카드 id 를 같이 보낸다) */
    const extra = { taskName:String(b.taskName||"").slice(0,120), cardId:/^[A-Za-z0-9]{8,30}$/.test(String(b.cardId||"")) ? b.cardId : "",
                    toNames:String(b.toNames||"").slice(0,200) };
    const kakao = !!env.KAKAO_BOT_KEY;
    if(kakao){ const job = notifyVillageOrder(env, d, extra, url.origin).catch(()=>{}); if(ctx && ctx.waitUntil) ctx.waitUntil(job); else await job; }
    return json({ ok:true, item:d, kakao });
  }
  if(p === "/api/village/orders" && (request.method === "PUT" || request.method === "DELETE")){
    let b; try{ b = await request.json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const id = String((b && b.id) || ""); if(!/^o[a-z0-9]{4,30}$/.test(id)) return json({ error:"bad id" }, 400);
    const row = await env.DB.prepare("SELECT data FROM village_orders WHERE id=?").bind(id).first();
    if(!row) return json({ error:"not found" }, 404);
    let d; try{ d = JSON.parse(row.data); }catch(_){ d = {}; }
    const me = String(user.email).toLowerCase(), lead = (await villageLeads(env, url, d.lab)).includes(me);   // 그 지시가 속한 Lab 의 Lead
    if(request.method === "DELETE"){
      if(!lead) return json({ error:"forbidden" }, 403);
      await env.DB.prepare("DELETE FROM village_orders WHERE id=?").bind(id).run();
      return json({ ok:true, deleted:id });
    }
    if(b.ack){                                              // 받은 사람 본인 확인 — 남의 확인은 찍을 수 없다
      if(!(d.to||[]).includes(me)) return json({ error:"forbidden", reason:"not-recipient" }, 403);
      d.acks = d.acks || {}; d.acks[me] = new Date().toISOString();
    } else {
      if(!lead) return json({ error:"forbidden", reason:"lead-only" }, 403);
      if(typeof b.closed === "boolean") d.closed = b.closed;
      if(b.text !== undefined || b.to !== undefined){ const o = ordClean({ ...d, ...b }); if(!o.text || !o.to.length) return json({ error:"bad order" }, 400); Object.assign(d, o); }
    }
    await env.DB.prepare("UPDATE village_orders SET data=?, updated_at=datetime('now') WHERE id=?").bind(JSON.stringify(d), id).run();
    d.id = id; return json({ ok:true, item:d });
  }
  if(p === "/api/avatars" && request.method === "GET"){
    const { results } = await env.DB.prepare("SELECT email,data FROM avatars LIMIT 1000").all();
    const avatars = {};
    for(const r of (results||[])){ try{ avatars[String(r.email).toLowerCase()] = avClean(JSON.parse(r.data)); }catch(_){} }
    return json({ ok:true, avatars });
  }
  if(p === "/api/avatars" && request.method === "PUT"){
    let b; try{ b = await request.json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const me = String(user.email||"").toLowerCase();
    if(!b || b.avatar === null){                                   // 기본 모습으로 되돌리기
      await env.DB.prepare("DELETE FROM avatars WHERE email=?").bind(me).run();
      return json({ ok:true, avatar:null });
    }
    const a = avClean(b.avatar); if(!a) return json({ error:"bad avatar" }, 400);
    await env.DB.prepare("INSERT INTO avatars (email,data,updated_at) VALUES (?,?,datetime('now')) ON CONFLICT(email) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at").bind(me, JSON.stringify(a)).run();
    return json({ ok:true, avatar:a });
  }
  /* ===== 시뮬레이션 요청 (2026-12-15, build 2026121506) =========================================
     [stated] "요청 리스트를 작성하여 건바이건으로 시뮬레이터를 돌릴 수 있는 기반" · "실제 게임이 구동" ·
              "요청자 각자 PC" · "되돌릴 수 없는 조작은 승인 후 실행"  → 페이지 /sim, 실행은 PC 의 simhelper(SVN)
     권한(서버가 덮어쓴다 — 거부 대신 덮어쓰기 패턴, roles):
       · 누구나(로그인) 새 요청을 만든다. 주인 = 만든 사람
       · 주인 · 부관리자 이상만 내용을 고친다. 그 밖의 사람은 **실행 기록(runs)만** 더할 수 있다(남의 요청을 내 PC 로 돌림)
       · 승인 · 반려(approval · reject · 상태 approved/rejected)는 **부관리자 이상만**
       · 지우기는 주인 · 부관리자 이상
     요청 수: 페이지 열 때 GET 1회 + 행동마다 PUT 1회. 폴링 없음(free_tier_budget) */
  if(p === "/api/sim" && request.method === "GET"){
    const role = await effectiveRole(env, user.email);
    const { results } = await env.DB.prepare("SELECT id,no,owner,data,ver FROM sim_requests ORDER BY updated_at DESC LIMIT 500").all();
    const items = [];
    for(const r of (results||[])){ try{ const d = JSON.parse(r.data); d.id = r.id; d.no = r.no; d.owner = r.owner; d.ver = r.ver; items.push(d); }catch(_){} }
    return json({ ok:true, me:{ email:user.email, name:user.name||"", role, approver:isAdmin(role) }, items });
  }
  if(p === "/api/sim" && request.method === "PUT"){
    let b; try{ b = await request.json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const it = b && b.item;
    if(!it || typeof it !== "object" || !/^[A-Za-z0-9_-]{1,40}$/.test(String(it.id||""))) return json({ error:"bad item" }, 400);
    const role = await effectiveRole(env, user.email), appr = isAdmin(role);
    const prevRow = await env.DB.prepare("SELECT id,no,owner,data,ver FROM sim_requests WHERE id=?").bind(it.id).first();
    let prev = null; if(prevRow){ try{ prev = JSON.parse(prevRow.data); }catch(_){ prev = {}; } }
    if(prevRow && Number(b.ver) !== prevRow.ver){
      prev.id=prevRow.id; prev.no=prevRow.no; prev.owner=prevRow.owner; prev.ver=prevRow.ver;
      return json({ error:"conflict", reason:"stale", item: prev }, 409);
    }
    const owner = prevRow ? prevRow.owner : user.email;
    const mine  = owner === user.email;
    const STAT  = ["open","pending","approved","rejected","done","hold"];
    let next = { ...it };
    delete next.id; delete next.no; delete next.owner; delete next.ver;
    if(prevRow && !mine && !appr){                       // 남의 요청: 실행 기록만 받는다
      next = { ...prev, runs: Array.isArray(it.runs) ? it.runs : prev.runs, updatedAt: it.updatedAt || prev.updatedAt };
    }
    if(!appr){                                            // 승인 칸은 부관리자 이상만
      next.approval = prev ? (prev.approval || null) : null;
      next.reject   = prev ? (prev.reject   || null) : null;
      const ps = prev ? prev.status : "open";
      if(next.status === "approved" || next.status === "rejected"){ if(next.status !== ps) next.status = ps; }
    }
    if(!STAT.includes(next.status)) next.status = prev ? prev.status : "open";
    if(prev){ next.requester = prev.requester; next.createdAt = prev.createdAt; }
    else { next.requester = user.name || user.email; next.createdAt = new Date().toISOString(); }
    if(Array.isArray(next.runs) && next.runs.length > 30) next.runs = next.runs.slice(0, 30);
    const data = JSON.stringify(next);
    if(data.length > 400000) return json({ error:"too large", reason:"size" }, 413);
    if(prevRow){
      const r = await env.DB.prepare("UPDATE sim_requests SET data=?, ver=ver+1, updated_at=datetime('now'), updated_by=? WHERE id=? AND ver=?").bind(data, user.email, it.id, prevRow.ver).run();
      if(!(r && r.meta && r.meta.changes)) return json({ error:"conflict", reason:"race" }, 409);
      next.id = it.id; next.no = prevRow.no; next.owner = owner; next.ver = prevRow.ver + 1;
    }else{
      const mx = await env.DB.prepare("SELECT COALESCE(MAX(no),0) AS n FROM sim_requests").first();
      const no = ((mx && mx.n) || 0) + 1;
      await env.DB.prepare("INSERT INTO sim_requests (id,no,owner,data,ver,updated_at,updated_by) VALUES (?,?,?,?,1,datetime('now'),?)").bind(it.id, no, owner, data, user.email).run();
      next.id = it.id; next.no = no; next.owner = owner; next.ver = 1;
    }
    return json({ ok:true, item: next });
  }
  if(p === "/api/sim" && request.method === "DELETE"){
    const id = url.searchParams.get("id") || "";
    const row = await env.DB.prepare("SELECT owner FROM sim_requests WHERE id=?").bind(id).first();
    if(!row) return json({ ok:true });
    if(row.owner !== user.email && !isAdmin(await effectiveRole(env, user.email))) return json({ error:"forbidden", reason:"not-owner" }, 403);
    await env.DB.prepare("DELETE FROM sim_requests WHERE id=?").bind(id).run();
    return json({ ok:true });
  }
  /* ===== SVN 커밋 제한 해제 요청 (2026-12-18, build 2026121801) ================================
     [stated] branch merge 를 위해 권한자에게 svn 커밋 제한 해제를 요청하는 흐름 — 페이지 /svn
       1. 사내 이메일로만 접속  2. 사내 조직도 멤버 출력  3. 본인 이름을 골라 팝업으로 승인 요청
       4. 권한자에게 카카오워크 → 권한자가 해제하면 신청자에게 카카오워크
       5. 상태: 신청 · 승인 중 · 승인 완료 · 커밋 완료 · 커밋 제한
       6. 신청자가 커밋 후 「커밋 완료」 → 권한자에게 카카오워크   7. 권한자가 다시 커밋 제한
     ⚠ 이 웹은 **SVN 서버를 직접 건드리지 않는다.** 실제 제한 해제·재제한은 권한자가 SVN 에서 하고,
       여기서는 그 사실을 「버튼」으로 기록·알린다(웹 = 요청·상태판·알림).
     권한자 = /svn.json 의 approvers(이메일). 파일을 못 읽으면 아래 비상용 값. 10분 캐시.
     상태 값(status):  requested 신청 → reviewing 승인 중 → approved 승인 완료 → committed 커밋 완료 → locked 커밋 제한(종료)
                       cancelled(신청자 취소) · rejected(반려) 도 종료 = 화면에서는 「커밋 제한」
     한 사람당 진행 중 요청은 1건. 상태 전이는 **UPDATE … WHERE status IN (…)** 로 걸어 동시 누름에도 한 번만 통한다.
     요청 수: 열 때 GET 1회 + 보이는 동안 60초마다 1회(숨긴 탭 0) + 버튼마다 POST 1회. 보드 폴링과 무관(free_tier_budget). */
  if(p === "/api/svn" && request.method === "GET"){
    if(!svnDomainOk(env, user.email)) return json({ error:"company account only" }, 403);
    await svnCfg(env, url);
    /* ===== 기록 (2026-12-18) =====
       [stated] "히스토리에서 지난 기록 확인할 때 브랜치, 트렐로, 메시지, 사유 등이 지워지지 않고 기록" → 행은 지우지 않는다(DELETE 없음)
       [stated] "관리자 외에는 기록은 아예 보이지 않게" → 권한자 + 보드 마스터·부관리자만(svnCanSeeHistory)
       [stated] "기록을 날짜별로 담기게 … 엄청 많이 쌓일 것 같네요" → **날짜(한국 시간, 종료일) 단위**로 나눠 받는다.
         · 1분 폴링에는 **오늘 끝난 기록만** 싣는다 — 기록이 수천 건이 돼도 폴링이 읽는 행은 오늘 것뿐(인덱스 status, updated_at)
         · ?hist=days       날짜별 건수 목록(최근 1년) — 화면을 열 때·⟳ 때만
         · ?hist=1&day=YYYY-MM-DD   그날 기록 전부 — 날짜를 펼칠 때만(화면에서 캐시)
         · ?hist=1&q=…      전체 기록 검색(최대 100건) — 검색어를 넣을 때만 */
    const rows = r => (r && r.results || []).map(svnRow).filter(Boolean);
    const canHist = await svnCanSeeHistory(env, user.email);
    const hist = url.searchParams.get("hist");
    if(hist && !canHist) return json({ error:"forbidden", reason:"history-admin-only" }, 403);
    if(!SVN_IDX){ try{ await env.DB.prepare("CREATE INDEX IF NOT EXISTS svn_req_st_upd ON svn_requests(status, updated_at)").run(); }catch(_){} SVN_IDX = true; }
    const END = "status IN ('locked','cancelled','rejected')";
    const COLS = "id,email,status,data,created_at,updated_at";
    /* 통계 — [stated] 2026-12-23 "수정 기록(=커밋 해제 요청 기록)을 일자별 주간별 월별 마일스톤별 기록해서 비쥬얼로 보고 싶어" (build 2026122302)
       기록과 같은 사람만(권한자 · 보드 관리자). 진행 중 + 끝난 요청을 **신청일 기준**으로 기간 안의 것만 가볍게 추려 보낸다.
       집계(일·주·월·마일스톤)는 화면에서 한다. 📊 를 열 때·기간을 바꿀 때만 부른다(폴링 아님) → 읽기 = 기간 안의 행 수. */
    if(hist === "stats"){
      const days = Math.max(7, Math.min(3660, Number(url.searchParams.get("days")) || 180));
      const since = new Date(Date.now() - days*86400000).toISOString();
      const r = await env.DB.prepare(`SELECT ${COLS} FROM svn_requests WHERE created_at >= ? ORDER BY created_at ASC LIMIT 20000`).bind(since).all();
      const evAt = (ev, act) => { for(let i = ev.length - 1; i >= 0; i--) if(ev[i] && ev[i].act === act) return ev[i].at || ""; return ""; };
      const out = ((r && r.results) || []).map(x => {
        let d = {}; try{ d = JSON.parse(x.data) || {}; }catch(_){}
        const ev = Array.isArray(d.ev) ? d.ev : [];
        return { c:x.created_at, s:x.status, e:String(x.email||"").toLowerCase(), n:d.name||"", dp:d.dept||"", b:d.branch||"",
                 rv:Array.isArray(d.revisions) ? d.revisions.length : 0, ua:evAt(ev,"unlock"), ca:evAt(ev,"commit"), la:evAt(ev,"relock"), rn:Number(d.remindN)||0 };
      });
      return json({ ok:true, days, since, rows:out, at:new Date().toISOString() });
    }
    if(hist === "days"){
      const since = new Date(Date.now() - 366*86400000).toISOString();
      const r = await env.DB.prepare(`SELECT substr(datetime(updated_at,'+9 hours'),1,10) AS d, COUNT(*) AS n FROM svn_requests WHERE ${END} AND updated_at >= ? GROUP BY d ORDER BY d DESC`).bind(since).all();
      const tot = await env.DB.prepare(`SELECT COUNT(*) AS n FROM svn_requests WHERE ${END}`).first();
      return json({ ok:true, days:(r && r.results) || [], total: tot ? tot.n : 0 });
    }
    if(hist && url.searchParams.has("day")){
      const day = String(url.searchParams.get("day") || "");
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error:"bad day" }, 400);
      const [a, b] = svnDayRange(day);
      const r = await env.DB.prepare(`SELECT ${COLS} FROM svn_requests WHERE ${END} AND updated_at >= ? AND updated_at < ? ORDER BY updated_at DESC LIMIT 500`).bind(a, b).all();
      return json({ ok:true, day, recent: rows(r) });
    }
    if(hist && url.searchParams.has("q")){
      const q = String(url.searchParams.get("q") || "").trim().slice(0, 60);
      if(!q) return json({ ok:true, recent:[] });
      const like = "%" + q.replace(/[\\%_]/g, m => "\\" + m) + "%";
      const r = await env.DB.prepare(`SELECT ${COLS} FROM svn_requests WHERE ${END} AND (data LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT 101`).bind(like, like).all();
      const list = rows(r); const more = list.length > 100; if(more) list.length = 100;
      return json({ ok:true, q, recent: list, more });
    }
    let recent = [], today = svnKstDay();
    if(canHist){
      const [a, b] = svnDayRange(today);
      const r = await env.DB.prepare(`SELECT ${COLS} FROM svn_requests WHERE ${END} AND updated_at >= ? AND updated_at < ? ORDER BY updated_at DESC LIMIT 500`).bind(a, b).all();
      recent = rows(r);
    }
    const act = await env.DB.prepare("SELECT id,email,status,data,created_at,updated_at FROM svn_requests WHERE status IN ('requested','reviewing','approved','committed') ORDER BY created_at ASC LIMIT 300").all();
    const out = { ok:true, svnIds: SVN_IDS, me:{ email:user.email, name:user.name||"", approver: svnIsApprover(user.email), history: canHist }, approvers: SVN_APPROVERS, branches: SVN_BRANCHES, active: rows(act), at: new Date().toISOString() };
    if(canHist){ out.recent = recent; out.today = today; }
    else {
      /* 기록을 못 보는 사람도 「내 요청이 반려/재제한/취소됐다」는 알 수 있게 — 내 마지막 끝난 요청 1건만(목록에는 안 그린다) (build 2026121813) */
      const m = await env.DB.prepare(`SELECT ${COLS} FROM svn_requests WHERE email=? AND ${END} ORDER BY updated_at DESC LIMIT 1`).bind(String(user.email).toLowerCase()).first();
      if(m) out.mineEnded = svnRow(m);
    }
    return json(out);
  }
  if(p === "/api/svn/card" && request.method === "GET"){
    if(!svnDomainOk(env, user.email)) return json({ error:"company account only" }, 403);
    return json(await svnTrelloCheck(env, url.searchParams.get("url") || ""));
  }
  if(p === "/api/svn" && request.method === "POST"){
    if(!svnDomainOk(env, user.email)) return json({ error:"company account only" }, 403);
    await svnCfg(env, url);
    let b; try{ b = await request.clone().json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const action = String(b && b.action || "");
    const appr = svnIsApprover(user.email);
    const me = String(user.email).toLowerCase(), myName = user.name || me.split("@")[0];
    const clip = (s, n) => String(s == null ? "" : s).replace(/\r/g,"").trim().slice(0, n);
    const nowIso = new Date().toISOString();

    if(action === "request"){
      const branch = clip(b.branch, 200), reason = clip(b.reason, 500);
      if(!branch) return json({ error:"branch required", reason:"branch" }, 400);
      if(!SVN_BRANCHES.includes(branch)) return json({ error:"branch not allowed", reason:"branch-not-allowed" }, 400);
      if(!reason) return json({ error:"reason required", reason:"reason" }, 400);
      { const why = svnReasonProblem(reason, branch); if(why) return json({ error:"reason unclear", reason:"reason-unclear", detail:why }, 400); }
      const tUrl = clip(b.trello, 300);
      if(!tUrl) return json({ error:"trello required", reason:"trello-bad", detail:"empty" }, 400);
      const tc = await svnTrelloCheck(env, tUrl);
      if(!tc.ok) return json({ error:"trello invalid", reason: tc.why }, 400);
      const dup = await env.DB.prepare("SELECT id FROM svn_requests WHERE email=? AND status IN ('requested','reviewing','approved','committed') LIMIT 1").bind(me).first();
      if(dup) return json({ error:"already active", reason:"active" }, 409);
      const id = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const d = { name: myName, dept: clip(b.dept, 60), branch, reason, trello:{ url:tc.url, id:tc.id, name:tc.name, list:tc.list, checked:!!tc.checked }, ev:[{ at:nowIso, by:me, byName:myName, act:"request" }] };
      await env.DB.prepare("INSERT INTO svn_requests (id,email,status,data,created_at,updated_at) VALUES (?,?,'requested',?,?,?)").bind(id, me, JSON.stringify(d), nowIso, nowIso).run();
      const row = svnRow({ id, email:me, status:"requested", data:JSON.stringify(d), created_at:nowIso, updated_at:nowIso });
      const notify = await svnNotify(env, "request", row, myName, url.origin);
      const row2 = await svnSaveNotify(env, id, d, notify) || row;
      return json({ ok:true, item: row2, notify });
    }

    const id = String(b && b.id || "");
    if(!/^s[a-z0-9]{4,30}$/.test(id)) return json({ error:"bad id" }, 400);
    const cur = await env.DB.prepare("SELECT id,email,status,data,created_at,updated_at FROM svn_requests WHERE id=?").bind(id).first();
    if(!cur) return json({ error:"not found" }, 404);
    /* 기록 삭제 — [stated] 2026-12-18 "기존 기록 지울 수 있는 권한도 제공해주세요" (build 2026121812)
       기록을 볼 수 있는 사람(권한자 · 보드 관리자)만, **끝난 요청만** 지운다. 진행 중인 요청을 지우면
       SVN 화이트리스트에 들어간 사람이 웹에서 사라져 다시 제한할 길이 없어진다 → 진행 중은 거절 */
    if(action === "delete"){
      if(!(await svnCanSeeHistory(env, me))) return json({ error:"forbidden", reason:"not-admin" }, 403);
      if(["requested","reviewing","approved","committed"].includes(cur.status)) return json({ error:"active", reason:"delete-active" }, 409);
      const r = await env.DB.prepare("DELETE FROM svn_requests WHERE id=? AND status IN ('locked','cancelled','rejected')").bind(id).run();
      if(!(r && r.meta && r.meta.changes)) return json({ error:"conflict", reason:"state" }, 409);
      return json({ ok:true, deleted:id });
    }
    /* 커밋 완료 재촉 — [stated] 2026-12-22 "커밋하고 나서 유저가 체크를 안해서 커밋 해제를 못하고 있습니다. 이때 유저한테 푸시를 직접 보내서 체크하라고"
       권한자가 「승인 완료」 상태 요청의 신청자에게 카카오워크를 바로 보낸다. 상태는 바꾸지 않는다(updated_at 그대로).
       remindAt/remindN 을 같이 올려 자동 리마인드(2시간 주기)가 바로 겹쳐 가지 않게 한다. 같은 요청에 1분 안에 다시 누르면 거절(연타 방지). (build 2026122202) */
    if(action === "nudge"){
      if(!appr) return json({ error:"forbidden", reason:"not-approver" }, 403);
      if(cur.status !== "approved") return json({ error:"conflict", reason:"state" }, 409);
      if(!env.KAKAO_BOT_KEY) return json({ error:"no-key", reason:"no-key" }, 400);
      let d = {}; try{ d = JSON.parse(cur.data) || {}; }catch(_){}
      const nowMs = Date.now();
      if(nowMs - (Date.parse(d.nudgeAt || "") || 0) < 60*1000) return json({ error:"too-soon", reason:"too-soon" }, 429);
      const nd = Object.assign({}, d, { nudgeAt:new Date(nowMs).toISOString(), nudgeBy:myName, remindAt:new Date(nowMs).toISOString(), remindN:(Number(d.remindN)||0) + 1 });
      const up = await env.DB.prepare("UPDATE svn_requests SET data=? WHERE id=? AND status='approved' AND data=?").bind(JSON.stringify(nd), id, cur.data).run();
      if(!(up && up.meta && up.meta.changes)) return json({ error:"conflict", reason:"state" }, 409);
      const row = svnRow(Object.assign({}, cur, { data: JSON.stringify(nd) }));
      const notify = await svnNotify(env, "nudge", row, myName, url.origin, clip(b && b.note, 300));
      return json({ ok:true, item:row, notify });
    }
    const owner = String(cur.email).toLowerCase() === me;
    /* 행동별: 누가 · 어느 상태에서 · 어느 상태로 · 누구에게 알리나 */
    const RULE = {
      cancel: { who:"owner",    from:["requested","reviewing"], to:"cancelled" },   // 신청자 취소(아직 안 풀렸을 때만)
      ack:    { who:"approver", from:["requested"],             to:"reviewing" },   // 권한자 확인 → 승인 중
      unlock: { who:"approver", from:["requested","reviewing"], to:"approved"  },   // 권한자가 SVN 에서 풀었다 → 승인 완료
      reject: { who:"approver", from:["requested","reviewing"], to:"rejected"  },   // 반려
      commit: { who:"owner",    from:["approved"],              to:"committed" },   // 신청자 커밋 완료
      relock: { who:"approver", from:["approved","committed"],  to:"locked"    },   // 권한자가 다시 제한 → 종료
    };
    const R = RULE[action];
    if(!R) return json({ error:"bad action" }, 400);
    if(R.who === "owner" && !owner) return json({ error:"forbidden", reason:"not-owner" }, 403);
    if(R.who === "approver" && !appr) return json({ error:"forbidden", reason:"not-approver" }, 403);
    let d = {}; try{ d = JSON.parse(cur.data) || {}; }catch(_){}
    if(!Array.isArray(d.ev)) d.ev = [];
    let revs = null;
    if(action === "commit"){
      revs = svnParseRevisions(b.revision);
      if(!revs) return json({ error:"revision required", reason: String(b.revision||"").trim() ? "revision-bad" : "revision-empty" }, 400);
      d.revisions = revs;
    }
    let relay = null;
    if(action === "unlock" || action === "relock"){
      const rr = svnRelayOf(b, cur.email);
      if(rr.err) return json({ error:"relay", reason: rr.err }, 400);
      relay = rr.v;
      if(action === "unlock") d.svn = { user: relay.user, mode: relay.mode, already: !!relay.already };
    }
    const note = clip(b.note, 300);
    const prevStatus = cur.status;
    d.ev.push(Object.assign({ at:nowIso, by:me, byName:myName, act:action, from:prevStatus }, note ? { note } : {}, revs ? { revisions:revs } : {}, relay ? { relay } : {}));
    if(d.ev.length > 40) d.ev = d.ev.slice(-40);
    const inList = R.from.map(()=>"?").join(",");
    const r = await env.DB.prepare(`UPDATE svn_requests SET status=?, data=?, updated_at=? WHERE id=? AND status IN (${inList})`).bind(R.to, JSON.stringify(d), nowIso, id, ...R.from).run();
    if(!(r && r.meta && r.meta.changes)){
      const now = await env.DB.prepare("SELECT id,email,status,data,created_at,updated_at FROM svn_requests WHERE id=?").bind(id).first();
      return json({ error:"conflict", reason:"state", item: now ? svnRow(now) : null }, 409);
    }
    const row = svnRow({ id, email:cur.email, status:R.to, data:JSON.stringify(d), created_at:cur.created_at, updated_at:nowIso });
    /* relock 을 「커밋 완료」 전에(승인 완료 상태에서) 걸면 신청자는 모른다 → 그때만 신청자에게 알린다 */
    const kind = (action === "relock" && prevStatus === "approved") ? "relockEarly" : action;
    const notify = await svnNotify(env, kind, row, myName, url.origin, note);
    const row2 = await svnSaveNotify(env, id, d, notify) || row;
    return json({ ok:true, item: row2, notify });
  }
  if(p === "/api/visits" && request.method === "GET"){
    if(!isAdmin(await effectiveRole(env, user.email))) return json({ error:"forbidden" }, 403);
    const today = kstDay(), ym = today.slice(0,7);
    const mr = await env.DB.prepare("SELECT substr(d,1,7) AS ym, COUNT(DISTINCT email) AS users, COUNT(*) AS days FROM visit_days GROUP BY 1 ORDER BY 1 DESC LIMIT 24").all();
    const tot = await env.DB.prepare("SELECT COUNT(DISTINCT email) AS users, COUNT(*) AS days FROM visit_days").first();
    const td  = await env.DB.prepare("SELECT COUNT(*) AS n FROM visit_days WHERE d=?").bind(today).first();
    const rc  = await env.DB.prepare("SELECT email,name,last_seen FROM users WHERE last_seen IS NOT NULL ORDER BY last_seen DESC LIMIT 60").all();
    /* 유저별 집계(2026-11-18 추가 요청 "유저별 접속 기록 통계도 필요한거야").
       visit_days 가 사람·하루 1건이라 COUNT(*) 가 곧 '접속한 날 수'다.
       last_seen 은 users 쪽(시각까지) — visit_days 의 MAX(d) 는 날짜뿐이라 '방금' 표시가 안 된다. */
    const pp  = await env.DB.prepare(
      "SELECT v.email AS email, u.name AS name, COUNT(*) AS days," +
      " SUM(CASE WHEN substr(v.d,1,7)=?1 THEN 1 ELSE 0 END) AS cur," +
      " MIN(v.d) AS first, MAX(v.d) AS lastd, u.last_seen AS at, u.role AS role" +
      " FROM visit_days v LEFT JOIN users u ON u.email=v.email" +
      " GROUP BY v.email, u.name, u.last_seen, u.role ORDER BY days DESC, v.email LIMIT 400").bind(ym).all();
    return json({ ok:true, ym, today,
      todayCount: (td && td.n) || 0,
      total: { users: (tot && tot.users) || 0, days: (tot && tot.days) || 0 },
      months: (mr.results || []).map(m=>({ ym:m.ym, users:m.users, days:m.days })),
      people: (pp.results || []).map(u=>({ email:u.email, name:u.name||"", days:u.days, cur:u.cur,
                                           first:u.first, lastd:u.lastd, at:u.at||"", role:u.role||"viewer" })),
      recent: (rc.results || []).map(u=>({ email:u.email, name:u.name||"", at:u.last_seen })) });
  }
  /* 내 일감 — 트렐로 계정 목록·추천 (편집 권한 이상). 스캔 캐시를 그대로 쓴다. */
  if(p === "/api/mine/members" && request.method === "GET"){
    if(!trelloReady(env)) return json({ error:"trello not configured", reason:"not-configured" }, 400);
    const scan = await mineScanBoards(env);
    const row  = await env.DB.prepare("SELECT name, trello_id FROM users WHERE email=?").bind(user.email).first();
    const myName = (row && row.name) || user.name || "";
    return json({ ok:true, linked:(row && row.trello_id) || "", myName,
                  members: scan.members, suggest: mineSuggest(scan.members, myName) });
  }
  /* 내 트렐로 계정 연결 — **본인 것만.** 빈 값이면 연결 해제. */
  if(p === "/api/mine/link" && request.method === "POST"){
    const b = await request.json().catch(()=>({}));
    const tid = String((b && b.trelloId) || "").trim().slice(0, 64);
    await env.DB.prepare("INSERT INTO users (email,name,trello_id) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET trello_id=excluded.trello_id, name=excluded.name")
      .bind(user.email, user.name||"", tid).run();
    return json({ ok:true, linked:tid });
  }
  /* 내 일감 본문. ?who=<이메일> 은 **매니저 이상만** (2026-11-23 사용자 선택). */
  /* ===== Lab 마을 · QA Cell 말풍선 (2026-12-16) ==================================================
     [stated] "QA cell Task 상태가 QA 검증으로 넘어가 있는 티켓에서 트렐로의 체크리스트를 확인하고 배정된
              QA 담당자를 찾아서 말풍선을 노출 … QA cell 만 다른 규칙 … QA 검증에 있냐 없냐만 따지면 됩니다."
     · 「내 일감」과 **같은 보드 스캔 캐시(mineScanBoards, 3분)** 를 쓴다 → 트렐로 호출이 늘지 않는다.
     · 카드별 체크 항목 담당자(트렐로 멤버 id)만 돌려준다. 완료 여부는 따지지 않는다(배정만).
     · 사람 매칭용으로 users.trello_id(계정 연결) 를 이메일과 함께 준다 — 이름 매칭은 보조.
     · 요청 수: 마을을 열 때 1회(+ QA 상태 일감 목록이 바뀔 때). 폴링 없음. */
  /* 🐞 QA 보드 일감 — 마을 캐릭터·펫의 무당벌레 (2026-12-16)
     [stated] "QA Board에 일감들도 출력하고 싶어 … 무당벌레 QA 버튼을 누르면 우측에 모든 티켓들이 위로 쌓이는 형태 …
              심각도 순서로 높은 심각도가 위로 … QA 카드는 감옥이랑 상관 없어. 마을에도 띄우고, 미니미에도"
     = QA 보드에서 **join 된 멤버**(idMembers)별로, 끝나지 않은 리스트의 카드. 트렐로 계정 연결(users.trello_id)이 된 사람만.
     스캔은 「내 일감」과 같은 3분 캐시(mineScanBoards)를 나눠 쓴다 — 사람이 늘어도 트렐로 호출은 그대로. */
  if(p === "/api/village/bugs" && request.method === "GET"){
    if(!trelloReady(env)) return json({ ok:false, reason:"not-configured" });
    try{
      const scan = await mineScanBoards(env, false);
      /* 머리 글자 = QA 보드 리스트 이름(영어) 약자 — [stated] 2026-12-16 "QA list에 있는 영어로 … Cri / Maj / Min / Tri / Prog / cheat" */
      const SEV = [["critical","Cri",1],["major","Maj",2],["minor","Min",3],["trivial","Tri",4],["progress","Prog",5],["머지","Merge",6],["new","New",7],["기타","Etc",8],["cheat","Cheat",9]];
      const sevOf = ln => { const n = String(ln || "").toLowerCase(); return SEV.find(x => n.includes(x[0])) || null; };
      const byTid = {};
      scan.cards.forEach(c => {
        if(c.b !== "qa" || c.done || c.lc) return;
        const sv = sevOf(c.l); if(!sv) return;                  // 이슈 아님·템플릿·구분선 등은 뺀다
        const it = { id:c.id, n:c.n, u:c.u, t:sv[1], r:sv[2], l:c.l, ms:(c.lb||[]).filter(x => /^M\d+/i.test(x)).join(" "), a:c.a || "" };
        (c.m || []).forEach(mid => { (byTid[mid] = byTid[mid] || []).push(it); });
      });
      const { results } = await env.DB.prepare("SELECT email,trello_id FROM users WHERE trello_id IS NOT NULL AND trello_id<>''").all();
      const byEmail = {}, linked = [];
      (results || []).forEach(r => { const e = String(r.email).toLowerCase(); linked.push(e);
        const a = (byTid[r.trello_id] || []).slice().sort((x, y) => x.r - y.r || String(y.a).localeCompare(String(x.a)));
        if(a.length) byEmail[e] = a.slice(0, 60); });
      /* 트렐로 계정을 아직 연결하지 않은 사람은 **트렐로 이름**으로 맞춘다 — [stated] 2026-12-16 "클라이언트 마을도 QA 버튼 추가"
         (클라 인원 대부분이 「내 일감」 연결을 안 해서 버튼이 안 떴다). 연결한 사람의 카드는 여기 넣지 않는다 */
      const linkedT = new Set((results || []).map(r => r.trello_id)), norm = x => String(x || "").toLowerCase().replace(/[\s()[\]{}·.\-_]/g, "");
      const byName = {};
      (scan.members || []).forEach(m => { if(!m || linkedT.has(m.id) || !byTid[m.id]) return; const k = norm(m.name); if(!k) return;
        byName[k] = byTid[m.id].slice().sort((x, y) => x.r - y.r || String(y.a).localeCompare(String(x.a))).slice(0, 60); });
      return json({ ok:true, at:scan.at, byEmail, byName, linked });
    }catch(e){ return json({ ok:false, reason:"scan", detail:String((e && e.message) || e).slice(0,300) }); }
  }
  if(p === "/api/village/qa" && request.method === "GET"){
    if(!trelloReady(env)) return json({ ok:false, reason:"not-configured" });
    try{
      const scan = await mineScanBoards(env, false);
      const cards = {};
      /* [stated] 2026-12-16 "위 티켓에 join된 member를 참조해야 합니다" → 카드에 **join 된 멤버**(idMembers) +
         체크리스트 항목 담당을 합친다. 체크리스트가 없는 카드(실측 1건)도 join 멤버로 잡힌다. */
      const addM = (cid, mid) => { if(!cid || !mid) return; const a = cards[cid] = cards[cid] || []; if(a.indexOf(mid) < 0) a.push(mid); };
      /* [stated] 2026-12-16 재지시: "해당 마일스톤의 QA 검증 단계에 있는 task에 연결된 트렐로의 **join된 member만**"
         → 체크리스트 담당은 더 이상 보지 않는다. Dev 보드 카드의 idMembers 만. */
      /* [stated] 2026-12-16 최종: "join된 member보단 **QA 체크리스트에 적용된 member** 기준이 더 적합"
         → 이름에 QA 가 들어간 체크리스트의 항목 담당만(완료 여부 무관). 카드 join 멤버는 보지 않는다. */
      scan.items.forEach(i => { if(i.b === "dev" && /qa/i.test(i.cl || "")) addM(i.card, i.m); });
      const { results } = await env.DB.prepare("SELECT email,trello_id FROM users WHERE trello_id IS NOT NULL AND trello_id<>''").all();
      const links = {}; (results||[]).forEach(r => { links[String(r.email).toLowerCase()] = r.trello_id; });
      return json({ ok:true, at:scan.at, cards, members:scan.members.map(m => ({ id:m.id, name:m.name, user:m.user })), links });
    }catch(e){ return json({ ok:false, reason:"scan", detail:String((e && e.message) || e).slice(0,300) }); }
  }
  if(p === "/api/mine" && request.method === "GET"){
    if(!trelloReady(env)) return json({ error:"trello not configured", reason:"not-configured" }, 400);
    const role = await effectiveRole(env, user.email);
    let target = user.email;
    const who = String(url.searchParams.get("who")||"").trim();
    if(who && who.toLowerCase() !== String(user.email).toLowerCase()){
      if(!isManager(role)) return json({ error:"forbidden" }, 403);
      target = who;
    }
    const row = await env.DB.prepare("SELECT name, trello_id FROM users WHERE email=?").bind(target).first();
    const tid = (row && row.trello_id) || "";
    const nm  = (row && row.name) || "";
    if(!tid) return json({ ok:true, needLink:true, who:target, name:nm, mine: target===user.email });
    /* ⚠⚠ 여기서 카드를 **다시 추려서** 내보낸다. 스캔에 필드를 더해도 **이 map 에 안 적으면 클라이언트에 안 간다.**
       2026-12-08: `lc`(보관된 리스트) 를 스캔에만 넣고 여기를 빼먹어서 build 0820·0821 이 아무 효과가 없었다.
       카드에 새 필드를 더할 때는 반드시 이 줄도 같이 고칠 것. */
    try{
      const scan  = await mineScanBoards(env, url.searchParams.get("fresh")==="1");
      const cards = scan.cards.filter(c => (c.m||[]).indexOf(tid) >= 0)
                              .map(c => ({ id:c.id, b:c.b, n:c.n, l:c.l, o:c.o, due:c.due, u:c.u, lc:!!c.lc, done:c.done }));
      const items = scan.items.filter(i => i.m === tid && !i.x)
                              .map(i => ({ b:i.b, card:i.card, cn:i.cn, u:i.u, n:i.n, due:i.due }));
      return json({ ok:true, who:target, name:nm, trelloId:tid, at:scan.at,
                    boards:scan.boards, cards, items, mine: target===user.email });
    }catch(e){
      /* 맨 500 이면 무엇이 터졌는지 알 길이 없다 → 사유를 실어 보낸다 (2026-12-08, build 2026120822) */
      return json({ error:"스캔 실패", detail:String((e && e.message) || e).slice(0,300),
                    who:target, name:nm, mine: target===user.email }, 500);
    }
  }
  /* ===== 회사 명부(org.json) 자동 갱신 — 마스터 전용 (2026-11-23, build 2026112312) =========
     [stated] "회사 명부는 최신화 할려면 어떻게 해야 합니까?" → 자동화 확인 후 제작.
     ⚠ 카카오워크 **공개 Web API 에는 부서 목록 엔드포인트가 없다**(users.list 만 있다).
       그래서 **부서 트리는 기존 org.json 의 뼈대를 그대로 쓰고**, users.list 로 받은 사람을
       `department`(부서 **이름 문자열**)로 다시 매단다. 실측 근거: 부서명 103개 전부 유일,
       사용자 207명의 dept 가 전원 부서명과 정확히 일치.
     ⚠ 뼈대에 없는 부서명이 나오면 **조직 개편 신호**다. 사람이 사라지면 안 되니 루트 밑에
       임시 노드로 달아 주고, 응답에 그 이름들을 담아 "AirWork 에서 트리를 다시 받으라"고 알린다.
     ⚠ 서버에 저장하지 않는다. 만든 JSON 을 그대로 돌려주면 브라우저가 파일로 내려받고,
       사람이 deploy/org.json 에 덮어쓰고 배포한다 → 평소 비용 0, 명부는 계속 CDN 정적 파일. */
  if(p === "/api/org/refresh" && request.method === "POST"){
    if(!isMaster(await effectiveRole(env, user.email))) return json({ error:"마스터만 쓸 수 있습니다.", reason:"master-only" }, 403);
    const key = env.KAKAO_BOT_KEY;
    if(!key) return json({ error:"KAKAO_BOT_KEY 가 설정돼 있지 않습니다.", reason:"no-key" }, 400);

    /* 1) users.list — limit 최대 100 + cursor.
          ⚠ 2번째 호출부터는 **cursor 만** 보내야 한다. 다른 파라미터를 같이 보내면 실패한다. */
    const raw=[]; let cursor="", page=0;
    while(page++ < 30){
      const u = cursor ? "https://api.kakaowork.com/v1/users.list?cursor=" + encodeURIComponent(cursor)
                       : "https://api.kakaowork.com/v1/users.list?limit=100";
      let r, j;
      try{ r = await fetch(u, { headers:{ Authorization:"Bearer " + key } }); j = await r.json(); }
      catch(e){ return json({ error:"카카오워크 호출 실패: " + String(e && e.message || e), reason:"fetch" }, 502); }
      if(!r.ok || !j || j.success === false){
        const er = (j && j.error) || {};
        return json({ reason:"kakao", status:r.status, code:er.code||"", detail:er.message||"",
          error:`카카오워크가 거절했습니다 — HTTP ${r.status}${er.code?" · "+er.code:""}${er.message?" · "+er.message:""}` }, 502);
      }
      (j.users||[]).forEach(x=>raw.push(x));
      cursor = j.cursor || "";
      if(!cursor) break;
    }

    /* 2) 기존 org.json(뼈대) 읽기 — 정적 파일이므로 ASSETS 로 */
    let prev=null;
    try{ const pr = await env.ASSETS.fetch(new Request(new URL("/org.json", url).toString()));
         if(pr.ok) prev = await pr.json(); }catch(_){}
    if(!prev || !Array.isArray(prev.depts) || !prev.depts.length)
      return json({ error:"기존 deploy/org.json 을 읽지 못했습니다. 부서 트리를 가져올 뼈대가 없습니다.", reason:"no-skeleton" }, 500);

    /* 3) 사람 정리 — 재직자만, 이메일은 identifications 에서 */
    const emailOf = x => {
      const ids = Array.isArray(x && x.identifications) ? x.identifications : [];
      const hit = ids.find(i => i && (i.type === "email") && i.value);
      return (hit && String(hit.value)) || "";
    };
    const users = raw
      .filter(x => x && x.id && String(x.status||"activated") !== "deactivated")
      .map(x => ({ id:String(x.id), name:String(x.name||""), email:emailOf(x),
                   dept:String(x.department||""), position:String(x.position||""),
                   resp:String(x.responsibility||""), avatar:String(x.avatar_url||"") }));

    /* 4) 부서 이름으로 다시 매단다 */
    const depts = prev.depts.map(d => Object.assign({}, d, { members:[] }));
    const byName = {}; depts.forEach(d => { byName[String(d.name||"").trim()] = d; });
    const rootId = (depts.find(d => !d.parentId) || depts[0]).id;
    const newDepts = [];
    users.forEach(u => {
      let d = byName[u.dept.trim()];
      if(!d){
        d = { id:"new-" + (newDepts.length+1), parentId:rootId, name:u.dept || "(소속 없음)",
              order:900 + newDepts.length, members:[], leaders:[], isNew:true };
        byName[u.dept.trim()] = d; depts.push(d); newDepts.push(d.name);
      }
      d.members.push(u.id);
    });
    const live = new Set(users.map(u=>u.id));
    depts.forEach(d => { d.leaders = (d.leaders||[]).filter(x => live.has(String(x))); });

    /* 5) 바뀐 것 요약 */
    const before = {}; (prev.users||[]).forEach(u => { if(u && u.id) before[String(u.id)] = u; });
    const added = users.filter(u => !before[u.id]).map(u => u.name + (u.dept?" ("+u.dept+")":""));
    const gone  = Object.keys(before).filter(id => !live.has(id)).map(id => (before[id].name||id));
    const moved = users.filter(u => before[u.id] && String(before[u.id].dept||"") !== u.dept)
                       .map(u => `${u.name}: ${before[u.id].dept||"?"} → ${u.dept}`);

    const out = { source:"kakaowork", at:new Date().toISOString(),
                  depts: depts.map(d=>({ id:d.id, parentId:d.parentId||"", name:d.name,
                                         order:d.order||0, members:d.members, leaders:d.leaders||[] })),
                  users };
    return json({ ok:true, json: out,
      stat:{ users: users.length, before: (prev.users||[]).length, depts: out.depts.length,
             added, gone, moved, newDepts, prevAt: prev.at || "" } });
  }
  /* ===== 📅 날짜별 알림 보내기 (2026-12-09, build 2026120901) ============================
     [stated] "날짜별의 일감들을 나열하고 각 일감별로 직접 고른 사용자에게 알림이 나갈겁니다."
     [stated] "해당 담당자는 해당 일감의 내용만 알림을 받아야합니다." → 사람별로 **자기 줄만** 묶어서 DM 1통.
     ⚠ 클라이언트가 보내는 건 **「누구에게」뿐**이다(`items[].emails`). 일감 이름·마감일·지남일수·카드 주소
       같은 **내용은 서버가 state 를 다시 읽어 만든다** — 보낸 내용을 믿을 수 있게 하는 안전선이다.
     ⚠ 마스터 전용 · 봇 키가 없으면 거절한다(웹훅으로 떨어지면 단톡방에 뿌려져 개인 알림이 아니게 된다). */
  if(p === "/api/daynotify" && request.method === "POST"){
    if(!isMaster(await effectiveRole(env, user.email))) return json({ error:"마스터만 보낼 수 있습니다.", reason:"master-only" }, 403);
    if(!env.KAKAO_BOT_KEY) return json({ error:"KAKAO_BOT_KEY 가 없어 개인 DM 을 보낼 수 없습니다.", reason:"no-key" }, 400);
    let b; try{ b = await request.json(); }catch(_){ return json({ error:"bad request" }, 400); }
    const date = String((b && b.date) || "").slice(0,10);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error:"날짜가 올바르지 않습니다.", reason:"bad-date" }, 400);
    const items = Array.isArray(b.items) ? b.items.slice(0, DN_MAX_ITEMS) : [];
    if(!items.length) return json({ error:"보낼 내용이 없습니다.", reason:"empty" }, 400);

    const row = await env.DB.prepare("SELECT data FROM app_state WHERE id='main'").first();
    let st = {}; try{ st = JSON.parse((row && row.data) || "{}"); }catch(_){}
    const byId = {}; (st.tasks || []).forEach(t => { if(t && t.id) byId[t.id] = t; });
    const origin = new URL(request.url).origin;

    const byMail = new Map();
    let skipped = 0;
    items.forEach(it => {
      const t = byId[String((it && it.taskId) || "")];
      const dep = String((it && it.dept) || "");
      if(!t || !dep){ skipped++; return; }
      const g = t.depts && t.depts[dep];
      /* 서버에서 한 번 더 거른다 — 클라이언트가 본 사이에 완료됐거나 일정이 빠졌을 수 있다 */
      if(!g || !g.on || g.done || g.sched === false){ skipped++; return; }
      /* [stated] 2026-12-11 "날짜별은 사람별 판정으로 바꿔주시고, 사람별이 없으면 부서별로도 판단해주세요."
         who 가 오면 그 사람의 개별 마감일로, 개별이 없으면 부서 마감일로 잰다.
         ⚠ 클라이언트 asgEndYmd / dayHitAsg 와 **같은 규칙**이다. 한쪽만 고치면 보낸 내용이 화면과 달라진다. */
      const who = String((it && it.who) || "").trim();
      if(who && Array.isArray(g.assignees) && g.assignees.indexOf(who) < 0){ skipped++; return; }  /* 그 사이 담당자에서 빠졌다 */
      /* 그 사이 자기 몫을 완료했으면 안 보낸다 (2026-12-11). 부서 완료는 위에서 이미 걸렀다. */
      { const m = who && g.asgSched && g.asgSched[who]; if(m && m.done){ skipped++; return; } }
      const ed = dnAsgEnd(g, who);
      if(!ed || ed > date){ skipped++; return; }
      const over = dnOverDays(ed, date);   /* 영업일. 0 이면 그날 마감 */
      (Array.isArray(it.emails) ? it.emails : []).forEach(e0 => {
        const e = String(e0 || "").trim().toLowerCase();
        if(!e || e.indexOf("@") < 0) return;
        if(!byMail.has(e)) byMail.set(e, []);
        const arr = byMail.get(e);
        if(arr.length < DN_MAX_ROWS) arr.push({ id:t.id, name:t.name || "(제목 없음)", dep, over, trello:(t.links && t.links.trello) || "" });
      });
    });
    if(!byMail.size) return json({ error:"보낼 대상이 없습니다.", reason:"empty", skipped }, 400);
    if(byMail.size > DN_MAX_PEOPLE) return json({ error:`한 번에 ${DN_MAX_PEOPLE}명까지만 보낼 수 있습니다.`, reason:"too-many" }, 400);

    const sent = [], failed = [];
    for(const [email, rows] of byMail){
      const r = await dmKakaoOne(env, email, name => dayNotifyBody(date, rows, origin, name));
      if(r.ok) sent.push({ email, name:r.name||"", n:rows.length, plain:!!r.plain });
      else failed.push({ email, name:r.name||"", n:rows.length, reason:r.reason || "send" });
    }
    return json({ ok:true, date, sent, failed, skipped });
  }
  if(p === "/api/grant" && request.method === "POST"){
    const me = await effectiveRole(env, user.email);
    if(!isAdmin(me)) return json({ error:"forbidden" }, 403);
    const b = await request.json();
    const target = String(b.email||"").trim();
    if(!target) return json({ error:"bad request", reason:"no-email" }, 400);
    /* `remove` = **명단에서 빼기**(2026-12-09). 퇴사자 정리용 — users 행을 지운다.
       ⚠ 권한과 함께 **「내 일감」 트렐로 계정 연결(trello_id)도 같이 사라진다.**
       ⚠ 차단이 아니다. 로그인할 수 있는 계정이면 다시 들어와 viewer 로 잡힌다
         (퇴사자는 보통 회사 계정이 막혀 있어 못 들어온다). 접속 통계(visit_days)는 그대로 남는다. */
    const remove = b.role === "remove";
    const role = remove ? "" : (["admin","manager","editor","viewer"].includes(b.role) ? b.role : "viewer");
    /* 마스터는 환경변수로 정해지므로 DB 로 손댈 수 없다 — 자기 자신을 포함해 거절한다. */
    if(isMasterEmail(env, target)) return json({ error:"forbidden", reason:"master-immutable" }, 403);
    if(!isMaster(me)){
      /* 부관리자는 **부관리자를 만들지도 내리지도 못한다.** 그건 마스터만. 제외도 같다. */
      if(role === "admin") return json({ error:"forbidden", reason:"master-only" }, 403);
      if((await effectiveRole(env, target)) === "admin") return json({ error:"forbidden", reason:"master-only" }, 403);
    }
    if(remove){
      await env.DB.prepare("DELETE FROM users WHERE email=?").bind(target).run();
      return json({ ok:true, removed:true });
    }
    await env.DB.prepare("INSERT INTO users (email,role,requested) VALUES (?,?,0) ON CONFLICT(email) DO UPDATE SET role=?, requested=0").bind(target, role, role).run();
    return json({ ok:true });
  }

  /* 호환이 깨진 구버전만 차단: 상태 동기화(읽기·쓰기) 자체를 막아 데이터 손상을 원천 봉쇄.
     그 위(기능만 추가된 버전)는 통과시키고, 응답의 `build` 를 보고 클라이언트가 배너를 띄운다. */
  if(p === "/api/state" && clientVersion(request) < APP_MIN_BUILD){
    return json({ error:"version", reason:"upgrade-required", min:APP_MIN_BUILD }, 426);
  }
  if(p === "/api/state" && request.method === "GET"){
    /* 요청 수 절감(2026-08-22): 접속자 하트비트·목록을 이 응답에 함께 실어 보낸다.
     *   ?v=<버전>  : 클라이언트가 가진 버전. 서버와 같으면 data 를 빼고 보낸다(전송량 절감).
     *   ?beat=1    : 하트비트 기록(매 폴링마다 쓰지 않고 클라이언트가 ~1분에 한 번만 붙인다).
     *   ?p=1       : 접속자 목록 포함. */
    const q = url.searchParams;
    if(q.get("beat")==="1"){
      /* 표/열이 없는 첫 배포에서는 **일부러 다시 던진다** — withDb 가 ensureDb 후 재시도한다.
         그 밖의 오류는 삼킨다(하트비트 때문에 보드 폴링이 죽으면 안 된다). */
      try{ await markVisit(env, user.email, user.name); }
      catch(e){ if(/no such table|no such column|has no column/i.test(String(e && e.message || e))) throw e; }
    }
    const row = await env.DB.prepare("SELECT data, version, updated_at, updated_by FROM app_state WHERE id='main'").first();
    let presence = undefined;
    if(q.get("p")==="1"){
      try{ const { results } = await env.DB.prepare("SELECT email,name FROM users WHERE last_seen > datetime('now','-180 seconds') ORDER BY name").all();
        presence = { users: results || [], count: (results||[]).length }; }catch(_){}
    }
    const rh = await renewHeader(user, env);          // 세션 자동 연장(요청 수 증가 없음)
    if(!row) return json({ data:{ tasks:[], milestones:[] }, version:0, presence, build:APP_BUILD }, 200, rh);
    const known = Number(q.get("v"));
    if(Number.isFinite(known) && known === row.version && q.get("v")!==null){
      return json({ unchanged:true, version:row.version, updatedAt:row.updated_at, updatedBy:row.updated_by, presence, build:APP_BUILD }, 200, rh);   // 본문만 생략(수정자·빌드는 항상 보낸다)
    }
    let data; try{ data = JSON.parse(row.data); }catch(_){ data = { tasks:[], milestones:[] }; }
    return json({ data, version:row.version, updatedAt:row.updated_at, updatedBy:row.updated_by, presence, build:APP_BUILD }, 200, rh);
  }
  if(p === "/api/state" && request.method === "PUT"){
    const role = await effectiveRole(env, user.email);
    if(!canEdit(role)) return json({ error:"forbidden", reason:"edit-not-allowed" }, 403);
    const b = await request.json();
    const baseVersion = (b.baseVersion===undefined || b.baseVersion===null) ? null : Number(b.baseVersion);
    const cur = await env.DB.prepare("SELECT data, version FROM app_state WHERE id='main'").first();
    let incoming = b.data ?? {};
    /* ===== 되돌린 항목을 응답에 실어 보낸다 (2026-12-11, build 2026121105) ====================
       [stated] "task 일정이나 부서 설정 담당자 설정했을 경우 되돌아가는 경우가 있다" 의 남은 절반.
       아래 가드들은 **거부가 아니라 덮어쓰기**인데, 지금까지 200(성공)만 돌려줬다. 그래서
       클라이언트가 `remote.base = clone(내가 보낸 값)` 으로 잡고, 다음 폴링 병합에서
       "내가 안 건드림"으로 판정해 **조용히 화면이 되돌아갔다. 안내도 없었다.**
       → 실제로 달라진 것만 이름을 모아 `reverted` 로 보낸다. 클라이언트는 그걸 보면
         base 를 믿지 않고 서버에서 다시 받고, 사용자에게 왜 안 됐는지 알린다.
       ⚠ `mine === undefined` 면 **되돌림으로 치지 않는다.** 구버전 클라이언트가 그 필드를
         아예 모르고 안 보낸 것이지 사용자가 바꾼 게 아니다 — 안 그러면 매 저장마다 경고가 뜬다. */
    const reverted = [];
    const revMark = (label, mine, prevV) => {
      if(mine === undefined) return;
      try{ if(JSON.stringify(mine) !== JSON.stringify(prevV)) reverted.push(label); }catch(_){}
    };
    /* 마일스톤 설정은 **부관리자 이상**, 강제 새로고침 신호는 **마스터만**.
       거부가 아니라 **서버 저장본으로 덮어쓴다** — 거부하면 구버전 클라이언트가 저장 불가로 갇힌다. */
    if(cur && cur.data && !isMaster(role)){
      try{
        const prev = JSON.parse(cur.data);
        if(!isAdmin(role) && prev && Array.isArray(prev.milestones)){
          revMark("마일스톤 설정", incoming.milestones, prev.milestones);
          incoming = { ...incoming, milestones: prev.milestones }; }
        if(prev) incoming = { ...incoming, forceReloadAt: prev.forceReloadAt };
        /* 담당자·부서 일정(t.depts)은 **매니저 이상만**. 통째로 저장본으로 되돌린다.
           (사용자 선택: 담당자 배정·시작/종료일·부서 켜기끄기·완료 체크 **전부** 잠금 = depts 전체)
           **새로 만든 Task 는 그대로 둔다** — 저장본에 없으니 되돌릴 것도 없고,
           editor 가 Task 를 못 만드는 상태가 되면 안 된다. */
        /* 「기획 문의」(state.asks)
           · 등록은 편집 권한이면 누구나. **작성자·작성시각은 서버가 찍는다**(위조 방지).
           · 상태/완료일/담당/답변은 **매니저 이상만** → 저장본 값으로 되돌린다.
           · 삭제는 **본인 글만**. 남의 글을 지웠으면 되살린다. (마스터는 이 블록 자체를 안 탄다) */
        if(prev && Array.isArray(prev.asks) && Array.isArray(incoming.asks)){
          const me = String(user.email||"").toLowerCase();
          const pm = new Map(prev.asks.filter(a=>a&&a.id).map(a=>[a.id,a]));
          const im = new Map(incoming.asks.filter(a=>a&&a.id).map(a=>[a.id,a]));
          const out=[];
          for(const pa of prev.asks){
            if(!pa || !pa.id) continue;
            const mine = im.get(pa.id);
            if(!mine){
              const owner = String((pa.by && pa.by.email)||"").toLowerCase();
              if(isManager(role) || owner===me) continue;         // 지움 허용
              out.push(pa); continue;                              // 남의 글 → 되살림
            }
            const owner = String((pa.by && pa.by.email)||"").toLowerCase();
            let merged = { ...mine, by: pa.by, at: pa.at };
            /* 상태·완료일·담당·답변 = 매니저 이상만 */
            if(!isManager(role)) merged = { ...merged, status: pa.status, due: pa.due,
              assignee: pa.assignee, assignees: pa.assignees,
              reply: pa.reply, replyAt: pa.replyAt, replyBy: pa.replyBy };
            /* 제목·내용·부서·추가 수신자·카드 = 본인 글 또는 매니저 이상만 */
            if(!isManager(role) && owner!==me) merged = { ...merged, title: pa.title, body: pa.body,
              dept: pa.dept, cc: pa.cc, trelloUrl: pa.trelloUrl, trelloName: pa.trelloName };
            out.push(merged);
          }
          for(const a of incoming.asks){
            if(!a || !a.id || pm.has(a.id)) continue;               // 새 글
            out.push({ ...a, by:{ name:user.name||"", email:user.email||"" }, at: Date.now() });
          }
          incoming = { ...incoming, asks: out };
        }
        /* 「업데이트 폴더」 리소스 표(state.ufolders) = **매니저 이상만**.
           아트팀이 이 표를 보고 리소스를 배치하므로 아무나 고쳐서는 안 된다(2026-11-12).
           거부가 아니라 **저장본으로 덮어쓰기** — 이 파일의 다른 가드와 같은 방식이다.
           prev.ufolders 가 undefined 면 그대로 undefined 로 되돌아간다(JSON.stringify 가 키를 버린다). */
        if(!isManager(role) && prev){
          revMark("업데이트 폴더", incoming.ufolders, prev.ufolders);
          revMark("업데이트 폴더(종류)", incoming.ufKinds, prev.ufKinds);
          revMark("업데이트 폴더(실적)", incoming.ufActual, prev.ufActual);
          incoming = { ...incoming, ufolders: prev.ufolders,
            ufKinds: prev.ufKinds, ufActual: prev.ufActual }; }
        /* 「획득처 관리」 편집 차분(state.dpEdit) = **매니저 이상만** (2026-12-02, build 2026120210).
           클라이언트 주석은 이 가드가 있다고 적어 뒀는데 **실제로는 빠져 있었다** — 버튼만 잠겨 있고
           서버는 무방비였다. ufolders 와 같은 덮어쓰기 패턴. */
        if(!isManager(role) && prev){
          revMark("획득처 관리", incoming.dpEdit, prev.dpEdit);
          incoming = { ...incoming, dpEdit: prev.dpEdit }; }
        /* 「발주 로드맵」(state.roadmap) · 「서비스 플랜」(state.plan) = **매니저 이상만** (2026-12-09).
           [stated] "일정 관리 영역이 필요한 사람만 편집 권한을 줄려고 합니다."
           Task 의 부서 일정(t.depts)은 전부터 매니저 전용이었는데 이 두 화면만 무방비였다.
           ufolders 와 같은 덮어쓰기 패턴 — 거부하면 구버전 클라이언트가 저장 불가로 갇힌다. */
        if(!isManager(role) && prev){
          revMark("발주 로드맵", incoming.roadmap, prev.roadmap);
          revMark("서비스 플랜", incoming.plan, prev.plan);
          /* 🧪 Lab 일정(state.labPlan) — 2026-12-14. 열람은 Lab 전원, **배치 변경은 매니저 이상**.
             클라이언트도 막지만 가드의 본체는 여기다(구버전·직접 호출 대비). */
          revMark("Lab 일정", incoming.labPlan, prev.labPlan);
          incoming = { ...incoming, roadmap: prev.roadmap, plan: prev.plan, labPlan: prev.labPlan }; }
        if(!isManager(role) && prev && Array.isArray(prev.tasks) && Array.isArray(incoming.tasks)){
          const pm = new Map(prev.tasks.filter(t=>t&&t.id).map(t=>[t.id,t]));
          let deptHit = false;
          incoming = { ...incoming, tasks: incoming.tasks.map(t=>{
            const p = t && t.id ? pm.get(t.id) : null;
            if(p && t && t.depts !== undefined){
              try{ if(JSON.stringify(t.depts) !== JSON.stringify(p.depts)) deptHit = true; }catch(_){}
            }
            return p ? { ...t, depts: p.depts } : t;
          }) };
          if(deptHit) reverted.push("담당자·부서 일정");
        }
      }catch(_){}
    }
    const payload = JSON.stringify(incoming);
    // 낙관적 잠금(CAS): 기준 버전이 서버 최신과 같을 때만 저장. 어긋나면 409+현재상태 반환 → 클라이언트가 재병합·재시도(동시 저장 롤백 방지).
    if(baseVersion !== null && Number.isFinite(baseVersion)){
      const res = await env.DB.prepare("UPDATE app_state SET data=?, version=version+1, updated_at=datetime('now'), updated_by=? WHERE id='main' AND version=?").bind(payload, user.email, baseVersion).run();
      if(!(res && res.meta && res.meta.changes)){
        const c2 = await env.DB.prepare("SELECT data, version FROM app_state WHERE id='main'").first();
        let cd; try{ cd = JSON.parse(c2.data); }catch(_){ cd = { tasks:[], milestones:[] }; }
        return json({ error:"conflict", reason:"version-mismatch", version: c2 ? c2.version : 0, data: cd }, 409);
      }
    } else {
      await env.DB.prepare("UPDATE app_state SET data=?, version=version+1, updated_at=datetime('now'), updated_by=? WHERE id='main'").bind(payload, user.email).run();
    }
    if(ctx && ctx.waitUntil){
      ctx.waitUntil(notifyNewTasks(env, cur && cur.data, payload, user.name || user.email, url.origin));
      ctx.waitUntil(notifyDoneTasks(env, cur && cur.data, payload, user.name || user.email, url.origin));
      ctx.waitUntil(notifyNewAsks(env, cur && cur.data, payload, user.name || user.email, url.origin));
      ctx.waitUntil(notifyAskStatus(env, cur && cur.data, payload, user.email, user.name || user.email, url.origin));
      ctx.waitUntil(recordSchedChanges(env, cur && cur.data, payload, user, role));   // 일정(마감) 변경 이력
    }
    /* 2026-09-12: 보드에서 Task 를 지워도 **트렐로 카드는 건드리지 않는다**(사용자 요청).
       예전엔 여기서 trelloDeleteRemoved() 로 카드를 DELETE 했다. 되살리지 말 것. */
    const row = await env.DB.prepare("SELECT version FROM app_state WHERE id='main'").first();
    /* 히스토리 스냅샷(최근 50개 보관).
     * 최적화(2026-08-22): 예전엔 저장할 때마다 전체 상태를 통째로 복사해 넣었다(0.8초 디바운스라 하루 수천 건).
     * 지금은 마지막 스냅샷이 10분보다 오래됐을 때만 남긴다 → 50개면 약 8시간 분량을 커버한다. */
    try{
      const last = await env.DB.prepare("SELECT saved_at FROM history ORDER BY id DESC LIMIT 1").first();
      const stale = !last || !last.saved_at || (Date.now() - Date.parse((last.saved_at+"Z").replace(" ","T")) > SNAPSHOT_MIN_GAP_MS);
      if(stale){
        await env.DB.prepare("INSERT INTO history (data,version,saved_by,saved_at) VALUES (?,?,?,datetime('now'))").bind(payload, row ? row.version : 1, user.email).run();
        await env.DB.prepare("DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY id DESC LIMIT 50)").run();
      }
    }catch(_){}
    return json({ ok:true, version: row ? row.version : 1, updatedBy:user.email,
      updatedAt:new Date().toISOString().slice(0,19).replace("T"," "),
      reverted });   /* 권한 때문에 저장본으로 되돌린 항목 이름들 (없으면 빈 배열) */
  }

    /* ===== 트렐로 체크리스트 점검 (2026-09-14) =====
 * 보드 단위 엔드포인트 2번이면 전수 검사가 끝난다. 카드마다 부르지 않는다 — 76건이든 300건이든 호출 수가 같다.
 * 4가지만 본다: 기한 지남 / 마일스톤 초과(개발·종료 2단계) / 담당만 있음 / 기한만 있음. */
/* 2026-10-14 사용자 요청으로 **꺼 둠**. 코드는 남겨 두고 스위치만 내린다.
   되살리려면 여기와 index.html 의 AUDIT_ON 을 둘 다 true 로. */
const AUDIT_ON = false;
const AUDIT_MAX_ITEMS = 300;               // state 비대화 방지 — 이 개수까지만 저장
const AUDIT_KINDS = ["overdue","overEnd","overDev","noDue","noMember"];
function auditDay(v){ const s0=String(v||""); return s0 ? s0.slice(0,10) : ""; }   // ISO → YYYY-MM-DD
async function trelloAudit(env){
  const bid = trelloBoardId(env);
  const [chks, mems] = await Promise.all([
    trelloFetch(env, `/boards/${bid}/checklists?fields=name,idCard&checkItems=all&checkItem_fields=name,state,due,idMember`),
    trelloFetch(env, `/boards/${bid}/members?fields=fullName,username`).catch(()=>[]),
  ]);
  const memName = {};
  (mems||[]).forEach(m => { if(m && m.id) memName[m.id] = m.fullName || m.username || m.id; });

  const cur = await env.DB.prepare("SELECT data FROM app_state WHERE id='main'").first();
  let st={}; try{ st = JSON.parse((cur&&cur.data)||"{}"); }catch(_){}
  const byCard = {};
  (st.tasks||[]).forEach(t => { if(t && t.trelloCardId) byCard[t.trelloCardId] = t; });
  const msById = {};
  (st.milestones||[]).forEach(m => { if(m && !m.free) msById[m.id] = m; });

  const today = new Date().toISOString().slice(0,10);
  const items = [], counts = {};
  let nCards = new Set(), nItems = 0;

  (chks||[]).forEach(cl => {
    const t = byCard[cl && cl.idCard]; if(!t) return;           // 보드에 연결된 카드만 본다
    nCards.add(cl.idCard);
    const ms = msById[t.milestoneId] || null;
    (cl.checkItems||[]).forEach(ci => {
      nItems++;
      if(!ci || ci.state === "complete") return;                 // 완료된 항목은 문제 아님
      const due = auditDay(ci.due);
      const mid = ci.idMember || (Array.isArray(ci.idMembers) ? ci.idMembers[0] : "");
      const mem = mid ? (memName[mid] || "(보드 밖 멤버)") : "";
      let kind = "", limit = "";
      if(due && due < today) kind = "overdue";
      else if(due && ms && ms.end && due > ms.end){ kind = "overEnd"; limit = "종료 " + ms.end; }
      else if(due && ms && ms.dev && due > ms.dev){ kind = "overDev"; limit = "개발마감 " + ms.dev; }
      else if(mem && !due) kind = "noDue";
      else if(due && !mem) kind = "noMember";
      if(!kind) return;
      counts[t.id] = (counts[t.id]||0) + 1;
      if(items.length < AUDIT_MAX_ITEMS){
        items.push({ tid:t.id, cid:cl.idCard, task:t.name, msId:t.milestoneId,
          cl:cl.name||"", ci:ci.name||"", due, mem, kind, limit });
      }
    });
  });
  const order = k => AUDIT_KINDS.indexOf(k);
  items.sort((a,b) => order(a.kind)-order(b.kind) || String(a.due).localeCompare(String(b.due)));
  return { at:new Date().toISOString(), cards:nCards.size, checkItems:nItems,
           total:Object.values(counts).reduce((a,b)=>a+b,0), truncated: items.length>=AUDIT_MAX_ITEMS,
           counts, items };
}

  if(p === "/api/trello/card" && request.method === "GET"){
    if(!trelloReady(env)) return json({ error:"trello not configured", reason:"not-configured" }, 400);
    if(TRELLO_CARD_EDITOR_ONLY && !canEdit(await effectiveRole(env, user.email)))
      return json({ error:"forbidden", reason:"edit-not-allowed" }, 403);
    const taskId = url.searchParams.get("taskId") || "";
    if(!taskId) return json({ error:"taskId 가 없습니다" }, 400);
    const row = await env.DB.prepare("SELECT data FROM app_state WHERE id='main'").first();
    let st={}; try{ st = JSON.parse(row.data); }catch(_){}
    const t = ((st.tasks)||[]).find(x=>x && x.id===taskId);
    if(!t) return json({ error:"없는 Task", reason:"no-task" }, 404);
    const cid = t.trelloCardId || trelloCardKey((t.links&&t.links.trello)||"");
    if(!cid) return json({ ok:true, linked:false });
    const hit = cardCacheGet(cid);
    if(hit) return json({ ok:true, linked:true, cached:true, card:hit });
    let raw;
    try{
      raw = await trelloFetch(env, `/cards/${encodeURIComponent(cid)}?`+
        `fields=name,desc,due,dueComplete,shortUrl,labels,dateLastActivity,closed`+
        `&list=true&list_fields=name`+
        `&members=true&member_fields=fullName,username`+
        `&checklists=all&checklist_fields=name&checkItem_fields=name,state,due,idMember`+
        `&actions=commentCard&actions_limit=10`+
        `&attachments=true&attachment_fields=name,url`);
    }catch(e){ return json({ error:String(e&&e.message||e), reason:"trello-error" }, 502); }
    const card = shapeCard(raw);
    cardCachePut(cid, card);
    return json({ ok:true, linked:true, card });
  }

/* Task 1건 ↔ 카드 1장 — 붙여넣은 주소로 연결하거나(url), 이미 연결된 카드를 다시 읽어온다.
     편집 권한이면 누구나. 카드 1장만 읽으므로 요청 부담이 없다. (2026-09-12) */
/* 카드 **주소만** 가지고 제목을 읽는다 — 「기획 문의」가 쓴다 (2026-11-05).
     · Task 에 묶이지 않은 카드도 읽어야 해서 /api/trello/card(taskId 필요) 와 따로 둔다.
     · 기본은 **제목만** (호출 1회, 60초 캐시). `comments=1` 일 때만 코멘트 10개를 같이 읽는다
       — 사용자 선택 「나+다」: 제목은 붙여넣을 때 1회, 코멘트는 **누를 때만**. [[free-tier-budget]] */
  /* ===== 카드 여러 장 한 번에 (2026-11-13, build 2026111304) ====================
     NC 제출 엑셀이 마일스톤의 개발 일감 전부를 훑어야 한다. 낱개로 부르면 130회라
     트렐로 제한(10초에 100회)에 걸린다 → **트렐로 배치 API 로 10장씩** 묶어 13회로 줄인다.
     ⚠⚠ **라우트 안에 쉼표를 아예 넣지 않는다** (2026-11-16, 실측으로 찾은 버그).
       `urls=` 는 쉼표로 갈리는데, `fields=a%2Cb` 로 보내도 **쿼리 파서가 먼저 한 번 디코드**해서
       `fields=a,b` 가 된 뒤 갈린다 → 라우트가 `/cards/ID?fields=name` 하나와
       `desc`·`shortUrl` … 쓰레기 조각으로 쪼개진다.
       증상: **카드는 찾아지는데 desc 가 전부 비어서 온다**(NC 제출 73건 「설명 없음」, 사용자 제보).
       `%2C` 를 한 겹 더 씌우는 수(= `%252C`)도 있지만 **트렐로가 어느 시점에 디코드하는지에 기대야 한다.**
       → `fields` 를 **아예 빼 버린다.** 기본 응답에 `name`·`desc`·`shortUrl`·`closed`·`dateLastActivity`
         가 모두 들어 있고, 라우트에 쉼표가 없으니 어떻게 파싱하든 안 깨진다.
         응답이 카드당 1~2KB 로 커지지만 **NC 제출을 누를 때만** 그것도 10장씩 묶어서 받는다.
     ⚠ 코멘트는 읽지 않는다 — 사외 제출물이라 사내 대화가 섞이면 안 된다(사용자 지시). */
  if(p === "/api/trello/batch" && request.method === "GET"){
    if(!trelloReady(env)) return json({ error:"trello not configured", reason:"not-configured" }, 400);
    if(!isManager(await effectiveRole(env, user.email))) return json({ error:"forbidden" }, 403);
    const ids = String(url.searchParams.get("ids")||"").split(",")
      .map(x=>trelloCardKey(x.trim())).filter(Boolean).slice(0, 10);
    if(!ids.length) return json({ ok:true, cards:[] });
    const out = [], need = [];
    for(const id of ids){ const hit = cardCacheGet("b:"+id); if(hit) out.push(hit); else need.push(id); }
    if(need.length){
      const routes = need.map(id=>encodeURIComponent(`/cards/${id}`));   // ⚠ 쿼리·쉼표 없음
      let raw;
      try{ raw = await trelloFetch(env, `/batch?urls=${routes.join(",")}`); }
      catch(e){ return json({ error:String(e&&e.message||e), reason:"trello-error" }, 502); }
      /* 응답 개수가 물어본 수와 다르면 **짝이 어긋난 것**이다 — 엉뚱한 카드를 붙이느니
         전부 partial 로 돌려보내 클라이언트가 낱개로 다시 읽게 한다. */
      const arr = Array.isArray(raw) ? raw : [];
      if(arr.length !== need.length){
        need.forEach(id=>out.push({ id, key:id, partial:true }));
      } else arr.forEach((slot,i)=>{
        const c = slot && (slot["200"] || slot[200]);
        if(!c || !c.id){ out.push({ id:need[i], miss:true, key:need[i] }); return; }
        /* ⚠ key = **우리가 물어본 값**. 트렐로는 정식 24자 id 를 돌려주는데 보드에 저장된 값은
           shortLink 일 수 있다 — 클라이언트가 못 찾으면 전부 빈 칸이 된다(2026-11-16). */
        /* desc 가 문자열로 안 왔다 = fields 가 안 먹은 것. 캐시에 넣지 말고 partial 로 표시한다. */
        if(typeof c.desc !== "string"){ out.push({ id:c.id, key:need[i], name:c.name||"", partial:true }); return; }
        const card = { id:c.id, key:need[i], name:c.name||"", desc:c.desc, url:c.shortUrl||"",
                       closed:!!c.closed, at:c.dateLastActivity||"" };
        cardCachePut("b:"+need[i], card); out.push(card);
      });
    }
    return json({ ok:true, cards: out });
  }
  if(p === "/api/trello/cardinfo" && request.method === "GET"){
    if(!trelloReady(env)) return json({ error:"trello not configured", reason:"not-configured" }, 400);
    if(!canEdit(await effectiveRole(env, user.email))) return json({ error:"forbidden" }, 403);
    const cid = trelloCardKey(url.searchParams.get("url") || "");
    if(!cid) return json({ error:"카드 주소를 알아볼 수 없습니다", reason:"bad-url" }, 400);
    const wantC = url.searchParams.get("comments") === "1";
    const ck = cid + (wantC ? "#c" : "");
    const hit = cardCacheGet(ck);
    if(hit) return json({ ok:true, cached:true, card:hit });
    let raw;
    try{
      /* 리스트 이름(= 그 카드가 올라가 있는 칸: Resolved / 진행 중 …)을 같이 읽는다.
         사용자가 이걸로 **완료 여부를 판단**한다 (2026-11-09). 중첩 파라미터라 호출 수는 그대로 1회. */
      raw = await trelloFetch(env, `/cards/${encodeURIComponent(cid)}?`+
        `fields=name,shortUrl,closed,dateLastActivity`+
        `&list=true&list_fields=name`+
        (wantC ? `&actions=commentCard&actions_limit=10` : ``));
    }catch(e){ return json({ error:String(e&&e.message||e), reason:"trello-error" }, 502); }
    const card = {
      id: raw.id, name: raw.name||"", url: raw.shortUrl||"", closed: !!raw.closed,
      list: (raw.list && raw.list.name) || "",
      at: raw.dateLastActivity||"",
      comments: (raw.actions||[]).filter(a=>a.type==="commentCard").slice(0,10).map(a=>({
        by: (a.memberCreator && (a.memberCreator.fullName||a.memberCreator.username)) || "",
        text: (a.data && a.data.text) || "", at: a.date||"" })),
    };
    cardCachePut(ck, card);
    return json({ ok:true, card });
  }

  if(p === "/api/trello/task" && request.method === "POST"){
    if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
    if(!canEdit(await effectiveRole(env, user.email))) return json({ error:"forbidden" }, 403);
    let body={}; try{ body = await request.json(); }catch(_){}
    const taskId = String(body.taskId||"");
    const action = String(body.action||"sync");          // link | sync | unlink
    if(!taskId) return json({ error:"taskId 가 없습니다" }, 400);

    if(action === "unlink"){
      let found=false;
      const r = await mutateState(env, "trello-unlink:"+user.email, st=>{
        const t=(st.tasks||[]).find(x=>x&&x.id===taskId); if(!t) return false;
        found=true; if(!t.trelloCardId) return false;
        delete t.trelloCardId; delete t.trelloList; return true;
      });
      if(!found) return json({ error:"Task 를 찾을 수 없습니다" }, 404);
      return json({ ok:true, action:"unlink", ...r });
    }

    /* 카드 찾기 — link 면 붙여넣은 주소, sync 면 이미 저장된 cardId */
    let key = trelloCardKey(body.url);
    if(!key){
      const cur = await env.DB.prepare("SELECT data FROM app_state WHERE id='main'").first();
      let st0={}; try{ st0=JSON.parse(cur&&cur.data||"{}"); }catch(_){}
      const t0=(st0.tasks||[]).find(x=>x&&x.id===taskId);
      if(!t0) return json({ error:"Task 를 찾을 수 없습니다" }, 404);
      key = t0.trelloCardId || trelloCardKey(t0.links && t0.links.trello);
      if(!key) return json({ error:"연결할 트렐로 카드 주소를 입력하세요" }, 400);
    }
    let card;
    try{ card = await trelloFetch(env, `/cards/${encodeURIComponent(key)}?fields=id,name,idList,shortLink,shortUrl,closed`); }
    catch(e){ return json({ error:"카드를 찾지 못했습니다: "+String(e&&e.message||e) }, 502); }
    if(!card || !card.id) return json({ error:"카드를 찾지 못했습니다" }, 404);

    let listName="";
    try{ const l = await trelloFetch(env, `/lists/${card.idList}?fields=name`); listName = (l&&l.name)||""; }catch(_){}

    let dup=false, found=false, applied=null, archFix="";
    const r = await mutateState(env, "trello-link:"+user.email, st=>{
      const t=(st.tasks||[]).find(x=>x&&x.id===taskId); if(!t) return false;
      found=true;
      const other=(st.tasks||[]).find(x=>x&&x.id!==taskId&&x.trelloCardId===card.id);
      if(other){ dup=true; return false; }                 // 한 카드가 두 Task 에 붙는 것 방지
      if(Array.isArray(st.trelloIgnored) && st.trelloIgnored.includes(card.id)){
        st.trelloIgnored = st.trelloIgnored.filter(x=>x!==card.id);   // 직접 연결했으면 제외 해제
      }
      const ch = applyCardToTask(st, t, card, listName);
      archFix = syncArchFlag(t, card);                     /* 보관 표시도 카드 기준으로 (2026-12-21) */
      applied = { name:t.name, list:t.trelloList, url:(t.links&&t.links.trello)||"" };
      return ch || !!archFix || true;
    });
    if(!found) return json({ error:"Task 를 찾을 수 없습니다" }, 404);
    if(dup) return json({ error:"이 카드는 이미 다른 Task 에 연결돼 있습니다" }, 409);
    return json({ ok:true, action, card:{ id:card.id, name:card.name, list:listName, closed:!!card.closed }, applied, archFix, ...r });
  }

  /* 체크리스트 점검 스캔 — 편집 권한이면 누구나. 보드 단위 호출 2회. */
  if(p === "/api/trello/audit" && request.method === "POST"){
    if(!AUDIT_ON) return json({ error:"disabled", reason:"audit-off" }, 410);
    if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
    if(!canEdit(await effectiveRole(env, user.email))) return json({ error:"forbidden" }, 403);
    let res;
    try{ res = await trelloAudit(env); }
    catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    /* 배지가 새로고침 후에도 남도록 결과를 상태에 저장(수동 스캔이라 쓰기 빈도가 낮다) */
    await mutateState(env, "trello-audit:"+user.email, st=>{
      st.trelloAudit = res; return true;
    });
    return json({ ok:true, audit:res });
  }

  /* QA Closed 알림 받는 사람 — 알림 멤버와 같은 기준(편집 권한). 웹훅 등록은 아래 마스터 전용에 있다 */
  if(p === "/api/qa-closed" && (request.method === "GET" || request.method === "POST")){
    const role = await effectiveRole(env, user.email);
    if(!canEdit(role)) return json({ error:"forbidden" }, 403);
    if(request.method === "POST"){
      let b; try{ b = await request.clone().json(); }catch(_){ b = null; }
      const norm = a => [...new Set((Array.isArray(a) ? a : []).map(e => String(e||"").trim().toLowerCase()).filter(Boolean))];
      const add = norm(b && b.add), remove = norm(b && b.remove);
      if(add.some(e => e.length > 200 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e))) return json({ error:"bad-email" }, 400);
      const r = await qaClosedEdit(env, user.email, add, remove);
      if(r.err) return json({ error:r.err, max:QA_CLOSED_MAX }, r.err === "too-many" ? 400 : 409);
      return json({ ok:true, emails:r.emails });
    }
    /* hook: true 연결됨 / false 아직 / null 확인 못 함 */
    let hook = null;
    if(trelloReady(env)) try{
      const qaId = await qaRealBoardId(env), cb = trelloCallbackUrl(env, url);
      const hooks = await trelloFetch(env, `/tokens/${encodeURIComponent(env.TRELLO_TOKEN)}/webhooks`);
      hook = (hooks||[]).some(h => h && h.callbackURL === cb && h.idModel === qaId && h.active !== false);
    }catch(_){}
    return json({ emails:(await qaClosedRow(env)).emails, hook, kakao:!!env.KAKAO_BOT_KEY, master:isMaster(role) });
  }

  /* ===== 트렐로 관리(마스터 전용) — 일괄 가져오기·웹훅은 되돌리기 어려워 부관리자에게 주지 않는다 ===== */
  if(p.startsWith("/api/trello/")){
    const role = await effectiveRole(env, user.email);
    if(!isMaster(role)) return json({ error:"forbidden", reason:"master-only" }, 403);
    const cb = trelloCallbackUrl(env, url);
    if(p === "/api/trello/status" && request.method === "GET"){
      const out = { configured: trelloReady(env), secret: !!env.TRELLO_SECRET, board: trelloBoardId(env), callback: cb };
      if(!out.configured) return json(out);
      try{
        const lists = await trelloFetch(env, `/boards/${out.board}/lists?fields=id,name&filter=open`);
        const row = await env.DB.prepare("SELECT data FROM app_state WHERE id='main'").first();
        let st = {}; try{ st = JSON.parse(row.data); }catch(_){}
        out.boardId = await trelloRealBoardId(env);
        out.allLists = (lists||[]).map(l => l.name);
        out.scopeMap = (lists||[]).map(l => {
          const id = msIdForList(st, l.name); if(!id) return null;
          const m = (st.milestones||[]).find(x => x.id === id);
          return { list:l.name, ms: m ? m.name : id };
        }).filter(Boolean);
        out.scopeLists = out.scopeMap.map(x => x.list);
        out.linked = ((st.tasks)||[]).filter(t => t && t.trelloCardId).length;
        const hooks = await trelloFetch(env, `/tokens/${encodeURIComponent(env.TRELLO_TOKEN)}/webhooks`);
        const cineId = await cineRealBoardId(env);
        const qaId = await qaRealBoardId(env);
        out.hooks = (hooks||[]).filter(h => h && h.callbackURL === cb && h.idModel !== cineId && h.idModel !== qaId).map(h => ({ id:h.id, active:h.active }));
        out.cine = { board: cineBoardId(env), hooks: (hooks||[]).filter(h => h && h.callbackURL === cb && h.idModel === cineId).map(h => ({ id:h.id, active:h.active })),
                     tasks: ((st.tasks)||[]).filter(t => t && t.track === CINE_TRACK).length };
      }catch(e){ out.error = String(e && e.message || e); }
      return json(out);
    }
    if(p === "/api/trello/import" && request.method === "POST"){
      if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
      const q = url.searchParams;
      const opts = { dry: q.get("dry")==="1", linkByName: q.get("link")!=="0" };
      try{ return json({ ok:true, summary: await trelloImportAll(env, "trello-import:"+user.email, opts) }); }
      catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    }
    if(p === "/api/trello/hook" && request.method === "POST"){
      if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
      try{
        const hooks = await trelloFetch(env, `/tokens/${encodeURIComponent(env.TRELLO_TOKEN)}/webhooks`);
        const idModel = await trelloRealBoardId(env);          // 짧은 링크는 여기서 실제 ID로 변환
        /* 같은 콜백으로 시네마 보드 웹훅도 걸리므로 보드(idModel)까지 같아야 「이미 있음」 (2026-12-16) */
        const dup = (hooks||[]).find(h => h && h.callbackURL === cb && h.idModel === idModel);
        if(dup) return json({ ok:true, already:true, id:dup.id });
        const made = await trelloFetch(env, `/webhooks/`, { method:"POST",
          headers:{ "content-type":"application/json" },
          body: JSON.stringify({ description:"마일스톤 보드 동기화", callbackURL: cb, idModel }) });
        return json({ ok:true, id: made && made.id, idModel });
      }catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    }
    /* 시네마 — 가져오기(?dry=1 미리보기) · 웹훅 걸기/떼기 (관리자) */
    if(p === "/api/trello/cine/import" && request.method === "POST"){
      if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
      try{ return json({ ok:true, summary: await cineImportAll(env, "trello-cine-import:"+user.email, url.searchParams.get("dry")==="1") }); }
      catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    }
    if(p === "/api/trello/cine/hook" && (request.method === "POST" || request.method === "DELETE")){
      if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
      try{
        const idModel = await cineRealBoardId(env);
        const hooks = await trelloFetch(env, `/tokens/${encodeURIComponent(env.TRELLO_TOKEN)}/webhooks`);
        const mine = (hooks||[]).filter(h => h && h.callbackURL === cb && h.idModel === idModel);
        if(request.method === "DELETE"){ for(const h of mine) await trelloFetch(env, `/webhooks/${h.id}`, { method:"DELETE" }); return json({ ok:true, removed:mine.length }); }
        if(mine.length) return json({ ok:true, already:true, id:mine[0].id });
        const made = await trelloFetch(env, `/webhooks/`, { method:"POST", headers:{ "content-type":"application/json" },
          body: JSON.stringify({ description:"마일스톤 보드 · 시네마 동기화", callbackURL: cb, idModel }) });
        return json({ ok:true, id: made && made.id, idModel });
      }catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    }
    /* QA 보드 — Closed 알림용 웹훅 걸기/떼기 (2026-12-23) */
    if(p === "/api/trello/qa/hook" && (request.method === "POST" || request.method === "DELETE")){
      if(!trelloReady(env)) return json({ error:"trello not configured" }, 400);
      try{
        const idModel = await qaRealBoardId(env);
        const hooks = await trelloFetch(env, `/tokens/${encodeURIComponent(env.TRELLO_TOKEN)}/webhooks`);
        const mine = (hooks||[]).filter(h => h && h.callbackURL === cb && h.idModel === idModel);
        if(request.method === "DELETE"){ for(const h of mine) await trelloFetch(env, `/webhooks/${h.id}`, { method:"DELETE" }); return json({ ok:true, removed:mine.length }); }
        if(mine.some(h => h.active !== false)) return json({ ok:true, already:true });
        for(const h of mine) await trelloFetch(env, `/webhooks/${h.id}`, { method:"DELETE" });   // 꺼진 것은 지우고 새로 건다
        const made = await trelloFetch(env, `/webhooks/`, { method:"POST", headers:{ "content-type":"application/json" },
          body: JSON.stringify({ description:"마일스톤 보드 · QA Closed 알림", callbackURL: cb, idModel }) });
        return json({ ok:true, id: made && made.id, idModel });
      }catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    }
    if(p === "/api/trello/hook" && request.method === "DELETE"){
      try{
        const hooks = await trelloFetch(env, `/tokens/${encodeURIComponent(env.TRELLO_TOKEN)}/webhooks`);
        const cineId = await cineRealBoardId(env);             // 시네마 웹훅은 남긴다(아래 /api/trello/cine/hook 으로 따로 관리)
        const qaId = await qaRealBoardId(env);                 // QA Closed 알림 웹훅도 남긴다
        for(const h of (hooks||[])) if(h && h.callbackURL === cb && h.idModel !== cineId && h.idModel !== qaId) await trelloFetch(env, `/webhooks/${h.id}`, { method:"DELETE" });
        return json({ ok:true });
      }catch(e){ return json({ error:String(e && e.message || e) }, 502); }
    }
    return json({ error:"not found" }, 404);
  }

  // 접속자(presence): 하트비트 + 현재 접속자
  if(p === "/api/presence" && request.method === "POST"){
    await env.DB.prepare("INSERT INTO users (email,name,last_seen) VALUES (?,?,datetime('now')) ON CONFLICT(email) DO UPDATE SET last_seen=datetime('now'), name=excluded.name").bind(user.email, user.name||"").run();
    return json({ ok:true });
  }
  if(p === "/api/presence" && request.method === "GET"){
    const { results } = await env.DB.prepare("SELECT email,name FROM users WHERE last_seen > datetime('now','-180 seconds') ORDER BY name").all();
    return json({ users: results || [], count: (results||[]).length });
  }

  // 히스토리 / 롤백
  if(p === "/api/history" && request.method === "GET"){
    if(!isAdmin(await effectiveRole(env, user.email))) return json({ error:"forbidden", reason:"admin-only" }, 403);   // 히스토리 열람: 부관리자 이상
    const { results } = await env.DB.prepare("SELECT id,version,saved_by,saved_at FROM history ORDER BY id DESC LIMIT 30").all();
    return json({ items: results || [] });
  }
  if(p === "/api/restore" && request.method === "POST"){
    if(!isMaster(await effectiveRole(env, user.email))) return json({ error:"forbidden", reason:"master-only" }, 403);   // 되돌리기는 **마스터 전용**(보드 전체가 과거로 돌아간다)
    const b = await request.json();
    const snap = await env.DB.prepare("SELECT data FROM history WHERE id=?").bind(b.id).first();
    if(!snap) return json({ error:"snapshot not found" }, 404);
    const cur = await env.DB.prepare("SELECT data,version FROM app_state WHERE id='main'").first();
    if(cur){ await env.DB.prepare("INSERT INTO history (data,version,saved_by,saved_at) VALUES (?,?,?,datetime('now'))").bind(cur.data, cur.version, user.email+" (되돌리기 직전)").run(); }
    await env.DB.prepare("UPDATE app_state SET data=?, version=version+1, updated_at=datetime('now'), updated_by=? WHERE id='main'").bind(snap.data, user.email).run();
    const row = await env.DB.prepare("SELECT version FROM app_state WHERE id='main'").first();
    await env.DB.prepare("DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY id DESC LIMIT 50)").run();
    return json({ ok:true, version: row ? row.version : 1 });
  }

  return json({ error:"not found" }, 404);
}

export default {
  async fetch(request, env, ctx){
    const url = new URL(request.url);
    if(url.pathname.startsWith("/api/")) return withDb(env, () => handleApi(request, env, url, ctx));
    // index.html 문서에 현재 빌드 번호 주입(클라이언트 APP_VERSION 자동 설정)
    if(url.pathname === "/" || url.pathname === "/index.html"){
      const res = await env.ASSETS.fetch(request);
      const ct = res.headers.get("content-type") || "";
      if(res.ok && ct.includes("text/html")){
        const html = (await res.text()).replaceAll("__APP_BUILD__", String(APP_BUILD));
        const h = new Headers(res.headers); h.set("cache-control", "no-cache, must-revalidate");
        return new Response(html, { status: res.status, headers: h });
      }
      return res;
    }
    // 기획 1 Lab 마을(읽기 전용) — 보드와 같은 로그인·데이터. 빌드 번호를 같은 방식으로 주입한다.
    // Pages 정적 자산은 /village.html → /village 로 리다이렉트하므로 /village 로 받아 온다.
    if(url.pathname === "/village" || url.pathname === "/village/" || url.pathname === "/village.html"){
      const res = await env.ASSETS.fetch(new Request(new URL("/village", url).toString(), request));
      const ct = res.headers.get("content-type") || "";
      if(res.ok && ct.includes("text/html")){
        const html = (await res.text()).replaceAll("__APP_BUILD__", String(APP_BUILD));
        const h = new Headers(res.headers); h.set("cache-control", "no-cache, must-revalidate");
        return new Response(html, { status: res.status, headers: h });
      }
      return res;
    }
    /* 🐾 펫 연결 승인 페이지 — 펫 앱이 기본 브라우저로 연다(이미 보드에 로그인된 브라우저). 파일 없이 여기서 바로 그린다. */
    if(url.pathname === "/pet-link"){
      /* [stated] 2026-12-16 "계정 연동 화면은 빅게임 스튜디오의 이메일만 접속되어야 합니다. 현재 마일스톤웹뷰와 같은 로그인 방식"
         → 보드 입장 화면과 같은 Google 로그인(회사 도메인 hd + 서버 /api/auth/google 의 도메인 검사)을 이 페이지에서 바로 띄운다.
         로그인돼 있어도 「연결」은 한 번 눌러야 한다 — 남이 보낸 링크로 내 계정이 남의 펫에 묶이지 않게. */
      const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>BR 펫 연결</title>
<link rel="icon" href="/favicon.png">
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;color:#e7eaf0;font-family:'Pretendard','Malgun Gothic',sans-serif;background:#08090e url('/bg.jpg') center/cover no-repeat">
<div style="position:fixed;inset:0;background:linear-gradient(100deg,rgba(8,9,14,.94),rgba(8,9,14,.6))"></div>
<div style="position:relative;width:min(400px,calc(100% - 40px));background:rgba(14,16,24,.88);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:28px 28px 24px;line-height:1.7;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.6)">
<div style="width:72px;height:72px;margin:0 auto 8px;background:url('/icon.png') center/contain no-repeat"></div>
<div style="font-size:11px;font-weight:800;letter-spacing:3px;color:#cdd3ff">BR DESKTOP PET</div>
<h2 style="margin:4px 0 14px;font-size:22px">🐾 펫 계정 연결</h2><div id="m">확인 중…</div></div>
<script>
const c=new URLSearchParams(location.search).get("c")||"",m=document.getElementById("m"),E=s=>String(s).replace(/[&<>"]/g,x=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[x]));
let DOM="";
function confirmUi(u){
 m.innerHTML="<b style='font-size:16px'>"+E(u.name||u.email)+"</b><br><span style='color:#a5b4fc'>"+E(u.email)+"</span><br><span style='font-size:12px;color:#aab'>이 계정으로 펫을 연결합니다 · 펫은 마을을 <b>읽기만</b> 합니다 · 90일 유지<br>⚠ 펫 창에서 직접 「계정 연결」을 누른 경우에만 연결하세요</span><br><br><button id=b style='font-size:15px;padding:9px 26px;background:#fde047;color:#111;border:0;border-radius:6px;cursor:pointer;font-weight:800'>연결</button>"
  +"<div style='margin-top:10px'><a href='#' id=sw style='font-size:12px;color:#8b93b0'>다른 계정으로 로그인</a></div>";
 document.getElementById("b").onclick=()=>fetch("/api/pet/link",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({code:c})}).then(async r=>{const j=await r.json().catch(()=>({}));m.innerHTML=r.ok?"✅ 연결했습니다.<br>펫 창이 몇 초 안에 내 캐릭터를 불러옵니다.<br><span style='font-size:12px;color:#aab'>이 창은 닫아도 됩니다.</span>":"연결하지 못했습니다 — "+E(j.error||r.status);});
 document.getElementById("sw").onclick=e=>{e.preventDefault();fetch("/api/logout",{method:"POST",credentials:"same-origin"}).finally(loginUi);};
}
function loginUi(msg){
 m.innerHTML=(msg?"<div style='color:#fca5a5;font-size:13px'>"+E(msg)+"</div>":"")+"<div style='font-size:13px;color:#cdd3e0;margin-bottom:14px'>마일스톤 보드와 같은 회사 Google 계정으로 로그인하세요"+(DOM?"<br><b>@"+E(DOM)+"</b> 계정만 연결할 수 있습니다":"")+"</div><div id=g style='display:flex;justify-content:center;min-height:44px'></div>";
 fetch("/api/config").then(r=>r.json()).then(cfg=>{DOM=cfg.companyDomain||DOM;const s=document.createElement("script");s.src="https://accounts.google.com/gsi/client";s.async=true;s.onload=()=>{
  google.accounts.id.initialize({client_id:cfg.googleClientId,hd:cfg.companyDomain||undefined,auto_select:false,callback:async resp=>{
   m.innerHTML="로그인 중…";
   const r=await fetch("/api/auth/google",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({credential:resp.credential})});
   const j=await r.json().catch(()=>({}));
   if(r.ok) confirmUi(j.user||{}); else loginUi(/domain/.test(j.detail||"")?"회사 계정"+(DOM?"(@"+DOM+")":"")+"만 로그인할 수 있습니다.":"로그인하지 못했습니다 — "+(j.detail||r.status));
  }});
  google.accounts.id.renderButton(document.getElementById("g"),{theme:"filled_black",size:"large",shape:"pill",text:"signin_with",locale:"ko"});
 };document.head.appendChild(s);}).catch(()=>{m.textContent="설정을 불러오지 못했습니다. 새로고침해 주세요.";});
}
if(!/^[0-9a-f]{32}$/.test(c)) m.textContent="연결 코드가 올바르지 않습니다. 펫 창에서 다시 「계정 연결」을 눌러 주세요.";
else fetch("/api/me",{credentials:"same-origin"}).then(r=>r.ok?r.json():Promise.reject(r.status)).then(j=>confirmUi(j.user||{})).catch(()=>loginUi());
</script>`;
      return new Response(html, { headers:{ "content-type":"text/html; charset=utf-8", "cache-control":"no-store" } });
    }
    // SVN 커밋 제한 해제 요청 페이지(2026-12-18) — /sim 과 같은 방식
    if(url.pathname === "/svn" || url.pathname === "/svn/" || url.pathname === "/svn.html"){
      const res = await env.ASSETS.fetch(new Request(new URL("/svn", url).toString(), request));
      const ct = res.headers.get("content-type") || "";
      if(res.ok && ct.includes("text/html")){
        const html = (await res.text()).replaceAll("__APP_BUILD__", String(APP_BUILD));
        const h = new Headers(res.headers); h.set("cache-control", "no-cache, must-revalidate");
        return new Response(html, { status: res.status, headers: h });
      }
      return res;
    }
    // 시뮬레이션 요청 페이지(2026-12-15) — /village 와 같은 방식(Pages 가 /sim.html → /sim 으로 리다이렉트)
    if(url.pathname === "/sim" || url.pathname === "/sim/" || url.pathname === "/sim.html"){
      const res = await env.ASSETS.fetch(new Request(new URL("/sim", url).toString(), request));
      const ct = res.headers.get("content-type") || "";
      if(res.ok && ct.includes("text/html")){
        const html = (await res.text()).replaceAll("__APP_BUILD__", String(APP_BUILD));
        const h = new Headers(res.headers); h.set("cache-control", "no-cache, must-revalidate");
        return new Response(html, { status: res.status, headers: h });
      }
      return res;
    }
    /* 마을 규칙 파일·설정 파일 — 주소에 ?v=<빌드> 가 붙어 오면 1년 캐시(immutable) (2026-12-16)
       무료 한도: 같은 빌드 동안 브라우저가 다시 묻지 않으므로 **사람당 빌드마다 1번**만 워커를 거친다. */
    if((url.pathname === "/village-rules.js" || url.pathname === "/village.json") && url.searchParams.has("v")){
      const res = await env.ASSETS.fetch(request);
      if(res.ok){ const h = new Headers(res.headers); h.set("cache-control", "public, max-age=31536000, immutable"); return new Response(res.body, { status:res.status, headers:h }); }
      return res;
    }
    /* ⚠ 없는 주소의 무한 루프 막기 (2026-12-18) — [stated] "계속 접속하면 돌아오고 무한 루프에 빠져있어"
       Pages 는 없는 주소(예: 아직 배포 안 된 /svn, 오타 주소)에 **index.html 을 그대로** 돌려준다(SPA 폴백).
       그 HTML 은 __APP_BUILD__ 가 치환되지 않아 APP_VERSION=0 → /api/state 426 → 「새 버전」 안내 →
       같은 주소로 다시 로드 → 또 0 … 이 끝없이 돈다. 정적 HTML 응답이면 여기서도 빌드 번호를 넣는다. */
    const res = await env.ASSETS.fetch(request); // 정적 파일(index.html, cloud.js 등)
    const ct0 = res.headers.get("content-type") || "";
    if(res.ok && ct0.includes("text/html")){
      const html = (await res.text()).replaceAll("__APP_BUILD__", String(APP_BUILD));
      const h = new Headers(res.headers); h.set("cache-control", "no-cache, must-revalidate");
      return new Response(html, { status: res.status, headers: h });
    }
    return res;
  }
};
