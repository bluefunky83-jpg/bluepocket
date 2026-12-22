#!/usr/bin/env python3
"""블루포켓 v0.4.7 UI 통합 검증 (Playwright + 로컬 mock Apps Script).

검증 항목
  1. 저장·삭제 낙관적 반영: 서버가 느려도 모달은 즉시 닫히고 목록이 바로 갱신된다.
     - 버튼 중복 클릭 잠금, 백그라운드 반영 후 동기화 상태줄 숨김 표시
  2. 서버 실패 시 outbox 보존 + '대기 N건' 표시, 뒤에서 재전송하여 반영
  3. 품목별 할인 합계·검증, 예전 전체 할인 기록 호환(표시·편집·저장)
  4. 구버전 Apps Script(품목별 할인 모름) 응답에서도 기기 데이터 보존
  5. 모든 팝업 가운데 모달 + 짧은 모바일 뷰포트에서 스크롤·버튼 접근
"""
import copy
import datetime
import functools
import http.server
import json
import pathlib
import socket
import threading
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIBS = "/workspace/.libs/usr/lib/x86_64-linux-gnu"


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def num(v):
    try:
        return round(float(v or 0))
    except Exception:
        return 0


def menu_subtotal(m):
    total = num(m.get("unitPrice")) * num(m.get("qty"))
    for o in (m.get("options") or []):
        total += num(o.get("unitPrice")) * num(o.get("qty"))
    return total


class MockApi:
    def __init__(self, state):
        self.lock = threading.Lock()
        self.state = copy.deepcopy(state)
        self.calls = []
        self.delays = {}
        self.fail_next = {}
        self.old_backend = False
        self.receipt_seq = 0

    def configure(self, action, delay=None, fail=False):
        with self.lock:
            if delay is not None:
                self.delays[action] = delay
            if fail:
                self.fail_next[action] = self.fail_next.get(action, 0) + 1

    def calls_of(self, action):
        with self.lock:
            return [c for c in self.calls if c[1] == action]

    def handle(self, req):
        action = req.get("action")
        payload = req.get("payload") or {}
        with self.lock:
            self.calls.append((time.time(), action, copy.deepcopy(payload)))
            delay = self.delays.get(action, 0)
            fail = self.fail_next.get(action, 0) > 0
            if fail:
                self.fail_next[action] -= 1
        if delay:
            time.sleep(delay)
        if fail:
            return {"ok": False, "error": "API_ERROR", "message": "mock failure"}
        with self.lock:
            return {"ok": True, "data": self.apply(action, payload)}

    def apply(self, action, payload):
        st = self.state
        if action == "state":
            return {
                "meta": st["meta"], "settings": st["settings"], "members": st["members"],
                "events": st.get("events", []), "payments": st["payments"], "expenses": st["expenses"],
                "notices": [], "rejections": [], "handovers": [], "bankAlerts": st.get("bankAlerts", []),
                "viewer": {"memberId": "M01", "isTreasurer": True, "status": "active"},
            }
        if action == "me":
            return {"name": "테스터", "email": "tester@example.com"}
        if action == "payments.save":
            p = copy.deepcopy(payload)
            p.setdefault("id", "P%03d" % (len(st["payments"]) + 1))
            st["payments"] = [x for x in st["payments"] if x.get("id") != p["id"]] + [p]
            return p
        if action == "payments.delete":
            st["payments"] = [x for x in st["payments"] if x.get("id") != payload.get("id")]
            return {"deleted": True}
        if action == "bankAlerts.save":
            a = copy.deepcopy(payload)
            st["bankAlerts"] = [x for x in st.get("bankAlerts", []) if x.get("key") != a.get("key")] + [a]
            return {"key": a.get("key")}
        if action == "expenses.save":
            e = copy.deepcopy(payload)
            menus = [copy.deepcopy(m) for m in (e.get("menus") or [])]
            item_model = any("discount" in m for m in menus)
            # 예전 기록의 receipt id 보존
            prev = next((x for x in st["expenses"] if x.get("id") == e.get("id")), None)
            if prev and prev.get("receipt"):
                e["receipt"] = prev.get("receipt")
            if item_model:
                subtotal = sum(menu_subtotal(m) - num(m.get("discount")) for m in menus)
            else:
                subtotal = sum(menu_subtotal(m) for m in menus)
            if self.old_backend:
                # 구버전 Apps Script: 품목별 할인을 모르고 지출 전체 할인만 계산한다.
                legacy = 0 if e.get("discountApplied") is False else num(e.get("discount"))
                total = subtotal + num(e.get("deliveryFee")) - legacy
                if item_model:
                    subtotal = sum(menu_subtotal(m) for m in menus)
                    total = subtotal + num(e.get("deliveryFee")) - legacy
                for m in menus:
                    m.pop("discount", None)
                e["discountApplied"] = legacy > 0 or e.get("discountApplied") is True
            else:
                if item_model:
                    total = subtotal + num(e.get("deliveryFee"))
                    e["discount"] = 0
                    e["discountApplied"] = False
                else:
                    legacy = 0 if e.get("discountApplied") is False else num(e.get("discount"))
                    total = subtotal + num(e.get("deliveryFee")) - legacy
                    e["discountApplied"] = legacy > 0 or e.get("discountApplied") is True
            if not menus:
                total = num(e.get("totalOnly") or e.get("total"))
            e["menus"] = menus
            e["total"] = total
            if not e.get("id"):
                e["id"] = "E%03d" % (len(st["expenses"]) + 1)
            st["expenses"] = [x for x in st["expenses"] if x.get("id") != e["id"]] + [e]
            return {"id": e["id"], "total": total}
        if action == "expenses.delete":
            st["expenses"] = [x for x in st["expenses"] if x.get("id") != payload.get("id")]
            return {"deleted": True}
        if action == "receipts.upload":
            self.receipt_seq += 1
            return {"fileId": "FILE%d" % self.receipt_seq}
        if action == "backup.restore":
            for k in ("members", "payments", "expenses", "events"):
                if isinstance(payload.get(k), list):
                    st[k] = copy.deepcopy(payload[k])
            return {"restored": True, "version": "1"}
        return {}


class MockHandler(http.server.BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length)
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            req = {}
        resp = self.server.mock.handle(req)
        body = json.dumps(resp, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self._cors()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a, **k):
        pass


def fixture():
    today = datetime.date.today()
    period = "%04d-%02d" % (today.year, today.month)
    return {
        "meta": {"band": "테스트밴드", "year": today.year, "schemaVersion": 2, "version": "1",
                 "storage": {"sheetId": "S1", "receiptFolderId": "F1", "ownerEmail": "tester@example.com"},
                 "dataMode": "connected", "buildVersion": "v0.4.7"},
        "settings": {"regularDues": 20000},
        "members": [
            {"id": "M01", "name": "테스터", "email": "", "role": "총무", "status": "active", "joined": "2026-01-01",
             "left": None, "exemptRegular": False, "treasurer": True},
            {"id": "M02", "name": "김테스트", "email": "", "role": "멤버", "status": "active", "joined": "2026-01-01",
             "left": None, "exemptRegular": False, "treasurer": False},
            {"id": "M03", "name": "박테스트", "email": "", "role": "멤버", "status": "active", "joined": "2026-01-01",
             "left": None, "exemptRegular": False, "treasurer": False},
        ],
        "events": [],
        "payments": [
            {"id": "P001", "memberId": "M02", "kind": "regular", "paidAt": period + "-05", "amount": 20000,
             "allocations": [{"period": period, "amount": 20000}], "memo": ""},
        ],
        "expenses": [
            {"id": "E007", "date": period + "-04", "vendor": "옛날치킨집", "memo": "엑셀 이관",
             "menus": [
                 {"id": "M1", "name": "세트A", "qty": 1, "unitPrice": 21000,
                  "options": [{"id": "O2", "name": "옵션A", "qty": 1, "unitPrice": 3000},
                              {"id": "O3", "name": "옵션B", "qty": 1, "unitPrice": 2000}]},
                 {"id": "M4", "name": "감자튀김", "qty": 1, "unitPrice": 4000, "options": []},
             ],
             "deliveryFee": 0, "discount": 4000, "discountApplied": True, "total": 26000,
             "receipt": None, "source": "excel-import", "needsDetails": False, "category": ""},
            {"id": "E008", "date": period + "-10", "vendor": "테스트마트", "memo": "",
             "menus": [{"id": "M1", "name": "생수", "qty": 2, "unitPrice": 1000, "options": []}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 2000,
             "receipt": None, "source": "manual", "needsDetails": False, "category": "general"},
        ],
        "bankAlerts": [],
        "notices": [], "rejections": [], "handovers": [],
    }


class Checker:
    def __init__(self):
        self.results = []

    def ok(self, name, cond, detail=""):
        self.results.append((name, bool(cond), str(detail)))
        print(("PASS " if cond else "FAIL ") + name + ((" — " + str(detail)) if detail else ""))

    def failed(self):
        return [r for r in self.results if not r[1]]


def wait_until(fn, timeout=8.0, interval=0.15):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            v = fn()
            if v:
                return v
            last = v
        except Exception as e:
            last = e
        time.sleep(interval)
    return last


def sync_settled(page):
    try:
        return page.evaluate("!!window.__bp && window.__bp.bgState.inflight === 0 && window.__bp.readOutbox().length === 0 && document.getElementById('sync-status').hidden")
    except Exception:
        return False


def wait_synced(page, timeout=8.0):
    return wait_until(lambda: sync_settled(page), timeout, 0.12)


def main():
    mock_state = fixture()
    mock = MockApi(mock_state)
    mock_port = free_port()
    mock_server = http.server.ThreadingHTTPServer(("127.0.0.1", mock_port), MockHandler)
    mock_server.mock = mock
    threading.Thread(target=mock_server.serve_forever, daemon=True).start()

    app_port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    app_server = http.server.ThreadingHTTPServer(("127.0.0.1", app_port), handler)
    app_server.log_message = lambda *a, **k: None
    threading.Thread(target=app_server.serve_forever, daemon=True).start()

    chk = Checker()
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            base = "http://127.0.0.1:%d" % app_port
            page.goto(base + "/index.html")
            page.wait_for_timeout(300)

            # 연결 설정(주소는 브라우저 localStorage에만) + 샘플 상태 제거
            page.evaluate(
                """(args) => {
                    localStorage.clear();
                    localStorage.setItem('bluepocket.connection.v1', JSON.stringify({
                        appsScriptUrl: args.url, treasurerToken: 'test-token', mode: 'connected'
                    }));
                    localStorage.setItem('bluepocket.settings', JSON.stringify({
                        theme: 'dark', scale: '1.0', treasurerOnly: true, showHiddenMenus: false
                    }));
                }""",
                {"url": "http://127.0.0.1:%d/exec" % mock_port},
            )
            page.reload()
            page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000)

            # ---------- T1. 부트·동기화 후 상단 상태줄 숨김(v0.4.10) ----------
            ok = wait_synced(page)
            chk.ok("T1 부트 후 동기화 완료 상태줄은 조용히 숨김", ok and page.evaluate("document.getElementById('sync-status').hidden") and page.inner_text("#sync-status").strip() == "", page.inner_text("#sync-status") if ok else "")
            page.click('.tab[data-tab="settings"]')
            page.wait_for_timeout(150)
            sinfo = page.inner_text("#settings-sync-state")
            chk.ok("T1 설정 > 구글 시트 연결에 마지막 동기화 시각 표시", "구글 시트 연결됨" in sinfo and "마지막 동기화" in sinfo, sinfo)
            page.click('.tab[data-tab="home"]')
            page.wait_for_timeout(100)
            chk.ok("T1 부트 시 서버 상태 반영(지출 2건)",
                   page.evaluate("window.__bp.store.expenses().length") == 2,
                   page.evaluate("window.__bp.store.expenses().map(e=>e.id)"))

            # ---------- T2. 모든 팝업 가운데 모달 ----------
            def sheet_center_ok():
                info = page.evaluate(
                    """() => {
                        const sh = document.getElementById('sheet');
                        const r = sh.getBoundingClientRect();
                        const close = document.getElementById('sheet-close').getBoundingClientRect();
                        return { hidden: sh.hidden, modal: sh.classList.contains('sheet-modal'),
                                 top: r.top, bottom: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2,
                                 vw: window.innerWidth, vh: window.innerHeight,
                                 closeTop: close.top, closeBottom: close.bottom };
                    }"""
                )
                centered = abs(info["cy"] - info["vh"] / 2) <= 3 and abs(info["cx"] - info["vw"] / 2) <= 3
                inside = info["top"] >= -1 and info["bottom"] <= info["vh"] + 1 and info["closeTop"] >= -1
                return info if (info["modal"] and centered and inside and not info["hidden"]) else None

            page.click('.tab[data-tab="expense"]')
            page.wait_for_timeout(150)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(150)
            info = sheet_center_ok()
            chk.ok("T2 지출 추가 팝업이 가운데 모달", info, info)
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            page.click('.tab[data-tab="dues"]')
            page.wait_for_timeout(150)
            page.click('[data-action="add-payment"]')
            page.wait_for_timeout(150)
            info = sheet_center_ok()
            chk.ok("T2 입금 추가 팝업이 가운데 모달", info, info)
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            # v0.4.10: 회원별 납부 목록은 기본 접힘 아코디언 — 펼친 뒤 개인 입금 기록을 연다.
            page.click('details.dues-members-acc > summary')
            page.wait_for_timeout(180)
            page.click('[data-action="member-history"]')
            page.wait_for_timeout(150)
            info = sheet_center_ok()
            chk.ok("T2 멤버 입금 기록 팝업이 가운데 모달", info, info)
            page.click('[data-action="close-sheet"]')
            page.wait_for_timeout(100)

            page.click('.tab[data-tab="home"]')
            page.wait_for_timeout(150)
            page.click('[data-action="show-active-members"]')
            page.wait_for_timeout(150)
            info = sheet_center_ok()
            chk.ok("T2 활동 멤버 팝업이 가운데 모달", info, info)
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            # ---------- T3. 짧은 모바일 뷰포트(키보드 올라온 상황) ----------
            page.set_viewport_size({"width": 390, "height": 430})
            page.wait_for_timeout(200)
            page.click('.tab[data-tab="expense"]')
            page.wait_for_timeout(150)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(200)
            vp = page.evaluate(
                """() => {
                    const sh = document.getElementById('sheet');
                    const body = document.getElementById('sheet-body');
                    const btn = sh.querySelector('.exp-save-row button[type=submit]');
                    const close = document.getElementById('sheet-close');
                    const sr = sh.getBoundingClientRect();
                    const cr = close.getBoundingClientRect();
                    return { top: sr.top, bottom: sr.bottom, vh: window.innerHeight,
                             scrollH: body.scrollHeight, clientH: body.clientHeight,
                             closeVisible: cr.top >= 0 && cr.bottom <= window.innerHeight,
                             btnBefore: btn ? btn.getBoundingClientRect().bottom : null };
                }"""
            )
            chk.ok("T3 짧은 뷰포트(430px)에서 모달이 화면 안에 들어옴",
                   vp["top"] >= -1 and vp["bottom"] <= vp["vh"] + 1 and vp["closeVisible"], vp)
            chk.ok("T3 모달 본문이 스크롤 가능", vp["scrollH"] > vp["clientH"], vp)
            scrolled = page.evaluate(
                """() => {
                    const sh = document.getElementById('sheet');
                    const body = document.getElementById('sheet-body');
                    const btn = sh.querySelector('.exp-save-row button[type=submit]');
                    btn.scrollIntoView({ block: 'end' });
                    const r = btn.getBoundingClientRect();
                    body.scrollTop = body.scrollHeight;
                    const r2 = btn.getBoundingClientRect();
                    return { b1: r.bottom, b2: r2.bottom, vh: window.innerHeight, top: r.top };
                }"""
            )
            chk.ok("T3 스크롤 후 저장 버튼이 화면 안에 보임",
                   scrolled["b2"] <= scrolled["vh"] + 1 and scrolled["b2"] > 0, scrolled)
            page.click("#sheet-close")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(200)

            # ---------- T4. 느린 서버에서도 저장은 즉시 ----------
            mock.configure("expenses.save", delay=2.0)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(150)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "느린가게")
            page.fill('[data-menu-block] [name="menu-name"]', "김밥")
            page.fill('[data-menu-block] [name="menu-price"]', "5000")
            page.fill('[data-menu-block] [name="menu-qty"]', "1")
            page.fill('[data-menu-block] [name="menu-discount"]', "1000")
            page.wait_for_timeout(100)
            chk.ok("T4 품목별 할인 입력 시 합계 자동 계산(4000)",
                   page.input_value("#exp-total") == "4000", page.input_value("#exp-total"))
            t0 = time.time()
            # 제출 버튼을 연속 두 번 눌러 중복 클릭 잠금도 확인한다.
            page.evaluate("""() => {
                const f = document.querySelector('form[data-form="expense"]');
                f.requestSubmit();
                f.requestSubmit();
            }""")
            closed = wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 1.0, 0.02)
            elapsed = time.time() - t0
            chk.ok("T4 서버 응답(2초)을 기다리지 않고 모달 즉시 닫힘", closed and elapsed < 0.4, "%.2fs" % elapsed)
            immediate = page.evaluate(
                """() => ({
                    cards: [...document.querySelectorAll('.exp-card')].filter(c => c.textContent.includes('느린가게')).length,
                    amounts: [...document.querySelectorAll('.exp-card')].filter(c => c.textContent.includes('느린가게')).map(c => c.querySelector('.exp-total').textContent.trim()),
                    count: window.__bp.store.expenses().filter(e => e.vendor === '느린가게').length,
                    status: document.getElementById('sync-status').textContent.trim(),
                })"""
            )
            chk.ok("T4 목록에 새 지출이 즉시 표시(4,000원)", immediate["cards"] == 1 and immediate["count"] == 1
                   and "4,000원" in (immediate["amounts"][0] if immediate["amounts"] else ""), immediate)
            chk.ok("T4 상단에 '동기화 중' 표시", "동기화 중" in immediate["status"], immediate["status"])
            chk.ok("T4 중복 제출 잠금(기록 1건만 추가)", immediate["count"] == 1, immediate["count"])
            # 서버 payload 확인(품목별 할인 + 구버전 호환 전체 할인 합계)
            saved_call = wait_until(lambda: mock.calls_of("expenses.save") and mock.calls_of("expenses.save")[-1] or None, 5)
            payload = saved_call[2] if saved_call else {}
            pmenu = (payload.get("menus") or [{}])[0]
            chk.ok("T4 서버로 품목별 할인(discount 1000) 전송", pmenu.get("discount") == 1000 and payload.get("discount") == 1000, payload)
            done = wait_synced(page)
            chk.ok("T4 백그라운드 반영 후 동기화 상태줄 숨김", done and page.evaluate("document.getElementById('sync-status').hidden"), page.inner_text("#sync-status"))
            # 목록 카드에 품목 할인 줄 표시
            card_text = page.evaluate("[...document.querySelectorAll('.exp-card')].find(c=>c.textContent.includes('느린가게'))?.textContent || ''")
            chk.ok("T4 지출 카드에 품목 할인 표시", "품목 할인" in card_text and "−1,000" in card_text, card_text[:160].replace("\n", " "))

            # ---------- T5. 서버 실패 → outbox 보존 → 재전송 ----------
            mock.configure("expenses.save", delay=0.0, fail=True)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(120)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "실패가게")
            page.fill('[data-menu-block] [name="menu-name"]', "라면")
            page.fill('[data-menu-block] [name="menu-price"]', "3000")
            page.fill('[data-menu-block] [name="menu-qty"]', "1")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            out = wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") >= 1, 3)
            chk.ok("T5 서버 실패 시 outbox에 보존", out, page.evaluate("window.__bp.readOutbox().map(x=>x.action+':'+(x.payload.vendor||x.payload.id))"))
            chk.ok("T5 실패해도 기기에 기록 유지", page.evaluate("window.__bp.store.expenses().filter(e=>e.vendor==='실패가게').length") == 1)
            status = page.inner_text("#sync-status")
            chk.ok("T5 상단에 '대기 1건' 표시", "대기 1건" in status, status)
            # 재전송(설정 탭 버튼)
            page.click('.tab[data-tab="settings"]')
            page.wait_for_timeout(150)
            # v0.4.8: 시트 연결은 기본 접힘 아코디언이라 펼친 뒤 버튼을 누른다.
            page.click('details[data-acc="conn"] > summary')
            page.wait_for_timeout(120)
            flushed = page.click("#outbox-flush-btn")
            emptied = wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 4)
            chk.ok("T5 대기 쓰기 재전송 후 outbox 비워짐", emptied, page.evaluate("window.__bp.readOutbox()"))
            srv_has = wait_until(lambda: any(x.get("vendor") == "실패가게" for x in mock.state["expenses"]), 3)
            chk.ok("T5 재전송 후 서버에 반영", srv_has, [x.get("vendor") for x in mock.state["expenses"]])

            # ---------- T6. 삭제도 즉시(느린 서버) ----------
            page.click('.tab[data-tab="expense"]')
            page.wait_for_timeout(150)
            mock.configure("expenses.delete", delay=1.5)
            page.evaluate("""() => {
                const card = [...document.querySelectorAll('.exp-card')].find(c => c.textContent.includes('실패가게'));
                card.querySelector('[data-action="delete-expense"]').click();
            }""")
            page.wait_for_timeout(150)
            info = sheet_center_ok()
            chk.ok("T6 삭제 확인 팝업도 가운데 모달", info, info)
            t0 = time.time()
            page.click('[data-action="confirm-ok"]')
            gone = wait_until(lambda: page.evaluate("[...document.querySelectorAll('.exp-card')].every(c => !c.textContent.includes('실패가게'))"), 0.6, 0.02)
            elapsed = time.time() - t0
            chk.ok("T6 삭제는 즉시 목록에서 사라짐(서버 대기 없음)", gone and elapsed < 0.4, "%.2fs" % elapsed)
            chk.ok("T6 삭제 후 '동기화 중' 표시", "동기화 중" in page.inner_text("#sync-status"), page.inner_text("#sync-status"))
            deleted_on_server = wait_until(lambda: not any(x.get("vendor") == "실패가게" for x in mock.state["expenses"]), 4)
            chk.ok("T6 삭제가 백그라운드로 서버에 반영", deleted_on_server)
            wait_synced(page)

            # ---------- T7. 예전 전체 할인 기록 호환 ----------
            legacy_text = page.evaluate("[...document.querySelectorAll('.exp-card')].find(c=>c.textContent.includes('옛날치킨집'))?.textContent || ''")
            chk.ok("T7 예전 지출 표시 합계 26,000원 유지", "26,000원" in legacy_text, legacy_text[:120].replace("\n", " "))
            page.evaluate("""() => {
                const card = [...document.querySelectorAll('.exp-card')].find(c => c.textContent.includes('옛날치킨집'));
                card.querySelector('[data-action="edit-expense"]').click();
            }""")
            page.wait_for_timeout(150)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            first_disc = page.input_value('[data-menu-block] [name="menu-discount"]')
            note = page.evaluate("document.getElementById('legacy-discount-note')?.textContent || ''")
            chk.ok("T7 예전 전체 할인이 첫 품목 할인으로 옮겨짐(4000)", first_disc == "4000", first_disc)
            chk.ok("T7 예전 할인 이동 안내 표시", "4,000원" in note, note)
            chk.ok("T7 하단 전체 할인 체크박스 없음", page.evaluate("document.querySelectorAll('input[name=\"discountCheck\"]').length") == 0)
            # 할인값 바꾸면 합계도 바뀜: 메뉴0 3000, 메뉴1 500 → 26500
            page.fill('[data-menu-block]:nth-child(1) [name="menu-discount"]', "3000")
            page.fill('[data-menu-block]:nth-child(2) [name="menu-discount"]', "500")
            page.wait_for_timeout(100)
            chk.ok("T7 품목별 할인 수정 시 합계 재계산(26,500)", page.input_value("#exp-total") == "26500", page.input_value("#exp-total"))
            # 품목 금액보다 큰 할인은 거부
            page.fill('[data-menu-block]:nth-child(2) [name="menu-discount"]', "5000")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            page.wait_for_timeout(200)
            still_open = not page.evaluate("document.getElementById('sheet').hidden")
            toast = page.inner_text("#toast")
            chk.ok("T7 품목 금액보다 큰 할인은 저장 거부", still_open and "이하로 입력하세요" in toast, toast)
            # 원래대로 돌려 저장
            page.fill('[data-menu-block]:nth-child(1) [name="menu-discount"]', "4000")
            page.fill('[data-menu-block]:nth-child(2) [name="menu-discount"]', "0")
            page.wait_for_timeout(100)
            chk.ok("T7 원래 할인으로 되돌리면 합계 26,000", page.input_value("#exp-total") == "26000", page.input_value("#exp-total"))
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            closed = wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 1)
            chk.ok("T7 예전 기록 저장 시 모달 즉시 닫힘", closed)
            saved_legacy = wait_until(lambda: page.evaluate("window.__bp.store.expenses().find(e=>e.id==='E007')"), 2)
            chk.ok("T7 예전 기록이 품목별 할인 모델로 저장·합계 유지",
                   saved_legacy and "discount" in saved_legacy["menus"][0] and saved_legacy["menus"][0]["discount"] == 4000
                   and page.evaluate("window.__bp.store.expenseTotal(window.__bp.store.expenses().find(e=>e.id==='E007'))") == 26000,
                   saved_legacy and saved_legacy.get("menus"))
            wait_until(lambda: mock.calls_of("expenses.save") and any(c[2].get("id") == "E007" and (c[2].get("menus") or [{}])[0].get("discount") == 4000 for c in mock.calls_of("expenses.save")), 4)
            chk.ok("T7 서버 payload에 품목별 할인 4000 전송",
                   any(c[2].get("id") == "E007" and (c[2].get("menus") or [{}])[0].get("discount") == 4000 for c in mock.calls_of("expenses.save")))
            wait_synced(page)

            # ---------- T8. 새 지출 두 품목 할인 ----------
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(120)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "두품목가게")
            page.fill('[data-menu-block]:nth-child(1) [name="menu-name"]', "품목A")
            page.fill('[data-menu-block]:nth-child(1) [name="menu-price"]', "10000")
            page.fill('[data-menu-block]:nth-child(1) [name="menu-qty"]', "2")
            page.fill('[data-menu-block]:nth-child(1) [name="menu-discount"]', "1500")
            page.click('[data-action="menu-add"]')
            page.wait_for_timeout(100)
            page.fill('[data-menu-block]:nth-child(2) [name="menu-name"]', "품목B")
            page.fill('[data-menu-block]:nth-child(2) [name="menu-price"]', "5000")
            page.fill('[data-menu-block]:nth-child(2) [name="menu-qty"]', "1")
            page.fill('[data-menu-block]:nth-child(2) [name="menu-discount"]', "500")
            page.fill('[name="deliveryFee"]', "2000")
            page.wait_for_timeout(100)
            chk.ok("T8 두 품목·할인·배송비 합계 25,000",
                   page.input_value("#exp-total") == "25000", page.input_value("#exp-total"))
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 1)
            saved2 = wait_until(lambda: page.evaluate("window.__bp.store.expenses().find(e=>e.vendor==='두품목가게')"), 2)
            chk.ok("T8 품목별 할인·합계 저장",
                   saved2 and saved2["menus"][0]["discount"] == 1500 and saved2["menus"][1]["discount"] == 500
                   and saved2.get("total") == 25000, saved2)
            wait_synced(page)

            # ---------- T9. 구버전 Apps Script 응답에서도 데이터 보존 ----------
            mock.old_backend = True
            # 구버전 서버에서 '두품목가게'를 다시 읽어도 기기의 품목별 할인이 남아야 한다.
            page.evaluate("""() => {
                // 서버 상태를 구버전 응답 모양(품목 discount 없음, 전체 discount 합계)으로 맞춘다.
                const st = window.__bp.store.snapshot();
                const e = st.expenses.find(x => x.vendor === '두품목가게');
                if (e) {
                    // 구버전 백엔드에 저장됐다면 이렇게 보인다.
                }
            }""")
            mock.apply("expenses.save", {
                "id": saved2["id"], "date": saved2["date"], "vendor": "두품목가게", "memo": "방금 수정", "category": "general",
                "menus": [
                    {"name": "품목A", "qty": 2, "unitPrice": 10000, "discount": 1500, "options": []},
                    {"name": "품목B", "qty": 1, "unitPrice": 5000, "discount": 500, "options": []},
                ],
                "deliveryFee": 2000, "discount": 2000, "discountApplied": True, "source": "manual", "needsDetails": False,
            })
            srv_e = next(x for x in mock.state["expenses"] if x["id"] == saved2["id"])
            chk.ok("T9 구버전 서버가 계산한 합계도 할인 반영(25,000)", srv_e["total"] == 25000, srv_e["total"])
            chk.ok("T9 구버전 응답에는 품목 discount 필드가 없음", all("discount" not in m for m in srv_e["menus"]), srv_e["menus"])
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(300)
            local_after = page.evaluate("window.__bp.store.expenses().find(e=>e.vendor==='두품목가게')")
            chk.ok("T9 구버전 응답 후에도 기기의 품목별 할인·합계 보존",
                   local_after and local_after["menus"][0].get("discount") == 1500 and local_after["menus"][1].get("discount") == 500
                   and local_after.get("total") == 25000 and local_after.get("memo") == "방금 수정",
                   local_after)
            card2 = page.evaluate("[...document.querySelectorAll('.exp-card')].find(c=>c.textContent.includes('두품목가게'))?.textContent || ''")
            chk.ok("T9 화면 카드도 25,000원 유지", "25,000원" in card2 and "품목 할인" in card2, card2[:160].replace("\n", " "))
            mock.old_backend = False

            # ---------- T10. 짧은 뷰포트 + 확대(120%)에서도 모달이 화면 안 ----------
            page.evaluate("window.__bp.store.settings.set({scale:'1.2'}); document.documentElement.style.zoom='1.2'; window.__bp.updateViewportVars();")
            page.set_viewport_size({"width": 390, "height": 520})
            page.wait_for_timeout(200)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(200)
            zoom_info = page.evaluate(
                """() => {
                    const sh = document.getElementById('sheet');
                    const r = sh.getBoundingClientRect();
                    return { top: r.top, bottom: r.bottom, vh: window.innerHeight,
                             closeBottom: document.getElementById('sheet-close').getBoundingClientRect().bottom };
                }"""
            )
            chk.ok("T10 120% 배율·짧은 뷰포트에서도 모달이 화면 안에 들어옴",
                   zoom_info["top"] >= -1 and zoom_info["bottom"] <= zoom_info["vh"] + 1 and zoom_info["closeBottom"] <= zoom_info["vh"],
                   zoom_info)
            page.click("#sheet-close")
            page.evaluate("window.__bp.store.settings.set({scale:'1.0'}); document.documentElement.style.zoom='1.0'; window.__bp.updateViewportVars();")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(200)

            # ---------- T11. 영수증 사진 첨부 저장도 즉시(업로드는 백그라운드) ----------
            mock.configure("expenses.save", delay=0.0)
            mock.configure("receipts.upload", delay=1.5)
            receipt_file = str(ROOT / "tools/.out/qa-treasurer/receipt-test.jpg")
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(120)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "영수증가게")
            page.fill('[data-menu-block] [name="menu-name"]', "도시락")
            page.fill('[data-menu-block] [name="menu-price"]', "6000")
            page.fill('[data-menu-block] [name="menu-qty"]', "1")
            page.set_input_files('[data-receipt-input]', receipt_file)
            wait_until(lambda: page.evaluate("!!document.querySelector('#receipt-slot .receipt-edit')"), 5)
            chk.ok("T11 영수증 사진 첨부 미리보기 표시",
                   page.evaluate("!!document.querySelector('#receipt-slot .receipt-edit')"))
            t0 = time.time()
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            closed = wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 0.8, 0.02)
            elapsed = time.time() - t0
            chk.ok("T11 영수증 업로드(1.5초)를 기다리지 않고 모달 즉시 닫힘", closed and elapsed < 0.4, "%.2fs" % elapsed)
            pending_text = page.evaluate("[...document.querySelectorAll('.exp-card')].find(c=>c.textContent.includes('영수증가게'))?.textContent || ''")
            chk.ok("T11 저장 직후 카드에 업로드 중 표시", "드라이브 업로드 중" in pending_text, pending_text[:160].replace("\n", " "))
            uploaded = wait_until(
                lambda: page.evaluate("(() => { const e = window.__bp.store.expenses().find(x => x.vendor === '영수증가게'); return !!(e && e.receipt && e.receipt.uploaded === true && e.receipt.id); })()"),
                5, 0.2,
            )
            chk.ok("T11 백그라운드 영수증 업로드 완료", uploaded,
                   page.evaluate("window.__bp.store.expenses().find(x => x.vendor === '영수증가게')?.receipt"))
            done_text = wait_until(
                lambda: page.evaluate("[...document.querySelectorAll('.exp-card')].find(c=>c.textContent.includes('영수증가게'))?.textContent || ''"),
                3,
            )
            done_text = page.evaluate("[...document.querySelectorAll('.exp-card')].find(c=>c.textContent.includes('영수증가게'))?.textContent || ''")
            chk.ok("T11 업로드 후 카드에 '영수증 보기' 표시", "영수증 보기" in done_text, done_text[-80:].replace("\n", " "))
            wait_synced(page)

            browser.close()
    finally:
        mock_server.shutdown()
        app_server.shutdown()

    chk.ok("페이지 오류 없음", not errors, errors)
    failed = chk.failed()
    print("\n%d/%d passed" % (len(chk.results) - len(failed), len(chk.results)))
    if failed:
        print("실패:", ", ".join(r[0] for r in failed))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
