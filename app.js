/* PC 원격제어 PWA — PC 에이전트 직통 (WebSocket + HTTP fallback) */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var DEFAULT_TOKEN = "3EvSGuDhlG1AumjiIjE2_O1Jbkao-4oBM0rI9fIewFc";
  var AI_KEY = "ci_live_5454f4587719a4fc786ed9b45c78b6e7ba2e8bb5c97f489b";
  var NTFY = "https://ntfy.sh";
  var TOPIC = "picklepc-12d8482474ea5078d2ced3191557ec316d06";
  var AI_MODELS_URL = "https://api.cheaperinference.com/v1/models";

  var FALLBACK_MODELS = [
    "muse-ember",
    "claude-haiku-5.5", "claude-sonnet-5.5", "claude-opus-5.5-fast",
    "gpt-4o-mini", "gpt-4.1-mini-fast", "gpt-5.4-mini-fast",
    "gpt-6.2-sol-fast", "gpt-6.2-astra-fast",
    "gemini-2.5-flash-lite", "gemini-3.8-flash", "gemini-4-neon-fast",
    "deepseek-v4.1-flash-1017-fast", "glm-5.3-flash", "glm-5.4",
    "grok-4.1-fast-non-reasoning", "qwen3.8-flash", "kimi-k3-fast",
    "llama-4-maverick"
  ];

  var store = {
    get: function (k, d) {
      try { var v = localStorage.getItem("pcrm." + k); return v === null ? d : v; } catch (e) { return d; }
    },
    set: function (k, v) { try { localStorage.setItem("pcrm." + k, String(v)); } catch (e) {} }
  };

  var S = {
    url: store.get("url", ""),
    token: store.get("token", "") || DEFAULT_TOKEN,
    mode: store.get("mode", "turbo"),
    fps: ($("screenStage") && $("screenStage").classList.contains("hide")) ? 0 : Number(store.get("fps", "1.7")),
    tap: store.get("tap", "left"),
    padSens: Math.min(4, Math.max(1, Number(store.get("sens", "2.2")) || 2.2)),
    model: store.get("model", "muse-ember"),
    zoom: 1,
    ws: null,
    wsReady: false,
    online: false,
    connecting: false,
    hash: "",
    imgW: 0,
    imgH: 0,
    objUrl: "",
    latency: 0,
    screenW: 0,
    screenH: 0,
    curX: 0,
    curY: 0,
    lastFrame: 0,
    frames: 0,
    fpsAt: 0,
    fpsVal: 0,
    actId: 0,
    reconnectStep: 0,
    reconnectTimer: 0,
    httpTimer: 0,
    pingTimer: 0,
    pingSent: 0,
    connectingUrl: "",
    files: { root: "desktop", path: "" },
    uploading: false,
    ai: { running: false, stop: false, step: 0, history: [], paused: false, steering: [], resumed: false, fails: 0 },
    models: [],
    health: {},
    paused: false
  };

  /* ------------------------------------------------------------ 유틸 */
  var toastTimer = 0;
  function toast(msg, isErr) {
    var el = $("toast");
    el.textContent = msg;
    el.className = "toast show" + (isErr ? " err" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = "toast"; }, isErr ? 3800 : 2000);
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }
  function fmtDur(sec) {
    if (!isFinite(sec) || sec <= 0) return "";
    if (sec < 60) return Math.ceil(sec) + "초";
    if (sec < 3600) return Math.floor(sec / 60) + "분 " + Math.ceil(sec % 60) + "초";
    return Math.floor(sec / 3600) + "시간 " + Math.floor((sec % 3600) / 60) + "분";
  }
  function haptic(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms || 8); } catch (e) {}
  }
  function setBar(id, pct) {
    var el = $(id);
    if (el) el.style.width = Math.max(0, Math.min(100, Number(pct) || 0)) + "%";
  }
  function setText(id, text) {
    var el = $(id);
    if (el) el.textContent = text;
  }
  function errText(msg) {
    if (!msg) return "불러오지 못했어요.";
    if (/Failed to fetch|NetworkError|Load failed|Network request failed/i.test(msg)) {
      return "PC에 연결하지 못했어요. PC 전원과 pc-agent.py 실행을 확인해 주세요.";
    }
    return msg;
  }

  /* ------------------------------------------------------------ 연결 */
  function setPill(text, cls) {
    var p = $("statusPill");
    p.textContent = text;
    p.className = "pill" + (cls ? " " + cls : "");
  }

  function setOnline(ok) {
    S.online = !!ok;
    if (ok) {
      S.reconnectStep = 0;
      setPill(S.wsReady ? "직통 연결" : "연결됨", "ok");
    } else {
      setPill("연결 끊김", "err");
    }
    $("latencyPill").className = "pill" + (ok ? " ok" : "");
  }

  async function api(path, opts) {
    opts = opts || {};
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, opts.timeout || 12000) : 0;
    var headers = { "Authorization": "Bearer " + S.token };
    var body = opts.body;
    if (body && typeof body !== "string") {
      body = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    if (opts.headers) { for (var k in opts.headers) headers[k] = opts.headers[k]; }
    try {
      var res = await fetch(S.url + path, {
        method: opts.method || "GET",
        headers: headers,
        body: body,
        cache: "no-store",
        signal: ctrl ? ctrl.signal : undefined
      });
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok || !data || data.ok === false) {
        var msg = (data && (data.error || data.detail)) || ("HTTP " + res.status);
        var err = new Error(msg);
        err.payload = data;
        err.status = res.status;
        throw err;
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchEndpoint() {
    var res = await fetch(NTFY + "/" + TOPIC + "/json?poll=1&since=all", { cache: "no-store" });
    if (!res.ok) throw new Error("주소 저장소 응답 오류 (HTTP " + res.status + ")");
    var text = await res.text();
    var best = null;
    var bestUrl = "";
    text.split("\n").forEach(function (line) {
      if (!line.trim()) return;
      try {
        var m = JSON.parse(line);
        if (!m || m.event !== "message") return;
        var p = JSON.parse(m.message || "{}");
        var u = String(p.url || "").trim().replace(/\/+$/, "");
        if (!u || u === "https://api.trycloudflare.com") return;
        if (!best || (m.time || 0) > (best.time || 0)) {
          best = m;
          bestUrl = u;
        }
      } catch (e) {}
    });
    if (!bestUrl) throw new Error("PC가 아직 주소를 올리지 않았어요. PC 전원과 pc-agent.py 실행을 확인해 주세요.");
    return bestUrl;
  }

  // 끊긴 사이 PC 터널 주소가 바뀌었는지 주소 저장소를 다시 본다(연속 조회는 2.5초에 한 번).
  var endpointAt = 0, endpointBusy = false;
  async function refreshEndpoint() {
    if (endpointBusy) return false;
    var now = Date.now();
    if (now - endpointAt < 2500) return false;
    endpointAt = now;
    endpointBusy = true;
    try {
      var url = await fetchEndpoint();
      if (url && url !== S.url) {
        S.url = url;
        store.set("url", url);
        setText("infoUrl", url);
        closeWS();
        return true;
      }
    } catch (e) {
      // 주소 저장소도 못 읽으면 그냥 다시 붙어 본다.
    } finally {
      endpointBusy = false;
    }
    return false;
  }

  async function health() {
    var h = await api("/health", { timeout: 7000 });
    S.health = h;
    S.online = true;
    if (h.screen && h.screen.w) {
      S.screenW = h.screen.w;
      S.screenH = h.screen.h;
    }
    setPill("연결됨 · " + (h.host || "PC"), "ok");
    $("latencyPill").className = "pill ok";
    setText("connStatus", "연결됨: " + (h.host || "PC") + " · " + (h.os || "") + " · 에이전트 " + (h.agent_version || h.version || "?"));
    $("connStatus").className = "statusline ok";
    setText("agentVer", (h.agent_version || h.version || "?") + " (" + (h.version || "?") + ")");
    var major = parseInt(String(h.version || "0").split(".")[0], 10) || 0;
    var legacy = $("legacyBox");
    if (legacy) legacy.classList.toggle("hide", major >= 3);
    setText("agentHost", h.host || "–");
    renderAsideInfo(h);
    setText("infoUrl", S.url);
    setText("dashHost", h.host || "–");
    var saveDir = h.upload_dir || h.downloads;
    if (saveDir) setText("upWhere", "저장 위치: " + saveDir);
    return h;
  }

  async function connect(manual) {
    if (S.connecting) return;
    S.connecting = true;
    try {
      if (manual) S.url = String(manual).trim().replace(/\/+$/, "");
      if (!S.url) {
        setPill("주소 찾는 중…", "warn");
        try {
          S.url = await fetchEndpoint();
          store.set("url", S.url);
        } catch (e) {
          setPill("PC 꺼짐 · 대기", "warn");
          showEmpty(e.message);
          scheduleReconnect();
          return;
        }
      }
      setPill("연결 확인 중…", "warn");
      try {
        await health();
      } catch (e) {
        // 저장한 주소가 낡았으면 주소 저장소에서 새 주소를 한 번 더 찾는다.
        try {
          var fresh = await fetchEndpoint();
          if (fresh && fresh !== S.url) {
            S.url = fresh;
            store.set("url", S.url);
            await health();
          } else { throw e; }
        } catch (e2) {
          S.online = false;
          setPill("연결 안 됨", "err");
          $("connStatus").className = "statusline err";
          setText("connStatus", e2.message || e.message || "연결 실패");
          showEmpty(e2.message || e.message);
          scheduleReconnect();
          return;
        }
      }
      var major = parseInt(String((S.health.version || "0")).split(".")[0], 10) || 0;
      if (major >= 3) {
        showEmpty("");
        openWS();
        if (S.fps) startHttpLoop(); else stopHttpLoop();
      } else {
        S.wsReady = false;
        setPill("에이전트 업데이트 필요", "warn");
        showEmpty("PC 에이전트가 " + (S.health.version || "2.2") + "예요. 설정 → PC 에이전트에서 새 파일을 한 번만 덮어쓰면 바로 연결돼요.");
      }
      loadWindows();
    } finally {
      S.connecting = false;
    }
  }

  // 끊기면 2~5초 간격으로 계속 다시 붙는다. 포기하지 않고, 매번 새 터널 주소도 확인한다.
  var RECONNECT_STEPS = [1500, 2000, 2500, 3000, 3500, 4000, 5000];
  function scheduleReconnect() {
    clearTimeout(S.reconnectTimer);
    var wait = RECONNECT_STEPS[Math.min(S.reconnectStep, RECONNECT_STEPS.length - 1)];
    S.reconnectStep += 1;
    S.reconnectTimer = setTimeout(async function () {
      S.reconnectTimer = 0;
      if (document.hidden) { scheduleReconnect(); return; }
      await refreshEndpoint();
      connect();
    }, Math.max(1000, Math.min(5000, wait)));
  }

  /* ------------------------------------------------------------ WebSocket */
  function openWS() {
    closeWS();
    if (!S.url) return;
    var wsUrl = S.url.replace(/^http/, "ws") + "/ws?token=" + encodeURIComponent(S.token);
    var ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { startHttpLoop(); return; }
    ws.binaryType = "blob";
    S.ws = ws;
    var guard = setTimeout(function () { try { ws.close(); } catch (e) {} }, 6000);
    ws.onopen = function () {
      clearTimeout(guard);
      S.wsReady = true;
      S.wsFails = 0;
      S.online = true;
      setOnline(true);
      sendCfg();
      startPing();
      stopHttpLoop();
      $("shotInfo").textContent = "실시간 직통 · " + (S.mode === "turbo" ? "터보" : S.mode === "balanced" ? "균형" : "선명");
    };
    ws.onmessage = function (ev) {
      if (typeof ev.data === "string") { handleWsJson(ev.data); return; }
      applyBlob(ev.data);
    };
    ws.onclose = function () {
      S.wsReady = false;
      S.pingSent = 0;
      stopPing();
      S.wsFails = (S.wsFails || 0) + 1;
      if (S.online) startHttpLoop();
      if (S.wsFails >= 3) setPill("HTTP 모드 · 재연결 중", "warn");
      // 직통이 끊겨도 HTTP 로 화면을 계속 받으면서 계속 다시 붙는다.
      scheduleReconnect();
    };
    ws.onerror = function () {};
  }

  function closeWS() {
    if (S.ws) {
      try { S.ws.onclose = null; S.ws.close(); } catch (e) {}
      S.ws = null;
    }
    S.wsReady = false;
  }

  function sendCfg() {
    if (!S.wsReady || !S.ws || S.ws.readyState !== 1) return;
    try {
      S.ws.send(JSON.stringify({
        t: "cfg",
        mode: S.mode,
        fps: S.fps || 0,
        paused: !screenVisible() || !S.fps
      }));
    } catch (e) {}
  }

  function handleWsJson(text) {
    var m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || !m.t) return;
    if (m.t === "hello") {
      $("agentVer").textContent = (m.agent_version || m.version || "?") + " (" + (m.version || "?") + ")";
      return;
    }
    if (m.t === "stat") {
      renderStat(m);
      return;
    }
    if (m.t === "pong") {
      if (m.ts) {
        S.latency = Math.max(1, Date.now() - Number(m.ts));
        $("latencyPill").textContent = S.latency + " ms";
      }
      return;
    }
    if (m.t === "act_result") {
      if (m.ms != null) {
        S.latency = m.ms;
        $("latencyPill").textContent = m.ms + " ms";
      }
      if (m.ok === false && m.error) toast(m.error, true);
      var r = m.result || {};
      // 손가락이 패드 위에 있는 동안은 늦게 온 서버 좌표로 커서 표시가 되돌아가지 않게 함
      if (typeof r.x === "number" && S.screenW && !PAD.on) {
        S.curX = r.x; S.curY = r.y;
        setGhost(r.x / Math.max(1, S.screenW - 1), r.y / Math.max(1, S.screenH - 1));
      }
      return;
    }
    if (m.t === "cfg") return;
  }

  function startPing() {
    stopPing();
    S.pingTimer = setInterval(function () {
      if (!S.wsReady || !S.ws || S.ws.readyState !== 1) return;
      try { S.ws.send(JSON.stringify({ t: "ping", ts: Date.now() })); } catch (e) {}
    }, 4000);
  }
  function stopPing() {
    if (S.pingTimer) { clearInterval(S.pingTimer); S.pingTimer = 0; }
  }

  /* ------------------------------------------------------------ 프레임 */
  function applyBlob(blob) {
    var url = URL.createObjectURL(blob);
    var prev = S.objUrl;
    S.objUrl = url;
    var img = $("screen");
    img.src = url;
    S.lastFrame = performance.now();
    S.frames += 1;
    if (prev) setTimeout(function () { try { URL.revokeObjectURL(prev); } catch (e) {} }, 2500);
  }

  function b64ToBlob(b64) {
    var bin = atob(b64);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: "image/jpeg" });
  }

  function applyB64(b64, w, h) {
    if (!b64) return;
    if (w && h) { S.imgW = w; S.imgH = h; }
    applyBlob(b64ToBlob(b64));
  }

  function showEmpty(msg) {
    var box = $("screenEmpty");
    if (!msg) { box.classList.add("hide"); return; }
    box.classList.remove("hide");
    setText("emptyTitle", S.online ? "화면을 기다리는 중이에요" : "PC에 연결하는 중이에요");
    if (msg) setText("emptySub", msg);
  }

  var img = $("screen");
  img.addEventListener("load", function () {
    showEmpty("");
    if (img.naturalWidth && img.naturalHeight) {
      S.imgW = img.naturalWidth;
      S.imgH = img.naturalHeight;
      var w = img.naturalWidth, h = img.naturalHeight;
      $("shotInfo").textContent = w + "×" + h + " · " +
        new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      if (!S.screenW) { S.screenW = w; S.screenH = h; }
    }
    if (!S.online) setOnline(true);
  });
  img.addEventListener("error", function () {
    if (!S.online) showEmpty("화면을 받지 못했어요. PC가 꺼졌거나 주소가 바뀌었을 수 있어요.");
  });

  /* ------------------------------------------------------------ HTTP 프레임 루프 */
  function startHttpLoop() {
    if (S.httpTimer || S.wsReady) return;
    httpTick();
  }
  function stopHttpLoop() {
    if (S.httpTimer) { clearTimeout(S.httpTimer); S.httpTimer = 0; }
  }
  async function httpTick() {
    S.httpTimer = 0;
    if (S.wsReady || !S.url) return;
    if (!screenVisible() || !S.fps) {
      if (!S.paused) { S.paused = true; }
      return;
    }
    S.paused = false;
    var t0 = performance.now();
    try {
      var r = await api("/screenshot?mode=" + encodeURIComponent(S.mode) + "&since=" + encodeURIComponent(S.hash), { timeout: 9000 });
      S.online = true;
      if (r.hash) S.hash = r.hash;
      if (r.unchanged) {
        $("shotInfo").textContent = (S.imgW || r.w) + "×" + (S.imgH || r.h) + " · 변화 없음 · " + Math.round(performance.now() - t0) + "ms";
      } else if (r.image_b64) {
        S.frames += 1;
        S.lastFrame = performance.now();
        applyB64(r.image_b64, r.w, r.h);
      }
      setPill("연결됨 · " + (S.health.host || "PC"), "ok");
    } catch (e) {
      if (/없는 경로|not found|404/i.test(e.message || "")) {
        setPill("에이전트 업데이트 필요", "warn");
        showEmpty("PC 에이전트가 예전 버전이에요. 설정 → PC 에이전트에서 새 파일을 한 번만 덮어써 주세요.");
        return;
      }
      S.online = false;
      setPill("연결 끊김", "err");
      showEmpty(e.message);
      scheduleReconnect();
    }
    var gap = Math.max(120, 1000 / Math.max(0.3, S.fps));
    if (!document.hidden && screenVisible()) S.httpTimer = setTimeout(httpTick, gap);
  }

  /* ------------------------------------------------------------ 상태 표시 */
  function renderStat(d) {
    if (d.cpu != null) {
      $("vCpu").innerHTML = Math.round(d.cpu) + "<small>%</small>";
      setBar("barCpu", d.cpu);
    }
    if (d.ram != null) {
      $("vRam").innerHTML = Math.round(d.ram) + "<small>%</small>";
      setBar("barRam", d.ram);
      setText("tRam", (d.ram_used != null ? d.ram_used : "?") + " / " + (d.ram_total != null ? d.ram_total : "?") + " GB");
    }
    if (d.battery_present) {
      $("vBat").innerHTML = (d.battery != null ? d.battery : "?") + "<small>%</small>";
      setBar("barBat", d.battery);
      setText("tBat", d.plugged ? "충전 중" : "배터리");
    } else if (d.battery_present === false) {
      $("vBat").textContent = "없음";
      $("tBat").textContent = "데스크톱";
      $("chipBat").classList.remove("warn", "err");
    }
    if (d.window != null) {
      setText("vWin", d.window || "–");
      setText("tWin", d.proc || "");
    }
    if (d.capture_error) {
      $("shotInfo").textContent = "캡처 불가: " + d.capture_error;
    }
    S.framesLabel = d.mode;
  }

  function renderSys(info) {
    var flat = {
      cpu: info.cpu && info.cpu.percent,
      ram: info.ram && info.ram.percent,
      ram_used: info.ram && info.ram.used_gb,
      ram_total: info.ram && info.ram.total_gb,
      battery: info.battery && info.battery.percent,
      battery_present: info.battery && info.battery.present,
      plugged: info.battery && info.battery.plugged,
      window: info.window && info.window.title,
      proc: info.window && info.window.proc
    };
    renderStat(flat);
    if (info.disk) {
      $("vDisk").innerHTML = Math.round(info.disk.percent || 0) + "<small>%</small>";
      setBar("barDisk", info.disk.percent);
      setText("tDisk", "여유 " + (info.disk.free_gb || 0) + " GB");
    }
    if (info.screen && info.screen.w) { S.screenW = info.screen.w; S.screenH = info.screen.h; }
    if (info.host) {
      setText("dashHost", info.host);
      var up = info.uptime ? Math.floor(info.uptime / 3600) + "시간 " + Math.floor((info.uptime % 3600) / 60) + "분" : "";
      var parts = [info.host, info.os || "", up ? "켜진 지 " + up : "", info.screen ? info.screen.w + "×" + info.screen.h : ""];
      $("hostLine").innerHTML = parts.filter(Boolean).map(function (p) { return "<span>" + esc(p) + "</span>"; }).join("<span>·</span>");
      setText("dashAge", "LIVE");
    }
    if (info.optimize) renderOpt(info.optimize);
    if (info.ram && Number(info.ram.percent) >= 88) setText("optFreed", "RAM " + info.ram.percent + "% · 정리를 권해요");
  }

  async function loadSysinfo() {
    if (!S.url) return;
    try {
      var info = await api("/sysinfo", { timeout: 9000 });
      renderSys(info);
      setOnline(true);
    } catch (e) {
      // 상태 조회 실패는 연결 끊김으로 단정하지 않는다(프레임이 오고 있으면 살아 있는 것).
    }
  }

  /* ---- 과부하 자동 완화 ---- */
  var OPT = { auto: true };

  function renderOpt(o) {
    if (!o) return;
    OPT.auto = !!o.auto;
    setText("optState", (o.auto ? "자동 정리 켜짐" : "자동 정리 꺼짐") +
      (o.last_at_text ? " · 마지막 " + o.last_at_text : " · 기록 없음") +
      (o.runs ? " · " + o.runs + "회" : ""));
    $("btnOptAuto").textContent = o.auto ? "자동 정리 끄기" : "자동 정리 켜기";
    setText("optFreed", o.busy ? "정리 중…" : (o.last_summary || ""));
    var log = $("optLog");
    var rows = (o.history || []).slice(-4).reverse();
    if (rows.length) {
      log.classList.remove("hide");
      log.textContent = rows.map(function (h) {
        return h.time + " · " + h.reason + " · " + h.summary + (h.ram == null ? "" : " · RAM " + h.ram + "%");
      }).join("\n");
    } else {
      log.classList.add("hide");
      log.textContent = "";
    }
  }

  async function optimizeNow() {
    if (!S.url) { toast("PC에 연결해 주세요.", true); return; }
    var btn = $("btnOptimize");
    btn.disabled = true;
    btn.textContent = "정리하는 중…";
    try {
      var r = await api("/optimize", { method: "POST", timeout: 25000, body: { action: "run", reason: "지금 정리" } });
      renderOpt(r.optimize);
      toast("정리했어요 · " + (r.summary || ""));
      loadSysinfo();
    } catch (e) {
      toast(errText(e.message), true);
    }
    btn.disabled = false;
    btn.textContent = "지금 메모리·CPU 정리";
  }

  async function toggleOptAuto() {
    if (!S.url) { toast("PC에 연결해 주세요.", true); return; }
    try {
      var r = await api("/optimize", { method: "POST", timeout: 12000, body: { action: "auto", auto: !OPT.auto } });
      renderOpt(r.optimize);
      toast(OPT.auto ? "자동 정리를 켰어요" : "자동 정리를 껐어요");
    } catch (e) {
      toast(errText(e.message), true);
    }
  }

  $("btnOptimize").addEventListener("click", optimizeNow);
  $("btnOptAuto").addEventListener("click", toggleOptAuto);

  /* ------------------------------------------------------------ 탭 */
  var WIDE = window.matchMedia("(min-width:1080px)");
  function setTab(name) {
    document.body.dataset.tab = name;
    var btns = document.querySelectorAll("#tabs button");
    for (var i = 0; i < btns.length; i += 1) btns[i].classList.toggle("on", btns[i].dataset.tab === name);
    var panes = document.querySelectorAll(".pane");
    for (var j = 0; j < panes.length; j += 1) panes[j].classList.toggle("active", panes[j].id === "pane-" + name);
    if (WIDE.matches) {
      if (name === "screen") window.scrollTo({ top: 0, behavior: "smooth" });
      else {
        var el = $("pane-" + name);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    } else {
      window.scrollTo(0, 0);
    }
    if (name === "windows") loadWindows();
    if (name === "settings") loadSysinfo();
    if (name === "files" && !$("fileList").dataset.loaded) loadFiles(S.files.root, S.files.path);
    if (!S.models.length) loadModels(false);
    syncStreamState();
  }
  document.querySelectorAll("#tabs button").forEach(function (b) {
    b.addEventListener("click", function () { setTab(b.dataset.tab); });
  });
  WIDE.addEventListener("change", function () { setTab(document.body.dataset.tab || "screen"); });

  function screenVisible() {
    if (WIDE.matches) return !document.hidden;
    return document.body.dataset.tab === "screen" && !document.hidden;
  }
  function syncStreamState() {
    var want = screenVisible() && S.fps > 0;
    if (S.wsReady && S.ws && S.ws.readyState === 1) {
      try { S.ws.send(JSON.stringify({ t: want ? "resume" : "pause" })); } catch (e) {}
    }
    if (!want) stopHttpLoop();
    else if (!S.wsReady && S.online) startHttpLoop();
  }
  document.addEventListener("visibilitychange", function () {
    syncStreamState();
    if (!document.hidden && !S.wsReady && S.online) openWS();
  });

  /* ------------------------------------------------------------ 화면 조작 */
  var wrap = $("screenWrap");
  var ghost = $("ghost");
  var rippleA = $("rippleA");
  var rippleB = $("rippleB");
  var dragLine = $("dragLine");

  function imgArea() {
    var r = img.getBoundingClientRect();
    var wr = wrap.getBoundingClientRect();
    var nw = img.naturalWidth || 16, nh = img.naturalHeight || 9;
    if (!r.width || !r.height) return null;
    var scale = Math.min(r.width / nw, r.height / nh);
    var dw = nw * scale, dh = nh * scale;
    return {
      ox: r.left - wr.left + wrap.scrollLeft + (r.width - dw) / 2,
      oy: r.top - wr.top + wrap.scrollTop + (r.height - dh) / 2,
      dw: dw, dh: dh
    };
  }

  function relPoint(ev) {
    var r = img.getBoundingClientRect();
    var nw = img.naturalWidth, nh = img.naturalHeight;
    if (!nw || !nh || !r.width || !r.height) return null;
    var scale = Math.min(r.width / nw, r.height / nh);
    var dw = nw * scale, dh = nh * scale;
    var ox = r.left + (r.width - dw) / 2;
    var oy = r.top + (r.height - dh) / 2;
    var x = ev.clientX - ox, y = ev.clientY - oy;
    if (x < 0 || y < 0 || x > dw || y > dh) return null;
    return { rx: x / dw, ry: y / dh, cx: ev.clientX, cy: ev.clientY };
  }

  var ghostTimer = 0;
  function setGhost(fx, fy) {
    var m = imgArea();
    if (!m) return;
    ghost.style.left = (m.ox + fx * m.dw) + "px";
    ghost.style.top = (m.oy + fy * m.dh) + "px";
    ghost.classList.add("show");
    clearTimeout(ghostTimer);
    ghostTimer = setTimeout(function () { ghost.classList.remove("show"); }, 1800);
  }

  function ripple(p, which) {
    var el = which === "b" ? rippleB : rippleA;
    var wr = wrap.getBoundingClientRect();
    el.style.left = (p.cx - wr.left + wrap.scrollLeft) + "px";
    el.style.top = (p.cy - wr.top + wrap.scrollTop) + "px";
    el.classList.remove("show");
    void el.offsetWidth;
    el.classList.add("show");
    setTimeout(function () { el.classList.remove("show"); }, 700);
  }

  function drawDragLine(a, b) {
    var wr = wrap.getBoundingClientRect();
    var x1 = a.cx - wr.left + wrap.scrollLeft, y1 = a.cy - wr.top + wrap.scrollTop;
    var x2 = b.cx - wr.left + wrap.scrollLeft, y2 = b.cy - wr.top + wrap.scrollTop;
    var len = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1));
    var ang = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
    dragLine.style.left = x1 + "px";
    dragLine.style.top = y1 + "px";
    dragLine.style.width = Math.max(1, len) + "px";
    dragLine.style.transform = "rotate(" + ang + "deg)";
    dragLine.classList.add("show");
    setTimeout(function () { dragLine.classList.remove("show"); }, 800);
  }

  function sendAct(obj) {
    // AI가 조작 중인데 사용자가 화면·패드·버튼을 직접 만지면, 그 화면은 사용자의 것이므로 AI를 멈춘다.
    if (S.ai.running && !S.ai.paused) aiPause("직접 조작해서 잠깐 멈췄어요 · [재개]를 누르면 이 화면에서 이어서 해요");
    if (!S.url) { toast("먼저 PC에 연결해 주세요.", true); return; }
    obj.mode = obj.mode || S.mode;
    if (S.wsReady && S.ws && S.ws.readyState === 1) {
      obj.id = ++S.actId;
      try { S.ws.send(JSON.stringify(Object.assign({ t: "act" }, obj))); return; } catch (e) {}
    }
    actHttp(obj).catch(function (e) { toast(e.message || "조작 실패", true); });
  }

  async function actHttp(obj) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 9000) : 0;
    try {
      var res = await fetch(S.url + "/act?fmt=jpeg", {
        method: "POST",
        headers: { "Authorization": "Bearer " + S.token, "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ mode: S.mode }, obj)),
        cache: "no-store",
        signal: ctrl ? ctrl.signal : undefined
      });
      var ctype = res.headers.get("Content-Type") || "";
      if (res.ok && ctype.indexOf("image") >= 0) {
        var blob = await res.blob();
        applyBlob(blob);
        var h = res.headers.get("X-Image-Hash");
        if (h) S.hash = h;
        var ms = res.headers.get("X-Act-Ms");
        if (ms) { S.latency = Number(ms); $("latencyPill").textContent = ms + " ms"; }
        S.online = true;
        showEmpty("");
        return { ok: true };
      }
      var data = {};
      try { data = await res.json(); } catch (e) { data = {}; }
      // 이미지 없이 JSON 만 오는 경우(에이전트 dry-run 등)도 성공으로 본다.
      if (res.ok && data && data.ok !== false) {
        S.online = true;
        return data;
      }
      throw new Error(data.error || ("조작 실패 (HTTP " + res.status + ")"));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ---- 화면 터치 제스처 (정밀) ---- */
  var TP = {
    pointers: new Map(),
    start: null, last: null, t0: 0, moved: 0,
    dragging: false, longFired: false, longTimer: 0,
    two: false, twoY: 0, twoMoved: 0, twoT0: 0, scrAcc: 0, scrTimer: 0,
    moveTimer: 0, lastMove: 0, lastTapAt: 0
  };
  var LONG_PRESS = 350;
  var DRAG_START = 6;

  function applyTouchAction() {
    wrap.style.touchAction = S.zoom > 1 ? "pan-x pan-y" : "none";
  }

  function twoAvgScreenY() {
    var sum = 0, n = 0;
    TP.pointers.forEach(function (p) { sum += p.y; n += 1; });
    return n ? sum / n : 0;
  }

  function cancelLongPress() {
    clearTimeout(TP.longTimer);
    TP.longTimer = 0;
  }

  function screenDragStart(p) {
    TP.dragging = true;
    sendAct({ type: "move", rx: p.rx, ry: p.ry });
    sendAct({ type: "mouse_btn", button: "left", action: "down" });
    haptic(12);
    setGhost(p.rx, p.ry);
  }
  function screenDragMove(p) {
    var now = Date.now();
    if (now - TP.lastMove < 28) { TP.last = p; return; }
    TP.lastMove = now;
    sendAct({ type: "move", rx: p.rx, ry: p.ry });
    setGhost(p.rx, p.ry);
  }
  function screenDragEnd() {
    if (!TP.dragging) return;
    TP.dragging = false;
    sendAct({ type: "mouse_btn", button: "left", action: "up" });
    haptic(8);
  }

  wrap.addEventListener("pointerdown", function (ev) {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    var p = relPoint(ev);
    if (!p) return;
    if (ev.pointerType !== "mouse") ev.preventDefault();
    try { wrap.setPointerCapture(ev.pointerId); } catch (e) {}
    TP.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    ripple(p, "a");
    setGhost(p.rx, p.ry);

    if (TP.pointers.size === 1) {
      TP.start = p; TP.last = p; TP.t0 = Date.now(); TP.moved = 0;
      TP.dragging = false; TP.longFired = false; TP.two = false;
      cancelLongPress();
      TP.longTimer = setTimeout(function () {
        if (TP.dragging || TP.moved >= DRAG_START || TP.pointers.size !== 1) return;
        TP.longFired = true;
        ripple(TP.start, "b");
        sendAct({ type: "mouse_btn", button: "right", action: "click" });
        haptic(30);
      }, LONG_PRESS);
    } else if (TP.pointers.size === 2) {
      cancelLongPress();
      if (TP.dragging) screenDragEnd();
      TP.two = true;
      TP.twoY = twoAvgScreenY();
      TP.twoMoved = 0;
      TP.twoT0 = Date.now();
      TP.scrAcc = 0;
    }
  });

  wrap.addEventListener("pointermove", function (ev) {
    if (!TP.pointers.has(ev.pointerId)) return;
    if (ev.pointerType !== "mouse") ev.preventDefault();
    TP.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (TP.two && TP.pointers.size >= 2) {
      var y = twoAvgScreenY();
      var d = y - TP.twoY;
      TP.twoY = y;
      TP.twoMoved += Math.abs(d);
      TP.scrAcc += d * 12;
      if (!TP.scrTimer) {
        TP.scrTimer = setTimeout(function () { TP.scrTimer = 0; flushScreenScroll(); }, 28);
      }
      return;
    }

    if (!TP.start || ev.pointerId !== TP.pointers.keys().next().value) return;
    var p = relPoint(ev);
    if (!p) return;
    var step = Math.abs(p.cx - TP.last.cx) + Math.abs(p.cy - TP.last.cy);
    TP.moved += step;
    TP.last = p;
    if (!TP.dragging && TP.moved >= DRAG_START) {
      cancelLongPress();
      screenDragStart(TP.start);
    }
    if (TP.dragging) screenDragMove(p);
  });

  function flushScreenScroll() {
    var dy = Math.round(TP.scrAcc);
    if (!dy) return;
    TP.scrAcc -= dy;
    if (S.wsReady && S.ws && S.ws.readyState === 1) {
      try { S.ws.send(JSON.stringify({ t: "act", id: ++S.actId, type: "scroll", dy: dy })); return; } catch (e) {}
    }
    actHttp({ type: "scroll", dy: dy }).catch(function () {});
  }

  function screenRelease(ev, canceled) {
    if (ev && ev.pointerId != null) TP.pointers.delete(ev.pointerId);
    if (ev && ev.pointerType !== "mouse") { try { ev.preventDefault(); } catch (e) {} }
    cancelLongPress();

    if (TP.pointers.size === 1 && TP.two) {
      TP.two = false;
      var rest = null;
      TP.pointers.forEach(function (q, id) { rest = { id: id, x: q.x, y: q.y }; });
      if (rest) {
        TP.start = null; TP.moved = 999;
      }
      return;
    }
    if (TP.pointers.size > 0) return;

    if (TP.two) {
      flushScreenScroll();
      clearTimeout(TP.scrTimer); TP.scrTimer = 0;
      TP.two = false;
    }

    if (TP.dragging) { screenDragEnd(); }
    else if (!TP.longFired && TP.start && TP.moved < DRAG_START && !canceled) {
      var p = TP.last || TP.start;
      var now = Date.now();
      var isDouble = now - TP.lastTapAt < 320 &&
        Math.abs(p.cx - (TP.lastTapCx || 0)) < 30 && Math.abs(p.cy - (TP.lastTapCy || 0)) < 30;
      var button = S.tap || "left";
      if (isDouble) {
        // 첫 탭이 이미 좌클릭으로 들어갔으므로 두 번째 탭까지 같은 자리에서 빠르게 오면
        // Windows 가 더블클릭으로 이어 받는다. (더블 모드면 두 번을 한 번에 보낸다)
        if (button === "double") button = "double";
        TP.lastTapAt = 0;
      } else {
        TP.lastTapAt = now; TP.lastTapCx = p.cx; TP.lastTapCy = p.cy;
      }
      sendAct({ type: "click", rx: p.rx, ry: p.ry, button: button });
      haptic(8);
    }
    TP.start = null;
    TP.moved = 0;
    TP.longFired = false;
  }

  wrap.addEventListener("pointerup", function (ev) { screenRelease(ev, false); });
  wrap.addEventListener("pointercancel", function (ev) { screenRelease(ev, true); });
  wrap.addEventListener("contextmenu", function (ev) { ev.preventDefault(); });
  ["touchstart", "touchmove", "touchend"].forEach(function (name) {
    wrap.addEventListener(name, function (ev) {
      if (S.zoom <= 1 && ev.cancelable) ev.preventDefault();
    }, { passive: false });
  });

  /* ------------------------------------------------------------ 키 */
  var KEYS = [
    ["Win", ["win"]], ["Esc", ["esc"]], ["Tab", ["tab"]], ["Enter", ["enter"]], ["⌫", ["backspace"]],
    ["Del", ["delete"]], ["↑", ["up"]], ["↓", ["down"]], ["←", ["left"]], ["→", ["right"]],
    ["F5", ["f5"]], ["Ctrl+C", ["ctrl", "c"]], ["Ctrl+V", ["ctrl", "v"]], ["Ctrl+X", ["ctrl", "x"]],
    ["Ctrl+Z", ["ctrl", "z"]], ["Ctrl+A", ["ctrl", "a"]], ["Ctrl+W", ["ctrl", "w"]],
    ["Alt+Tab", ["alt", "tab"]], ["Alt+F4", ["alt", "f4"]], ["Win+D", ["win", "d"]]
  ];
  (function buildKeys() {
    var box = $("keyBar");
    KEYS.forEach(function (k) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = k[0];
      b.addEventListener("click", function () {
        sendAct({ type: "hotkey", keys: k[1] });
        haptic();
      });
      box.appendChild(b);
    });
  })();

  /* ------------------------------------------------------------ 마우스 패드 */
  var pad = $("pad"), padDot = $("padDot"), padPos = $("padPos");
  var PAD = {
    on: false, id: null, pointers: new Map(), lastX: 0, lastY: 0, accX: 0, accY: 0,
    moved: 0, t0: 0, timer: 0, raf: 0, sending: false, lock: false, longTimer: 0, longFired: false,
    lastTapAt: 0, tapTimer: 0,
    scroll: false, scrAcc: 0, scrTimer: 0, twoY: 0, twoMoved: 0, twoT0: 0,
    lastT: 0, vel: -1
  };

  // 속도(px/ms) → 가속 배율. 천천히는 0.72x 로 정밀하게, 빠르게는 최대 2.4x 로 시원하게 (끊김 없는 연속 곡선)
  function padAccel(v) { return 0.72 + 1.68 * (1 - Math.exp(-(v * v) / 1.2)); }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function padGain() { return clamp(Number(S.padSens) || 2.2, 1, 4); }

  function schedulePadFlush() {
    if (S.wsReady && S.ws && S.ws.readyState === 1) {
      if (PAD.raf) return;
      PAD.raf = requestAnimationFrame(function () { PAD.raf = 0; flushPad(); });
      return;
    }
    if (PAD.timer) return;
    PAD.timer = setTimeout(function () { PAD.timer = 0; flushPad(); }, 18);
  }

  function sendMove(dx, dy) {
    if (S.wsReady && S.ws && S.ws.readyState === 1) {
      try {
        S.ws.send(JSON.stringify({ t: "act", id: ++S.actId, type: "move", dx: dx, dy: dy }));
        return;
      } catch (e) {}
    }
    if (PAD.sending) { PAD.accX += dx; PAD.accY += dy; return; }
    PAD.sending = true;
    actHttp({ type: "move", dx: dx, dy: dy }).catch(function () {}).then(function () {
      PAD.sending = false;
      if (Math.abs(PAD.accX) >= 1 || Math.abs(PAD.accY) >= 1) schedulePadFlush();
    });
  }

  function flushPad() {
    var dx = Math.round(PAD.accX), dy = Math.round(PAD.accY);
    if (!dx && !dy) return;
    PAD.accX -= dx; PAD.accY -= dy;
    if (S.screenW) {
      S.curX = clamp(S.curX + dx, 0, S.screenW - 1);
      S.curY = clamp(S.curY + dy, 0, S.screenH - 1);
      setGhost(S.curX / Math.max(1, S.screenW - 1), S.curY / Math.max(1, S.screenH - 1));
    }
    sendMove(dx, dy);
  }

  function flushScroll() {
    var dy = Math.round(PAD.scrAcc);
    if (!dy) return;
    PAD.scrAcc -= dy;
    if (S.wsReady && S.ws && S.ws.readyState === 1) {
      try { S.ws.send(JSON.stringify({ t: "act", id: ++S.actId, type: "scroll", dy: dy })); return; } catch (e) {}
    }
    actHttp({ type: "scroll", dy: dy }).catch(function () {});
  }

  function padDotAt(ev) {
    var r = pad.getBoundingClientRect();
    padDot.style.left = (ev.clientX - r.left) + "px";
    padDot.style.top = (ev.clientY - r.top) + "px";
    padDot.classList.add("show");
  }

  function twoAvgY() {
    var sum = 0, n = 0;
    PAD.pointers.forEach(function (p) { sum += p.y; n += 1; });
    return n ? sum / n : 0;
  }

  pad.addEventListener("pointerdown", function (ev) {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    if (ev.pointerType !== "mouse") ev.preventDefault();
    PAD.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    try { pad.setPointerCapture(ev.pointerId); } catch (e) {}
    pad.classList.add("on");
    if (PAD.pointers.size === 1) {
      PAD.on = true; PAD.id = ev.pointerId;
      PAD.lastX = ev.clientX; PAD.lastY = ev.clientY;
      PAD.accX = 0; PAD.accY = 0; PAD.moved = 0; PAD.t0 = Date.now();
      PAD.lastT = ev.timeStamp; PAD.vel = -1;
      PAD.scroll = false;
      PAD.longFired = false;
      clearTimeout(PAD.longTimer);
      PAD.longTimer = setTimeout(function () {
        if (PAD.on && !PAD.scroll && PAD.moved < 10 && !PAD.lock) {
          PAD.longFired = true;
          sendMouse("right", "click");
          haptic(16);
        }
      }, 450);
      padDotAt(ev);
    } else if (PAD.pointers.size === 2) {
      clearTimeout(PAD.longTimer);
      PAD.scroll = true;
      PAD.scrAcc = 0;
      PAD.twoY = twoAvgY();
      PAD.twoMoved = 0;
      PAD.twoT0 = Date.now();
      padDotAt(ev);
    }
  });

  pad.addEventListener("pointermove", function (ev) {
    if (!PAD.pointers.has(ev.pointerId)) return;
    if (ev.pointerType !== "mouse") ev.preventDefault();
    PAD.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (PAD.scroll && PAD.pointers.size >= 2) {
      var y = twoAvgY();
      var d = y - PAD.twoY;
      PAD.twoY = y;
      PAD.twoMoved += Math.abs(d);
      PAD.scrAcc += d * 6;
      if (!PAD.scrTimer) {
        PAD.scrTimer = setTimeout(function () { PAD.scrTimer = 0; flushScroll(); }, 20);
      }
      padDotAt(ev);
      return;
    }

    if (!PAD.on || ev.pointerId !== PAD.id) return;
    // 브라우저가 한 프레임에 묶어 버린 중간 터치 좌표까지 모두 반영 (고주사율 폰에서 끊김 방지)
    var evs = (typeof ev.getCoalescedEvents === "function") ? ev.getCoalescedEvents() : null;
    if (!evs || !evs.length) evs = [ev];
    for (var ei = 0; ei < evs.length; ei++) {
      var e = evs[ei];
      var dx = e.clientX - PAD.lastX;
      var dy = e.clientY - PAD.lastY;
      PAD.lastX = e.clientX; PAD.lastY = e.clientY;
      if (!dx && !dy) continue;
      PAD.moved += Math.abs(dx) + Math.abs(dy);
      if (PAD.moved >= 10) clearTimeout(PAD.longTimer);
      // 시간차(dt)를 반영한 속도 → 주사율(60/120Hz)이 달라도 같은 감도
      var dt = clamp((e.timeStamp || ev.timeStamp) - PAD.lastT, 1, 50);
      PAD.lastT = e.timeStamp || ev.timeStamp;
      var v = Math.sqrt(dx * dx + dy * dy) / dt;
      PAD.vel = PAD.vel < 0 ? v : PAD.vel * 0.55 + v * 0.45;
      var g = padGain() * padAccel(PAD.vel);
      PAD.accX = clamp(PAD.accX + dx * g, -2000, 2000);
      PAD.accY = clamp(PAD.accY + dy * g, -2000, 2000);
    }
    schedulePadFlush();
    padDotAt(ev);
  });

  function padRelease(ev) {
    clearTimeout(PAD.longTimer);
    if (ev && ev.pointerId != null) PAD.pointers.delete(ev.pointerId);
    if (ev && ev.pointerType !== "mouse") { try { ev.preventDefault(); } catch (e) {} }

    if (PAD.pointers.size === 1 && PAD.scroll) {
      // 두 손가락 중 하나만 떼면 남은 손가락으로 이동 모드 복귀
      PAD.scroll = false;
      var rest = null;
      PAD.pointers.forEach(function (p, id) { rest = { id: id, x: p.x, y: p.y }; });
      if (rest) {
        PAD.on = true; PAD.id = rest.id;
        PAD.lastX = rest.x; PAD.lastY = rest.y;
        PAD.accX = 0; PAD.accY = 0; PAD.moved = 999;
      }
      return;
    }
    if (PAD.pointers.size > 0) return;

    pad.classList.remove("on");
    padDot.classList.remove("show");
    clearTimeout(PAD.timer); PAD.timer = 0;
    if (PAD.raf) { cancelAnimationFrame(PAD.raf); PAD.raf = 0; }

    if (PAD.scroll) {
      flushScroll();
      clearTimeout(PAD.scrTimer); PAD.scrTimer = 0;
      if (PAD.twoMoved < 14 && Date.now() - PAD.twoT0 < 400 && !PAD.lock) {
        sendMouse("right", "click");
      }
      PAD.scroll = false;
    } else {
      if (Math.abs(PAD.accX) >= 1 || Math.abs(PAD.accY) >= 1) flushPad();
      var tap = !PAD.longFired && PAD.moved < 10 && (Date.now() - PAD.t0) < 420 && !PAD.lock;
      if (tap) {
        var now = Date.now();
        if (now - PAD.lastTapAt < 280) {
          clearTimeout(PAD.tapTimer);
          PAD.lastTapAt = 0;
          sendMouse("left", "double");
          haptic(12);
        } else {
          PAD.lastTapAt = now;
          clearTimeout(PAD.tapTimer);
          PAD.tapTimer = setTimeout(function () {
            sendMouse("left", "click");
            haptic(8);
          }, 180);
        }
      }
    }
    PAD.on = false; PAD.id = null;
  }
  pad.addEventListener("pointerup", padRelease);
  pad.addEventListener("pointercancel", padRelease);
  pad.addEventListener("contextmenu", function (ev) { ev.preventDefault(); });
  // CSS touch-action:none 이 이미 제스처를 막으므로 touchmove 한 곳만 남겨 포인터 추적과 충돌하지 않게 함
  pad.addEventListener("touchmove", function (ev) {
    if (ev.cancelable) ev.preventDefault();
  }, { passive: false });

  function padBtn(button, action) {
    sendAct({ type: "mouse_btn", button: button, action: action });
    haptic();
  }
  function sendMouse(button, action) { padBtn(button, action); }
  $("btnPadLeft").addEventListener("click", function () { padBtn("left", "click"); });
  $("btnPadDouble").addEventListener("click", function () { padBtn("left", "double"); });
  $("btnPadRight").addEventListener("click", function () { padBtn("right", "click"); });
  $("btnPadWheelUp").addEventListener("click", function () { sendAct({ type: "scroll", dy: 420 }); });
  $("btnPadWheelDown").addEventListener("click", function () { sendAct({ type: "scroll", dy: -420 }); });
  $("btnPadDrag").addEventListener("click", function () {
    var want = !PAD.lock;
    PAD.lock = want;
    sendAct({ type: "mouse_btn", button: "left", action: want ? "down" : "up" });
    $("btnPadDrag").classList.toggle("on", want);
    pad.classList.toggle("locked", want);
    toast(want ? "드래그 고정 · 다시 누르면 놓아요" : "드래그를 놓았어요");
  });

  /* ------------------------------------------------------------ 바로가기 */
  var SC_DEFAULT = [
    { name: "eClass", url: "https://eclass3.cau.ac.kr/", ic: "🎓" },
    { name: "중앙대 포털", url: "https://mportal.cau.ac.kr/", ic: "🏫" },
    { name: "YouTube", url: "https://www.youtube.com/", ic: "▶️" }
  ];
  var SC = { list: [], editing: false };

  function loadShortcuts() {
    var raw = store.get("shortcuts", "");
    if (raw) {
      try {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          SC.list = arr.filter(function (x) { return x && x.name && x.url; }).slice(0, 9);
          return;
        }
      } catch (e) {}
    }
    SC.list = SC_DEFAULT.slice();
  }
  function saveShortcuts() { store.set("shortcuts", JSON.stringify(SC.list)); }

  function openUrl(url) {
    sendAct({ type: "open_url", url: url });
    toast("PC 브라우저에서 열어요");
    haptic();
  }

  function renderShortcuts() {
    var box = $("scList");
    box.innerHTML = "";
    box.classList.toggle("editing", SC.editing);
    SC.list.forEach(function (item, idx) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "sc";
      var ic = document.createElement("span");
      ic.className = "ic";
      ic.textContent = item.ic || "🌐";
      var nm = document.createElement("span");
      nm.textContent = item.name;
      nm.style.overflow = "hidden";
      nm.style.textOverflow = "ellipsis";
      nm.style.whiteSpace = "nowrap";
      nm.style.maxWidth = "100%";
      b.appendChild(ic);
      b.appendChild(nm);
      b.addEventListener("click", function () { if (!SC.editing) openUrl(item.url); });
      if (SC.editing) {
        var x = document.createElement("button");
        x.type = "button";
        x.className = "x";
        x.textContent = "✕";
        x.setAttribute("aria-label", item.name + " 삭제");
        x.addEventListener("click", function (ev) {
          ev.stopPropagation();
          SC.list.splice(idx, 1);
          saveShortcuts();
          renderShortcuts();
          toast("삭제했어요");
        });
        b.appendChild(x);
      }
      box.appendChild(b);
    });
    if (SC.list.length < 9) {
      var add = document.createElement("button");
      add.type = "button";
      add.className = "sc add";
      var ai = document.createElement("span");
      ai.className = "ic";
      ai.textContent = "＋";
      var an = document.createElement("span");
      an.textContent = "사이트 추가";
      add.appendChild(ai);
      add.appendChild(an);
      add.addEventListener("click", function () {
        $("scForm").classList.remove("hide");
        $("scName").focus();
      });
      box.appendChild(add);
    }
    setText("scHint", SC.list.length + "개 · 편집으로 삭제");
  }

  $("btnScEdit").addEventListener("click", function () {
    SC.editing = !SC.editing;
    $("btnScEdit").textContent = SC.editing ? "완료" : "편집";
    renderShortcuts();
  });
  $("btnScSave").addEventListener("click", function () {
    var name = $("scName").value.trim();
    var url = $("scUrl").value.trim();
    if (!name || !url) { toast("이름과 주소를 입력해 주세요.", true); return; }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    if (!/^https?:\/\/[^\s]{3,2000}$/i.test(url)) { toast("주소 형식이 올바르지 않아요.", true); return; }
    if (SC.list.length >= 9) { toast("최대 9개까지 넣을 수 있어요.", true); return; }
    SC.list.push({ name: name.slice(0, 20), url: url, ic: "🌐" });
    saveShortcuts();
    renderShortcuts();
    $("scForm").classList.add("hide");
    $("scName").value = "";
    $("scUrl").value = "";
    toast("바로가기를 추가했어요");
  });
  $("btnScCancel").addEventListener("click", function () {
    $("scForm").classList.add("hide");
  });

  /* ------------------------------------------------------------ 인터넷 열기(주소·검색어) */
  var WEB = { engine: store.get("webengine", "naver") };
  var webHintTimer = 0;

  function webEngineLabel() { return WEB.engine === "google" ? "구글" : "네이버"; }

  function webApplyEngine() {
    $("webEngineSeg").querySelectorAll("button").forEach(function (b) {
      b.classList.toggle("on", b.dataset.engine === WEB.engine);
    });
    setText("webHint", "주소는 새 탭 · 검색어는 " + webEngineLabel());
  }

  $("webEngineSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      WEB.engine = b.dataset.engine === "google" ? "google" : "naver";
      store.set("webengine", WEB.engine);
      webApplyEngine();
      haptic(4);
    });
  });

  // 주소처럼 보이면 그대로, 아니면 검색어로 PC 기본 브라우저에서 연다.
  function webTarget(raw) {
    var v = String(raw || "").trim();
    if (!v) return null;
    if (/^https?:\/\/\S+$/i.test(v)) return { url: v, kind: "url" };
    if (/^[^\s가-힣]+\.[A-Za-z]{2,}(\/\S*)?$/.test(v)) return { url: "https://" + v, kind: "url" };
    var engine = WEB.engine === "google" ? "https://www.google.com/search?q=" : "https://search.naver.com/search.naver?ie=utf-8&query=";
    return { url: engine + encodeURIComponent(v), kind: "search", query: v };
  }

  async function openWeb() {
    var raw = $("webQuery").value.trim();
    var target = webTarget(raw);
    if (!target) { $("webQuery").focus(); toast("주소나 검색어를 적어 주세요.", true); return; }
    if (!S.url) { toast("PC에 연결해 주세요.", true); return; }
    var btn = $("btnWebOpen");
    btn.disabled = true;
    $("webQuery").value = "";
    try {
      var r = await api("/open_url", { method: "POST", timeout: 12000, body: { url: target.url, engine: WEB.engine } });
      var opened = (r && r.url) || target.url;
      toast(target.kind === "search" ? "PC에서 " + webEngineLabel() + "로 \"" + target.query + "\" 검색을 열었어요" : "PC 브라우저로 열었어요");
      setText("webHint", opened.length > 42 ? opened.slice(0, 42) + "…" : opened);
      clearTimeout(webHintTimer);
      webHintTimer = setTimeout(function () {
        setText("webHint", "주소는 새 탭 · 검색어는 " + webEngineLabel());
      }, 6000);
    } catch (e) {
      toast(errText(e.message), true);
      $("webQuery").value = raw;
    }
    btn.disabled = false;
  }

  $("btnWebOpen").addEventListener("click", openWeb);
  $("webQuery").addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); openWeb(); }
  });

  /* ------------------------------------------------------------ 세그먼트 */
  function bindSeg(id, attr, fn) {
    var box = $(id);
    box.querySelectorAll("button").forEach(function (b) {
      b.addEventListener("click", function () {
        box.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
        fn(b.dataset[attr], b);
      });
    });
  }
  bindSeg("modeSeg", "mode", function (mode) {
    S.mode = mode; store.set("mode", mode); sendCfg(); refreshFrameNow();
  });
  bindSeg("fpsSeg", "fps", function (fps) {
    S.fps = Number(fps); store.set("fps", S.fps); sendCfg();
    if (S.fps) { if (!S.wsReady) startHttpLoop(); } else stopHttpLoop();
  });
  bindSeg("tapSeg", "tap", function (tap) {
    S.tap = tap; store.set("tap", tap);
    var t = { left: "좌클릭", right: "우클릭", double: "더블클릭" }[tap] || "좌클릭";
    $("tapHint").textContent = "톡 = " + t + " · 길게(0.35초) = 우클릭 · 끌기 = 드래그 · 두 손가락 = 스크롤";
    applyTouchAction();
  });

  // 저장된 값 복원
  (function restoreSegs() {
    var modeBtns = $("modeSeg").querySelectorAll("button");
    modeBtns.forEach(function (b) { b.classList.toggle("on", b.dataset.mode === S.mode); });
    var fpsBtns = $("fpsSeg").querySelectorAll("button");
    fpsBtns.forEach(function (b) { b.classList.toggle("on", Number(b.dataset.fps) === Number(S.fps)); });
    var tapBtns = $("tapSeg").querySelectorAll("button");
    tapBtns.forEach(function (b) { b.classList.toggle("on", b.dataset.tap === S.tap); });
    applyTouchAction();
    var range = $("padSensRange");
    if (range) {
      range.value = String(clamp(Number(S.padSens) || 2.2, 1, 4));
      setText("padSensVal", Number(range.value).toFixed(1) + "x");
      range.addEventListener("input", function () {
        S.padSens = Number(range.value) || 2.2;
        store.set("sens", S.padSens);
        setText("padSensVal", Number(S.padSens).toFixed(1) + "x");
      });
    }
  })();

  /* ------------------------------------------------------------ 줌 / 전체화면 */
  $("zoomSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      S.zoom = Number(b.dataset.zoom) || 1;
      $("zoomSeg").querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
      if (S.zoom > 1) {
        wrap.classList.add("zoom");
        img.style.width = (S.zoom * 100) + "%";
        img.style.height = "auto";
      } else {
        wrap.classList.remove("zoom");
        img.style.width = "100%";
        img.style.height = "100%";
      }
      applyTouchAction();
    });
  });

  function setFull(on) {
    var stage = $("screenStage");
    stage.classList.toggle("fs", on);
    $("btnFsClose").style.display = on ? "block" : "none";
    document.documentElement.style.overflow = on ? "hidden" : "";
    if (!on) {
      try { if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen(); } catch (e) {}
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
    }
  }
  async function goFullscreen(landscape) {
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch (e) {}
    if (landscape) {
      try { if (screen.orientation && screen.orientation.lock) await screen.orientation.lock("landscape"); } catch (e) {}
    }
    setFull(true);
  }
  $("btnFull").addEventListener("click", function () { goFullscreen(false); });
  $("btnLand").addEventListener("click", function () { goFullscreen(true); toast("가로 전체화면"); });
  $("btnFsClose").addEventListener("click", function () { setFull(false); });

  /* ------------------------------------------------------------ 창 */
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // 방금 닫은 창은 Windows 가 잠시 더 보고해도 목록에 다시 나타나지 않게 한다.
  var winClosed = {};
  function markWinClosed(id) { winClosed[String(id)] = Date.now(); }
  function winClosedRecently(id) {
    var t = winClosed[String(id)];
    if (!t) return false;
    if (Date.now() - t > 3000) { delete winClosed[String(id)]; return false; }
    return true;
  }

  async function winAction(id, action, okMsg) {
    try {
      await api("/window_action", { method: "POST", body: { id: id, action: action }, timeout: 6000 });
      if (okMsg) toast(okMsg);
      setTimeout(loadWindows, 250);
    } catch (e) {
      toast(errText(e.message) || "창 조작에 실패했어요.", true);
    }
  }

  async function loadWindows() {
    var box = $("winList");
    if (!S.url) {
      box.innerHTML = "";
      box.appendChild(el("div", "empty", "PC에 연결하는 중이에요. 잠시 후 새로고침을 눌러 주세요."));
      if (!S.connecting) {
        refreshEndpoint().then(function () { connect(); });
      }
      return;
    }
    try {
      var d = await api("/windows", { timeout: 8000 });
      var list = (d.windows || []).filter(function (w) { return !winClosedRecently(w.id); });
      setText("winCount", list.length + "개");
      box.innerHTML = "";
      if (!list.length) {
        box.appendChild(el("div", "empty", d.note || "보이는 창이 없어요."));
        return;
      }
      list.forEach(function (w) {
        var row = el("div", "item" + (w.fore ? " fore" : "") + (w.min ? " min" : ""));
        var main = el("div", "main");
        var t = el("div", "t", w.title || "(제목 없음)");
        t.title = w.title || "";
        var s = el("div", "s", (w.proc || "?") + (w.pid ? " · PID " + w.pid : ""));
        main.appendChild(t);
        main.appendChild(s);
        var tag = el("span", "tag" + (w.fore ? " on" : ""), w.fore ? "앞" : (w.min ? "최소화" : ""));
        var acts = el("div", "act");
        var go = el("button", "small primary", "전환");
        go.addEventListener("click", function () {
          winAction(w.id, "focus", "창을 앞으로 가져왔어요");
        });
        var min = el("button", "small", "최소화");
        min.addEventListener("click", function () {
          winAction(w.id, "minimize", "창을 최소화했어요");
        });
        var close = el("button", "small danger", "닫기");
        close.addEventListener("click", function () {
          // 확인 팝업 없이 바로 닫고, 목록에서도 즉시 지운다.
          close.disabled = true;
          close.textContent = "닫는 중…";
          markWinClosed(w.id);
          winAction(w.id, "close", "창을 닫았어요");
          row.classList.add("gone");
          setTimeout(function () {
            if (row.parentNode) row.parentNode.removeChild(row);
            var left = $("winList").querySelectorAll(".item").length;
            setText("winCount", left + "개");
          }, 120);
        });
        acts.appendChild(tag);
        acts.appendChild(go);
        acts.appendChild(min);
        acts.appendChild(close);
        row.appendChild(main);
        row.appendChild(acts);
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = "";
      box.appendChild(el("div", "empty", errText(e.message) || "창 목록을 불러오지 못했어요."));
    }
  }
  $("btnWinRefresh").addEventListener("click", loadWindows);

  /* ------------------------------------------------------------ 파일 */
  function joinPath(a, b) {
    a = String(a || "").replace(/^\/+|\/+$/g, "");
    b = String(b || "").replace(/^\/+/g, "");
    if (!a) return b;
    if (!b) return a;
    return a + "/" + b;
  }
  function parentPath(p) {
    var parts = String(p || "").split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }

  function setFileRoot(root) {
    $("fileRoots").querySelectorAll("button").forEach(function (x) {
      x.classList.toggle("on", x.dataset.root === root);
    });
    S.files.root = root;
    S.files.path = "";
  }

  $("fileRoots").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      setFileRoot(b.dataset.root);
      loadFiles(S.files.root, "");
    });
  });

  async function loadFiles(root, path) {
    if (!S.url) { setText("filePath", "연결 후 볼 수 있어요"); return; }
    S.files.root = root;
    S.files.path = path || "";
    $("filePath").textContent = "/" + S.files.path;
    var box = $("fileList");
    box.innerHTML = "";
    box.appendChild(el("div", "empty", "불러오는 중…"));
    try {
      var d = await api("/files/list?root=" + encodeURIComponent(root) + "&path=" + encodeURIComponent(S.files.path), { timeout: 9000 });
      var entries = d.entries || [];
      box.dataset.loaded = "1";
      setText("fileCount", d.count != null ? d.count + "개" : "");
      box.innerHTML = "";
      if (!entries.length) {
        box.appendChild(el("div", "empty", "이 폴더가 비어 있어요."));
        return;
      }
      entries.forEach(function (f) {
        var row = el("div", "item file-item");
        var nic = el("div", "nic", f.dir ? "📁" : (f.ext === "jpg" || f.ext === "png" ? "🖼️" : f.ext === "pdf" ? "📄" : f.ext === "zip" ? "🗜️" : "📦"));
        var main = el("div", "main");
        var t = el("div", "t", f.name);
        t.title = f.name;
        var s = el("div", "s", (f.dir ? "폴더" : fmtBytes(f.size)) + " · " + (f.mtime || ""));
        main.appendChild(t);
        main.appendChild(s);
        var acts = el("div", "act");
        if (f.dir) {
          var open = el("button", "small primary", "열기");
          open.addEventListener("click", function () { loadFiles(root, joinPath(S.files.path, f.name)); });
          acts.appendChild(open);
        } else {
          var dl = el("button", "small primary", "받기");
          dl.addEventListener("click", function () { downloadFile(f.name); });
          var op = el("button", "small", "PC에서 열기");
          op.addEventListener("click", function () {
            api("/files/open", { method: "POST", body: { root: root, path: joinPath(S.files.path, f.name) } })
              .then(function () { toast("PC에서 열었어요"); })
              .catch(function (e) { toast(e.message, true); });
          });
          acts.appendChild(dl);
          acts.appendChild(op);
        }
        row.appendChild(nic);
        row.appendChild(main);
        row.appendChild(acts);
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = "";
      box.appendChild(el("div", "empty", errText(e.message) || "폴더를 읽지 못했어요."));
    }
  }

  $("btnFileRefresh").addEventListener("click", function () { loadFiles(S.files.root, S.files.path); });
  $("btnFileUp").addEventListener("click", function () { loadFiles(S.files.root, parentPath(S.files.path)); });

  /* ---- PC 파일 이름 검색 ---- */
  var SEARCH = { root: "desktop", q: "" };

  $("searchRootSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      $("searchRootSeg").querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
      SEARCH.root = b.dataset.root;
      if (SEARCH.q) searchFiles(true);
    });
  });

  $("btnFileSearch").addEventListener("click", function () { searchFiles(false); });
  $("fileSearchInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); searchFiles(false); }
  });
  $("btnSearchClear").addEventListener("click", function () {
    $("fileSearchInput").value = "";
    SEARCH.q = "";
    $("searchList").innerHTML = "";
    setText("searchCount", "–");
    $("fileSearchInput").focus();
    haptic(5);
  });

  // 파일 카드로 이동해 방금 연 폴더를 바로 보여 준다.
  function showFileCard(msg) {
    $("fileList").dataset.loaded = "1";
    var card = $("fileList");
    try { card.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) {}
    if (msg) toast(msg);
  }

  // useLast: 검색창을 비운 뒤에도 바로 앞 검색어로 다시 찾는다(검색 위치 변경용).
  async function searchFiles(useLast) {
    var typed = $("fileSearchInput").value.trim();
    var q = typed || (useLast ? SEARCH.q : "");
    if (!q) { $("fileSearchInput").focus(); toast("찾을 파일 이름을 적어 주세요.", true); return; }
    SEARCH.q = q;
    $("fileSearchInput").value = "";
    var box = $("searchList");
    box.innerHTML = "";
    box.appendChild(el("div", "empty", "찾는 중…"));
    setText("searchCount", "–");
    if (!S.url) { box.innerHTML = ""; box.appendChild(el("div", "empty", "PC에 연결하면 검색할 수 있어요.")); return; }
    try {
      var d = await api("/files/search?q=" + encodeURIComponent(q) + "&root=" + encodeURIComponent(SEARCH.root) +
        "&max=200&depth=8", { timeout: 20000 });
      var entries = d.entries || [];
      setText("searchCount", (d.count || 0) + "개" + (d.truncated ? " · 일부만" : ""));
      box.innerHTML = "";
      if (!entries.length) {
        box.appendChild(el("div", "empty", "\"" + q + "\" 이름으로 찾은 게 없어요."));
        return;
      }
      entries.forEach(function (f) {
        var row = el("div", "item file-item");
        var nic = el("div", "nic", f.dir ? "📁" : (f.ext === "jpg" || f.ext === "png" ? "🖼️" : f.ext === "pdf" ? "📄" : f.ext === "zip" ? "🗜️" : "📦"));
        var main = el("div", "main");
        var t = el("div", "t", f.name);
        t.title = f.rel || f.name;
        var s2 = el("div", "s", (f.dir ? "폴더" : fmtBytes(f.size)) + " · " + (f.parent ? f.parent + "/" : "/") + " · " + (f.mtime || ""));
        main.appendChild(t);
        main.appendChild(s2);
        var acts = el("div", "act");
        if (f.dir) {
          var open = el("button", "small primary", "폴더 열기");
          open.addEventListener("click", function () {
            setFileRoot(SEARCH.root);
            loadFiles(SEARCH.root, f.rel || f.name);
            showFileCard("폴더를 열었어요 · " + (f.rel || f.name));
          });
          acts.appendChild(open);
        } else {
          var dl = el("button", "small primary", "받기");
          dl.addEventListener("click", function () { downloadFileAt(SEARCH.root, f.rel, f.name); });
          var up = el("button", "small", "폴더 열기");
          up.addEventListener("click", function () {
            setFileRoot(SEARCH.root);
            loadFiles(SEARCH.root, f.parent || "");
            showFileCard("상위 폴더를 열었어요 · /" + (f.parent || ""));
          });
          var op = el("button", "small", "PC에서 열기");
          op.addEventListener("click", function () {
            api("/files/open", { method: "POST", body: { root: SEARCH.root, path: f.rel } })
              .then(function () { toast("PC에서 열었어요"); })
              .catch(function (e) { toast(e.message, true); });
          });
          acts.appendChild(dl);
          acts.appendChild(up);
          acts.appendChild(op);
        }
        row.appendChild(nic);
        row.appendChild(main);
        row.appendChild(acts);
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = "";
      box.appendChild(el("div", "empty", errText(e.message) || "검색하지 못했어요."));
      setText("searchCount", "실패");
    }
  }

  function downloadFile(name) {
    downloadFileAt(S.files.root, joinPath(S.files.path, name), name);
  }

  function downloadFileAt(root, rel, name) {
    var url = S.url + "/files/raw?root=" + encodeURIComponent(root) + "&path=" + encodeURIComponent(rel);
    var xhr = new XMLHttpRequest();
    var t0 = Date.now();
    $("dlBox").classList.remove("hide");
    setText("dlName", name);
    setBar("dlBar", 0);
    setText("dlPct", "0%");
    xhr.open("GET", url);
    xhr.setRequestHeader("Authorization", "Bearer " + S.token);
    xhr.responseType = "blob";
    xhr.onprogress = function (e) {
      if (e.lengthComputable) {
        var pct = e.total ? (e.loaded / e.total) * 100 : 0;
        setBar("dlBar", pct);
        var secs = (Date.now() - t0) / 1000;
        var speed = secs > 0 ? e.loaded / secs : 0;
        setText("dlPct", Math.round(pct) + "% · " + (speed ? (speed / 1048576).toFixed(1) + " MB/s" : ""));
      }
    };
    xhr.onload = function () {
      if (xhr.status === 200) {
        var a = document.createElement("a");
        var u = URL.createObjectURL(xhr.response);
        a.href = u;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(u); }, 30000);
        toast("받았어요 · " + fmtBytes(xhr.response.size));
        setTimeout(function () { $("dlBox").classList.add("hide"); }, 1200);
      } else {
        toast("다운로드 실패 (HTTP " + xhr.status + ")", true);
      }
    };
    xhr.onerror = function () { toast("다운로드 실패 · 네트워크", true); };
    xhr.send();
  }

  /* ------------------------------------------------------------ 업로드 (직통) */
  var CHUNK = 4 * 1024 * 1024;
  var UP = { sess: null, cancel: false, results: [] };

  $("btnUpload").addEventListener("click", function () { $("uploadInput").click(); });
  $("uploadInput").addEventListener("change", function () {
    var files = Array.prototype.slice.call($("uploadInput").files || []);
    $("uploadInput").value = "";
    if (files.length) uploadFiles(files);
  });
  $("btnUploadCancel").addEventListener("click", function () {
    if (!UP.sess) return;
    UP.cancel = true;
    setText("upSummary", "취소하는 중…");
  });

  function newId() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, ""); } catch (e) {}
    var s = "";
    for (var i = 0; i < 24; i += 1) s += "0123456789abcdef".charAt(Math.floor(Math.random() * 16));
    return s;
  }

  function putChunk(file, offset, uploadId, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", S.url + "/upload_raw");
      xhr.setRequestHeader("Authorization", "Bearer " + S.token);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
      xhr.setRequestHeader("X-Upload-Id", uploadId);
      xhr.setRequestHeader("X-Offset", String(offset));
      xhr.setRequestHeader("X-Total", String(file.size));
      xhr.timeout = 120000;
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total);
      };
      xhr.onload = function () {
        var d = {};
        try { d = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status === 200 && d.ok) resolve(d);
        else reject(new Error(d.error || ("HTTP " + xhr.status)));
      };
      xhr.onerror = function () { reject(new Error("네트워크 오류")); };
      xhr.ontimeout = function () { reject(new Error("시간 초과")); };
      xhr.send(file.slice(offset, Math.min(file.size, offset + CHUNK)));
    });
  }

  async function uploadFiles(files) {
    if (UP.sess) { toast("지금 보내는 중이에요."); return; }
    if (!S.url) { toast("먼저 PC에 연결해 주세요.", true); return; }
    UP.sess = { files: files, index: 0 };
    UP.cancel = false;
    UP.results = [];
    $("upDone").innerHTML = "";
    $("upProgBox").classList.remove("hide");
    $("btnUploadCancel").disabled = false;
    $("btnUpload").disabled = true;
    var totalBytes = files.reduce(function (n, f) { return n + f.size; }, 0);
    var sentBase = 0;

    for (var fi = 0; fi < files.length && !UP.cancel; fi += 1) {
      var f = files[fi];
      var uploadId = newId();
      var offset = 0;
      var t0 = Date.now();
      var lastT = t0, lastLoaded = 0;
      setText("upName", (fi + 1) + "/" + files.length + " · " + f.name);

      while (offset < f.size && !UP.cancel) {
        var startOffset = offset;
        try {
          var res = await putChunk(f, offset, uploadId, function (loaded) {
            var overall = sentBase + startOffset + loaded;
            var pct = totalBytes ? (overall / totalBytes) * 100 : 0;
            setBar("upBar", pct);
            setText("upPct", Math.round(pct) + "%");
            var now = Date.now();
            if (now - lastT > 300) {
              var speed = (overall - lastLoaded) / ((now - lastT) / 1000);
              lastLoaded = overall; lastT = now;
              var remain = speed > 0 ? (totalBytes - overall) / speed : NaN;
              setText("upSpeed", fmtBytes(overall) + " / " + fmtBytes(totalBytes) + " · " + (speed / 1048576).toFixed(1) + " MB/s");
              setText("upEta", isFinite(remain) ? "남은 " + fmtDur(remain) : "");
            }
          });
          offset = res.received || (offset + CHUNK);
          if (res.done) {
            UP.results.push({ name: res.name || f.name, size: res.size || f.size, path: res.saved_path || "" });
            break;
          }
        } catch (e) {
          toast(f.name + ": " + e.message, true);
          break;
        }
      }
      sentBase += f.size;
      if (UP.cancel) break;
    }

    var done = UP.results.length;
    $("upProgBox").classList.add("hide");
    $("btnUpload").disabled = false;
    $("btnUploadCancel").disabled = true;
    var box = $("upDone");
    box.innerHTML = "";
    UP.results.forEach(function (r) {
      var row = el("div", "item");
      var main = el("div", "main");
      main.appendChild(el("div", "t", "✓ " + r.name));
      main.appendChild(el("div", "s", fmtBytes(r.size) + (r.path ? " · " + r.path : "")));
      row.appendChild(main);
      box.appendChild(row);
    });
    if (UP.cancel) toast("전송을 취소했어요");
    else if (done) { toast(done + "개 파일을 PC 바탕화면에 저장했어요"); setFileRoot("desktop"); loadFiles("desktop", ""); }
    else toast("전송에 실패했어요", true);
    setText("upSummary", done ? done + "개 완료 · PC 바탕화면" : "큰 파일도 4MB 청크로 직통 전송");
    UP.sess = null;
  }

  /* ------------------------------------------------------------ 리모컨 */
  document.querySelectorAll("[data-quick]").forEach(function (b) {
    b.addEventListener("click", function () {
      sendAct({ type: "quick", cmd: b.dataset.quick });
      haptic();
      toast(b.textContent.trim() + " 보냈어요");
    });
  });

  /* 글자 입력: 실시간 입력(치는 대로 PC에 바로) + 전송 버튼 */
  var typeLive = store.get("typelive", "1") !== "0";
  var typeSent = "";      // PC에 이미 들어간 글자
  var typeTimer = 0;
  var typeComposing = false;

  function typeLiveLabel() {
    setText("typeHint", typeLive ? "실시간 입력 켜짐" : "버튼으로만 입력");
    $("typeLive").checked = typeLive;
  }

  // PC에 이미 들어간 글자와 새 글자의 차이만 계산한다.
  function typeDiff(want) {
    var common = 0;
    while (common < want.length && common < typeSent.length && want.charAt(common) === typeSent.charAt(common)) common++;
    return { del: typeSent.length - common, add: want.slice(common) };
  }

  function typeSendDiff(want, enter) {
    var d = typeDiff(want);
    if (d.del > 0) sendAct({ type: "key", key: "BackSpace", count: Math.min(200, d.del) });
    if (d.add) sendAct({ type: "type", text: d.add, enter: !!enter, plain: true });
    else if (enter) sendAct({ type: "hotkey", keys: ["Enter"] });
    typeSent = want;
  }

  function typeLiveApply() {
    if (!typeLive || !S.url || !S.online) return;
    var want = $("typeText").value;
    if (want === typeSent) return;
    typeSendDiff(want, false);
    haptic(3);
  }

  $("typeLive").addEventListener("change", function () {
    typeLive = !!$("typeLive").checked;
    store.set("typelive", typeLive ? "1" : "0");
    typeSent = "";
    typeLiveLabel();
    toast(typeLive ? "실시간 입력 켜짐 · 치는 대로 PC에 들어가요" : "실시간 입력 꺼짐 · [입력] 버튼으로 보내요");
  });

  $("typeText").addEventListener("input", function (e) {
    if (!typeLive) return;
    if (typeComposing || (e && e.isComposing)) return;
    clearTimeout(typeTimer);
    typeTimer = setTimeout(typeLiveApply, 120);
  });
  $("typeText").addEventListener("compositionstart", function () { typeComposing = true; });
  $("typeText").addEventListener("compositionend", function () {
    typeComposing = false;
    if (!typeLive) return;
    clearTimeout(typeTimer);
    typeTimer = setTimeout(typeLiveApply, 120);
  });

  $("btnType").addEventListener("click", function () { sendType(false); });
  $("btnTypeEnter").addEventListener("click", function () { sendEnterClear(); });
  $("typeText").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); sendType(true); }
  });
  function sendEnterClear() {
    if (!S.url) { toast("먼저 PC에 연결해 주세요.", true); return; }
    clearTimeout(typeTimer);
    var want = $("typeText").value;
    if (want || typeSent) {
      if (typeLive) {
        typeSendDiff(want, true);
      } else {
        sendAct({ type: "type", text: want, enter: true });
      }
    } else {
      sendAct({ type: "hotkey", keys: ["Enter"] });
    }
    $("typeText").value = "";
    typeSent = "";
    haptic(8);
    toast("Enter 보냈어요 · 새 글 입력할 수 있어요");
    $("typeText").focus();
  }
  function sendType(enter) {
    var want = $("typeText").value;
    if (!want && !typeSent) {
      if (enter) { sendEnterClear(); return; }
      $("typeText").focus();
      return;
    }
    if (!S.url) { toast("먼저 PC에 연결해 주세요.", true); return; }
    clearTimeout(typeTimer);
    if (typeLive) {
      typeSendDiff(want, !!enter);
    } else {
      sendAct({ type: "type", text: want, enter: !!enter });
      typeSent = want;
    }
    $("typeText").value = "";
    typeSent = "";
    toast(enter ? "Enter 보냈어요 · 새 글 입력할 수 있어요" : "입력 보냈어요 · 새 글 입력할 수 있어요");
    $("typeText").focus();
  }
  typeLiveLabel();

  /* ------------------------------------------------------------ 음성 입력 */
  var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  var activeVoice = null;
  if ($("voiceLang")) {
    $("voiceLang").value = store.get("voicelang", "ko-KR");
    $("voiceLang").addEventListener("change", function () {
      store.set("voicelang", $("voiceLang").value);
    });
  }
  if ($("voiceAutoEnter")) {
    $("voiceAutoEnter").checked = store.get("voiceenter", "0") === "1";
    $("voiceAutoEnter").addEventListener("change", function () {
      store.set("voiceenter", $("voiceAutoEnter").checked ? "1" : "0");
    });
  }

  function stopActiveVoice() {
    if (activeVoice) {
      try { activeVoice.stop(); } catch (e) {}
      activeVoice = null;
    }
  }

  function bindVoiceButton(btnId, opts) {
    var btn = $(btnId);
    if (!btn) return;
    var rec = null;
    var running = false;

    function finish() {
      running = false;
      btn.classList.remove("rec");
      btn.textContent = "🎤 음성";
      if (activeVoice && activeVoice.rec === rec) activeVoice = null;
      if (opts.onEnd) opts.onEnd();
    }

    btn.addEventListener("click", function () {
      if (!SpeechRec) {
        toast("이 브라우저는 음성 인식을 지원하지 않아요. 크롬 또는 삼성 인터넷에서 열어 주세요.", true);
        return;
      }
      if (running) {
        try { rec.stop(); } catch (e) {}
        finish();
        return;
      }
      stopActiveVoice();
      rec = new SpeechRec();
      rec.lang = ($("voiceLang") && $("voiceLang").value) || "ko-KR";
      rec.continuous = !!opts.continuous;
      rec.interimResults = true;
      running = true;
      activeVoice = { rec: rec, stop: function () { try { rec.stop(); } catch (e) {} finish(); } };
      btn.classList.add("rec");
      btn.textContent = "⏹ 중지";
      haptic(10);
      if (opts.onStart) opts.onStart();

      rec.onresult = function (e) {
        var interim = "";
        var finals = [];
        for (var i = e.resultIndex; i < e.results.length; i++) {
          var tr = (e.results[i][0] && e.results[i][0].transcript) || "";
          if (e.results[i].isFinal) finals.push(tr.trim());
          else interim += tr;
        }
        if (opts.onInterim) opts.onInterim(interim.trim());
        if (finals.length && opts.onFinal) opts.onFinal(finals.join(" ").trim());
      };
      rec.onerror = function (e) {
        var msg = e && e.error;
        if (msg === "not-allowed" || msg === "service-not-allowed") {
          toast("마이크 권한을 허용해 주세요.", true);
        } else if (msg && msg !== "no-speech" && msg !== "aborted") {
          toast("음성 인식 오류: " + msg, true);
        }
        finish();
      };
      rec.onend = function () {
        if (running && opts.continuous) {
          try { rec.start(); return; } catch (e) {}
        }
        finish();
      };
      try {
        rec.start();
      } catch (e) {
        toast("마이크를 시작하지 못했어요: " + e.message, true);
        finish();
      }
    });
  }

  bindVoiceButton("btnVoiceType", {
    continuous: true,
    onStart: function () {
      var st = $("voiceStatus");
      if (st) { st.style.display = "block"; st.className = "statusline ok"; st.textContent = "🎙️ 듣고 있어요… 말씀하시면 바로 입력돼요."; }
    },
    onInterim: function (txt) {
      var st = $("voiceStatus");
      if (st) { st.style.display = "block"; st.textContent = txt ? "🎙️ " + txt : "🎙️ 듣고 있어요…"; }
    },
    onFinal: function (txt) {
      if (!txt) return;
      var autoEnter = $("voiceAutoEnter") && $("voiceAutoEnter").checked;
      var cur = $("typeText").value;
      $("typeText").value = cur ? (cur + " " + txt) : txt;
      if (autoEnter && S.url && S.online) {
        sendType(true);
      } else if (typeLive && S.url && S.online) {
        typeLiveApply();
      }
      var st = $("voiceStatus");
      if (st) { st.style.display = "block"; st.textContent = "✅ 입력됨: " + txt; }
    },
    onEnd: function () {
      var st = $("voiceStatus");
      if (st) st.style.display = "none";
    }
  });

  bindVoiceButton("btnVoiceAi", {
    continuous: false,
    onStart: function () { toast("🎙️ AI에게 시킬 내용을 말씀하세요"); },
    onInterim: function (txt) { if (txt) $("aiGoal").value = txt; },
    onFinal: function (txt) { if (txt) { $("aiGoal").value = txt; toast("음성 지시가 들어갔어요"); } }
  });

  bindVoiceButton("btnVoiceAside", {
    continuous: false,
    onStart: function () { toast("🎙️ 어사이드에게 시킬 내용을 말씀하세요"); },
    onInterim: function (txt) { if (txt) $("asidePrompt").value = txt; },
    onFinal: function (txt) { if (txt) { $("asidePrompt").value = txt; toast("음성 지시가 들어갔어요"); } }
  });

  $("btnClipGet").addEventListener("click", async function () {
    try {
      var d = await api("/clipboard", { timeout: 8000 });
      $("clipText").value = d.text || "";
      setText("clipInfo", (d.length || 0) + "자" + (d.truncated ? " · 일부만" : ""));
      toast("PC 클립보드를 가져왔어요");
    } catch (e) { toast(e.message, true); }
  });
  async function clipSend(paste) {
    var text = $("clipText").value;
    try {
      await api("/clipboard", { method: "POST", body: { text: text, paste: !!paste } });
      toast(paste ? "붙여넣기까지 보냈어요" : "PC 클립보드에 넣었어요");
    } catch (e) { toast(e.message, true); }
  }
  $("btnClipSet").addEventListener("click", function () { clipSend(false); });
  $("btnClipPaste").addEventListener("click", function () { clipSend(true); });
  $("btnClipPhone").addEventListener("click", async function () {
    try { await navigator.clipboard.writeText($("clipText").value || ""); toast("폰 클립보드에 복사했어요"); }
    catch (e) { toast("복사할 수 없어요. 길게 눌러 복사해 주세요.", true); }
  });
  $("btnClipRead").addEventListener("click", async function () {
    try { $("clipText").value = await navigator.clipboard.readText(); toast("폰 클립보드를 읽었어요"); }
    catch (e) { toast("폰 클립보드를 읽을 수 없어요. 직접 붙여넣어 주세요.", true); }
  });

  /* ------------------------------------------------------------ AI */
  var aiLog = $("aiLog");
  function aiAdd(step, thought, label, res, cls, b64) {
    var item = el("div", "ai-item" + (cls ? " " + cls : ""));
    var head = el("div", "head");
    head.appendChild(el("span", "n", "STEP " + step));
    head.appendChild(el("span", "act", label || ""));
    item.appendChild(head);
    if (thought) item.appendChild(el("div", "th", thought));
    if (res) item.appendChild(el("div", "res", res));
    if (b64) {
      var im = document.createElement("img");
      im.src = "data:image/jpeg;base64," + b64;
      im.alt = "step " + step;
      item.appendChild(im);
    }
    aiLog.appendChild(item);
    aiLog.scrollTop = aiLog.scrollHeight;
  }

  function fillModels() {
    var sel = $("aiModel");
    var list = S.models.length ? S.models.slice() : FALLBACK_MODELS.slice();
    sel.innerHTML = "";
    list.forEach(function (m) {
      var o = document.createElement("option");
      o.value = m; o.textContent = m;
      sel.appendChild(o);
    });
    var custom = document.createElement("option");
    custom.value = "__custom";
    custom.textContent = "직접 입력…";
    sel.appendChild(custom);
    var want = S.model || "muse-ember";
    if (list.indexOf(want) < 0) {
      var o2 = document.createElement("option");
      o2.value = want; o2.textContent = want + " (저장됨)";
      sel.insertBefore(o2, sel.firstChild);
    }
    sel.value = want;
    if (want === "__custom") { $("aiCustom").classList.remove("hide"); }
  }

  async function loadModels(force) {
    var cached = null;
    try { cached = JSON.parse(store.get("models", "null")); } catch (e) {}
    if (!force && cached && cached.at && Date.now() - cached.at < 6 * 3600 * 1000 && cached.ids && cached.ids.length) {
      S.models = cached.ids;
      fillModels();
      aiHintSet("모델 " + S.models.length + "개 (캐시)");
      return;
    }
    aiHintSet("모델 목록 불러오는 중…");
    var ids = null;
    // 1) CheaperInference 직접 조회 (CORS 허용)
    try {
      var res = await fetch(AI_MODELS_URL, {
        headers: { "Authorization": "Bearer " + AI_KEY },
        cache: "no-store"
      });
      if (res.ok) {
        var data = await res.json();
        var items = data.data || data || [];
        var seen = {};
        var list = [];
        items.forEach(function (m) {
          if (!m || !m.id) return;
          var caps = m.capabilities || {};
          if (caps.vision && !seen[m.id]) { seen[m.id] = 1; list.push(m.id); }
        });
        if (list.length) ids = list.sort();
      }
    } catch (e) {}
    // 2) PC 에이전트 경유
    if (!ids && S.url) {
      try {
        var d = await api("/ai/models", { timeout: 20000 });
        if (d.models && d.models.length) ids = d.models;
      } catch (e) {}
    }
    // 3) 폴백
    if (!ids) ids = FALLBACK_MODELS.slice();
    ids = ids.slice().sort(function (a, b) {
      var ia = FALLBACK_MODELS.indexOf(a), ib = FALLBACK_MODELS.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });
    S.models = ids;
    store.set("models", JSON.stringify({ at: Date.now(), ids: ids }));
    fillModels();
    aiHintSet("모델 " + ids.length + "개 · 기본 " + (S.model || "claude-haiku-5.5"));
  }

  $("aiModel").addEventListener("change", function () {
    var v = $("aiModel").value;
    if (v === "__custom") { $("aiCustom").classList.remove("hide"); $("aiCustom").focus(); return; }
    $("aiCustom").classList.add("hide");
    S.model = v; store.set("model", v);
  });
  $("btnAiModels").addEventListener("click", function () { loadModels(true); });

  function resolveModel() {
    if ($("aiModel").value === "__custom") return ($("aiCustom").value || "").trim() || "muse-ember";
    return $("aiModel").value || "muse-ember";
  }

  function fmtAction(a) {
    if (!a) return "";
    if (a.type === "click") {
      var nm = a.element_name ? " " + String(a.element_name).slice(0, 20) : "";
      var tag = (a.element != null) ? " [" + a.element + "]" : "";
      return "click " + a.rx + "," + a.ry + tag + nm + " (" + (a.button || "left") + ")";
    }
    if (a.type === "type") return "type '" + String(a.text || "") + "'" + (a.enter ? " +Enter" : "");
    if (a.type === "hotkey") return "hotkey " + (a.keys || []).join("+");
    if (a.type === "scroll") return "scroll " + a.dy;
    if (a.type === "exec") return "exec " + String(a.cmd || "");
    if (a.type === "wait") return "wait " + (a.seconds || 1.5) + "s";
    if (a.type === "done") return "done";
    return String(a.type || "");
  }

  // 한 스텝에 여러 액션(최대 3개)을 묶었을 때의 표시
  function fmtActions(list) {
    if (!list || !list.length) return "";
    return list.map(fmtAction).join(" → ");
  }

  var aiPerm = store.get("aiperm", "full-access");
  function aiPermApply() {
    if (!$("aiPermSeg")) return;
    $("aiPermSeg").querySelectorAll("button").forEach(function (x) {
      x.classList.toggle("on", x.dataset.perm === aiPerm);
    });
  }
  aiPermApply();
  if ($("aiPermSeg")) {
    $("aiPermSeg").querySelectorAll("button").forEach(function (b) {
      b.addEventListener("click", function () {
        aiPerm = b.dataset.perm || "full-access";
        store.set("aiperm", aiPerm);
        aiPermApply();
        haptic(5);
      });
    });
  }
  $("btnAiRun").addEventListener("click", aiRun);
  $("btnAiPause").addEventListener("click", function () { aiPause(); });
  $("btnAiResume").addEventListener("click", aiResume);
  $("btnAiStop").addEventListener("click", aiStop);
  $("btnAiChatClear").addEventListener("click", aiChatClear);
  $("btnAiNewChat").addEventListener("click", aiNewChat);
  if ($("btnAiGoalClear")) {
    $("btnAiGoalClear").addEventListener("click", function () {
      $("aiGoal").value = "";
      $("aiGoal").focus();
      haptic(5);
    });
  }
  if ($("btnAsidePromptClear")) {
    $("btnAsidePromptClear").addEventListener("click", function () {
      $("asidePrompt").value = "";
      $("asidePrompt").focus();
      haptic(5);
    });
  }
  $("aiGoal").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); aiRun(); }
  });
  $("aiSteer").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); aiResume(); }
  });

  function aiBadge(text, cls) {
    var b = $("aiBadge");
    if (!b) return;
    b.textContent = text || "대기";
    b.className = "badge" + (cls ? " " + cls : "");
  }

  // 치퍼 AI 쪽 안내문은 치퍼 모드일 때만 헤더를 바꾼다(어사이드 모드의 표시를 덮지 않게).
  function aiHintSet(text) {
    if (typeof aside !== "undefined" && aside && aside.mode === "aside" && !S.ai.running) return;
    setText("aiHint", text);
  }

  function aiStatus(text) {
    var el = $("aiNow");
    if (!el) return;
    el.style.display = "none";
    el.textContent = "";
  }

  function aiTrimLog() {
    while (aiLog.children.length > 150) aiLog.removeChild(aiLog.firstChild);
  }

  /* ---- 치퍼 AI 대화(말풍선) ---- */
  var AI_CHAT_KEY = "aichat";
  var AI_CHAT_MAX = 40;
  var aiChat = { list: [], seq: 0, liveId: "" };

  function aiChatLoad() {
    var raw = "";
    try { raw = store.get(AI_CHAT_KEY, ""); } catch (e) { raw = ""; }
    var arr = null;
    if (raw) { try { arr = JSON.parse(raw); } catch (e) { arr = null; } }
    if (!arr || !arr.length) return [];
    return arr.filter(function (m) {
      return m && m.t && (m.r === "me" || m.r === "ai");
    }).slice(-AI_CHAT_MAX);
  }

  function aiChatSave() {
    if (aiChat.list.length > AI_CHAT_MAX) aiChat.list = aiChat.list.slice(-AI_CHAT_MAX);
    try { store.set(AI_CHAT_KEY, JSON.stringify(aiChat.list)); } catch (e) {}
  }

  function aiChatBubble(m) {
    var wrap = el("div", "msg " + (m.r === "me" ? "me" : "ai" + (m.st ? " " + m.st : "")));
    wrap.setAttribute("data-id", m.id || "");
    var bubble = el("div", "bubble");
    if (m.r === "ai" && m.st === "run") {
      bubble.appendChild(el("span", "spin"));
      bubble.appendChild(document.createTextNode(m.t || "화면을 보고 있어요…"));
    } else {
      bubble.textContent = m.t || "";
    }
    wrap.appendChild(bubble);
    var meta = el("div", "meta");
    meta.appendChild(el("b", "", m.r === "me" ? "나" : "치퍼 AI"));
    meta.appendChild(document.createTextNode(" · " + asideClock(m.ts)));
    if (m.note) meta.appendChild(document.createTextNode(" · " + m.note));
    wrap.appendChild(meta);
    return wrap;
  }

  function aiChatRender() {
    var box = $("aiChat");
    if (!box) return;
    box.innerHTML = "";
    if (!aiChat.list.length) {
      box.appendChild(el("div", "aside-empty", "아직 대화가 없어요. 위에 지시를 적고 [AI 실행]을 누르면 여기에 말풍선으로 쌓여요."));
      return;
    }
    for (var i = 0; i < aiChat.list.length; i++) box.appendChild(aiChatBubble(aiChat.list[i]));
    box.scrollTop = box.scrollHeight;
  }

  function aiChatPush(m) {
    m.id = "c" + (aiChat.seq++) + "_" + Date.now().toString(36);
    m.ts = Date.now();
    aiChat.list.push(m);
    aiChatSave();
    var box = $("aiChat");
    if (box) {
      var empty = box.querySelector(".aside-empty");
      if (empty && empty.parentNode === box) box.removeChild(empty);
      box.appendChild(aiChatBubble(m));
      box.scrollTop = box.scrollHeight;
    }
    return m.id;
  }

  function aiChatUpdate(id, patch) {
    if (!id) return;
    var m = null;
    for (var i = 0; i < aiChat.list.length; i++) {
      if (aiChat.list[i].id === id) { m = aiChat.list[i]; break; }
    }
    if (!m) return;
    var changed = false;
    for (var k in patch) {
      if (m[k] !== patch[k]) { m[k] = patch[k]; changed = true; }
    }
    if (!changed) return;
    aiChatSave();
    var box = $("aiChat");
    var old = null;
    if (box) {
      var nodes = box.querySelectorAll(".msg");
      for (var j = 0; j < nodes.length; j++) {
        if (nodes[j].getAttribute("data-id") === id) { old = nodes[j]; break; }
      }
    }
    if (!box || !old) { aiChatRender(); return; }
    var atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.replaceChild(aiChatBubble(m), old);
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function aiChatWipe() {
    aiChat.list = [];
    aiChat.liveId = "";
    aiChatSave();
    aiChatRender();
  }

  function aiChatClear() {
    if (S.ai.running) { toast("실행 중에는 비울 수 없어요. [중지]를 먼저 눌러 주세요.", true); return; }
    if (!aiChat.list.length) { toast("지울 대화가 없어요."); return; }
    aiChatWipe();
    haptic(8);
    toast("대화를 비웠어요");
  }

  function aiNewChat() {
    if (S.ai.running) { toast("실행 중이에요. [중지]를 누른 뒤 새 대화를 시작해 주세요.", true); return; }
    aiChatWipe();
    aiLog.innerHTML = "";
    aiStatus("");
    setText("aiHint", "스텝 제한 없음");
    aiBadge("대기");
    $("aiGoal").value = "";
    haptic(10);
    toast("새 대화를 시작해요");
  }

  function aiChatInit() {
    aiChat.list = aiChatLoad();
    var stale = false;
    aiChat.list.forEach(function (m) {
      if (m.st === "run") { m.st = "stop"; m.note = "새로고침으로 결과 미확인"; stale = true; }
    });
    if (stale) aiChatSave();
    aiChatRender();
  }

  // 이전 대화 맥락(최근 완료된 턴)을 새 실행의 초기 history에 살짝 실어 이어서 대화할 수 있게 한다.
  function aiChatSeedHistory() {
    var seed = [];
    for (var i = 0; i < aiChat.list.length; i++) {
      var m = aiChat.list[i];
      if (m.r === "me") {
        seed.push({ action: { type: "user" }, thought: "이전 사용자 지시: " + String(m.t || "").slice(0, 120), result: "ok" });
      } else if (m.r === "ai" && m.st === "ok") {
        seed.push({ action: { type: "done" }, thought: "이전 AI 답변: " + String(m.t || "").slice(0, 160), result: "ok" });
      }
    }
    return seed.slice(-6);
  }

  // 일시정지: 스텝과 스텝 사이에서 멈춘다(지금 하는 동작은 끝까지 두고 멈춤).
  function aiPause(note) {
    if (!S.ai.running || S.ai.paused) return;
    S.ai.paused = true;
    $("btnAiPause").disabled = true;
    $("btnAiPause").textContent = "일시정지됨";
    $("aiPauseBox").classList.remove("hide");
    $("aiSteer").value = "";
    aiBadge("일시정지", "warn");
    aiStatus("");
    if (aiChat.liveId) aiChatUpdate(aiChat.liveId, { t: "잠깐 멈췄어요. 추가 지시를 보내거나 [재개]를 눌러 주세요." });
    haptic(20);
  }

  // 재개: 일시정지 중 적어 둔 추가 지시를 다음 스텝에 실어 보내고, 화면을 새로 읽어 이어서 한다.
  function aiResume() {
    if (!S.ai.running || !S.ai.paused) return;
    var extra = $("aiSteer").value.trim();
    if (extra) S.ai.steering.push(extra);
    S.ai.paused = false;
    S.ai.resumed = true;
    $("aiSteer").value = "";
    $("aiPauseBox").classList.add("hide");
    $("btnAiPause").disabled = false;
    $("btnAiPause").textContent = "일시정지";
    aiBadge("실행 중", "live");
    aiStatus(extra ? "추가 지시 반영해서 이어서 해요 · " + extra : "그 화면에서 이어서 해요");
  }

  function aiStop() {
    if (!S.ai.running) return;
    S.ai.stop = true;
    S.ai.paused = false;
    $("btnAiStop").disabled = true;
    $("btnAiStop").textContent = "멈추는 중…";
    aiBadge("멈추는 중", "warn");
    aiStatus("지금 동작을 마치고 멈춰요");
  }

  async function aiRun() {
    if (S.ai.running) {
      var extra = $("aiGoal").value.trim();
      if (!extra) { $("aiGoal").focus(); toast("추가로 보낼 말을 적어 주세요.", true); return; }
      $("aiGoal").value = "";
      S.ai.steering.push(extra);
      if (S.ai.paused) {
        S.ai.paused = false;
        S.ai.resumed = true;
        $("aiPauseBox").classList.add("hide");
        $("btnAiPause").disabled = false;
        $("btnAiPause").textContent = "일시정지";
        aiBadge("실행 중", "live");
      }
      if (aiChat.liveId) {
        aiChatUpdate(aiChat.liveId, { st: "ok", note: "스텝 " + S.ai.step + "까지 진행" });
      }
      aiChatPush({ r: "me", t: extra, note: "중간 지시" });
      aiChat.liveId = aiChatPush({ r: "ai", t: "추가 지시를 반영하고 있어요…", st: "run" });
      aiStatus("중간 지시 전달됨 · 다음 스텝에 바로 반영해요: " + extra);
      haptic(8);
      toast("중간 지시를 보냈어요");
      return;
    }
    var goal = $("aiGoal").value.trim();
    if (!goal) { $("aiGoal").focus(); toast("목표를 적어 주세요.", true); return; }
    if (!S.url) { toast("PC에 연결해 주세요.", true); return; }
    var model = resolveModel();
    S.model = model; store.set("model", model);
    var seedHistory = aiChatSeedHistory();
    S.ai = { running: true, stop: false, step: 0, history: seedHistory, paused: false, steering: [], resumed: false, fails: 0, plan: [], lastHash: "", formatFails: 0 };
    aiLog.innerHTML = "";
    $("aiGoal").value = "";  // 보낸 지시는 바로 비워 다음 지시를 바로 칠 수 있게 한다.
    aiChatPush({ r: "me", t: goal });
    aiChat.liveId = aiChatPush({ r: "ai", t: "화면을 보고 있어요…", st: "run" });
    $("btnAiRun").disabled = false;
    $("btnAiRun").textContent = "중간 전송";
    $("btnAiPause").disabled = false;
    $("btnAiPause").textContent = "일시정지";
    $("btnAiStop").disabled = false;
    $("btnAiStop").textContent = "중지";
    $("aiPauseBox").classList.add("hide");
    aiBadge("실행 중", "live");
    var ended = "";
    var isErr = false;

    // 스텝 제한 없음: 사용자가 중지하거나 AI가 done 을 줄 때까지 계속한다.
    // 화면(base64)은 매 스텝 받지 않는다. 미리보기는 WebSocket 스트림이 계속 그리고,
    // 히스토리·계획·화면 변화 여부는 글자로만 주고받아 터널 왕복을 줄인다.
    while (!S.ai.stop) {
      if (S.ai.paused) {
        aiBadge("일시정지", "warn");
        aiStatus("일시정지했어요 · 화면을 직접 만져도 되고, [재개]를 누르면 그 화면에서 이어서 해요");
        while (S.ai.paused && !S.ai.stop) await sleep(200);
        if (S.ai.stop) break;
      }
      S.ai.step += 1;
      var step = S.ai.step;
      var steering = S.ai.steering.slice();
      var resumed = S.ai.resumed;
      S.ai.steering = [];
      S.ai.resumed = false;
      setText("aiHint", "스텝 " + step + " · 화면 보는 중");
      aiStatus("스텝 " + step + " · 화면을 새로 보고 판단 중…");
      var r = null, failMsg = "";
      try {
        r = await api("/ai/step", {
          method: "POST",
          // 서버가 형식 오류일 때 한 번 더 물어볼 수 있어 넉넉히 잡는다(45s + 40s + 캡처/실행).
          timeout: 110000,
          body: {
            goal: goal, model: model, history: S.ai.history.slice(-24),
            plan: S.ai.plan, since: S.ai.lastHash || "",
            step: step, steering: steering, resumed: resumed, permission: aiPerm
          }
        });
      } catch (e) {
        failMsg = e.message || "AI 스텝 실패";
        r = e.payload || null;
      }
      if (S.ai.stop) break;
      if (!r || r.ok === false) {
        var msg = failMsg || (r && r.error) || "AI 스텝 실패";
        if (r && r.plan && r.plan.length) S.ai.plan = r.plan;
        aiAdd(step, (r && r.thought) || "", (r && r.actions) ? fmtActions(r.actions) : ((r && r.action) ? fmtAction(r.action) : ""), msg, "err");
        // 모델이 JSON 형식을 못 맞춘 경우: 런을 죽이지 않고 같은 화면에서 한 번 더 물어본다.
        if (r && r.retry) {
          S.ai.formatFails = (S.ai.formatFails || 0) + 1;
          if (S.ai.formatFails <= 3) {
            // 다음 스텝 프롬프트에 "형식이 틀렸다"를 남겨 같은 실수를 반복하지 않게 한다.
            S.ai.history.push({
              step: step, action: { type: "failed" }, label: "format",
              result: "응답 형식 오류 — JSON 객체 하나만 답해야 함", changed: null
            });
            if (S.ai.history.length > 60) S.ai.history = S.ai.history.slice(-40);
            aiStatus("응답 형식을 다시 요청하는 중 (" + S.ai.formatFails + "/3)");
            await sleep(300);
            continue;
          }
        }
        S.ai.formatFails = 0;
        S.ai.history.push({ step: step, action: { type: "failed" }, label: "failed", result: "실패: " + msg, changed: null });
        S.ai.fails += 1;
        if (S.ai.fails >= 4) { ended = msg; isErr = true; break; }
        aiStatus("잠깐 실패했어요 · 다시 시도 중 (" + S.ai.fails + "/4)");
        await sleep(1200 * S.ai.fails);
        continue;
      }
      S.ai.fails = 0;
      S.ai.formatFails = 0;
      if (r.hash) S.ai.lastHash = r.hash;
      if (r.plan && r.plan.length) S.ai.plan = r.plan;
      if (r.image_b64) applyB64(r.image_b64, r.shot_w || r.w, r.shot_h || r.h);
      var label = (r.actions && r.actions.length > 1) ? fmtActions(r.actions) : fmtAction(r.action);
      var resText = "";
      if (r.detail && r.detail.length) {
        var badD = null;
        for (var di = 0; di < r.detail.length; di++) {
          if (r.detail[di] && r.detail[di].ok === false) { badD = r.detail[di]; break; }
        }
        if (badD) resText = (badD.label || "동작") + " 실패" + (badD.error ? ": " + badD.error : "");
      }
      if (!resText && r.action && r.action.type === "exec") {
        var er = r.exec_result || {};
        resText = er.bg ? "백그라운드 실행" : "exit " + (er.exit_code == null ? "?" : er.exit_code);
        var out = er.stdout || er.stderr;
        if (out) resText += " · " + String(out).replace(/\s+/g, " ").slice(0, 100);
      } else if (!resText && r.action && r.action.type === "wait") {
        resText = (r.action.seconds || 1.5) + "초 대기 · 화면이 멈출 때까지";
      }
      if (r.changed === false) resText += (resText ? " · " : "") + "화면 그대로";
      if (r.repeat_streak >= 3) resText += (resText ? " · " : "") + "같은 동작 " + r.repeat_streak + "번째라 다른 방법으로 바꿔요";
      aiAdd(step, r.thought, label, resText + (r.elapsed ? " · " + r.elapsed + "s" : ""), r.done ? "done" : "", r.image_b64);
      aiTrimLog();
      var multi = !!(r.actions && r.actions.length > 1);
      S.ai.history.push({
        step: step,
        action: multi ? null : (r.action || null),
        actions: multi ? r.actions : null,
        label: label,
        thought: r.thought || "",
        think: r.think || "",
        result: resText || "ok",
        changed: (typeof r.changed === "boolean") ? r.changed : null
      });
      if (S.ai.history.length > 60) S.ai.history = S.ai.history.slice(-40);
      setText("aiHint", (r.thought || label || "진행 중"));
      aiStatus("");
      aiChatUpdate(aiChat.liveId, { t: r.thought || label || "화면을 보고 있어요…" });
      if (r.done) { ended = r.message || "완료했어요."; break; }
      await sleep(120);
    }
    var stopped = S.ai.stop;
    if (!ended) ended = stopped ? "중지했어요 (스텝 " + S.ai.step + "까지 했어요)" : "끝났어요.";
    S.ai.running = false; S.ai.stop = false; S.ai.paused = false;
    aiChatUpdate(aiChat.liveId, {
      t: ended,
      st: stopped ? "stop" : (isErr ? "err" : "ok"),
      note: model + " · " + S.ai.step + "스텝"
    });
    aiChat.liveId = "";
    $("btnAiRun").disabled = false;
    $("btnAiRun").textContent = "AI 실행";
    $("btnAiPause").disabled = true;
    $("btnAiPause").textContent = "일시정지";
    $("btnAiStop").disabled = true;
    $("btnAiStop").textContent = "중지";
    $("aiPauseBox").classList.add("hide");
    aiBadge(stopped ? "중지됨" : (isErr ? "오류" : "완료"), stopped ? "" : (isErr ? "err" : "ok"));
    setText("aiHint", ended);
    aiStatus(ended);
    toast(ended, !!isErr);
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ------------------------------------------------------------ 어사이드 (Aside) */
  // PC에 설치된 어사이드 CLI에 지시를 넘기고, 출력을 0.8초 간격으로 폴링해 보여 준다.
  var ASIDE_POLL_MS = 800;
  var asideLog = $("asideLog");
  var aside = {
    mode: store.get("aimode", "chipper"),
    perm: store.get("asideperm", "guard"),
    session: store.get("asidesession", ""),
    job: "",
    offset: 0,
    running: false,
    timer: 0,
    busy: false,
    lines: [],
    act: "",
    model: (function () {
      var saved = store.get("asidemodel", null);
      return !saved ? "muse-ember" : saved;
    })()
  };

  function asideLine(text, cls) {
    var d = el("div", "aside-line" + (cls ? " " + cls : ""));
    d.textContent = String(text == null ? "" : text);
    asideLog.appendChild(d);
    while (asideLog.children.length > 600) asideLog.removeChild(asideLog.firstChild);
    asideLog.scrollTop = asideLog.scrollHeight;
  }

  function asideSecs(v) {
    var n = Number(v) || 0;
    return (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10) + "초";
  }

  function asideStatus(text, cls) {
    var el2 = $("asideNow");
    if (!text) { el2.style.display = "none"; el2.textContent = ""; return; }
    el2.style.display = "block";
    el2.className = "statusline" + (cls ? " " + cls : "");
    el2.textContent = text;
  }

  /* ---- 어사이드 대화(말풍선) ---- */
  // 지시·진행·답변은 아래 대화에 말풍선으로 남기고, 원본 터미널 출력은 접힌 로그로 내린다.
  var ASIDE_CHAT_KEY = "asidechat";
  var ASIDE_CHAT_MAX = 40;
  var ASIDE_CHAT_TEXT_MAX = 3000;
  var asideChat = { list: [], seq: 0, live: "" };

  function asideClock(ts) {
    var d = new Date(ts || Date.now());
    var h = d.getHours(), m = d.getMinutes();
    return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
  }

  function asideClip(s, n) {
    s = String(s == null ? "" : s);
    if (s.length <= n) return s;
    return s.slice(0, n).replace(/\s+$/, "") + " …";
  }

  function asideChatLoad() {
    var raw = "";
    try { raw = store.get(ASIDE_CHAT_KEY, ""); } catch (e) { raw = ""; }
    var arr = null;
    if (raw) { try { arr = JSON.parse(raw); } catch (e) { arr = null; } }
    if (!arr || !arr.length) return [];
    return arr.filter(function (m) {
      return m && m.t && (m.r === "me" || m.r === "ai");
    }).slice(-ASIDE_CHAT_MAX);
  }

  function asideChatSave() {
    if (asideChat.list.length > ASIDE_CHAT_MAX) asideChat.list = asideChat.list.slice(-ASIDE_CHAT_MAX);
    try { store.set(ASIDE_CHAT_KEY, JSON.stringify(asideChat.list)); } catch (e) {}
  }

  function asideChatBubble(m) {
    var wrap = el("div", "msg " + (m.r === "me" ? "me" : "ai" + (m.st ? " " + m.st : "")));
    wrap.setAttribute("data-id", m.id || "");
    var bubble = el("div", "bubble");
    if (m.r === "ai" && m.st === "run") {
      bubble.appendChild(el("span", "spin"));
      bubble.appendChild(document.createTextNode(m.t || "어사이드가 작업 중…"));
    } else {
      bubble.textContent = m.t || "";
    }
    wrap.appendChild(bubble);
    var meta = el("div", "meta");
    meta.appendChild(el("b", "", m.r === "me" ? "나" : "어사이드"));
    meta.appendChild(document.createTextNode(" · " + asideClock(m.ts)));
    if (m.note) meta.appendChild(document.createTextNode(" · " + m.note));
    wrap.appendChild(meta);
    return wrap;
  }

  function asideChatRender() {
    var box = $("asideChat");
    if (!box) return;
    box.innerHTML = "";
    if (!asideChat.list.length) {
      box.appendChild(el("div", "aside-empty", "아직 대화가 없어요. 위에 지시를 적고 [실행]을 누르면 여기에 말풍선으로 쌓여요."));
      return;
    }
    for (var i = 0; i < asideChat.list.length; i++) box.appendChild(asideChatBubble(asideChat.list[i]));
    box.scrollTop = box.scrollHeight;
  }

  function asideChatPush(m) {
    m.id = "m" + (asideChat.seq++) + "_" + Date.now().toString(36);
    m.ts = Date.now();
    asideChat.list.push(m);
    asideChatSave();
    var box = $("asideChat");
    if (box) {
      var empty = box.querySelector(".aside-empty");
      if (empty && empty.parentNode === box) box.removeChild(empty);
      box.appendChild(asideChatBubble(m));
      box.scrollTop = box.scrollHeight;
    }
    return m.id;
  }

  function asideChatUpdate(id, patch) {
    if (!id) return;
    var m = null;
    for (var i = 0; i < asideChat.list.length; i++) {
      if (asideChat.list[i].id === id) { m = asideChat.list[i]; break; }
    }
    if (!m) return;
    var changed = false;
    for (var k in patch) {
      if (m[k] !== patch[k]) { m[k] = patch[k]; changed = true; }
    }
    if (!changed) return;
    asideChatSave();
    var box = $("asideChat");
    var old = null;
    if (box) {
      var nodes = box.querySelectorAll(".msg");
      for (var j = 0; j < nodes.length; j++) {
        if (nodes[j].getAttribute("data-id") === id) { old = nodes[j]; break; }
      }
    }
    if (!box || !old) { asideChatRender(); return; }
    var atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.replaceChild(asideChatBubble(m), old);
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function asideChatWipe() {
    asideChat.list = [];
    asideChat.live = "";
    asideChatSave();
    asideChatRender();
  }

  // 대화 말풍선만 비운다(세션은 남겨 두어 이어서 지시할 수 있음).
  function asideChatClear() {
    if (!asideChat.list.length) { toast("지울 대화가 없어요."); return; }
    asideChatWipe();
    haptic(8);
    toast("대화를 비웠어요");
  }

  // 새 대화: 말풍선을 모두 지우고 어사이드 세션도 초기화해 처음부터 새로 시작한다.
  function asideNewChat() {
    if (aside.running) { toast("실행 중이에요. [중지]를 누른 뒤 새 대화를 시작해 주세요.", true); return; }
    asideChatWipe();
    aside.session = "";
    store.set("asidesession", "");
    asideSessionLabel();
    $("asideResume").checked = false;
    aside.job = "";
    aside.offset = 0;
    aside.lines = [];
    aside.act = "";
    asideLog.innerHTML = "";
    asideStatus("");
    $("asidePrompt").value = "";
    haptic(10);
    toast("새 대화를 시작해요");
  }

  // 페이지를 다시 열면 진행 중이던 실행의 결과는 받을 수 없으니, 남은 말풍선을 정리한다.
  function asideChatInit() {
    asideChat.list = asideChatLoad();
    var stale = false;
    asideChat.list.forEach(function (m) {
      if (m.st === "run") { m.st = "stop"; m.note = "새로고침으로 결과 미확인"; stale = true; }
    });
    if (stale) asideChatSave();
    asideChatRender();
  }

  /* ---- 어사이드 출력에서 사람이 볼 답변만 골라내기 ---- */
  function asideClean(line) {
    var s = String(line == null ? "" : line);
    s = s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
    s = s.replace(/\r/g, "").replace(/[\u2800-\u28ff]/g, "");
    s = s.replace(/\s+$/, "");
    s = s.replace(/^\s*[│┃|]\s?/, "").replace(/^[\s>›»]+/, "");
    return s.replace(/\s+$/, "");
  }

  function asideIsNoise(s) {
    if (!s) return true;
    if (/^[\s\-=_~─━┄┅┈┉┊┋│┃┆┇┌┐└┘├┤┬┴┼╭╮╰╯╔╗╚╝╠╣╦╩╬.·•…⋯]+$/.test(s)) return true;
    if (/^[✔✓✅☑]\s*/.test(s) && s.length < 40) return true;
    if (/^(thinking|processing|working|waiting|running)\b[.… ]*$/i.test(s)) return true;
    if (/^(esc|Esc|ESC)\b.*(interrupt|stop|중단|멈추)/.test(s)) return true;
    if (/^[.\s]*(tokens?|토큰)[\s:]*[\d.,]+/i.test(s)) return true;
    if (/^\d+(\.\d+)?\s*(s|ms|초|sec|seconds?)$/i.test(s)) return true;
    if (/^(press|Press)\b.*\b(to|for)\b/.test(s)) return true;
    return false;
  }

  function asideIsAction(s) {
    var t = s.replace(/^[●⏺○◆◇▸▹►▶»*·]\s*/, "");
    if (/^(Read|Write|Edit|MultiEdit|Update|Bash|Shell|Run|Execute|Grep|Glob|LS|Task|TodoWrite|WebFetch|WebSearch|Browser|Navigate|Click|Type|Press|Key|Scroll|Screenshot|Snapshot|Move|Drag|Launch|Spawn|Send|Fetch|Request|Computer|Open|Visit|Search)\b\s*[(:]/i.test(t)) return true;
    if (/^\$\s+\S/.test(s)) return true;
    if (/^(명령|실행|도구|액션|Action|Tool)\s*[:：]/.test(t)) return true;
    if (/^(Ran|Read|Edited|Created|Wrote|Updated|Deleted|Searched|Opened|Launched|Clicked|Typed|Pressed|Scrolled|Navigated|Visited|Downloaded|Uploaded|Saved|Moved|Waited)\b/.test(t)) return true;
    if (/^(navigating|clicking|typing|scrolling|opening|launching|searching)\b/i.test(t)) return true;
    return false;
  }

  // 도구 호출 줄로 나뉜 구간 중 마지막 구간(어사이드가 마지막으로 한 말)을 답변으로 쓴다.
  function asideReplyText(lines) {
    var segments = [], cur = [];
    for (var i = 0; i < (lines || []).length; i++) {
      var s = asideClean(lines[i]);
      if (!s) { if (cur.length) cur.push(""); continue; }
      if (asideIsNoise(s)) continue;
      if (asideIsAction(s)) { if (cur.length) { segments.push(cur); cur = []; } continue; }
      cur.push(s);
    }
    if (cur.length) segments.push(cur);
    var texts = segments.map(function (seg) {
      return seg.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
    }).filter(function (t) { return t && t.replace(/\s/g, "").length > 1; });
    if (!texts.length) return "";
    var last = texts[texts.length - 1];
    if (texts.length > 1 && last.replace(/\s/g, "").length <= 12 && !/[.!?。]$/.test(last)) {
      last = texts[texts.length - 2] + "\n\n" + last;
    }
    return asideClip(last, ASIDE_CHAT_TEXT_MAX);
  }

  // 실행 중 출력 한 줄을 지금 하는 일(진행 말풍선)로 기억한다.
  function asideTrackLine(line) {
    var s = asideClean(line);
    if (!s || asideIsNoise(s)) return;
    aside.lines.push(s);
    if (aside.lines.length > 4000) aside.lines.splice(0, aside.lines.length - 4000);
    aside.act = s;
  }

  function asideSessionLabel() {
    setText("asideSession", aside.session || "세션 없음");
    $("asideResume").disabled = !aside.session;
    if (!aside.session) $("asideResume").checked = false;
  }

  /* ---- 어사이드 모델: 목록에서 고르거나 직접 입력 ---- */
  function asideModelValue() {
    var sel = $("asideModelSel");
    if (sel.value === "__custom") return $("asideModel").value.trim();
    return sel.value || "";
  }

  function asideModelApply(value) {
    var sel = $("asideModelSel"), custom = $("asideModel");
    var v = String(value || "").trim();
    var known = false;
    for (var i = 0; i < sel.options.length; i++) {
      if (v && sel.options[i].value === v) { known = true; break; }
    }
    if (known) {
      sel.value = v;
      custom.value = "";
      custom.classList.add("hide");
    } else if (v) {
      sel.value = "__custom";
      custom.value = v;
      custom.classList.remove("hide");
    } else {
      sel.value = "";
      custom.value = "";
      custom.classList.add("hide");
    }
    aside.model = v;
  }

  function asideModelSave() {
    aside.model = asideModelValue();
    store.set("asidemodel", aside.model);
  }

  // /health.aside 로 PC 의 어사이드 설치 상태를 보여 준다.
  function renderAsideInfo(h) {
    var box = $("asideState");
    if (!box) return;
    var info = h && h.aside ? h.aside : null;
    if (!info) {
      box.className = "statusline warn";
      box.textContent = "이 PC 에이전트에는 어사이드 연동이 없어요. 에이전트를 3.3 이상으로 업데이트해 주세요.";
      return;
    }
    if (info.available) {
      box.className = "statusline ok";
      box.textContent = "어사이드 연결됨 · " + (info.path || "aside.exe");
    } else {
      box.className = "statusline err";
      box.textContent = "PC에 어사이드(Aside) CLI가 없어요. 어사이드를 설치하면 자동으로 잡혀요.";
    }
  }

  async function asideRefresh() {
    if (!S.url) {
      $("asideState").className = "statusline warn";
      $("asideState").textContent = "PC에 연결하면 어사이드 상태를 확인해요.";
      return;
    }
    try {
      renderAsideInfo(await api("/health", { timeout: 8000 }));
    } catch (e) {
      var off = /fetch|network|load failed/i.test(e.message || "");
      $("asideState").className = "statusline " + (off ? "warn" : "err");
      $("asideState").textContent = off
        ? "PC에 연결되지 않아 어사이드 상태를 확인하지 못했어요."
        : "어사이드 상태를 확인하지 못했어요: " + e.message;
    }
  }

  function setAiMode(mode, silent) {
    if (mode !== "aside") mode = "chipper";
    aside.mode = mode;
    store.set("aimode", mode);
    $("aiModeSeg").querySelectorAll("button").forEach(function (b) {
      b.classList.toggle("on", b.dataset.aimode === mode);
    });
    $("aiChipperPane").classList.toggle("hide", mode !== "chipper");
    $("aiAsidePane").classList.toggle("hide", mode !== "aside");
    if (mode === "aside") {
      if (!S.ai.running) setText("aiHint", "어사이드 CLI 연동");
      if (!S.ai.running) aiBadge(aside.running ? "실행 중" : (aside.job ? "–" : "대기"), aside.running ? "live" : "");
      asideRefresh();
      if (aside.running) startAsidePoll();
    } else if (!S.ai.running) {
      setText("aiHint", "스텝 제한 없음");
      aiBadge("대기", "");
    }
    if (!silent) haptic(6);
  }

  function startAsidePoll() {
    if (aside.timer) return;
    aside.timer = setInterval(asidePoll, ASIDE_POLL_MS);
  }
  function stopAsidePoll() {
    clearInterval(aside.timer);
    aside.timer = 0;
  }

  async function asidePoll() {
    if (!aside.job || !S.url || aside.busy) return;
    aside.busy = true;
    var r = null;
    try {
      r = await api(
        "/aside/status?job_id=" + encodeURIComponent(aside.job) + "&offset=" + aside.offset,
        { timeout: 12000 }
      );
    } catch (e) {
      aside.busy = false;
      var pmsg = /fetch|network|load failed/i.test(e.message || "")
        ? "PC 연결이 끊겨 상태를 못 읽어요 · 다시 붙으면 이어서 볼게요"
        : e.message;
      asideStatus(pmsg, "err");
      return;
    }
    aside.busy = false;
    if (r.lines && r.lines.length) {
      r.lines.forEach(function (l) { asideLine(l); asideTrackLine(l); });
    }
    if (typeof r.next === "number") aside.offset = r.next;
    if (r.session_id && r.session_id !== aside.session) {
      aside.session = r.session_id;
      store.set("asidesession", aside.session);
      asideSessionLabel();
    }
    var secs = asideSecs(r.elapsed);
    if (r.running) {
      aside.running = true;
      asideStatus("실행 중 · " + secs + " · " + (r.permission || "guard") + (r.model ? " · " + r.model : ""), "");
      asideChatUpdate(asideChat.live, {
        t: "실행 중 · " + secs + (aside.act ? "\n" + asideClip(aside.act, 90) : ""),
        st: "run"
      });
      if (aside.mode === "aside" && !S.ai.running) {
        aiBadge("실행 중", "live");
        setText("aiHint", "어사이드 실행 중 · " + secs);
      }
      return;
    }
    stopAsidePoll();
    aside.running = false;
    $("btnAsideRun").disabled = false;
    $("btnAsideStop").disabled = true;
    $("btnAsideStop").textContent = "중지";
    var label = r.state === "done" ? "완료" : (r.state === "stopped" ? "중지됨" : "오류");
    var cls = r.state === "done" ? "ok" : (r.state === "stopped" ? "warn" : "err");
    asideLine("— " + label + " · " + secs + (r.session_id ? " · " + r.session_id : ""), cls);
    asideStatus(label + " · " + secs + (r.session_id ? " · 이어서 지시 가능" : "") + (r.error ? " · " + r.error : ""), cls);
    var reply = asideReplyText(aside.lines);
    var talk;
    if (r.state === "done") {
      talk = reply || (aside.act
        ? "끝났어요. 마지막 화면 출력: " + asideClip(aside.act, 160)
        : "끝났어요. 남은 화면 출력은 아래 [상세 실행 로그 보기]에서 볼 수 있어요.");
    } else if (r.state === "stopped") {
      talk = (reply ? reply + "\n\n" : "") + "중지했어요. 이어서 지시하면 지금 상태부터 계속해요.";
    } else {
      talk = (r.error ? r.error : "어사이드가 오류로 끝났어요.") + (reply ? "\n\n" + reply : "");
    }
    asideChatUpdate(asideChat.live, {
      t: talk,
      st: r.state === "done" ? "ok" : (r.state === "stopped" ? "stop" : "err"),
      note: label + " · " + secs + (r.session_id ? " · 이어서 지시 가능" : "")
    });
    asideChat.live = "";
    if (aside.mode === "aside" && !S.ai.running) {
      aiBadge(label, r.state === "done" ? "ok" : (r.state === "stopped" ? "" : "err"));
      setText("aiHint", label + " · " + secs);
    }
  }

  async function asideRun() {
    if (aside.running) return;
    var prompt = $("asidePrompt").value.trim();
    if (!prompt) { $("asidePrompt").focus(); toast("지시를 적어 주세요.", true); return; }
    if (!S.url) { toast("PC에 연결해 주세요.", true); return; }
    var body = { prompt: prompt, permission: aside.perm, model: asideModelValue() };
    if ($("asideResume").checked && aside.session) body.resume_id = aside.session;
    $("asidePrompt").value = "";  // 보내자마자 비워 다음 지시를 바로 칠 수 있게 한다.
    $("btnAsideRun").disabled = true;
    $("btnAsideStop").disabled = false;
    $("btnAsideStop").textContent = "중지";
    asideLog.innerHTML = "";
    aside.job = "";
    aside.offset = 0;
    aside.lines = [];
    aside.act = "";
    asideStatus("어사이드를 시작하는 중…");
    asideLine("▶ " + prompt, "head");
    asideChatPush({ r: "me", t: prompt, note: body.resume_id ? "이어서 지시" : "" });
    asideChat.live = asideChatPush({ r: "ai", t: "어사이드를 시작하는 중…", st: "run" });
    try {
      var r = await api("/aside/run", { method: "POST", timeout: 25000, body: body });
      aside.job = r.job_id;
      aside.running = true;
      if (r.command) asideLine("$ " + r.command.join(" "), "");
      asideStatus("실행 중 · 0초 · " + (r.permission || "guard") + (r.model ? " · " + r.model : ""), "");
      if (aside.mode === "aside" && !S.ai.running) { aiBadge("실행 중", "live"); setText("aiHint", "어사이드 실행 중"); }
      startAsidePoll();
    } catch (e) {
      aside.running = false;
      $("btnAsideRun").disabled = false;
      $("btnAsideStop").disabled = true;
      var emsg = /fetch|network|load failed/i.test(e.message || "")
        ? "PC에 연결되지 않았어요. PC 전원과 pc-agent.py 실행을 확인해 주세요."
        : e.message;
      asideLine("✕ " + emsg, "err");
      asideStatus(emsg, "err");
      asideChatUpdate(asideChat.live, { t: emsg, st: "err", note: "시작하지 못했어요" });
      asideChat.live = "";
      if (aside.mode === "aside" && !S.ai.running) aiBadge("오류", "err");
      toast(emsg, true);
    }
  }

  async function asideStop() {
    if (!aside.running) return;
    $("btnAsideStop").disabled = true;
    $("btnAsideStop").textContent = "멈추는 중…";
    asideStatus("중지하는 중…");
    try {
      var r = await api("/aside/stop", { method: "POST", timeout: 15000, body: { job_id: aside.job } });
      asideLine(r.stopped ? "■ 중지 요청" : (r.note || "실행 중인 작업이 없어요."), r.stopped ? "warn" : "");
    } catch (e) {
      asideLine("중지 실패: " + e.message, "err");
    }
    aside.busy = false;
    asidePoll();
  }

  $("aiModeSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () { setAiMode(b.dataset.aimode); });
  });
  $("asidePermSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      aside.perm = b.dataset.perm === "full-access" ? "full-access" : "guard";
      store.set("asideperm", aside.perm);
      $("asidePermSeg").querySelectorAll("button").forEach(function (x) {
        x.classList.toggle("on", x.dataset.perm === aside.perm);
      });
      haptic(5);
    });
  });
  $("btnAsideRun").addEventListener("click", asideRun);
  $("btnAsideStop").addEventListener("click", asideStop);
  $("btnAsideChatClear").addEventListener("click", asideChatClear);
  $("btnAsideNewChat").addEventListener("click", asideNewChat);
  $("asideModelSel").addEventListener("change", function () {
    var sel = $("asideModelSel");
    var custom = $("asideModel");
    if (sel.value === "__custom") {
      custom.classList.remove("hide");
      custom.focus();
    } else {
      custom.classList.add("hide");
      custom.value = "";
    }
    asideModelSave();
    haptic(4);
  });
  $("asideModel").addEventListener("input", asideModelSave);
  $("asidePrompt").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); asideRun(); }
  });

  /* ------------------------------------------------------------ 터미널 */
  var shellKind = "cmd";
  $("shellSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      shellKind = b.dataset.shell;
      $("shellSeg").querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
      $("cmdInput").placeholder = shellKind === "cmd" ? "ipconfig /all" : "Get-Date";
    });
  });
  $("btnRun").addEventListener("click", runCmd);
  $("cmdInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); runCmd(); }
  });
  function setOut(html) { $("termOut").innerHTML = html; }
  async function runCmd() {
    var cmd = $("cmdInput").value.trim();
    if (!cmd) { $("cmdInput").focus(); return; }
    $("btnRun").disabled = true;
    setOut('<span class="spin"></span>실행 중… ' + esc(cmd));
    try {
      var r = await api("/shell", {
        method: "POST", timeout: 15000,
        body: { cmd: cmd, shell: shellKind, timeout: 7 }
      });
      var code = r.exit_code;
      var cls = code === 0 ? "ok" : "err";
      var html = '<div class="meta">' + esc(cmd) + '<span class="badge ' + cls + '">exit ' + esc(code == null ? "?" : code) + "</span>" +
        (r.elapsed != null ? " · " + r.elapsed + "s" : "") + "</div>";
      if (r.stdout) html += esc(r.stdout);
      if (r.stderr) html += (r.stdout ? "\n" : "") + '<span class="err">' + esc(r.stderr) + "</span>";
      if (!r.stdout && !r.stderr) html += '<span style="color:#7d8ea3">(출력 없음)</span>';
      setOut(html);
    } catch (e) {
      setOut('<div class="meta">' + esc(cmd) + '<span class="badge err">실패</span></div><span class="err">' + esc(e.message) + "</span>");
    } finally {
      $("btnRun").disabled = false;
      refreshFrameNow();
    }
  }

  /* ------------------------------------------------------------ 설정/진단 */
  $("setUrl").value = store.get("url", "");
  $("setToken").value = "";
  $("setToken").placeholder = "기본 토큰 내장 · 바꿀 때만 입력";

  $("btnSave").addEventListener("click", function () {
    var url = $("setUrl").value.trim();
    var token = $("setToken").value.trim();
    if (token) { S.token = token; store.set("token", token); $("setToken").value = ""; }
    if (url) store.set("url", url);
    S.url = url || "";
    closeWS();
    connect(url);
    toast("저장했어요 · 연결합니다");
  });

  $("btnDiscover").addEventListener("click", async function () {
    try {
      var url = await fetchEndpoint();
      S.url = url;
      store.set("url", url);
      $("setUrl").value = url;
      toast("PC 주소를 찾았어요");
      connect(url);
    } catch (e) { toast(e.message, true); }
  });

  async function diagnose() {
    var log = $("diagLog");
    log.style.display = "block";
    log.textContent = "";
    function line(s) { log.textContent += s + "\n"; }
    line("[1/4] 주소 저장소 확인…");
    var url = "";
    try {
      url = await fetchEndpoint();
      line("  OK " + url);
      S.url = url; store.set("url", url); $("setUrl").value = url;
    } catch (e) {
      line("  실패: " + e.message);
      line("  → PC에서 python pc-agent.py 가 실행 중인지 확인하세요.");
      return;
    }
    line("[2/4] 에이전트 /health…");
    try {
      var h = await api("/health", { timeout: 8000 });
      line("  OK " + (h.host || "PC") + " · " + (h.os || "") + " · v" + (h.agent_version || h.version));
      if (h.version && Number(h.version.split(".")[0]) < 3) line("  ! 에이전트가 3.0 미만입니다. 업데이트하세요.");
    } catch (e) {
      line("  실패: " + e.message);
      return;
    }
    line("[3/4] 화면 프레임…");
    try {
      var t0 = performance.now();
      var s = await api("/screenshot?mode=turbo", { timeout: 9000 });
      line("  OK " + (s.w || "?") + "×" + (s.h || "?") + " · " + (s.bytes || 0) + " bytes · " + Math.round(performance.now() - t0) + "ms");
      if (s.capture_error) line("  ! 화면 캡처 오류: " + s.capture_error);
      if (s.image_b64) applyB64(s.image_b64, s.w, s.h);
    } catch (e) { line("  실패: " + e.message); }
    line("[4/4] WebSocket…");
    try {
      openWS();
      await sleep(800);
      line(S.wsReady ? "  OK 실시간 직통" : "  대기 · HTTP 모드로 계속 동작");
    } catch (e) { line("  실패: " + e.message); }
    line("진단 끝.");
  }
  $("btnDiag").addEventListener("click", diagnose);
  $("btnEmptyDiag").addEventListener("click", function () { setTab("settings"); diagnose(); });
  $("btnEmptySettings").addEventListener("click", function () { setTab("settings"); $("setUrl").focus(); });

  $("btnReconnect").addEventListener("click", function () {
    closeWS();
    S.reconnectStep = 0;
    connect();
    toast("다시 연결합니다");
  });

  $("btnUpdateCheck").addEventListener("click", async function () {
    var info = $("updateInfo");
    info.style.display = "block";
    info.className = "statusline";
    info.innerHTML = '<span class="spin"></span>확인 중…';
    try {
      var d = await api("/update_check?check=1", { timeout: 12000 });
      setText("updateState", d.newer ? "새 버전 " + d.remote : "최신 " + d.current);
      info.className = "statusline " + (d.newer ? "warn" : "ok");
      info.textContent = d.newer
        ? "새 버전 " + d.remote + " 이 있어요. [지금 업데이트]를 누르면 PC가 받아서 재시작해요."
        : "이미 최신 버전입니다 (" + d.current + ")";
    } catch (e) {
      info.className = "statusline err";
      info.textContent = e.message;
    }
  });
  $("btnUpdateApply").addEventListener("click", async function () {
    var info = $("updateInfo");
    info.style.display = "block";
    info.className = "statusline";
    info.innerHTML = '<span class="spin"></span>업데이트 받는 중… (PC가 잠시 재시작해요)';
    try {
      var d = await api("/self_update", { method: "POST", body: {}, timeout: 30000 });
      if (d.updated) {
        info.className = "statusline ok";
        info.textContent = d.from + " → " + d.to + " 업데이트 완료 · 재시작 중이에요. 10초 뒤 자동으로 다시 붙어요.";
        setTimeout(function () { closeWS(); connect(); }, 9000);
      } else {
        info.className = "statusline ok";
        info.textContent = "이미 최신 버전이에요 (" + d.current + ").";
      }
    } catch (e) {
      info.className = "statusline err";
      info.textContent = e.message;
    }
  });

  $("btnScreenshotWhat").addEventListener("click", function () {
    toast("터보: 720p q35 (가장 빠름) · 균형: 900p q55 · 선명: 1080p q75");
  });

  // 설치
  var installEvent = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    installEvent = e;
    $("btnInstall").textContent = "앱 설치";
  });
  $("btnInstall").addEventListener("click", async function () {
    var st = $("installState");
    st.style.display = "block";
    if (installEvent) {
      installEvent.prompt();
      var res = await installEvent.userChoice.catch(function () { return {}; });
      st.className = "statusline ok";
      st.textContent = res && res.outcome === "accepted" ? "설치했어요. 홈 화면에서 열어 보세요." : "설치를 취소했어요. 브라우저 메뉴에서 언제든 추가할 수 있어요.";
      installEvent = null;
      return;
    }
    st.className = "statusline";
    st.textContent = "브라우저 메뉴(⋮ 또는 공유) → '홈 화면에 추가'를 누르면 앱처럼 설치돼요. iPhone은 공유 → 홈 화면에 추가.";
  });

  /* ------------------------------------------------------------ 시작 */
  function refreshFrameNow() {
    if (S.wsReady) { sendCfg(); return; }
    if (S.online) { stopHttpLoop(); startHttpLoop(); }
  }

  (async function boot() {
    var params = new URLSearchParams(location.search);
    var tab = params.get("tab");
    var qUrl = params.get("url");
    var qToken = params.get("token");
    if (qToken) { S.token = qToken; store.set("token", qToken); }
    S.token = S.token || DEFAULT_TOKEN;
    if (qUrl) { S.url = String(qUrl).replace(/\/+$/, ""); store.set("url", S.url); }
    loadShortcuts();
    renderShortcuts();
    fillModels();
    // 치퍼 기본 모델이 muse-ember 로 바뀌었다(예전 기본값을 그대로 쓰던 경우만 한 번 바꾼다).
    if (store.get("modeldefault", "") !== "muse-ember") {
      if (!store.get("model") || store.get("model") === "claude-haiku-5.5") {
        S.model = "muse-ember";
        store.set("model", S.model);
        fillModels();
      }
      store.set("modeldefault", "muse-ember");
    }
    asideModelApply(aside.model);
    asideSessionLabel();
    aiChatInit();
    asideChatInit();
    $("asidePermSeg").querySelectorAll("button").forEach(function (x) {
      x.classList.toggle("on", x.dataset.perm === aside.perm);
    });
    setAiMode(aside.mode, true);
    setTab(tab && document.getElementById("pane-" + tab) ? tab : "screen");
    if ("serviceWorker" in navigator) {
      try { navigator.serviceWorker.register("./sw.js"); } catch (e) {}
    }
    if (S.url) { $("setUrl").value = S.url; }
    await connect();
    if (aside.mode === "aside") asideRefresh();
    loadSysinfo();
    setInterval(function () {
      if (document.hidden) return;
      if (screenVisible()) {
        var now = performance.now();
        if (now - S.lastFrame < 1500) loadSysinfo();
      }
      $("latencyPill").textContent = S.latency ? S.latency + " ms" : "– ms";
    }, 5000);
    setInterval(function () {
      if (!S.online && !document.hidden) connect();
    }, 45000);
    // 연결 감시: 직통이 끊겼는데 재연결 예약이 비어 있으면 곧바로 다시 시도한다.
    setInterval(function () {
      if (document.hidden || S.connecting || S.wsReady || S.reconnectTimer) return;
      scheduleReconnect();
    }, 4000);
  })();
})();
