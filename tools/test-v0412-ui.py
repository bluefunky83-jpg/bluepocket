#!/usr/bin/env python3
"""블루포켓 v0.4.12 UI 검증 — 회원명단 하단 기타입금 통합 조회·기본 펼침 회원 목록 아코디언·기타입금 세부 분류.

검증 항목(실제 앱 코드, 샘플 데이터 + 주입):
  1. 회원 목록이 기본 펼침(open) 아코디언이고 헤더에 '활동 중 N명'이 보인다.
  2. 하단 '기타입금' 행: 회비 외 기타수입(kind='other'의 M00·미연결 멤버)만 누적 총액·건수로 집계,
     일반 회원의 kind='other'(비정기)는 제외, 활동 회원 수·정기회비 대상·회원 행 수 불변.
  3. 기타입금 클릭 → 모달: 맨 위 전체 총액, 바로 아래 공연비 합계/기타수입 합계, 필터 칩(전체/공연비/기타수입),
     아래 최신순 입금 날짜·분류·내용·금액. 필터 클릭 시 해당 분류만 표시.
     불필요한 배분·미납·비정기 문구 없음. M00 멤버 행이 없어도 열림.
  4. 아코디언을 접으면 회원 행은 숨고 기타입금은 바로 보인다.
  5. M00 멤버가 있어도 활동 회원·회원 목록·입금 기록 추가 멤버 칩에서 제외된다.
  6. 기타수입 입력/수정 폼: 공연비/기타수입 분류 칩(기본 기타수입), 공연비는 memo '[공연비] …'로 저장,
     수정 시 칩·메모 복원, 메모 없는 공연비는 '[공연비]', 기존 메모 '공연' 포함도 공연비 집계.
"""
import functools
import http.server
import pathlib
import socket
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


def load_sample(page, base):
    page.goto(base + "/index.html")
    page.wait_for_timeout(150)
    page.evaluate(
        """() => {
            localStorage.clear();
            localStorage.setItem('bluepocket.settings', JSON.stringify({
                theme: 'dark', scale: '1.0', treasurerOnly: true, showHiddenMenus: false
            }));
        }"""
    )
    page.reload()
    page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=10000)
    page.wait_for_timeout(300)


def open_tab(page, tab):
    page.click('.tab[data-tab="%s"]' % tab)
    page.wait_for_timeout(200)


def main():
    port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.log_message = lambda *a, **k: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % port
    errors = []
    chk = Checker()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 844})
            page.on("pageerror", lambda e: errors.append(str(e)))
            load_sample(page, base)
            open_tab(page, "members")

            chk.ok("샘플 데이터에 M00 회원 없음(미존재 안전성 시나리오)",
                   page.evaluate("window.__bp.store.memberById('M00') === null"))

            before = page.evaluate(
                """() => {
                    const stats = [...document.querySelectorAll('.stat-grid .stat')].map(s => s.innerText.replace(/\\n/g, ' '));
                    return {
                        stats, target: window.__bp.store.duesSummary('2026-12').target,
                        members: document.querySelectorAll('.member-row').length,
                    };
                }"""
            )

            # 1) 기본 펼침 아코디언
            acc = page.evaluate(
                """() => {
                    const d = document.querySelector('details.members-acc');
                    if (!d) return { exists: false };
                    return {
                        exists: true, open: d.open, rows: d.querySelectorAll('.member-row').length,
                        summary: d.querySelector('summary').innerText.replace(/\\n/g, ' '),
                        below: d.nextElementSibling && d.nextElementSibling.classList.contains('other-income-card'),
                    };
                }"""
            )
            chk.ok("1 회원 목록 아코디언 존재·기본 펼침(open)·회원 행 8명 포함",
                   acc.get("exists") and acc.get("open") and acc.get("rows") == before["members"] == 8, acc)
            chk.ok("1 아코디언 헤더에 '활동 중 6명' 표시", "활동 중 6명" in (acc.get("summary") or ""), acc.get("summary"))
            chk.ok("1 기타입금 카드가 아코디언 바로 아래에 위치", acc.get("below"))

            # 2) 빈 상태 기타입금 행·모달
            empty_row = page.evaluate(
                """() => {
                    const r = document.querySelector('.other-income-row');
                    return { text: r ? r.innerText.replace(/\\n/g, ' ') : '', isMemberRow: r ? r.classList.contains('member-row') : null };
                }"""
            )
            chk.ok("2 빈 기타입금 행: 총 0건·+0원·회원 행 클래스 아님",
                   "기타입금" in empty_row["text"] and "총 0건" in empty_row["text"] and "+0" in empty_row["text"] and empty_row["isMemberRow"] is False,
                   empty_row)
            page.click(".other-income-row .member-main")
            page.wait_for_timeout(180)
            empty_body = page.inner_text("#sheet-body")
            chk.ok("2 빈 기타입금 모달: 기타입금 입금 기록·전체 0원·공연비/기타수입 0원·기록 없음",
                   (not page.evaluate("document.getElementById('sheet').hidden"))
                   and "기타입금 입금 기록" in empty_body and "0원" in empty_body
                   and "공연비" in empty_body and "기타수입" in empty_body and "입금 기록이 없습니다." in empty_body,
                   empty_body[:160].replace("\n", " | "))
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            # 3) 기타수입 주입: M00(없음)·미연결 멤버·공연비(메모에 공연)·일반 회원 other
            page.evaluate(
                """() => {
                    const st = window.__bp.store.state;
                    st.payments.push({ id: 'PO1', memberId: 'M00', kind: 'other', paidAt: '2026-10-24', amount: 5, allocations: [], memo: '8719 알림 · 입출금통장 이자' });
                    st.payments.push({ id: 'PO2', memberId: 'M999', kind: 'other', paidAt: '2026-11-02', amount: 6, allocations: [], memo: '카드 결제 당첨금' });
                    st.payments.push({ id: 'PO3', memberId: 'M00', kind: 'other', paidAt: '2026-11-28', amount: 12, allocations: [], memo: '캐시백' });
                    st.payments.push({ id: 'PO4', memberId: 'M00', kind: 'other', paidAt: '2026-12-10', amount: 50000, allocations: [], memo: '완도군 공연 협찬' });
                    st.payments.push({ id: 'PI1', memberId: 'M01', kind: 'other', paidAt: '2026-12-01', amount: 3000, allocations: [], memo: '면제 기간 비정기' });
                    window.__bp.ui.tab = 'members';
                    window.__bp.render();
                }"""
            )
            page.wait_for_timeout(200)

            row = page.evaluate(
                """() => {
                    const r = document.querySelector('.other-income-row');
                    const stats = [...document.querySelectorAll('.stat-grid .stat')].map(s => s.innerText.replace(/\\n/g, ' '));
                    return {
                        text: r ? r.innerText.replace(/\\n/g, ' ') : '',
                        logBtn: r ? !!r.querySelector('.member-log-btn') : null,
                        editOrDeactivate: r ? r.querySelectorAll('[data-action="member-detail"], [data-action="deactivate-member"], [data-action="member-logs"]').length : null,
                        stats, target: window.__bp.store.duesSummary('2026-12').target,
                        members: document.querySelectorAll('.member-row').length,
                        viewText: document.getElementById('view').innerText,
                        overflow: document.documentElement.scrollWidth > window.innerWidth,
                        summary: window.__bp.store.otherIncomeSummary(),
                    };
                }"""
            )
            chk.ok("3 기타입금 행: 총 4건·+50,023(일반 회원 3,000원 other 제외)",
                   "기타입금" in row["text"] and "총 4건" in row["text"] and "+50,023" in row["text"] and "3,000" not in row["text"], row["text"])
            chk.ok("3 기타입금 행에는 비활성화·수정·회원로그 버튼 없음",
                   row["logBtn"] is False and row["editOrDeactivate"] == 0, (row["logBtn"], row["editOrDeactivate"]))
            chk.ok("3 활동 회원 수·정기회비 대상·회원 목록 행 수 불변(기타입금 미포함)",
                   row["stats"] == before["stats"] and row["target"] == before["target"] and row["members"] == before["members"] == 8,
                   (before, row["stats"], row["target"], row["members"]))
            chk.ok("3 회원명단 화면에 '기타수입' 문구 없음(기타입금으로만 표기)",
                   "기타수입" not in row["viewText"] and "기타입금" in row["viewText"])
            chk.ok("3 390px 가로 넘침 없음", not row["overflow"])
            chk.ok("3 store.otherIncomeSummary: 전체 50,023원·4건·공연비 50,000원/기타수입 23원·최신순",
                   row["summary"]["total"] == 50023 and row["summary"]["count"] == 4
                   and row["summary"]["categoryTotals"] == {"공연비": 50000, "기타수입": 23}
                   and [x["date"] for x in row["summary"]["logs"]] == ["2026-12-10", "2026-11-28", "2026-11-02", "2026-10-24"]
                   and row["summary"]["logs"][0]["category"] == "공연비",
                   row["summary"])

            # 4) 기타입금 모달: 맨 위 총액 → 분류 합계·필터 → 내역
            page.click(".other-income-row .member-main")
            page.wait_for_timeout(180)
            modal = page.evaluate(
                """() => {
                    const body = document.getElementById('sheet-body');
                    const total = body.querySelector('.other-hist-total');
                    const sums = [...body.querySelectorAll('.other-hist-sum')].map(x => x.innerText.replace(/\\n/g, ' '));
                    const chips = [...body.querySelectorAll('.other-filter-chip')].map(x => x.innerText.replace(/\\s+/g, ' ').trim());
                    const rows = [...body.querySelectorAll('.other-hist-row')];
                    const tr = total ? total.getBoundingClientRect() : null;
                    const first = rows[0] ? rows[0].getBoundingClientRect() : null;
                    const descs = [...body.querySelectorAll('.other-hist-row .other-hist-desc')];
                    return {
                        hidden: document.getElementById('sheet').hidden,
                        bodyText: body.innerText,
                        totalText: total ? total.innerText.trim() : '',
                        totalAbove: !!(tr && first && tr.top < first.top),
                        sums, chips,
                        rows: rows.map(r => r.innerText.replace(/\\n/g, ' ')),
                        descAligns: descs.map(d => getComputedStyle(d).textAlign),
                    };
                }"""
            )
            chk.ok("4 기타입금 모달 열림·맨 위 전체 총액 50,023원(첫 내역보다 위)",
                   (not modal["hidden"]) and modal["totalText"] == "50,023원" and modal["totalAbove"] and "기타입금 입금 기록" in modal["bodyText"],
                   (modal["totalText"], modal["totalAbove"], modal["bodyText"][:160].replace("\n", " | ")))
            chk.ok("4 바로 아래 분류 합계: 공연비 50,000원 / 기타수입 23원",
                   any("공연비" in s and "50,000원" in s for s in modal["sums"]) and any("기타수입" in s and "23원" in s for s in modal["sums"]),
                   modal["sums"])
            chk.ok("4 필터 칩 전체 4 / 공연비 1 / 기타수입 3",
                   len(modal["chips"]) == 3 and modal["chips"][0] == "전체 4" and modal["chips"][1] == "공연비 1" and modal["chips"][2] == "기타수입 3",
                   modal["chips"])
            chk.ok("4 내역 4건: 최신순 날짜·분류·내용·금액",
                   len(modal["rows"]) == 4
                   and "2026.12.10" in modal["rows"][0] and "공연비" in modal["rows"][0] and "완도군 공연 협찬" in modal["rows"][0] and "+50,000" in modal["rows"][0]
                   and "2026.11.28" in modal["rows"][1] and "기타수입" in modal["rows"][1] and "캐시백" in modal["rows"][1] and "+12" in modal["rows"][1]
                   and "2026.11.02" in modal["rows"][2] and "기타수입" in modal["rows"][2] and "카드 결제 당첨금" in modal["rows"][2] and "+6" in modal["rows"][2]
                   and "2026.10.24" in modal["rows"][3] and "기타수입" in modal["rows"][3] and "입출금통장 이자" in modal["rows"][3] and "+5" in modal["rows"][3],
                   modal["rows"])
            chk.ok("4 내역 왼쪽 정렬·내용이 먼저이고 배지가 뒤(가운데 점 없음)",
                   len(modal["descAligns"]) == 4 and all(a == "left" for a in modal["descAligns"])
                   and all("·" not in r for r in modal["rows"])
                   and modal["rows"][0].index("완도군 공연 협찬") >= 0
                   and modal["rows"][0].index("완도군 공연 협찬") < modal["rows"][0].index("공연비")
                   and modal["rows"][1].index("캐시백") < modal["rows"][1].index("기타수입"),
                   (modal["descAligns"], modal["rows"]))
            chk.ok("4 모달은 총액·분류·날짜·내용·금액만: 일반 회원 other·배분·미납·비정기 문구 없음",
                   "3,000" not in modal["bodyText"] and "배분" not in modal["bodyText"]
                   and "미납" not in modal["bodyText"] and "비정기" not in modal["bodyText"],
                   modal["bodyText"].replace("\n", " | "))

            def visible_rows():
                return page.evaluate(
                    """() => [...document.querySelectorAll('#sheet-body .other-hist-row')]
                        .filter(r => (r.checkVisibility ? r.checkVisibility() : !r.hidden))
                        .map(r => r.innerText.replace(/\\n/g, ' '))"""
                )

            page.click('.other-filter-chip[data-filter="공연비"]')
            page.wait_for_timeout(100)
            f_concert = visible_rows()
            chk.ok("4 필터 공연비: 공연비 1건만 표시",
                   len(f_concert) == 1 and "2026.12.10" in f_concert[0] and "공연비" in f_concert[0]
                   and page.evaluate("document.activeElement === document.querySelector('.other-filter-chip[data-filter=\\\"공연비\\\"]') || document.querySelector('.other-filter-chip.on').dataset.filter === '공연비'"),
                   f_concert)
            page.click('.other-filter-chip[data-filter="기타수입"]')
            page.wait_for_timeout(100)
            f_other = visible_rows()
            chk.ok("4 필터 기타수입: 기타수입 3건만 표시",
                   len(f_other) == 3 and all("기타수입" in r for r in f_other) and not any("완도군" in r for r in f_other), f_other)
            page.click('.other-filter-chip[data-filter="전체"]')
            page.wait_for_timeout(100)
            chk.ok("4 필터 전체: 4건 모두 표시",
                   len(visible_rows()) == 4
                   and page.evaluate("document.querySelector('.other-filter-chip.on').dataset.filter === '전체'"))
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            # 5) 아코디언 접기/펼치기
            page.click("details.members-acc > summary")
            page.wait_for_timeout(160)
            closed = page.evaluate(
                """() => {
                    const d = document.querySelector('details.members-acc');
                    const row = document.querySelector('.other-income-row');
                    const rr = row.getBoundingClientRect();
                    const rows = [...d.querySelectorAll('.member-row')];
                    return {
                        open: d.open,
                        memberVisible: rows.some(r => (r.checkVisibility ? r.checkVisibility() : r.getBoundingClientRect().height > 0)),
                        rowVisible: rr.width > 0 && rr.height > 0 && rr.top >= 0 && (row.checkVisibility ? row.checkVisibility() : true),
                        rowText: row.innerText.replace(/\\n/g, ' '),
                    };
                }"""
            )
            chk.ok("5 아코디언 접으면 회원 행은 숨고 기타입금은 그대로 보임",
                   (not closed["open"]) and (not closed["memberVisible"]) and closed["rowVisible"] and "기타입금" in closed["rowText"], closed)
            page.click("details.members-acc > summary")
            page.wait_for_timeout(160)
            chk.ok("5 다시 누르면 회원 목록 펼쳐짐",
                   page.evaluate("document.querySelector('details.members-acc').open && document.querySelectorAll('details.members-acc .member-row').length === 8 && document.querySelector('details.members-acc .member-row').checkVisibility()"))

            # 6) M00 시스템 멤버가 있는 경우에도 회원 수·칩에서 제외
            page.evaluate(
                """() => {
                    const st = window.__bp.store.state;
                    st.members.push({ id: 'M00', name: '기타수입', email: '', role: '시스템', status: 'system', joined: '2026-10-01', left: null, exemptRegular: true, treasurer: false });
                    window.__bp.render();
                }"""
            )
            page.wait_for_timeout(160)
            with_m00 = page.evaluate(
                """() => ({
                    memberRows: document.querySelectorAll('.member-row').length,
                    stats: [...document.querySelectorAll('.stat-grid .stat')].map(s => s.innerText.replace(/\\n/g, ' ')),
                    target: window.__bp.store.duesSummary('2026-12').target,
                    otherText: document.querySelector('.other-income-row').innerText.replace(/\\n/g, ' '),
                })"""
            )
            chk.ok("6 M00 멤버가 있어도 활동 회원·회원 행·정기회비 대상·기타입금 합계 불변",
                   with_m00["memberRows"] == 8 and with_m00["stats"] == before["stats"]
                   and with_m00["target"] == before["target"] and "총 4건" in with_m00["otherText"] and "+50,023" in with_m00["otherText"],
                   with_m00)

            open_tab(page, "dues")
            page.click('[data-action="add-payment"]')
            page.wait_for_timeout(160)
            chips = page.evaluate("[...document.querySelectorAll('.member-chip')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())")
            chk.ok("6 입금 기록 추가 멤버 칩에 기타수입(M00) 없음",
                   len(chips) > 0 and not any("기타수입" in c or "기타입금" in c for c in chips), chips)
            page.click("#sheet-close")
            page.wait_for_timeout(100)

            # 7) 기타수입 입력 폼: 공연비/기타수입 분류 칩
            open_tab(page, "dues")
            page.click('[data-action="add-payment"]')
            page.wait_for_timeout(160)
            page.click('.pay-kind-chip[data-kind="other"]')
            page.wait_for_timeout(100)
            form0 = page.evaluate(
                """() => ({
                    fieldHidden: document.getElementById('pay-other-cat-field').hidden,
                    memberHidden: document.getElementById('pay-member-field').hidden,
                    chips: [...document.querySelectorAll('.other-cat-chip')].map(b => b.innerText.trim()),
                    on: [...document.querySelectorAll('.other-cat-chip.on')].map(b => b.innerText.trim()),
                    summary: document.getElementById('pay-summary').innerText.replace(/\\n/g, ' '),
                })"""
            )
            chk.ok("7 기타수입 선택 시 분류 필드 표시·칩 공연비/기타수입·기본값 기타수입",
                   (not form0["fieldHidden"]) and form0["memberHidden"] and form0["chips"] == ["공연비", "기타수입"]
                   and form0["on"] == ["기타수입"] and "기타수입" in form0["summary"],
                   form0)
            page.fill("#pay-paid-at", "2026-12-15")
            page.fill("#pay-amount", "10000")
            page.fill("#pay-memo", "행사 용역")
            page.click('.other-cat-chip[data-cat="공연비"]')
            page.wait_for_timeout(80)
            chk.ok("7 공연비 칩 선택 → 미리보기 공연비",
                   page.evaluate("document.querySelector('.other-cat-chip.on').dataset.cat === '공연비' && document.getElementById('pay-summary').innerText.indexOf('공연비') >= 0"))
            page.evaluate("document.querySelector('form[data-form=\\\"payment\\\"]').requestSubmit()")
            page.wait_for_timeout(320)
            saved = page.evaluate("window.__bp.store.payments().find(p => p.memo === '[공연비] 행사 용역')")
            chk.ok("7 공연비 저장 → kind other·M00·memo '[공연비] 행사 용역'",
                   bool(saved) and saved["kind"] == "other" and saved["memberId"] == "M00" and saved["amount"] == 10000, saved)
            sum_after = page.evaluate("window.__bp.store.otherIncomeSummary()")
            chk.ok("7 저장 후 분류 합계: 공연비 60,000원 / 기타수입 23원 / 전체 60,023원·5건",
                   sum_after["total"] == 60023 and sum_after["count"] == 5
                   and sum_after["categoryTotals"]["공연비"] == 60000 and sum_after["categoryTotals"]["기타수입"] == 23,
                   sum_after["categoryTotals"])

            # 수정 시 분류 칩·메모 복원, 기타수입으로 바꾸면 접두어 제거
            pid = saved["id"]
            page.evaluate("(id) => window.__bp.openPaymentSheet(id)", pid)
            page.wait_for_timeout(200)
            edit0 = page.evaluate(
                """() => ({
                    on: [...document.querySelectorAll('.other-cat-chip.on')].map(b => b.innerText.trim()),
                    memo: document.getElementById('pay-memo').value,
                    kindOn: [...document.querySelectorAll('.pay-kind-chip.on')].map(b => b.innerText.trim()),
                })"""
            )
            chk.ok("7 기타수입 수정 시 공연비 칩·메모 접두어 제거 복원",
                   edit0["on"] == ["공연비"] and edit0["memo"] == "행사 용역" and edit0["kindOn"] == ["기타수입"], edit0)
            page.click('.other-cat-chip[data-cat="기타수입"]')
            page.evaluate("document.querySelector('form[data-form=\\\"payment\\\"]').requestSubmit()")
            page.wait_for_timeout(320)
            edited = page.evaluate("(id) => window.__bp.store.payments().find(p => p.id === id)", pid)
            chk.ok("7 기타수입으로 수정 저장 → memo '행사 용역'(접두어 제거)·분류 기타수입",
                   edited and edited["memo"] == "행사 용역" and page.evaluate("(id) => window.__bp.store.otherIncomeSummary().logs.find(l => l.id === id).category", pid) == "기타수입",
                   edited)

            # 메모 없는 공연비 → '[공연비]'
            open_tab(page, "dues")
            page.click('[data-action="add-payment"]')
            page.wait_for_timeout(160)
            page.click('.pay-kind-chip[data-kind="other"]')
            page.click('.other-cat-chip[data-cat="공연비"]')
            page.fill("#pay-paid-at", "2026-12-16")
            page.fill("#pay-amount", "7000")
            page.evaluate("document.querySelector('form[data-form=\\\"payment\\\"]').requestSubmit()")
            page.wait_for_timeout(320)
            saved2 = page.evaluate("window.__bp.store.payments().filter(p => p.kind === 'other' && p.memo === '[공연비]' && p.amount === 7000)[0]")
            chk.ok("7 메모 없는 공연비 저장 → memo '[공연비]'·공연비 집계",
                   bool(saved2) and page.evaluate("(id) => window.__bp.store.otherIncomeSummary().logs.find(l => l.id === id).category", saved2["id"]) == "공연비" if saved2 else False,
                   saved2)
            sum_last = page.evaluate("window.__bp.store.otherIncomeSummary()")
            chk.ok("7 최종 분류 합계: 공연비 57,000원 / 기타수입 10,023원 / 전체 67,023원·6건",
                   sum_last["total"] == 67023 and sum_last["count"] == 6
                   and sum_last["categoryTotals"]["공연비"] == 57000 and sum_last["categoryTotals"]["기타수입"] == 10023,
                   sum_last["categoryTotals"])

            open_tab(page, "members")
            final_row = page.inner_text(".other-income-row").replace("\n", " ")
            chk.ok("7 회원명단 기타입금 행: 최종 총 6건·+67,023 자동 반영",
                   "총 6건" in final_row and "+67,023" in final_row, final_row)

            browser.close()
    finally:
        httpd.shutdown()

    failed = chk.failed()
    print("\n%d/%d passed" % (len(chk.results) - len(failed), len(chk.results)))
    if failed or errors:
        if failed:
            print("실패:", ", ".join(r[0] for r in failed))
        if errors:
            print("페이지 오류:", errors)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
