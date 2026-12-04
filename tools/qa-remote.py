#!/usr/bin/env python3
"""
라이브(GitHub Pages) 원격 검수 — 100~130% 배율, 다크/라이트, 6탭(공지 포함),
영수증 치수·확대, 아코디언, 배분 미리보기, XLSX/JSON, 콘솔·네트워크 오류.
  LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-remote.py [base-url]
결과물: tools/.out/remote/*.png, report.json
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "tools" / ".out" / "remote"
OUT.mkdir(parents=True, exist_ok=True)
BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://bluefunky83-jpg.github.io/bluepocket").rstrip("/")
TABS = ["home", "dues", "expense", "notices", "music", "manage"]


def main():
    from playwright.sync_api import sync_playwright

    report = {"base": BASE, "shots": [], "flows": [], "overflow": [], "console": [], "page_errors": [], "http_errors": []}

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

        # 첫 진입 (게이트)
        page.goto(f"{BASE}/index.html")
        page.wait_for_selector("[data-action='pick-role']")
        page.wait_for_timeout(700)
        report["flows"].append({"step": "라이브 게이트", "version": page.inner_text("#gate-version")})
        shot("01-gate")

        # 서비스 워커 등록 확인 (실제 배포)
        page.click("[data-action='pick-role'][data-role='treasurer']")
        page.wait_for_selector(".hero")
        page.wait_for_timeout(1200)
        sw = page.evaluate("async () => { const r = await navigator.serviceWorker.getRegistration(); return r ? (r.active ? 'active' : 'registered') : 'none'; }")
        report["flows"].append({"step": "서비스 워커", "state": sw})

        home = page.inner_text("#view")
        report["flows"].append({
            "step": "총무 홈",
            "annual": "연간 총수입" in home and "연간 총지출" in home,
            "summary": all(k in home for k in ["이번 달 수입", "이번 달 지출", "활동 멤버"]),
            "monthly": "월별 수입·지출" in home,
            "recent_expenses": page.evaluate("document.querySelectorAll(\"[data-action='open-expense']\").length"),
        })
        shot("02-home")

        # 6탭
        for tab in TABS:
            page.click(f".tab[data-tab='{tab}']")
            page.wait_for_timeout(600)
            report["flows"].append({"step": f"탭 {tab}", "chars": len(page.inner_text("#view"))})
            shot(f"03-{tab}")

        # 회비 아코디언 + 배분 미리보기
        page.click(".tab[data-tab='dues']")
        page.wait_for_timeout(500)
        page.click(".acc-head")
        page.wait_for_timeout(400)
        report["flows"].append({"step": "아코디언 펼침", "open": page.evaluate("document.querySelector('.acc').classList.contains('open')")})
        page.click("#action-bar [data-action='add-payment']")
        page.wait_for_selector("form[data-form='payment']")
        page.select_option("#pay-member", "M03")
        page.fill("#pay-amount", "60000")
        page.dispatch_event("#pay-amount", "change")
        page.wait_for_timeout(400)
        report["flows"].append({
            "step": "배분 미리보기",
            "values": page.evaluate("() => Array.from(document.querySelectorAll('[data-alloc]')).map(i => i.dataset.alloc + ':' + i.value)"),
            "sum": page.inner_text("#alloc-sum").replace("\n", " "),
        })
        shot("04-payment-alloc")
        page.click("#sheet-close")

        # 지출 아코디언 + 영수증
        page.click(".tab[data-tab='expense']")
        page.wait_for_timeout(600)
        report["flows"].append({"step": "지출 아코디언 기본 접힘", "collapsed": page.evaluate("Array.from(document.querySelectorAll('.date-acc')).every(a => !a.classList.contains('open'))")})
        page.click(".month-nav-mini [data-action='month'][data-dir='-1']")
        page.wait_for_timeout(500)
        page.click(".date-head[data-date='2026-11-04']")
        page.wait_for_timeout(500)
        meta = page.inner_text(".receipt-line")
        report["flows"].append({"step": "영수증 메타", "text": meta})
        shot("05-expense-accordion")
        page.click(".receipt-line")
        page.wait_for_selector("#zoom-img")
        page.wait_for_timeout(700)
        natural = page.evaluate("() => { const i = document.getElementById('zoom-img'); return [i.naturalWidth, i.naturalHeight]; }")
        before = page.evaluate("() => document.getElementById('zoom-img').getBoundingClientRect().width")
        page.click("[data-action='zoom-in']")
        page.wait_for_timeout(300)
        after = page.evaluate("() => document.getElementById('zoom-img').getBoundingClientRect().width")
        report["flows"].append({"step": "영수증 확대", "meta": page.inner_text("#zoom-meta"), "natural": natural,
                                "before": round(before), "after": round(after)})
        shot("06-receipt-zoom")
        page.press("body", "Escape")
        page.click("#sheet-close")

        # XLSX / JSON
        page.click(".tab[data-tab='manage']")
        page.wait_for_timeout(500)
        with page.expect_download() as d1:
            page.click("[data-action='export-xlsx']")
        x = OUT / "export.xlsx"
        d1.value.save_as(str(x))
        with page.expect_download() as d2:
            page.click("[data-action='export-json']")
        j = OUT / "backup.json"
        d2.value.save_as(str(j))
        report["flows"].append({"step": "내보내기", "xlsx": x.stat().st_size,
                                "xlsx_name": d1.value.suggested_filename, "json": j.stat().st_size,
                                "json_ok": json.loads(j.read_text(encoding="utf-8")).get("app") == "bluepocket"})

        # 멤버 화면 (권한)
        page.goto(f"{BASE}/index.html?role=member")
        page.wait_for_selector(".hero")
        page.wait_for_timeout(800)
        mh = page.inner_text("#view")
        report["flows"].append({"step": "멤버 홈", "own_dues": "월 정기회비" in mh,
                                "others_hidden": "멤버A" not in mh,
                                "write_guard": page.evaluate("window.__bp.tryUnauthorizedWrite()")})
        shot("07-member-home")
        page.click(".tab[data-tab='expense']")
        page.wait_for_timeout(500)
        page.click(".month-nav-mini [data-action='month'][data-dir='-1']")
        page.wait_for_timeout(400)
        page.click(".date-head[data-date='2026-11-04']")
        page.wait_for_timeout(400)
        report["flows"].append({"step": "멤버 영수증 열람", "receipt": page.query_selector(".receipt-line") is not None,
                                "edit_buttons": page.query_selector("[data-action='edit-expense']") is not None})
        page.click(".receipt-line")
        page.wait_for_selector("#zoom-img")
        page.wait_for_timeout(500)
        page.click("[data-action='zoom-in']")
        page.wait_for_timeout(300)
        shot("08-member-receipt-zoom")
        page.click("#sheet-close")

        # 승인 대기/이용 제한
        for role in ["pending", "blocked"]:
            page.goto(f"{BASE}/index.html?role={role}")
            page.wait_for_timeout(700)
            report["flows"].append({"step": role, "title": page.inner_text("#blocked-title"),
                                    "body": page.inner_text("#blocked-text"),
                                    "app_hidden": page.evaluate("document.getElementById('app').hidden")})
            shot(f"09-{role}")

        # 배율·테마 (총무)
        for theme in ["dark", "light"]:
            page.goto(f"{BASE}/index.html")
            page.evaluate("(t) => localStorage.setItem('bluepocket.settings', JSON.stringify({ theme: t, scale: '1.0' }))", theme)
            for scale in ["1.0", "1.1", "1.2", "1.3"]:
                page.goto(f"{BASE}/index.html?role=treasurer")
                page.wait_for_selector(".hero")
                page.evaluate("(s) => { const c = JSON.parse(localStorage.getItem('bluepocket.settings')||'{}'); c.scale = s; localStorage.setItem('bluepocket.settings', JSON.stringify(c)); }", scale)
                page.goto(f"{BASE}/index.html?role=treasurer")
                page.wait_for_selector(".hero")
                page.wait_for_timeout(500)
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
                    page.wait_for_timeout(500)
                    shot(f"10-{theme}-{scale}-home")
                    page.click(".tab[data-tab='expense']")
                    page.wait_for_timeout(500)
                    shot(f"10-{theme}-{scale}-expense")

        # 좁은 폭(360) 추가 확인
        page.set_viewport_size({"width": 360, "height": 780})
        page.goto(f"{BASE}/index.html?role=treasurer")
        page.wait_for_selector(".hero")
        page.wait_for_timeout(700)
        narrow = page.evaluate("() => ({ scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth })")
        report["flows"].append({"step": "360px 폭", **narrow})
        shot("11-360-home")

        browser.close()

    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({"flows": report["flows"], "page_errors": report["page_errors"], "http_errors": report["http_errors"]}, ensure_ascii=False, indent=2))
    bad = [o for o in report["overflow"] if o["scrollW"] - o["clientW"] > 1 or o["over"]]
    print("\n가로 넘침:", "없음" if not bad else json.dumps(bad, ensure_ascii=False, indent=1))
    print("콘솔 경고/오류:", report["console"])
    if bad or report["page_errors"] or report["http_errors"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
