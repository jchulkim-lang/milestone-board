/* =====================================================================
 *  cloud.js — 클라우드 배포 시에만 동작 (index.html이 http/https에서 로드)
 *  - 로그인 / 공유 동기화 / 접속자 표시
 *  - 권한: 읽기는 모두, 쓰기는 editor·admin만. 뷰어는 '편집 권한 요청', 관리자는 승인 패널.
 *  로컬 파일(file://)에서는 index.html이 이 파일을 로드하지 않습니다(= 모두 편집 가능).
 * ===================================================================== */
(function(){
  let ROLE = "viewer", ACCESS_ME = "viewer";
  let ME = null;            // /api/me 가 돌려준 사용자 — Task 메모 작성자 표기에 쓴다
  let ACCESS_USERS = [], accessQuery = "", viewersOpen = false;
  const esc = s => (s||"").replace(/[&<>"]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  /* 권한 4단계 — master(마스터 관리자) / admin(부관리자) / editor / viewer. 서버 effectiveRole 과 같은 뜻. */
  const isMasterRole  = () => ROLE==="master";
  const isAdminRole   = () => ROLE==="admin" || ROLE==="master";
  const isManagerRole = () => ROLE==="manager" || isAdminRole();   // 담당자·일정을 고칠 수 있는 등급
  const canEdit = () => ROLE==="editor" || isManagerRole();
  /* 저장 실패를 조용히 삼키지 않는다 (2026-10-12). 예전엔 403/5xx 가 와도 dirty=false 로 끝나서,
     화면에는 Task 가 보이는데 서버에는 없고 새로고침하면 사라졌다 → "생성이 안 된다"로 제보됨.
     index.html 의 flashNote 를 쓰되, 로딩 순서에 기대지 않도록 존재 확인 후 호출한다. */
  const note = m => { try{ if(typeof flashNote==="function") flashNote(m); else console.warn(m); }catch(_){ } };

  async function getMe(){
    try{ const r = await fetch("/api/me", { credentials:"same-origin" }); if(r.ok){ const j = await r.json(); return j.user; } }catch(_){}
    return null;
  }

  /* ===== 입장 화면 (2026-11-13, build 2026111301) ==============================
     사용자 요청: "입장 페이지 이쁘게 변경해줘 / 위 이미지를 배경으로 해줘" → 키 아트를 깔았다.
     시안 가안 채택 — **좌측 패널**. 왼쪽에서 오른쪽으로 어두워지다 풀려서
     그림의 핵심(둘로 갈린 얼굴·붉은 반쪽)을 하나도 안 가린다.
     ⚠ 배경은 **로그인 화면에서만** 쓴다. 보드 안쪽에 깔면 간트 막대와 숫자를 읽을 때 눈이 피로하다.
     ⚠ 이미지는 deploy/ 의 정적 파일(bg.jpg 209KB / 좁은 화면용 bg-sm.jpg 91KB)이라
       Workers 요청에 안 잡히고 한 번 받으면 캐시된다. 무료 한도 영향 없음.
     ⚠ 구글 버튼은 theme:"outline"(흰 버튼) — 어두운 아트 위에서 filled_blue 는 묻힌다. */
  function showLogin(cfg){
    document.body.insertAdjacentHTML("beforeend",
      `<style>
        #loginOverlay{position:fixed;inset:0;z-index:99999;overflow:hidden;
          font-family:'Pretendard',-apple-system,BlinkMacSystemFont,'Segoe UI','Malgun Gothic',sans-serif;
          color:#e7eaf0;background:#08090e;}
        #loginOverlay .lo-art{position:absolute;inset:0;background:#08090e url("/bg.jpg") center/cover no-repeat;}
        #loginOverlay .lo-scrim{position:absolute;inset:0;background:linear-gradient(100deg,
          rgba(8,9,14,.96) 0%, rgba(8,9,14,.90) 26%, rgba(8,9,14,.55) 44%,
          rgba(8,9,14,.12) 62%, rgba(8,9,14,.35) 100%);}
        #loginOverlay .lo-box{position:absolute;left:clamp(24px,6vw,76px);top:50%;transform:translateY(-50%);
          width:min(420px,calc(100% - 48px));display:flex;flex-direction:column;}
        /* 로고 = SD 캐릭터. 간트 막대에서 교체(2026-11-13) — 홈 화면 아이콘과 같은 그림을 쓴다 */
        /* ⚠ 아이콘이 투명 PNG 라 둥근 사각 틀과 안쪽 흰 링을 두면 **빈 상자**가 보인다(2026-11-16).
           틀 없이 캐릭터만 띄우고 drop-shadow 로 어두운 아트 위에서 떨어뜨린다.
           ⚠ ?v= 는 캐시 때문에 필요하다 — cloud.js 는 서버가 __APP_BUILD__ 를 주입하지 않으므로 APP_VERSION 을 쓴다. */
        #loginOverlay .lo-logo{width:84px;height:84px;margin-bottom:18px;
          background:url("/icon.png?v=${window.APP_VERSION||0}") center/contain no-repeat;
          filter:drop-shadow(0 10px 22px rgba(0,0,0,.75)) drop-shadow(0 0 10px rgba(0,0,0,.5));}
        #loginOverlay .lo-kick{font-size:11px;font-weight:800;letter-spacing:3.4px;color:#cdd3ff;
          text-shadow:0 2px 10px rgba(0,0,0,.85);margin-bottom:10px;}
        #loginOverlay .lo-ttl{font-size:clamp(23px,3.2vw,30px);font-weight:800;letter-spacing:-.8px;
          text-shadow:0 3px 18px rgba(0,0,0,.9);}
        #loginOverlay .lo-sub{font-size:13px;color:#cdd3e0;margin-top:10px;margin-bottom:26px;
          text-shadow:0 2px 10px rgba(0,0,0,.9);}
        #loginOverlay #gbtn{min-height:44px;}
        #loginOverlay .lo-foot{margin-top:24px;font-size:11px;color:#9aa3b5;line-height:1.9;
          text-shadow:0 2px 8px rgba(0,0,0,.9);}
        #loginOverlay .lo-foot b{color:#cdd3e0;font-weight:600;}
        #loginOverlay .lo-err{color:#ff8a8a;font-size:12px;max-width:360px;margin-top:14px;line-height:1.6;}
        /* 좁은 화면 — 가벼운 이미지로 바꾸고 가운데 정렬 */
        @media (max-width:900px){
          #loginOverlay .lo-art{background-image:url("/bg-sm.jpg");}
          #loginOverlay .lo-scrim{background:linear-gradient(180deg,
            rgba(8,9,14,.55) 0%, rgba(8,9,14,.25) 28%, rgba(8,9,14,.82) 62%, rgba(8,9,14,.97) 100%);}
          #loginOverlay .lo-box{left:0;right:0;top:auto;bottom:clamp(28px,8vh,64px);transform:none;
            width:auto;padding:0 24px;align-items:center;text-align:center;}
          #loginOverlay .lo-logo{align-items:center;}
        }
        @media (prefers-reduced-motion:no-preference){
          #loginOverlay .lo-box{animation:loUp .5s cubic-bezier(.2,.7,.3,1) both;}
          @keyframes loUp{from{opacity:0;transform:translateY(calc(-50% + 14px))}to{opacity:1}}
          @media (max-width:900px){ @keyframes loUp{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}} }
        }
      </style>
      <div id="loginOverlay">
        <div class="lo-art"></div>
        <div class="lo-scrim"></div>
        <div class="lo-box">
          <div class="lo-logo" role="img" aria-label="LIMIT ZERO BREAKERS"></div>
          <div class="lo-kick">LIMIT ZERO BREAKERS</div>
          <div class="lo-ttl">마일스톤 관리</div>
          <div class="lo-sub">부서별 일정과 담당자를 한눈에</div>
          <div id="gbtn"></div>
          <div class="lo-foot">회사 구글 계정으로만 들어올 수 있습니다<br>
            <b>처음 로그인하면 열람 권한으로 시작하고, 편집은 승인 후 열립니다</b></div>
          <div id="loginErr" class="lo-err"></div>
        </div>
      </div>`);
    /* ══ 팝업이 아니라 **리디렉션** (2026-12-18, build 2026121809) ═══════════════════════════
       [stated] "마일스톤 웹뷰 로그인할 때 팝업이 뜨니깐 팝업이 가려져서 못 찾는 사람이 있다" · [stated] "pc 입니당"
       ux_mode 를 안 주면 구글 기본값이 **팝업**이라 별도 창이 다른 창 뒤로 숨는다(멀티 모니터면 더).
       리디렉션은 같은 창이 구글에 갔다 오므로 숨을 창 자체가 없다.
       ⚠ `?login=popup` 이면 예전 팝업으로 돌아간다 — 재배포 없이 그 자리에서 되돌릴 수 있는 비상구.
       ⚠ login_uri 는 구글 콘솔 「승인된 리디렉션 URI」와 **글자 하나까지 같아야** 한다(2026-12-18 등록 확인).
       ⚠ 리디렉션이면 아래 callback 은 **안 돈다** — 서버가 /api/auth/google/redirect 에서 다 끝내고
         `?a=1` 을 달아 돌려보낸다. 그 표식 처리는 이 파일 맨 아래 진입부에 있다. */
    const popupMode = /(?:^|[?&])login=popup(?:&|$)/.test(location.search);
    const loginUri  = location.origin + "/api/auth/google/redirect";
    /* 리디렉션으로 돌아왔는데 실패했으면 입장 화면에 그대로 보여 준다(팝업 때는 콜백에서만 보였다) */
    try{
      const q = new URLSearchParams(location.search), er = q.get("login_err");
      if(er){ const msg = { missing:"구글이 자격 증명을 보내지 않았습니다", csrf:"보안 토큰이 맞지 않습니다",
                            auth:"로그인 실패" }[er] || ("로그인 실패: " + er);
        document.getElementById("loginErr").textContent = msg + (q.get("login_msg") ? " — " + q.get("login_msg") : "");
        const u = new URL(location.href); u.searchParams.delete("login_err"); u.searchParams.delete("login_msg");
        history.replaceState(null, "", u.toString()); }
    }catch(_){}
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client"; s.async = true;
    s.onload = () => {
      google.accounts.id.initialize({
        client_id: cfg.googleClientId, hd: cfg.companyDomain || undefined,
        ...(popupMode ? {} : { ux_mode:"redirect", login_uri: loginUri }),
        callback: async (resp) => {
          try{
            const r = await fetch("/api/auth/google", { method:"POST", credentials:"same-origin",
              headers:{ "content-type":"application/json" }, body: JSON.stringify({ credential: resp.credential }) });
            if(r.ok){ try{ sessionStorage.setItem("ms_authed_tab","1"); }catch(_){}  try{ const u=new URL(location.href); u.searchParams.set("v", String(Date.now())); location.replace(u.toString()); }catch(_){ location.reload(); } }
            else { const e = await r.json(); document.getElementById("loginErr").textContent = "로그인 실패: " + (e.detail || e.error || ""); }
          }catch(_){ document.getElementById("loginErr").textContent = "네트워크 오류"; }
        }
      });
      google.accounts.id.renderButton(document.getElementById("gbtn"),
        { theme:"outline", size:"large", text:"signin_with", shape:"rectangular", width:300,
          ...(popupMode ? {} : { ux_mode:"redirect" }) });
    };
    s.onerror = () => { document.getElementById("loginErr").textContent =
      "구글 로그인 스크립트를 불러오지 못했습니다. 네트워크(방화벽)를 확인해 주세요."; };
    document.head.appendChild(s);
  }

  function setStatus(text, names){
    const el = document.getElementById("syncStatus"); if(!el) return;
    el.classList.add("live");
    const span = el.querySelector("span"); if(span) span.textContent = text;
    if(names) el.title = "접속 중: " + (names.join(", ") || "-");
  }

  const APPVER = () => String((typeof APP_VERSION!=="undefined" && APP_VERSION) || (window.APP_VERSION||0));
  let _blocked = false;
  /* ===== 전면 안내판 (새 버전 / 세션 만료) — 2026-11-16, build 2026111605 ==================
     [stated] 사용자: "버전이 상승하거나 git을 통해 재배포될 때 「새로 고침」 팝업을 노출하고 있잖아.
                       **그 배경을 입장 화면 위에서 노출**하고 싶어."
     → 밋밋한 `rgba(8,11,20,.96)` 단색을 걷어내고 **입장 화면과 똑같은 키 아트 + 스크림**을 깐다.
     ⚠ `bg.jpg` 는 입장 화면에서 이미 받아 둔 정적 파일이라 **추가 요청이 사실상 0건**이다(캐시 적중).
       못 받아도 밑에 깔린 `#08090e` 가 그대로 보이므로 안내문은 항상 읽힌다.
     ⚠ 좁은 화면은 입장 화면과 같은 기준(900px)으로 `bg-sm.jpg` 를 쓴다. */
  function blockBoard(id, title, body, btnText, onClick){
    const small = Math.min(innerWidth, innerHeight) <= 900;
    const art = (small ? "/bg-sm.jpg" : "/bg.jpg") + "?v=" + (window.APP_VERSION||0);
    const o = document.createElement("div"); o.id = id;
    o.style.cssText = "position:fixed;inset:0;z-index:2147483647;overflow:hidden;color:#fff;"+
      "font-family:'Pretendard',-apple-system,BlinkMacSystemFont,'Segoe UI','Malgun Gothic',sans-serif;background:#08090e";
    o.innerHTML =
      '<div style="position:absolute;inset:0;background:#08090e url(\''+art+'\') center/cover no-repeat"></div>'+
      '<div style="position:absolute;inset:0;background:linear-gradient(100deg,'+
        'rgba(8,9,14,.96) 0%, rgba(8,9,14,.90) 26%, rgba(8,9,14,.62) 46%,'+
        'rgba(8,9,14,.30) 64%, rgba(8,9,14,.50) 100%)"></div>'+
      '<div data-bb-box style="position:absolute;left:clamp(24px,6vw,76px);top:50%;transform:translateY(-50%);'+
        'width:min(430px,calc(100% - 48px));display:flex;flex-direction:column;align-items:flex-start;text-align:left">'+
        '<div style="width:84px;height:84px;margin-bottom:18px;background:url(\'/icon.png?v='+(window.APP_VERSION||0)+'\') center/contain no-repeat;'+
          'filter:drop-shadow(0 10px 22px rgba(0,0,0,.75)) drop-shadow(0 0 10px rgba(0,0,0,.5))"></div>'+
        '<div style="font-size:11px;font-weight:800;letter-spacing:3.4px;color:#cdd3ff;text-shadow:0 2px 10px rgba(0,0,0,.85);margin-bottom:10px">LIMIT ZERO BREAKERS</div>'+
        '<div style="font-size:clamp(21px,2.9vw,27px);font-weight:800;letter-spacing:-.6px;text-shadow:0 3px 18px rgba(0,0,0,.9)">'+title+'</div>'+
        '<div style="font-size:13.5px;color:#cdd3e0;line-height:1.8;margin-top:12px;text-shadow:0 2px 10px rgba(0,0,0,.9)">'+body+'</div>'+
      '</div>';
    const b = document.createElement("button"); b.textContent = btnText;
    b.style.cssText = "margin-top:22px;background:#2563eb;color:#fff;border:0;border-radius:10px;padding:11px 20px;"+
      "font-weight:800;font-size:14px;cursor:pointer;box-shadow:0 8px 22px rgba(0,0,0,.5)";
    b.onclick = onClick;
    o.querySelector("[data-bb-box]").appendChild(b);
    document.body.appendChild(o);
    return o;
  }
  function reloadFresh(){ try{ const u=new URL(location.href); u.searchParams.set("v", String(Date.now())); location.replace(u.toString()); }catch(_){ location.reload(); } }
  /* ⚠ 새로고침 전에 **저장 대기분을 반드시 비운다** (2026-12-02, build 2026120215).
     그전에는 4초 타이머가 저장 완료를 안 기다려서, 0.8초 디바운스에 걸려 있던 변경이 그대로 날아갔다.
     사용자 지적: "작업 중인 데이터가 소실될 수 있습니다." */
  /* ⚠⚠ 2026-12-14 수정: 여기서 `dirty`·`doPush` 는 **보이지 않는다**. 둘 다 setupSync() 안의 지역이라
       `typeof dirty` 가 늘 "undefined" 였다 → 조건이 거짓이라 **저장을 비우지 않고**, 그 바로 위
       `clearTimeout(remote._t)` 로 **예약된 저장을 취소만** 하고 새로고침했다(= 대기 중 변경 유실).
       이제 setupSync 가 `remote.flush()` 를 열어 두고 그것을 부른다. */
  async function flushPending(){
    try{ if(typeof remote.flush === "function") await remote.flush(); }
    catch(_){}
  }
  async function flushThenReload(){ await flushPending(); reloadFresh(); }
  /* 강제 재로그인 — 꼭 새 코드를 받아야 하는 경우 (2026-12-14, build 2026121404)
     [stated] "1. 새로고침을 선택적으로 할 수 있을 때 배너 버튼 / 2. 꼭 새로고침을 해야할 경우, 강제 재 로그인"
     탭 인증 표식(ms_authed_tab)만 지우면 다음 로드에서 cloud.js 가 입장 화면을 띄운다.
     서버 세션은 그대로라 로그인 버튼 한 번이면 끝난다(계정을 다시 고를 필요 없음). */
  async function flushThenRelogin(skipFlush){
    /* ⚠ 426(구버전 차단)에서는 서버가 /api/state 의 **GET·PUT 을 모두** 막는다(_worker.js 1211행).
         그 상황에서 저장을 시도해 봐야 또 426 을 맞고 끝난다 — 애초에 "구버전의 쓰기를 막아
         데이터 손상을 원천 봉쇄"하는 것이 그 차단의 목적이다. 그래서 그 경로만 플러시를 건너뛴다. */
    if(skipFlush !== true) await flushPending();
    try{ sessionStorage.removeItem("ms_authed_tab"); }catch(_){}
    reloadFresh();
  }
  function blockOldVersion(){
    if(_blocked) return;
    /* ⚠ `_blocked` 를 **여기서 바로** 세운다 (2026-12-14). 종전에는 "저장을 비운 뒤에 세운다"며
         끝내 세우지 않아, 426 이 폴링과 저장 양쪽에서 들어오면 **안내판이 두 장 겹쳤다**(실측).
         구버전은 어차피 서버가 쓰기를 막으므로 지금 멈추는 편이 맞다. */
    _blocked = true;
    try{ remote.active = false; }catch(_){}
    /* 저장 대기분이 남아 있으면 **정직하게** 알린다 — 구버전은 서버가 쓰기를 막으므로 올릴 방법이 없다.
       (종전 문구 "저장 중인 변경을 먼저 올린 뒤" 는 지킬 수 없는 약속이었다.) */
    const pend = (()=>{ try{ return typeof remote.pending==="function" && remote.pending(); }catch(_){ return false; } })();
    blockBoard("oldVersionBlock", "새 버전이 배포되었습니다",
      "구버전에서는 데이터 보호를 위해 접속이 제한됩니다.<br><b>입장 화면</b>으로 이동합니다 — 다시 로그인하면 이어서 쓸 수 있습니다."
      + (pend ? "<br><span style=\"color:#fbbf24\">⚠ 아직 저장되지 않은 변경이 있어 그 부분은 반영되지 않습니다.</span>" : ""),
      "지금 다시 로그인", ()=>flushThenRelogin(true));
    setTimeout(()=>{ flushThenRelogin(true); }, 4000);
  }

  /* ===== 새 버전 안내(선택) — 2026-12-02, build 2026120215 =====================================
     [stated] "새로고침을 해야한다고 유저들에게 알려주고 유저에게 선택권을 주었으면 합니다."
     서버가 응답에 실어 준 `build` 가 내 버전보다 크면(= 호환은 깨지지 않은 기능 추가) 여기로 온다.
     차단하지 않고 상단 배너만 띄운다. 계속 작업할 수 있다.
     ⚠ 다만 무한정 두면 구버전이 남으므로, **안전한 순간**에 조용히 적용한다:
        저장 대기 없음 + 입력 포커스 없음 + 열린 모달 없음 + 배너 뜬 지 5분 경과. */
  let _newBuild = 0, _newBuildAt = 0, _newBuildTimer = 0;
  function showNewBuild(b){
    if(_blocked || _newBuild >= b) return;
    _newBuild = b; _newBuildAt = Date.now();
    let bar = document.getElementById("newBuildBar");
    if(!bar){
      bar = document.createElement("div"); bar.id = "newBuildBar";
      bar.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:99998;background:#1f2937;color:#fff;"
        + "font-weight:700;font-size:13px;padding:9px 16px;display:flex;align-items:center;gap:10px;"
        + "box-shadow:0 2px 10px rgba(0,0,0,.25)";
      const msg = document.createElement("span");
      msg.textContent = "새 버전이 배포됐습니다. 지금 작업을 계속해도 되고, 아무 때나 새로고침하면 적용됩니다.";
      const sp = document.createElement("span"); sp.style.cssText = "flex:1";
      const btn = document.createElement("button");
      btn.textContent = "지금 새로고침";
      btn.style.cssText = "background:#fff;color:#1f2937;border:0;border-radius:7px;padding:5px 12px;"
        + "font-weight:800;font-size:12px;cursor:pointer";
      btn.onclick = flushThenReload;
      const later = document.createElement("button");
      later.textContent = "나중에";
      later.style.cssText = "background:transparent;color:#cbd5e1;border:1px solid #4b5563;border-radius:7px;"
        + "padding:5px 10px;font-weight:700;font-size:12px;cursor:pointer";
      later.onclick = ()=>{ bar.remove(); };     /* 배너만 닫는다 — 안전한 순간 자동 적용은 그대로 둔다 */
      bar.appendChild(msg); bar.appendChild(sp); bar.appendChild(btn); bar.appendChild(later);
      document.body.appendChild(bar);
    }
    if(!_newBuildTimer) _newBuildTimer = setInterval(()=>{
      if(_blocked || !_newBuild) return;
      if(Date.now() - _newBuildAt < 5*60*1000) return;              // 5분은 기다려 준다
      if(typeof dirty!=="undefined" && dirty) return;               // 저장 대기 중이면 미룬다
      if(typeof focusedControl==="function" && focusedControl()) return;   // 입력 중이면 미룬다
      if(document.querySelector(".modal-bg.show, .pick.show")) return;     // 창을 열어 뒀으면 미룬다
      clearInterval(_newBuildTimer); _newBuildTimer = 0;
      flushThenReload();
    }, 15000);
  }

  /* 세션이 끊겼을 때 — 예전엔 !r.ok 로 조용히 return 해서 낡은 화면을 계속 보여 줬다.
     이제는 명확히 알리고 폴링을 멈춘다(무한 401 재시도 방지). */
  /* index.html 의 강제 새로고침(forceReloadAt)도 저장을 비우고 가도록 창구를 열어 둔다 */
  try{ window.__msFlushReload = flushThenReload; window.__msFlushRelogin = flushThenRelogin; }catch(_){}
  function blockSessionExpired(){
    if(_blocked) return; _blocked = true;
    try{ remote.active = false; }catch(_){}
    blockBoard("sessionExpiredBlock", "로그인이 만료되었습니다",
      "화면의 내용이 최신이 아닐 수 있습니다.<br>다시 로그인하면 이어서 사용할 수 있습니다.",
      "다시 로그인", ()=>{ try{ sessionStorage.removeItem("ms_authed_tab"); }catch(_){} reloadFresh(); });
  }

  function setupSync(){
    remote.active = true; remote.version = -1; remote._t = null; remote.base = null;   // base = 서버와의 공통 기준
    const clone = (o)=> (typeof _clone==="function") ? _clone(o) : (o==null?o:JSON.parse(JSON.stringify(o)));
    let dirty=false, maxTimer=null; const MAXWAIT=1500;
    const focusedControl=()=>{ const ae=document.activeElement; return !!(ae && (ae.tagName==="SELECT"||ae.tagName==="INPUT"||ae.tagName==="TEXTAREA")); };
    /* ⚠ `__segDrag` = 간트 막대를 끄는 중(2026-12-11). 드래그는 pointerup 에서야 save() 를 부르므로
         그 전까지 dirty 가 false 다 → 폴링이 통과해 render() 가 막대를 다시 그리면 드래그가 끊기고
         바꾼 일정이 저장되지 않은 채 되돌아간다. */
    /* ⚠ `pushing` = 저장(PUT) 왕복이 진행 중 (2026-12-14, build 2026121402).
         [stated] "일정 완료 체크 혹은 담당자 일정 배정을 좀 빠르게 적용시키면 되돌아갑니다."
         저장 왕복이 디바운스(800ms)보다 길면 doPush 가 **겹쳐서 두 개** 돌았고,
         늦게 끝난 쪽이 옛 version/base 를 덮어써 그 사이 변경이 조용히 사라졌다. */
    let pushing = false;
    const busy=()=> dirty || pushing || focusedControl() || !!window.__segDrag;   // 편집 중·저장 중: 백그라운드 갱신 보류
    /* 폴링 1회 = 요청 1회. 접속자 하트비트·목록을 같은 응답에 실어 받는다(예전엔 /api/presence 2개를 따로 호출).
       ?v=<내 버전> 을 보내 서버와 같으면 서버가 본문을 생략(unchanged) → 전송량도 절감. */
    let lastBeat = 0;
    const BEAT_GAP = 60000;                      // 하트비트는 약 1분에 한 번만
    remote.pull = async function(initial){
      if(_blocked) return;
      try{
        const q = new URLSearchParams();
        q.set("p","1");
        if(!initial && this.version >= 0) q.set("v", String(this.version));
        const nowT = Date.now();
        if(initial || nowT - lastBeat > BEAT_GAP){ q.set("beat","1"); lastBeat = nowT; }
        const r = await fetch("/api/state?"+q.toString(), { credentials:"same-origin", headers:{ "X-App-Version": APPVER() } });
        if(r.status===426){ blockOldVersion(); return; }
        if(r.status===401){ blockSessionExpired(); return; }
        if(!r.ok) return;
        const j = await r.json();
        if(j.presence) showPresence(j.presence);
        showLastEdit(j.updatedBy, j.updatedAt);
        /* 기능만 추가된 새 빌드 → 차단 없이 배너만 (unchanged 응답에도 build 가 들어 있다).
           ⚠ 내 버전이 **숫자로 확실할 때만** 비교한다. 로컬(file://)에서는 `__APP_BUILD__` 가
              치환되지 않아 APPVER() 가 숫자가 아니고, 그대로 비교하면 배너가 늘 떠 있게 된다. */
        const _mine = Number(APPVER());
        if(j.build && _mine > 0 && Number(j.build) > _mine) showNewBuild(Number(j.build));
        if(j.unchanged) return;                  // 서버와 버전 동일 — 할 일 없음
        const remoteData = (j.data && j.data.milestones) ? j.data : { milestones:[], tasks:[] };
        if(initial){
          state = remoteData; this.version = j.version; remote.base = clone(remoteData);
          migrate(); buildTimeline(); render(); return;
        }
        if(j.version > this.version){
          if(busy()) return;   // 편집 중이면 이번 갱신은 건너뜀(다음 폴링에서 반영) — 조작 덮어쓰기 방지
          state = (typeof mergeState3==="function") ? mergeState3(remote.base, state, remoteData) : remoteData;   // 3-way 병합
          this.version = j.version; remote.base = clone(remoteData);
          migrate(); buildTimeline(); render();
        }
      }catch(_){}
    };
    const doPush = async () => {
      clearTimeout(remote._t); remote._t=null;
      if(maxTimer){ clearTimeout(maxTimer); maxTimer=null; }
      /* 이미 저장 중이면 **겹쳐 돌리지 않는다**. 밀린 변경은 끝난 뒤(finally)에 이어서 저장된다. */
      if(pushing){ if(dirty) remote.push(); return; }
      if(_blocked){ dirty=false; return; }
      if(!canEdit()){ if(dirty) note("읽기 전용 권한이라 변경 내용이 서버에 저장되지 않습니다. 하단의 ‘편집 권한 요청’을 눌러 주세요."); dirty=false; return; }
      pushing = true;
      try{
        for(let attempt=0; attempt<5; attempt++){
          const r0 = await fetch("/api/state", { credentials:"same-origin", headers:{ "X-App-Version": APPVER() } });   // 저장 직전 서버 최신
          if(r0.status===426){ blockOldVersion(); return; }
          if(r0.status===401){ blockSessionExpired(); return; }
          if(r0.ok){ const j0 = await r0.json(); if(j0 && j0.data){ state = (typeof mergeState3==="function") ? mergeState3(remote.base, state, j0.data) : state; remote.base = clone(j0.data); remote.version = j0.version; } }
          /* ⚠⚠ 보낸 것과 base 가 **같은 스냅샷**이어야 한다 (2026-12-14).
               예전엔 `const merged = state` 로 **살아 있는 참조**를 잡아 두고 저장 성공 뒤
               `remote.base = clone(merged)` 를 했다 → PUT 하는 동안 사용자가 누른 변경까지 base 에 찍혀
               "내가 안 건드렸다"로 판정되어 다음 병합에서 조용히 사라졌다. */
          dirty = false;                      // 지금까지의 변경은 이 스냅샷이 가져간다
          const snap = clone(state);
          const r = await fetch("/api/state", { method:"PUT", credentials:"same-origin",
            headers:{ "content-type":"application/json", "X-App-Version": APPVER() }, body: JSON.stringify({ data: snap, baseVersion: remote.version }) });
          if(r.status===426){ blockOldVersion(); return; }
          if(r.status===401){ blockSessionExpired(); return; }   // 저장분이 조용히 사라지지 않도록 알린다
          if(r.status===403){ note("저장 권한이 없어 서버에 반영되지 않았습니다. 편집 권한을 요청해 주세요."); dirty=false; return; }
          if(r.status===409){   // 충돌: 서버 최신으로 재병합 후 재시도(내 변경·남의 변경 모두 보존)
            let cj=null; try{ cj = await r.json(); }catch(_){}
            if(cj && cj.data){ state = (typeof mergeState3==="function") ? mergeState3(remote.base, state, cj.data) : state; remote.base = clone(cj.data); remote.version = cj.version; }
            dirty = true;                     // 아직 반영 전 — 재시도에서 다시 스냅샷을 뜬다
            continue;
          }
          if(r.ok){ const j = await r.json();
            /* ===== 서버가 권한 때문에 일부를 되돌렸다 (2026-12-11, build 2026121105) =====
               [stated] "저장 혹은 일정 미정을 눌러도 날라갑니다." 의 남은 절반.
               아래 `remote.base = clone(merged)` 가 **서버 실제 저장본과 어긋나는 게** 문제였다.
               다음 폴링 병합이 "내가 안 건드림"으로 판정해 조용히 화면이 되돌아갔고, 안내도 없었다.
               → base 를 믿지 말고 **서버에서 통째로 다시 받는다**(pull(true) 는 initial 경로라 전면 재설정).
                 되돌려진 변경은 어차피 권한이 없어 저장될 수 없는 것들이고, 권한이 있는 다른 변경은
                 이미 서버에 반영돼 있으므로 다시 받으면 그대로 있다. */
            if(Array.isArray(j.reverted) && j.reverted.length){
              note("권한이 없어 반영되지 않았습니다 — " + j.reverted.join(", ") + ". 매니저 이상에게 요청해 주세요.");
              dirty = false; remote.version = -1; remote.base = null;
              try{ await remote.pull(true); }catch(_){}
              return;
            }
            /* state 는 건드리지 않는다 — PUT 하는 동안 들어온 변경을 지우지 않기 위해.
               그 변경은 base(=snap)에 없으므로 다음 병합에서 "내 변경"으로 올바르게 살아남고,
               dirty 가 다시 켜져 있으면 아래 finally 가 이어서 저장한다. */
            remote.version = j.version; remote.base = clone(snap); showLastEdit(j.updatedBy, j.updatedAt); buildTimeline(); if(!focusedControl()) render(); return; }
          dirty=false; note("저장에 실패했습니다 (오류 "+r.status+"). 잠시 후 다시 시도해 주세요."); return;   // 기타 오류
        }
        dirty=false; note("저장이 여러 번 충돌해 이번 변경은 반영되지 않았습니다. 다시 한 번 수정해 주세요.");   // 재시도 소진
      }catch(_){ dirty=false; }
      finally{
        pushing = false;
        if(dirty) remote.push();              // 저장하는 동안 들어온 변경을 이어서 저장
      }
    };
    /* 새로고침·재로그인 직전에 **대기 중인 저장을 끝까지 올린다.** 이 함수만이 dirty·doPush 를 볼 수 있다. */
    remote.pending = ()=> !!dirty;          // 아직 서버에 못 올린 변경이 있나 (차단 안내 문구용)
    remote.flush = async function(){
      try{ if(remote._t){ clearTimeout(remote._t); remote._t=null; } }catch(_){}
      try{ if(maxTimer){ clearTimeout(maxTimer); maxTimer=null; } }catch(_){}
      try{ if(dirty && canEdit()) await doPush(); }catch(_){}
    };
    remote.push = function(){
      if(!canEdit() || _blocked) return;            // 뷰어는 저장 불가(서버도 차단)
      dirty = true;
      if(!maxTimer) maxTimer = setTimeout(doPush, MAXWAIT);   // 연속 편집 중에도 최대 대기시간 안에 반드시 저장
      clearTimeout(this._t);
      this._t = setTimeout(doPush, 800);
    };
    remote.pull(true);
    /* Workers 무료 한도(하루 10만 요청) 대응 — 요청 수를 줄이는 게 핵심.
     *  · 숨긴 탭에서는 아무 호출도 하지 않는다(예전엔 접속자 하트비트가 24시간 계속 돌았다).
     *  · 조작 중에는 8초, 5분간 아무 조작이 없으면 30초 간격으로 완화. 다시 만지면 즉시 8초로 복귀.
     *  · 접속자 표시는 이 폴링 응답에 함께 실려 오므로 별도 요청이 없다. */
    /* 읽기 전용(viewer)은 더 느리게 — 무료 한도 천장을 올린다 (2026-12-15, build 2026121502)
     *  [stated] 「BR 본부의 Jira」가 목표 → 쓰는 사람이 늘면 폴링이 먼저 벽에 부딪힌다.
     *  실측: 요청의 99% 가 이 폴링이다(페이지 로드 3건 · 화면 열기 11건 · 다시 열면 캐시로 0건).
     *  ⚠ **editor 는 느리게 하지 않는다.** editor 는 Task 생성·상태·메모·라벨을 **고치는** 등급이라
     *    남의 변경을 늦게 받으면 덮어쓸 위험이 생긴다. 고치기가 하나도 안 되는 건 viewer 뿐이다. [[roles]]
     *  ⚠ 역할은 /api/me 가 와야 정해진다 → 상수로 굳히지 말고 **매번 계산**한다. */
    const POLL_ACTIVE=8000,  POLL_IDLE=30000;          // 편집하는 사람 (editor 이상)
    const POLL_ACTIVE_RO=20000, POLL_IDLE_RO=60000;    // 읽기 전용 (viewer)
    const IDLE_AFTER=5*60*1000;
    let lastAct=Date.now(), lastPoll=Date.now();
    const touch=()=>{ lastAct=Date.now(); };
    ["pointerdown","keydown","wheel"].forEach(ev=>document.addEventListener(ev, touch, {passive:true}));
    setInterval(() => {
      if(_blocked || document.visibilityState!=="visible") return;
      const now=Date.now();
      const ro  = !canEdit();
      const gap = (now-lastAct > IDLE_AFTER) ? (ro?POLL_IDLE_RO:POLL_IDLE) : (ro?POLL_ACTIVE_RO:POLL_ACTIVE);
      if(now-lastPoll < gap) return;
      lastPoll=now; remote.pull(false);
    }, 2000);
    document.addEventListener("visibilitychange", () => {
      if(_blocked || document.visibilityState!=="visible") return;
      lastAct=Date.now(); lastPoll=Date.now(); remote.pull(false);
    });
    setStatus("☁ 동기화 중");
  }

  /* 마지막으로 누가·언제 바꿨는지 (하단 바 왼쪽).
     서버가 app_state 행에 갖고 있던 updated_by/updated_at 을 그동안 아무 데도 안 썼다. 추가 요청 없음. */
  let _lastEdit={by:"",at:""};
  function relTime(iso){
    const t=Date.parse(String(iso||"").replace(" ","T")+((/[zZ]|[+-]\d\d:?\d\d$/.test(String(iso||"")))?"":"Z"));
    if(!isFinite(t)) return "";
    const s=Math.max(0,Math.round((Date.now()-t)/1000));
    if(s<60) return "방금";
    if(s<3600) return Math.floor(s/60)+"분 전";
    if(s<86400) return Math.floor(s/3600)+"시간 전";
    return Math.floor(s/86400)+"일 전";
  }
  function paintLastEdit(){
    const el=document.getElementById("lastEdit"); if(!el) return;
    if(!_lastEdit.by && !_lastEdit.at){ el.textContent=""; el.title=""; return; }
    const who=(_lastEdit.by||"").split("@")[0];
    const rel=relTime(_lastEdit.at);
    el.textContent=`✎ ${who||"?"}${rel?" · "+rel:""}`;
    el.title=`마지막 수정: ${_lastEdit.by||"?"}${_lastEdit.at?" · "+_lastEdit.at:""}`;
  }
  function showLastEdit(by, at){
    if(by===undefined && at===undefined) return;
    _lastEdit={ by: by||_lastEdit.by, at: at||_lastEdit.at };
    paintLastEdit();
  }
  setInterval(paintLastEdit, 60000);          // "3분 전" 을 계속 맞춰 준다 (네트워크 호출 없음)

  /* 접속자 표시 — /api/state 응답에 함께 실려 온 값을 그리기만 한다(별도 요청 없음) */
  function showPresence(pr){
    const roleTxt = ROLE==="master" ? "마스터 관리자" : (ROLE==="admin" ? "부관리자"
                  : (ROLE==="manager" ? "매니저" : (ROLE==="editor" ? "편집 가능" : "읽기 전용")));
    setStatus(`${roleTxt} · ☁ ${pr.count}명`, (pr.users||[]).map(u=>u.name || u.email));
  }

  let _mineOnce=false;          // 「내 일감」 배지 1회 조회 플래그
  /* ----- 역할별 UI ----- */
  function applyRoleUI(){
    window.APP_ROLE = ROLE;   // index.html 이 읽는 역할값 (마일스톤 설정 읽기전용 판단 등)
    /* Task 메모의 '누가 썼는지'에 쓴다. 로컬 단독 실행이면 null 이라 index.html 이 '나'로 적는다. */
    window.APP_USER = ME ? { name: ME.name || "", email: ME.email || "" } : null;
    document.body.classList.toggle("role-admin", isAdminRole());
    document.body.classList.toggle("role-master", isMasterRole());
    /* 매니저 미만이면 담당자·일정 칸을 잠근다 — index.html 의 asgCanEdit() 와 같은 기준 */
    document.body.classList.toggle("noassign", !isManagerRole());
    if(!canEdit()){ document.body.classList.add("readonly"); injectReadonlyStyle(); injectRequestButton(); }
    /* 부관리자 이상: 권한 관리 · 히스토리 열람 */
    if(isAdminRole()){ injectAccessButton(); injectStatsButton(); }
    else { const hb=document.getElementById("historyBtn"); if(hb) hb.style.display="none"; }
    if(isMasterRole()) injectOrgButton();
    /* 마스터 전용: 트렐로 관리 · 강제 새로고침 (서버도 같이 막는다 — 숨김만으로는 의미가 없다) */
    const fr=document.getElementById("forceReloadBtn"); if(fr) fr.style.display = isMasterRole() ? "" : "none";
    const tb=document.getElementById("trelloBtn");      if(tb) tb.style.display = isMasterRole() ? "" : "none";
    /* 「내 일감」(2026-11-23) — 로그인한 사람에게만. 배지는 **세션에 한 번만** 불러온다
       (applyRoleUI 는 여러 번 불릴 수 있다 — 매번 부르면 요청이 샌다). */
    const mi=document.getElementById("mineBtn");
    if(mi){ mi.style.display = ME ? "" : "none";
      if(ME && !_mineOnce && window.mineRefreshBadge){ _mineOnce=true; try{ window.mineRefreshBadge(); }catch(_){} } }
    /* NC 제출 엑셀 — 사외 제출물이라 매니저 이상만. 서버(/api/trello/batch)도 같은 기준으로 막는다 */
    const nx=document.getElementById("ncxBtn");         if(nx) nx.style.display = isManagerRole() ? "" : "none";
    // 마일스톤 설정(#msBtn)은 전원 열람 가능 — 편집 컨트롤만 index.html 쪽에서 관리자에게만 열어 준다
  }
  function injectReadonlyStyle(){
    if(document.getElementById("ro-style")) return;
    const s = document.createElement("style"); s.id = "ro-style";
    s.textContent =
      `body.readonly #addTaskBtn,body.readonly #importBtn,body.readonly #titleEditBtn,body.readonly #historyBtn,body.readonly #notifyBtn,body.readonly #noticeBtn{display:none!important;}
       body.readonly .kf-chip,body.readonly .kf-col,body.readonly .st-sel,body.readonly .prio-sel,body.readonly .vol-wrap,body.readonly .mx,body.readonly .done-chip,body.readonly .task-del,body.readonly .drag-handle,body.readonly .meta-row,body.readonly .legend-edit,body.readonly .grp.clickable{pointer-events:none!important;opacity:.5;}
       /* ⚠ 2026-12-09: .kf-chip 은 **킥오프 선택 팝업**의 칩이고 행의 킥오프는 .kf-col 이다 —
          클래스가 바뀐 뒤에도 이 줄이 안 따라와서 읽기 전용인데 킥오프·우선순위·담당자 칸이 눌렸다.
          화면만 바뀌고 저장은 안 돼(서버 403) 새로고침에 사라지는 「조용한 실패」였다.
          행에 새 입력 컨트롤을 붙이면 **여기에도 반드시 추가할 것.** */
       body.readonly .bar{pointer-events:none!important;}`;
    document.head.appendChild(s);
  }
  function placeBtn(b){ const tools=document.getElementById("footTools"); if(tools){ b.style.marginLeft="0"; tools.appendChild(b); return; } const sync=document.getElementById("syncStatus"); if(sync&&sync.parentNode){ sync.parentNode.insertBefore(b, sync.nextSibling); } else document.querySelector(".topbar").appendChild(b); }
  function injectRequestButton(){
    if(document.getElementById("requestEditBtn")) return;
    const b = document.createElement("button"); b.id="requestEditBtn"; b.className="btn ghost sm"; b.style.marginLeft="6px"; b.textContent="✋ 편집 권한 요청";
    b.onclick = async () => {
      b.disabled=true; b.textContent="요청 중…";
      try{ const r=await fetch("/api/request-edit",{method:"POST",credentials:"same-origin"}); b.textContent = r.ok ? "승인 대기 중" : "요청 실패"; if(!r.ok) b.disabled=false; }
      catch(_){ b.textContent="요청 실패"; b.disabled=false; }
    };
    placeBtn(b);
  }
  function injectAccessButton(){
    if(document.getElementById("accessBtn")) return;
    const b = document.createElement("button"); b.id="accessBtn"; b.className="btn ghost sm"; b.style.marginLeft="6px"; b.textContent="👥 권한 관리";
    b.onclick = openAccess; placeBtn(b);
  }
  function injectStatsButton(){
    if(document.getElementById("statsBtn")) return;
    const b = document.createElement("button"); b.id="statsBtn"; b.className="btn ghost sm"; b.style.marginLeft="6px"; b.textContent="📈 접속 통계";
    b.title = "월별 · 총 누적 접속자 (관리자 전용)";
    b.onclick = openStats; placeBtn(b);
  }

  /* ===== 접속 통계 (2026-11-18, build 2026111801) ==============================
     [stated] "최근 접속자 수를 통계 내도록해줘. 월별 누적 총 누적 / 관리자만 볼 수 있어"
     [stated] 열람 범위는 **부관리자 이상**, 명단은 **실명 + 마지막 접속** (2026-11-18 선택)
     서버는 /api/visits. 집계 원부는 visit_days(email, KST 날짜) — 사람·하루 1건.
     ⚠ 과거는 소급되지 않는다. 표를 처음 만들 때 users.last_seen 으로 1인 1건만 씨딩된다.
     비용: 쓰기는 사람당 하루 1건, app_state(JSON) 와 무관 → 폴링 전송량 0 증가. */
  const ST_TD  = "padding:7px 0;border-bottom:1px solid var(--line);text-align:right;font-variant-numeric:tabular-nums";
  const ST_TD0 = "padding:7px 0;border-bottom:1px solid var(--line);text-align:left;font-weight:700";
  const ST_TH  = "font-size:11px;color:var(--muted);font-weight:700;padding:0 0 6px;border-bottom:1px solid var(--line)";
  function stHead(t, sub){ return `<div style="font-size:12px;font-weight:800;color:var(--muted);margin:0 0 7px">${t}${sub?` <span style="font-weight:600;opacity:.75">${sub}</span>`:""}</div>`; }
  function stBar(w){ return `<div style="height:6px;background:var(--panel2);border-radius:4px;overflow:hidden;margin-top:4px"><i style="display:block;height:100%;width:${w}%;background:var(--accent);border-radius:4px"></i></div>`; }
  function stLive(at){ return (Date.now() - Date.parse(String(at||"").replace(" ","T")+"Z")) < 180000; }
  function ensureStatsModal(){
    let m = document.getElementById("statsModal"); if(m) return m;
    m = document.createElement("div"); m.id="statsModal"; m.className="modal-bg";
    m.innerHTML = `<div class="modal" style="width:min(1020px,95vw);max-width:none"><h3>접속 통계 📈</h3>
      <div class="msub">관리자 전용입니다. 사람 단위로 <b>하루 1회</b>만 집계합니다 — 같은 날 여러 번 들어와도 1입니다.</div>
      <div id="statsBody" style="max-height:72vh;overflow:auto">불러오는 중…</div>
      <div class="modal-actions"><span style="font-size:11px;color:var(--muted)">한국 시간(KST) 날짜 기준</span>
        <div class="right"><button class="btn ghost" data-copy="months">월별 복사</button><button class="btn ghost" data-copy="people">유저별 복사</button><button class="btn" id="statsClose">닫기</button></div></div></div>`;
    document.body.appendChild(m);
    m.addEventListener("click", e=>{ if(e.target===m) m.classList.remove("show"); });
    m.querySelector("#statsClose").onclick = () => m.classList.remove("show");
    m.addEventListener("click", e=>{ const c=e.target.closest("[data-copy]"); if(c) copyStats(c.dataset.copy, c); });
    return m;
  }
  function openStats(){ ensureStatsModal().classList.add("show"); loadStats(); }
  let STATS = null, PQ = "", PSORT = "days";
  async function loadStats(){
    const el = document.getElementById("statsBody"); if(!el) return;
    el.innerHTML = "불러오는 중…";
    try{
      const r = await fetch("/api/visits", { credentials:"same-origin" });
      if(!r.ok){ el.innerHTML = '<div class="dm-empty">권한이 없습니다.</div>'; return; }
      STATS = await r.json();
    }catch(_){ el.innerHTML = '<div class="dm-empty">불러오기 실패</div>'; return; }
    drawStats();
  }
  function drawStats(){
    const el = document.getElementById("statsBody"); if(!el || !STATS) return;
    const j = STATS, ms = j.months || [], tot = j.total || { users:0, days:0 };
    const cur = ms.find(m=>m.ym===j.ym) || { users:0, days:0 };
    const mx = Math.max(1, ...ms.map(m=>Number(m.users)||0));
    const tile = (k,v,u) => `<div style="background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:9px 11px">
      <div style="font-size:11px;color:var(--muted);font-weight:700">${k}</div>
      <div style="font-size:21px;font-weight:800;margin-top:2px;letter-spacing:-.5px">${v}<small style="font-size:12px;font-weight:600;color:var(--muted);margin-left:2px">${u}</small></div></div>`;

    /* ----- 좌: 요약 + 월별 ----- */
    let L = `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:7px;margin-bottom:16px">
      ${tile("총 누적", tot.users||0, "명")}
      ${tile(`${Number(String(j.ym||"").slice(5,7))||"?"}월`, cur.users||0, "명")}
      ${tile("오늘", j.todayCount||0, "명")}</div>`;
    L += stHead("월별 누적");
    if(!ms.length) L += '<div class="dm-empty">아직 집계된 날이 없습니다.</div>';
    else{
      L += `<table style="width:100%;border-collapse:collapse;font-size:12.5px"><thead><tr>`
        + `<th style="${ST_TH};text-align:left">월</th><th style="${ST_TH};text-align:right">접속자</th>`
        + `<th style="${ST_TH};text-align:right">접속 일수</th><th style="${ST_TH};text-align:right">1인 평균</th></tr></thead><tbody>`;
      ms.forEach(m=>{
        const avg = ((Number(m.days)||0)/(Number(m.users)||1)).toFixed(1);
        L += `<tr><td style="${ST_TD0}">${esc(m.ym)}${stBar(Math.round((Number(m.users)||0)/mx*100))}</td>`
           + `<td style="${ST_TD}">${m.users}</td><td style="${ST_TD}">${m.days}</td><td style="${ST_TD};color:var(--muted)">${avg}일</td></tr>`;
      });
      L += `<tr><td style="${ST_TD0};color:var(--muted)">합계 <span style="font-weight:400;font-size:11px">(중복 제거)</span></td>`
         + `<td style="${ST_TD}"><b>${tot.users}</b></td><td style="${ST_TD}"><b>${tot.days}</b></td><td style="${ST_TD};color:var(--muted)">—</td></tr></tbody></table>`;
    }

    /* ----- 우: 유저별 ----- */
    let R = stHead("유저별 접속 기록", `(${(j.people||[]).length}명 · 머리글을 눌러 정렬)`)
      + `<input id="stQ" placeholder="이름·이메일 검색" value="${esc(PQ)}" style="width:100%;background:var(--panel2);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:7px 11px;font-size:12.5px;margin-bottom:8px">`
      + `<div id="stPeopleWrap" style="max-height:52vh;overflow:auto"></div>`;

    el.innerHTML = `<div style="display:grid;grid-template-columns:minmax(330px,0.78fr) 1fr;gap:20px;align-items:start">`
      + `<div>${L}</div><div>${R}</div></div>`
      + `<div style="font-size:11px;color:var(--muted);margin-top:14px;line-height:1.6;padding-top:10px;border-top:1px dashed var(--line)">`
      + `· 날짜 단위 집계는 <b>2026-11-18부터</b> 쌓입니다. 그 이전은 기존 「마지막 접속일」 1건만 반영되어(소급 불가) 지난 달과 「총 일수」는 실제보다 작습니다.<br>`
      + `· 「접속 일수」는 \u2018사람 x 날\u2019 의 합입니다. 합계의 접속자는 전체 기간 고유 인원이라 월별 합과 다릅니다.</div>`;

    const q = el.querySelector("#stQ");
    if(q) q.addEventListener("input", e=>{ PQ = e.target.value; drawPeople(); });
    el.addEventListener("click", e=>{
      const th = e.target.closest("[data-sort]"); if(!th) return;
      PSORT = th.dataset.sort; drawPeople();
    });
    drawPeople();
  }
  function drawPeople(){
    const wrap = document.getElementById("stPeopleWrap"); if(!wrap || !STATS) return;
    const all = STATS.people || [];
    const q = PQ.trim().toLowerCase();
    let us = all.filter(u => !q || (u.name||"").toLowerCase().includes(q) || (u.email||"").toLowerCase().includes(q));
    const ts = u => Date.parse(String(u.at||"").replace(" ","T")+"Z") || 0;
    if(PSORT==="name")      us = us.slice().sort((a,b)=> (a.name||a.email).localeCompare(b.name||b.email, "ko"));
    else if(PSORT==="cur")  us = us.slice().sort((a,b)=> (b.cur-a.cur) || (b.days-a.days));
    else if(PSORT==="at")   us = us.slice().sort((a,b)=> ts(b)-ts(a));
    else                    us = us.slice().sort((a,b)=> (b.days-a.days) || ts(b)-ts(a));
    if(!us.length){ wrap.innerHTML = '<div class="dm-empty">없음</div>'; return; }
    const mx = Math.max(1, ...all.map(u=>Number(u.days)||0));
    const arrow = k => PSORT===k ? ' <span style="color:var(--accent)">▾</span>' : "";
    const th = (k,t,r) => `<th data-sort="${k}" style="${ST_TH};text-align:${r?"right":"left"};cursor:pointer;user-select:none;position:sticky;top:0;background:var(--panel);z-index:1" title="이 기준으로 정렬">${t}${arrow(k)}</th>`;
    let h = `<table style="width:100%;border-collapse:collapse;font-size:12.5px"><thead><tr>`
      + th("name","이름",0) + th("days","총 일수",1) + th("cur","이번 달",1) + th("at","마지막 접속",1)
      + `</tr></thead><tbody>`;
    us.forEach(u=>{
      const live = stLive(u.at);
      h += `<tr><td style="${ST_TD0};padding:5px 0" title="${esc(u.email)}">`
        + `<span style="display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:6px;vertical-align:middle;background:${live?"#22c55e":"var(--line)"}"></span>`
        + `${esc(u.name||u.email)}${stBar(Math.round((Number(u.days)||0)/mx*100))}</td>`
        + `<td style="${ST_TD};padding:5px 0">${u.days}</td>`
        + `<td style="${ST_TD};padding:5px 0;color:${u.cur?"var(--text)":"var(--muted)"}">${u.cur||"-"}</td>`
        + `<td style="${ST_TD};padding:5px 0;color:var(--muted)" title="${esc(u.at||"")} UTC">${esc(relTime(u.at))||esc(u.lastd||"")}</td></tr>`;
    });
    h += `</tbody></table>`;
    wrap.innerHTML = h;
  }
  async function copyStats(which, btn){
    if(!STATS) return;
    const old = btn ? btn.textContent : "";
    let rows;
    if(which==="people"){
      rows = [["이름","이메일","총 접속 일수","이번 달","첫 접속","마지막 접속(UTC)"]]
        .concat((STATS.people||[]).map(u=>[u.name||"", u.email, u.days, u.cur, u.first||"", u.at||""]));
    }else{
      rows = [["월","접속자(명)","접속 일수"]]
        .concat((STATS.months||[]).map(m=>[m.ym, m.users, m.days]))
        .concat([["총 누적(고유)", (STATS.total||{}).users||0, (STATS.total||{}).days||0]]);
    }
    const tsv = rows.map(r=>r.join("\t")).join("\n");
    try{ await navigator.clipboard.writeText(tsv); if(btn){ btn.textContent="복사됨 ✓"; setTimeout(()=>{ btn.textContent=old; }, 1400); } }
    catch(_){ if(btn){ btn.textContent="복사 실패"; setTimeout(()=>{ btn.textContent=old; }, 1400); } }
  }

  function injectOrgButton(){
    if(document.getElementById("orgBtn")) return;
    const b = document.createElement("button"); b.id="orgBtn"; b.className="btn ghost sm"; b.style.marginLeft="6px";
    b.textContent="📇 명부 갱신"; b.title="카카오워크에서 회사 명부를 다시 받아 org.json 을 만듭니다 (마스터 전용)";
    b.onclick = openOrg; placeBtn(b);
  }

  /* ===== 회사 명부(org.json) 갱신 — 마스터 전용 (2026-11-23, build 2026112312) ================
     [stated] "회사 명부는 최신화 할려면 어떻게 해야 합니까?" → 자동화 확인 후 제작.
     서버(/api/org/refresh)가 카카오워크 users.list 를 긁어 **기존 부서 뼈대에 사람을 다시 매달아** 돌려준다.
     ⚠ 서버는 저장하지 않는다. 여기서 파일로 내려받아 **deploy/org.json 에 덮어쓰고 배포**해야 반영된다.
     ⚠ 부서 트리(상위/하위)는 공개 API 에 없어서 못 바꾼다. 새 부서가 생기면 경고만 띄운다. */
  let ORGR=null;
  function ensureOrgModal(){
    let m=document.getElementById("orgModal"); if(m) return m;
    m=document.createElement("div"); m.id="orgModal"; m.className="modal-bg";
    m.innerHTML = `<div class="modal" style="width:560px"><h3>회사 명부 갱신 📇</h3>
      <div class="msub">카카오워크에서 <b>사람 목록</b>을 다시 받아 <code>org.json</code> 을 만듭니다.
        부서 트리(상위·하위)는 공개 API 에 없어 <b>지금 파일의 구조를 그대로</b> 씁니다.</div>
      <div id="orgBody"></div>
      <div class="modal-actions"><span style="font-size:11px;color:var(--muted)">마스터 전용 · 서버에 저장하지 않습니다</span>
        <div class="right"><button class="btn ghost" id="orgRun">카카오워크에서 받기</button>
        <button class="btn ghost" id="orgDl" style="display:none">⬇ org.json 내려받기</button>
        <button class="btn" id="orgClose">닫기</button></div></div></div>`;
    document.body.appendChild(m);
    m.addEventListener("click", e=>{ if(e.target===m) m.classList.remove("show"); });
    m.querySelector("#orgClose").onclick=()=>m.classList.remove("show");
    m.querySelector("#orgRun").onclick=runOrg;
    m.querySelector("#orgDl").onclick=dlOrg;
    return m;
  }
  function openOrg(){
    ORGR=null; const m=ensureOrgModal(); m.classList.add("show");
    document.getElementById("orgDl").style.display="none";
    document.getElementById("orgBody").innerHTML =
      `<div class="dm-empty" style="text-align:left;line-height:1.7">
        「카카오워크에서 받기」를 누르면 전 직원 목록을 받아 새 <b>org.json</b> 을 만듭니다.<br>
        <span style="opacity:.8">받은 파일을 <b>deploy/org.json</b> 에 덮어쓰고 배포해야 보드에 반영됩니다.</span></div>`;
  }
  async function runOrg(){
    const btn=document.getElementById("orgRun"), body=document.getElementById("orgBody");
    btn.disabled=true; const old=btn.textContent; btn.textContent="받는 중…";
    body.innerHTML='<div class="dm-empty">카카오워크에서 받는 중…</div>';
    let j;
    try{ const r=await fetch("/api/org/refresh",{ method:"POST", credentials:"same-origin" }); j=await r.json(); }
    catch(e){ j={ error:"요청 실패: "+String(e&&e.message||e) }; }
    btn.disabled=false; btn.textContent=old;
    if(!j || !j.ok){
      body.innerHTML = `<div class="dm-empty" style="text-align:left;line-height:1.7">
        <b style="color:#ff9b9b">${esc((j&&j.error)||"실패")}</b>`
        + `${j&&j.reason==="no-key"?`<br><span style="opacity:.8">Cloudflare 환경변수에 <b>KAKAO_BOT_KEY</b> 를 넣어야 합니다.</span>`:""}`
        + `${j&&j.reason==="kakao"?`<br><span style="opacity:.8">봇 키에 <b>사용자 목록 조회 권한</b>이 없을 수 있습니다. 카카오워크 봇 설정을 확인해 주세요.</span>`:""}`
        + `</div>`;
      return;
    }
    ORGR=j;
    const st=j.stat||{}, li=(t,arr,color)=>!arr||!arr.length?"":
      `<div style="margin-top:8px"><b style="font-size:11.5px;color:${color||"var(--muted)"}">${t} ${arr.length}명</b>`
      + `<div style="font-size:11.5px;color:var(--muted);line-height:1.7;margin-top:2px">${arr.slice(0,40).map(esc).join(" · ")}${arr.length>40?" …":""}</div></div>`;
    body.innerHTML =
      `<div class="ms-item" style="cursor:default"><span class="ms-name">받은 인원</span>`
      + `<span class="ms-range">${st.users}명 (이전 ${st.before}명) · 부서 ${st.depts}개</span></div>`
      + `${st.prevAt?`<div style="font-size:11px;color:var(--muted);margin-top:4px">이전 파일 기준일 ${esc(String(st.prevAt).slice(0,10))}</div>`:""}`
      + li("신규", st.added, "#6ee7b7") + li("빠짐", st.gone, "#ff9b9b") + li("부서 이동", st.moved)
      + (st.newDepts && st.newDepts.length
          ? `<div style="margin-top:10px;padding:9px 11px;border:1px solid rgba(245,158,11,.45);background:rgba(245,158,11,.1);border-radius:9px;font-size:11.5px;line-height:1.7">`
            + `<b style="color:#fbbf24">⚠ 뼈대에 없는 부서 ${st.newDepts.length}개</b> — ${st.newDepts.map(esc).join(" · ")}<br>`
            + `<span style="opacity:.85">사람이 사라지지 않도록 최상위 밑에 임시로 달아 두었습니다. 조직 개편이 있었다면 AirWork 관리자에서 조직도를 다시 받아 트리를 갱신해 주세요.</span></div>`
          : "")
      + `<div style="font-size:11px;color:var(--muted);margin-top:12px;padding-top:10px;border-top:1px dashed var(--line);line-height:1.7">`
      + `받은 파일을 <b>deploy/org.json</b> 에 덮어쓰고 배포해야 반영됩니다. 서버에는 저장하지 않았습니다.</div>`;
    document.getElementById("orgDl").style.display="";
  }
  function dlOrg(){
    if(!ORGR || !ORGR.json) return;
    const blob=new Blob([JSON.stringify(ORGR.json)], { type:"application/json" });
    const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download="org.json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(a.href), 4000);
  }

  /* ===== 권한 관리 (2026-12-09, build 2026120906 개편) ====================================
     [stated] "권한 관리 팝업 크게" · "제외하는 기능" · "승급/하락을 드랍다운으로" · "권한별로 어떤것을
     할수있는지 툴팁으로". 제외는 **퇴사자 정리용** — users 행을 지운다([[roles]]).
     ⚠ 등급 드롭다운에는 **내가 줄 수 있는 등급만** 넣는다. 서버(`/api/grant`)도 같은 규칙으로 막는다 —
       버튼 숨김은 권한이 아니다. 한쪽만 고치지 말 것. */
  const ROLE_NM = { master:"마스터 관리자", admin:"부관리자", manager:"매니저", editor:"편집 가능", viewer:"읽기 전용" };
  const ROLE_DESC = {
    master: "전부 할 수 있습니다. 되돌리기 · 트렐로 관리 · 강제 새로고침까지.\n환경변수로 정해져 이 화면에서는 바꿀 수 없습니다.",
    admin:  "권한 관리 · 히스토리 열람 · 마일스톤 설정 · 매니저 임명을 할 수 있습니다.\n되돌리기와 트렐로 관리는 마스터만 됩니다.",
    manager:"담당자 배정과 부서 일정 변경을 할 수 있는 유일한 등급입니다.\n그 밖에는 「편집 가능」과 같습니다.",
    editor: "Task 생성 · 상태 · 메모 · 라벨을 고칠 수 있습니다.\n담당자와 일정은 건드리지 못합니다.",
    viewer: "보드 전체를 볼 수만 있습니다. 편집 권한을 요청할 수 있습니다."
  };
  function accessCss(){
    if(document.getElementById("acStyle")) return;
    const st=document.createElement("style"); st.id="acStyle";
    st.textContent = `
#accessModal .modal{ width:min(980px,94vw); max-width:94vw; }
.ac-legend{ display:flex; flex-wrap:wrap; gap:6px; margin:10px 0 12px; }
.ac-lg{ font-size:11px; font-weight:800; padding:5px 11px; border-radius:999px;
  border:1px solid var(--line); background:var(--panel2); color:var(--muted); cursor:help; }
.ac-lg.m{ color:#c4b5fd; border-color:rgba(167,139,250,.45); background:rgba(167,139,250,.1); }
.ac-lg.a{ color:#93c5fd; border-color:rgba(147,197,253,.45); background:rgba(147,197,253,.1); }
.ac-lg.g{ color:#6ee7b7; border-color:rgba(110,231,183,.45); background:rgba(110,231,183,.1); }
.ac-lg.e{ color:#fcd34d; border-color:rgba(252,211,77,.45); background:rgba(252,211,77,.1); }
.ac-lg.hint{ cursor:default; border-style:dashed; color:var(--dim); }
.ac-head{ font-size:12px; font-weight:800; color:var(--muted); margin:14px 0 6px;
  display:flex; align-items:center; gap:7px; }
.ac-head .n{ font-size:11px; opacity:.75; }
.ac-head .d{ font-size:10.5px; font-weight:700; color:var(--dim); }
.ac-list{ max-height:58vh; overflow:auto; border:1px solid var(--line); border-radius:11px; padding:4px 10px 10px; }
.ac-row{ display:flex; align-items:center; gap:10px; padding:7px 4px;
  border-bottom:1px solid var(--grid); font-size:12.5px; }
.ac-row:last-child{ border-bottom:0; }
.ac-nm{ flex:0 0 96px; font-weight:800; color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ac-em{ flex:1 1 0; min-width:0; font-size:11.5px; color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ac-sel{ flex:0 0 132px; font-size:11.5px; font-weight:700; padding:5px 7px; border-radius:8px;
  border:1px solid var(--line); background:var(--panel2); color:var(--text); cursor:pointer; font-family:inherit; }
.ac-sel:hover{ border-color:var(--accent); }
.ac-fix{ flex:0 0 132px; font-size:11px; font-weight:800; color:var(--dim); text-align:center; cursor:help; }
.ac-rm{ flex:0 0 auto; font-size:11px; font-weight:700; padding:5px 10px; border-radius:8px;
  border:1px solid var(--line); background:none; color:#f87171; cursor:pointer; font-family:inherit; }
.ac-rm:hover:not([disabled]){ background:rgba(239,68,68,.12); border-color:rgba(239,68,68,.5); }
.ac-rm[disabled]{ opacity:.25; cursor:not-allowed; }
.ac-rm.arm{ background:#ef4444; border-color:#ef4444; color:#fff; }
/* 승인 대기 줄 — 「승인」이라는 행동이 화면에 없어서 뭘 눌러야 할지 몰랐다 (2026-12-23, build 2026122303)
   [stated] "이 화면에서 승인을 할 수가 없습니다" · [stated] "부관리자 이상만 할 수 있도록 해주세요"
   ⚠⚠ **거절은 반드시 버튼이어야 한다** — 드롭다운에 이미 「읽기 전용」이 선택돼 있어 같은 값을 다시 골라도
     change 가 안 난다. 버튼이 없으면 요청을 지우는 길이 **등급을 주는 것뿐**이 된다.
     ⓘ 2026122307 에 거절을 뺐다가 **2026122308 에 되돌렸다** — [stated] "승인이랑 거절 2개가 필요한건데".
       다시 빼지 말 것. */
.ac-row.pend{ background:rgba(251,191,36,.07); border-left:3px solid #fbbf24; padding-left:7px; }
.ac-ok{ flex:0 0 auto; font-size:11px; font-weight:800; padding:5px 11px; border-radius:8px;
  border:1px solid rgba(52,211,153,.55); background:rgba(52,211,153,.14); color:#6ee7b7; cursor:pointer; font-family:inherit; }
.ac-ok:hover:not([disabled]){ background:rgba(52,211,153,.26); }
.ac-no{ flex:0 0 auto; font-size:11px; font-weight:700; padding:5px 10px; border-radius:8px;
  border:1px solid var(--line); background:none; color:var(--muted); cursor:pointer; font-family:inherit; }
.ac-no:hover:not([disabled]){ border-color:var(--accent); color:var(--text); }
.ac-ok[disabled], .ac-no[disabled]{ opacity:.4; cursor:not-allowed; }
body.light .ac-row.pend{ background:rgba(245,158,11,.1); }
body.light .ac-ok{ color:#047857; border-color:rgba(5,150,105,.5); background:rgba(5,150,105,.12); }
.ac-empty{ font-size:11.5px; color:var(--dim); padding:8px 4px; }
.ac-msg{ font-size:11.5px; font-weight:700; margin-top:9px; min-height:1px; }
.ac-msg.err{ color:#f87171; } .ac-msg.ok{ color:#34d399; }
body.light .ac-lg.m{ color:#6d28d9; } body.light .ac-lg.a{ color:#1d4ed8; }
body.light .ac-lg.g{ color:#047857; } body.light .ac-lg.e{ color:#92400e; }
body.light .ac-rm{ color:#b91c1c; } body.light .ac-msg.err{ color:#b91c1c; } body.light .ac-msg.ok{ color:#047857; }`;
    document.head.appendChild(st);
  }
  function acMsg(t,cls){ const e=document.getElementById("accessMsg"); if(!e) return;
    e.className="ac-msg "+(cls||""); e.textContent=t||""; }
  function ensureAccessModal(){
    let m = document.getElementById("accessModal"); if(m) return m;
    accessCss();
    m = document.createElement("div"); m.id="accessModal"; m.className="modal-bg";
    m.innerHTML = `<div class="modal"><h3>권한 관리 👥</h3>
      <div class="msub" id="accessSub">불러오는 중…</div>
      <div class="ac-legend" id="accessLegend"></div>
      <input id="accessSearch" placeholder="🔍 이름·이메일 검색" style="width:100%;background:var(--panel2);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:8px 11px;font-size:13px;margin-bottom:10px">
      <div id="accessResults" class="ac-list"></div>
      <div class="ac-msg" id="accessMsg"></div>
      <div class="modal-actions"><span></span><div class="right"><button class="btn" id="accessClose">닫기</button></div></div></div>`;
    document.body.appendChild(m);
    m.addEventListener("click", e=>{ if(e.target===m) m.classList.remove("show"); });
    m.querySelector("#accessClose").onclick = () => m.classList.remove("show");
    m.querySelector("#accessSearch").addEventListener("input", e=>{ accessQuery=e.target.value; drawAccess(); });
    /* 등급 변경 — 드롭다운 */
    m.querySelector("#accessResults").addEventListener("change", async e=>{
      const sel = e.target.closest("[data-grant-sel]"); if(!sel) return;
      sel.disabled = true; acMsg("바꾸는 중…");
      await acGrant(sel.dataset.grantSel, sel.value, `${sel.dataset.who} → ${ROLE_NM[sel.value]||sel.value}`);
    });
    m.querySelector("#accessResults").addEventListener("click", async e=>{
      const tg=e.target.closest("#viewersToggle"); if(tg){ viewersOpen=!viewersOpen; drawAccess(); return; }
      /* 승인 — 버튼은 **그냥 「승인」**이다 (2026-12-23, build 2026122304)
         [stated] "등급 이동만 있으면 되고, 승인은 그냥 승인입니다"
         → 등급 이름을 버튼에 쓰지 않는다. 등급을 옮기는 일은 옆 드롭다운이 맡는다.
         ⚠ 매니저 이상은 canEdit 에 포함돼 **편집 권한이 따라온다** — 매니저에게 따로 승인할 일이 없다. */
      const ap=e.target.closest("[data-approve]");
      if(ap){ ap.disabled=true; acMsg("승인하는 중…");
        await acGrant(ap.dataset.approve, "editor", `${ap.dataset.who} 님의 요청을 승인했습니다`); return; }
      /* 거절 — 읽기 전용 그대로 두고 요청 표시만 지운다. ⚠ 제외(명단에서 빼기)와 다른 것이다. */
      const dn=e.target.closest("[data-deny]");
      if(dn){ dn.disabled=true; acMsg("처리하는 중…");
        await acGrant(dn.dataset.deny, "viewer", `${dn.dataset.who} 님의 요청을 거절했습니다 — 읽기 전용 그대로입니다`); return; }
      const rm=e.target.closest("[data-remove]"); if(!rm) return;
      /* 두 번 눌러야 나간다 — 한 번은 확인, 두 번째가 실행. (alert/confirm 은 쓰지 않는다) */
      if(rm.dataset.arm !== "1"){
        m.querySelectorAll("[data-remove]").forEach(b=>{ b.dataset.arm=""; b.classList.remove("arm"); b.textContent="제외"; });
        rm.dataset.arm="1"; rm.classList.add("arm"); rm.textContent="정말 제외?";
        acMsg(`${rm.dataset.who} 님을 명단에서 뺍니다. 권한과 트렐로 계정 연결이 지워집니다 — 한 번 더 누르면 실행됩니다.`, "err");
        setTimeout(()=>{ if(rm.isConnected && rm.dataset.arm==="1"){ rm.dataset.arm=""; rm.classList.remove("arm"); rm.textContent="제외"; acMsg(""); } }, 6000);
        return;
      }
      rm.disabled = true; acMsg("제외하는 중…");
      await acGrant(rm.dataset.remove, "remove", `${rm.dataset.who} 님을 명단에서 뺐습니다`);
    });
    return m;
  }
  async function acGrant(email, role, okMsg){
    try{
      const r = await fetch("/api/grant",{method:"POST",credentials:"same-origin",
        headers:{"content-type":"application/json"},body:JSON.stringify({ email, role })});
      let j={}; try{ j = await r.json(); }catch(_){}
      if(!r.ok || !j.ok){
        const why = { "master-immutable":"마스터 관리자는 바꿀 수 없습니다.",
                      "master-only":"부관리자 관련 변경은 마스터만 할 수 있습니다.",
                      "no-email":"대상이 없습니다." }[j.reason] || (j.error||("응답 "+r.status));
        acMsg("바꾸지 못했습니다 — "+why, "err"); renderAccess(); return;
      }
      acMsg(okMsg||"반영했습니다.", "ok");
    }catch(e){ acMsg("바꾸지 못했습니다 — "+String(e&&e.message||e), "err"); }
    renderAccess();
  }
  async function renderAccess(){
    const el = document.getElementById("accessResults"); el.innerHTML = "불러오는 중…";
    try{
      const r = await fetch("/api/access", { credentials:"same-origin" });
      if(!r.ok){ el.innerHTML = '<div class="ac-empty">권한이 없습니다.</div>'; return; }
      const j = await r.json(); ACCESS_USERS = j.users || []; ACCESS_ME = j.me || ROLE; drawAccess();
    }catch(_){ el.innerHTML = '<div class="ac-empty">불러오기 실패</div>'; }
  }
  function drawAccess(){
    const el = document.getElementById("accessResults"); if(!el) return;
    const q = accessQuery.trim().toLowerCase();
    const match = u => !q || (u.name||"").toLowerCase().includes(q) || (u.email||"").toLowerCase().includes(q);
    const us = ACCESS_USERS.filter(match);
    const iAmMaster = ACCESS_ME === "master";
    const sub = document.getElementById("accessSub");
    if(sub) sub.textContent = iAmMaster
      ? "마스터 관리자입니다. 부관리자·매니저 임명과 편집 권한 승인을 할 수 있습니다. 담당자 배정과 일정 변경은 매니저 이상만 됩니다."
      : "부관리자입니다. 매니저 임명과 편집 권한 승인을 할 수 있고, 부관리자 임명·해임은 마스터만 할 수 있습니다.";
    const lgEl = document.getElementById("accessLegend");
    if(lgEl) lgEl.innerHTML =
        `<span class="ac-lg m" title="${esc(ROLE_DESC.master)}">👑 마스터 관리자</span>`
      + `<span class="ac-lg a" title="${esc(ROLE_DESC.admin)}">부관리자</span>`
      + `<span class="ac-lg g" title="${esc(ROLE_DESC.manager)}">🗂 매니저</span>`
      + `<span class="ac-lg e" title="${esc(ROLE_DESC.editor)}">편집 가능</span>`
      + `<span class="ac-lg" title="${esc(ROLE_DESC.viewer)}">읽기 전용</span>`
      + `<span class="ac-lg hint">← 올려 보면 무엇을 할 수 있는지 나옵니다</span>`;
    /* 내가 줄 수 있는 등급만. 부관리자는 admin 을 주지도 뺏지도 못한다(서버도 동일). */
    const grantable = iAmMaster ? ["admin","manager","editor","viewer"] : ["manager","editor","viewer"];
    /* 승인·거절은 **부관리자 이상**만 (2026-12-23). 서버도 /api/access · /api/grant 를 isAdmin 으로 막는다. */
    const canApprove = iAmMaster || ACCESS_ME === "admin";
    const row = (u, pend) => {
      const nm = esc(u.name||u.email), em = esc(u.email);
      if(u.role === "master") return `<div class="ac-row"><span class="ac-nm">${nm}</span>`
        + `<span class="ac-em">${em}</span>`
        + `<span class="ac-fix" title="${esc(ROLE_DESC.master)}">👑 마스터 (고정)</span>`
        + `<button class="ac-rm" disabled title="마스터 관리자는 제외할 수 없습니다">제외</button></div>`;
      /* 부관리자인 내가 상대 부관리자를 건드리는 건 서버가 막는다 — 화면에서도 잠근다 */
      const locked = !iAmMaster && u.role === "admin";
      const opts = grantable.map(r=>`<option value="${r}"${u.role===r?" selected":""}>${ROLE_NM[r]}</option>`).join("");
      /* 승인 대기 줄에만 — 드롭다운을 바꾸는 게 승인이라는 걸 화면이 말해 주지 않았다 */
      const act = (pend && canApprove)
        ? `<button class="ac-ok" data-approve="${em}" data-who="${nm}" title="요청을 승인합니다 — 등급은 옆 드롭다운으로 따로 옮깁니다">\u2713 승인</button>`
          + `<button class="ac-no" data-deny="${em}" data-who="${nm}" title="읽기 전용 그대로 두고 요청 표시만 지웁니다 — 명단에서 빼지 않습니다">거절</button>`
        : "";
      return `<div class="ac-row${pend?" pend":""}"><span class="ac-nm">${nm}</span><span class="ac-em">${em}</span>${act}`
        + (locked
            ? `<span class="ac-fix" title="${esc(ROLE_DESC.admin)}">부관리자 (마스터만)</span>`
            : `<select class="ac-sel" data-grant-sel="${em}" data-who="${nm}" title="${esc(ROLE_DESC[u.role]||"")}">${opts}</select>`)
        + `<button class="ac-rm" ${locked?"disabled":""} data-remove="${em}" data-who="${nm}" title="${locked?"부관리자 제외는 마스터만 할 수 있습니다":"이 사람을 명단에서 빼고 권한을 지웁니다"}">제외</button></div>`;
    };
    const head = (t,n,d) => `<div class="ac-head">${t} <span class="n">(${n})</span>${d?`<span class="d">${d}</span>`:""}</div>`;
    const empty = `<div class="ac-empty">없음</div>`;
    const masters  = us.filter(u=>u.role==="master");
    const pending  = us.filter(u=>!["editor","manager","admin","master"].includes(u.role) && u.requested);
    const admins   = us.filter(u=>u.role==="admin");
    const managers = us.filter(u=>u.role==="manager");
    const editors  = us.filter(u=>u.role==="editor");
    const viewers  = us.filter(u=>u.role==="viewer" && !u.requested);
    let h = "";
    h += head("🔔 승인 대기", pending.length, "편집 권한을 요청한 사람")
       + (pending.map(u=>row(u, true)).join("") || empty);
    h += head("👑 마스터 관리자", masters.length) + (masters.map(row).join("") || empty);
    h += head("부관리자", admins.length) + (admins.map(row).join("") || empty);
    h += head("🗂 매니저", managers.length, "담당자 배정·일정 변경 가능") + (managers.map(row).join("") || empty);
    h += head("편집 가능", editors.length) + (editors.map(row).join("") || empty);
    h += `<div id="viewersToggle" class="ac-head" style="cursor:pointer">읽기 전용 <span class="n">(${viewers.length})</span> ${viewersOpen?"▾":"▸"}</div>`;
    if(viewersOpen) h += (viewers.map(row).join("") || empty);
    el.innerHTML = h;
  }
  function openAccess(){ accessQuery=""; viewersOpen=false; ensureAccessModal().classList.add("show"); const si=document.getElementById("accessSearch"); if(si) si.value=""; acMsg(""); renderAccess(); }

  (async function(){
    /* 리디렉션 로그인으로 막 돌아왔다 — 서버가 `?a=1` 을 달아 준다 (2026-12-18, build 2026121809).
       ⚠⚠ 리디렉션 방식은 구글 콜백 JS 가 **안 돈다** → 팝업 때 거기서 찍던 ms_authed_tab 이 안 찍힌다.
          이걸 빼먹으면 세션이 멀쩡해도 입장 화면이 다시 떠 **무한 반복**이 된다.
       ⚠ 표식을 찍고 주소에서 바로 지운다 — 새로고침·북마크로 다시 통하지 않게.
       권한이 올라가는 신호가 아니다. 역할은 서버(getMe)가 정하고, 세션이 없으면 아래 me 에서 걸린다. */
    try{
      const u = new URL(location.href);
      if(u.searchParams.get("a") === "1"){
        try{ sessionStorage.setItem("ms_authed_tab","1"); }catch(_){}
        u.searchParams.delete("a"); history.replaceState(null, "", u.toString());
      }
    }catch(_){}
    const me = await getMe();
    // 편집 전 매 접속(탭) 1회 로그인 요구 — 세션이 살아있어도 이 탭에서 로그인해야 진입. 로그인 시 최신 버전으로 새로고침.
    let authedTab=false; try{ authedTab = sessionStorage.getItem("ms_authed_tab")==="1"; }catch(_){}
    if(me && authedTab){ ME = me; ROLE = me.role || "viewer"; setupSync(); applyRoleUI(); return; }
    let cfg = {};
    try{ cfg = await (await fetch("/api/config")).json(); }catch(_){}
    showLogin(cfg);
  })();
})();
