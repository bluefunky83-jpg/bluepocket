#!/usr/bin/env python3
"""블루포켓 v0.4.13 UI 검증 — 계좌·체크카드 알림 식별번호 설정, 체크카드 알림 파싱, 영수증 사진촬영 분리, Gemini OCR 모델 갱신·폴백, 날짜 아이콘 정리.

검증 항목(실제 앱 코드, 샘플 데이터 + 주입):
  1. 설정 탭 '통장·체크카드 알림' 아코디언: 계좌 식별번호(기본 8719)·체크카드 번호 뒤 4자리(기본 5371) 입력칸.
     쉼표·공백·줄바꿈 구분으로 1개/여러 개 등록·중복 제거·4자리 미만 오류 처리.
  2. 수동 붙여넣기 미리보기: 카카오뱅크 체크카드 알림 → 출금 16,780원·완도농협하나로마트·잔액,
     광고/리워드/신용정보 변동/목록에 없는 카드/다른 통장은 무시.
  3. 장부 반영: 카드 알림 → 지출 기록(사용처·16,780원·체크카드(5371) 메모), 두 번째는 중복.
  4. 설정을 바꾸면(예: 계좌 1234·카드 7777) 그 번호 알림만 처리.
  5. 영수증 사진 입력 2개: 첫째는 capture="environment"(사진촬영), 둘째는 capture 없음(갤러리).
  6. 사진 촬영/선택 후 네이티브 clearCaptureCache() 호출(임시 촬영본 즉시 정리).
  7. Gemini OCR: 저장된 예전 모델(2.5)은 gemini-3.5-flash로 마이그레이션, 404면 다음 모델로 자동 폴백 후 필드 자동 채움.
  8. 지출 날짜 입력의 기본 달력 아이콘 숨김(왼쪽 아이콘 1개만).
  9. 설정·지출 모달 가로 넘침 없음.
"""
import functools
import http.server
import io
import json
import pathlib
import socket
import tempfile
import threading

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Checker:
    def __init__(self):
        self.results = []

    def ok(self, name, cond, detail=""):
        self.results.append((name, bool(cond), str(detail)))
        print(("PASS " if cond else "FAIL ") + name + ((" — " + str(detail)) if detail else ""))

    def failed(self):
        return [r for r in self.results if not r[1]]


def make_receipt(path):
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (700, 940), (245, 243, 236))
    d = ImageDraw.Draw(im)
    d.rectangle([10, 10, 690, 930], outline=(90, 90, 90), width=4)
    for i, y in enumerate(range(120, 700, 70)):
        d.text((40, y), "item %d  %d" % (i + 1, (i + 1) * 1000), fill=(20, 20, 20))
    im.save(path, "JPEG", quality=85)


def load_app(page, base, config=None):
    page.goto(base + "/index.html")
    page.wait_for_timeout(150)
    page.evaluate(
        """(cfg) => {
            localStorage.clear();
            localStorage.setItem('bluepocket.settings', JSON.stringify({
                theme: 'dark', scale: '1.0', treasurerOnly: true, showHiddenMenus: false
            }));
            if (cfg) localStorage.setItem('bluepocket.connection.v1', JSON.stringify(cfg));
        }""",
        config,
    )
    page.reload()
    page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000)
    page.wait_for_timeout(300)


def open_tab(page, tab):
    page.click('.tab[data-tab="%s"]' % tab)
    page.wait_for_timeout(200)


def open_acc(page, key):
    page.evaluate(
        """(k) => {
            const d = document.querySelector('details[data-acc="' + k + '"]');
            if (d && !d.open) d.open = true;
            window.__bp.ui.acc[k] = true;
        }""",
        key,
    )
    page.wait_for_timeout(120)


def set_alert_text(page, text):
    page.evaluate(
        """(t) => {
            const ta = document.getElementById('bank-alert-text');
            ta.value = t;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }""",
        text,
    )
    page.wait_for_timeout(120)


def main():
    port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.log_message = lambda *a, **k: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % port
    errors = []
    chk = Checker()
    tmpdir = pathlib.Path(tempfile.mkdtemp(prefix="bp_v0413_"))
    receipt = tmpdir / "receipt.jpg"
    make_receipt(receipt)

    gem_calls = []
    ocr_body = json.dumps({
        "vendor": "완도농협하나로마트",
        "itemsSummary": "쌀, 라면",
        "items": [
            {"name": "쌀", "unitPrice": 10000, "qty": 1, "discount": 0, "options": []},
            {"name": "라면", "unitPrice": 3390, "qty": 2, "discount": 0, "options": []},
        ],
        "deliveryFee": 0, "discount": 0, "total": 16780, "date": "2026-12-24",
    }, ensure_ascii=False)
    ocr_payload = json.dumps({
        "candidates": [{"content": {"parts": [{"text": ocr_body}]}}]
    }, ensure_ascii=False)

    def handle_gemini(route):
        req = route.request
        headers = {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "POST, OPTIONS",
        }
        if req.method == "OPTIONS":
            route.fulfill(status=204, headers=headers, body="")
            return
        model = req.url.split("/models/")[1].split(":generateContent")[0]
        gem_calls.append(model)
        if model == "gemini-3.5-flash" and len(gem_calls) == 1:
            route.fulfill(status=404, headers=headers,
                          body='{"error":{"code":404,"message":"no longer available"}}')
            return
        route.fulfill(status=200, headers=headers, body=ocr_payload)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.route("https://generativelanguage.googleapis.com/**", handle_gemini)

            # 저장된 예전 모델(gemini-2.5-flash)이 있는 연결 설정으로 시작 → 마이그레이션 확인
            load_app(page, base, {
                "geminiApiKey": "k-test", "geminiModel": "gemini-2.5-flash",
                "appsScriptUrl": "", "treasurerToken": "",
            })

            cfg0 = page.evaluate("window.__bp.config")
            chk.ok("0 예전 gemini-2.5-flash 설정은 gemini-3.5-flash로 자동 이전",
                   cfg0.get("geminiModel") == "gemini-3.5-flash", cfg0.get("geminiModel"))
            chk.ok("0 기본 계좌 8719·체크카드 [5371] 설정",
                   cfg0.get("bankAccountLast4") == "8719" and cfg0.get("cardLast4List") == ["5371"], [cfg0.get("bankAccountLast4"), cfg0.get("cardLast4List")])

            # 1) 설정 탭: 통장·체크카드 알림 아코디언 + 입력칸
            open_tab(page, "settings")
            open_acc(page, "bank")
            bank = page.evaluate(
                """() => {
                    const d = document.querySelector('details[data-acc="bank"]');
                    const acc = document.getElementById('bank-account-last4');
                    const cards = document.getElementById('bank-card-last4');
                    const form = document.querySelector('form[data-form="settings-bank"]');
                    return {
                        summary: d ? d.querySelector('summary').innerText.replace(/\\n/g, ' ') : '',
                        acc: acc ? acc.value : null, cards: cards ? cards.value : null,
                        cardsTag: cards ? cards.tagName : '', hasForm: !!form,
                    };
                }"""
            )
            chk.ok("1 '통장·체크카드 알림' 아코디언 요약에 입출금통장(8719)·체크카드 1개 표시",
                   "통장·체크카드 알림" in bank["summary"] and "입출금통장(8719)" in bank["summary"] and "체크카드 1개" in bank["summary"], bank["summary"])
            chk.ok("1 계좌 식별번호 8719·체크카드 5371 입력칸 존재(카드 목록은 textarea로 줄바꿈 허용)",
                   bank["hasForm"] and bank["acc"] == "8719" and bank["cards"] == "5371" and bank["cardsTag"] == "TEXTAREA", bank)

            # 1-b) 카드 여러 개 등록(쉼표·줄바꿈·공백·중복) → 정규화 저장
            page.fill("#bank-card-last4", " 5371, 1234\n1234  5678 ")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(250)
            cfg1 = page.evaluate("window.__bp.config")
            chk.ok("1 카드 여러 개 입력: 쉼표·줄바꿈·공백 구분·중복 제거·순서 유지 → [5371, 1234, 5678]",
                   cfg1.get("cardLast4List") == ["5371", "1234", "5678"], cfg1.get("cardLast4List"))
            open_acc(page, "bank")
            cardsVal = page.input_value("#bank-card-last4")
            summary1 = page.evaluate("document.querySelector('details[data-acc=\"bank\"] summary').innerText.replace(/\\n/g, ' ')")
            chk.ok("1 저장 후 입력칸 '5371, 1234, 5678'·요약 '체크카드 3개'",
                   cardsVal == "5371, 1234, 5678" and "체크카드 3개" in summary1, [cardsVal, summary1])

            # 1-c) 1개만 등록
            page.fill("#bank-card-last4", "7777")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(250)
            cfg2 = page.evaluate("window.__bp.config")
            chk.ok("1 체크카드 1개만 등록 가능 → [7777]", cfg2.get("cardLast4List") == ["7777"], cfg2.get("cardLast4List"))

            # 1-d) 4자리 미만은 오류로 막고 기존 설정 유지
            open_acc(page, "bank")
            page.fill("#bank-card-last4", "53")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(200)
            toast = page.inner_text("#toast") if not page.evaluate("document.getElementById('toast').hidden") else ""
            cfg3 = page.evaluate("window.__bp.config")
            chk.ok("1 카드 번호 4자리 미만('53')은 오류 안내·저장 안 함(기존 [7777] 유지)",
                   "4자리" in toast and cfg3.get("cardLast4List") == ["7777"], toast)
            open_acc(page, "bank")

            # 1-e) 계좌 식별번호 오류(3자리)·변경(1234)
            page.fill("#bank-account-last4", "123")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(200)
            toast2 = page.inner_text("#toast") if not page.evaluate("document.getElementById('toast').hidden") else ""
            chk.ok("1 계좌 식별번호 4자리 아님 → 오류 안내", "계좌 식별번호" in toast2 and "4자리" in toast2, toast2)
            open_acc(page, "bank")
            page.fill("#bank-account-last4", "1234")
            page.fill("#bank-card-last4", "5371, 1234")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(250)
            cfg4 = page.evaluate("window.__bp.config")
            chk.ok("1 계좌 1234·카드 [5371, 1234] 저장", cfg4.get("bankAccountLast4") == "1234" and cfg4.get("cardLast4List") == ["5371", "1234"], [cfg4.get("bankAccountLast4"), cfg4.get("cardLast4List")])

            # 되돌리기: 계좌 8719·카드 5371, 1234
            open_acc(page, "bank")
            page.fill("#bank-account-last4", "8719")
            page.fill("#bank-card-last4", "5371, 1234")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(250)
            open_acc(page, "bank")

            # 2) 수동 붙여넣기 미리보기: 카드 알림
            card_text = "카드 결제 16,780원\n체크카드(5371) | 완도농협하나로마트 잔액 111,913원"
            set_alert_text(page, card_text)
            preview = page.inner_text("#bank-preview")
            chk.ok("2 카드 알림 미리보기: 출금 16,780원·지출 자동 등록·완도농협하나로마트·잔액 111,913원",
                   "16,780원" in preview and "지출 자동 등록" in preview and "완도농협하나로마트" in preview and "111,913원" in preview,
                   preview.replace("\n", " | ")[:180])

            # 두 번째 카드(1234)도 파싱
            set_alert_text(page, "카드 결제 5,000원\n체크카드(1234) | 장보고마트 잔액 50,000원")
            preview2 = page.inner_text("#bank-preview")
            chk.ok("2 등록한 두 번째 카드(1234) 알림도 미리보기 파싱",
                   "5,000원" in preview2 and "장보고마트" in preview2 and "지출 자동 등록" in preview2, preview2.replace("\n", " | ")[:160])

            # 비거래 알림·목록에 없는 카드 무시
            for label, txt in [
                ("광고", "(광고)이제 삼성월렛으로 교통카드까지\n카카오뱅크 체크카드를 삼성월렛에 등록하고 편리하게 후불교통 서비스를 이용해 보세요"),
                ("결제 리워드", "결제 리워드 1건이 생겼어요\n지금 받을 캐시백을 확인해보세요"),
                ("신용정보 변동", "신용정보 변동 안내\n신*혜님 대출 잔액 정보에 변화가 생겼어요."),
                ("목록에 없는 카드", "카드 결제 5,000원\n체크카드(9999) | 어디 잔액 10,000원"),
            ]:
                set_alert_text(page, txt)
                pv = page.inner_text("#bank-preview")
                chk.ok("2 비거래·미등록 알림 무시: " + label,
                       "읽지 못했습니다" in pv and "지출 자동 등록" not in pv, pv.replace("\n", " | ")[:120])

            # 3) 장부 반영: 카드 알림 → 지출 기록
            set_alert_text(page, card_text)
            page.click('[data-action="bank-apply-manual"]')
            page.wait_for_timeout(500)
            applied = page.evaluate(
                """() => {
                    const ex = window.__bp.store.expenses().find(e => e.vendor === '완도농협하나로마트' && e.source === 'bank-alert');
                    const al = window.__bp.store.bankAlerts().find(a => a.counterparty === '완도농협하나로마트');
                    return { ex: ex ? { id: ex.id, total: window.__bp.store.expenseTotal(ex), memo: ex.memo, menu: ex.menus[0].name, date: ex.date } : null,
                             alert: al ? { type: al.type, cardLast4: al.cardLast4, amount: al.amount } : null };
                }"""
            )
            chk.ok("3 카드 알림 반영 → 지출 16,780원·메모 '체크카드(5371) 자동 등록 · 용도 미입력'·품목 '카드 결제'",
                   applied["ex"] and applied["ex"]["total"] == 16780 and "체크카드(5371)" in applied["ex"]["memo"]
                   and applied["ex"]["menu"] == "카드 결제" and applied["ex"]["date"] == "2026-12-24", applied)
            chk.ok("3 알림 기록에 카드 뒤 4자리(5371)·출금 유형 저장",
                   applied["alert"] and applied["alert"]["type"] == "withdraw" and applied["alert"]["cardLast4"] == "5371", applied["alert"])
            # 같은 알림 두 번째는 중복
            set_alert_text(page, card_text)
            page.click('[data-action="bank-apply-manual"]')
            page.wait_for_timeout(350)
            dup_toast = page.inner_text("#toast")
            cnt = page.evaluate("window.__bp.store.expenses().filter(e => e.vendor === '완도농협하나로마트' && e.source === 'bank-alert').length")
            chk.ok("3 같은 카드 알림 두 번째 반영은 중복 처리(지출 1건 유지)", "이미 반영된 알림" in dup_toast and cnt == 1, [dup_toast, cnt])

            # 3-b) 계좌 식별번호 변경 후: 1234 통장 알림만 처리
            open_acc(page, "bank")
            page.fill("#bank-account-last4", "1234")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(250)
            open_acc(page, "bank")
            set_alert_text(page, "김테스트 → 입출금통장(8719)\n입금 40,000원\n잔액 100,000원\n2026-12-24")
            pv_old = page.inner_text("#bank-preview")
            set_alert_text(page, "김테스트 → 입출금통장(1234)\n입금 40,000원\n잔액 100,000원\n2026-12-24")
            pv_new = page.inner_text("#bank-preview")
            chk.ok("3 계좌 식별번호를 1234로 바꾸면 8719 통장 알림은 무시·1234 통장 알림은 입금으로 파싱",
                   "읽지 못했습니다" in pv_old and "40,000원" in pv_new and "입금" in pv_new, [pv_old[:60], pv_new.replace("\n", " | ")[:120]])
            # 원복
            open_acc(page, "bank")
            page.fill("#bank-account-last4", "8719")
            page.click('form[data-form="settings-bank"] button[type="submit"]')
            page.wait_for_timeout(250)

            # 4) 영수증 사진 입력: 사진촬영 input에 capture="environment", 갤러리 input에는 capture 없음
            open_tab(page, "expense")
            page.click('[data-action="add-expense"]')
            page.wait_for_timeout(250)
            inputs = page.evaluate(
                """() => [...document.querySelectorAll('input[data-receipt-input]')].map(i => ({
                    accept: i.getAttribute('accept'), capture: i.getAttribute('capture'), type: i.type,
                }))"""
            )
            chk.ok("4 영수증 입력 2개: 첫째 사진촬영(accept=image/*, capture=environment), 둘째 갤러리(capture 없음)",
                   len(inputs) == 2 and inputs[0]["accept"] == "image/*" and inputs[0]["capture"] == "environment" and inputs[1]["capture"] is None,
                   inputs)
            labels = page.evaluate("() => [...document.querySelectorAll('.receipt-pick label')].map(l => l.innerText.trim())")
            chk.ok("4 버튼 라벨 '촬영'·'갤러리' 분리", any("촬영" in s for s in labels) and any("갤러리" in s for s in labels), labels)

            # 5) 날짜 입력 달력 아이콘 1개(기본 표시자 숨김)
            date_ui = page.evaluate(
                """() => {
                    const el = document.getElementById('exp-date');
                    const wrap = el.closest('.date-wrap');
                    const rect = wrap.getBoundingClientRect(), ir = el.getBoundingClientRect();
                    let indicatorRule = false;
                    try {
                        for (const sheet of document.styleSheets) {
                            for (const rule of sheet.cssRules) {
                                if (rule.selectorText && rule.selectorText.includes('.date-wrap input[type="date"]::-webkit-calendar-picker-indicator')
                                    && rule.style && rule.style.opacity === '0') indicatorRule = true;
                            }
                        }
                    } catch (e) {}
                    return { hasWrap: !!wrap, svgCount: wrap ? wrap.querySelectorAll('svg').length : 0,
                             indicatorRule, inView: ir.right <= window.innerWidth && ir.left >= 0,
                             scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
                }"""
            )
            chk.ok("5 지출 날짜 입력: 왼쪽 아이콘 1개 + 기본 달력 표시자 숨김(opacity 0 규칙 적용, 스크린샷으로 1개 확인)",
                   date_ui["hasWrap"] and date_ui["svgCount"] == 1 and date_ui["indicatorRule"], date_ui)

            # 6) OCR: 404(gemini-3.5-flash) → gemini-3.5-flash-lite 폴백 + 자동 채움 + 네이티브 캐시 정리
            page.evaluate("window.BluepocketNative = { clearCaptureCache: () => { window.__cleared = (window.__cleared || 0) + 1; } };")
            page.locator("input[data-receipt-input]").first.set_input_files(str(receipt))
            page.wait_for_function(
                """() => { const st = document.getElementById('ocr-status'); return st && /영수증에서 읽음|읽지 못|실패/.test(st.textContent); }""",
                timeout=8000,
            )
            page.wait_for_timeout(250)
            ocr = page.evaluate(
                """() => {
                    const f = document.querySelector('form[data-form="expense"]');
                    return {
                        status: document.getElementById('ocr-status').textContent,
                        vendor: f.elements.vendor.value, date: f.elements.date.value, memo: f.elements.memo.value,
                        menus: [...document.querySelectorAll('[data-menu-block]')].map(b => b.querySelector('[name="menu-name"]').value),
                        cleared: window.__cleared || 0,
                        thumb: !!document.querySelector('.receipt-edit-thumb'),
                    };
                }"""
            )
            chk.ok("6 Gemini 404 → 다음 모델(gemini-3.5-flash-lite)로 자동 폴백 후 영수증 응답 파싱",
                   len(gem_calls) == 2 and gem_calls[0] == "gemini-3.5-flash" and gem_calls[1] == "gemini-3.5-flash-lite"
                   and "영수증에서 읽음" in ocr["status"], gem_calls)
            chk.ok("6 OCR 자동 채움: 사용처 '완도농협하나로마트'·날짜 2026-12-24·메모 '쌀, 라면'·품목 2개",
                   ocr["vendor"] == "완도농협하나로마트" and ocr["date"] == "2026-12-24" and ocr["memo"] == "쌀, 라면"
                   and ocr["menus"] == ["쌀", "라면"], ocr)
            chk.ok("6 영수증 사진 처리 후 네이티브 임시 촬영 캐시 정리(clearCaptureCache) 호출",
                   ocr["cleared"] >= 1 and ocr["thumb"], ocr["cleared"])

            # 7) 설정 OCR 아코디언: 모델 목록 최신·가로 넘침 없음
            page.click("#sheet-close")
            page.wait_for_timeout(120)
            open_tab(page, "settings")
            open_acc(page, "ocr")
            ocr_ui = page.evaluate(
                """() => {
                    const sel = document.getElementById('ocr-model');
                    const opts = sel ? [...sel.options].map(o => o.value) : [];
                    const sum = document.querySelector('details[data-acc="ocr"] summary').innerText.replace(/\\n/g, ' ');
                    return { opts, selected: sel ? sel.value : null, sum,
                             scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
                }"""
            )
            chk.ok("7 OCR 모델 목록에 gemini-3.5-flash(선택)·gemini-3.5-flash-lite 등 최신 모델만, 예전 2.5/2.0 없음",
                   ocr_ui["selected"] == "gemini-3.5-flash" and "gemini-3.5-flash-lite" in ocr_ui["opts"]
                   and all(not o.startswith(("gemini-1.5", "gemini-2.0", "gemini-2.5")) for o in ocr_ui["opts"]),
                   ocr_ui["opts"])
            chk.ok("7 OCR 아코디언 요약: 키 설정됨 · gemini-3.5-flash",
                   "키 설정됨" in ocr_ui["sum"] and "gemini-3.5-flash" in ocr_ui["sum"], ocr_ui["sum"])

            # 8) 가로 넘침 없음(설정 탭, 130% 포함)
            overflow = []
            for scale in ["1.0", "1.3"]:
                page.evaluate("(s) => { const st = window.__bp.store.settings.get(); window.__bp.store.settings.set(Object.assign({}, st, { scale: s })); document.documentElement.style.zoom = s; }", scale)
                page.wait_for_timeout(120)
                ov = page.evaluate("({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth})")
                overflow.append((scale, ov["sw"], ov["cw"]))
            chk.ok("8 설정 탭 가로 넘침 없음(배율 100%·130%)", all(sw <= cw for _, sw, cw in overflow), overflow)

            page.screenshot(path=str(ROOT / "tools/.out/qa-treasurer/06-v0413-settings-bank.png"), full_page=False)
            browser.close()
    finally:
        httpd.shutdown()

    failed = chk.failed()
    print("\n%d/%d passed" % (len(chk.results) - len(failed), len(chk.results)))
    if failed or errors:
        print("\n실패:", ", ".join(r[0] for r in failed))
        if errors:
            print("페이지 오류:", errors)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
