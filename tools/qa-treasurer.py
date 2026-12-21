#!/usr/bin/env python3
"""
블루포켓 v0.4.0 총무 전용 로컬 브라우저 QA.
  LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-treasurer.py
- 기본 화면: 로그인 없이 4탭 진입, 360/390/768/1280 폭 × 배율 100~130 가로 넘침
- 8719 알림 수동 붙여넣기: 입금 매칭·미확인 입금·멤버 연결·출금→지출·중복·타통장 무시
- 연결 모드(mock GAS): 시트 pull, 내부 이름 매칭 입금, 네이티브 알림 브리지, Gemini OCR, 영수증 업로드
- 백업: JSON·CSV ZIP 내려받기와 내용 검증
- 기존 전체 메뉴(?legacy=1)와 총무 전용 복귀(?treasurer=1)
결과: tools/.out/qa-treasurer/report.json
"""
import functools
import http.server
import json
import pathlib
import re
import socket
import threading
import zipfile

from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "tools" / ".out" / "qa-treasurer"
OUT.mkdir(parents=True, exist_ok=True)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def make_receipt(path):
    img = Image.new("RGB", (1100, 1500), (250, 249, 244))
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 1100, 130], fill=(232, 238, 248))
    d.text((50, 50), "SAMPLE RECEIPT 2026-12-20", fill=(20, 30, 50))
    for i in range(12):
        d.text((50, 200 + i * 70), f"item {i + 1} ........................ {1000 + i * 500}", fill=(40, 40, 40))
    d.rectangle([30, 30, 1070, 1470], outline=(120, 120, 120), width=4)
    img.save(path, quality=92)


def server_state():
    return {
        "meta": {
            "band": "테스트밴드", "year": 2026, "schemaVersion": 2, "version": "1",
            "storage": {"sheetId": "TEST-SHEET", "receiptFolderId": "TEST-FOLDER", "ownerEmail": "test@example.com"},
            "dataMode": "connected", "buildVersion": "v0.4.1",
        },
        "settings": {"regularDues": 20000, "account": {"bank": "", "number": "", "holder": ""}},
        "members": [
            {"id": "M01", "name": "김가상", "email": "", "role": "보컬", "status": "active", "joined": "2026-08-01", "left": None, "exemptRegular": False, "treasurer": True},
            {"id": "M02", "name": "박가상", "email": "", "role": "드럼", "status": "active", "joined": "2026-08-01", "left": None, "exemptRegular": False, "treasurer": False},
            {"id": "M03", "name": "이가상", "email": "", "role": "건반", "status": "active", "joined": "2026-08-01", "left": None, "exemptRegular": False, "treasurer": False},
            {"id": "M00", "name": "기타수입", "email": "", "role": "시스템", "status": "system", "joined": "2026-08-01", "left": None, "exemptRegular": True, "treasurer": False},
        ],
        "events": [],
        "payments": [
            {"id": "P001", "memberId": "M01", "kind": "regular", "paidAt": "2026-08-24", "amount": 20000, "allocations": [{"period": "2026-08", "amount": 20000}], "memo": "테스트 이관"},
            {"id": "P002", "memberId": "M02", "kind": "regular", "paidAt": "2026-10-06", "amount": 20000, "allocations": [{"period": "2026-08", "amount": 20000}], "memo": "테스트 이관"},
        ],
        "expenses": [
            {"id": "E001", "date": "2026-11-04", "vendor": "가상치킨", "memo": "테스트 이관", "menus": [{"id": "M1", "name": "후라이드", "qty": 1, "unitPrice": 22000, "options": []}], "deliveryFee": 0, "discount": 0, "receipt": None, "source": "excel-import", "needsDetails": False},
        ],
        "notices": [], "rejections": [], "handovers": [], "bankAlerts": [],
        "viewer": {"memberId": "M01", "isTreasurer": True, "status": "활동"},
    }


def main():
    from playwright.sync_api import sync_playwright

    receipt = OUT / "receipt-test.jpg"
    make_receipt(receipt)

    port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.log_message = lambda *a, **k: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}"
    report = {"checks": [], "shots": [], "console": [], "page_errors": [], "requests": []}

    def ok(name, cond, detail=""):
        report["checks"].append({"name": name, "ok": bool(cond), "detail": str(detail)})

    def attach(page):
        page.on("console", lambda m: report["console"].append(f"{m.type}: {m.text}") if m.type in ("error", "warning") else None)
        page.on("pageerror", lambda e: report["page_errors"].append(str(e)))

    def shot(page, name, full=False):
        p = OUT / f"{name}.png"
        page.screenshot(path=str(p), full_page=full)
        report["shots"].append(str(p.relative_to(ROOT)))

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()

            # ─────────────────────────────────────────────────────────
            # A. 연결 전 기본 화면 · 배율/폭 · 수동 8719 알림 · 백업
            # ─────────────────────────────────────────────────────────
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                      is_mobile=True, has_touch=True, locale="ko-KR", service_workers="block")
            page = ctx.new_page(); attach(page)
            page.goto(base + "/index.html")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(350)
            ok("기본 진입: 로그인 화면 없이 대시보드", page.locator("#gate").is_hidden() and page.locator("#app").is_visible())
            tabs = page.locator(".tab").all_inner_texts()
            ok("기본 메뉴 4개(홈·회비·지출·설정)", len(tabs) == 4 and all(x in tabs for x in ["홈", "회비", "지출", "설정"]), tabs)
            ok("숨김 메뉴: 악보함·공지·멤버 없음", all(x not in "".join(tabs) for x in ["악보함", "공지", "멤버"]), tabs)
            ok("연결 전 샘플 안내 표시", "구글 시트 연결 전" in page.inner_text("#view"))
            shot(page, "01-home-mobile", full=True)

            for tab in ["home", "dues", "expense", "settings"]:
                page.click(f".tab[data-tab='{tab}']")
                page.wait_for_timeout(220)
                ok(f"탭 열림: {tab}", page.locator(".tab.active").get_attribute("data-tab") == tab)

            # 360/390/768/1280 × 배율 100~130 가로 넘침
            overflow = []
            for width in [360, 390, 768, 1280]:
                c2 = browser.new_context(viewport={"width": width, "height": 860}, service_workers="block")
                p2 = c2.new_page()
                for scale in ["1.0", "1.1", "1.2", "1.3"]:
                    p2.goto(base + "/index.html")
                    p2.evaluate("""(scale) => {
                      const s = JSON.parse(localStorage.getItem('bluepocket.settings') || '{}');
                      s.scale = scale; s.treasurerOnly = true;
                      localStorage.setItem('bluepocket.settings', JSON.stringify(s));
                    }""", scale)
                    p2.reload(); p2.wait_for_selector(".hero")
                    for tab in ["home", "dues", "expense", "settings"]:
                        p2.click(f".tab[data-tab='{tab}']"); p2.wait_for_timeout(90)
                        over = p2.evaluate("() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth")
                        if over > 2:
                            overflow.append({"width": width, "scale": scale, "tab": tab, "overflow": over})
                c2.close()
            ok("360~1280px × 배율 100~130 가로 넘침 0", not overflow, overflow[:6])

            # 수동 8719 알림 — 입금 매칭
            page.evaluate("localStorage.clear()")
            page.reload(); page.wait_for_selector(".hero")
            page.click(".tab[data-tab='settings']"); page.wait_for_timeout(250)
            deposit = "멤버A → 입출금통장(8719)\n입금 40,000원\n잔액 200,000원\n26. 12. 20."
            page.fill("#bank-alert-text", deposit); page.wait_for_timeout(150)
            preview = page.inner_text("#bank-preview")
            ok("수동 알림 미리보기: 멤버A 매칭", "멤버A 회비 입금" in preview and "40,000원" in preview, preview)
            before = page.evaluate("window.__bp.store.payments().length")
            page.click("[data-action='bank-apply-manual']"); page.wait_for_timeout(450)
            after = page.evaluate("window.__bp.store.payments().length")
            alert1 = page.evaluate("window.__bp.store.bankAlerts().slice(-1)[0]")
            ok("수동 알림 입금 → 회비 자동 반영", after == before + 1 and alert1["status"] == "matched" and alert1["amount"] == 40000, alert1)
            ok("알림 반영 토스트", "회비에 반영" in page.inner_text("#toast"), page.inner_text("#toast"))

            # 중복 알림
            page.fill("#bank-alert-text", deposit); page.wait_for_timeout(120)
            page.click("[data-action='bank-apply-manual']"); page.wait_for_timeout(350)
            ok("중복 알림 무시(입금 건수 유지)", page.evaluate("window.__bp.store.payments().length") == after and "이미 반영" in page.inner_text("#toast"), page.inner_text("#toast"))

            # 타 통장 무시
            page.fill("#bank-alert-text", "우리아이통장(3945) → 멤버A\n입금 10,000원\n잔액 15,000원\n2026-12-20"); page.wait_for_timeout(120)
            ok("타 통장 알림 미리보기 오류", "입출금통장(8719) 알림이 아니" in page.inner_text("#bank-preview"))
            page.click("[data-action='bank-apply-manual']"); page.wait_for_timeout(250)
            ok("타 통장 알림 반영 안 됨", page.evaluate("window.__bp.store.payments().length") == after)

            # 미확인 입금 → 멤버 연결
            page.fill("#bank-alert-text", "모르는사람 → 입출금통장(8719)\n입금 30,000원\n잔액 230,000원\n2026-12-20"); page.wait_for_timeout(120)
            page.click("[data-action='bank-apply-manual']"); page.wait_for_timeout(450)
            unmatched = page.evaluate("window.__bp.store.bankAlerts().filter(a => a.status === 'unmatched')")
            ok("모르는 이름 → 미확인 입금 배지", len(unmatched) == 1 and unmatched[0]["amount"] == 30000, unmatched)
            page.click(".tab[data-tab='home']"); page.wait_for_timeout(300)
            ok("홈에 미확인 입금 카드 표시", "미확인 입금" in page.inner_text("#view") and "모르는사람" in page.inner_text("#view"))
            shot(page, "02-home-unmatched", full=True)
            page.click("[data-action='link-bank']"); page.wait_for_selector("#link-member")
            page.select_option("#link-member", "M02"); page.click("button[type='submit']"); page.wait_for_timeout(450)
            linked = page.evaluate("window.__bp.store.bankAlerts().find(a => a.counterparty === '모르는사람')")
            ok("미확인 입금 멤버 연결", linked["status"] == "matched" and linked["memberId"] == "M02", linked)

            # 출금 → 지출 자동 등록 + 영수증 첨부 모달
            page.click(".tab[data-tab='settings']"); page.wait_for_timeout(250)
            page.fill("#bank-alert-text", "입출금통장(8719) → 테스트가게\n출금 12,000원\n잔액 218,000원\n2026-12-21"); page.wait_for_timeout(120)
            page.click("[data-action='bank-apply-manual']"); page.wait_for_timeout(450)
            exp = page.evaluate("window.__bp.store.expenses().slice(-1)[0]")
            ok("출금 → 지출 자동 등록", exp["vendor"] == "테스트가게" and exp["needsDetails"] is True and exp["source"] == "bank-alert", exp)
            page.click(".tab[data-tab='expense']"); page.wait_for_timeout(300)
            ok("지출 카드에 영수증/용도 미입력 배지", "영수증/용도 미입력" in page.inner_text("#view"))
            page.click(f"[data-action='edit-expense'][data-id='{exp['id']}']"); page.wait_for_selector("form[data-form='expense']")
            page.set_input_files("[data-receipt-input]", str(receipt))
            page.wait_for_timeout(700)
            ok("영수증 첨부 미리보기(키 없으면 안내)", page.locator(".receipt-edit-thumb").count() == 1 and "Gemini 키" in page.inner_text("#ocr-status"), page.inner_text("#ocr-status"))
            page.fill("#exp-memo", "테스트 용도")
            page.click("#sheet-body button[type='submit']"); page.wait_for_timeout(450)
            exp2 = page.evaluate(f"window.__bp.store.expenses().find(e => e.id === '{exp['id']}')")
            ok("지출 세부 입력 저장", exp2["memo"] == "테스트 용도" and exp2["needsDetails"] is False and exp2["receipt"] is not None, exp2)

            # 기타수입(이자·결제 당첨금) 알림 → 자동 기타수입 분류
            page.click(".tab[data-tab='settings']"); page.wait_for_timeout(250)
            page.fill("#bank-alert-text", "입출금통장 이자 → 입출금통장(8719)\n입금 5원\n잔액 218,005원\n26. 10. 24."); page.wait_for_timeout(150)
            ok("수동 알림 미리보기: 이자 → 기타수입 자동 분류", "기타수입 자동 분류" in page.inner_text("#bank-preview"), page.inner_text("#bank-preview"))
            before_o = page.evaluate("window.__bp.store.payments().length")
            page.click("[data-action='bank-apply-manual']"); page.wait_for_timeout(450)
            after_o = page.evaluate("window.__bp.store.payments().length")
            other_pay = page.evaluate("window.__bp.store.payments().slice(-1)[0]")
            other_alert = page.evaluate("window.__bp.store.bankAlerts().slice(-1)[0]")
            ok("이자 입금 → 기타수입(kind=other·M00) 자동 반영", after_o == before_o + 1 and other_pay["kind"] == "other" and other_pay["memberId"] == "M00" and other_pay["amount"] == 5, other_pay)
            ok("기타수입 알림 matched·M00", other_alert["status"] == "matched" and other_alert["memberId"] == "M00" and len(page.evaluate("window.__bp.store.bankAlerts().filter(a => a.status === 'unmatched')")) == 0, other_alert)
            ok("기타수입 반영 토스트", "기타수입 5원" in page.inner_text("#toast"), page.inner_text("#toast"))
            dues_dec = page.evaluate("(() => { const d = window.__bp.store.duesSummary('2026-12'); return {target: d.target, rows: d.rows.map(r => r.member.id)}; })()")
            ok("M00 기타수입은 월별 정기회비 대상에서 제외", dues_dec["target"] == 5 and "M00" not in dues_dec["rows"], dues_dec)
            page.click(".tab[data-tab='dues']"); page.wait_for_timeout(300)
            dues_txt = page.inner_text("#view")
            ok("회비 탭 대상 인원에 기타수입 미포함", "대상 5명" in dues_txt and "기타수입" not in page.inner_text(".dues-list"), dues_txt[:120])
            page.click("[data-action='month'][data-scope='dues'][data-dir='-1']"); page.wait_for_timeout(200)
            page.click("[data-action='month'][data-scope='dues'][data-dir='-1']"); page.wait_for_timeout(250)
            oct_txt = page.inner_text("#view")
            ok("회비 탭 입금 기록에 기타수입 배지", "기타수입" in oct_txt and "8719 알림 · 입출금통장 이자" in oct_txt, oct_txt[:200])
            shot(page, "02b-dues-other-income", full=True)

            # 백업 (JSON · CSV ZIP)
            page.click(".tab[data-tab='settings']"); page.wait_for_timeout(250)
            with page.expect_download() as d1:
                page.click("[data-action='export-json']")
            jp = OUT / "backup.json"; d1.value.save_as(str(jp))
            jb = json.loads(jp.read_text(encoding="utf-8"))
            ok("JSON 백업 내려받기", jb.get("kind") == "treasurer-backup" and len(jb["state"]["bankAlerts"]) == 4, list(jb.keys()))
            ok("JSON 백업에 비밀값 없음", "test-token" not in jp.read_text(encoding="utf-8") and "geminiApiKey" not in jp.read_text(encoding="utf-8"))
            with page.expect_download() as d2:
                page.click("[data-action='export-csv']")
            zp = OUT / "backup-csv.zip"; d2.value.save_as(str(zp))
            with zipfile.ZipFile(zp) as z:
                names = z.namelist()
            ok("CSV ZIP 내려받기(4개)", len(names) == 4 and "입금.csv" in names and "지출.csv" in names, names)

            # 기존 메뉴 전환 & ?treasurer=1 복귀
            page.click("[data-action='enable-legacy-mode']"); page.wait_for_selector("[data-action='confirm-ok']")
            page.click("[data-action='confirm-ok']"); page.wait_for_selector("#gate:not([hidden])", timeout=5000)
            ok("기존 로그인·전체 메뉴 모드 전환", page.locator("#gate").is_visible() and page.locator(".tab").count() == 6, page.locator(".tab").count())
            page.goto(base + "/index.html?treasurer=1"); page.wait_for_selector(".hero")
            ok("?treasurer=1 총무 전용 복귀", page.locator("#gate").is_hidden() and page.locator(".tab").count() == 4)
            ctx.close()

            # ─────────────────────────────────────────────────────────
            # B. 연결 모드 (mock Apps Script + Gemini)
            # ─────────────────────────────────────────────────────────
            state = server_state()
            calls = []

            def handle_script(route):
                try:
                    body = json.loads(route.request.post_data or "{}")
                except Exception:
                    body = {}
                action = body.get("action", "")
                payload = body.get("payload", {})
                calls.append({"action": action, "payload": payload, "token": body.get("token", ""), "idToken": body.get("idToken", "")})
                report["requests"].append({"action": action, "token": bool(body.get("token"))})
                if action == "ping":
                    data = {"app": "bluepocket", "time": "2026-12-21T19:00:00"}
                elif action == "me":
                    data = {"email": "test@example.com", "name": "김가상", "role": "총무", "status": "활동", "allowed": True, "isTreasurer": True, "memberId": "M01"}
                elif action == "state":
                    data = json.loads(json.dumps(state))
                elif action == "payments.save":
                    p = dict(payload)
                    if p.get("kind") == "regular" and "allocations" not in p:
                        p["allocations"] = []
                    old = next((x for x in state["payments"] if x["id"] == p.get("id")), None)
                    if old:
                        old.update(p)
                    else:
                        state["payments"].append(p)
                    data = {"id": p.get("id")}
                elif action == "payments.delete":
                    state["payments"] = [x for x in state["payments"] if x["id"] != payload.get("id")]
                    data = {"deleted": True}
                elif action == "expenses.save":
                    e = dict(payload)
                    e["id"] = e.get("id") or f"ES{len(state['expenses']) + 1}"
                    old = next((x for x in state["expenses"] if x["id"] == e["id"]), None)
                    if old:
                        rec = old.get("receipt")
                        old.update(e)
                        old["receipt"] = rec
                    else:
                        e.setdefault("receipt", None)
                        state["expenses"].append(e)
                    data = {"id": e["id"]}
                elif action == "expenses.delete":
                    state["expenses"] = [x for x in state["expenses"] if x["id"] != payload.get("id")]
                    data = {"deleted": True}
                elif action == "bankAlerts.save":
                    old = next((x for x in state["bankAlerts"] if x["key"] == payload.get("key")), None)
                    if old:
                        old.update(payload)
                    else:
                        state["bankAlerts"].append(dict(payload))
                    data = {"key": payload.get("key")}
                elif action == "receipts.upload":
                    fid = "FILE-TEST-001"
                    e = next((x for x in state["expenses"] if x["id"] == payload.get("expenseId")), None)
                    if e:
                        e["receipt"] = {"id": fid, "width": None, "height": None, "bytes": None, "capturedAt": None}
                    data = {"fileId": fid}
                elif action == "backup.restore":
                    for k in ["members", "events", "payments", "expenses", "notices", "rejections", "bankAlerts"]:
                        state[k] = payload.get(k, [])
                    data = {"restored": True}
                else:
                    data = {}
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "data": data}))

            def handle_gemini(route):
                calls.append({"action": "gemini", "url": route.request.url})
                body = json.loads(route.request.post_data or "{}")
                ok_img = any("inline_data" in part for part in body.get("contents", [{}])[0].get("parts", []))
                calls[-1]["hasImage"] = ok_img
                ans = json.dumps({"vendor": "가상마트", "itemsSummary": "생수, 종이컵", "total": 9000, "date": "2026-12-20"}, ensure_ascii=False)
                route.fulfill(status=200, content_type="application/json",
                              body=json.dumps({"candidates": [{"content": {"parts": [{"text": ans}]}}]}))

            ctx2 = browser.new_context(viewport={"width": 390, "height": 844}, locale="ko-KR", service_workers="block")
            pg = ctx2.new_page(); attach(pg)
            pg.route("https://script.google.com/**", handle_script)
            pg.route("https://generativelanguage.googleapis.com/**", handle_gemini)
            pg.goto(base + "/index.html")
            pg.wait_for_selector(".hero")
            pg.evaluate("""() => {
              localStorage.clear();
              localStorage.setItem('bluepocket.connection.v1', JSON.stringify({
                appsScriptUrl: 'https://script.google.com/macros/s/TEST/exec',
                treasurerToken: 'test-token',
                geminiApiKey: 'test-gemini-key',
                geminiModel: 'gemini-2.5-flash'
              }));
            }""")
            pg.reload()
            pg.wait_for_function("() => document.body.innerText.includes('구글 시트 연결됨')", timeout=8000)
            pg.wait_for_timeout(300)
            ok("연결 모드: 토큰으로 state pull", any(c["action"] == "state" and c["token"] == "test-token" for c in calls), calls[:4])
            home = pg.inner_text("#view")
            ok("연결 모드: 시트의 실제 멤버·잔액 렌더", "김가상" in home or "가상치킨" in home, home[:180])
            pg.click(".tab[data-tab='dues']"); pg.wait_for_timeout(300)
            ok("연결 모드: 회비 탭에 시트 멤버 표시", "김가상" in pg.inner_text("#view") and "박가상" in pg.inner_text("#view"))

            # 네이티브 브리지 즉시 알림 (window.onBankAlert)
            pg.evaluate("""() => window.onBankAlert({title:'입출금통장(8719)', text:'이가상 → 입출금통장(8719)\\n입금 20,000원\\n잔액 300,000원\\n2026-12-21'})""")
            pg.wait_for_timeout(700)
            saved_pay = [c for c in calls if c["action"] == "payments.save" and c["payload"].get("memberId") == "M03"]
            saved_alert = [c for c in calls if c["action"] == "bankAlerts.save" and c["payload"].get("counterparty") == "이가상"]
            ok("네이티브 알림 → 회비 입금 저장 + 시트 쓰기", len(saved_pay) == 1 and len(saved_alert) == 1 and all(c["token"] == "test-token" for c in saved_pay + saved_alert), saved_pay[:1])
            ok("네이티브 알림 토스트", "회비에 반영" in pg.inner_text("#toast"), pg.inner_text("#toast"))

            # 네이티브 대기열 드레인(앱 꺼졌다 켜진 경우)
            queued = [{"text": "박가상 → 입출금통장(8719)\n입금 20,000원\n잔액 320,000원\n2026-12-21"}]
            pg.evaluate("""(q) => { window.BluepocketNative = {
              getPermissionStatus: () => JSON.stringify({notificationAccess:true,batteryOptimizationIgnored:true,pendingCount:0}),
              drainPendingAlerts: () => JSON.stringify(q),
              openNotificationSettings: () => {}, requestBatteryOptimization: () => {}
            }; window.__bp.ui.native.available = true; }""", queued)
            pg.evaluate("window.onNativeAlerts()")
            pg.wait_for_timeout(600)
            ok("네이티브 대기열 drain → 추가 반영", pg.evaluate("window.__bp.store.bankAlerts().filter(a => a.counterparty === '박가상').length") >= 1)

            # 네이티브 알림: 카드 결제 당첨금 → 기타수입(kind=other·M00) 저장 + 시트 쓰기
            pg.evaluate("""() => window.onBankAlert({title:'입출금통장(8719)', text:'카드 결제 당첨금 → 입출금통장(8719)\\n입금 6원\\n잔액 300,006원\\n2026-11-02'})""")
            pg.wait_for_timeout(700)
            saved_other = [c for c in calls if c["action"] == "payments.save" and c["payload"].get("kind") == "other"]
            saved_other_alert = [c for c in calls if c["action"] == "bankAlerts.save" and c["payload"].get("counterparty") == "카드 결제 당첨금"]
            ok("네이티브 알림: 당첨금 → 기타수입 저장 + 시트 쓰기", len(saved_other) == 1 and len(saved_other_alert) == 1 and saved_other[0]["payload"].get("memberId") == "M00" and saved_other[0]["payload"].get("allocations") == [], saved_other[:1])
            ok("기타수입 알림 matched·M00", bool(saved_other_alert) and saved_other_alert[0]["payload"].get("status") == "matched" and saved_other_alert[0]["payload"].get("memberId") == "M00", saved_other_alert[:1])
            pg.click(".tab[data-tab='dues']"); pg.wait_for_timeout(300)
            dues_connected = pg.evaluate("(() => { const d = window.__bp.store.duesSummary('2026-12'); return {target: d.target, rows: d.rows.map(r => r.member.id)}; })()")
            ok("연결 모드: 시트의 M00 기타수입은 회비 대상 제외", dues_connected["target"] == 3 and "M00" not in dues_connected["rows"], dues_connected)

            # 영수증 OCR + 드라이브 업로드 (mock)
            pg.click(".tab[data-tab='expense']"); pg.wait_for_timeout(250)
            pg.click("[data-action='add-expense']"); pg.wait_for_selector("form[data-form='expense']")
            pg.fill("#exp-vendor", "처음가게")
            pg.fill("#exp-total", "5000")
            pg.fill("#exp-date", "2026-12-19")
            pg.set_input_files("[data-receipt-input]", str(receipt))
            pg.wait_for_function("() => document.querySelector('#exp-vendor').value === '가상마트'", timeout=12000)
            ok("OCR: Gemini가 가게명·품목·금액·날짜 채움",
               pg.input_value("#exp-vendor") == "가상마트" and pg.input_value("#exp-total") == "9000"
               and pg.input_value("#exp-date") == "2026-12-20" and "생수" in pg.input_value("#exp-memo"),
               [pg.input_value("#exp-vendor"), pg.input_value("#exp-total"), pg.input_value("#exp-date"), pg.input_value("#exp-memo")])
            gem = [c for c in calls if c["action"] == "gemini"]
            ok("OCR: 이미지 inline_data 포함 요청", len(gem) == 1 and gem[0].get("hasImage") is True, gem)
            shot(pg, "03-expense-ocr", full=False)
            pg.click("#sheet-body button[type='submit']")
            pg.wait_for_timeout(1600)
            uploads = [c for c in calls if c["action"] == "receipts.upload"]
            ok("영수증 GAS 업로드 호출", len(uploads) == 1 and uploads[0]["payload"].get("expenseId"), uploads[:1])
            latest_exp = pg.evaluate("window.__bp.store.expenses().slice(-1)[0]")
            ok("저장된 지출에 영수증 파일ID·OCR 정보", latest_exp.get("receipt", {}).get("id") == "FILE-TEST-001" and latest_exp["vendor"] == "가상마트", latest_exp)
            shot(pg, "04-expense-saved", full=True)

            # JSON 백업 가져오기 (연결 모드 → backup.restore 호출)
            snap = json.loads(pg.evaluate("JSON.stringify({app:'bluepocket',kind:'treasurer-backup',schemaVersion:3,state:window.__bp.store.snapshot()})"))
            snap["state"]["expenses"][0]["vendor"] = "복원가게"
            restore_path = OUT / "restore.json"
            restore_path.write_text(json.dumps(snap, ensure_ascii=False), encoding="utf-8")
            pg.click(".tab[data-tab='settings']"); pg.wait_for_timeout(250)
            pg.set_input_files("[data-backup-input]", str(restore_path)); pg.wait_for_selector("[data-action='confirm-ok']")
            ok("백업 가져오기 확인창에 건수 표시", "복원할까요" in pg.inner_text("#sheet-body") and "지출" in pg.inner_text("#sheet-body"), pg.inner_text("#sheet-body")[:120])
            pg.click("[data-action='confirm-ok']"); pg.wait_for_timeout(1200)
            ok("JSON 가져오기 → backup.restore + 시트 반영",
               any(c["action"] == "backup.restore" for c in calls)
               and pg.evaluate("window.__bp.store.expenses().some(e => e.vendor === '복원가게')"),
               [c["action"] for c in calls[-6:]])
            ctx2.close()

            # ─────────────────────────────────────────────────────────
            # C. Android WebView 브리지 모의 (대기열 drain + 권한 배너)
            # ─────────────────────────────────────────────────────────
            ctx3 = browser.new_context(viewport={"width": 390, "height": 844}, locale="ko-KR", service_workers="block")
            p3 = ctx3.new_page(); attach(p3)
            p3.add_init_script("""(() => {
              window.__nativeQueue = [{text: '멤버A → 입출금통장(8719)\\n입금 20,000원\\n잔액 100,000원\\n2026-12-21'}];
              window.BluepocketNative = {
                getPermissionStatus: () => JSON.stringify({notificationAccess:false,batteryOptimizationIgnored:false,pendingCount:1}),
                drainPendingAlerts: () => { const q = window.__nativeQueue; window.__nativeQueue = []; return JSON.stringify(q); },
                openNotificationSettings: () => { window.__openedNoti = true; },
                requestBatteryOptimization: () => { window.__askedBattery = true; }
              };
            })();""")
            p3.goto(base + "/index.html"); p3.wait_for_selector(".hero"); p3.wait_for_timeout(1300)
            ok("Android 브리지: 시작 시 대기열 자동 drain", p3.evaluate("window.__bp.store.bankAlerts().length") >= 1, p3.evaluate("window.__bp.store.bankAlerts().length"))
            ok("Android 브리지: 권한 필요 배너 표시", "8719 알림 자동 반영을 켜 주세요" in p3.inner_text("#view"))
            p3.click(".tab[data-tab='settings']"); p3.wait_for_timeout(250)
            ok("Android 브리지: 설정에 알림 접근 버튼", p3.locator("[data-action='native-notification-settings']").count() >= 1)
            p3.click("[data-action='native-notification-settings']")
            ok("Android 브리지: 알림 접근 설정 호출", p3.evaluate("window.__openedNoti === true"))
            shot(p3, "05-android-mock-settings", full=True)
            ctx3.close()

            browser.close()
    finally:
        httpd.shutdown()

    failed = [c for c in report["checks"] if not c["ok"]]
    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"checks: {len(report['checks']) - len(failed)}/{len(report['checks'])} passed")
    if failed:
        for f in failed:
            print("FAIL", f["name"], "—", f["detail"][:300])
    if report["page_errors"]:
        print("page_errors:", report["page_errors"])
    if report["console"]:
        print("console:", report["console"][:5])
    print("shots:", len(report["shots"]), "->", OUT)
    if failed or report["page_errors"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
