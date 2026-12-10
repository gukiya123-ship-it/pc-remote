"""AI 스텝 파이프라인 단위 검사(화면·네트워크 없이).

- 배치 액션 파싱(단일/배열/최대 3개/중간 done/요소 번호 클릭)
- 히스토리·계획 포맷팅 구조화
- 320px 썸네일 해시 안정화 감지(_settled_frame 이 전체 캡처 1회만 하는지)
- JSON 파싱(_extract_json)·관대한 수리·think 보존
- 모니터 선택과 요소 클릭 좌표 환산(듀얼 모니터)
- ai_step 한 스텝 전체(모델 호出 모의) — 응답에 화면이 실리지 않는지

실행: python3 tests/test_ai_pipeline.py
"""

import importlib.util
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FAILS = []


def check(name, cond, detail=""):
    print(("  OK  " if cond else "  FAIL") + " " + name + ("" if cond else " · " + str(detail)))
    if not cond:
        FAILS.append(name)


def load_agent():
    os.environ["PC_AGENT_DRY_RUN"] = "1"
    spec = importlib.util.spec_from_file_location("pc_agent_ai_mod", os.path.join(ROOT, "pc-agent.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ------------------------------------------------------------ JSON 파싱
def test_json(mod):
    print("[json 파싱]")
    obj = mod._extract_json('{"action":"click","rx":0.5,"ry":0.5}')
    check("평범한 객체", isinstance(obj, dict) and obj["action"] == "click", obj)

    obj = mod._extract_json('```json\n{"thought":"t","action":"done","message":"끝"}\n```')
    check("코드펜스", isinstance(obj, dict) and obj["action"] == "done", obj)

    obj = mod._extract_json('앞말 <think>고민 중 {가짜} 포함</think> {"action":"type","text":"a"} 뒷말')
    check("think 안의 { } 를 액션으로 오해하지 않음", isinstance(obj, dict) and obj.get("action") == "type", obj)

    think, body = mod._split_think("앞 <think>  여러 줄\n  생각   정리  </think> 뒤")
    check("think 보존", think == "여러 줄 생각 정리" and body.startswith("앞"), (think, body))

    obj = mod._extract_json('{"action":"click","rx":0.10,"ry":0.20,}')
    check("트레일링 콤마 수리", isinstance(obj, dict) and obj.get("ry") == 0.20, obj)

    obj = mod._extract_json('{"action":"type","text":"“따옴표”"}')
    check("스마트 따옴표 수리", isinstance(obj, dict), obj)

    obj = mod._extract_json('[{"action":"hotkey","keys":["ctrl","t"]},{"action":"type","text":"x"}]')
    check("액션 배열만 온 경우", isinstance(obj, dict) and len(obj.get("actions") or []) == 2, obj)

    check("잘린 JSON 은 None", mod._extract_json('{"action":"click","rx":0.3') is None)
    check("빈 본문은 None", mod._extract_json("") is None)


# ------------------------------------------------------------ 액션 파싱
def test_actions(mod):
    print("[배치 액션]")
    acts = mod._normalize_actions({"thought": "t", "action": "click", "rx": 0.4, "ry": 0.5})
    check("단일 액션", len(acts) == 1 and acts[0]["type"] == "click" and acts[0]["rx"] == 0.4, acts)

    obj = {
        "thought": "검색",
        "actions": [
            {"action": "click", "rx": 0.5, "ry": 0.2},
            {"action": "type", "text": "날씨"},
            {"action": "hotkey", "keys": ["enter"]},
        ],
    }
    acts = mod._normalize_actions(obj)
    check("3개 배치", [a["type"] for a in acts] == ["click", "type", "hotkey"], acts)
    check("thought 상속", all(a.get("thought") == "검색" for a in acts), acts)

    obj = {"actions": [{"action": "type", "text": str(i)} for i in range(5)]}
    acts = mod._normalize_actions(obj)
    check("최대 3개로 제한", len(acts) == 3, len(acts))

    obj = {"actions": [{"action": "click", "rx": 0.1, "ry": 0.1}, {"action": "done", "message": "끝"},
                       {"action": "type", "text": "무시"}]}
    acts = mod._normalize_actions(obj)
    check("done 뒤는 버림", [a["type"] for a in acts] == ["click", "done"], acts)

    acts = mod._normalize_actions({"actions": [{"action": "nonsense"}, {"action": "scroll", "dy": -200}]})
    check("알 수 없는 액션은 버림", [a["type"] for a in acts] == ["scroll"], acts)

    acts = mod._normalize_actions({"action": "click", "element": 7})
    check("요소 번호 클릭", acts and acts[0].get("element") == 7 and acts[0].get("rx") is None, acts)

    acts = mod._normalize_actions(None)
    check("빈 입력은 빈 목록", acts == [], acts)

    acts = mod._normalize_actions({"action": "type", "text": "가" * 5000})
    check("입력 길이 상한", len(acts[0]["text"]) == 4000, len(acts[0]["text"]))


# ------------------------------------------------------------ 계획·히스토리
def test_plan_history(mod):
    print("[계획·히스토리]")
    plan = mod._normalize_plan(["1. 크롬 열기", "[x] 2. 검색", "3. 확인"])
    check("계획 목록", plan == ["1. 크롬 열기", "[x] 2. 검색", "3. 확인"], plan)

    plan = mod._normalize_plan([{"step": "열기", "status": "done"}, {"text": "검색"}])
    check("딕셔너리 계획", plan == ["[x] 열기", "검색"], plan)

    plan = mod._normalize_plan("하나\n둘")
    check("문자열 계획", plan == ["하나", "둘"], plan)

    plan = mod._normalize_plan([str(i) for i in range(9)])
    check("계획 6개 제한", len(plan) == 6, len(plan))

    text = mod._plan_text([])
    check("계획 없으면 세우라고 안내", "아직 없음" in text, text)
    text = mod._plan_text(["[x] 하나", "둘"])
    check("계획 본문", "[x] 하나" in text and "둘" in text, text)

    history = [
        {"step": 1, "action": {"type": "click", "rx": 0.1, "ry": 0.2}, "label": "click 0.1,0.2 (left)",
         "result": "ok", "changed": True, "think": "검색창을 눌렀어요"},
        {"step": 2, "actions": [{"type": "type", "text": "날씨"}, {"type": "hotkey", "keys": ["enter"]}],
         "label": "type '날씨' → hotkey enter", "result": "ok", "changed": False, "thought": "입력"},
        {"step": 3, "action": {"type": "user"}, "thought": "이전 사용자 지시: 요약해줘", "result": "ok"},
    ]
    text = mod._history_text(history)
    check("스텝 번호 표시", "step 1:" in text and "step 2:" in text, text)
    check("배치 라벨", "type '날씨' → hotkey enter" in text, text)
    check("화면 변화 표시", "화면 바뀜" in text and "화면 그대로" in text, text)
    check("think 보존", "검색창을 눌렀어요" in text, text)

    long_hist = [{"step": i, "action": {"type": "scroll", "dy": i}, "result": "x" * 500} for i in range(60)]
    text = mod._history_text(long_hist)
    check("최근 24개만", text.count("- step") == mod.AI_HISTORY_MAX, text.count("- step"))
    check("결과 300자까지만", "x" * 301 not in text, "too long")

    streak, sig = mod._repeat_streak(history + [
        {"action": {"type": "scroll", "dy": -100}},
        {"action": {"type": "scroll", "dy": -100}},
        {"action": {"type": "scroll", "dy": -100}},
    ])
    check("반복 감지", streak == 3 and sig.startswith("scroll"), (streak, sig))

    label = mod._actions_label([{"type": "click", "element": 3, "rx": 0.2, "ry": 0.3, "button": "left"},
                                {"type": "type", "text": "a"}])
    check("배치 한 줄 라벨", "click" in label and "type 'a'" in label, label)


# ------------------------------------------------------------ 모니터·좌표
def test_monitor(mod):
    print("[모니터·좌표]")
    mons = [
        {"left": 0, "top": 0, "width": 1920, "height": 1080},
        {"left": 1920, "top": 0, "width": 2560, "height": 1440},
    ]
    got = mod._pick_monitor(mons, (2000, 100, 2400, 700))
    check("보조 모니터 선택", got and got["left"] == 1920, got)

    got = mod._pick_monitor(mons, (100, 100, 900, 700))
    check("주 모니터 선택", got and got["left"] == 0, got)

    got = mod._pick_monitor(mons, (-800, -600, -400, -300))
    check("화면 밖 창은 None", got is None, got)

    check("모니터 정보 검증", mod._as_monitor({"left": 0, "top": 0, "width": 100, "height": 50}) is not None)
    check("잘못된 모니터는 None", mod._as_monitor({"left": 0, "top": 0, "width": 0, "height": 0}) is None)

    x, y = mod._point(0.0, 0.0, {"left": 1920, "top": 0, "width": 2560, "height": 1440})
    check("보조 모니터 왼쪽 위", (x, y) == (1920, 0), (x, y))
    x, y = mod._point(1.0, 1.0, {"left": 1920, "top": 0, "width": 2560, "height": 1440})
    check("보조 모니터 오른쪽 아래", (x, y) == (1920 + 2559, 1439), (x, y))

    items = mod._uia_norm([
        {"t": "Button", "n": "저장", "l": 100, "p": 200, "w": 80, "h": 30, "e": True},
        {"t": "Pane", "n": "", "l": 0, "p": 0, "w": 1920, "h": 1080, "e": True},
        {"t": "Edit", "n": "검색", "l": 2000, "p": 100, "w": 400, "h": 40, "e": True},
    ])
    check("이름 없는 Pane 제외", len(items) == 2 and items[0]["i"] == 0, items)
    lines = mod.uia_prompt_lines(items, {"left": 0, "top": 0, "width": 1920, "height": 1080})
    check("다른 모니터 요소는 빼고", len(lines) == 1, lines)
    check("번호·이름·좌표 형식", "[0] Button \"저장\" at" in lines[0], lines)
    hit = mod.uia_find(items, 0)
    check("번호로 요소 찾기", hit and hit["name"] == "저장", hit)
    check("없는 번호는 None", mod.uia_find(items, 9) is None)

    act = mod._resolve_element_click({"type": "click", "element": 0, "button": "left"}, items,
                                     {"left": 0, "top": 0, "width": 1920, "height": 1080})
    check("요소 중심 좌표 환산", act and abs(act["rx"] - 140 / 1919) < 0.001 and abs(act["ry"] - 215 / 1079) < 0.001, act)
    check("없는 요소는 None", mod._resolve_element_click({"type": "click", "element": 5}, items,
                                                        {"left": 0, "top": 0, "width": 1920, "height": 1080}) is None)


# ------------------------------------------------------------ 안정화 감지
def test_settle(mod):
    print("[화면 안정화]")
    calls = {"probe": 0, "frame": 0}
    seq = ["a", "b", "c", "c"]

    def fake_probe(monitor=None):
        calls["probe"] += 1
        return seq[min(calls["probe"] - 1, len(seq) - 1)]

    def fake_frame(monitor=None):
        calls["frame"] += 1
        return b"jpeg", 1536, 864, "final-hash"

    old_probe, old_frame = mod.probe_digest, mod.ai_frame
    mod.probe_digest, mod.ai_frame = fake_probe, fake_frame
    try:
        data, w, h, digest, probes = mod._settled_frame(max_wait=2.0, quiet=0.01)
        check("전체 캡처는 1회만", calls["frame"] == 1, calls)
        check("변화가 멈춘 뒤 종료", calls["probe"] == 4, calls)
        check("settle 결과", (data, w, h, digest) == (b"jpeg", 1536, 864, "final-hash"), (data, digest))

        calls.update(probe=0, frame=0)
        seq[:] = ["same", "same"]
        data, w, h, digest, probes = mod._settled_frame(max_wait=2.0, quiet=0.01)
        check("변화 없으면 2번만 보고 종료", calls["probe"] == 2 and calls["frame"] == 1, calls)

        calls.update(probe=0, frame=0)
        seq[:] = ["n{}".format(i) for i in range(200)]
        mod._settled_frame(max_wait=0.05, quiet=0.02)
        check("계속 바뀌어도 전체 캡처는 1회", calls["frame"] == 1, calls)
    finally:
        mod.probe_digest, mod.ai_frame = old_probe, old_frame

    check("AI 캡처 설정 분리", mod.AI_CAPTURE["width"] >= 1440 and 60 <= mod.AI_CAPTURE["quality"] <= 80,
          mod.AI_CAPTURE)
    check("스트리밍은 저화질 유지", mod.MODE_PRESETS["turbo"]["quality"] == 35, mod.MODE_PRESETS["turbo"])
    check("썸네일 해시 폭", mod.SETTLE_THUMB_WIDTH == 320, mod.SETTLE_THUMB_WIDTH)


# ------------------------------------------------------------ ai_step 한 스텝
class FakeWorld(object):
    """ai_step 이 만지는 바깥 세계(모델·캡처·입력·UIA)를 바꿔 끼운다."""

    def __init__(self, mod, replies, hashes=("h1", "h2")):
        self.mod = mod
        self.replies = list(replies)
        self.hashes = list(hashes)
        self.calls = {"chat": 0, "actions": [], "settle": 0}
        self.old = {}

    def __enter__(self):
        m = self.mod
        self.old = {
            "_http_json": m._http_json,
            "_settled_frame": m._settled_frame,
            "perform_action": m.perform_action,
            "uia_elements": m.uia_elements,
            "capture_target": m.capture_target,
            "active_window": m.active_window,
            "_foreground_hwnd": m._foreground_hwnd,
            "grab_frame": m.grab_frame,
        }

        def fake_http(url, payload=None, headers=None, timeout=15.0):
            self.calls["chat"] += 1
            if not self.replies:
                reply = "{}"
            else:
                reply = self.replies.pop(0)
            return {"model": "fake-model", "choices": [{"message": {"content": reply}, "finish_reason": "stop"}],
                    "usage": {"total_tokens": 100}}

        def fake_settle(max_wait=1.6, quiet=0.14, monitor=None):
            self.calls["settle"] += 1
            digest = self.hashes.pop(0) if self.hashes else "h-end"
            return b"jpeg", 1536, 864, digest, 1

        def fake_action(body):
            self.calls["actions"].append(dict(body))
            return {"ok": True, "x": 10, "y": 20, "keys": body.get("keys"), "exit_code": 0}

        m._http_json = fake_http
        m._settled_frame = fake_settle
        m.perform_action = fake_action
        m.uia_elements = lambda hwnd=None, limit=0: ([{"i": 0, "type": "Button", "name": "저장", "auto": "",
                                                      "rect": (100, 100, 200, 140), "enabled": True, "depth": 1}],
                                                     {"engine": "fake", "error": "", "ms": 3.0})
        m.capture_target = lambda: {"left": 0, "top": 0, "width": 1920, "height": 1080}
        m.active_window = lambda: {"title": "메모장", "proc": "notepad.exe", "pid": 1}
        m._foreground_hwnd = lambda: 12345
        m.grab_frame = lambda mode="turbo", cursor=True, max_bytes=None: (b"preview", 1280, 720, "p", "turbo")
        return self

    def __exit__(self, *exc):
        for k, v in self.old.items():
            setattr(self.mod, k, v)
        return False


def test_ai_step(mod):
    print("[ai_step]")
    reply = json.dumps({
        "thought": "검색창을 누르고 검색",
        "plan": ["[x] 메모장 열기", "검색어 입력", "결과 확인"],
        "think": "먼저 요소 0을 누른다",
        "actions": [
            {"action": "click", "element": 0},
            {"action": "type", "text": "날씨"},
            {"action": "hotkey", "keys": ["enter"]},
        ],
    })
    with FakeWorld(mod, [reply], hashes=("h1", "h2")) as world:
        t0 = time.monotonic()
        out = mod.ai_step({"goal": "날씨 검색", "step": 3, "history": [], "since": "h0", "permission": "full-access"})
        elapsed = time.monotonic() - t0
    check("응답에 화면 없음", "image_b64" not in out, list(out)[:8])
    check("배치 3개 그대로", len(out.get("actions") or []) == 3, out.get("actions"))
    check("세 액션 실행", len(world.calls["actions"]) == 3, world.calls["actions"])
    first = world.calls["actions"][0]
    check("요소 클릭이 좌표로 환산됨", first.get("rx") is not None and abs(first["rx"] - 0.0782) < 0.01, first)
    check("클릭에 캡처 모니터 실림", first.get("monitor", {}).get("width") == 1920, first.get("monitor"))
    check("타이핑도 실행", world.calls["actions"][1].get("text") == "날씨", world.calls["actions"][1])
    check("액션 뒤 동기화 대기는 짧음", elapsed < 1.0, round(elapsed, 2))
    check("settle 2회(판단 전·후)", world.calls["settle"] == 2, world.calls["settle"])
    check("화면 변화 감지", out.get("changed") is True, out.get("changed"))
    check("계획 되돌려줌", out.get("plan", [])[:1] == ["[x] 메모장 열기"], out.get("plan"))
    check("think 보존", "요소 0" in (out.get("think") or ""), out.get("think"))
    check("uia 정보", out.get("uia", {}).get("engine") == "fake", out.get("uia"))
    check("timings 제공", "settle_ms" in out.get("timings", {}), out.get("timings"))

    # 화면이 그대로면 changed=False 로 알려 준다.
    reply2 = json.dumps({"thought": "스크롤", "action": "scroll", "dy": -300})
    with FakeWorld(mod, [reply2], hashes=("same", "same")):
        out = mod.ai_step({"goal": "스크롤", "step": 1, "history": []})
    check("변화 없음 표시", out.get("changed") is False and "그대로" in (out.get("note") or ""), out.get("note"))

    # JSON 이 깨지면 같은 스텝 안에서 한 번 더 물어본다.
    with FakeWorld(mod, ["그냥 문장만", reply]) as world:
        out = mod.ai_step({"goal": "재시도", "step": 2, "history": []})
    check("형식 오류 시 재호출", world.calls["chat"] == 2, world.calls["chat"])
    check("재호출 결과를 사용", len(out.get("actions") or []) == 3, out.get("actions"))

    with FakeWorld(mod, ["문장", "또 문장"]) as world:
        out = mod.ai_step({"goal": "실패", "step": 1, "history": []})
    check("두 번 다 실패하면 오류 반환", out.get("ok") is False and bool(out.get("error")), out.get("error"))
    check("재시도까지 했으면 클라이언트에 retry 안내", world.calls["chat"] == 2 and out.get("retry") is True,
          (world.calls["chat"], out.get("retry")))

    # 목록에 없는 요소 번호 → 피드백 후 재호출
    bad = json.dumps({"action": "click", "element": 9})
    with FakeWorld(mod, [bad, reply]) as world:
        out = mod.ai_step({"goal": "요소", "step": 1, "history": []})
    check("없는 요소 번호면 다시 물음", world.calls["chat"] == 2 and len(out.get("actions") or []) == 3, world.calls["chat"])

    # done 은 실행 없이 종료
    done = json.dumps({"thought": "끝", "action": "done", "message": "완료!"})
    with FakeWorld(mod, [done]) as world3:
        out = mod.ai_step({"goal": "끝", "step": 4, "history": []})
    check("done 응답", out.get("done") is True and out.get("message") == "완료!" and not world3.calls["actions"], out)

    # body.shot=true 는 디버그용으로만 화면을 담는다.
    with FakeWorld(mod, [reply2]):
        out = mod.ai_step({"goal": "디버그", "step": 1, "history": [], "shot": True})
    check("요청 시에만 화면 포함", out.get("image_b64") and out.get("shot_w") == 1280, list(out)[:6])


def test_ai_step_http(mod):
    """HTTP 로 실제 /ai/step 을 불러 응답 형태(화면 없음·배치·계획)를 확인한다."""
    print("[ai_step HTTP]")
    import threading
    import urllib.request
    from http.server import ThreadingHTTPServer

    reply = json.dumps({
        "thought": "저장",
        "plan": ["[x] 메뉴 열기", "저장 누르기"],
        "actions": [{"action": "click", "element": 0}, {"action": "hotkey", "keys": ["ctrl", "s"]}],
    })
    with FakeWorld(mod, [reply], hashes=("a", "b")):
        mod.TOKEN = "t"
        mod.TOKENS = ["t"]
        srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
        srv.daemon_threads = True
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = "http://127.0.0.1:%d" % srv.server_address[1]

        def post(body):
            req = urllib.request.Request(base + "/ai/step", data=json.dumps(body).encode("utf-8"), method="POST")
            req.add_header("Authorization", "Bearer t")
            req.add_header("Content-Type", "application/json")
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read().decode("utf-8") or "{}")

        try:
            code, out = post({"goal": "저장하기", "step": 1, "history": []})
            check("/ai/step 200", code == 200, (code, out))
            check("응답에 image_b64 없음", "image_b64" not in out, list(out)[:8])
            check("배치 2개", len(out.get("actions") or []) == 2, out.get("actions"))
            check("계획 전달", out.get("plan") == ["[x] 메뉴 열기", "저장 누르기"], out.get("plan"))
            check("hash 로 다음 스텝 비교 가능", out.get("hash") == "b", out.get("hash"))
            code, bad = post({"goal": "", "step": 1})
            check("빈 목표는 400", code == 400, (code, bad))
        finally:
            srv.shutdown()


def main():
    mod = load_agent()
    test_json(mod)
    test_actions(mod)
    test_plan_history(mod)
    test_monitor(mod)
    test_settle(mod)
    test_ai_step(mod)
    test_ai_step_http(mod)
    print()
    if FAILS:
        print("FAILED:", len(FAILS), FAILS)
        return 1
    print("ALL_PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
