"""pc-remote 정적 검사 + 에이전트 HTTP 동작 검사(외부 패키지 없이).

실행: python3 tests/test_pc_remote.py
"""

import importlib.util
import json
import os
import re
import sys
import threading
import urllib.error
import urllib.request
from html.parser import HTMLParser
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FAILS = []


def check(name, cond, detail=""):
    print(("  OK  " if cond else "  FAIL") + " " + name + ("" if cond else " · " + str(detail)))
    if not cond:
        FAILS.append(name)


# ---------------------------------------------------------------- 정적 검사
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}


class HtmlCheck(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.errors, self.ids = [], [], []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if "id" in a:
            self.ids.append(a["id"])
        if tag not in VOID:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        a = dict(attrs)
        if "id" in a:
            self.ids.append(a["id"])

    def handle_endtag(self, tag):
        if tag in VOID:
            return
        if not self.stack:
            self.errors.append("stray </%s>" % tag)
            return
        if self.stack[-1] != tag:
            if tag in self.stack:
                while self.stack and self.stack[-1] != tag:
                    self.errors.append("unclosed <%s>" % self.stack.pop())
                if self.stack:
                    self.stack.pop()
            else:
                self.errors.append("unexpected </%s>" % tag)
            return
        self.stack.pop()


def test_html():
    print("[html]")
    html = open(os.path.join(ROOT, "index.html"), encoding="utf-8").read()
    js = open(os.path.join(ROOT, "app.js"), encoding="utf-8").read()
    c = HtmlCheck()
    c.feed(html)
    check("태그 균형", not c.errors and not c.stack, (c.errors[:3], c.stack[:3]))
    dups = sorted({i for i in c.ids if c.ids.count(i) > 1})
    check("id 중복 없음", not dups, dups)
    refs = set(re.findall(r'\$\("([^"]+)"\)', js)) | set(re.findall(r'getElementById\("([^"]+)"\)', js))
    missing = sorted(r for r in refs if r not in c.ids)
    check("app.js 의 $() 참조가 모두 DOM 에 있음", not missing, missing)
    for need in ("asideChat", "btnAsideNewChat", "btnAsideChatClear", "asideModelSel", "asideModel",
                 "btnSearchClear", "btnWebOpen", "webQuery", "btnOptimize", "btnOptAuto", "optState",
                 "typeLive", "asideRawBox"):
        check("요소 있음: " + need, ('id="%s"' % need) in html)
    check("상세 실행 로그가 details 안", '<details class="rawlog"' in html and "상세 실행 로그 보기" in html)
    # 버전은 agent-version.json 하나를 기준으로 html·sw 캐시 버스터·에이전트가 같은지 본다.
    av = json.load(open(os.path.join(ROOT, "agent-version.json"), encoding="utf-8"))
    ver = str(av.get("version") or "")
    check("agent-version.json 버전 형식", bool(re.match(r"^\d+\.\d+\.\d+$", ver)), ver)
    check("app.js 캐시 버스터 = 버전", ('app.js?v=' + ver) in html, ver)
    sw = open(os.path.join(ROOT, "sw.js"), encoding="utf-8").read()
    check("sw.js 캐시 버전", ("pc-remote-v" + ver.replace(".", "-")) in sw and ("app.js?v=" + ver) in sw, ver)
    agent_src = open(os.path.join(ROOT, "pc-agent.py"), encoding="utf-8").read()
    check("에이전트 AGENT_VERSION 일치", ('AGENT_VERSION = "%s"' % ver) in agent_src, ver)
    for token in ("muse-ember", "openai/gpt-5.6-sol", "anthropic/claude-sonnet-5.5", "google/gemini-3.0-pro"):
        check("어사이드 모델 옵션: " + token, ('value="%s"' % token) in html)
    check("치퍼 기본 모델 muse-ember", 'var FALLBACK_MODELS = [\n    "muse-ember"' in js)
    check("실시간 입력 토글", 'id="typeLive"' in html and "compositionend" in js)
    check("닫기 확인 팝업 없음", "정말?" not in js)


def test_js_syntax():
    print("[js]")
    try:
        from py_mini_racer import MiniRacer
    except Exception as exc:  # pragma: no cover
        print("  SKIP (py_mini_racer 없음:", exc, ")")
        return
    src = open(os.path.join(ROOT, "app.js"), encoding="utf-8").read()
    ctx = MiniRacer()
    ctx.eval("var SRC=" + json.dumps(src) + ";")
    try:
        ctx.eval("new Function(SRC); 'ok'")
        check("app.js 문법", True)
    except Exception as exc:
        check("app.js 문법", False, exc)


def test_reply_parser():
    print("[aside 답변 추출]")
    try:
        from py_mini_racer import MiniRacer
    except Exception:
        print("  SKIP")
        return
    src = open(os.path.join(ROOT, "app.js"), encoding="utf-8").read()

    def grab(name):
        i = src.index("function " + name + "(")
        depth, k = 0, src.index("{", i)
        while True:
            ch = src[k]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    break
            k += 1
        return src[i:k + 1]

    code = "var ASIDE_CHAT_TEXT_MAX=3000;\n" + "\n".join(
        grab(n) for n in ("asideClip", "asideClean", "asideIsNoise", "asideIsAction", "asideReplyText"))
    code += """
    var R = {};
    R.final = asideReplyText(["\\u001b[32m●\\u001b[0m Navigate(https://naver.com)", "날씨를 확인했어요.", "서울 3도, 맑음입니다."]);
    R.toolOnly = asideReplyText(["● Read(a.txt)", "● Bash(dir)"]);
    R.noise = asideReplyText(["──────", "⠋ thinking", "Press Esc to interrupt", "창을 닫았습니다."]);
    JSON.stringify(R);
    """
    ctx = MiniRacer()
    ctx.eval(code)
    out = json.loads(ctx.eval("JSON.stringify(R)"))
    check("마지막 답변만 말풍선으로", out["final"] == "날씨를 확인했어요.\n서울 3도, 맑음입니다.", out["final"])
    check("도구 줄만 있으면 빈 답변", out["toolOnly"] == "", out["toolOnly"])
    check("잡음 줄 제거", out["noise"] == "창을 닫았습니다.", out["noise"])
    return out


def load_agent():
    os.environ["PC_AGENT_DRY_RUN"] = "1"
    spec = importlib.util.spec_from_file_location("pc_agent_mod", os.path.join(ROOT, "pc-agent.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def start_server(mod, token="test-token"):
    mod.TOKEN = token
    mod.TOKENS = [token]
    srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, "http://127.0.0.1:%d" % srv.server_address[1]


def req(base, path, token="test-token", body=None, method=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    r = urllib.request.Request(base + path, data=data, method=method or ("POST" if body is not None else "GET"))
    r.add_header("Authorization", "Bearer " + token)
    if data:
        r.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(r, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, json.loads(exc.read().decode("utf-8"))
        except Exception:
            return exc.code, {}


def test_agent(mod):
    print("[agent http]")
    srv, base = start_server(mod)
    try:
        code, health = req(base, "/health")
        check("/health 200 · 3.4", code == 200 and health.get("version") == "3.4", (code, health.get("version")))
        check("/health caps 에 optimize·open_search", "optimize" in health.get("caps", []) and
              "open_search" in health.get("caps", []), health.get("caps"))

        code, opt = req(base, "/optimize")
        check("/optimize 상태", code == 200 and opt.get("optimize", {}).get("auto") is True, opt)

        code, opt = req(base, "/optimize", body={"action": "auto", "auto": False})
        check("자동 정리 끄기", code == 200 and opt.get("optimize", {}).get("auto") is False, opt)
        code, opt = req(base, "/optimize", body={"action": "auto", "auto": True})
        check("자동 정리 켜기", code == 200 and opt.get("optimize", {}).get("auto") is True, opt)

        code, run = req(base, "/optimize", body={"action": "run", "reason": "테스트"})
        check("지금 정리 실행", code == 200 and run.get("ok") is True and "summary" in run, run)
        check("정리 기록에 남음", bool(run.get("optimize", {}).get("history")), run.get("optimize"))

        code, info = req(base, "/sysinfo")
        check("/sysinfo 에 optimize 포함", code == 200 and "optimize" in info, list(info)[:6])

        code, opened = req(base, "/open_url", body={"url": "오늘 서울 날씨"})
        check("검색어 → 네이버 검색 URL", code == 200 and "search.naver.com" in (opened.get("url") or ""), opened)
        check("kind=search", opened.get("kind") == "search", opened.get("kind"))

        code, opened = req(base, "/open_url", body={"url": "오늘 서울 날씨", "engine": "google"})
        check("검색어 → 구글 검색 URL", "google.com/search" in (opened.get("url") or ""), opened.get("url"))

        code, opened = req(base, "/open_url", body={"url": "naver.com"})
        check("맨 도메인 → https", opened.get("url") == "https://naver.com", opened.get("url"))

        code, opened = req(base, "/open_url", body={"url": "https://example.com/a?b=1"})
        check("주소는 그대로", opened.get("url") == "https://example.com/a?b=1" and opened.get("kind") == "url", opened)

        code, bad = req(base, "/open_url", body={"url": "   "})
        check("빈 입력은 400", code == 400, (code, bad))

        code, typed = req(base, "/act?fmt=json", body={"type": "key", "key": "BackSpace", "count": 3}, method="POST")
        check("key count 반복", code == 200 and typed.get("count") == 3, typed)

        code, typed = req(base, "/act?fmt=json", body={"type": "type", "text": "abc", "plain": True}, method="POST")
        check("plain 타이핑", code == 200 and (typed.get("dry_run") is True or typed.get("method") in ("write", "paste")),
              {k: typed.get(k) for k in ("dry_run", "method", "chars")})

        code, win = req(base, "/windows")
        check("/windows 응답", code == 200 and "windows" in win, win)

        code, files = req(base, "/files/list?root=home&path=")
        check("/files/list 응답", code == 200 and "entries" in files, list(files)[:5])

        code, unauth = req(base, "/health", token="wrong")
        check("잘못된 토큰 401", code == 401, code)
    finally:
        srv.shutdown()


def main():
    test_html()
    test_js_syntax()
    test_reply_parser()
    test_agent(load_agent())
    print()
    if FAILS:
        print("FAILED:", len(FAILS), FAILS)
        return 1
    print("ALL_PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
