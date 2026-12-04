#!/usr/bin/env python3
"""
로컬 브라우저 QA (v0.3.0) — 2차 UI·흐름 검증 + 배율별 가로 넘침.
  LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-local.py
결과물: tools/.out/qa/*.png, tools/.out/qa/report.json
"""
import functools
import http.server
import json
import pathlib
import socket
import threading
import zipfile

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
    report = {"shots": [], "flows": [], "checks": [], "overflow": [], "console": [], "page_errors": []}

    def ok(name, cond, detail=""):
        report["checks"].append({"name": name, "ok": bool(cond), "detail": str(detail)})

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                      is_mobile=True, has_touch=True, locale="ko-KR", service_workers="block")
            ctx.grant_permissions(["clipboard-read", "clipboard-write"])
            page = ctx.new_page()
            page.on("console", lambda m: report["console"].append(f"{m.type}: {m.text}") if m.type in ("error", "warning") else None)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))

            def shot(name, full=False):
                path = OUT / f"{name}.png"
                page.screenshot(path=str(path), full_page=full)
                report["shots"].append(str(path.relative_to(ROOT)))

            # 1) 게이트
            page.goto(f"{base}/index.html")
            page.wait_for_selector("[data-action='pick-role']")
            page.wait_for_timeout(500)
            ok("게이트 버전 v0.3.0", page.inner_text("#gate-version") == "v0.3.0", page.inner_text("#gate-version"))
            shot("01-gate")

            # 2) 총무 홈
            page.click("[data-action='pick-role'][data-role='treasurer']")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(500)
            home_text = page.inner_text("#view")
            ok("홈: 생일 배너 없음", "생일" not in home_text)
            ok("홈: 연간 수입·지출 표시", "연간 총수입" in home_text and "연간 총지출" in home_text)
            lines = page.evaluate("""() => Array.from(document.querySelectorAll('.hero-annual .annual-row')).map(r => {
              const a = r.querySelector('span').getBoundingClientRect(); const b = r.querySelector('b').getBoundingClientRect();
              return { sameLine: Math.abs((a.top + a.height/2) - (b.top + b.height/2)) < 6, label: r.querySelector('span').textContent };
            })""")
            ok("잔액 카드 우측 정확히 2줄", len(lines) == 2, lines)
            ok("라벨·금액 같은 줄", all(x["sameLine"] for x in lines), lines)
            shot("02-home-treasurer")

            for i, tab in enumerate(TABS):
                page.click(f".tab[data-tab='{tab}']")
                page.wait_for_timeout(600)
                shot(f"03-{i}-{tab}")

            # 3) 회비: 선택 월 헤더 금액
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(400)
            for _ in range(4):  # 12월 → 8월
                page.click(".month-nav-mini [data-action='month'][data-dir='-1']")
                page.wait_for_timeout(300)
            acc = page.locator(".acc", has=page.locator(".acc-title", has_text="멤버C")).first
            header_amt = acc.locator(".acc-amt").inner_text()
            ok("8월 멤버C 헤더 = 20,000 + 15,000", header_amt.replace(",", "").replace("원", "") == "35000", header_amt)
            acc.locator(".acc-head").click()
            page.wait_for_timeout(350)
            body = acc.inner_text()
            ok("펼친 상세는 선택 월 기록만", "8월 정기 회비" in body and "8월 비정기 모임" in body and "1월 정기 회비" not in body)
            ok("상세에 실제 입금일·수정 버튼", "2026.08" in body and acc.locator("[data-action='edit-payment']").count() >= 2, body[:80])
            shot("04-dues-month-accordion")

            # 4) 특별모임 아코디언 기본 접힘 + 참석자 상세
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(300)
            closed = page.evaluate("() => Array.from(document.querySelectorAll('.acc')).filter(a => a.querySelector('[data-action=\\'toggle-event\\']')).every(a => !a.classList.contains('open'))")
            ok("특별모임 기본 접힘", closed)
            ev_acc = page.locator(".acc", has=page.locator("[data-action='toggle-event']")).first
            ev_acc.locator("[data-action='toggle-event']").click()
            page.wait_for_timeout(350)
            rows = ev_acc.locator(".attend-row").count()
            ok("펼치면 전체 참석자 표시", rows >= 5, rows)
            ok("연필은 수정 전용(별도 버튼)", ev_acc.locator("[data-action='edit-event']").count() == 1)
            page.screenshot(path=str(OUT / "05-event-attendees.png"))
            report["shots"].append("tools/.out/qa/05-event-attendees.png")

            # 5) 공지: 고정 배경·인라인 아코디언
            page.click(".tab[data-tab='notices']")
            page.wait_for_timeout(400)
            pinned = page.locator(".notice-item.pinned").first
            box = pinned.bounding_box()
            content = page.locator(".notice-list").bounding_box()
            ok("고정 공지 좌우 여백 균등", abs(box["x"] - content["x"]) < 2 and abs((content["x"] + content["width"]) - (box["x"] + box["width"])) < 2,
               {"pinned": box, "list": content})
            ok("공지 상세는 기본 접힘", pinned.locator(".notice-detail").is_hidden())
            pinned.locator(".notice-head, [data-action='toggle-notice']").first.click()
            page.wait_for_timeout(350)
            ok("공지 상세 인라인 펼침", pinned.locator(".notice-detail").is_visible())
            ok("공지는 시트가 아니라 인라인", page.locator("#sheet").is_hidden())
            ok("계좌번호 복사 버튼", pinned.locator("[data-action='copy-account']").count() == 1)
            pinned.locator("[data-action='copy-account']").click()
            page.wait_for_timeout(300)
            ok("복사 피드백 토스트", "복사" in page.inner_text("#toast"))
            shot("06-notice-inline")

            # 6) 악보 공지 [악보함 바로가기]
            page.click(".tab[data-tab='music']")
            page.wait_for_timeout(900)
            has_banner = page.locator(".music-banner").count() == 1
            ok("새 악보 배너 표시", has_banner)
            if has_banner:
                page.locator("[data-action='music-refresh-banner']").click()
                page.wait_for_timeout(1200)
                ok("바로가기 후 악보함 배너 해제", page.locator(".music-banner").count() == 0)
                ok("악보함 탭 유지", page.locator(".tab[data-tab='music'].active").count() == 1)
            shot("07-music-after-refresh")

            # 7) 관리: 현 총무 탈퇴 버튼 없음 / 거절
            page.click(".tab[data-tab='manage']")
            page.wait_for_timeout(500)
            manage = page.inner_text("#view")
            own_row = page.locator(".row", has=page.locator(".row-title", has_text="멤버A")).first
            ok("현 총무 본인 탈퇴 버튼 없음", own_row.locator("[data-action='leave-member']").count() == 0, manage[:40])
            ok("승인 대기 거절 버튼", page.locator("[data-action='reject-member']").count() == 1)
            page.locator("[data-action='reject-member']").first.click()
            page.wait_for_selector("#reject-reason")
            page.fill("#reject-reason", "QA 사유: 활동 이력 확인 필요")
            page.click("[data-action='confirm-reject']")
            page.wait_for_timeout(600)
            manage2 = page.inner_text("#view")
            ok("거절 후 내부 이력 표시", "가입 거절 이력" in manage2 and "QA 사유" in manage2)
            ok("거절 후 승인 대기에서 사라짐", page.locator("[data-action='reject-member']").count() == 0)
            shot("08-manage-reject")

            # 8) 백업: XLSX / JSON / ZIP
            with page.expect_download() as d1:
                page.click("[data-action='export-xlsx']")
            xlsx = OUT / "export.xlsx"
            d1.value.save_as(str(xlsx))
            with page.expect_download() as d2:
                page.click("[data-action='export-json']")
            js = OUT / "export.json"
            d2.value.save_as(str(js))
            with page.expect_download() as d3:
                page.click("[data-action='export-zip']")
            zp = OUT / "export.zip"
            d3.value.save_as(str(zp))
            data = json.loads(js.read_text(encoding="utf-8"))
            ok("전체 JSON 백업 스키마", data.get("schemaVersion") == 2 and "rejections" in data and "handovers" in data, list(data.keys())[:8])
            with zipfile.ZipFile(zp) as z:
                names = z.namelist()
            ok("ZIP 백업: snapshot+manifest 포함", "snapshot.json" in names and "manifest.json" in names, names)
            ok("ZIP 백업: 구조 확인", "snapshot.json" in names and "manifest.json" in names, names)

            # 9) 인수인계(검수용 모의) A→B
            page.click("[data-action='open-sheet'][data-sheet='handover']")
            page.wait_for_selector("#handover-to")
            page.select_option("#handover-to", "M02")
            page.check("#handover-consent")
            page.check("#handover-drive")
            page.click("[data-action='start-handover']")
            page.wait_for_timeout(2500)
            out_text = page.inner_text("#handover-out") if page.locator("#handover-out").count() else ""
            ok("모의 인수인계 성공 표시", "인수인계를 마쳤습니다" in out_text, out_text[:120])
            shot("09-handover-done")
            page.wait_for_timeout(1400)
            top_role = page.inner_text("#topbar-role")
            ok("인수인계 후 일반 멤버 화면", top_role == "멤버", top_role)
            ok("인수인계 후 총무 전용 버튼 없음", page.locator("[data-action='export-xlsx']").count() == 0)

            # 10) 샘플 초기화 후 멤버 화면
            page.evaluate("() => localStorage.clear()")
            page.goto(f"{base}/index.html?role=member")
            page.wait_for_selector(".hero")
            page.wait_for_timeout(600)
            mh = page.inner_text("#view")
            ok("멤버 홈: 다른 멤버 이름 없음", "멤버A" not in mh)
            ok("멤버 홈: 미납 월 표시", "미납 월" in mh)
            shot("10-member-home")
            page.click(".tab[data-tab='dues']")
            page.wait_for_timeout(500)
            ok("멤버 특별모임: 수정 버튼 없음", page.locator("[data-action='edit-event']").count() == 0)
            page.click(".tab[data-tab='expense']")
            page.wait_for_timeout(500)
            ok("멤버 지출: 수정/삭제 없음", page.locator("[data-action='edit-expense']").count() == 0)

            # 11) 승인 대기/이용 제한
            for role, want in [("pending", ("가입 승인 대기 중입니다", "가입 승인 후 앱을 이용하실 수 있습니다.")),
                               ("blocked", ("접근이 제한되었습니다", "이용 권한이 없는 계정입니다.\n단장님께 문의해 주세요."))]:
                page.goto(f"{base}/index.html?role={role}")
                page.wait_for_timeout(700)
                title = page.inner_text("#blocked-title")
                body = page.inner_text("#blocked-text")
                hidden = page.evaluate("document.getElementById('app').hidden && document.getElementById('tabbar').offsetParent === null")
                ok(f"{role}: 제목/본문 정확", title == want[0] and body.strip() == want[1], f"{title} / {body!r}")
                ok(f"{role}: 앱·탭 숨김", hidden)
                shot(f"11-{role}")
                page.click("#btn-blocked-back")
                page.wait_for_timeout(400)
                ok(f"{role}: 확인 → 로그인", page.evaluate("!document.getElementById('gate').hidden"))

            # 12) 360/390 · 100~130% · 다크/라이트 가로 넘침
            for width in (360, 390):
                page.set_viewport_size({"width": width, "height": 800})
                for theme in ("dark", "light"):
                    for scale in ("1.0", "1.1", "1.2", "1.3"):
                        page.goto(f"{base}/index.html")
                        page.evaluate("([t, s]) => localStorage.setItem('bluepocket.settings', JSON.stringify({ theme: t, scale: s }))", [theme, scale])
                        page.goto(f"{base}/index.html?role=treasurer")
                        page.wait_for_selector(".hero")
                        page.wait_for_timeout(350)
                        for tab in TABS:
                            page.click(f".tab[data-tab='{tab}']")
                            page.wait_for_timeout(260)
                            m = page.evaluate("""() => {
                              const de = document.documentElement; const over = [];
                              document.querySelectorAll('#view *, .topbar *, .tabbar *, .action-bar *').forEach(el => {
                                const r = el.getBoundingClientRect();
                                if (r.width > 0 && r.right > de.clientWidth + 1.5) over.push((el.className && String(el.className).slice(0,30) || el.tagName) + ':' + Math.round(r.right));
                              });
                              return { scrollW: de.scrollWidth, clientW: de.clientWidth, over: over.slice(0, 4) };
                            }""")
                            report["overflow"].append({"width": width, "theme": theme, "scale": scale, "tab": tab, **m})
                        if width == 390 and scale in ("1.2", "1.3"):
                            page.click(".tab[data-tab='home']")
                            page.wait_for_timeout(280)
                            shot(f"12-{theme}-{scale}-home")

            # 13) 영수증 업로드·500px 비율 유지(빠른 확인)
            page.set_viewport_size({"width": 390, "height": 844})
            page.goto(f"{base}/index.html")
            page.evaluate("() => localStorage.clear()")
            page.goto(f"{base}/index.html?role=treasurer")
            page.wait_for_selector(".hero")
            page.click(".tab[data-tab='expense']")
            page.wait_for_timeout(500)
            page.click("[data-action='add-expense']")
            page.wait_for_selector("form[data-form='expense']")
            page.fill("form[data-form='expense'] input[name='vendor']", "QA상점")
            page.fill(".menu-block[data-menu='0'] [name='menu-name']", "순살세트")
            page.fill(".menu-block[data-menu='0'] [name='menu-price']", "27000")
            page.set_input_files("form[data-form='expense'] input[data-receipt-input]", str(receipt))
            page.wait_for_timeout(1200)
            slots = page.inner_text("#receipt-slot")
            ok("영수증 가로 500px 리사이즈", "500 ×" in slots, slots[:60])
            shot("13-receipt-edit")
            page.click("form[data-form='expense'] button[type='submit']")
            page.wait_for_timeout(700)
            saved = page.evaluate("() => { const e = window.__bp.store.expenses().find(x => x.vendor === 'QA상점'); return e ? { total: window.__bp.store.expenseTotal(e), receipt: e.receipt } : null; }")
            ok("지출 저장 + 영수증 메타", saved and saved["total"] == 27000 and saved["receipt"] and saved["receipt"]["width"] == 500, saved)
            page.click(".tab[data-tab='manage']")
            page.wait_for_timeout(400)
            with page.expect_download() as d4:
                page.click("[data-action='export-zip']")
            zp2 = OUT / "export-with-receipt.zip"
            d4.value.save_as(str(zp2))
            with zipfile.ZipFile(zp2) as z:
                names2 = z.namelist()
            ok("ZIP 백업: 실제 영수증 JPEG 포함", any(n.startswith("receipts/") and n.endswith(".jpg") for n in names2), names2)

            browser.close()
    finally:
        httpd.shutdown()

    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    bad = [o for o in report["overflow"] if o["scrollW"] - o["clientW"] > 1 or o["over"]]
    failed = [x for x in report["checks"] if not x["ok"]]
    print(json.dumps({"checks": report["checks"], "failed": failed, "page_errors": report["page_errors"]}, ensure_ascii=False, indent=2))
    print("\n가로 넘침:", "없음" if not bad else json.dumps(bad, ensure_ascii=False, indent=1))
    print("콘솔 경고/오류:", report.get("console"))
    if bad or report["page_errors"] or failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
