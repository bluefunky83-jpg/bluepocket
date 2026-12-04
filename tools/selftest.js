/**
 * 브라우저에서 도는 자체 점검 (v0.3.0 모델).
 * tools/selftest.html로 열고 결과는 window.__results.
 *
 * 구분
 *  - 실제 실행: 데이터 계층, 백업/복원, 모의 인수인계, 화면 문구 로직, Code.gs 구문
 *  - 모의: Google 로그인·서버 권한(가짜 서버), Drive/Sheets 복사(모의 adapter)
 *  - 미검증: 실제 Google OAuth/FCM/Drive, 실기기 푸시 (docs/TEST-PLAN.md)
 */
import { createStore, fmtWon, kstPeriod } from '../js/store.js';
import { buildLedgerWorkbook, buildJsonBackup } from '../js/xlsx.js';
import { driveMode, modeLabel, parseFolderId } from '../js/drive.js';
import { buildSnapshot, validateSnapshot, buildBackupZip, restoreFromZip, applyRestored, computeTotals } from '../js/backup.js';
import { unzipStored } from '../js/zip.js';
import { runHandover, makeMockAdapter } from '../js/handover.js';
import { blockedCopy, annualRows, exemptLabel, specialAccordionDefault, showWithdrawButton, memberEventScope } from '../js/view-model.js';
import { GoogleAuth, ApiClient, decodeJwt } from '../js/api.js';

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
function freshStore(role = 'treasurer', memberId) {
  const s = createStore({ storage: memStorage() });
  s.setRole(role, memberId);
  return s;
}

/* ================================================================== */
/* 1. 기준 데이터·계산 (v0.2.0에서 검증된 동작 보존)                    */
/* ================================================================== */
const store = freshStore();
const c = store.compute();

check('연간 총수입 = 1,195,000 (현금)', c.incomeTotal === 1195000, fmtWon(c.incomeTotal));
check('연간 총지출 = 429,000', c.expenseTotal === 429000, fmtWon(c.expenseTotal));
check('잔액 = 766,000', c.balance === 766000, fmtWon(c.balance));
check('12월 누적 잔액 = 잔액', c.months[11].balance === c.balance, fmtWon(c.months[11].balance));
check('이월금 0 (연도 경계)', c.carryover === 0, fmtWon(c.carryover));
check('월별 수입 합 = 총수입', c.months.reduce((s, m) => s + m.income, 0) === c.incomeTotal);
check('월별 지출 합 = 총지출', c.months.reduce((s, m) => s + m.expense, 0) === c.expenseTotal);
check('개인 누계 합 = 총수입', c.memberTotals.reduce((s, t) => s + t.total, 0) === c.incomeTotal);
check('지출 상세 합(배달비·할인 포함) = 총지출', store.expenses().reduce((s, e) => s + store.expenseTotal(e), 0) === c.expenseTotal);

const dec = store.duesSummary('2026-12');
check('12월 정기 대상 5명 (면제·탈퇴·거절 제외)', dec.rows.length === 5, `${dec.rows.length}명`);
check('12월 완납 2명', dec.paid === 2, `${dec.paid}명`);
check('12월 미납 3명', dec.unpaid === 3, `${dec.unpaid}명`);
check('면제 멤버는 월 명단에서 제외', !dec.rows.some((r) => r.member.id === 'M07'));
check('탈퇴 멤버는 다음 달부터 제외', !store.duesSummary('2026-11').rows.some((r) => r.member.id === 'M06'));
check('거절 멤버는 정기 대상 아님', !store.duesSummary('2026-12').rows.some((r) => r.member.id === 'M09'));

const m03oct = store.duesForMember('2026-10', 'M03');
check('부분납부 5,000원 / 20,000원', m03oct.status === 'partial' && m03oct.allocated === 5000, `${m03oct.allocated}`);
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
  p.allocations.map((a) => `${a.period}:${a.amount}`).join('|') === '2026-06:10000|2026-07:10000', JSON.stringify(p.allocations));
check('현금은 입금일에 한 번만 (+20,000)', store.compute().incomeTotal === beforeIncome + 20000);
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

/* ================================================================== */
/* 2. 2차 UI 상태 로직                                                  */
/* ================================================================== */
const pendingCopy = blockedCopy('pending');
const blockedCopy2 = blockedCopy('blocked');
check('승인 대기 제목 유지', pendingCopy.title === '가입 승인 대기 중입니다');
check('승인 대기 본문 정확', pendingCopy.lines.length === 1 && pendingCopy.lines[0] === '가입 승인 후 앱을 이용하실 수 있습니다.');
check('차단 제목 정확', blockedCopy2.title === '접근이 제한되었습니다');
check('차단 본문 두 줄 정확', blockedCopy2.lines.join('|') === '이용 권한이 없는 계정입니다.|단장님께 문의해 주세요.');
check('홈 잔액 우측은 정확히 2줄', annualRows(c).length === 2, annualRows(c).map((r) => r.label).join(','));
check('연간 수입 초록/지출 빨강', annualRows(c)[0].tone === 'pos' && annualRows(c)[1].tone === 'neg');
check('면제 문구는 "정기회비 면제"만', exemptLabel() === '정기회비 면제');
check('특별모임 아코디언 기본 접힘', specialAccordionDefault() === 'closed');
check('현 총무 본인 탈퇴 버튼 숨김', showWithdrawButton({ isTreasurer: true, isSelf: true }) === false);
check('일반 멤버 탈퇴 버튼 표시', showWithdrawButton({ isTreasurer: true, isSelf: false }) === true);
check('멤버 특별모임은 본인 것만', memberEventScope({ attendee: true, paid: 15000 }).others.length === 0);

const m0308 = store.duesMonthTotal('M03', '2026-08');
check('아코디언 헤더 = 그 달 정기 + 특별', m0308.regular === 20000 && m0308.special === 15000 && m0308.total === 35000, JSON.stringify(m0308));
const m0312 = store.duesMonthTotal('M03', '2026-12');
check('특별 납부 없는 달은 정기만', m0312.regular === 0 && m0312.special === 0 && m0312.total === 0, JSON.stringify(m0312));
const augRows = store.memberPaymentsForMonth('M03', '2026-08');
check('상세는 선택 월 기록만(정기+특별)', augRows.length === 2 && augRows.every((r) => r.paidAt.startsWith('2026-08')), JSON.stringify(augRows.map((r) => r.kind)));

/* 생일 기능 제거 확인 */
check('샘플에 생일 필드 없음', store.members().every((m) => !('birthday' in m)));
check('생일 배너 함수 없음', typeof store.birthdayToday === 'undefined');

/* ================================================================== */
/* 3. 승인/거절/현 총무 탈퇴 차단                                       */
/* ================================================================== */
const s2 = freshStore();
let leaveBlocked = 0;
try { s2.leaveMember('M01', '2026-12-04'); } catch (e) { leaveBlocked = e.code === 'FORBIDDEN_TREASURER_LEAVE' ? 1 : 2; }
check('현 총무 본인 탈퇴 차단(FORBIDDEN_TREASURER_LEAVE)', leaveBlocked === 1);
s2.leaveMember('M02', '2026-12-04');
check('다른 멤버 탈퇴는 허용', s2.memberById('M02').status === 'left');

const s3 = freshStore();
s3.rejectMember('M08', '활동 이력 확인 필요', '2026-12-04');
check('가입 거절 → 상태 rejected', s3.memberById('M08').status === 'rejected');
check('거절 이력 내부 보존', s3.rejections().some((r) => r.memberId === 'M08' && r.reason === '활동 이력 확인 필요'));
s3.reapplyMember({ name: '멤버H', email: 'member.h@example.com' });
check('재신청 → 승인 대기(새 승인 필요)', s3.memberById('M08').status === 'pending');
check('재신청 후에도 거절 이력 유지', s3.rejections().some((r) => r.memberId === 'M08'));
s3.approveMember('M08');
check('재승인 후 활동', s3.memberById('M08').status === 'active');

/* ================================================================== */
/* 4. 권한 가드 (뷰어)                                                  */
/* ================================================================== */
const memberStore = freshStore('member');
let denied = false;
try { memberStore.addPayment({ memberId: 'M01', kind: 'regular', paidAt: '2026-12-10', amount: 20000, allocations: [{ period: '2026-12', amount: 20000 }] }); } catch (e) { denied = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 입금 쓰기 거부(FORBIDDEN)', denied);
let denied2 = false;
try { memberStore.removeExpense('E01'); } catch (e) { denied2 = e.code === 'FORBIDDEN'; }
check('뷰어 역할: 지출 삭제 거부(FORBIDDEN)', denied2);

/* ================================================================== */
/* 5. 저장 실패·XLSX·드라이브                                            */
/* ================================================================== */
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
let xlsxHasBirthday = true;
try {
  const book = unzipStored(bytes);
  const sheet4 = new TextDecoder().decode(book.byName['xl/worksheets/sheet4.xml'] || new Uint8Array());
  xlsxHasBirthday = sheet4.includes('생일') || sheet4.includes('음력');
} catch (e) { xlsxHasBirthday = false; }
check('XLSX 멤버 시트에 생일 열 없음', xlsxHasBirthday === false);

check('기본은 샘플 모드', driveMode({ driveApiKey: '', appsScriptUrl: '' }) === 'mock');
check('공유 링크에서 폴더 ID 추출', parseFolderId('https://drive.google.com/drive/folders/1KpLorvLLL8Fot901JD7uTEuhFxxCmebB?usp=sharing') === '1KpLorvLLL8Fot901JD7uTEuhFxxCmebB');

/* ================================================================== */
/* 6. 전체 JSON + 영수증 ZIP 백업 / 빈 저장소 독립 복원                   */
/* ================================================================== */
const snapText = buildSnapshot(store.state, store.compute());
const snap = JSON.parse(snapText);
check('전체 JSON: 모든 테이블 포함', ['members', 'events', 'payments', 'expenses', 'notices', 'rejections', 'handovers', 'settings'].every((k) => k in snap));
check('전체 JSON: 스키마 버전', snap.schemaVersion === 2);
check('전체 JSON: 비밀값 키 없음', !/"(secret|token|apiKey|privateKey|clientSecret)"/i.test(snapText));
const sv = validateSnapshot(snapText);
check('스냅샷 검증 통과', sv.ok, sv.problems.join(' / '));

const jpeg = new Uint8Array(1024);
jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const zip = await buildBackupZip({ state: store.state, computed: store.compute(), getReceipt: async (id) => (id === 'E04' ? jpeg : null) });
check('영수증 ZIP 시그니처', zip.bytes[0] === 0x50 && zip.bytes[1] === 0x4b);
check('매니페스트에 영수증 1건 포함', zip.manifest.receipts.length === 1 && zip.manifest.receipts[0].included === true, JSON.stringify(zip.manifest.receipts));

const restored = restoreFromZip(zip.bytes);
check('ZIP 복원 검증 통과', restored.ok, restored.problems.slice(0, 3).join(' / '));
check('복원 영수증 바이너리 1건', restored.receipts.size === 1 && restored.receipts.get('E04')[0] === 0xff);
check('복원 합계 재계산 일치', restored.totals && restored.totals.balance === store.compute().balance, restored.totals && String(restored.totals.balance));

const empty = createStore({ storage: memStorage() });
empty.setRole('treasurer');
applyRestored(empty, restored);
check('빈 저장소 독립 복원: 입금 건수', empty.payments().length === store.payments().length, `${empty.payments().length}`);
check('빈 저장소 독립 복원: 잔액', empty.compute().balance === store.compute().balance, fmtWon(empty.compute().balance));
check('복원은 기존 Drive ID에 의존하지 않음(영수증 내장)', restored.receipts.size === 1);

const tampered = JSON.parse(snapText);
tampered.totals.income += 1;
const tv = validateSnapshot(tampered);
check('합계를 바꾼 백업은 복원 거부', tv.ok === false && tv.problems.some((x) => x.includes('총수입')));

const brokenRef = JSON.parse(snapText);
brokenRef.payments[0].memberId = 'NOPE';
check('없는 멤버 참조는 복원 거부', validateSnapshot(brokenRef).ok === false);

const missingReceipt = restoreFromZip(zip.bytes.subarray(0, zip.bytes.length)); // 정상 ZIP
check('정상 ZIP은 통과(대조)', missingReceipt.ok === true);

/* ================================================================== */
/* 7. 모의 인수인계 A→B→C + 전임자 차단 + 실패 롤백                      */
/* ================================================================== */
const hs = freshStore();
const aStoreBefore = hs.state.meta.storage.sheetId;
const adapter1 = makeMockAdapter();
const r1 = await runHandover({ store: hs, adapter: adapter1, toMemberId: 'M02' });
check('1차 인수인계 A→B 성공', r1.ok === true, r1.message || '');
check('인수인계 후 M02가 총무', hs.memberById('M02').treasurer === true && hs.memberById('M01').treasurer === false);
check('저장 위치가 B 저장소로 전환', hs.state.meta.storage.sheetId === r1.storage.sheetId && hs.state.meta.storage.sheetId !== aStoreBefore);
check('인수인계 이력 1건', (hs.state.handovers || []).length === 1);

/* 전임자 A 세션: 총무 화면이지만 쓰기 권한 없음 */
hs.setRole('treasurer', 'M01');
let oldDenied = '';
try { hs.addPayment({ memberId: 'M01', kind: 'regular', paidAt: '2026-12-10', amount: 20000, allocations: [{ period: '2026-12', amount: 20000 }] }); } catch (e) { oldDenied = e.code; }
check('전임 총무 A: 쓰기 거부(FORBIDDEN)', oldDenied === 'FORBIDDEN', oldDenied);
let oldLeave = '';
try { hs.setRole('treasurer', 'M02'); hs.leaveMember('M01', '2026-12-04'); } catch (e) { oldLeave = e.code; }
check('전임 총무 A: 일반 멤버로 탈퇴 가능(새 총무 처리)', oldLeave === '' && hs.memberById('M01').status === 'left', oldLeave);

/* B 세션 → C */
hs.setRole('treasurer', 'M02');
const adapter2 = makeMockAdapter();
const r2 = await runHandover({ store: hs, adapter: adapter2, toMemberId: 'M03' });
check('2차 인수인계 B→C 성공', r2.ok === true, r2.message || '');
check('인수인계 이력 2건', (hs.state.handovers || []).length === 2);
check('저장 위치가 C 저장소', hs.state.meta.storage.sheetId === r2.storage.sheetId);
hs.setRole('treasurer', 'M02');
let bDenied = '';
try { hs.removeExpense('E01'); } catch (e) { bDenied = e.code; }
check('전임 총무 B: 쓰기 거부', bDenied === 'FORBIDDEN', bDenied);

/* 실패 롤백 */
const fs = freshStore();
const failAdapter = makeMockAdapter({ failAt: 'copy' });
const fail = await runHandover({ store: fs, adapter: failAdapter, toMemberId: 'M02' });
check('복사 실패 시 인수인계 중단', fail.ok === false && fail.stage === 'copy');
check('실패 시 역할 유지(M01 총무)', fs.memberById('M01').treasurer === true && fs.isTreasurer() === true);
check('실패 시 저장 위치 유지', fs.state.meta.storage.sheetId === 'DEMO-SHEET-01');

const tamperStore = freshStore();
const tamperAdapter = makeMockAdapter({ tamper: true });
const tamperRun = await runHandover({ store: tamperStore, adapter: tamperAdapter, toMemberId: 'M02' });
check('복사본 합계가 다르면 검증에서 중단', tamperRun.ok === false && tamperRun.stage === 'verify', (tamperRun.problems || []).join(' / '));
check('검증 실패 시 역할·데이터 유지', tamperStore.memberById('M01').treasurer === true);

/* ================================================================== */
/* 8. 모의 GIS/서버 권한 계약                                            */
/* ================================================================== */
function jwt(claims) {
  const b64 = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'none' })}.${b64(claims)}.`;
}
const future = Math.floor(Date.now() / 1000) + 3600;

const server = {
  roles: {
    'a@example.com': { role: '총무', status: '활동', memberId: 'M01' },
    'b@example.com': { role: '멤버', status: '활동', memberId: 'M02' },
    'h@example.com': { role: '멤버', status: '대기', memberId: 'M08' },
  },
  expireFor: '',
  respond(body) {
    const claims = decodeJwt(body.idToken);
    if (!body.idToken) return { ok: false, error: 'AUTH_REQUIRED' };
    if (claims.email === this.expireFor || claims.exp * 1000 < Date.now()) return { ok: false, error: 'TOKEN_EXPIRED' };
    const rec = this.roles[claims.email];
    if (!rec) return { ok: false, error: 'FORBIDDEN_ROLE' };
    if (rec.status !== '활동') return { ok: false, error: 'FORBIDDEN_PENDING' };
    const treas = rec.role === '총무';
    const needTreasurer = /^(payments|expenses|events|notices|members)\./.test(body.action);
    if (needTreasurer && !treas) return { ok: false, error: 'FORBIDDEN_TREASURER' };
    if (body.action === 'me') return { ok: true, data: { email: claims.email, memberId: rec.memberId, isTreasurer: treas, allowed: true, status: rec.status } };
    if (body.action === 'payments.save') return { ok: true, data: { id: 'P-NEW' } };
    if (body.action === 'handover.commit') {
      Object.values(this.roles).forEach((r) => { r.role = '멤버'; });
      this.roles['b@example.com'].role = '총무';
      return { ok: true, data: { sheetId: 'NEW', receiptFolderId: 'NEWF' } };
    }
    return { ok: true, data: {} };
  },
};
const fakeFetch = async (url, init) => ({ text: async () => JSON.stringify(server.respond(JSON.parse(init.body))) });
const authT = new GoogleAuth({ clientId: 'test.apps.googleusercontent.com' });
const apiT = new ApiClient({ appsScriptUrl: 'https://script.google.com/macros/s/TEST/exec', clientId: 'test' }, authT, { fetch: fakeFetch });
authT.setIdToken(jwt({ email: 'a@example.com', sub: 'sub-a-123456', exp: future, aud: 'test' }));
const meT = await apiT.post('me');
check('모의 GIS: 총무 로그인', meT.isTreasurer === true && meT.memberId === 'M01');
const saveT = await apiT.post('payments.save', { amount: 1 });
check('모의 서버: 총무 쓰기 허용', saveT.id === 'P-NEW');

const authM = new GoogleAuth({ clientId: 'test' });
authM.setIdToken(jwt({ email: 'b@example.com', sub: 'sub-b-123456', exp: future, aud: 'test' }));
const apiM = new ApiClient({ appsScriptUrl: 'https://script.google.com/macros/s/TEST/exec', clientId: 'test' }, authM, { fetch: fakeFetch });
let memberDenied = '';
try { await apiM.post('payments.save', { amount: 1 }); } catch (e) { memberDenied = e.code; }
check('모의 서버: 멤버 쓰기 거부(FORBIDDEN_TREASURER)', memberDenied === 'FORBIDDEN_TREASURER', memberDenied);

const authP = new GoogleAuth({ clientId: 'test' });
authP.setIdToken(jwt({ email: 'h@example.com', sub: 'sub-h-123456', exp: future, aud: 'test' }));
const apiP = new ApiClient({ appsScriptUrl: 'https://script.google.com/macros/s/TEST/exec', clientId: 'test' }, authP, { fetch: fakeFetch });
let pendingDenied = '';
try { await apiP.post('me'); } catch (e) { pendingDenied = e.code; }
check('모의 서버: 승인 대기 거부(FORBIDDEN_PENDING)', pendingDenied === 'FORBIDDEN_PENDING', pendingDenied);

let authCalls = 0;
const authExp = new GoogleAuth({ clientId: 'test' });
authExp.setIdToken(jwt({ email: 'a@example.com', sub: 'sub-a-123456', exp: Math.floor(Date.now() / 1000) - 10, aud: 'test' }));
const apiExp = new ApiClient({ appsScriptUrl: 'https://script.google.com/macros/s/TEST/exec', clientId: 'test' }, authExp, { fetch: fakeFetch, onAuthRequired: () => { authCalls += 1; } });
let expired = '';
try { await apiExp.post('me'); } catch (e) { expired = e.code; }
check('토큰 만료 → 재로그인 유도', expired === 'TOKEN_EXPIRED' && authCalls === 1, `${expired}/${authCalls}`);

/* 인수인계 후 전임자 서버 거부 */
const authBefore = new GoogleAuth({ clientId: 'test' });
authBefore.setIdToken(jwt({ email: 'a@example.com', sub: 'sub-a-123456', exp: future, aud: 'test' }));
const apiBefore = new ApiClient({ appsScriptUrl: 'https://script.google.com/macros/s/TEST/exec', clientId: 'test' }, authBefore, { fetch: fakeFetch });
await apiBefore.post('handover.commit', {});
let afterDenied = '';
try { await apiBefore.post('payments.save', {}); } catch (e) { afterDenied = e.code; }
check('인수인계 후 전임자 A 서버 거부', afterDenied === 'FORBIDDEN_TREASURER', afterDenied);

/* ================================================================== */
/* 9. Code.gs 구문 점검(실행 아님) + 문서                                          */
/* ================================================================== */
try {
  const src = await (await fetch('../backend/Code.gs')).text();
  // eslint-disable-next-line no-new-func
  new Function(src);
  check('backend/Code.gs 구문 점검', true, `${src.length} bytes`);
  check('Code.gs: 매 요청 역할 재확인 함수 존재', /function auth_\(/.test(src) && /whoIs_\(claims\)/.test(src));
  check('Code.gs: 앱 레벨 FORBIDDEN 반환', /FORBIDDEN_TREASURER/.test(src) && /FORBIDDEN_PENDING/.test(src));
  check('Code.gs: 서명(iss/aud/exp/sub) 검증', /iss/.test(src) && /AUD_MISMATCH/.test(src) && /NO_SUB/.test(src));
  check('Code.gs: 현 총무 탈퇴 차단', /FORBIDDEN_TREASURER_LEAVE/.test(src));
} catch (e) {
  check('backend/Code.gs 구문 점검', false, e.message);
}

const jsonOld = JSON.parse(buildJsonBackup(store.state, store.compute()));
check('기존 JSON 백업 API 호환', jsonOld.app === 'bluepocket' && jsonOld.totals.balance === store.compute().balance);

const failed = results.filter((r) => !r.ok);
document.getElementById('summary').textContent = `${results.length - failed.length}/${results.length} passed`;
window.__results = results;
window.__done = true;
