#!/usr/bin/env python3
"""
라이브(GitHub Pages) 원격 검수 — v0.3.0.
  360/390px · 100~130% · 다크/라이트 · 6탭 · 공지 인라인 · 특별모임 · 인수인계 · 백업 · 콘솔/네트워크 오류.
  LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-remote.py [base-url]
결과물: tools/.out/remote/*.png, report.json
"""
import json
import pathlib
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "tools" / ".out" / "remote"
OUT.mkdir(parents=True, exist_ok=True)
BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://bluefunky83-jpg.github.io/bluepocket").rstrip("/")
TABS = ["home", "dues", "expense", "notices", "music", "manage"]


def main():
    from playwright.sync_api import sync_playwright

    report = {"base": BASE, "shots": [], "checks": [], "flows": [], "overflow": [],
              "console": [], "page_errors": [], "http_errors": []}

    def ok(name, cond, detail=""):
        report["checks"].append({"name": name, "ok": bool(cond), "detail": str(detail)})

    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                  is_mobile=True, has_touch=True, locale="ko-KR")
        page = ctx.new_page()
        page.on("console", lambda m: report["console"].append(f"{m.type}: {m.text}") if m.type in ("error", "warning") else None)
        page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
        page.on("response", lambda r: report["http_errors"].append(f"{r.status} {r.url}") if r.status >= 400 else None)

        def shot(name):
            path = OUT / f"{name}.png"
            page.screenshot(path=str(path))
            report["shots"].append(str(path.relative_to(ROOT)))

        # 게이트
        page.goto(f"{BASE}/index.html")
        page.wait_for_selector("[data-action='pick-role']")
        page.wait_for_timeout(800)
        ok("라이브 버전 v0.3.0", page.inner_text("#gate-version") == "v0.3.0", page.inner_text("#gate-version"))
        shot("01-gate")

        page.click("[data-action='pick-role'][data-role='treasurer']")
        page.wait_for_selector(".hero")
        page.wait_for_timeout(1200)
        sw = page.evaluate("async () => { const r = await navigator.serviceWorker.getRegistration(); return r ? (r.active ? 'active' : 'registered') : 'none'; }")
        ok("서비스 워커 등록", sw in ("active", "registered"), sw)
        home = page.inner_text("#view")
        ok("홈: 연간 2줄·생일 없음", "연간 총수입" in home and "연간 총지출" in home and "생일" not in home)
        shot("02-home")

        for tab in TABS:
            page.click(f".tab[data-tab='{tab}']")
            page.wait_for_timeout(600)
            shot(f"03-{tab}")

        # 회비: 8월 M03 헤더 35,000
        page.click(".tab[data-tab='dues']")
        page.wait_for_timeout(500)
        for _ in range(4):
            page.click(".month-nav-mini [data-action='month'][data-dir='-1']")
            page.wait_for_timeout(280)
        acc = page.locator(".acc", has=page.locator(".acc-title", has_text="멤버C")).first
        amt = acc.locator(".acc-amt").inner_text()
        ok("8월 멤버C 헤더 35,000", amt.replace(",", "").replace("원", "") == "35000", amt)
        ev_acc = page.locator(".acc", has=page.locator("[data-action='toggle-event']")).first
        ok("특별모임 기본 접힘", "open" not in (ev_acc.get_attribute("class") or ""))
        ev_acc.locator("[data-action='toggle-event']").click()
        page.wait_for_timeout(400)
        ok("특별모임 참석자 전체 표시", ev_acc.locator(".attend-row").count() >= 5, ev_acc.locator(".attend-row").count())
        shot("04-dues-events")

        # 공지 인라인
        page.click(".tab[data-tab='notices']")
        page.wait_for_timeout(500)
        pinned = page.locator(".notice-item.pinned").first
        ok("공지 상세 기본 접힘", pinned.locator(".notice-detail").is_hidden())
        pinned.locator("[data-action='toggle-notice']").click()
        page.wait_for_timeout(350)
        ok("공지 인라인 펼침", pinned.locator(".notice-detail").is_visible() and page.locator("#sheet").is_hidden())
        shot("05-notices")

        # 관리: 거절·백업
        page.click(".tab[data-tab='manage']")
        page.wait_for_timeout(500)
        own = page.locator(".row", has=page.locator(".row-title", has_text="멤버A")).first
        ok("현 총무 탈퇴 버튼 없음", own.locator("[data-action='leave-member']").count() == 0)
        page.locator("[data-action='reject-member']").first.click()
        page.wait_for_selector("#reject-reason")
        page.fill("#reject-reason", "원격 QA 사유")
        page.click("[data-action='confirm-reject']")
        page.wait_for_timeout(600)
        ok("거절 이력 내부 보존", "가입 거절 이력" in page.inner_text("#view") and "원격 QA 사유" in page.inner_text("#view"))

        with page.expect_download() as d1:
            page.click("[data-action='export-json']")
        js = OUT / "export.json"
        d1.value.save_as(str(js))
        data = json.loads(js.read_text(encoding="utf-8"))
        ok("전체 JSON 스키마 2", data.get("schemaVersion") == 2 and "rejections" in data)
        with page.expect_download() as d2:
            page.click("[data-action='export-zip']")
        zp = OUT / "export.zip"
        d2.value.save_as(str(zp))
        with zipfile.ZipFile(zp) as z:
            names = z.namelist()
        ok("ZIP에 snapshot·manifest", "snapshot.json" in names and "manifest.json" in names, names)
        shot("06-manage")

        # 인수인계(모의)
        page.click("[data-action='open-sheet'][data-sheet='handover']")
        page.wait_for_selector("#handover-to")
        page.select_option("#handover-to", "M02")
        page.check("#handover-consent")
        page.check("#handover-drive")
        page.click("[data-action='start-handover']")
        page.wait_for_timeout(2600)
        ok("모의 인수인계 성공", "인수인계를 마쳤습니다" in page.inner_text("#handover-out"))
        page.wait_for_timeout(1400)
        ok("인수인계 후 멤버 화면", page.inner_text("#topbar-role") == "멤버", page.inner_text("#topbar-role"))
        shot("07-handover")

        # 멤버 화면
        page.evaluate("() => localStorage.clear()")
        page.goto(f"{BASE}/index.html?role=member")
        page.wait_for_selector(".hero")
        page.wait_for_timeout(800)
        mh = page.inner_text("#view")
        ok("멤버: 다른 이름 없음", "멤버A" not in mh)
        ok("멤버 쓰기 가드", page.evaluate("window.__bp.tryUnauthorizedWrite()") == "DENIED:FORBIDDEN")
        shot("08-member")

        # 승인 대기/차단
        for role, want, body in [("pending", "가입 승인 대기 중입니다", "가입 승인 후 앱을 이용하실 수 있습니다."),
                                 ("blocked", "접근이 제한되었습니다", "이용 권한이 없는 계정입니다.\n단장님께 문의해 주세요.")]:
            page.goto(f"{BASE}/index.html?role={role}")
            page.wait_for_timeout(700)
            ok(f"{role} 문구", page.inner_text("#blocked-title") == want and page.inner_text("#blocked-text").strip() == body,
               page.inner_text("#blocked-title") + " / " + page.inner_text("#blocked-text").replace("\n", "|"))
            ok(f"{role} 앱 숨김", page.evaluate("document.getElementById('app').hidden && document.getElementById('tabbar').offsetParent === null"))
            shot(f"09-{role}")

        # 배율·테마·폭
        for width in (360, 390):
            page.set_viewport_size({"width": width, "height": 800})
            for theme in ("dark", "light"):
                for scale in ("1.0", "1.1", "1.2", "1.3"):
                    page.goto(f"{BASE}/index.html")
                    page.evaluate("([t, s]) => localStorage.setItem('bluepocket.settings', JSON.stringify({ theme: t, scale: s }))", [theme, scale])
                    page.goto(f"{BASE}/index.html?role=treasurer")
                    page.wait_for_selector(".hero")
                    page.wait_for_timeout(350)
                    for tab in TABS:
                        page.click(f".tab[data-tab='{tab}']")
                        page.wait_for_timeout(250)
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
                        page.wait_for_timeout(300)
                        shot(f"10-{theme}-{scale}-home")

        browser.close()

    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    bad = [o for o in report["overflow"] if o["scrollW"] - o["clientW"] > 1 or o["over"]]
    failed = [x for x in report["checks"] if not x["ok"]]
    print(json.dumps({"base": BASE, "failed": failed, "page_errors": report["page_errors"], "http_errors": report["http_errors"]},
                     ensure_ascii=False, indent=2))
    print("\n가로 넘침:", "없음" if not bad else json.dumps(bad, ensure_ascii=False, indent=1))
    print("콘솔 경고/오류:", report["console"][:10])
    if bad or report["page_errors"] or failed or report["http_errors"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
