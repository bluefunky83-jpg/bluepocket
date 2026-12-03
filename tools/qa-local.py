#!/usr/bin/env python3
"""
로컬 브라우저 QA — 화면 캡처 + 가로 넘침 측정 + 주요 흐름 클릭.
  LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-local.py
결과물: tools/.out/qa/*.png, tools/.out/qa/report.json
"""
import functools
import http.server
import json
import pathlib
import socket
import threading

from PIL import Image, ImageDraw, ImageFont

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "tools" / ".out" / "qa"
OUT.mkdir(parents=True, exist_ok=True)

TABS = ["home", "dues", "expense", "music", "manage"]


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
    d.text((60, 60), "SAMPLE RECEIPT 2026-11-04", fill=(20, 30, 50))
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
    report = {"shots": [], "overflow": [], "flows": []}

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                      is_mobile=True, has_touch=True, locale="ko-KR", service_workers="block")
            page = ctx.new_page()
            page.on("console", lambda m: report.setdefault("console", []).append(f"{m.type}: {m.text}") if m.type in ("error", "warning") else None)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))

            def shot(name):
                path = OUT / f"{name}.png"
                page.screenshot(path=str(path))
                report["shots"].append(str(path.relative_to(ROOT)))

            # 1) 게이트
            page.goto(f"{base}/index.html")
            page.wait_for_selector("[data-action='pick-role']")
            page.wait_for_timeout(600)
            shot("01-gate")

            # 2) 총무 역할 진입
            page.click("[data-action='pick-role'][data-role='treasurer']")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(400)
            shot("02-home-treasurer")

            # 3) 각 탭
            for i, tab in enumerate(TABS):
                page.click(f".tab[data-tab='{tab}']")
                page.wait_for_timeout(500)
                shot(f"03-{i}-{tab}")

            # 4) 입금 기록 시트
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(300)
            page.click("[data-action='add-payment']")
            page.wait_for_selector("form[data-form='payment']")
            page.wait_for_timeout(300)
            shot("04-payment-sheet")
            page.fill("form[data-form='payment'] input[name='amount']", "18000")
            page.click("form[data-form='payment'] button[type='submit']")
            page.wait_for_timeout(500)
            after_add = page.evaluate("window.__bp.store.compute().incomeTotal")
            report["flows"].append({"step": "입금 추가", "incomeTotal": after_add})
            shot("05-dues-after-add")

            # 5) 지출 + 영수증 리사이즈
            page.click(".tab[data-tab='expense']")
            page.wait_for_timeout(400)
            page.click("[data-action='add-expense']")
            page.wait_for_selector("form[data-form='expense']")
            page.fill("form[data-form='expense'] input[name='vendor']", "QA상점")
            rows = page.query_selector_all(".exp-item")
            rows[0].query_selector("[name='item-name']").fill("세트")
            rows[0].query_selector("[name='item-qty']").fill("2")
            rows[0].query_selector("[name='item-price']").fill("9000")
            page.wait_for_timeout(200)
            total_label = page.inner_text("#expense-total")
            report["flows"].append({"step": "지출 합계 미리보기", "label": total_label})
            page.set_input_files("form[data-form='expense'] input[data-receipt-input]", str(receipt))
            page.wait_for_timeout(900)
            shot("06-expense-receipt")
            meta = page.evaluate("""() => {
              const img = document.querySelector('#receipt-slot img');
              return { text: document.querySelector('#receipt-slot').innerText, w: img ? img.naturalWidth : null, h: img ? img.naturalHeight : null };
            }""")
            report["flows"].append({"step": "영수증 리사이즈", "meta": meta})
            page.check("#readable-check")
            page.click("form[data-form='expense'] button[type='submit']")
            page.wait_for_timeout(600)
            shot("07-expense-after-add")

            # 6) XLSX 다운로드
            page.click(".tab[data-tab='manage']")
            page.wait_for_timeout(400)
            with page.expect_download() as dl_info:
                page.click("[data-action='export-xlsx']")
            dl = dl_info.value
            xlsx_path = OUT / "export.xlsx"
            dl.save_as(str(xlsx_path))
            report["flows"].append({"step": "XLSX 다운로드", "file": dl.suggested_filename, "bytes": xlsx_path.stat().st_size})

            # 7) 권한 차단(스토어 가드)
            page.click(".tab[data-tab='manage']")
            page.wait_for_timeout(200)
            page.click("[data-action='switch-role']")
            page.wait_for_selector("#sheet [data-action='pick-role']")
            page.click("#sheet [data-role='member']")
            page.wait_for_timeout(500)
            denied = page.evaluate("window.__bp.tryUnauthorizedWrite()")
            report["flows"].append({"step": "뷰어 직접 쓰기 시도", "result": denied})
            shot("08-member-home")
            member_manage_text = ""
            page.click(".tab[data-tab='manage']")
            page.wait_for_timeout(400)
            member_manage_text = page.inner_text("#view")
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(300)
            member_dues_text = page.inner_text("#view")
            report["flows"].append({
                "step": "뷰어 화면 노출 점검",
                "has_add_button": "입금 기록" in member_dues_text,
                "has_personal_totals": "개인 누계" in member_dues_text,
                "has_member_admin": "멤버 관리" in member_manage_text,
            })
            shot("09-member-dues")
            page.click(".tab[data-tab='manage']")
            page.wait_for_timeout(300)
            shot("10-member-manage")

            # 8) 승인 대기/차단
            page.evaluate("window.__bp.store.setRole('pending')")
            page.goto(f"{base}/index.html?role=pending")
            page.wait_for_timeout(600)
            shot("11-pending-blocked")
            blocked_text = page.inner_text("#blocked")
            report["flows"].append({"step": "승인 대기 화면", "text": blocked_text.strip()[:80]})

            page.goto(f"{base}/index.html?role=blocked")
            page.wait_for_timeout(500)
            shot("12-blocked")

            # 9) 배율별 가로 넘침 (모든 탭)
            page.goto(f"{base}/index.html?role=treasurer")
            page.wait_for_selector(".hero")
            for scale in ["1.0", "1.1", "1.2", "1.3"]:
                page.evaluate(
                    "(s) => { const cur = JSON.parse(localStorage.getItem('bluepocket.settings') || '{}');"
                    " cur.scale = s; localStorage.setItem('bluepocket.settings', JSON.stringify(cur)); }", scale)
                page.reload()
                page.wait_for_selector(".hero")
                page.wait_for_timeout(350)
                for tab in TABS:
                    page.click(f".tab[data-tab='{tab}']")
                    page.wait_for_timeout(450)
                    m = page.evaluate("""() => {
                      const de = document.documentElement;
                      const over = [];
                      document.querySelectorAll('#view *, .topbar *, .tabbar *').forEach(el => {
                        const r = el.getBoundingClientRect();
                        if (r.width > 0 && r.right > de.clientWidth + 1.5) over.push((el.className || el.tagName) + ':' + Math.round(r.right));
                      });
                      return { scrollW: de.scrollWidth, clientW: de.clientWidth, over: over.slice(0, 4) };
                    }""")
                    report["overflow"].append({"scale": scale, "tab": tab, **m})
                if scale in ("1.2", "1.3"):
                    shot(f"13-scale-{scale}-home")
                    page.click(".tab[data-tab='expense']")
                    page.wait_for_timeout(400)
                    shot(f"14-scale-{scale}-expense")

            # 10) 라이트 테마
            page.evaluate("() => { const c = JSON.parse(localStorage.getItem('bluepocket.settings')||'{}'); c.theme='light'; c.scale='1.0'; localStorage.setItem('bluepocket.settings', JSON.stringify(c)); }")
            page.reload()
            page.wait_for_selector(".hero")
            page.wait_for_timeout(400)
            shot("15-light-home")

            report["page_errors"] = errors
            browser.close()
    finally:
        httpd.shutdown()

    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({k: report[k] for k in ("flows", "page_errors")}, ensure_ascii=False, indent=2))
    bad = [o for o in report["overflow"] if o["scrollW"] - o["clientW"] > 1 or o["over"]]
    print("\n가로 넘침:", "없음" if not bad else json.dumps(bad, ensure_ascii=False, indent=1))
    print("콘솔 경고/오류:", report.get("console"))
    if bad or errors:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
