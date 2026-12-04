/**
 * 브라우저에서 도는 자체 점검 (v0.2.0 모델).
 * tools/selftest.html로 열고 결과는 window.__results.
 */
import { createStore, fmtWon, kstPeriod } from '../js/store.js';
import { buildLedgerWorkbook, buildJsonBackup } from '../js/xlsx.js';
import { driveMode, modeLabel, parseFolderId } from '../js/drive.js';

const out = document.getElementById('out');
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  const line = document.createElement('div');
  line.className = cond ? 'pass' : 'fail';
  line.textContent = `${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`;
  out.appendChild(line);
}

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

const store = createStore({ storage: memStorage() });
store.setRole('treasurer');
const c = store.compute();

check('연간 총수입 = 1,195,000 (현금)', c.incomeTotal === 1195000, fmtWon(c.incomeTotal));
check('연간 총지출 = 429,000', c.expenseTotal === 429000, fmtWon(c.expenseTotal));
check('잔액 = 766,000', c.balance === 766000, fmtWon(c.balance));
check('12월 누적 잔액 = 잔액', c.months[11].balance === c.balance, fmtWon(c.months[11].balance));
check('이월금 0 (연도 경계)', c.carryover === 0, fmtWon(c.carryover));
check('월별 수입 합 = 총수입', c.months.reduce((s, m) => s + m.income, 0) === c.incomeTotal);
check('월별 지출 합 = 총지출', c.months.reduce((s, m) => s + m.expense, 0) === c.expenseTotal);
check('개인 누계 합 = 총수입', c.memberTotals.reduce((s, t) => s + t.total, 0) === c.incomeTotal);
check('지출 상세 합(배달비·할인 포함) = 총지출',
  store.expenses().reduce((s, e) => s + store.expenseTotal(e), 0) === c.expenseTotal);

const dec = store.duesSummary('2026-12');
check('12월 정기 대상 5명 (면제·탈퇴 제외)', dec.rows.length === 5, `${dec.rows.length}명`);
check('12월 완납 2명', dec.paid === 2, `${dec.paid}명`);
check('12월 미납 3명', dec.unpaid === 3, `${dec.unpaid}명`);
check('면제 멤버는 월 명단에서 제외', !dec.rows.some((r) => r.member.id === 'M07'));
check('탈퇴 멤버는 다음 달부터 제외', !store.duesSummary('2026-11').rows.some((r) => r.member.id === 'M06'));

const m03oct = store.duesForMember('2026-10', 'M03');
check('부분납부 5,000원 / 20,000원', m03oct.status === 'partial' && m03oct.allocated === 5000, `${m03oct.allocated}`);
check('부분납부는 완납으로 세지 않음', m03oct.status !== 'full');
const m03 = store.memberDuesSummary('M03', '2026-12');
check('멤버C 7/10 개월 (3월 가입)', m03.paidMonths === 7 && m03.targetMonths === 10, `${m03.paidMonths}/${m03.targetMonths}`);
check('멤버C 미납 월 3개 (10·11·12)', m03.unpaidMonths.length === 3, m03.unpaidMonths.map((r) => r.period).join(','));

const alloc = store.previewAllocation('M03', 60000, '2026-03-05');
check('자동 배분: 가장 오래된 미납(10월)부터',
  alloc.map((a) => `${a.period}:${a.amount}`).join('|') === '2026-10:15000|2026-11:20000|2026-12:20000|2027-01:5000',
  JSON.stringify(alloc));

const beforeIncome = store.compute().incomeTotal;
const p = store.addPayment({ memberId: 'M02', kind: 'regular', paidAt: '2026-12-10', amount: 20000, allocations: store.previewAllocation('M02', 20000, '2026-12-10') });
check('미납 보충 배분: 6월 10,000 + 7월 10,000',
  p.allocations.map((a) => `${a.period}:${a.amount}`).join('|') === '2026-06:10000|2026-07:10000',
  JSON.stringify(p.allocations));
check('현금은 입금일에 한 번만 (+20,000)', store.compute().incomeTotal === beforeIncome + 20000);
check('배분은 6월 완납·7월 부분 반영', store.duesForMember('2026-06', 'M02').status === 'full' && store.duesForMember('2026-07', 'M02').status === 'partial');
store.removePayment(p.id);
check('삭제 시 현금·배분 함께 원복', store.compute().incomeTotal === beforeIncome && store.duesForMember('2026-06', 'M02').status === 'partial');

let badAlloc = 0;
try { store.addPayment({ memberId: 'M02', kind: 'regular', paidAt: '2026-12-10', amount: 20000, allocations: [{ period: '2026-12', amount: 10000 }] }); } catch (e) { badAlloc++; }
check('배분 합계 불일치 거부', badAlloc === 1);

let nonAttendee = 0;
try { store.addPayment({ memberId: 'M04', kind: 'special', eventId: 'EV01', paidAt: '2026-12-10', amount: 15000 }); } catch (e) { nonAttendee++; }
check('비참석자 특별회비 거부', nonAttendee === 1);

const gSpecial = store.specialStatus('EV01', 'M07');
check('면제 멤버도 특별회비 대상(미납)', gSpecial.attendee && gSpecial.status === 'unpaid', `${gSpecial.paid}/${gSpecial.charge}`);
const m04special = store.specialStatus('EV01', 'M04');
check('비참석자는 특별회비 청구 없음', m04special.attendee === false);

const hist = store.memberHistory('M03', '2026');
check('이력 라벨: 10월 정기 회비 (부분)', hist.some((h) => h.label === '10월 정기 회비 (부분)'), hist[0]?.label);
check('이력 라벨: 8월 비정기 모임', hist.some((h) => h.label === '8월 비정기 모임'));
check('이력 합계 = 배분+특별', hist.reduce((s, h) => s + h.amount, 0) === 145000 + 15000, `${hist.reduce((s, h) => s + h.amount, 0)}`);

check('생일 당일 대상(멤버C, 12/4)', store.birthdayToday().some((m) => m.id === 'M03'));
const m05 = store.memberById('M05');
store.updateMember('M05', { birthday: { month: 2, day: 14, calendar: 'solar', public: false } });
check('생일 비공개는 배너 제외', !store.birthdayToday().some((m) => m.id === 'M05'));
store.updateMember('M05', { birthday: m05.birthday });

const notice = store.addNotice({ title: '테스트 공지', body: '내용', music: true, pinned: false });
check('악보 공지 → 악보함 배너 대상', store.musicNoticeFor('M03')?.id === notice.id);
store.settings.set({ musicRefreshAt: { M03: new Date(Date.now() + 1000).toISOString() } });
check('새로고침 후 배너 닫힘(공지는 유지)', store.musicNoticeFor('M03') === null && !!store.noticeById(notice.id));
store.removeNotice(notice.id);

store.setRole('member');
let denied = false;
try { store.addPayment({ memberId: 'M01', kind: 'regular', paidAt: '2026-12-10', amount: 20000, allocations: [{ period: '2026-12', amount: 20000 }] }); } catch (e) { denied = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 입금 쓰기 거부(FORBIDDEN)', denied);
let denied2 = false;
try { store.removeExpense('E01'); } catch (e) { denied2 = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 지출 삭제 거부(FORBIDDEN)', denied2);
let denied3 = false;
try { store.addNotice({ title: 'x', body: 'y' }); } catch (e) { denied3 = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 공지 작성 거부(FORBIDDEN)', denied3);
store.setRole('treasurer');

const beforeExpense = store.compute().expenseTotal;
const ex = store.addExpense({
  date: '2026-12-02', vendor: '테스트', deliveryFee: 2000, discount: 3000,
  menus: [{ name: '세트', qty: 1, unitPrice: 27000, options: [{ name: '치즈', qty: 1, unitPrice: 2000 }] }],
});
check('지출 합계 계산(27,000+2,000+2,000-3,000=28,000)', store.compute().expenseTotal === beforeExpense + 28000, fmtWon(store.expenseTotal(ex)));
store.removeExpense(ex.id);

let badExpense = 0;
try { store.addExpense({ date: '2026-12-02', vendor: 'x', menus: [] }); } catch (e) { badExpense++; }
try { store.addExpense({ date: '2026-12-02', vendor: 'x', menus: [{ name: 'a', qty: 1, unitPrice: 100 }], discount: 500 }); } catch (e) { badExpense++; }
check('빈 메뉴·0원 이하 지출 거부', badExpense === 2);

/* 저장 실패가 조용히 넘어가지 않는지 */
const badStorage = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} };
const store2 = createStore({ storage: badStorage });
store2.setRole('treasurer');
let persisted = '';
try { store2.addExpense({ date: '2026-12-02', vendor: 'x', menus: [{ name: 'a', qty: 1, unitPrice: 1000 }] }); } catch (e) { persisted = e.code; }
check('저장 실패 → PERSIST 오류 노출', persisted === 'PERSIST', persisted);

const bytes = buildLedgerWorkbook({
  members: store.members(), payments: store.payments(), expenses: store.expenses(), notices: store.notices(),
  meta: store.state.meta, computed: store.compute(), events: store.events(), settings: store.state.settings,
});
check('XLSX 바이트 생성', bytes.length > 3000, `${bytes.length} bytes`);
check('ZIP 시그니처(PK)', bytes[0] === 0x50 && bytes[1] === 0x4b);
let b64 = '';
const chunk = 0x8000;
for (let i = 0; i < bytes.length; i += chunk) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
window.__xlsxBase64 = btoa(b64);

check('기본은 샘플 모드', driveMode({ driveApiKey: '', appsScriptUrl: '' }) === 'mock');
check('API 키 → apiKey 모드', driveMode({ driveApiKey: 'AIzaTEST', appsScriptUrl: '' }) === 'apiKey');
check('공유 링크에서 폴더 ID 추출', parseFolderId('https://drive.google.com/drive/folders/1KpLorvLLL8Fot901JD7uTEuhFxxCmebB?usp=sharing') === '1KpLorvLLL8Fot901JD7uTEuhFxxCmebB');
check('잘못된 링크 거부', parseFolderId('https://example.com/x') === null);
check('모드 라벨(개발자 용어 없음)', !/Apps Script|API 키/.test(modeLabel('appsScript') + modeLabel('apiKey')));

const json = JSON.parse(buildJsonBackup(store.state, store.compute()));
check('JSON 백업 형식', json.app === 'bluepocket' && json.totals.balance === store.compute().balance);

const failed = results.filter((r) => !r.ok);
document.getElementById('summary').textContent = `${results.length - failed.length}/${results.length} passed`;
window.__results = results;
window.__done = true;
