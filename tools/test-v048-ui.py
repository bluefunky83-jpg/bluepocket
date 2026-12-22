#!/usr/bin/env python3
"""블루포켓 v0.4.8 UI 통합 검증 (Playwright + 로컬 mock Apps Script).

검증 항목
  1. 하단 5탭 — 홈 바로 옆 회원명단, 회원명단 목록(가입일·면제 배지)
  2. 회원 상세 모달: 정기/비정기 납부 총액 + 입금 로그(날짜·금액·구분·메모)
  3. 회원 추가 / 가입일 수정 / 기간 면제(시작~종료) / 비활성화
  4. 회비 탭: 정기회비 규칙·변경 로그, 금액 변경(적용 시작월 지정)
  5. 특별 행사 추가·참석자 특별회비 입금·삭제 규칙
  6. 지출 폼 컴팩트 배치·더미 placeholder 제거·옵션 수량 제거·총액 전용 모드
  7. 설정 탭 기본 접힘 아코디언·상태 한 줄·개발자 문구 제거
  8. 원본 2시트 XLSX 백업 내보내기
  9. 구버전 백엔드(0.4.1)에서는 면제·회비 변경을 outbox에 보존 → 새 백엔드 배포 후 재전송
"""
import copy
import datetime
import functools
import http.server
import io
import json
import pathlib
import socket
import threading
import time
import zipfile

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent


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


class MockApi:
    def __init__(self, state):
        self.lock = threading.Lock()
        self.state = copy.deepcopy(state)
        self.calls = []
        self.build_version = "v0.4.8"
        self.seq = 0

    def calls_of(self, action):
        with self.lock:
            return [c for c in self.calls if c[1] == action]

    def handle(self, req):
        action = req.get("action")
        payload = req.get("payload") or {}
        with self.lock:
            self.calls.append((time.time(), action, copy.deepcopy(payload)))
        with self.lock:
            try:
                return {"ok": True, "data": self.apply(action, payload)}
            except ValueError as e:
                return {"ok": False, "error": str(e), "message": "mock failure"}

    def apply(self, action, payload):
        st = self.state
        legacy = self.build_version < "v0.4.8"
        if action == "state":
            meta = dict(st["meta"])
            meta["buildVersion"] = self.build_version
            return {
                "meta": meta, "settings": st["settings"], "members": st["members"],
                "events": st.get("events", []), "payments": st["payments"], "expenses": st["expenses"],
                "notices": [], "rejections": [], "handovers": [], "bankAlerts": [],
                "viewer": {"memberId": "M01", "isTreasurer": True, "status": "active"},
            }
        if action == "me":
            return {"name": "테스터", "email": "tester@example.com"}
        if action in ("members.v2.save", "dues.save") and legacy:
            raise ValueError("UNKNOWN_ACTION")
        if action in ("members.save", "members.v2.save"):
            p = copy.deepcopy(payload)
            if p.get("id"):
                cur = next((m for m in st["members"] if m["id"] == p["id"]), None)
                if not cur:
                    raise ValueError("NOT_FOUND")
                for k in ("name", "joined", "role", "note"):
                    if k in p and p[k] is not None:
                        cur[k] = p[k]
                if legacy and "exemptRegular" in p:
                    cur["exemptRegular"] = bool(p.get("exemptRegular"))
                elif not legacy:
                    cur["exemptRegular"] = bool(p.get("exemptRegular"))
                    cur["exemptFrom"] = p.get("exemptFrom") or None
                    cur["exemptTo"] = p.get("exemptTo") or None
                return {"id": cur["id"]}
            self.seq += 1
            new_id = "M%02dS" % (len(st["members"]) + 1)
            st["members"].append({
                "id": new_id, "name": p.get("name"), "email": "", "role": p.get("role") or "멤버",
                "status": "active", "joined": p.get("joined"), "left": None,
                "exemptRegular": bool(p.get("exemptRegular")), "exemptFrom": p.get("exemptFrom") or None,
                "exemptTo": p.get("exemptTo") or None, "treasurer": False, "note": p.get("note") or "",
            })
            return {"id": new_id}
        if action == "members.leave":
            m = next((x for x in st["members"] if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "left"
                m["left"] = "2026-12-22"
            return {"id": payload.get("id"), "status": "왼"}
        if action == "members.approve":
            m = next((x for x in st["members"] if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "active"
                m["left"] = None
            return {"id": payload.get("id"), "status": "활동"}
        if action == "events.save":
            e = copy.deepcopy(payload)
            if not e.get("id"):
                e["id"] = "EV%03dS" % (len(st.get("events", [])) + 1)
            st["events"] = [x for x in st.get("events", []) if x.get("id") != e["id"]] + [e]
            return {"id": e["id"]}
        if action == "events.delete":
            st["events"] = [x for x in st.get("events", []) if x.get("id") != payload.get("id")]
            return {"deleted": True}
        if action == "dues.save":
            st["settings"]["duesHistory"] = copy.deepcopy(payload.get("duesHistory"))
            st["settings"]["duesChangeLog"] = copy.deepcopy(payload.get("duesChangeLog") or [])
            return {"duesHistory": payload.get("duesHistory"), "duesChangeLog": payload.get("duesChangeLog")}
        if action == "payments.save":
            p = copy.deepcopy(payload)
            p.setdefault("id", "P%03d" % (len(st["payments"]) + 1))
            st["payments"] = [x for x in st["payments"] if x.get("id") != p["id"]] + [p]
            return p
        if action == "payments.delete":
            st["payments"] = [x for x in st["payments"] if x.get("id") != payload.get("id")]
            return {"deleted": True}
        if action == "expenses.save":
            e = copy.deepcopy(payload)
            if not e.get("id"):
                e["id"] = "E%03d" % (len(st["expenses"]) + 1)
            menus = e.get("menus") or []
            if menus:
                total = sum(num(m.get("unitPrice")) * num(m.get("qty")) + sum(num(o.get("unitPrice")) * num(o.get("qty")) for o in (m.get("options") or [])) - num(m.get("discount")) for m in menus) + num(e.get("deliveryFee"))
            else:
                total = num(e.get("totalOnly") or e.get("total"))
            e["total"] = total
            st["expenses"] = [x for x in st["expenses"] if x.get("id") != e["id"]] + [e]
            return {"id": e["id"], "total": total}
        if action == "expenses.delete":
            st["expenses"] = [x for x in st["expenses"] if x.get("id") != payload.get("id")]
            return {"deleted": True}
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
    return {
        "meta": {"band": "테스트밴드", "year": 2026, "schemaVersion": 2, "version": "1",
                 "storage": {"sheetId": "S1", "receiptFolderId": "F1", "ownerEmail": "tester@example.com"},
                 "dataMode": "connected", "buildVersion": "v0.4.8"},
        "settings": {"regularDues": 20000},
        "members": [
            {"id": "M01", "name": "테스터", "email": "", "role": "총무", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": True},
            {"id": "M02", "name": "김테스트", "email": "", "role": "멤버", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M03", "name": "박테스트", "email": "", "role": "멤버", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M00", "name": "기타수입", "email": "", "role": "시스템", "status": "system", "joined": "2026-10-01",
             "left": None, "exemptRegular": True, "treasurer": False},
        ],
        "events": [],
        "payments": [
            {"id": "P001", "memberId": "M02", "kind": "regular", "paidAt": "2026-11-02", "amount": 60000,
             "allocations": [{"period": "2026-10", "amount": 20000}, {"period": "2026-11", "amount": 20000}, {"period": "2026-12", "amount": 20000}], "memo": "엑셀 이관"},
            {"id": "P002", "memberId": "M02", "kind": "other", "paidAt": "2026-08-24", "amount": 50000,
             "allocations": [], "memo": "8월 모임 비정기"},
            {"id": "P003", "memberId": "M03", "kind": "other", "paidAt": "2026-08-24", "amount": 50000,
             "allocations": [], "memo": ""},
        ],
        "expenses": [
            {"id": "E008", "date": "2026-12-10", "vendor": "테스트마트", "memo": "",
             "menus": [{"id": "M1", "name": "생수", "qty": 2, "unitPrice": 1000, "options": []}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 2000,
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


def center_info(page):
    return page.evaluate(
        """() => {
            const sh = document.getElementById('sheet');
            const r = sh.getBoundingClientRect();
            return { hidden: sh.hidden, modal: sh.classList.contains('sheet-modal'),
                     cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2,
                     top: r.top, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
        }"""
    )


def sync_settled(page):
    try:
        return page.evaluate("!!window.__bp && window.__bp.bgState.inflight === 0 && window.__bp.readOutbox().length === 0 && document.getElementById('sync-status').hidden")
    except Exception:
        return False


def wait_synced(page, timeout=8.0):
    return wait_until(lambda: sync_settled(page), timeout, 0.12)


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
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block", accept_downloads=True)
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            base = "http://127.0.0.1:%d" % app_port
            page.goto(base + "/index.html")
            page.wait_for_timeout(250)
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
            wait_synced(page)

            # ---------- T1. 5탭 · 회원명단이 홈 바로 옆 ----------
            tabs = page.evaluate("[...document.querySelectorAll('#tabbar .tab')].map(t => t.dataset.tab)")
            chk.ok("T1 하단 탭 5개 (홈·회원명단·회비·지출·설정)", tabs == ["home", "members", "dues", "expense", "settings"], tabs)
            chk.ok("T1 회원명단 탭이 홈 바로 옆", tabs.index("members") == tabs.index("home") + 1)
            page.click('.tab[data-tab="members"]')
            page.wait_for_timeout(200)
            rows_text = page.inner_text("#view")
            chk.ok("T1 회원명단 목록: 활동 회원 표시(시스템 제외)", "김테스트" in rows_text and "박테스트" in rows_text and "기타수입" not in rows_text, rows_text[:120].replace("\n", " "))
            chk.ok("T1 회원명단 가입일·납부 총액 표시", "2026.10.01" in rows_text and "110,000원" in rows_text and "50,000원" in rows_text, rows_text[:200].replace("\n", " "))
            chk.ok("T1 회원명단은 활동 회원 수 표시", page.evaluate("document.querySelectorAll('.member-row').length") == 3)

            # ---------- T2. 회원 상세 모달(총액 구분 + 로그) ----------
            page.click('.member-row[data-id="M02"]')
            page.wait_for_timeout(200)
            ci = center_info(page)
            chk.ok("T2 회원 상세가 가운데 모달", ci["modal"] and not ci["hidden"] and abs(ci["cx"] - ci["vw"] / 2) <= 3 and abs(ci["cy"] - ci["vh"] / 2) <= 3, ci)
            body = page.inner_text("#sheet-body")
            chk.ok("T2 정기/비정기/총액 표시", "정기" in body and "60,000원" in body and "비정기" in body and "50,000원" in body and "110,000원" in body, body[:160].replace("\n", " "))
            chk.ok("T2 입금 로그 날짜·금액·구분·메모", "2026.11.02" in body and "+60,000" in body and "2026.08.24" in body and "비정기" in body and "8월 모임 비정기" in body, body[-200:].replace("\n", " "))

            # ---------- T3. 가입일 수정 + 기간 면제 ----------
            page.fill("#mem-joined", "2026-11-01")
            page.select_option("#mem-exempt-type", "range")
            chk.ok("T3 기간 면제 선택 시 시작·종료월 입력칸 표시", page.evaluate("!document.getElementById('mem-exempt-months').hidden && !document.getElementById('mem-exempt-to-field').hidden"))
            page.fill("#mem-exempt-from", "2026-12")
            page.fill("#mem-exempt-to", "2027-02")
            page.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            closed = wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            chk.ok("T3 회원 정보 저장 시 모달 닫힘", closed)
            m2 = page.evaluate("window.__bp.store.memberById('M02')")
            chk.ok("T3 가입일 수정 반영", m2["joined"] == "2026-11-01", m2.get("joined"))
            chk.ok("T3 기간 면제 저장(시작~종료)", m2.get("exemptFrom") == "2026-12" and m2.get("exemptTo") == "2027-02" and m2.get("exemptRegular") is False, m2)
            chk.ok("T3 면제 기간만 면제 처리", page.evaluate("(() => { const s = window.__bp.store; const m = s.memberById('M02'); return !s.isExemptForPeriod(m,'2026-11') && s.isExemptForPeriod(m,'2026-12') && s.isExemptForPeriod(m,'2027-02') && !s.isExemptForPeriod(m,'2027-03'); })()"))
            call = wait_until(lambda: mock.calls_of("members.save") and mock.calls_of("members.save")[-1] or None, 4)
            chk.ok("T3 서버로 면제 기간·가입일 전송", call and call[2].get("joined") == "2026-11-01" and call[2].get("exemptFrom") == "2026-12" and call[2].get("exemptTo") == "2027-02", call and call[2])
            wait_synced(page)
            page.wait_for_timeout(150)
            chk.ok("T3 회원명단에 면제 배지 표시", "2026-12~2027-02 면제" in page.inner_text("#view"), page.inner_text("#view")[:200].replace("\n", " "))

            # ---------- T4. 회원 추가 ----------
            page.click('[data-action="add-member"]')
            page.wait_for_timeout(200)
            chk.ok("T4 회원 추가 모달 가운데", center_info(page)["modal"])
            page.fill("#new-member-name", "최새회원")
            page.fill("#new-member-joined", "2026-11-01")
            page.evaluate("document.querySelector('form[data-form=\"member-add\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            added = wait_until(lambda: page.evaluate("window.__bp.store.members().find(m => m.name === '최새회원')"), 3)
            chk.ok("T4 회원 추가 즉시 목록·저장소 반영", bool(added) and "최새회원" in page.inner_text("#view"), added)
            newcall = wait_until(lambda: mock.calls_of("members.save") and mock.calls_of("members.save")[-1] or None, 4)
            chk.ok("T4 회원 추가는 서버가 ID 발급(요청에 id 없음)", newcall and not newcall[2].get("id") and newcall[2].get("joined") == "2026-11-01", newcall and newcall[2])
            synced = wait_until(lambda: page.evaluate("!!window.__bp.store.members().find(m => m.name === '최새회원' && m.id === 'M05S')"), 6)
            chk.ok("T4 서버가 발급한 ID로 동기화", synced, page.evaluate("window.__bp.store.members().filter(m=>m.name==='최새회원').map(m=>m.id)"))
            chk.ok("T4 새 회원은 가입월(2026-11)부터 정기 대상", page.evaluate("(() => { const s = window.__bp.store; const m = s.members().find(x => x.name === '최새회원'); return !s.isRegularTarget(m,'2026-10') && s.isRegularTarget(m,'2026-11'); })()"))

            # ---------- T5. 회원 비활성화 ----------
            page.click('.member-row[data-id="M03"]')
            page.wait_for_timeout(200)
            page.click('[data-action="deactivate-member"]')
            page.wait_for_timeout(200)
            chk.ok("T5 비활성화 확인도 가운데 모달", center_info(page)["modal"] and "비활성화할까요" in page.inner_text("#sheet-body"))
            page.click('[data-action="confirm-ok"]')
            wait_until(lambda: page.evaluate("window.__bp.store.memberById('M03').status === 'left'"), 2)
            chk.ok("T5 비활성화 즉시 반영(목록에 비활성 배지)", "비활성" in page.inner_text("#view"))
            leave_call = wait_until(lambda: mock.calls_of("members.leave") and mock.calls_of("members.leave")[-1] or None, 4)
            chk.ok("T5 서버 members.leave 전송", bool(leave_call) and leave_call[2].get("id") == "M03", leave_call and leave_call[2])
            wait_synced(page)

            # ---------- T6. 회비 탭 정리 + 회원명단 이번달회비 모달(규칙·변경 로그·금액 변경) ----------
            page.click('.tab[data-tab="dues"]')
            page.wait_for_timeout(200)
            dues_text = page.inner_text("#view")
            chk.ok("T6 회비 탭에서 정기회비 규칙·변경 로그 섹션 제거", "적용 시작월" not in dues_text and "변경 로그" not in dues_text, dues_text[:200].replace("\n", " "))
            page.click('.tab[data-tab="members"]')
            page.wait_for_timeout(200)
            # v0.4.11: 우상단 버튼 제거, '이번 달 회비' 요약 카드가 모달을 연다
            chk.ok("T6 회원명단 '이번 달 회비' 요약 카드 클릭 가능", page.evaluate("!!document.querySelector('.stat[data-action=\"open-dues-info\"]') && !document.querySelector('.members-head [data-action]')") and "이번 달 회비" in page.inner_text("#view"))
            page.click('[data-action="open-dues-info"]')
            page.wait_for_timeout(200)
            chk.ok("T6 이번달회비 모달 가운데", center_info(page)["modal"])
            info_txt = page.inner_text("#sheet-body")
            chk.ok("T6 이번달회비 규칙 카드(2026-10 20,000 / 2027-01 40,000)", "정기회비" in info_txt and "20,000원" in info_txt and "40,000원" in info_txt, info_txt[:200].replace("\n", " "))
            chk.ok("T6 이번달회비 모달 변경 로그 자리 표시", "변경 로그" in info_txt and "변경한 기록이 없습니다" in info_txt, info_txt[-120:].replace("\n", " "))
            page.click('[data-action="edit-dues"]')
            page.wait_for_timeout(200)
            chk.ok("T6 정기회비 변경 모달 가운데", center_info(page)["modal"])
            page.fill("#dues-amount", "30000")
            page.fill("#dues-from", "2027-04")
            page.evaluate("document.querySelector('form[data-form=\"dues-change\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            chk.ok("T6 적용 시작월부터 새 금액(2027-03 40,000 유지, 2027-04 30,000)", page.evaluate("(() => { const s = window.__bp.store; return s.duesForPeriod('2026-12')===20000 && s.duesForPeriod('2027-03')===40000 && s.duesForPeriod('2027-04')===30000; })()"))
            page.click('[data-action="open-dues-info"]')
            page.wait_for_timeout(180)
            dues_text2 = page.inner_text("#sheet-body")
            chk.ok("T6 이번달회비 모달에 변경 로그 표시(전후 금액·적용월)", "40,000원 → 30,000원" in dues_text2 and "2027-04부터 적용" in dues_text2, dues_text2[-300:].replace("\n", " "))
            page.click('#sheet-close')
            page.wait_for_timeout(100)
            dcall = wait_until(lambda: mock.calls_of("dues.save") and mock.calls_of("dues.save")[-1] or None, 4)
            chk.ok("T6 서버 dues.save에 규칙·로그 전송", dcall and len(dcall[2].get("duesHistory") or []) == 3 and len(dcall[2].get("duesChangeLog") or []) == 1, dcall and dcall[2].get("duesHistory"))
            wait_synced(page)
            # 이미 예정된 변경보다 앞 달은 거부
            page.click('[data-action="open-dues-info"]')
            page.wait_for_timeout(150)
            page.click('[data-action="edit-dues"]')
            page.wait_for_timeout(150)
            page.fill("#dues-amount", "21000")
            page.fill("#dues-from", "2027-02")
            page.evaluate("document.querySelector('form[data-form=\"dues-change\"]').requestSubmit()")
            page.wait_for_timeout(250)
            chk.ok("T6 예정된 변경보다 앞 월이면 거부", not page.evaluate("document.getElementById('sheet').hidden") and "2027-04" in page.inner_text("#toast"), page.inner_text("#toast"))
            page.click("#sheet-close")
            page.wait_for_timeout(100)
            page.click('.tab[data-tab="dues"]')
            page.wait_for_timeout(150)

            # ---------- T7. 특별 행사 ----------
            chk.ok("T7 특별 행사 섹션·추가 버튼", "특별 행사" in page.inner_text("#view") and page.evaluate("!!document.querySelector('[data-action=\"add-event\"]')"))
            page.click('[data-action="add-event"]')
            page.wait_for_timeout(200)
            chk.ok("T7 행사 추가 모달 가운데", center_info(page)["modal"])
            page.fill("#ev-name", "송년회")
            page.fill("#ev-date", "2026-12-20")
            page.fill("#ev-amount", "25000")
            page.check('input[name="attendee"][value="M02"]')
            page.check('input[name="attendee"][value="M03"]')
            page.evaluate("document.querySelector('form[data-form=\"event\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            ev = page.evaluate("window.__bp.store.events()[0]")
            chk.ok("T7 특별 행사 저장(참석자 2명)", ev and ev["name"] == "송년회" and ev["amount"] == 25000 and ev["attendees"] == ["M03", "M02"] or (ev and sorted(ev["attendees"]) == ["M02", "M03"]), ev)
            chk.ok("T7 목록에 행사·참석·완납 표시", "송년회" in page.inner_text("#view") and "참석 2명 · 완납 0명" in page.inner_text("#view"), page.inner_text("#view")[:400].replace("\n", " "))
            ecall = wait_until(lambda: mock.calls_of("events.save") and mock.calls_of("events.save")[-1] or None, 4)
            chk.ok("T7 서버 events.save 전송", ecall and ecall[2].get("name") == "송년회", ecall and ecall[2])
            wait_synced(page)
            # 행사 상세 → 참석자 입금
            page.click(f'[data-action="event-detail"][data-id="{ev["id"]}"]')
            page.wait_for_timeout(200)
            chk.ok("T7 행사 상세 모달(참석자 납부 현황)", center_info(page)["modal"] and "참석자 납부 현황" in page.inner_text("#sheet-body"))
            page.click(f'[data-action="add-event-payment"][data-event="{ev["id"]}"][data-member="M02"]')
            page.wait_for_timeout(200)
            chk.ok("T7 참석자 + → 특별회비 입금 모달", page.input_value('form[data-form="payment"] select[name="payKind"]') == "special" and page.input_value('form[data-form="payment"] select[name="eventId"]') == ev["id"])
            page.fill('form[data-form="payment"] input[name="paidAt"]', "2026-12-21")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            pay = wait_until(lambda: page.evaluate("window.__bp.store.payments().find(p => p.kind === 'special')"), 3)
            chk.ok("T7 특별회비 입금 저장(참석자·금액)", pay and pay["memberId"] == "M02" and pay["eventId"] == ev["id"] and pay["amount"] == 25000, pay)
            wait_synced(page)
            page.wait_for_timeout(150)
            chk.ok("T7 행사 완납 1명 반영", "완납 1명" in page.inner_text("#view"), page.inner_text("#view")[:500].replace("\n", " "))
            # 납부 기록 있는 행사 삭제 거부
            page.click(f'[data-action="event-detail"][data-id="{ev["id"]}"]')
            page.wait_for_timeout(200)
            page.click(f'[data-action="delete-event"][data-id="{ev["id"]}"]')
            page.wait_for_timeout(200)
            page.click('[data-action="confirm-ok"]')
            page.wait_for_timeout(250)
            chk.ok("T7 납부 기록 있는 행사 삭제 거부", page.evaluate("window.__bp.store.events().length") == 1 and "납부 기록" in page.inner_text("#toast"), page.inner_text("#toast"))
            page.wait_for_timeout(100)

            # ---------- T8. 지출 폼 컴팩트 + placeholder 제거 ----------
            page.click('.tab[data-tab="expense"]')
            page.wait_for_timeout(200)
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(250)
            chk.ok("T8 지출 추가 모달 가운데", center_info(page)["modal"])
            html = page.evaluate("document.getElementById('sheet-body').innerHTML")
            chk.ok("T8 더미 예시 placeholder 없음", ("멕시카나" not in html) and ("예:" not in html), [x for x in html.split("placeholder=\"")[1:]][:5])
            chk.ok("T8 상단 총액 입력칸은 기본 숨김(품목 모드)", page.evaluate("document.getElementById('expense-total-box').hidden && document.getElementById('expense-items-box').hidden === false"))
            pos = page.evaluate(
                """() => {
                    const v = document.getElementById('exp-vendor').getBoundingClientRect();
                    const d = document.getElementById('exp-date').getBoundingClientRect();
                    const line = document.querySelector('.menu-line');
                    const kids = [...line.children].map(x => x.getBoundingClientRect());
                    return { vTop: v.top, dTop: d.top, vLeft: v.left, dLeft: d.left,
                             lineTops: kids.map(k => Math.round(k.top)), lineH: line.getBoundingClientRect().height,
                             menuSum: document.querySelectorAll('[data-menu-sum],[data-opt-sum]').length,
                             optQtyVisible: [...document.querySelectorAll('[data-opt-row] input[name="opt-qty"]')].filter(x => x.type !== 'hidden').length };
                }"""
            )
            chk.ok("T8 사용처·날짜 한 줄 나란히", abs(pos["vTop"] - pos["dTop"]) <= 2 and pos["vLeft"] < pos["dLeft"], pos)
            chk.ok("T8 품목 한 줄(품목명·단가·수량·삭제) 배치", len(pos["lineTops"]) == 4 and max(pos["lineTops"]) - min(pos["lineTops"]) <= 6 and pos["lineH"] < 48, pos)
            chk.ok("T8 품목별 우측 소계 제거", pos["menuSum"] == 0, pos["menuSum"])
            page.fill("#exp-vendor", "컴팩트가게")
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill('[data-menu-block] [name="menu-name"]', "김밥")
            page.fill('[data-menu-block] [name="menu-price"]', "4000")
            page.fill('[data-menu-block] [name="menu-qty"]', "2")
            page.click('[data-action="option-add"]')
            page.wait_for_timeout(120)
            opt = page.evaluate(
                """() => {
                    const row = document.querySelector('[data-opt-row]');
                    const kids = [...row.children].filter(x => x.type !== 'hidden').map(x => x.getBoundingClientRect());
                    const qtyHidden = row.querySelector('input[name="opt-qty"]');
                    return { tops: kids.map(k => Math.round(k.top)), count: kids.length, h: row.getBoundingClientRect().height,
                             qtyType: qtyHidden ? qtyHidden.type : null, qtyVal: qtyHidden ? qtyHidden.value : null };
                }"""
            )
            chk.ok("T8 옵션 한 줄(옵션명·단가·삭제) · 수량 제거", opt["count"] == 3 and max(opt["tops"]) - min(opt["tops"]) <= 2 and opt["qtyType"] == "hidden" and opt["qtyVal"] == "1", opt)
            page.fill('[data-opt-row] [name="opt-name"]', "소스")
            page.fill('[data-opt-row] [name="opt-price"]', "500")
            page.fill('[data-menu-block] [name="menu-discount"]', "1000")
            page.wait_for_timeout(120)
            chk.ok("T8 하단 합계 7,500원 표시", "7,500원" in page.inner_text("#expense-total") and page.evaluate("document.querySelector('form[data-form=\"expense\"]').elements.total.value") == "7500", page.inner_text("#expense-total"))
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            saved_exp = wait_until(lambda: page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '컴팩트가게')"), 3)
            chk.ok("T8 옵션 수량 1·품목 할인 저장", saved_exp and saved_exp["total"] == 7500 and saved_exp["menus"][0]["discount"] == 1000
                   and saved_exp["menus"][0]["options"][0]["qty"] == 1 and saved_exp["menus"][0]["options"][0]["unitPrice"] == 500, saved_exp and saved_exp.get("menus"))
            wait_synced(page)
            # 총액만 입력 모드
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(200)
            page.click("#expense-mode-toggle")
            page.wait_for_timeout(150)
            chk.ok("T8 총액만 입력 모드: 총액칸 표시·품목 숨김", page.evaluate("!document.getElementById('expense-total-box').hidden && document.getElementById('expense-items-box').hidden"))
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "총액가게")
            page.fill("#exp-total", "12000")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            saved_total = wait_until(lambda: page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '총액가게')"), 3)
            chk.ok("T8 총액만 입력 저장(12000)", saved_total and saved_total["total"] == 12000 and len(saved_total["menus"]) == 0, saved_total and saved_total.get("total"))
            wait_synced(page)

            # ---------- T9. 설정 탭 아코디언·개발자 문구 제거 ----------
            page.click('.tab[data-tab="settings"]')
            page.wait_for_timeout(200)
            accs = page.evaluate("[...document.querySelectorAll('details.acc')].map(d => ({k: d.dataset.acc, open: d.open, sum: d.querySelector('summary').innerText.replace(/\\n/g,' ')}))")
            keys = [a["k"] for a in accs]
            chk.ok("T9 설정 아코디언 4개(시트·OCR·8719·백업) 모두 기본 접힘", keys == ["conn", "ocr", "bank", "backup"] and all(not a["open"] for a in accs), accs)
            chk.ok("T9 헤더에 상태 한 줄 표시", any("동기화" in a["sum"] or "연결" in a["sum"] for a in accs if a["k"] == "conn") and "키 없음" in next(a["sum"] for a in accs if a["k"] == "ocr") and "웹 수동 입력" in next(a["sum"] for a in accs if a["k"] == "bank"), accs)
            st_html = page.inner_text("#view")
            chk.ok("T9 ?treasurer=1 개발자 안내 문구 제거", "treasurer=1" not in st_html and "기존 모드에서 되돌아오려면" not in st_html)
            chk.ok("T9 전체 메뉴 모드 켜기는 맨 아래 작은 버튼 한 줄", page.evaluate("document.querySelectorAll('.mode-foot [data-action=\"enable-legacy-mode\"]').length") == 1 and "전체 메뉴 모드 켜기" in st_html)
            page.click('details[data-acc="ocr"] > summary')
            page.wait_for_timeout(150)
            chk.ok("T9 아코디언 펼치면 OCR 키 입력칸 표시", page.evaluate("document.querySelector('details[data-acc=\"ocr\"]').open") and page.is_visible("#ocr-key"))
            page.fill("#ocr-key", "AIza-test-key")
            page.evaluate("document.querySelector('form[data-form=\"settings-ocr\"]').requestSubmit()")
            page.wait_for_timeout(250)
            accs2 = page.evaluate("[...document.querySelectorAll('details.acc')].map(d => ({k: d.dataset.acc, open: d.open, sum: d.querySelector('summary').innerText.replace(/\\n/g,' ')}))")
            chk.ok("T9 OCR 키 저장 후 상태 '키 설정됨'·펼침 유지", "키 설정됨" in next(a["sum"] for a in accs2 if a["k"] == "ocr") and next(a["open"] for a in accs2 if a["k"] == "ocr"), accs2)
            chk.ok("T9 설정 저장 후에도 시트/토큰은 그대로", page.evaluate("(() => { const c = window.__bp.config; return !!c.treasurerToken && !!c.appsScriptUrl && c.geminiApiKey === 'AIza-test-key'; })()"))

            # ---------- T10. 원본 2시트 XLSX 백업 ----------
            page.click('details[data-acc="backup"] > summary')
            page.wait_for_timeout(150)
            with page.expect_download(timeout=8000) as dl:
                page.click('[data-action="export-xlsx"]')
            download = dl.value
            fname = download.suggested_filename
            tmp = pathlib.Path("/tmp/bp_v048_download.xlsx")
            download.save_as(str(tmp))
            z = zipfile.ZipFile(tmp)
            names = z.namelist()
            wb = z.read("xl/workbook.xml").decode("utf-8")
            sh1 = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
            chk.ok("T10 XLSX 파일명·2시트(원본 양식)", fname.endswith(".xlsx") and "회비입금내역(전체)" in wb and "사용내역" in wb and "회비배분" not in wb and "xl/worksheets/sheet3.xml" not in names, fname)
            chk.ok("T10 XLSX 시트1 구조(B1 총 누계 액·B3 날짜·멤버 열·SUM 수식)", "총 누계 액" in sh1 and 'r="B3"' in sh1 and 'r="C3"' in sh1 and "SUM(C5:" in sh1 and "김테스트" in sh1, sh1[:120])
            chk.ok("T10 XLSX 시트2 상세·소계(L열 SUM)", "xl/worksheets/sheet2.xml" in names and "SUM(J" in z.read("xl/worksheets/sheet2.xml").decode("utf-8"))

            # ---------- T11. 구버전 백엔드(v0.4.1)에서는 새 저장을 outbox에 보존 ----------
            page.evaluate("window.__bp.store.settings.set({}); localStorage.setItem('bluepocket.outbox.v1', '[]');")
            mock.build_version = "v0.4.1"
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(400)
            chk.ok("T11 구버전 백엔드 감지(meta v0.4.1)", page.evaluate("window.__bp.serverIsLegacy() === true"), page.evaluate("window.__bp.store.state.meta.buildVersion"))
            page.click('.tab[data-tab="members"]')
            page.wait_for_timeout(200)
            page.click('.member-row[data-id="M01"]')
            page.wait_for_timeout(200)
            page.select_option("#mem-exempt-type", "from")
            page.fill("#mem-exempt-from", "2026-12")
            page.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            out1 = wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") >= 1, 3)
            act1 = page.evaluate("window.__bp.readOutbox().map(x => x.action)")
            chk.ok("T11 구버전에서는 면제 저장을 members.v2.save로 outbox 보존", out1 and "members.v2.save" in act1, act1)
            chk.ok("T11 구버전 시트에는 면제 덮어쓰기 전송 안 함", not any(c[1] == "members.save" and c[2].get("id") == "M01" for c in mock.calls_of("members.save")))
            chk.ok("T11 기기에는 면제 기간 유지", page.evaluate("window.__bp.store.memberById('M01').exemptFrom === '2026-12'"))
            # 구버전 새로고침 뒤에도 기기 면제 기간 보존
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(300)
            chk.ok("T11 구버전 응답 뒤에도 기기 면제 기간 보존", page.evaluate("window.__bp.store.memberById('M01').exemptFrom === '2026-12'"))
            # 새 백엔드 배포 후 재전송
            mock.build_version = "v0.4.8"
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(300)
            # v0.4.11: 자동 재시도 없음 → 설정의 미전송 기록에서 수동 전체 재시도
            chk.ok("T11 새 백엔드 배포 후 수동 재시도 전까지 대기 유지", page.evaluate("window.__bp.readOutbox().length") >= 1)
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(200)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            flushed = wait_until(lambda: page.evaluate("(() => { const b = document.querySelector('#outbox-flush-all'); if (!b) return 0; b.click(); return 1; })()"), 2)
            drained = wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 6)
            chk.ok("T11 새 백엔드 배포 후 대기 쓰기 전송 성공", drained and len(mock.calls_of("members.v2.save")) >= 1, page.evaluate("window.__bp.readOutbox()"))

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
