/**
 * 브라우저에서 도는 자체 점검. tools/selftest.html로 열고 결과는 window.__results.
 * 화면 없이 store 계산·권한 가드·XLSX 생성·드라이브 모드 결정을 확인한다.
 */
import { createStore, fmtWon } from '../js/store.js';
import { buildLedgerWorkbook, buildJsonBackup } from '../js/xlsx.js';
import { driveMode, modeLabel } from '../js/drive.js';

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

check('총 수입 = 558,000', c.incomeTotal === 558000, fmtWon(c.incomeTotal));
check('총 지출 = 384,500', c.expenseTotal === 384500, fmtWon(c.expenseTotal));
check('잔액 = 173,500', c.balance === 173500, fmtWon(c.balance));
check('12월 누적 잔액 = 잔액', c.months[11].balance === c.balance, fmtWon(c.months[11].balance));

const sumAccrued = c.months.reduce((s, m) => s + m.accrued, 0);
check('월별 적립 합 = 총 수입', sumAccrued === c.incomeTotal, fmtWon(sumAccrued));

const sumMembers = c.memberTotals.reduce((s, t) => s + t.total, 0);
check('개인 누계 합 = 총 수입', sumMembers === c.incomeTotal, fmtWon(sumMembers));

const sumItems = store.expenses().reduce((s, e) => s + e.items.reduce((a, it) => a + it.unitPrice * it.qty, 0), 0);
check('상세 항목 합(할인 포함) = 총 지출', sumItems === c.expenseTotal, fmtWon(sumItems));

const dec = store.duesSummary('2026-12');
check('12월 대상 6명(탈퇴자 제외)', dec.rows.length === 6, `${dec.rows.length}명`);
check('12월 납부 2명', dec.paid === 2, `${dec.paid}명`);
check('12월 입금일 분산(12-01, 12-03)', dec.rows.filter((r) => r.status === 'paid').map((r) => r.dates[0]).join(',') === '2026-12-01,2026-12-03');
check('공란 = 미기록 4건(임의 해석 없음)', dec.rows.filter((r) => r.status === 'blank').length === 4);

const nov = store.duesSummary('2026-11');
check('탈퇴자(멤버F) 11월 대상 제외', !nov.rows.some((r) => r.member.id === 'M06'));
check('탈퇴자 과거 납부 보존(74,000)', c.memberTotals.find((t) => t.member.id === 'M06').total === 74000);

const aug = store.duesSummary('2026-08');
check("'-' 상태 보존", aug.rows.find((r) => r.member.id === 'M03').status === 'exempt');
check("'불참' 상태 보존", aug.rows.find((r) => r.member.id === 'M07').status === 'absent');

store.setRole('member');
let denied = false;
try { store.addPayment({ memberId: 'M01', period: '2026-12', paidAt: '2026-12-05', amount: 10000, state: 'paid' }); } catch (e) { denied = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 입금 쓰기 거부(FORBIDDEN)', denied);
let denied2 = false;
try { store.removeExpense('E01'); } catch (e) { denied2 = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 지출 삭제 거부(FORBIDDEN)', denied2);
check('뷰어 역할: 데이터 변화 없음', store.compute().incomeTotal === 558000);

store.setRole('treasurer');
store.addPayment({ memberId: 'M01', period: '2026-12', paidAt: '2026-12-05', amount: 18000, state: 'paid' });
check('입금 추가 → 총 수입 +18,000', store.compute().incomeTotal === 576000, fmtWon(store.compute().incomeTotal));
const p = store.payments()[store.payments().length - 1];
store.updatePayment(p.id, { memberId: 'M01', period: '2027-01', paidAt: '2026-12-05', amount: 18000, state: 'paid' });
check('귀속월 ≠ 입금월 경고 표시', store.checks().some((x) => x.title.includes('귀속 월과 입금 월')));
store.removePayment(p.id);
check('삭제 후 총 수입 원복', store.compute().incomeTotal === 558000);

const before = store.compute().expenseTotal;
store.addExpense({ date: '2026-12-02', vendor: '테스트', items: [{ name: '세트', qty: 1, unitPrice: 20000 }, { name: 'ㄴ 할인', qty: 1, unitPrice: -2000 }] });
check('할인 포함 지출 합계(18,000)', store.compute().expenseTotal === before + 18000, fmtWon(store.compute().expenseTotal - before));
store.removeExpense(store.expenses()[store.expenses().length - 1].id);

let bad = 0;
try { store.addPayment({ memberId: 'M01', period: '2026-12', paidAt: '2026-12-05', amount: 0, state: 'paid' }); } catch (e) { bad++; }
try { store.addExpense({ date: '2026-12-02', vendor: 'x', items: [{ name: '', qty: 0, unitPrice: 0 }] }); } catch (e) { bad++; }
check('0원 입금·빈 지출 거부', bad === 2);

check('데이터 점검: 공란 경고 존재', store.checks().some((x) => x.title.includes('공란')));

const bytes = buildLedgerWorkbook({
  members: store.members(), payments: store.payments(), expenses: store.expenses(),
  meta: store.state.meta, computed: store.compute(),
});
check('XLSX 바이트 생성', bytes.length > 2000, `${bytes.length} bytes`);
check('ZIP 시그니처(PK)', bytes[0] === 0x50 && bytes[1] === 0x4b);
let b64 = '';
const chunk = 0x8000;
for (let i = 0; i < bytes.length; i += chunk) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
window.__xlsxBase64 = btoa(b64);

check('기본은 샘플 모드', driveMode({ driveApiKey: '', appsScriptUrl: '' }) === 'mock');
check('API 키 → apiKey 모드', driveMode({ driveApiKey: 'AIzaTEST', appsScriptUrl: '' }) === 'apiKey');
check('Apps Script 우선', driveMode({ driveApiKey: 'AIzaTEST', appsScriptUrl: 'https://x/exec' }) === 'appsScript');
check('모드 라벨', modeLabel('appsScript').includes('Apps Script'));

const json = JSON.parse(buildJsonBackup(store.state, store.compute()));
check('JSON 백업 형식', json.app === 'bluepocket' && json.totals.balance === store.compute().balance);

const failed = results.filter((r) => !r.ok);
document.getElementById('summary').textContent = `${results.length - failed.length}/${results.length} passed`;
window.__results = results;
window.__done = true;
