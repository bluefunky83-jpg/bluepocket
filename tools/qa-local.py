#!/usr/bin/env python3
"""
로컬 브라우저 QA (v0.2.0) — 화면 캡처 + 흐름 검증 + 가로 넘침 측정.
  LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-local.py
결과물: tools/.out/qa/*.png, tools/.out/qa/report.json
"""
import functools
import http.server
import json
import pathlib
import socket
import threading

from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "tools" / ".out" / "qa"
OUT.mkdir(parents=True, exist_ok=True)

TABS = ["home", "dues", "expense", "notices", "music", "manage"]


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def make_receipt_image(path):
    """영수증 리사이즈 시험용 세로로 긴 이미지 (1200x1600)."""
    img = Image.new("RGB", (1200, 1600), (250, 249, 244))
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 1200, 150], fill=(232, 238, 248))
    d.text((60, 60), "SAMPLE RECEIPT 2026-12-04", fill=(20, 30, 50))
    for i in range(18):
        d.text((60, 220 + i * 70), f"item {i + 1} ........................ {12000 + i * 500}", fill=(40, 40, 40))
    d.rectangle([40, 40, 1160, 1560], outline=(120, 120, 120), width=4)
    img.save(path, quality=92)


def main():
    from playwright.sync_api import sync_playwright

    receipt = ROOT / "tools" / ".out" / "receipt-test.jpg"
    make_receipt_image(receipt)

    port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.log_message = lambda *a, **k: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    base = f"http://127.0.0.1:{port}"
    report = {"shots": [], "flows": [], "overflow": [], "console": [], "page_errors": []}

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                      is_mobile=True, has_touch=True, locale="ko-KR", service_workers="block")
            page = ctx.new_page()
            page.on("console", lambda m: report["console"].append(f"{m.type}: {m.text}") if m.type in ("error", "warning") else None)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))

            def shot(name, full=False):
                path = OUT / f"{name}.png"
                page.screenshot(path=str(path), full_page=full)
                report["shots"].append(str(path.relative_to(ROOT)))

            def clear_storage():
                page.evaluate("() => { try { localStorage.clear(); } catch (e) {} }")

            # 1) 게이트
            page.goto(f"{base}/index.html")
            page.wait_for_selector("[data-action='pick-role']")
            page.wait_for_timeout(500)
            shot("01-gate")

            # 2) 총무 홈
            page.click("[data-action='pick-role'][data-role='treasurer']")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(500)
            home_text = page.inner_text("#view")
            report["flows"].append({
                "step": "총무 홈",
                "annual_income": "연간 총수입" in home_text,
                "annual_expense": "연간 총지출" in home_text,
                "summary_cards": all(k in home_text for k in ["이번 달 수입", "이번 달 지출", "활동 멤버"]),
                "month_flow": "월별 수입·지출" in home_text,
                "birthday": "생일입니다" in home_text,
                "recent_income_removed": "최근 입금" not in home_text,
            })
            shot("02-home-treasurer")

            # 3) 6개 탭
            for i, tab in enumerate(TABS):
                page.click(f".tab[data-tab='{tab}']")
                page.wait_for_timeout(650)
                shot(f"03-{i}-{tab}")

            # 4) 회비: 멤버 아코디언 + 자동 배분 미리보기
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(400)
            page.click(".acc-head")
            page.wait_for_timeout(400)
            acc_open = page.evaluate("() => document.querySelector('.acc').classList.contains('open')")
            report["flows"].append({"step": "총무 회비 아코디언 펼침", "open": acc_open})
            shot("04-dues-accordion")

            page.click("#action-bar [data-action='add-payment']")
            page.wait_for_selector("form[data-form='payment']")
            page.select_option("#pay-member", "M03")
            page.fill("#pay-amount", "60000")
            page.fill("#pay-date", "2026-12-10")
            page.dispatch_event("#pay-amount", "change")
            page.wait_for_timeout(400)
            alloc_vals = page.evaluate("() => Array.from(document.querySelectorAll('[data-alloc]')).map(i => i.dataset.alloc + ':' + i.value)")
            alloc_sum = page.inner_text("#alloc-sum")
            report["flows"].append({"step": "자동 배분 미리보기", "values": alloc_vals, "sum": alloc_sum.replace("\n", " ")})
            shot("05-payment-alloc")
            page.click("form[data-form='payment'] button[type='submit']")
            page.wait_for_timeout(600)
            after = page.evaluate("window.__bp.store.compute().incomeTotal")
            alloc = page.evaluate("window.__bp.store.payments().filter(p=>p.memberId==='M03'&&p.paidAt==='2026-12-10').map(p=>p.allocations)")
            report["flows"].append({"step": "입금 추가(6만원)", "incomeTotal": after, "allocations": alloc})
            shot("06-dues-after-add")

            # 5) 지출: 날짜 아코디언 기본 접힘 + 펼침 + 영수증 확대
            page.click(".tab[data-tab='expense']")
            page.wait_for_timeout(500)
            collapsed = page.evaluate("() => Array.from(document.querySelectorAll('.date-acc')).every(a => !a.classList.contains('open'))")
            report["flows"].append({"step": "지출 날짜 아코디언 기본 접힘", "all_collapsed": collapsed})
            page.click(".month-nav-mini [data-action='month'][data-dir='-1']")
            page.wait_for_timeout(500)
            page.click(".date-head[data-date='2026-11-04']")
            page.wait_for_timeout(450)
            shot("07-expense-expanded")
            meta_before = page.inner_text(".receipt-line")
            report["flows"].append({"step": "영수증 썸네일 메타", "text": meta_before})
            menu_sums = page.evaluate("() => Array.from(document.querySelectorAll('.exp-card .item')).slice(0,6).map(r => r.innerText)")
            report["flows"].append({"step": "지출 항목 표시", "rows": [" / ".join(x.split()) for x in menu_sums]})
            page.click(".receipt-line")
            page.wait_for_selector("#zoom-img")
            page.wait_for_timeout(700)
            zoom_meta = page.inner_text("#zoom-meta")
            natural = page.evaluate("() => { const i=document.getElementById('zoom-img'); return [i.naturalWidth, i.naturalHeight]; }")
            w_before = page.evaluate("() => document.getElementById('zoom-img').getBoundingClientRect().width")
            page.click("[data-action='zoom-in']")
            page.wait_for_timeout(350)
            w_after = page.evaluate("() => document.getElementById('zoom-img').getBoundingClientRect().width")
            report["flows"].append({"step": "영수증 확대", "meta": zoom_meta, "natural": natural,
                                    "width_before": round(w_before), "width_after": round(w_after)})
            shot("08-receipt-zoom")
            page.click("#sheet-close")

            # 6) 지출 추가: 메뉴·옵션·배달비·할인 합계 34,000
            page.click("[data-action='add-expense']")
            page.wait_for_selector("form[data-form='expense']")
            page.fill("form[data-form='expense'] input[name='vendor']", "QA상점")
            page.fill(".menu-block[data-menu='0'] [name='menu-name']", "순살세트")
            page.fill(".menu-block[data-menu='0'] [name='menu-qty']", "1")
            page.fill(".menu-block[data-menu='0'] [name='menu-price']", "27000")
            page.click(".menu-block[data-menu='0'] [data-action='option-add']")
            page.wait_for_timeout(200)
            page.fill(".menu-block[data-menu='0'] .opt-row [name='opt-name']", "땡초치킨")
            page.fill(".menu-block[data-menu='0'] .opt-row [name='opt-qty']", "1")
            page.fill(".menu-block[data-menu='0'] .opt-row [name='opt-price']", "3000")
            page.click(".menu-block[data-menu='0'] [data-action='option-add']")
            page.wait_for_timeout(200)
            rows = page.query_selector_all(".menu-block[data-menu='0'] .opt-row")
            rows[1].query_selector("[name='opt-name']").fill("마늘간장치킨")
            rows[1].query_selector("[name='opt-qty']").fill("1")
            rows[1].query_selector("[name='opt-price']").fill("2000")
            page.click("[data-action='menu-add']")
            page.wait_for_timeout(200)
            page.fill(".menu-block[data-menu='1'] [name='menu-name']", "멕시감자")
            page.fill(".menu-block[data-menu='1'] [name='menu-price']", "3500")
            page.fill("#delivery-fee", "2000")
            page.check("#discount-check")
            page.fill("#discount-amount", "3500")
            page.dispatch_event("#discount-amount", "change")
            page.wait_for_timeout(300)
            total_label = page.inner_text("#expense-total")
            report["flows"].append({"step": "지출 합계 미리보기(34,000 기대)", "label": total_label})
            page.set_input_files("form[data-form='expense'] input[data-receipt-input]", str(receipt))
            page.wait_for_timeout(900)
            shot("09-expense-edit")
            page.click("form[data-form='expense'] button[type='submit']")
            page.wait_for_timeout(700)
            saved = page.evaluate("() => { const e = window.__bp.store.expenses().find(x=>x.vendor==='QA상점'); return e ? window.__bp.store.expenseTotal(e) : null; }")
            report["flows"].append({"step": "지출 저장 합계", "total": saved})
            shot("10-expense-after-add")

            # 7) 개인 납부 이력 팝업
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(400)
            page.click("[data-action='open-history']")
            page.wait_for_selector(".hist-head")
            page.wait_for_timeout(400)
            hist_title = page.inner_text(".hist-title-row")
            page.click(".hist-year [data-action='hist-year'][data-year='2025']")
            page.wait_for_timeout(300)
            hist_2025 = page.inner_text(".hist-list")
            report["flows"].append({"step": "개인 이력 팝업", "title": hist_title.replace("\n", " / "), "y2025": hist_2025.replace("\n", " / ")})
            shot("11-history-popup")
            page.click("#sheet-close")

            # 8) 공지 + 계좌 복사
            page.click(".tab[data-tab='notices']")
            page.wait_for_timeout(400)
            page.click(".notice-row.pinned")
            page.wait_for_selector(".account-box")
            page.wait_for_timeout(300)
            shot("12-notice-account")
            page.click("#sheet-close")

            # 9) 악보함 폴더 안 뒤로가기
            page.click(".tab[data-tab='music']")
            page.wait_for_timeout(900)
            page.click(".tree-item[data-action='music-open']")
            page.wait_for_timeout(700)
            has_back = page.evaluate("() => !!document.querySelector('.music-back')")
            report["flows"].append({"step": "악보함 폴더 뒤로가기 버튼", "visible": has_back})
            shot("13-music-folder")
            page.click(".music-back")
            page.wait_for_timeout(600)
            report["flows"].append({"step": "뒤로가기 후 루트", "path": page.evaluate("window.__bp.ui.musicPath.length")})

            # 10) 멤버 역할
            page.evaluate("() => { localStorage.setItem('bluepocket.settings', JSON.stringify(Object.assign(JSON.parse(localStorage.getItem('bluepocket.settings')||'{}'), { scale:'1.0' }))); }")
            page.goto(f"{base}/index.html?role=member")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(600)
            member_home = page.inner_text("#view")
            report["flows"].append({
                "step": "멤버 홈",
                "own_dues": "월 정기회비" in member_home,
                "unpaid_months": "미납 월" in member_home,
                "no_other_names": "멤버A" not in member_home,
            })
            shot("14-member-home")
            for tab in ["dues", "expense", "notices", "music", "manage"]:
                page.click(f".tab[data-tab='{tab}']")
                page.wait_for_timeout(550)
                shot(f"14-member-{tab}")
            denied = page.evaluate("window.__bp.tryUnauthorizedWrite()")
            report["flows"].append({"step": "멤버 직접 쓰기 시도", "result": denied})

            # 11) 승인 대기 / 이용 제한
            for role in ["pending", "blocked"]:
                page.goto(f"{base}/index.html?role={role}")
                page.wait_for_timeout(700)
                title = page.inner_text("#blocked-title")
                body = page.inner_text("#blocked-text")
                app_hidden = page.evaluate("document.getElementById('app').hidden")
                report["flows"].append({"step": f"{role} 화면", "title": title, "body": body, "app_hidden": app_hidden})
                shot(f"15-{role}")
                page.click("#btn-blocked-back")
                page.wait_for_timeout(400)
                report["flows"].append({"step": f"{role} 확인 → 로그인", "gate": page.evaluate("!document.getElementById('gate').hidden")})

            # 12) 배율별 가로 넘침 (총무, 라이트/다크)
            for theme in ["dark", "light"]:
                page.goto(f"{base}/index.html")
                page.evaluate(
                    "(t) => { localStorage.setItem('bluepocket.settings', JSON.stringify({ theme: t, scale: '1.0' })); }",
                    theme)
                for scale in ["1.0", "1.1", "1.2", "1.3"]:
                    page.goto(f"{base}/index.html?role=treasurer")
                    page.wait_for_selector(".hero")
                    page.evaluate(
                        "(s) => { const c = JSON.parse(localStorage.getItem('bluepocket.settings') || '{}'); c.scale = s; localStorage.setItem('bluepocket.settings', JSON.stringify(c)); }",
                        scale)
                    page.goto(f"{base}/index.html?role=treasurer")
                    page.wait_for_selector(".hero")
                    page.wait_for_timeout(450)
                    for tab in TABS:
                        page.click(f".tab[data-tab='{tab}']")
                        page.wait_for_timeout(420)
                        m = page.evaluate("""() => {
                          const de = document.documentElement;
                          const over = [];
                          document.querySelectorAll('#view *, .topbar *, .tabbar *, .action-bar *, .sheet *').forEach(el => {
                            const r = el.getBoundingClientRect();
                            if (r.width > 0 && r.right > de.clientWidth + 1.5) over.push((el.className && String(el.className).slice(0,30) || el.tagName) + ':' + Math.round(r.right));
                          });
                          return { scrollW: de.scrollWidth, clientW: de.clientWidth, over: over.slice(0, 4) };
                        }""")
                        report["overflow"].append({"theme": theme, "scale": scale, "tab": tab, **m})
                    if scale in ("1.2", "1.3"):
                        page.click(".tab[data-tab='home']")
                        page.wait_for_timeout(450)
                        shot(f"16-{theme}-scale-{scale}-home")
                        page.click(".tab[data-tab='expense']")
                        page.wait_for_timeout(450)
                        shot(f"16-{theme}-scale-{scale}-expense")
                        # 130%에서 입금 시트 가로 넘침 확인
                        page.click(".tab[data-tab='dues']")
                        page.wait_for_timeout(400)
                        page.click("#action-bar [data-action='add-payment']")
                        page.wait_for_selector("form[data-form='payment']")
                        page.wait_for_timeout(450)
                        sm = page.evaluate("""() => {
                          const de = document.documentElement;
                          const over = [];
                          document.querySelectorAll('#sheet *').forEach(el => {
                            const r = el.getBoundingClientRect();
                            if (r.width > 0 && r.right > de.clientWidth + 1.5) over.push((el.className && String(el.className).slice(0,30) || el.tagName) + ':' + Math.round(r.right));
                          });
                          return { scrollW: de.scrollWidth, clientW: de.clientWidth, over: over.slice(0, 4) };
                        }""")
                        report["overflow"].append({"theme": theme, "scale": scale, "tab": "payment-sheet", **sm})
                        shot(f"16-{theme}-scale-{scale}-payment")
                        page.click("#sheet-close")

            # 13) 라이트 홈/지출
            page.goto(f"{base}/index.html")
            page.evaluate("() => { localStorage.setItem('bluepocket.settings', JSON.stringify({ theme:'light', scale:'1.0' })); }")
            page.goto(f"{base}/index.html?role=treasurer")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(500)
            shot("17-light-home")

            browser.close()
    finally:
        httpd.shutdown()

    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({"flows": report["flows"], "page_errors": report["page_errors"]}, ensure_ascii=False, indent=2))
    bad = [o for o in report["overflow"] if o["scrollW"] - o["clientW"] > 1 or o["over"]]
    print("\n가로 넘침:", "없음" if not bad else json.dumps(bad, ensure_ascii=False, indent=1))
    print("콘솔 경고/오류:", report.get("console"))
    if bad or report["page_errors"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
