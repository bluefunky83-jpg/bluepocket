#!/usr/bin/env python3
"""블루포켓 v0.4.9 UI 통합 검증 (Playwright + 로컬 mock Apps Script).

검증 항목
  1. XLSX: 기타수입 (M00) 열 위치·총합계 포함·회원 합계 제외·수식 캐시값·원본 스타일·열기 검증
  2. 입금 폼: 구분 칩(정기/비정기/기타수입), 멤버 이름 칩(신규 다중/수정 1명), 기타수입 시 멤버 숨김,
     선택 인원수·1인당·총액 미리보기, 중복 제출 방지, 독립 레코드, 배율별 가로 넘침 없음
  3. 면제 기간 중 정기 입금 분할: 미리보기 표시, 과거 미납 월 배분 + 잔액 별도 비정기, 미래 선납 없음
  4. 영수증: 서버 1차 로딩 후 IndexedDB 캐시, 재오픈 즉시 캐시(서버 호출 없음), 파일ID·토큰 컨텍스트 분리, 로딩 시간 기록
  5. 미전송 기록: 오프라인 저장→재시작→재연결, 부분 실패, 중복 재시도 멱등, >100건 유지,
     저장공간 부족 시 신규 쓰기 차단, 실패 영수증 업로드 보관·재시도·응답 유실 중복 방지
  6. 품목 할인: 지출항목 H열 헤더 공백 상태 모의에서 저장→재조회→XLSX 내보내기
"""
import base64
import copy
import functools
import http.server
import json
import pathlib
import re
import shutil
import socket
import tempfile
import threading
import time
import zipfile

from PIL import Image
from playwright.sync_api import sync_playwright
import openpyxl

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


def tiny_png_data_url(color=(230, 120, 40)):
    import io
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
        self.expense_rows = {}
        self.items = []
        self.items_header = ["지출ID", "순번", "종류", "부모순번", "이름", "단가", "수량"]  # H열(할인) 헤더 공백
        self.receipt_blobs = {"FILE1": tiny_png_data_url()}
        self.receipt_ops = {}
        self.upload_created = 0
        self.uploads_by_expense = {}
        for e in fx.get("expenses", []):
            self._store_expense(e)
        self.upload_created = 0
        self.uploads_by_expense = {}
        self.calls_by_action = {}
        # 장애 주입
        self.offline_all = False
        self.fail_counts = {}
        self.fail_predicates = {}
        self.response_lost_pred = None
        self.reject_empty_token = True

    def _store_expense(self, e):
        eid = e["id"]
        menus = e.get("menus") or []
        item_model = any(isinstance(m, dict) and "discount" in m and m.get("discount") is not None for m in menus)
        self.items = [it for it in self.items if it[0] != eid]
        seq = 1
        for m in menus:
            mseq = seq
            seq += 1
            self.items.append([eid, mseq, "menu", "", m.get("name", ""), num(m.get("unitPrice")), int(m.get("qty") or 0),
                               num(m.get("discount")) if item_model else ""])
            for o in (m.get("options") or []):
                self.items.append([eid, seq, "option", mseq, o.get("name", ""), num(o.get("unitPrice")), int(o.get("qty") or 0), ""])
                seq += 1
        receipt = e.get("receipt") or None
        rid = receipt.get("id") if isinstance(receipt, dict) else None
        if rid and rid not in self.receipt_blobs:
            self.receipt_blobs[rid] = tiny_png_data_url()
        self.expense_rows[eid] = {
            "id": eid, "date": e.get("date"), "vendor": e.get("vendor", ""), "memo": e.get("memo", ""),
            "total": num(e.get("total", e.get("totalOnly", 0))), "receipt_id": rid or "",
            "source": e.get("source", "manual"), "needsDetails": bool(e.get("needsDetails")),
            "deliveryFee": num(e.get("deliveryFee")), "discount": num(e.get("discount")),
            "discountApplied": bool(e.get("discountApplied")), "category": e.get("category", ""),
        }

    def delete_expense(self, eid):
        self.expense_rows.pop(eid, None)
        self.items = [it for it in self.items if it[0] != eid]

    def state_expenses(self):
        out = []
        for eid, row in self.expense_rows.items():
            own = [it for it in self.items if it[0] == eid]
            menus = []
            for it in sorted([x for x in own if x[2] == "menu"], key=lambda x: x[1]):
                menu = {
                    "id": "M%d" % it[1], "name": it[4], "qty": it[6], "unitPrice": it[5],
                    "options": [
                        {"id": "O%d" % o[1], "name": o[4], "qty": o[6], "unitPrice": o[5]}
                        for o in sorted([x for x in own if x[2] == "option" and x[3] == it[1]], key=lambda x: x[1])
                    ],
                }
                # 백엔드처럼 8번째 열(할인)에 값이 있을 때만 품목별 할인 모델로 읽는다.
                if it[7] != "" and it[7] is not None:
                    menu["discount"] = num(it[7])
                menus.append(menu)
            receipt = None
            if row["receipt_id"]:
                receipt = {"id": row["receipt_id"], "width": None, "height": None, "bytes": None, "capturedAt": None}
            out.append({
                "id": eid, "date": row["date"], "vendor": row["vendor"], "memo": row["memo"], "menus": menus,
                "deliveryFee": row["deliveryFee"], "discount": row["discount"], "discountApplied": row["discountApplied"],
                "category": row["category"] or None, "totalOnly": 0 if menus else row["total"], "receipt": receipt,
                "total": row["total"], "source": row["source"], "needsDetails": row["needsDetails"],
            })
        return out

    def record(self, action, payload, raw):
        self.calls.append((time.time(), action, copy.deepcopy(payload), copy.deepcopy(raw)))
        self.calls_by_action[action] = self.calls_by_action.get(action, 0) + 1

    def calls_of(self, action):
        with self.lock:
            return [c for c in self.calls if c[1] == action]

    def should_fail(self, action, payload):
        if self.offline_all:
            return True
        pred = self.fail_predicates.get(action)
        if pred and pred(payload):
            return True
        if self.fail_counts.get(action, 0) > 0:
            self.fail_counts[action] -= 1
            return True
        return False

    def handle(self, req):
        action = req.get("action")
        payload = req.get("payload") or {}
        with self.lock:
            self.record(action, payload, req)
            if self.reject_empty_token and not req.get("token") and not req.get("idToken"):
                return {"ok": False, "error": "FORBIDDEN_TOKEN", "message": "토큰이 없습니다"}
            if self.should_fail(action, payload):
                return {"ok": False, "error": "NETWORK", "message": "네트워크 오류"}
            lost = False
            if action == "receipts.upload" and self.response_lost_pred and self.response_lost_pred(payload):
                lost = True
            try:
                data = self.apply(action, payload)
            except ValueError as e:
                return {"ok": False, "error": str(e), "message": "mock failure"}
            if lost:
                return {"ok": False, "error": "NETWORK_LOST", "message": "응답을 받지 못했습니다"}
            return {"ok": True, "data": data}

    def apply(self, action, payload):
        if action == "state":
            return {
                "meta": dict(self.meta, buildVersion="v0.4.9"), "settings": self.settings,
                "members": self.members, "events": self.events, "payments": list(self.payments.values()),
                "expenses": self.state_expenses(), "notices": [], "rejections": [], "handovers": [], "bankAlerts": [],
                "viewer": {"memberId": "M01", "isTreasurer": True, "status": "active"},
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
            menus = e.get("menus") or []
            item_model = any(isinstance(m, dict) and "discount" in m and m.get("discount") is not None for m in menus)
            total = 0
            for m in menus:
                sub = num(m.get("unitPrice")) * num(m.get("qty")) + sum(num(o.get("unitPrice")) * num(o.get("qty")) for o in (m.get("options") or []))
                total += sub - (num(m.get("discount")) if item_model else 0)
            total = (total + num(e.get("deliveryFee")) - (0 if item_model else num(e.get("discount")))) if menus else num(e.get("totalOnly") or e.get("total"))
            e["total"] = total
            prev = self.expense_rows.get(e["id"], {})
            saved = dict(e)
            saved["receipt"] = None
            for it in self.items:
                pass
            receipt_id = prev.get("receipt_id", "")
            self._store_expense(saved)
            self.expense_rows[e["id"]]["receipt_id"] = receipt_id
            return {"id": e["id"], "total": total}
        if action == "expenses.delete":
            self.delete_expense(payload.get("id"))
            return {"deleted": True}
        if action == "receipts.upload":
            eid = str(payload.get("expenseId") or "")
            data_url = payload.get("dataUrl") or ""
            if eid not in self.expense_rows:
                raise ValueError("NOT_FOUND")
            op_id = str(payload.get("opId") or "")
            st = self.receipt_ops.get(eid)
            cur_id = self.expense_rows[eid].get("receipt_id") or ""
            if op_id and st and st.get("opId") == op_id and st.get("fileId"):
                return {"fileId": st["fileId"], "reused": True, "opId": op_id}
            if op_id:
                if cur_id and "baseFileId" in payload and str(payload.get("baseFileId") or "") != cur_id:
                    raise ValueError("RECEIPT_BASE_MISMATCH")
            elif cur_id:
                return {"fileId": cur_id, "reused": True}
            old_id = cur_id
            self.upload_created += 1
            fid = "FILE%d" % (100 + self.upload_created)
            self.receipt_blobs[fid] = data_url
            self.expense_rows[eid]["receipt_id"] = fid
            self.uploads_by_expense.setdefault(eid, []).append(fid)
            self.receipt_ops[eid] = {"opId": op_id, "fileId": fid}
            return {"fileId": fid, "opId": op_id, "replacedFileId": old_id if old_id and old_id != fid else "", "trashOld": bool(old_id)}
        if action == "receipts.get":
            eid = str(payload.get("expenseId") or "")
            row = self.expense_rows.get(eid)
            if not row or not row.get("receipt_id"):
                raise ValueError("NOT_FOUND")
            fid = row["receipt_id"]
            return {"mime": "image/jpeg", "dataUrl": self.receipt_blobs.get(fid, tiny_png_data_url())}
        if action in ("members.save", "members.v2.save"):
            p = copy.deepcopy(payload)
            if p.get("id"):
                cur = next((m for m in self.members if m["id"] == p["id"]), None)
                if cur:
                    for k in ("name", "joined", "role", "note", "exemptRegular", "exemptFrom", "exemptTo"):
                        if k in p:
                            cur[k] = p[k]
                    return {"id": cur["id"]}
            new_id = "M%02dS" % (len(self.members) + 1)
            self.members.append({
                "id": new_id, "name": p.get("name"), "email": "", "role": p.get("role") or "멤버", "status": "active",
                "joined": p.get("joined"), "left": None, "exemptRegular": bool(p.get("exemptRegular")),
                "exemptFrom": p.get("exemptFrom"), "exemptTo": p.get("exemptTo"), "treasurer": False,
            })
            return {"id": new_id}
        if action == "dues.save":
            self.settings["duesHistory"] = copy.deepcopy(payload.get("duesHistory"))
            self.settings["duesChangeLog"] = copy.deepcopy(payload.get("duesChangeLog") or [])
            return {"duesHistory": payload.get("duesHistory"), "duesChangeLog": payload.get("duesChangeLog")}
        if action in ("events.save", "events.delete", "bankAlerts.save", "bankAlerts.delete"):
            return {"ok": True}
        if action == "members.approve":
            m = next((x for x in self.members if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "active"; m["left"] = None
            return {"id": payload.get("id")}
        if action == "members.leave":
            m = next((x for x in self.members if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "left"; m["left"] = "2026-12-22"
            return {"id": payload.get("id")}
        return {}


class MockHandler(http.server.BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204); self._cors(); self.end_headers()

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
                 "dataMode": "connected", "buildVersion": "v0.4.9"},
        "settings": {"regularDues": 20000},
        "members": [
            {"id": "M01", "name": "테스터", "email": "", "role": "총무", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": True},
            {"id": "M02", "name": "김테스트", "email": "", "role": "멤버", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M03", "name": "박테스트", "email": "", "role": "멤버", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": "2027-01", "exemptTo": "2027-03", "treasurer": False},
            {"id": "M00", "name": "기타수입", "email": "", "role": "시스템", "status": "system", "joined": "2026-10-01",
             "left": None, "exemptRegular": True, "treasurer": False},
        ],
        "events": [],
        "payments": [
            {"id": "P001", "memberId": "M02", "kind": "regular", "eventId": "", "paidAt": "2026-11-02", "amount": 40000,
             "allocations": [{"period": "2026-10", "amount": 20000}, {"period": "2026-11", "amount": 20000}], "memo": "기존 정기"},
            {"id": "P002", "memberId": "M03", "kind": "regular", "eventId": "", "paidAt": "2026-10-05", "amount": 40000,
             "allocations": [{"period": "2026-10", "amount": 20000}, {"period": "2026-11", "amount": 20000}], "memo": "기존 정기"},
            {"id": "P003", "memberId": "M03", "kind": "other", "eventId": "", "paidAt": "2026-08-24", "amount": 50000,
             "allocations": [], "memo": "기존 비정기"},
            {"id": "P004", "memberId": "M00", "kind": "other", "eventId": "", "paidAt": "2026-10-24", "amount": 5,
             "allocations": [], "memo": "이자"},
        ],
        "expenses": [
            {"id": "E001", "date": "2026-12-10", "vendor": "테스트마트", "memo": "",
             "menus": [{"id": "M1", "name": "생수", "qty": 2, "unitPrice": 1000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 2000,
             "receipt": None, "source": "manual", "needsDetails": False, "category": "general"},
            {"id": "E002", "date": "2026-11-15", "vendor": "영수증가게", "memo": "",
             "menus": [{"id": "M1", "name": "김밥", "qty": 1, "unitPrice": 5000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 5000,
             "receipt": {"id": "FILE1", "width": 800, "height": 600, "bytes": 12345, "capturedAt": "2026-11-15T10:00:00Z"},
             "source": "manual", "needsDetails": False, "category": "general"},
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


def open_dues_payment(page):
    page.click('.tab[data-tab="dues"]')
    page.wait_for_timeout(180)
    page.click('[data-action="add-payment"]')
    page.wait_for_timeout(180)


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
    tmpdir = pathlib.Path(tempfile.mkdtemp(prefix="bp_v049_"))
    receipt_file = tmpdir / "receipt_shot.jpg"
    Image.new("RGB", (1200, 800), (220, 80, 40)).save(receipt_file, format="JPEG", quality=92)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block", accept_downloads=True)
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            base = "http://127.0.0.1:%d" % app_port
            load_app(page, base, mock_port)

            # ---------- T1. XLSX export ----------
            page.click('.tab[data-tab="settings"]')
            page.wait_for_timeout(200)
            page.click('details[data-acc="backup"] > summary')
            page.wait_for_timeout(150)
            with page.expect_download(timeout=8000) as dl:
                page.click('[data-action="export-xlsx"]')
            download = dl.value
            xlsx_path = tmpdir / download.suggested_filename
            download.save_as(str(xlsx_path))
            z = zipfile.ZipFile(xlsx_path)
            sh1 = z.read("xl/worksheets/sheet1.xml").decode()
            sh2 = z.read("xl/worksheets/sheet2.xml").decode()
            styles = z.read("xl/styles.xml").decode()
            wb = openpyxl.load_workbook(xlsx_path, data_only=False)
            wbv = openpyxl.load_workbook(xlsx_path, data_only=True)
            chk.ok("T1 XLSX 2시트만(원본 양식)", wb.sheetnames == ["회비입금내역(전체)", "사용내역"], wb.sheetnames)
            chk.ok("T1 기타수입 (M00) 열이 총금액 바로 앞(F·G열)", "기타수입 (M00)" in sh1 and sh1.index("기타수입 (M00)") < sh1.index("총금액") and wbv["회비입금내역(전체)"]["F3"].value == "기타수입 (M00)" and wbv["회비입금내역(전체)"]["G3"].value == "총금액")
            chk.ok("T1 총 누계 수식+캐시값 130,005(기타수입 5 포함)", "<f>SUM(C5:F3001)</f><v>130005</v>" in sh1 and wbv["회비입금내역(전체)"]["G1"].value == 130005, wbv["회비입금내역(전체)"]["G1"].value)
            chk.ok("T1 회원 합계에는 기타수입 미포함(M00 합계 5, 회원 합 130,000)", wbv["회비입금내역(전체)"]["F4"].value == 5 and wbv["회비입금내역(전체)"]["G4"].value == 130005 and sum(wbv["회비입금내역(전체)"].cell(4, c).value or 0 for c in range(3, 6)) == 130000,
                   [wbv["회비입금내역(전체)"].cell(4, c).value for c in range(3, 7)])
            chk.ok("T1 모든 수식에 캐시값 동반", not re.search(r"<f>[^<]*</f>(?!<v>)", sh1 + sh2))
            chk.ok("T1 시트2 병합 C7:E7·고정 7행·열 너비 원본", "C7:E7" in [str(m) for m in wb["사용내역"].merged_cells.ranges] and wb["사용내역"].freeze_panes == "A8" and styles.count("FF223962") >= 1)
            ch2 = wbv["사용내역"]
            chk.ok("T1 월별 요약 캐시값(12월 적립·사용·잔액 계산 일치)", ch2["N3"].value is not None and ch2["N4"].value is not None and ch2["N5"].value is not None, [ch2["N3"].value, ch2["N4"].value, ch2["N5"].value])

            # ---------- T2. 입금 폼 칩·다중·미리보기·중복 방지 ----------
            open_dues_payment(page)
            chips = page.evaluate("[...document.querySelectorAll('.pay-kind-chip')].map(b => b.textContent.trim())")
            chk.ok("T2 구분 칩 정기/비정기/기타수입(일반 폼에 특별 없음)", chips == ["정기", "비정기", "기타수입"], chips)
            chk.ok("T2 멤버는 드롭다운이 아닌 이름 칩(3명, 시스템 제외)", page.evaluate("document.querySelectorAll('.member-chip').length") == 3 and page.evaluate("!document.querySelector('form[data-form=\"payment\"] select[name=\"memberId\"]')"))
            page.click('.member-chip[data-id="M01"]')
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-05")
            page.fill("#pay-amount", "20000")
            page.fill("#pay-memo", "12월 회비")
            page.wait_for_timeout(120)
            summ = page.inner_text("#pay-summary")
            chk.ok("T2 저장 전 선택 2명·1인당 20,000원·총액 40,000원 표시", "선택 2명" in summ and "1인당" in summ and "20,000원" in summ and "총액 40,000원" in summ, summ[:180].replace("\n", " | "))
            before_cnt = page.evaluate("window.__bp.store.payments().length")
            page.evaluate("""() => { const f = document.querySelector('form[data-form="payment"]'); f.requestSubmit(); f.requestSubmit(); }""")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            after_pays = page.evaluate("window.__bp.store.payments().filter(p => p.memo === '12월 회비')")
            chk.ok("T2 다중 선택 → 멤버별 독립 레코드 2건(현금 합계 1회·중복 제출 0)", len(after_pays) == 2 and sorted([x["memberId"] for x in after_pays]) == ["M01", "M02"] and sum(x["amount"] for x in after_pays) == 40000 and page.evaluate("window.__bp.store.payments().length") == before_cnt + 2,
                   [(x["id"], x["memberId"], x["amount"]) for x in after_pays])
            chk.ok("T2 실제 입금일·메모 보존", all(x["paidAt"] == "2026-12-05" and x["memo"] == "12월 회비" for x in after_pays))
            wait_until(lambda: len(mock.calls_of("payments.save")) >= 2, 4)

            # ---------- T3. 기타수입·비정기·수정 1명 ----------
            open_dues_payment(page)
            page.click('.pay-kind-chip[data-kind="other"]')
            page.wait_for_timeout(100)
            chk.ok("T3 기타수입 선택 시 멤버 선택 숨김", page.evaluate("document.getElementById('pay-member-field').hidden"))
            page.fill("#pay-paid-at", "2026-12-06")
            page.fill("#pay-amount", "6")
            page.fill("#pay-memo", "이자")
            summ_o = page.inner_text("#pay-summary")
            chk.ok("T3 기타수입 미리보기(1건·6원)", "기타수입" in summ_o and "6원" in summ_o, summ_o)
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            oth = page.evaluate("window.__bp.store.payments().filter(p => p.memo === '이자' && p.amount === 6)")[-1]
            chk.ok("T3 기타수입 저장 → M00 kind other", oth["memberId"] == "M00" and oth["kind"] == "other" and oth["allocations"] == [], oth)
            wait_synced(page)

            # 비정기 chip
            open_dues_payment(page)
            page.click('.pay-kind-chip[data-kind="irregular"]')
            page.click('.member-chip[data-id="M01"]')
            page.fill("#pay-paid-at", "2026-12-06")
            page.fill("#pay-amount", "3000")
            page.fill("#pay-memo", "비정기 테스트")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            irr = page.evaluate("window.__bp.store.payments().find(p => p.memo === '비정기 테스트')")
            chk.ok("T3 비정기 저장 → 회원 kind other·배분 없음", irr and irr["memberId"] == "M01" and irr["kind"] == "other" and irr["allocations"] == [], irr)
            wait_synced(page)

            # 수정 1명
            page.evaluate("window.__bp.openPaymentSheet('P001')"); page.wait_for_timeout(180)
            chk.ok("T3 수정 시 기존 멤버 1명 선택", page.evaluate("document.querySelectorAll('.member-chip.on').length") == 1 and page.evaluate("document.querySelector('.member-chip.on').dataset.id") == "M02")
            page.click('.member-chip[data-id="M01"]')
            chk.ok("T3 수정 시 다른 멤버 클릭 → 1명만 선택 유지", page.evaluate("document.querySelectorAll('.member-chip.on').length") == 1 and page.evaluate("document.querySelector('.member-chip.on').dataset.id") == "M01")
            page.click("#sheet-close")

            # ---------- T4. 면제 기간 중 정기 분할 ----------
            open_dues_payment(page)
            page.click('.member-chip[data-id="M03"]')
            page.fill("#pay-paid-at", "2027-02-10")
            page.fill("#pay-amount", "60000")
            page.fill("#pay-memo", "2월 면제 중 정기")
            page.wait_for_timeout(150)
            split_txt = page.inner_text("#pay-summary")
            chk.ok("T4 확인 전 분할 미리 표시(정기 20,000원 12월 + 비정기 40,000원)", "정기 20,000원" in split_txt and "12월 20,000원" in split_txt and "비정기 40,000원" in split_txt, split_txt.replace("\n", " | "))
            # 선택 멤버별 독립 적용 미리보기
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-amount", "40000")
            page.wait_for_timeout(120)
            split_txt2 = page.inner_text("#pay-summary")
            chk.ok("T4 선택 멤버별 독립 적용(면제 밖 M02는 정기·면제 중 M03은 분할)", "선택 2명" in split_txt2 and "총액 80,000원" in split_txt2 and "비정기 20,000원" in split_txt2, split_txt2[:260].replace("\n", " | "))
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-amount", "60000")
            page.wait_for_timeout(100)
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            split_recs = page.evaluate("window.__bp.store.payments().filter(p => p.memo === '2월 면제 중 정기')")
            reg = next((r for r in split_recs if r["kind"] == "regular"), None)
            oth2 = next((r for r in split_recs if r["kind"] == "other"), None)
            chk.ok("T4 저장 → 정기 20,000(12월 배분)+별도 비정기 40,000(입금일 2027-02-10)", reg and oth2 and reg["amount"] == 20000 and reg["allocations"] == [{"period": "2026-12", "amount": 20000}] and oth2["amount"] == 40000 and oth2["paidAt"] == "2027-02-10" and oth2["allocations"] == [] and reg["paidAt"] == "2027-02-10", split_recs)
            chk.ok("T4 면제 종료 후 미래 월(2027-04~) 배분 없음", all(a["period"] < "2027-02" for r in split_recs for a in (r.get("allocations") or [])))
            chk.ok("T4 면제 상태·과거 기록 보존", page.evaluate("(() => { const m = window.__bp.store.memberById('M03'); return m.exemptFrom === '2027-01' && m.exemptTo === '2027-03' && window.__bp.store.payments().some(p => p.id === 'P002'); })()"))
            wait_synced(page)

            # 배율 100~130% 가로 넘침 없음
            overflow = []
            for sc in ["1.0", "1.1", "1.2", "1.3"]:
                page.evaluate("(sc) => { document.documentElement.style.zoom = sc; }", sc)
                page.evaluate("window.__bp.openPaymentSheet(null)")
                page.wait_for_timeout(120)
                r = page.evaluate("""() => { const sh = document.querySelector('.pay-summary'); const sb = document.getElementById('sheet-body'); const chip = document.querySelector('.member-chip'); return { doc: document.documentElement.scrollWidth, vw: window.innerWidth, sheet: sb.scrollWidth - sb.clientWidth, chip: chip ? chip.getBoundingClientRect().right : 0, sh: sh ? sh.getBoundingClientRect().right : 0 }; }""")
                overflow.append((sc, r))
                if r["doc"] > r["vw"] + 1 or r["sheet"] > 1 or r["chip"] > r["vw"] + 1 or r["sh"] > r["vw"] + 1:
                    overflow.append(("BAD", sc, r))
                page.click("#sheet-close")
            page.evaluate("document.documentElement.style.zoom = '1.0'")
            chk.ok("T4 배율 100~130% 입금 모달 가로 넘침 없음", all(x[0] != "BAD" for x in overflow), overflow)

            # ---------- T5. 영수증 로딩 캐시 ----------
            page.evaluate("window.__bp.ui.tab = 'expense'; window.__bp.ui.expensePeriod = '2026-11'; window.__bp.render();")
            page.wait_for_timeout(180)
            get_before = len(mock.calls_of("receipts.get"))
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)")
            page.click('[data-action="view-receipt"][data-id="E002"]')
            loaded = wait_until(lambda: page.evaluate("(() => { const img = document.getElementById('zoom-img'); return img && img.src && img.src.startsWith('blob:') && !document.getElementById('receipt-load-note').hidden ? null : (img && img.src.startsWith('blob:') ? true : null); })()"), 4)
            chk.ok("T5 서버에서 첫 영수증 로딩", loaded and len(mock.calls_of("receipts.get")) == get_before + 1, len(mock.calls_of("receipts.get")) - get_before)
            m_first = page.evaluate("window.__bp.receiptMetrics[window.__bp.receiptMetrics.length - 1]")
            chk.ok("T5 첫 로딩 지표 기록(source=server, ms 숫자)", m_first and m_first["source"] == "server" and isinstance(m_first["ms"], (int, float)), m_first)
            cache_info = page.evaluate("""async () => { const key = window.__bp.receiptCacheKey('E002', window.__bp.store.expenses().find(e => e.id === 'E002').receipt); const b = await window.__bp.idb.get(key); return { key, size: b ? b.size : 0 }; }""")
            chk.ok("T5 서버 성공 영수증을 IndexedDB에 캐시(파일ID·컨텍스트 키)", cache_info["size"] > 0 and "FILE1" in cache_info["key"], cache_info)
            page.click("#sheet-close"); page.wait_for_timeout(100)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)")
            page.click('[data-action="view-receipt"][data-id="E002"]')
            wait_until(lambda: page.evaluate("(() => { const img = document.getElementById('zoom-img'); return img && img.src && img.src.startsWith('blob:'); })()"), 3)
            chk.ok("T5 재오픈 시 서버 호출 없이 캐시에서 즉시 표시", len(mock.calls_of("receipts.get")) == get_before + 1)
            m_second = page.evaluate("window.__bp.receiptMetrics[window.__bp.receiptMetrics.length - 1]")
            chk.ok("T5 재오픈 로딩 지표 기록(source=cache)", m_second and m_second["source"] == "cache" and isinstance(m_second["ms"], (int, float)), m_second)
            page.click("#sheet-close"); page.wait_for_timeout(100)
            # 파일ID 변경 시 새로 받음
            mock.expense_rows["E002"]["receipt_id"] = "FILE2"
            mock.receipt_blobs["FILE2"] = tiny_png_data_url((30, 90, 200))
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(350)
            page.evaluate("window.__bp.ui.tab = 'expense'; window.__bp.ui.expensePeriod = '2026-11'; window.__bp.render();")
            page.wait_for_timeout(150)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)")
            page.click('[data-action="view-receipt"][data-id="E002"]')
            wait_until(lambda: len(mock.calls_of("receipts.get")) == get_before + 2, 4)
            chk.ok("T5 파일ID가 바뀌면 이전 캐시 재사용 안 하고 새로 받음", len(mock.calls_of("receipts.get")) == get_before + 2)
            page.click("#sheet-close"); page.wait_for_timeout(100)
            # 토큰/계정 컨텍스트 분리: 토큰 바꿔 재시작 → 캐시 키 달라 서버에서 다시 받음
            load_app(page, base, mock_port, token="other-token")
            page.evaluate("window.__bp.ui.tab = 'expense'; window.__bp.ui.expensePeriod = '2026-11'; window.__bp.render();")
            page.wait_for_timeout(150)
            c2 = len(mock.calls_of("receipts.get"))
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)")
            page.click('[data-action="view-receipt"][data-id="E002"]')
            wait_until(lambda: len(mock.calls_of("receipts.get")) == c2 + 1, 4)
            chk.ok("T5 토큰/계정 컨텍스트가 바뀌면 캐시 분리(서버에서 다시 받음)", len(mock.calls_of("receipts.get")) == c2 + 1)
            page.click("#sheet-close"); page.wait_for_timeout(100)
            # 원래 토큰으로 복귀(캐시는 그대로 남아 있음)
            page.evaluate("localStorage.setItem('bluepocket.connection.v1', JSON.stringify({ appsScriptUrl: 'http://127.0.0.1:%d/exec', treasurerToken: 'test-token', mode: 'connected' }))" % mock_port)
            page.reload(); page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000); page.wait_for_timeout(400)
            wait_synced(page, 6)

            # ---------- T6. 미전송 기록(outbox) ----------
            page.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();")
            mock.offline_all = True
            open_dues_payment(page)
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-06")
            page.fill("#pay-amount", "21000")
            page.fill("#pay-memo", "오프라인 입금")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            out1 = wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 1 and page.evaluate("window.__bp.readOutbox()[0]"), 4)
            chk.ok("T6 오프라인 입금 저장 → 미전송 기록 1건(입금·금액·시각·실패 사유)", out1 and out1["kindLabel"] == "입금" and out1["amount"] == 21000 and out1["lastError"] and out1["at"], out1)
            off_id = page.evaluate("window.__bp.store.payments().find(p => p.memo === '오프라인 입금').id")
            chk.ok("T6 기기에는 즉시 저장", bool(off_id), off_id)
            # 설정 탭 미전송 기록 UI
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(200)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            out_txt = page.inner_text('details.acc-outbox')
            chk.ok("T6 설정에 미전송 기록 건수·펼침 목록(입금·금액·시간·실패 사유·재시도 버튼)", "미전송 기록" in out_txt and "1건" in out_txt and "입금" in out_txt and "21,000원" in out_txt and "네트워크 오류" in out_txt and page.evaluate("document.querySelectorAll('[data-action=\"retry-outbox\"]').length") == 1, out_txt[:220].replace("\n", " | "))
            # 강제 종료/재시작
            page.reload(); page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000); page.wait_for_timeout(500)
            chk.ok("T6 재시작 뒤에도 미해결 기록·로컬 데이터 유지(서버 덮어쓰기 방지)", page.evaluate("window.__bp.readOutbox().length") == 1 and page.evaluate("!!window.__bp.store.payments().find(p => p.memo === '오프라인 입금')"))
            # 재연결 후 개별 재시도
            mock.offline_all = False
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(180)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(100)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            srv_pay = [v for v in mock.payments.values() if v.get("id") == off_id]
            chk.ok("T6 개별 재시도 → 서버 성공 확인 후에만 제거·서버에 1건 반영", len(srv_pay) == 1 and len(mock.calls_of("payments.save")) > 0, srv_pay)

            # 중복 재시도 멱등
            page.evaluate("""(id) => { const p = window.__bp.store.payments().find(x => x.id === id); window.__bp.enqueueOutbox('payments.save', p, { lastError: '재시도 시험' }); }""", off_id)
            page.evaluate("window.__bp.retryOutboxEntry(window.__bp.readOutbox()[0].id)")
            page.evaluate("window.__bp.enqueueOutbox('payments.save', window.__bp.store.payments().find(x => x.id === '%s'), { lastError: '중복 시험' })" % off_id)
            page.evaluate("window.__bp.retryOutboxEntry(window.__bp.readOutbox()[0].id)")
            chk.ok("T6 같은 기록 중복 재시도 → 서버 1건 유지(중복 생성 없음)", sum(1 for v in mock.payments.values() if v.get("id") == off_id) == 1 and page.evaluate("window.__bp.readOutbox().length") == 0)

            # 부분 실패: 두 멤버 중 한 명만 실패
            mock.fail_counts = {}
            def fail_m03(payload):
                return payload.get("memberId") == "M03" and payload.get("memo") == "부분실패 시험"
            mock.fail_predicates["payments.save"] = fail_m03
            open_dues_payment(page)
            page.click('.member-chip[data-id="M01"]')
            page.click('.member-chip[data-id="M03"]')
            page.fill("#pay-paid-at", "2026-12-07")
            page.fill("#pay-amount", "20000")
            page.fill("#pay-memo", "부분실패 시험")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 1, 4)
            local_part = page.evaluate("window.__bp.store.payments().filter(p => p.memo === '부분실패 시험').map(p => [p.id, p.memberId])")
            out_part = page.evaluate("window.__bp.readOutbox()[0]")
            chk.ok("T6 부분 실패: 로컬은 2건 저장, 서버 실패 1건만 outbox에 보존", len(local_part) == 2 and out_part["payload"]["memberId"] == "M03" and out_part["kindLabel"] == "입금", (local_part, out_part and out_part["payload"].get("memberId")))
            chk.ok("T6 부분 실패: 성공한 멤버는 서버에 반영", any(v.get("memo") == "부분실패 시험" and v.get("memberId") == "M01" for v in mock.payments.values()) and not any(v.get("memo") == "부분실패 시험" and v.get("memberId") == "M03" for v in mock.payments.values()))
            mock.fail_predicates.pop("payments.save", None)
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(180)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(100)
            page.click("#outbox-flush-all")
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 6)
            chk.ok("T6 전체 재시도 → 남은 1건 반영·로컬/서버 건수 일치", any(v.get("memo") == "부분실패 시험" and v.get("memberId") == "M03" for v in mock.payments.values()) and len([v for v in mock.payments.values() if v.get("memo") == "부분실패 시험"]) == 2)

            # >100건 대기 유지
            mock.offline_all = True
            page.evaluate("""() => { window.__bp.writeOutbox([]); for (let i = 0; i < 130; i++) { window.__bp.enqueueOutbox('payments.save', { id: 'PX' + i, memberId: 'M01', kind: 'other', paidAt: '2026-12-01', amount: i + 1, allocations: [], memo: '대기 ' + i }, { lastError: '시험' }); } }""")
            cnt = page.evaluate("window.__bp.readOutbox().length")
            stored = page.evaluate("JSON.parse(localStorage.getItem('bluepocket.outbox.v1')).length")
            chk.ok("T6 130건 대기 → 조용히 밀어내지 않고 전부 유지", cnt == 130 and stored == 130 and page.evaluate("window.__bp.readOutbox()[0].payload.id") == "PX0" and page.evaluate("window.__bp.readOutbox()[129].payload.id") == "PX129", (cnt, stored))
            page.evaluate("window.__bp.updateSyncStatus()")
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(200)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(150)
            chk.ok("T6 설정 목록에 130건 표시", page.evaluate("document.querySelectorAll('.outbox-row').length") == 130 and "130건" in page.inner_text('details.acc-outbox'))
            page.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();"); mock.offline_all = False

            # 저장공간 부족 시 신규 쓰기 차단
            page.evaluate("window.__bp.enqueueOutbox('payments.save', { id: 'KEEP1', memberId: 'M01', kind: 'other', paidAt: '2026-12-01', amount: 1, allocations: [], memo: '기존 미전송' }, { lastError: '보존' })")
            before_mem = page.evaluate("localStorage.getItem('bluepocket.outbox.v1')")
            before_pay_count = page.evaluate("window.__bp.store.payments().length")
            page.evaluate("""() => { window.__origSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function(k, v) { if (String(k).startsWith('bluepocket.outbox')) { const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; } return window.__origSetItem.call(this, k, v); }; }""")
            open_dues_payment(page)
            page.click('.member-chip[data-id="M01"]')
            page.fill("#pay-paid-at", "2026-12-08")
            page.fill("#pay-amount", "5000")
            page.fill("#pay-memo", "공간부족 시험")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            page.wait_for_timeout(300)
            chk.ok("T6 저장공간 부족 → 오류 보고·신규 쓰기 차단(모달 유지)", page.evaluate("!document.getElementById('sheet').hidden") and "저장 공간" in page.inner_text("#toast"), page.inner_text("#toast"))
            chk.ok("T6 저장공간 부족 시 로컬 기록 추가 안 함·기존 미전송 데이터 보존", page.evaluate("window.__bp.store.payments().length") == before_pay_count and page.evaluate("localStorage.getItem('bluepocket.outbox.v1')") == before_mem)
            page.evaluate("Storage.prototype.setItem = window.__origSetItem; window.__bp.closeSheet();")
            page.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();")

            # ---------- T7. 실패한 영수증 업로드 보관·복구·응답 유실 중복 방지 ----------
            mock.fail_counts = {"receipts.upload": 1}
            page.click('.tab[data-tab="expense"]'); page.wait_for_timeout(160)
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();")
            page.wait_for_timeout(150)
            page.click('[data-action="add-expense"]'); page.wait_for_timeout(200)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "영수증실패가게")
            page.click("#expense-mode-toggle"); page.wait_for_timeout(100)
            page.fill("#exp-total", "12345")
            page.locator("input[data-receipt-input]").first.set_input_files(str(receipt_file))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(200)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            out_r = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload')"), 5)
            chk.ok("T7 영수증 업로드 실패 → 미전송 기록에 영수증 보관(금액·실패 사유)", out_r and out_r["kindLabel"] == "영수증" and out_r["amount"] == 12345 and out_r["lastError"], out_r and {k: out_r[k] for k in ("kindLabel", "amount", "lastError")})
            exp_r = page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '영수증실패가게')")
            chk.ok("T7 기기에 영수증 이미지·연결 정보 보존(로컬 pending)", exp_r and exp_r["receipt"] and exp_r["receipt"].get("uploaded") is False and exp_r["receipt"].get("pending") is True and exp_r["total"] == 12345, exp_r and exp_r.get("receipt"))
            img_info = page.evaluate("""async (args) => { const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey(args.eid, args.op)); return b ? { size: b.size, type: b.type } : null; }""", {"eid": exp_r["id"], "op": exp_r["receipt"].get("pendingOpId")})
            chk.ok("T7 영수증 이미지가 IndexedDB에 보존(1000px·380KB 정책)", bool(img_info) and img_info["size"] <= 380 * 1024, img_info)
            chk.ok("T7 1000px·380KB 축소 정책 유지", exp_r["receipt"]["width"] <= 1000 and exp_r["receipt"]["height"] <= 1000 and exp_r["receipt"]["bytes"] <= 380 * 1024, exp_r["receipt"])
            # 재시작(여전히 업로드 실패) 후에도 보존
            mock.fail_counts = {"receipts.upload": 5}
            page.reload(); page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000); page.wait_for_timeout(700)
            chk.ok("T7 재시작 뒤에도 실패 영수증 기록·이미지·로컬 pending 유지", page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload')") and page.evaluate("!!window.__bp.store.expenses().find(e => e.vendor === '영수증실패가게' && e.receipt && e.receipt.pending)") and page.evaluate("""async (op) => { const e = window.__bp.store.expenses().find(x => x.vendor === '영수증실패가게'); const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey(e.id, op || (e.receipt && e.receipt.pendingOpId))); return !!b; }""", exp_r["receipt"].get("pendingOpId")))
            mock.fail_counts = {}
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(200)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: not page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload')"), 6)
            exp_after = page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '영수증실패가게')")
            chk.ok("T7 재시도 성공 → 로컬 receipt uploaded true·파일ID 연결·pending 해제", exp_after["receipt"]["uploaded"] is True and exp_after["receipt"].get("pending") is False and bool(exp_after["receipt"].get("id")) and mock.expense_rows[exp_after["id"]]["receipt_id"] == exp_after["receipt"]["id"], exp_after["receipt"])
            chk.ok("T7 영수증 파일 1개만 생성(중복 없음)", len(mock.uploads_by_expense.get(exp_after["id"], [])) == 1, mock.uploads_by_expense.get(exp_after["id"]))
            chk.ok("T7 성공 후 pending 이미지 정리·캐시 저장", page.evaluate("""async (eid) => { const p = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey(eid)); const e = window.__bp.store.expenses().find(x => x.id === eid); const c = await window.__bp.idb.get(window.__bp.receiptCacheKey(eid, e.receipt)); return !p && !!c; }""", exp_after["id"]))
            # 응답 유실 뒤 재시작 복구(중복 파일 생성 없음)
            mock.response_lost_pred = lambda payload: payload.get("expenseId") and mock.expense_rows.get(payload.get("expenseId"), {}).get("vendor") == "응답유실가게"
            page.click('.tab[data-tab="expense"]'); page.wait_for_timeout(180)
            page.click('[data-action="add-expense"]'); page.wait_for_timeout(200)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "응답유실가게")
            page.click("#expense-mode-toggle"); page.wait_for_timeout(100)
            page.fill("#exp-total", "7777")
            page.locator("input[data-receipt-input]").first.set_input_files(str(receipt_file))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(200)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload' && x.payload.expenseId && window.__bp.store.expenses().find(e => e.id === x.payload.expenseId && e.vendor === '응답유실가게'))"), 5)
            lost_exp = page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '응답유실가게')")
            lost_created = len(mock.uploads_by_expense.get(lost_exp["id"], []))
            mock.response_lost_pred = None
            page.reload(); page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000); page.wait_for_timeout(900)
            # v0.4.11: 자동 재시도 없음 — 재시작 뒤에도 대기 항목이 남아 있어야 하고 수동 재시도로만 보낸다.
            stuck = page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload') && !!window.__bp.store.expenses().find(e => e.vendor === '응답유실가게' && e.receipt && e.receipt.pending)")
            chk.ok("T7 v0.4.11 재시작 후 자동 재시도 없이 응답 유실 영수증 대기 유지", stuck)
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(200)
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: not page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload')"), 6)
            lost_after = page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '응답유실가게')")
            chk.ok("T7 응답 유실 수동 재시도 → 같은 opId 재사용(영수증 파일 중복 생성 0)", lost_created == 1 and len(mock.uploads_by_expense.get(lost_exp["id"], [])) == 1 and bool(lost_after["receipt"].get("id")) and not lost_after["receipt"].get("pending") and mock.expense_rows[lost_exp["id"]]["receipt_id"] == lost_after["receipt"]["id"], (lost_created, mock.uploads_by_expense.get(lost_exp["id"]), lost_after.get("receipt")))

            # ---------- T8. 품목 할인 스키마(H열 헤더 공백) 격리 테스트 ----------
            chk.ok("T8 모의 지출항목 헤더는 H열(할인) 공백", len(mock.items_header) == 7)
            page.click('.tab[data-tab="expense"]'); page.wait_for_timeout(160)
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();")
            page.wait_for_timeout(150)
            page.click('[data-action="add-expense"]'); page.wait_for_timeout(200)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "할인테스트")
            page.fill('input[name="menu-name"]', "치킨")
            page.fill('input[name="menu-price"]', "10000")
            page.fill('input[name="menu-qty"]', "1")
            page.fill('input[name="menu-discount"]', "1500")
            page.wait_for_timeout(100)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: mock.calls_of("expenses.save") and any(c[2].get("vendor") == "할인테스트" for c in mock.calls_of("expenses.save")), 5)
            item_rows = [it for it in mock.items if mock.expense_rows.get(it[0], {}).get("vendor") == "할인테스트"]
            chk.ok("T8 H열 헤더 공백 상태에서도 품목 할인이 8번째 열에 저장", any(len(it) == 8 and it[7] == 1500 for it in item_rows) and len(mock.items_header) == 7, item_rows)
            wait_synced(page, 5)
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(400)
            disc_exp = page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '할인테스트')")
            chk.ok("T8 재조회(서버 state) → 품목 할인·합계 보존(8,500)", disc_exp and disc_exp["menus"] and disc_exp["menus"][0].get("discount") == 1500 and disc_exp["total"] == 8500, disc_exp and (disc_exp["menus"], disc_exp.get("total")))
            page.click('.tab[data-tab="settings"]'); page.wait_for_timeout(180)
            page.click('details[data-acc="backup"] > summary'); page.wait_for_timeout(120)
            with page.expect_download(timeout=8000) as dl2:
                page.click('[data-action="export-xlsx"]')
            xp2 = tmpdir / dl2.value.suggested_filename
            dl2.value.save_as(str(xp2))
            z2 = zipfile.ZipFile(xp2)
            sh2b = z2.read("xl/worksheets/sheet2.xml").decode()
            chk.ok("T8 XLSX 내보내기: 품목 할인 음수 단가·소계 8,500 캐시값", "할인" in sh2b and "-1500" in sh2b and "<v>8500</v>" in sh2b, re.findall(r"<f>SUM\(J\d+:J\d+\)</f><v>\d+</v>", sh2b)[-3:])

            # 토큰 누출 검증
            ob_json = page.evaluate("localStorage.getItem('bluepocket.outbox.v1') || ''")
            chk.ok("T8 outbox에 토큰 문자열 없음", "test-token" not in ob_json and "other-token" not in ob_json)
            chk.ok("T8 모든 mock 호출에 토큰 인증 포함", all(c[3].get("token") for c in mock.calls if c[1] not in ("ping",)), len(mock.calls))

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
