#!/usr/bin/env python3
"""블루포켓 v0.4.10 UI 통합 검증 — 5-3차 수정 13건.

검증 항목
  1. 영수증 보기 앞 빈 썸네일 제거(버튼만 표시)
  2. 영수증 없는 지출에서 '영수증 없음' 문구 제거
  3. 지출 구분 명칭 정기모임·비정기모임·일반지출(목록·홈·폼), 예전 라벨 하위 호환
  4. 홈 월별 표 첫 행 '전년도이월'
  5. 회비 탭 정기회비 섹션 제거 → 회원명단 우상단 '이번달회비' 모달(규칙·금액 변경·로그)
  6. 회비 탭 '이 달 입금 기록' 삭제 버튼 → 확인 → 기기·서버 반영
  7. 홈 잔액 카드 왼쪽 금액·오른쪽 연간 영역 바닥선 일치
  8. 회원 직책·파트 다중 선택 칩·직접 입력·배지 2종·표시 순서·role 문자열 호환
  9. 뒤로가기 __bpHandleBack·popstate·종료 확인 모달(예/아니오·exitApp)
 10. 비활성 회원 다시 활성화 + 휴면 기간 자동 면제(과거 납부 보존)
 11. 회원 상태 변경 로그 + 로그 있는 멤버만 메모장 아이콘·로그 모달
 12. '동기화 완료' 배너 숨김(진행 중일 때만 표시, 설정에 마지막 동기화 시각)
 13. 회비 탭 회원별 납부 아코디언 기본 접힘(요약·진행 바 유지)
"""
import base64
import copy
import functools
import http.server
import io
import json
import pathlib
import shutil
import socket
import tempfile
import threading
import time

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def tiny_png_data_url(color=(230, 120, 40)):
    img = Image.new("RGB", (1200, 800), color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


class MockApi:
    def __init__(self, fx):
        self.lock = threading.Lock()
        self.calls = []
        self.meta = copy.deepcopy(fx["meta"])
        self.settings = copy.deepcopy(fx.get("settings", {}))
        self.members = copy.deepcopy(fx["members"])
        self.events = copy.deepcopy(fx.get("events", []))
        self.payments = {p["id"]: copy.deepcopy(p) for p in fx.get("payments", [])}
        self.expense_rows = {e["id"]: copy.deepcopy(e) for e in fx.get("expenses", [])}
        self.member_logs = {}
        for m in self.members:
            if m.get("changeLogs"):
                self.member_logs[m["id"]] = copy.deepcopy(m["changeLogs"])
        self.delays = {}
        self.receipt_blobs = {"FILE1": tiny_png_data_url()}
        self.uploads = []

    def record(self, action, payload, raw):
        self.calls.append((time.time(), action, copy.deepcopy(payload), copy.deepcopy(raw)))

    def calls_of(self, action):
        with self.lock:
            return [c for c in self.calls if c[1] == action]

    def handle(self, req):
        action = req.get("action")
        payload = req.get("payload") or {}
        with self.lock:
            self.record(action, payload, req)
            if not req.get("token") and not req.get("idToken"):
                return {"ok": False, "error": "FORBIDDEN_TOKEN", "message": "토큰이 없습니다"}
            delay = self.delays.get(action, 0)
        if delay:
            time.sleep(delay)
        try:
            data = self.apply(action, payload)
        except ValueError as e:
            return {"ok": False, "error": str(e), "message": "mock failure"}
        return {"ok": True, "data": data}

    def apply(self, action, payload):
        if action == "state":
            settings = copy.deepcopy(self.settings)
            if self.member_logs:
                settings["memberLogs"] = copy.deepcopy(self.member_logs)
            return {
                "meta": dict(self.meta, buildVersion="v0.4.10"), "settings": settings,
                "members": self.members, "events": self.events, "payments": list(self.payments.values()),
                "expenses": list(self.expense_rows.values()), "notices": [], "rejections": [], "handovers": [],
                "bankAlerts": [], "viewer": {"memberId": "M01", "isTreasurer": True, "status": "active"},
            }
        if action == "me":
            return {"name": "테스터", "email": "tester@example.com"}
        if action == "payments.save":
            p = copy.deepcopy(payload)
            if not p.get("id"):
                p["id"] = "P%03d" % (len(self.payments) + 1)
            self.payments[p["id"]] = p
            return {"id": p["id"]}
        if action == "payments.delete":
            self.payments.pop(payload.get("id"), None)
            return {"deleted": True}
        if action == "expenses.save":
            e = copy.deepcopy(payload)
            if not e.get("id"):
                e["id"] = "E%03d" % (len(self.expense_rows) + 1)
            self.expense_rows[e["id"]] = e
            return {"id": e["id"], "total": e.get("total")}
        if action == "expenses.delete":
            self.expense_rows.pop(payload.get("id"), None)
            return {"deleted": True}
        if action == "receipts.get":
            eid = str(payload.get("expenseId") or "")
            row = self.expense_rows.get(eid) or {}
            rid = (row.get("receipt") or {}).get("id") if isinstance(row.get("receipt"), dict) else ""
            if not rid:
                raise ValueError("NOT_FOUND")
            return {"mime": "image/jpeg", "dataUrl": self.receipt_blobs.get(rid, tiny_png_data_url())}
        if action in ("members.save", "members.v2.save"):
            p = copy.deepcopy(payload)
            if p.get("id"):
                cur = next((m for m in self.members if m["id"] == p["id"]), None)
                if cur:
                    for k in ("name", "joined", "role", "note", "exemptRegular", "exemptFrom", "exemptTo", "exemptPeriods"):
                        if k in p:
                            cur[k] = p[k]
                    if isinstance(p.get("changeLogs"), list):
                        self.member_logs.setdefault(cur["id"], [])
                        seen = {json.dumps(x, sort_keys=True) for x in self.member_logs[cur["id"]]}
                        for x in p["changeLogs"]:
                            k = json.dumps(x, sort_keys=True)
                            if k not in seen:
                                seen.add(k)
                                self.member_logs[cur["id"]].append(x)
                    return {"id": cur["id"], "role": cur.get("role")}
            new_id = "M%02dS" % (len(self.members) + 1)
            self.members.append({
                "id": new_id, "name": p.get("name"), "email": "", "role": p.get("role") or "멤버", "status": "active",
                "joined": p.get("joined"), "left": None, "exemptRegular": bool(p.get("exemptRegular")),
                "exemptFrom": p.get("exemptFrom"), "exemptTo": p.get("exemptTo"),
                "exemptPeriods": p.get("exemptPeriods") or [], "treasurer": False, "changeLogs": p.get("changeLogs") or [],
            })
            return {"id": new_id, "role": p.get("role") or "멤버"}
        if action == "members.approve":
            m = next((x for x in self.members if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "active"
                m["left"] = None
            return {"id": payload.get("id")}
        if action == "members.leave":
            m = next((x for x in self.members if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "left"
                m["left"] = "2026-12-22"
            return {"id": payload.get("id")}
        if action == "dues.save":
            self.settings["duesHistory"] = copy.deepcopy(payload.get("duesHistory"))
            self.settings["duesChangeLog"] = copy.deepcopy(payload.get("duesChangeLog") or [])
            return {"duesHistory": payload.get("duesHistory"), "duesChangeLog": payload.get("duesChangeLog")}
        if action in ("events.save", "events.delete", "bankAlerts.save", "bankAlerts.delete"):
            return {"ok": True}
        return {}

    def set_delay(self, action, seconds):
        self.delays[action] = seconds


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
    return {
        "meta": {"band": "테스트밴드", "year": 2026, "schemaVersion": 2, "version": "1",
                 "storage": {"sheetId": "S1", "receiptFolderId": "F1", "ownerEmail": "tester@example.com"},
                 "dataMode": "connected", "buildVersion": "v0.4.10"},
        "settings": {"regularDues": 20000},
        "members": [
            {"id": "M01", "name": "테스터", "email": "", "role": "총무", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": True},
            {"id": "M02", "name": "김테스트", "email": "", "role": "일렉, 단장", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M03", "name": "박테스트", "email": "", "role": "건반", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": "2027-01", "exemptTo": "2027-03", "treasurer": False,
             "changeLogs": [{"at": "2026-12-01T00:00:00.000Z", "type": "exemption", "text": "정기회비 면제 변경: 없음 → 2027-01~2027-03 면제"}]},
            {"id": "M05", "name": "오래전탈퇴", "email": "", "role": "드럼", "status": "left", "joined": "2026-10-01",
             "left": "2026-10-15", "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M00", "name": "기타수입", "email": "", "role": "시스템", "status": "system", "joined": "2026-10-01",
             "left": None, "exemptRegular": True, "treasurer": False},
        ],
        "events": [],
        "payments": [
            {"id": "P001", "memberId": "M02", "kind": "regular", "eventId": "", "paidAt": "2026-10-02", "amount": 20000,
             "allocations": [{"period": "2026-10", "amount": 20000}], "memo": "기존 정기"},
            {"id": "P002", "memberId": "M05", "kind": "regular", "eventId": "", "paidAt": "2026-10-05", "amount": 20000,
             "allocations": [{"period": "2026-10", "amount": 20000}], "memo": "탈퇴 전 납부"},
            {"id": "P003", "memberId": "M03", "kind": "regular", "eventId": "", "paidAt": "2026-12-03", "amount": 20000,
             "allocations": [{"period": "2026-12", "amount": 20000}], "memo": "12월 회비"},
            {"id": "P004", "memberId": "M01", "kind": "other", "eventId": "", "paidAt": "2026-12-04", "amount": 3000,
             "allocations": [], "memo": "12월 비정기"},
        ],
        "expenses": [
            {"id": "E001", "date": "2026-12-10", "vendor": "테스트마트", "memo": "",
             "menus": [{"id": "M1", "name": "생수", "qty": 2, "unitPrice": 1000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 2000,
             "receipt": None, "source": "manual", "needsDetails": False, "category": "regular"},
            {"id": "E002", "date": "2026-11-15", "vendor": "영수증가게", "memo": "",
             "menus": [{"id": "M1", "name": "김밥", "qty": 1, "unitPrice": 5000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 5000,
             "receipt": {"id": "FILE1", "width": 800, "height": 600, "bytes": 12345, "capturedAt": "2026-11-15T10:00:00Z"},
             "source": "manual", "needsDetails": False, "category": "irregular"},
            {"id": "E003", "date": "2026-12-11", "vendor": "지출가게", "memo": "",
             "menus": [{"id": "M1", "name": "종이컵", "qty": 1, "unitPrice": 3000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 3000,
             "receipt": None, "source": "manual", "needsDetails": False, "category": "general"},
        ],
    }


class Checker:
    def __init__(self):
        self.results = []

    def ok(self, name, cond, detail=""):
        self.results.append((name, bool(cond), str(detail)))
        print(("PASS " if cond else "FAIL ") + name + ((" — " + str(detail)) if detail else ""))

    def failed(self):
        return [r for r in self.results if not r[1]]


def wait_until(fn, timeout=8.0, interval=0.12):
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


def center_info(page):
    return page.evaluate(
        """() => {
            const sh = document.getElementById('sheet');
            const r = sh.getBoundingClientRect();
            return { hidden: sh.hidden, modal: sh.classList.contains('sheet-modal'),
                     cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2,
                     vw: window.innerWidth, vh: window.innerHeight };
        }"""
    )


def is_centered(info):
    return info["modal"] and not info["hidden"] and abs(info["cx"] - info["vw"] / 2) <= 3 and abs(info["cy"] - info["vh"] / 2) <= 3


def load_app(page, base, mock_port, token="test-token"):
    page.goto(base + "/index.html")
    page.wait_for_timeout(200)
    page.evaluate(
        """(args) => {
            localStorage.clear();
            localStorage.setItem('bluepocket.connection.v1', JSON.stringify({
                appsScriptUrl: args.url, treasurerToken: args.token, mode: 'connected'
            }));
            localStorage.setItem('bluepocket.settings', JSON.stringify({
                theme: 'dark', scale: '1.0', treasurerOnly: true, showHiddenMenus: false
            }));
        }""",
        {"url": "http://127.0.0.1:%d/exec" % mock_port, "token": token},
    )
    page.reload()
    page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000)
    wait_synced(page, 6)


def main():
    mock = MockApi(fixture())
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
    tmpdir = pathlib.Path(tempfile.mkdtemp(prefix="bp_v0410_"))
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            base = "http://127.0.0.1:%d" % app_port
            load_app(page, base, mock_port)

            # ---------- Item 12. 동기화 완료 배너 숨김 + 설정에 마지막 동기화 ----------
            chk.ok("12 부트 후 동기화 완료 배너 숨김(#sync-status hidden)",
                   page.evaluate("document.getElementById('sync-status').hidden") and page.inner_text("#sync-status").strip() == "")
            page.click('.tab[data-tab="settings"]')
            page.wait_for_timeout(150)
            conn_state = page.inner_text("#settings-sync-state")
            chk.ok("12 설정 > 구글 시트 연결 안에 마지막 동기화 시각", "구글 시트 연결됨" in conn_state and "마지막 동기화" in conn_state, conn_state)
            # 진행 중일 때만 상단 배너 표시
            mock.set_delay("payments.save", 0.8)
            page.evaluate("""() => { window.__bp.serverWriteInBackground('payments.save', window.__bp.store.payments()[0]); return true; }""")
            page.wait_for_timeout(120)
            mid = page.inner_text("#sync-status")
            chk.ok("12 동기화 중일 때만 상단 배너 표시", (not page.evaluate("document.getElementById('sync-status').hidden")) and "동기화 중" in mid, mid)
            mock.set_delay("payments.save", 0)
            wait_synced(page, 4)
            chk.ok("12 동기화 끝나면 다시 숨김", page.evaluate("document.getElementById('sync-status').hidden"))

            # ---------- Item 4. 홈 '전년도이월' + Item 3 홈 최근 입출금 라벨 ----------
            page.click('.tab[data-tab="home"]')
            page.wait_for_timeout(180)
            chk.ok("4 홈 월별 표 첫 행 라벨 '전년도이월'", page.inner_text(".mflow-carry .mflow-m").strip() == "전년도이월", page.inner_text(".mflow-carry .mflow-m"))
            carry_fit = page.evaluate("(() => { const el = document.querySelector('.mflow-carry .mflow-m'); return { sw: el.scrollWidth, cw: el.clientWidth, w: el.getBoundingClientRect().width }; })()")
            chk.ok("4 '전년도이월' 라벨 잘림 없음", carry_fit["sw"] <= carry_fit["cw"] + 1, carry_fit)
            home_cats = page.evaluate("[...document.querySelectorAll('#view .badge-cat')].map(x => x.textContent.trim())")
            chk.ok("3 홈 최근 입출금 지출 구분 새 명칭", "정기모임" in home_cats and "일반지출" in home_cats and "정기" not in home_cats and "일반" not in home_cats, home_cats)

            # ---------- Item 7. 홈 잔액 카드 바닥 정렬 ----------
            align = page.evaluate(
                """() => {
                    const l = document.querySelector('.hero-left').getBoundingClientRect();
                    const a = document.querySelector('.hero-annual').getBoundingClientRect();
                    const b = document.querySelector('.hero-balance').getBoundingClientRect();
                    const rows = [...document.querySelectorAll('.annual-row')];
                    const last = rows[rows.length - 1].getBoundingClientRect();
                    return { aligns: getComputedStyle(document.querySelector('.hero-top')).alignItems,
                             leftBottom: l.bottom, annualBottom: a.bottom, balanceBottom: b.bottom, lastRowBottom: last.bottom };
                }"""
            )
            chk.ok("7 홈 잔액 카드 왼쪽·오른쪽 바닥선 일치(align-items:flex-end)",
                   align["aligns"] in ("flex-end", "flow-end") and abs(align["leftBottom"] - align["annualBottom"]) <= 0.5 and abs(align["balanceBottom"] - align["lastRowBottom"]) <= 1.0, align)
            zoom_ok7 = True
            for sc in ("1.2", "1.3"):
                page.evaluate("(sc) => { document.documentElement.style.zoom = sc; }", sc)
                page.wait_for_timeout(80)
                r = page.evaluate(
                    """() => { const b = document.querySelector('.hero-balance').getBoundingClientRect(); const rows = [...document.querySelectorAll('.annual-row')]; const last = rows[rows.length-1].getBoundingClientRect(); return Math.abs(b.bottom - last.bottom); }"""
                )
                if r > 1.5:
                    zoom_ok7 = False
            page.evaluate("document.documentElement.style.zoom = '1.0'")
            chk.ok("7 배율 120~130%에서도 바닥선 일치", zoom_ok7)

            # ---------- Item 1·2·3. 지출 탭 카드 ----------
            page.click('.tab[data-tab="expense"]')
            page.wait_for_timeout(180)
            exp_text = page.inner_text("#view")
            chk.ok("2 영수증 없는 지출에 '영수증 없음' 문구 없음", "영수증 없음" not in exp_text, exp_text[:200].replace("\n", " "))
            badges_dec = page.evaluate("[...document.querySelectorAll('.exp-card .badge-cat')].map(x => x.textContent.trim())")
            chk.ok("3 지출 탭 배지 정기모임·일반지출", "정기모임" in badges_dec and "일반지출" in badges_dec, badges_dec)
            # 2026-11 영수증 있는 지출
            page.evaluate("window.__bp.ui.expensePeriod = '2026-11'; window.__bp.render();")
            page.wait_for_timeout(180)
            receipt_info = page.evaluate(
                """() => {
                    const card = document.querySelector('.exp-card');
                    const btn = card.querySelector('[data-action="view-receipt"]');
                    return { hasBtn: !!btn, text: btn ? btn.textContent.trim() : '',
                             imgs: btn ? btn.querySelectorAll('img').length : -1,
                             thumbs: document.querySelectorAll('.receipt-thumb').length,
                             btnH: btn ? btn.getBoundingClientRect().height : 0,
                             badge: card.querySelector('.badge-cat')?.textContent.trim() || '' };
                }"""
            )
            chk.ok("1 영수증 보기 버튼만 표시(빈 네모 썸네일·img 없음)",
                   receipt_info["hasBtn"] and receipt_info["text"] == "영수증 보기" and receipt_info["imgs"] == 0 and receipt_info["thumbs"] == 0 and receipt_info["btnH"] <= 28, receipt_info)
            chk.ok("3 지출 탭 11월 배지 비정기모임", receipt_info["badge"] == "비정기모임", receipt_info["badge"])
            # v0.4.11 지출 카드 기본 접힘 → 펼쳐서 영수증 보기
            page.click('.exp-card[data-exp-id="E002"] .exp-toggle')
            page.wait_for_timeout(120)
            page.click('[data-action="view-receipt"][data-id="E002"]')
            loaded = wait_until(lambda: page.evaluate("(() => { const i = document.getElementById('zoom-img'); return !!(i && i.src && i.src.startsWith('blob:')); })()"), 4)
            chk.ok("1 영수증 보기 버튼 누르면 영수증 모달 표시", loaded and not page.evaluate("document.getElementById('sheet').hidden"))
            page.click("#sheet-close")
            page.wait_for_timeout(100)
            # 지출 추가 폼 구분 칩
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();")
            page.wait_for_timeout(120)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(150)
            chips = page.evaluate("[...document.querySelectorAll('form[data-form=\"expense\"] .cat-chip')].map(x => x.textContent.trim())")
            chk.ok("3 지출 추가 폼 구분 칩 정기모임·비정기모임·일반지출", chips == ["정기모임", "비정기모임", "일반지출"], chips)
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            # ---------- Item 5·13·6. 회비 탭 ----------
            page.click('.tab[data-tab="dues"]')
            page.wait_for_timeout(200)
            dues_text = page.inner_text("#view")
            chk.ok("5 회비 탭에서 정기회비 섹션(적용 시작월·금액 변경·변경 로그) 제거",
                   "적용 시작월" not in dues_text and "변경 로그" not in dues_text and page.evaluate("!document.querySelector('#view [data-action=\"edit-dues\"]')"))
            acc_info = page.evaluate(
                """() => {
                    const d = document.querySelector('details.dues-members-acc');
                    return { exists: !!d, open: d ? d.open : null,
                             summary: d ? d.querySelector('summary').innerText.replace(/\\n/g, ' ') : '',
                             hero: document.querySelector('.dues-hero')?.innerText.replace(/\\n/g, ' ') || '',
                             progress: !!document.querySelector('.progress'),
                             rowsVisible: [...document.querySelectorAll('.dues-member')].some(x => (x.checkVisibility ? x.checkVisibility() : x.offsetParent !== null)) };
                }"""
            )
            chk.ok("13 회비 탭 회원별 납부 아코디언 기본 접힘", acc_info["exists"] and acc_info["open"] is False and not acc_info["rowsVisible"], acc_info)
            chk.ok("13 상단 요약(납부/대상·금액·진행 바)은 그대로 보임",
                   "납부" in acc_info["hero"] and "대상" in acc_info["hero"] and "원" in acc_info["hero"] and acc_info["progress"] and "회원별 납부 현황" in acc_info["summary"], acc_info)
            page.click('details.dues-members-acc > summary')
            page.wait_for_timeout(180)
            opened = page.evaluate("(() => { const d = document.querySelector('details.dues-members-acc'); const r = document.querySelector('.dues-member'); return { open: d.open, visible: r ? (r.checkVisibility ? r.checkVisibility() : r.offsetParent !== null) : false, count: document.querySelectorAll('.dues-member').length }; })()")
            chk.ok("13 펼치면 회원별 납부 목록 표시", opened["open"] and opened["visible"] and opened["count"] >= 2, opened)
            # Item 6: 이 달 입금 기록 삭제 버튼
            pay_row = page.evaluate(
                """() => { const b = document.querySelector('[data-action="delete-payment"][data-id="P004"]'); const edit = document.querySelector('[data-action="edit-payment"][data-id="P004"]');
                    return { del: !!b, edit: !!edit, adjacent: !!(b && edit && b.parentElement === edit.parentElement), svg: b ? b.querySelectorAll('svg').length : 0 }; }"""
            )
            chk.ok("6 이 달 입금 기록에 연필 옆 단색 SVG 삭제 버튼", pay_row["del"] and pay_row["edit"] and pay_row["adjacent"] and pay_row["svg"] == 1, pay_row)
            page.click('[data-action="delete-payment"][data-id="P004"]')
            page.wait_for_timeout(180)
            chk.ok("6 삭제 확인 모달 가운데", is_centered(center_info(page)) and "삭제할까요" in page.inner_text("#sheet-body"))
            page.click('[data-action="confirm-ok"]')
            wait_until(lambda: page.evaluate("!window.__bp.store.payments().some(p => p.id === 'P004')"), 2)
            chk.ok("6 삭제 즉시 반영·서버 payments.delete 전송", page.evaluate("!window.__bp.store.payments().some(p => p.id === 'P004')") and "입금을 삭제했습니다" in page.inner_text("#toast") and any(c[2].get("id") == "P004" for c in mock.calls_of("payments.delete")))
            wait_until(lambda: any(c[2].get("id") == "P004" for c in mock.calls_of("payments.delete")), 3)
            wait_synced(page)

            # ---------- Item 5. 회원명단 이번달회비 모달 ----------
            page.click('.tab[data-tab="members"]')
            page.wait_for_timeout(200)
            # v0.4.11: 우상단 '이번달회비' 버튼 제거 → '이번 달 회비' 요약 카드가 기존 모달을 연다
            btn = page.evaluate("(() => { const b = document.querySelector('.stat[data-action=\"open-dues-info\"]'); const headBtn = document.querySelector('.members-head [data-action]'); return { hasCard: !!b, text: b ? b.textContent.trim() : '', headBtn: !!headBtn }; })()")
            chk.ok("5 회원명단 우상단 '이번달회비' 버튼 제거·요약 카드 클릭 가능", btn["hasCard"] and not btn["headBtn"] and "이번 달 회비" in btn["text"] and "20,000원" in btn["text"], btn)
            page.click('.stat[data-action="open-dues-info"]')
            page.wait_for_timeout(200)
            ci = center_info(page)
            info_txt = page.inner_text("#sheet-body")
            chk.ok("5 이번달회비 모달 가운데·규칙(2026-10 20,000 / 2027-01 40,000)", is_centered(ci) and "20,000원" in info_txt and "40,000원" in info_txt and "변경 로그" in info_txt, info_txt[:160].replace("\n", " | "))
            page.click('[data-action="edit-dues"]')
            page.wait_for_timeout(180)
            chk.ok("5 모달에서 금액 변경 열림", is_centered(center_info(page)) and page.inner_text("#sheet-title") == "정기회비 변경")
            page.fill("#dues-amount", "30000")
            page.fill("#dues-from", "2027-04")
            page.evaluate("document.querySelector('form[data-form=\"dues-change\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            chk.ok("5 금액 변경 반영(2027-04부터 30,000)", page.evaluate("window.__bp.store.duesForPeriod('2027-04') === 30000 && window.__bp.store.duesForPeriod('2027-03') === 40000"))
            page.click('[data-action="open-dues-info"]')
            page.wait_for_timeout(180)
            info_txt2 = page.inner_text("#sheet-body")
            chk.ok("5 모달에 변경 로그 표시", "40,000원 → 30,000원" in info_txt2 and "2027-04부터 적용" in info_txt2, info_txt2[-160:].replace("\n", " | "))
            page.click("#sheet-close")
            page.wait_for_timeout(100)
            wait_until(lambda: mock.calls_of("dues.save"), 4)
            wait_synced(page)

            # ---------- Item 8·11. 직책·파트 다중 선택 + 배지 2종 + 변경 로그 ----------
            badges_m02 = page.evaluate("[...document.querySelectorAll('.member-row[data-id=\"M02\"] .member-roles .badge')].map(x => [x.textContent.trim(), x.className.includes('badge-accent') ? 'accent' : (x.className.includes('badge-part') ? 'part' : 'other')])")
            chk.ok("8 기존 role 문자열도 직책→파트 순서 배지(단장 accent → 일렉 part)", badges_m02 == [["단장", "accent"], ["일렉", "part"]], badges_m02)
            log_icons_before = page.evaluate("[...document.querySelectorAll('.member-row')].map(r => [r.dataset.id, !!r.querySelector('.member-log-btn')])")
            chk.ok("11 변경 로그가 있는 M03만 메모장 아이콘 표시", dict(log_icons_before) == {"M01": False, "M02": False, "M03": True, "M05": False}, log_icons_before)
            page.click('.member-row[data-id="M03"] .member-log-btn')
            page.wait_for_timeout(180)
            log_body = page.inner_text("#sheet-body")
            chk.ok("11 메모장 아이콘 클릭 → 변경 로그 모달", page.inner_text("#sheet-title") == "박테스트 변경 로그" and "2027-01~2027-03 면제" in log_body, log_body.replace("\n", " | "))
            page.click("#sheet-close")
            page.wait_for_timeout(100)
            page.click('.member-row[data-id="M02"]')
            page.wait_for_timeout(180)
            role_ui = page.evaluate(
                """() => ({
                    titles: [...document.querySelectorAll('.role-chip')].map(x => x.textContent.trim()),
                    on: [...document.querySelectorAll('.role-chip.on')].map(x => x.textContent.trim()),
                    totalChipped: document.querySelectorAll('.role-chip').length
                })"""
            )
            chk.ok("8 수정 모달 직책·파트 칩(단장·고문 + 5파트)",
                   role_ui["titles"][:7] == ["단장", "고문", "보컬", "드럼", "일렉", "건반", "베이스"] and sorted(role_ui["on"]) == sorted(["단장", "일렉"]), role_ui)
            page.click('.role-chip[data-token="고문"]')
            page.click('.role-chip[data-token="건반"]')
            page.fill("#member-role-custom", "트럼펫")
            page.click('[data-action="role-add-custom"]')
            page.wait_for_timeout(120)
            on_chips = page.evaluate("[...document.querySelectorAll('.role-chip.on')].map(x => x.textContent.trim())")
            chk.ok("8 다중 선택 + 직접 입력 추가", sorted(on_chips) == sorted(["단장", "고문", "일렉", "건반", "트럼펫"]), on_chips)
            page.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            m02 = page.evaluate("window.__bp.store.memberById('M02')")
            chk.ok("8 저장 role 문자열(쉼표 구분·직책→파트→직접입력 순서)", m02["role"] == "단장, 고문, 일렉, 건반, 트럼펫", m02["role"])
            badges_m02b = page.evaluate("[...document.querySelectorAll('.member-row[data-id=\"M02\"] .member-roles .badge')].map(x => [x.textContent.trim(), x.className.includes('badge-accent') ? 'accent' : (x.className.includes('badge-part') ? 'part' : 'other')])")
            chk.ok("8 표시 순서·배지 2종(직책 accent 2개 → 파트 part 3개)", badges_m02b == [["단장", "accent"], ["고문", "accent"], ["일렉", "part"], ["건반", "part"], ["트럼펫", "part"]], badges_m02b)
            chk.ok("8 배지 색상은 총 2종(accent/part)만 사용", len(set(b for _, b in badges_m02b)) == 2)
            wait_until(lambda: any(c[2].get("id") == "M02" and c[2].get("role") == "단장, 고문, 일렉, 건반, 트럼펫" for c in mock.calls_of("members.save") + mock.calls_of("members.v2.save")), 4)
            chk.ok("8 서버 members.save에 role 문자열 전송", any(c[2].get("id") == "M02" and c[2].get("role") == "단장, 고문, 일렉, 건반, 트럼펫" for c in mock.calls_of("members.save") + mock.calls_of("members.v2.save")))
            chk.ok("11 직책 변경 로그 기록(파트 변경은 기록하지 않음)", any(l.get("type") == "role" and "직책 변경: 단장 → 단장, 고문" in l.get("text", "") for l in m02.get("changeLogs") or []) and not any("파트 변경" in l.get("text", "") for l in m02.get("changeLogs") or []), m02.get("changeLogs"))
            chk.ok("11 변경 로그 생기면 M02 이름 옆 메모장 아이콘 표시", page.evaluate("!!document.querySelector('.member-row[data-id=\"M02\"] .member-log-btn')"))
            wait_synced(page)
            # 총무 + 건반 (treasurer 권한 연동)
            page.click('.member-row[data-id="M01"]')
            page.wait_for_timeout(180)
            tm_chip = page.evaluate("(() => { const c = [...document.querySelectorAll('.role-chip')].find(x => x.textContent.trim() === '총무'); return c ? { on: c.classList.contains('on'), disabled: c.disabled, action: c.dataset.action || '' } : null; })()")
            chk.ok("8 총무 칩은 기존 treasurer 권한과 연동(고정)", tm_chip and tm_chip["on"] and tm_chip["disabled"] and tm_chip["action"] == "", tm_chip)
            page.click('.role-chip[data-token="건반"]')
            page.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            m01 = page.evaluate("window.__bp.store.memberById('M01')")
            badges_m01 = page.evaluate("[...document.querySelectorAll('.member-row[data-id=\"M01\"] .member-roles .badge')].map(x => x.textContent.trim())")
            chk.ok("8 총무+건반 예시(총무 먼저 표시·treasurer 유지)", m01["role"] == "총무, 건반" and m01["treasurer"] is True and badges_m01 == ["총무", "건반"], [m01["role"], m01["treasurer"], badges_m01])
            wait_synced(page)
            # 회원 추가 모달 다중 선택
            page.click('[data-action="add-member"]')
            page.wait_for_timeout(180)
            add_chips = page.evaluate("[...document.querySelectorAll('.role-chip')].map(x => x.textContent.trim())")
            chk.ok("8 회원 추가 모달 직책·파트 칩(총무 없음)", add_chips == ["단장", "고문", "보컬", "드럼", "일렉", "건반", "베이스"], add_chips)
            page.fill("#new-member-name", "최새회원")
            page.fill("#new-member-joined", "2026-10-01")
            page.click('.role-chip[data-token="단장"]')
            page.click('.role-chip[data-token="드럼"]')
            page.click('.role-chip[data-token="일렉"]')
            page.evaluate("document.querySelector('form[data-form=\"member-add\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            added = wait_until(lambda: page.evaluate("window.__bp.store.members().find(m => m.name === '최새회원')"), 3)
            chk.ok("8 회원 추가 다중 직책·파트 저장", added and added.get("role") == "단장, 드럼, 일렉", added and added.get("role"))
            wait_synced(page)

            # ---------- Item 10. 비활성 회원 다시 활성화 + 휴면 기간 자동 면제 ----------
            page.click('.member-row[data-id="M05"]')
            page.wait_for_timeout(180)
            chk.ok("10 비활성 회원 상세에 다시 활성화 버튼", "다시 활성화" in page.inner_text("#sheet-body") and page.evaluate("!!document.querySelector('[data-action=\"reactivate-member\"][data-id=\"M05\"]')"))
            page.click('[data-action="reactivate-member"][data-id="M05"]')
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            m05 = page.evaluate("window.__bp.store.memberById('M05')")
            chk.ok("10 다시 활성화: active 복구", m05["status"] == "active" and m05["left"] is None, [m05["status"], m05["left"]])
            chk.ok("10 휴면 기간 2026-11~2026-11 자동 면제", page.evaluate("window.__bp.store.isExemptForPeriod(window.__bp.store.memberById('M05'), '2026-11')") and any(r.get("from") == "2026-11" and r.get("to") == "2026-11" for r in (m05.get("exemptPeriods") or [])), m05.get("exemptPeriods"))
            dues_state = page.evaluate("(() => { const s = window.__bp.store; return { nov: s.duesForMember('2026-11', 'M05').status, dec: s.duesForMember('2026-12', 'M05').status, oct: s.duesForMember('2026-10', 'M05').status }; })()")
            chk.ok("10 휴면 기간은 면제·재활성화 월부터 대상·과거 납부(10월) 보존", dues_state == {"nov": "exempt", "dec": "unpaid", "oct": "full"}, dues_state)
            chk.ok("10 토스트에 휴면 기간 면제 안내", "휴면 기간 2026-11~2026-11 면제 처리" in page.inner_text("#toast"), page.inner_text("#toast"))
            wait_until(lambda: any(c[2].get("id") == "M05" for c in mock.calls_of("members.approve")), 4)
            chk.ok("10 서버 members.approve 전송", any(c[2].get("id") == "M05" for c in mock.calls_of("members.approve")))
            wait_until(lambda: any(c[2].get("id") == "M05" and "면제:2026-11~2026-11" in str(c[2].get("exemptCell") or "") for c in mock.calls_of("members.save") + mock.calls_of("members.v2.save")), 4)
            chk.ok("10 서버로 휴면 면제 구간 전송", any(c[2].get("id") == "M05" and "면제:2026-11~2026-11" in str(c[2].get("exemptCell") or "") for c in mock.calls_of("members.save") + mock.calls_of("members.v2.save")))
            m05_badges = page.evaluate("[...document.querySelectorAll('.member-row[data-id=\"M05\"] .badge-muted')].map(x => x.textContent.trim())")
            chk.ok("10 회원명단에 휴면 면제 배지 표시", "2026-11~2026-11 면제" in m05_badges, m05_badges)
            chk.ok("10 재활성화 로그 기록 + 메모장 아이콘", any(l.get("type") == "reactivate" and "휴면 기간 2026-11~2026-11" in l.get("text", "") for l in m05.get("changeLogs") or []) and page.evaluate("!!document.querySelector('.member-row[data-id=\"M05\"] .member-log-btn')"), m05.get("changeLogs"))
            wait_synced(page)

            # ---------- Item 9. 뒤로가기 핸들러 + 종료 확인 모달 ----------
            chk.ok("9 window.__bpHandleBack 전역 함수", page.evaluate("typeof window.__bpHandleBack === 'function'"))
            page.click('.member-row[data-id="M03"]')
            page.wait_for_timeout(150)
            chk.ok("9 모달 열림 확인", not page.evaluate("document.getElementById('sheet').hidden"))
            ret_open = page.evaluate("window.__bpHandleBack()")
            chk.ok("9 모달이 열려 있으면 최상단 모달을 닫고 true", ret_open is True and page.evaluate("document.getElementById('sheet').hidden"), ret_open)
            page.evaluate("window.BluePocketNative = { exitCount: 0, exitApp() { this.exitCount += 1; } };")
            ret_none = page.evaluate("window.__bpHandleBack()")
            exit_body = page.inner_text("#sheet-body")
            exit_btns = page.evaluate("[...document.querySelectorAll('#sheet-body button')].map(x => x.textContent.trim())")
            chk.ok("9 모달 없으면 '종료하시겠습니까?' 확인 모달(예/아니오)", ret_none is True and not page.evaluate("document.getElementById('sheet').hidden") and "종료하시겠습니까?" in exit_body and exit_btns == ["예", "아니오"], exit_btns)
            page.click('[data-action="exit-confirm-yes"]')
            page.wait_for_timeout(120)
            chk.ok("9 예 클릭 → BluePocketNative.exitApp 호출 시도", page.evaluate("window.BluePocketNative.exitCount === 1") and page.evaluate("document.getElementById('sheet').hidden"))
            page.evaluate("window.__bpHandleBack()")
            page.wait_for_timeout(80)
            page.click('[data-action="exit-confirm-no"]')
            page.wait_for_timeout(120)
            chk.ok("9 아니오 클릭 → 종료하지 않고 닫힘", page.evaluate("window.BluePocketNative.exitCount === 1") and page.evaluate("document.getElementById('sheet').hidden"))
            # popstate 처리
            page.click('.member-row[data-id="M03"]')
            page.wait_for_timeout(120)
            page.evaluate("window.dispatchEvent(new PopStateEvent('popstate'))")
            page.wait_for_timeout(120)
            chk.ok("9 popstate: 모달 닫힘", page.evaluate("document.getElementById('sheet').hidden"))
            page.evaluate("window.dispatchEvent(new PopStateEvent('popstate'))")
            page.wait_for_timeout(120)
            chk.ok("9 popstate: 모달 없으면 종료 확인 모달", "종료하시겠습니까?" in page.inner_text("#sheet-body"))
            page.evaluate("window.__bpHandleBack()")
            page.wait_for_timeout(80)

            # ---------- 배율 100~130% 가로 넘침 없음(새 배지·아코디언 포함) ----------
            overflow = []
            for sc in ("1.0", "1.1", "1.2", "1.3"):
                page.evaluate("(sc) => { document.documentElement.style.zoom = sc; }", sc)
                for tab in ("home", "members", "dues", "expense"):
                    page.evaluate("(t) => { window.__bp.ui.tab = t; window.__bp.render(); }", tab)
                    page.wait_for_timeout(70)
                    r = page.evaluate("({ doc: document.documentElement.scrollWidth, vw: window.innerWidth })")
                    if r["doc"] > r["vw"] + 2:
                        overflow.append((sc, tab, r))
            page.evaluate("document.documentElement.style.zoom = '1.0'")
            chk.ok("배율 100~130% 새 화면 가로 넘침 없음", not overflow, overflow)

            browser.close()
    finally:
        mock_server.shutdown()
        app_server.shutdown()
        shutil.rmtree(tmpdir, ignore_errors=True)

    chk.ok("페이지 오류 없음", not errors, errors)
    failed = chk.failed()
    print("\n%d/%d passed" % (len(chk.results) - len(failed), len(chk.results)))
    if failed:
        print("실패:", ", ".join(r[0] for r in failed))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
