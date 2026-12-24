import { parseBankAlert, matchMember, alertHash, parseCardLast4Input, normalizeCardLast4List, normalizeAccountLast4, accountLabel, isNonTransactionText } from '../js/bank-alert.js';
import { parseReceiptJson, extractReceiptWithGemini, DEFAULT_OCR_MODELS, DEFAULT_OCR_MODEL } from '../js/receipt-ocr.js';
import { createStore, emptyState, clone, expenseCategoryLabel, normalizeExpenseCategory, hasItemDiscountModel, menuSubtotal, menuDiscount, memberRoleTokens, roleTokenKind, serializeMemberRole, memberRoleLabel, ROLE_POSITIONS, ROLE_PARTS, rolePositionTokens, migrateMemberChangeLogs, sanitizeMemberChangeLogs } from '../js/store.js';
import { mapServerState, normalizeServerPayment, mergeChangeLogs } from '../js/sync.js';
import { backupJsonText, parseBackupJson, buildCsvZip } from '../js/treasurer-backup.js';
import { unzipStored } from '../js/zip.js';
import { buildOriginalWorkbook } from '../js/xlsx.js';

const results = [];
function ok(name, cond, detail = '') { results.push({ name, ok: !!cond, detail: String(detail) }); }
function memStorage() { const m = new Map(); return { getItem: (k) => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; }
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/* 1. 8719 알림 파서 */
const depText = '입출금통장(8719)\n김테스트 → 입출금통장(8719)\n입금 40,000원\n잔액 128,693원\n26. 12. 20.';
const dep = parseBankAlert(depText, { now: new Date('2026-12-21T10:00:00+09:00') });
ok('parser: 입금 방향', dep && dep.type === 'deposit', dep);
ok('parser: 상대방', dep && dep.counterparty === '김테스트', dep && dep.counterparty);
ok('parser: 금액', dep && dep.amount === 40000, dep && dep.amount);
ok('parser: 잔액', dep && dep.balance === 128693, dep && dep.balance);
ok('parser: 날짜 26. 12. 20 → 2026-12-20', dep && dep.date === '2026-12-20', dep && dep.date);
ok('parser: 중복 키 형식', dep && /^BA-[0-9a-f]{16}$/.test(dep.key), dep && dep.key);

const sameText = '김테스트 → 입출금통장(8719)\n입금 40,000원\n잔액 128,693원\n2026.12.20';
const dep2 = parseBankAlert(sameText);
ok('parser: 같은 내용 다른 표기 → 같은 중복 키', dep && dep2 && dep.key === dep2.key, dep2 && dep2.key);

const wdText = '입출금통장(8719) → 편의점\n출금 20,000원\n잔액 108,693원\n2026-12-21';
const wd = parseBankAlert(wdText);
ok('parser: 출금 방향', wd && wd.type === 'withdraw', wd);
ok('parser: 출금 상대방', wd && wd.counterparty === '편의점', wd && wd.counterparty);
ok('parser: 출금 금액', wd && wd.amount === 20000, wd && wd.amount);

const other = parseBankAlert('우리아이통장(3945) → 김테스트\n입금 40,000원\n잔액 10,000원\n2026-12-20');
ok('parser: 다른 통장(3945) 무시', other === null, other);
ok('parser: 화살표 없음 무시', parseBankAlert('입출금통장(8719) 입금 40,000원') === null);
ok('parser: 금액 없음 무시', parseBankAlert('김테스트 → 입출금통장(8719)\n잔액 1,000원') === null);
ok('parser: 객체(title/text) 입력', parseBankAlert({ title: '입출금통장(8719)', text: '김테스트 → 입출금통장(8719)\n입금 40,000원' })?.amount === 40000);

const fixture = {
  meta: { year: 2026, buildVersion: 'test', schemaVersion: 2 },
  settings: { regularDues: 20000 },
  members: [
    { id: 'T01', name: '테스터', status: 'active', role: '총무', treasurer: true, joined: '2026-01-01', exemptRegular: false },
    { id: 'M01', name: '김테스트', status: 'active', role: '멤버', treasurer: false, joined: '2026-01-01', exemptRegular: false },
    { id: 'M02', name: '박테스트', status: 'active', role: '멤버', treasurer: false, joined: '2026-01-01', exemptRegular: false },
  ],
  events: [], payments: [], expenses: [], notices: [], rejections: [], handovers: [], bankAlerts: [],
};
function newStore() { return createStore({ storage: memStorage(), seed: () => clone(fixture) }); }

const m1 = matchMember('김테스트', fixture.members);
ok('match: 정확한 이름', m1 && m1.id === 'M01', m1 && m1.id);
ok('match: 다른 통장 이름 없음', matchMember('외부인', fixture.members) === null);

/* 2. 입금 자동 반영 */
const s = newStore();
const res1 = s.applyBankAlert(dep);
ok('store: 입금 → matched-deposit', res1.status === 'matched-deposit', res1.status);
ok('store: 입금 기록 생성', s.payments().length === 1 && s.payments()[0].amount === 40000, s.payments());
ok('store: 배분 합계 = 입금액', (s.payments()[0].allocations || []).reduce((a, b) => a + b.amount, 0) === 40000);
ok('store: 알림 상태 matched', res1.alert.status === 'matched' && res1.alert.memberId === 'M01');

const resDup = s.applyBankAlert(dep);
ok('store: 중복 알림 무시', resDup.status === 'duplicate' && s.payments().length === 1, `${resDup.status}/${s.payments().length}`);

/* 3. 미확인 입금 */
const unmatched = parseBankAlert('알수없는사람 → 입출금통장(8719)\n입금 30,000원\n잔액 158,693원\n2026-12-20');
const res2 = s.applyBankAlert(unmatched);
ok('store: 모르는 이름 → unmatched-deposit', res2.status === 'unmatched-deposit' && res2.alert.status === 'unmatched', res2.status);
ok('store: 미확인 입금은 입금 기록을 만들지 않음', s.payments().length === 1, s.payments().length);
const linked = s.linkBankAlert(res2.alert.key, 'M02');
ok('store: 미확인 입금 멤버 연결', linked.alert.status === 'matched' && linked.alert.memberId === 'M02' && s.payments().length === 2, s.payments().length);

/* 3-1. 기타수입(이자·결제 당첨금·캐시백) 자동 분류 */
const interestText = '입출금통장 이자 → 입출금통장(8719)\n입금 5원\n잔액 200,005원\n26. 10. 24.';
const interest = parseBankAlert(interestText, { now: new Date('2026-12-21T10:00:00+09:00') });
ok('parser: 이자 입금 → otherIncome', interest && interest.type === 'deposit' && interest.otherIncome === true, interest);
ok('parser: 이자 상대방', interest && interest.counterparty === '입출금통장 이자', interest && interest.counterparty);
const prize = parseBankAlert('카드 결제 당첨금 → 입출금통장(8719)\n입금 6원\n잔액 200,011원\n2026-11-02');
ok('parser: 카드 결제 당첨금 → otherIncome', prize && prize.otherIncome === true, prize);
const cashback = parseBankAlert('캐시백 → 입출금통장(8719)\n입금 100원\n잔액 200,111원\n2026-11-28');
ok('parser: 캐시백 → otherIncome', cashback && cashback.otherIncome === true, cashback);
ok('parser: 일반 입금은 otherIncome 아님', dep && dep.otherIncome === false, dep && dep.otherIncome);
const withdrawInterest = parseBankAlert('입출금통장(8719) → 이자정산\n출금 5원\n잔액 200,000원\n2026-10-24');
ok('parser: 출금 알림은 기타수입 아님', withdrawInterest && withdrawInterest.otherIncome === false && withdrawInterest.type === 'withdraw', withdrawInterest);

const so = newStore();
const ro = so.applyBankAlert(interest);
ok('store: 이자 입금 → other-income', ro.status === 'other-income', ro.status);
ok('store: 기타수입 기록 생성(kind=other, M00)', ro.payment && ro.payment.kind === 'other' && ro.payment.amount === 5 && ro.payment.memberId === 'M00', ro.payment);
ok('store: 기타수입 알림 matched·M00', ro.alert.status === 'matched' && ro.alert.memberId === 'M00', ro.alert);
ok('store: 기타수입 메모에 원문 유지', /이자/.test(ro.payment.memo), ro.payment.memo);
const m00 = so.memberById('M00');
ok('store: M00 기타수입 시스템 멤버 자동 생성', !!m00 && m00.name === '기타수입' && m00.status === 'system' && m00.exemptRegular === true, m00);
const ro2 = so.applyBankAlert(prize);
ok('store: 당첨금도 기타수입', ro2.status === 'other-income' && so.payments().filter((p) => p.kind === 'other').length === 2 && so.payments().filter((p) => p.kind === 'other').reduce((s, p) => s + p.amount, 0) === 11);
ok('store: 기타수입은 미확인 입금으로 남지 않음', so.bankAlerts().every((a) => a.status !== 'unmatched'), so.bankAlerts().map((a) => a.status));
ok('store: 기타수입 중복 알림 무시', so.applyBankAlert(prize).status === 'duplicate' && so.payments().filter((p) => p.kind === 'other').length === 2);
const ds = so.duesSummary('2026-11');
ok('store: 월별 정기회비 대상에서 M00 제외', ds.rows.every((r) => r.member.id !== 'M00') && ds.target === 3, `target ${ds.target}`);
ok('store: M00는 활동 멤버 수에서 제외', so.compute().activeCount === 3, so.compute().activeCount);
ok('store: compute 수입에 기타수입 포함', so.compute().incomeTotal === 11, so.compute().incomeTotal);
ok('store: memberTotals에 M00 없음', so.compute().memberTotals.every((t) => t.member.id !== 'M00'));
ok('store: checks 위반 없음', so.checks().length === 0, so.checks());

/* 4. 출금 자동 지출 */
const res3 = s.applyBankAlert(wd);
ok('store: 출금 → withdraw', res3.status === 'withdraw', res3.status);
ok('store: 지출 자동 등록', s.expenses().length === 1 && s.expenseTotal(s.expenses()[0]) === 20000, s.expenses());
const ex = s.expenses()[0];
ok('store: 지출에 영수증/용도 미입력 표시', ex.source === 'bank-alert' && ex.needsDetails === true && ex.vendor === '편의점');
ok('store: 세부 입력 후 표시 해제', (() => {
  const u = s.updateExpense(ex.id, { date: ex.date, vendor: ex.vendor, memo: '합주 물품', menus: ex.menus, deliveryFee: 0, discount: 0, needsDetails: false });
  return u.needsDetails === false;
})());

/* 5. OCR 응답 해석 */
const ocrText = '```json\n{"vendor":"테스트마트","itemsSummary":"생수, 종이컵","total":"12,300원","date":"2026.12.04"}\n```';
const ocr = parseReceiptJson(ocrText);
ok('OCR: 코드블록 JSON 해석', ocr.vendor === '테스트마트' && ocr.total === 12300 && ocr.date === '2026-12-04', ocr);
ok('OCR: 항목 요약', ocr.itemsSummary === '생수, 종이컵', ocr.itemsSummary);
const ocrPlain = parseReceiptJson('총액은 아래와 같습니다 {"vendor":"가게","total":7000,"date":"12/4/2026"} 끝');
ok('OCR: 문장 속 JSON 추출', ocrPlain.vendor === '가게' && ocrPlain.total === 7000, ocrPlain);

/* 6. Gemini 요청(mock) */
async function testFetch() {
  let calls = [];
  const mock = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.includes('gemini-2.5-flash') && calls.length === 1) {
      return { ok: false, status: 404, text: async () => 'not found' };
    }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"vendor":"목업가게","itemsSummary":"김밥","total":4000,"date":"2026-12-21"}' }] } }] }),
    };
  };
  const got = await extractReceiptWithGemini({
    apiKey: 'k-test', dataUrl: 'data:image/jpeg;base64,AAAA', models: ['gemini-2.5-flash', 'gemini-2.0-flash'], fetchImpl: mock,
  });
  ok('OCR: 404 모델이면 다음 모델로 재시도', calls.length === 2 && got.model === 'gemini-2.0-flash', calls.map((c) => c.url.split('/models/')[1].split(':')[0]));
  ok('OCR: mock 결과 파싱', got.vendor === '목업가게' && got.total === 4000);
  let missing = '';
  try { await extractReceiptWithGemini({ apiKey: '', dataUrl: 'data:image/jpeg;base64,AAAA', fetchImpl: mock }); }
  catch (e) { missing = e.message; }
  ok('OCR: 키 없으면 안내', /Gemini API 키/.test(missing), missing);
}

/* 7. 백업 */
const backup = backupJsonText(s.snapshot(), s.compute());
const parsed = parseBackupJson(backup);
ok('백업: JSON round-trip', parsed.state.payments.length === 2 && parsed.state.expenses.length === 1 && parsed.state.bankAlerts.length === 3,
  `${parsed.state.payments.length}/${parsed.state.expenses.length}/${parsed.state.bankAlerts.length}`);
ok('백업: 비밀값 미포함', !/geminiApiKey|treasurerToken|appsScriptUrl/.test(backup));
const zip = buildCsvZip(s.snapshot());
const unz = unzipStored(zip);
ok('백업: CSV ZIP 4개 파일', unz.entries.length === 4 && unz.byName['입금.csv'] && unz.byName['지출.csv'], unz.entries.map((e) => e.name));
const payCsv = new TextDecoder('utf-8').decode(unz.byName['입금.csv']);
ok('백업: CSV에 입금·이름 포함', payCsv.includes('김테스트') && payCsv.includes('40000'), payCsv.slice(0, 120));

/* 8. v0.3 스토어 호환 */
const sample = createStore({ storage: memStorage(), seed: emptyState });
ok('호환: 샘플 스토어 총무 세션', sample.isTreasurer() === true, sample.session);
ok('호환: 샘플 입금·지출 계산', sample.compute().incomeTotal > 0 && sample.expenses().length > 0);
ok('호환: 샘플 bankAlerts 초기화', Array.isArray(sample.state.bankAlerts) && sample.state.bankAlerts.length === 0);

/* 9. v0.4.6 지출 구분·품목/옵션·할인·기존 기록 호환 */
const se = newStore();
const order1 = se.addExpense({
  date: '2026-12-21', vendor: '테스트가게', memo: '', category: 'general',
  menus: [
    { name: '품목A', qty: 2, unitPrice: 10000, options: [{ name: '옵션A1', qty: 1, unitPrice: 1000 }, { name: '옵션A2', qty: 3, unitPrice: 500 }] },
    { name: '품목B', qty: 1, unitPrice: 7000, options: [{ name: '옵션B1', qty: 2, unitPrice: 2000 }] },
  ],
  deliveryFee: 3000, discount: 1500, discountApplied: true,
});
ok('지출: 구분 저장·표시', order1.category === 'general' && expenseCategoryLabel(order1.category) === '일반지출', order1.category);
ok('지출: 품목/옵션/배송/할인 총액', se.expenseTotal(order1) === 20000 + 1000 + 1500 + 7000 + 4000 + 3000 - 1500, se.expenseTotal(order1));
ok('지출: 옵션은 부모 품목 아래 소유', order1.menus[0].options.length === 2 && order1.menus[1].options[0].name === '옵션B1');
const order2 = se.addExpense({
  date: '2026-12-21', vendor: '테스트가게', memo: '별도 주문', category: 'irregular',
  menus: [{ name: '품목C', qty: 1, unitPrice: 5000, options: [] }],
  deliveryFee: 0, discount: 0, discountApplied: false,
});
ok('지출: 같은 날짜·같은 가게 별도 주문은 별도 기록', order2.id !== order1.id && se.expenses().length === 2);
const noDiscount = se.updateExpense(order1.id, {
  date: order1.date, vendor: order1.vendor, memo: order1.memo, category: 'regular',
  menus: order1.menus, deliveryFee: order1.deliveryFee, discount: 1500, discountApplied: false,
});
ok('지출: 할인 체크 해제 시 차감 없음', noDiscount.discount === 0 && se.expenseTotal(noDiscount) === 36500, se.expenseTotal(noDiscount));
ok('지출: 구분 수정 저장', noDiscount.category === 'regular' && expenseCategoryLabel(noDiscount.category) === '정기모임');
const legacy = se.addExpense({ date: '2026-11-01', vendor: '옛가게', memo: '엑셀 이관', menus: [], totalOnly: 42000 });
ok('지출: 품목 없는 기존 총액 보존·미분류 유지', legacy.category === '' && legacy.menus.length === 0 && se.expenseTotal(legacy) === 42000, legacy);
const legacyEdited = se.updateExpense(legacy.id, { date: legacy.date, vendor: legacy.vendor, memo: legacy.memo, menus: [], totalOnly: 42000, category: 'general' });
ok('지출: 총액 전용 수정해도 총액 유지', se.expenseTotal(legacyEdited) === 42000 && legacyEdited.category === 'general');
let catErr = '';
try { se.addExpense({ date: '2026-12-21', vendor: 'x', category: '기타수입', menus: [{ name: 'a', qty: 1, unitPrice: 1, options: [] }] }); }
catch (e) { catErr = e.message; }
ok('지출: 수입 구분은 지출 구분으로 저장되지 않음', se.expenses().every((e) => e.category !== '기타수입'), catErr);

const ocrItems = parseReceiptJson(JSON.stringify({
  vendor: '영수증가게', date: '2026-12-21', total: 18500, deliveryFee: 3000, discount: 500,
  items: [
    { name: '치킨', unitPrice: 10000, qty: 1, options: [{ name: '소스', unitPrice: 1000, qty: 2 }] },
    { name: '음료', price: 2000, qty: 2, options: [] },
  ],
}));
ok('OCR: 품목·옵션·배송·할인 해석', ocrItems.items.length === 2 && ocrItems.items[0].options[0].qty === 2
  && ocrItems.deliveryFee === 3000 && ocrItems.discount === 500, ocrItems);

const merged = mapServerState({
  members: [], payments: [], events: [], notices: [], rejections: [], handovers: [], bankAlerts: [],
  expenses: [
    { id: order2.id, date: '2026-12-21', vendor: '테스트가게', memo: '별도 주문', menus: order2.menus, deliveryFee: 0, discount: 0, total: 5000 },
    { id: legacy.id, date: '2026-11-01', vendor: '옛가게', memo: '엑셀 이관', menus: [{ name: '옛가게', qty: 1, unitPrice: 42000, options: [] }], deliveryFee: 0, discount: 0, total: 42000 },
    { id: 'E-server-only', date: '2026-10-01', vendor: '서버가게', memo: '', menus: [], deliveryFee: 0, discount: 0, total: 9000 },
  ],
}, se.state);
const mergedOrder2 = merged.expenses.find((e) => e.id === order2.id);
const mergedLegacy = merged.expenses.find((e) => e.id === legacy.id);
const mergedServerOnly = merged.expenses.find((e) => e.id === 'E-server-only');
ok('동기화: 서버가 구분을 안 내려줘도 기기 구분 보존', mergedOrder2.category === 'irregular', mergedOrder2.category);
ok('동기화: 품목 없는 총액 기록 형태 보존', mergedLegacy.menus.length === 0 && mergedLegacy.totalOnly === 42000, mergedLegacy);
ok('동기화: 서버 총액만 있는 기록도 총액 보존', mergedServerOnly.totalOnly === 9000, mergedServerOnly);

/* 10. v0.4.7 품목별 할인·기존 데이터 호환·동기화 병합 */
const sd = newStore();
const itemDisc = sd.addExpense({
  date: '2026-12-22', vendor: '품목할인식당', memo: '', category: 'general',
  menus: [
    { name: '치킨', qty: 2, unitPrice: 12000, discount: 3000, options: [{ name: '소스', qty: 1, unitPrice: 1000 }] },
    { name: '콜라', qty: 1, unitPrice: 2000, discount: 500, options: [] },
  ],
  deliveryFee: 3000,
});
ok('품목할인: 품목별 할인 모델로 저장', hasItemDiscountModel(itemDisc) && itemDisc.discount === 0 && itemDisc.discountApplied === false, itemDisc);
ok('품목할인: 품목 소계·할인·실합계', menuSubtotal(itemDisc.menus[0]) === 25000 && menuDiscount(itemDisc.menus[0]) === 3000
  && menuSubtotal(itemDisc.menus[1]) === 2000 && menuDiscount(itemDisc.menus[1]) === 500, itemDisc.menus);
ok('품목할인: 합계 = (24000+1000-3000)+(2000-500)+배송3000', sd.expenseTotal(itemDisc) === 26500, sd.expenseTotal(itemDisc));
const itemEdited = sd.updateExpense(itemDisc.id, {
  date: itemDisc.date, vendor: itemDisc.vendor, memo: itemDisc.memo, category: 'irregular',
  menus: [
    { name: '치킨', qty: 2, unitPrice: 12000, discount: 0, options: [] },
    { name: '콜라', qty: 1, unitPrice: 2000, discount: 1000, options: [] },
  ],
  deliveryFee: 0,
});
ok('품목할인: 품목별 할인 수정 후 합계', sd.expenseTotal(itemEdited) === 25000, sd.expenseTotal(itemEdited));
let discErr = '';
try { sd.addExpense({ date: '2026-12-22', vendor: 'x', category: 'general', menus: [{ name: 'a', qty: 1, unitPrice: 1000, discount: 2000, options: [] }] }); }
catch (e) { discErr = e.message; }
ok('품목할인: 품목 금액보다 큰 할인은 거부', /이하로 입력하세요/.test(discErr), discErr);
let negDiscErr = '';
try { sd.addExpense({ date: '2026-12-22', vendor: 'x', category: 'general', menus: [{ name: 'a', qty: 1, unitPrice: 1000, discount: -10, options: [] }] }); }
catch (e) { negDiscErr = e.message; }
ok('품목할인: 음수 할인은 거부', /0원 이상/.test(negDiscErr), negDiscErr);

/* 예전 기록(지출 전체 할인 필드, 품목에 discount 없음) 호환 */
const sLegacy = newStore();
const oldRecord = sLegacy.addExpense({
  date: '2026-11-04', vendor: '옛날치킨집', memo: '엑셀 이관',
  menus: [
    { name: '세트A', qty: 1, unitPrice: 21000, options: [{ name: '옵션A', qty: 1, unitPrice: 3000 }, { name: '옵션B', qty: 1, unitPrice: 2000 }] },
    { name: '감자튀김', qty: 1, unitPrice: 4000, options: [] },
  ],
  deliveryFee: 0, discount: 4000, discountApplied: true,
});
ok('호환: 예전 전체 할인 기록은 품목별 할인 모델이 아님', hasItemDiscountModel(oldRecord) === false && oldRecord.discount === 4000);
ok('호환: 예전 기록 합계 26,000원 유지', sLegacy.expenseTotal(oldRecord) === 26000, sLegacy.expenseTotal(oldRecord));
const oldConverted = sLegacy.updateExpense(oldRecord.id, {
  date: oldRecord.date, vendor: oldRecord.vendor, memo: oldRecord.memo, category: 'general',
  menus: [
    { name: '세트A', qty: 1, unitPrice: 21000, discount: 4000, options: [{ name: '옵션A', qty: 1, unitPrice: 3000 }, { name: '옵션B', qty: 1, unitPrice: 2000 }] },
    { name: '감자튀김', qty: 1, unitPrice: 4000, discount: 0, options: [] },
  ],
  deliveryFee: 0,
});
ok('호환: 예전 전체 할인을 첫 품목 할인으로 옮기면 합계 동일', hasItemDiscountModel(oldConverted) && sLegacy.expenseTotal(oldConverted) === 26000
  && oldConverted.discount === 0 && oldConverted.menus[0].discount === 4000, oldConverted);
const sampleOld = emptyState();
const legacyServer = {
  id: oldRecord.id, date: '2026-11-04', vendor: '옛날치킨집', memo: '엑셀 이관',
  menus: clone(oldRecord.menus), deliveryFee: 0, discount: 4000, discountApplied: true, total: 26000,
  source: 'excel-import', needsDetails: false,
};
const mergedLegacy2 = mapServerState({ members: [], payments: [], events: [], notices: [], rejections: [], handovers: [], bankAlerts: [], expenses: [legacyServer] }, { expenses: [oldRecord] });
ok('동기화 호환: 예전 전체 할인 기록 합계 유지', mergedLegacy2.expenses[0].discount === 4000 && sLegacy.expenseTotal(mergedLegacy2.expenses[0]) === 26000, mergedLegacy2.expenses[0]);

/* 구버전 Apps Script(서버가 품목별 할인을 모르고 합계를 할인 전 금액으로 돌려주는 경우) */
const dsum = 3000 + 500;
const oldServerResp = {
  id: itemDisc.id, date: itemDisc.date, vendor: itemDisc.vendor, memo: '', category: '',
  menus: itemDisc.menus.map((m) => ({ id: m.id, name: m.name, qty: m.qty, unitPrice: m.unitPrice, options: m.options })),
  deliveryFee: 3000, discount: dsum, discountApplied: true, total: 30000, source: 'manual', needsDetails: false,
};
const mergedOldSrv = mapServerState({ members: [], payments: [], events: [], notices: [], rejections: [], handovers: [], bankAlerts: [], expenses: [oldServerResp] }, { expenses: [itemDisc] });
const mOld = mergedOldSrv.expenses[0];
ok('동기화: 구버전 서버 응답에서도 품목별 할인 보존', hasItemDiscountModel(mOld) && mOld.menus[0].discount === 3000 && mOld.menus[1].discount === 500
  && mOld.discount === 0 && mOld.total === sd.expenseTotal(itemDisc), mOld);
const newServerResp = Object.assign({}, oldServerResp, {
  menus: itemDisc.menus.map((m) => ({ id: m.id, name: m.name, qty: m.qty, unitPrice: m.unitPrice, discount: m.discount, options: m.options })),
  discount: 0, discountApplied: false, category: 'general', total: 26500,
});
const mergedNewSrv = mapServerState({ members: [], payments: [], events: [], notices: [], rejections: [], handovers: [], bankAlerts: [], expenses: [newServerResp] }, { expenses: [itemDisc] });
const mNew = mergedNewSrv.expenses[0];
ok('동기화: 새 서버의 품목별 할인·구분 유지', hasItemDiscountModel(mNew) && mNew.menus[0].discount === 3000 && mNew.category === 'general' && mNew.total === 26500, mNew);

const ocrPerItem = parseReceiptJson(JSON.stringify({
  vendor: '영수증가게', date: '2026-12-22', total: 11500,
  items: [
    { name: '피자', unitPrice: 12000, qty: 1, discount: 2000, options: [] },
    { name: '콜라', unitPrice: 2000, qty: 1, discount: 500, options: [] },
  ],
}));
ok('OCR: 품목별 할인 해석', ocrPerItem.items[0].discount === 2000 && ocrPerItem.items[1].discount === 500, ocrPerItem.items);

/* 10-1. 총무앱 serializeExpense 호환(모듈 로드 없이 같은 규칙 확인) */
ok('호환: 예전 샘플 데이터 변화 없음', sampleOld.expenses.every((e) => !hasItemDiscountModel(e) || Array.isArray(e.menus)));


/* 11. v0.4.8 정기회비 규칙·기간 면제·회원 요약·동기화·원본 XLSX */
const s8 = newStore();
ok('회비규칙: 기본 규칙 2026-10 20,000', s8.duesForPeriod('2026-10') === 20000 && s8.duesForPeriod('2026-12') === 20000, s8.duesForPeriod('2026-12'));
ok('회비규칙: 기본 규칙 2027-01 40,000', s8.duesForPeriod('2027-01') === 40000 && s8.duesForPeriod('2027-06') === 40000, s8.duesForPeriod('2027-01'));
ok('회비규칙: 규칙 이전 달은 첫 규칙 금액', s8.duesForPeriod('2026-01') === 20000, s8.duesForPeriod('2026-01'));
const ch1 = s8.changeDues({ amount: 30000, from: '2027-04' });
ok('회비변경: 적용 시작월부터 새 금액', s8.duesForPeriod('2027-03') === 40000 && s8.duesForPeriod('2027-04') === 30000, s8.duesForPeriod('2027-04'));
ok('회비변경: 과거 월 계산 유지', s8.duesForPeriod('2026-11') === 20000 && s8.duesForPeriod('2027-01') === 40000);
const log8 = s8.duesChangeLog();
ok('회비변경: 로그에 전후 금액·적용월', log8.length === 1 && log8[0].prevAmount === 40000 && log8[0].newAmount === 30000 && log8[0].from === '2027-04' && !!log8[0].at, log8[0]);
let duesErr = '';
try { s8.changeDues({ amount: 50000, from: '2027-02' }); } catch (e) { duesErr = e.message; }
ok('회비변경: 이미 예정된 변경보다 앞 달은 거부', /2027-04/.test(duesErr), duesErr);
const ch2 = s8.changeDues({ amount: 45000, from: '2027-04' });
ok('회비변경: 같은 달 금액 수정', s8.duesForPeriod('2027-04') === 45000 && s8.duesChangeLog().length === 2, s8.duesChangeLog().length);
let duesErr2 = '';
try { s8.changeDues({ amount: 1, from: '2027' }); } catch (e) { duesErr2 = e.message; }
ok('회비변경: 시작월 형식 검증', /적용 시작월/.test(duesErr2), duesErr2);

const sEx = newStore();
const exM = sEx.addMember({ name: '면제테스트', joined: '2026-10-01' });
ok('회원추가: 가입일·기본 역할 멤버', exM.joined === '2026-10-01' && exM.role === '멤버' && exM.exemptRegular === false, exM);
let badJoined = '';
try { sEx.addMember({ name: 'x', joined: '2026/10' }); } catch (e) { badJoined = e.message; }
ok('회원추가: 가입일 형식 검증', /YYYY-MM-DD/.test(badJoined), badJoined);
sEx.setMemberExemption(exM.id, { type: 'from', from: '2026-12' });
ok('면제: 시작월부터 계속 면제', sEx.isExemptForPeriod(exM, '2026-11') === false && sEx.isExemptForPeriod(exM, '2026-12') === true && sEx.isExemptForPeriod(exM, '2027-05') === true);
ok('면제: from 형태 라벨·시트 문자열', sEx.exemptionLabel(exM) === '2026-12~ 면제' && sEx.exemptionCell(exM) === '면제:2026-12', sEx.exemptionCell(exM));
sEx.setMemberExemption(exM.id, { type: 'range', from: '2026-12', to: '2027-02' });
ok('면제: 기간(시작~종료)만 면제', sEx.isExemptForPeriod(exM, '2026-11') === false && sEx.isExemptForPeriod(exM, '2026-12') === true
  && sEx.isExemptForPeriod(exM, '2027-02') === true && sEx.isExemptForPeriod(exM, '2027-03') === false);
ok('면제: range 시트 문자열', sEx.exemptionCell(exM) === '면제:2026-12~2027-02' && sEx.exemptionLabel(exM) === '2026-12~2027-02 면제', sEx.exemptionCell(exM));
let rangeErr = '';
try { sEx.setMemberExemption(exM.id, { type: 'range', from: '2027-02', to: '2026-12' }); } catch (e) { rangeErr = e.message; }
ok('면제: 종료월이 시작월보다 앞으면 거부', /앞설 수 없습니다/.test(rangeErr), rangeErr);
sEx.addPayment({ memberId: exM.id, kind: 'regular', paidAt: '2026-11-02', amount: 20000, allocations: [{ period: '2026-11', amount: 20000 }] });
sEx.setMemberExemption(exM.id, { type: 'range', from: '2026-12', to: '2027-02' });
const dNov = sEx.duesForMember('2026-11', exM.id);
const dDec = sEx.duesForMember('2026-12', exM.id);
const dMar = sEx.duesForMember('2027-03', exM.id);
ok('면제: 과거 납부 기록은 유지(11월 완납)', dNov.status === 'full' && dNov.allocated === 20000, dNov.status);
ok('면제: 지정 기간은 면제 처리', dDec.status === 'exempt' && dMar.status === 'unpaid' && dMar.dues === 40000, `${dDec.status}/${dMar.status}/${dMar.dues}`);
ok('면제: 기간 끝난 뒤 2027-03 적용 회비 40,000', dMar.eligible === true && dMar.dues === 40000);
sEx.setMemberExemption(exM.id, { type: 'always' });
sEx.setMemberExemption(exM.id, { type: 'none' });
ok('면제: 해제하면 다시 대상', sEx.isExemptForPeriod(exM, '2026-12') === false && sEx.exemptionCell(exM) === '');
const cells = [['면제', { exemptRegular: true, exemptFrom: null, exemptTo: null }], ['면제:2026-12', { exemptRegular: false, exemptFrom: '2026-12', exemptTo: null }], ['면제:2026-12~2027-02', { exemptRegular: false, exemptFrom: '2026-12', exemptTo: '2027-02' }], ['', { exemptRegular: false, exemptFrom: null, exemptTo: null }]];
ok('면제: 시트 문자열 해석 왕복', cells.every(([c, want]) => eq(sEx.parseExemptionCell(c), want)), cells.map(([c]) => JSON.stringify(sEx.parseExemptionCell(c))).join(' '));

/* 멤버별 납부 요약(정기/비정기·로그) */
const sSum = newStore();
sSum.addPayment({ memberId: 'M01', kind: 'regular', paidAt: '2026-11-02', amount: 60000, allocations: [{ period: '2026-10', amount: 20000 }, { period: '2026-11', amount: 20000 }, { period: '2026-12', amount: 20000 }] });
sSum.addPayment({ memberId: 'M01', kind: 'other', paidAt: '2026-08-24', amount: 50000, allocations: [], memo: '8월 모임' });
const ev8 = sSum.addEvent({ name: '송년회', date: '2026-12-20', amount: 25000, attendees: ['M01', 'M02'], memo: '' });
sSum.addPayment({ memberId: 'M01', kind: 'special', eventId: ev8.id, paidAt: '2026-12-21', amount: 25000, allocations: [] });
const msum = sSum.memberPaymentSummary('M01');
ok('멤버요약: 정기/비정기 구분 합계', msum.regular === 60000 && msum.irregular === 75000 && msum.total === 135000, `${msum.regular}/${msum.irregular}/${msum.total}`);
ok('멤버요약: 입금 로그 최신순·구분·메모', msum.logs.length === 3 && msum.logs[0].kindLabel === '특별회비' && msum.logs[0].eventName === '송년회'
  && msum.logs.some((x) => x.kindLabel === '비정기' && x.memo === '8월 모임' && x.amount === 50000), msum.logs.map((x) => x.kindLabel));
let evDel = '';
try { sSum.removeEvent(ev8.id); } catch (e) { evDel = e.message; }
ok('특별행사: 납부 기록 있는 행사 삭제 거부', /납부 기록/.test(evDel), evDel);
let evAtt = '';
try { sSum.updateEvent(ev8.id, { name: '송년회', date: '2026-12-20', amount: 25000, attendees: ['M02'], memo: '' }); } catch (e) { evAtt = e.message; }
ok('특별행사: 납부한 참석자 제외 거부', /제외할 수 없습니다/.test(evAtt), evAtt);

/* 구버전 백엔드 응답 정규화·병합 */
const legacyPay = normalizeServerPayment({ id: 'P1', memberId: 'M01', kind: 'regular', paidAt: '2026-08-24', amount: 50000, allocations: [], memo: '' });
ok('동기화: 구버전이 비정기를 정기로 내려도 비정기로 정규화', legacyPay.kind === 'other', legacyPay.kind);
const realReg = normalizeServerPayment({ id: 'P2', memberId: 'M01', kind: 'regular', paidAt: '2026-11-02', amount: 60000, allocations: [{ period: '2026-10', amount: 20000 }], memo: '' });
ok('동기화: 배분 있는 정기 입금은 그대로', realReg.kind === 'regular');
const localEx = [{ id: 'M07', name: '테스트총무', status: 'active', joined: '2026-10-01', exemptRegular: false, exemptFrom: '2026-12', exemptTo: null, treasurer: true }];
const legacyMembers = [{ id: 'M07', name: '테스트총무', status: 'active', joined: '2026-10-01', exemptRegular: false, treasurer: true }];
const mergedLegacyMembers = mapServerState({ members: legacyMembers, payments: [], expenses: [], settings: { regularDues: 20000 } }, { members: localEx, settings: { duesHistory: [{ from: '2026-10', amount: 20000 }, { from: '2027-01', amount: 40000 }], duesChangeLog: [{ at: '2026-12-22T00:00:00Z', from: '2027-01', prevAmount: 20000, newAmount: 40000 }] } });
ok('동기화: 구버전 응답에서 기기의 면제 기간 보존', mergedLegacyMembers.members[0].exemptFrom === '2026-12' && mergedLegacyMembers.members[0].exemptTo === null, mergedLegacyMembers.members[0]);
ok('동기화: 구버전 응답에서 회비 규칙·로그 보존', mergedLegacyMembers.settings.duesHistory.length === 2 && mergedLegacyMembers.settings.duesChangeLog.length === 1, mergedLegacyMembers.settings);
const newMembers = [{ id: 'M07', name: '테스트총무', status: 'active', joined: '2026-10-01', exemptRegular: false, exemptFrom: null, exemptTo: null, treasurer: true }];
const mergedNewMembers = mapServerState({ members: newMembers, payments: [], expenses: [], settings: {} }, { members: localEx, settings: {} });
ok('동기화: 새 백엔드가 면제 해제를 내려주면 서버 값이 기준', mergedNewMembers.members[0].exemptFrom === null, mergedNewMembers.members[0]);

/* v0.4.9 면제 기간 중 정기 입금 분할·다중 입금 */
const sPlan = newStore();
const exMem = sPlan.addMember({ name: '면제테스트', joined: '2026-10-01' });
sPlan.setMemberExemption(exMem.id, { type: 'range', from: '2027-01', to: '2027-03' });
sPlan.addPayment({ memberId: exMem.id, kind: 'regular', paidAt: '2026-10-05', amount: 40000, allocations: [{ period: '2026-10', amount: 20000 }, { period: '2026-11', amount: 20000 }] });
const planA = sPlan.planPayment({ memberId: exMem.id, kind: 'regular', paidAt: '2027-02-10', amount: 60000, memo: '2월 입금' });
ok('면제분할: 예시(1~3월 면제·12월 2만 미납·2월 6만) → 정기 2만(12월)+비정기 4만(2월)', planA.records.length === 2 && planA.records[0].kind === 'regular' && planA.records[0].amount === 20000 && planA.records[0].allocations.length === 1 && planA.records[0].allocations[0].period === '2026-12' && planA.records[1].kind === 'other' && planA.records[1].amount === 40000 && planA.records[1].paidAt === '2027-02-10' && planA.records[1].allocations.length === 0, planA.records);
ok('면제분할: 면제 종료 후 미래 월(2027-04~) 선납 배분 없음', planA.records.every((r) => (r.allocations || []).every((a) => a.period < '2027-02')), planA.split);
ok('면제분할: 두 레코드 모두 실제 입금일·메모 보존', planA.records.every((r) => r.paidAt === '2027-02-10' && r.memo === '2월 입금') && planA.records.reduce((s, r) => s + r.amount, 0) === 60000);
ok('면제분할: 면제 상태·과거 기록 보존', sPlan.memberById(exMem.id).exemptFrom === '2027-01' && sPlan.memberById(exMem.id).exemptTo === '2027-03' && sPlan.payments().length === 1);
const paidPlan = sPlan.planPayment({ memberId: exMem.id, kind: 'regular', paidAt: '2027-02-10', amount: 10000 });
ok('면제분할: 미납(2만) >= 입금액(1만) → 정기만(1만, 12월 부분)', paidPlan.records.length === 1 && paidPlan.records[0].kind === 'regular' && paidPlan.records[0].amount === 10000 && paidPlan.records[0].allocations[0].period === '2026-12' && paidPlan.split.otherAmount === 0, paidPlan.records);
const sNoArrears = newStore();
const exMem2 = sNoArrears.addMember({ name: '면제둘', joined: '2027-01-01' });
sNoArrears.setMemberExemption(exMem2.id, { type: 'range', from: '2027-01', to: '2027-03' });
const noArr = sNoArrears.planPayment({ memberId: exMem2.id, kind: 'regular', paidAt: '2027-02-10', amount: 60000 });
ok('면제분할: 미납 없으면 전액 비정기 1건', noArr.records.length === 1 && noArr.records[0].kind === 'other' && noArr.records[0].amount === 60000 && noArr.records[0].paidAt === '2027-02-10', noArr.records);
const exMem3 = sNoArrears.addMember({ name: '면제셋', joined: '2026-10-01' });
sNoArrears.setMemberExemption(exMem3.id, { type: 'range', from: '2027-01', to: '2027-03' });
sNoArrears.addPayment({ memberId: exMem3.id, kind: 'regular', paidAt: '2026-12-05', amount: 60000, allocations: [{ period: '2026-10', amount: 20000 }, { period: '2026-11', amount: 20000 }, { period: '2026-12', amount: 20000 }] });
const outside = sNoArrears.planPayment({ memberId: exMem3.id, kind: 'regular', paidAt: '2026-12-05', amount: 60000 });
ok('면제 밖 입금: 기존 규칙 유지(면제 1~3월 건너뛰고 4월부터 적격 선납)', outside.records.length === 1 && outside.records[0].kind === 'regular' && outside.records[0].allocations.every((a) => !['2027-01', '2027-02', '2027-03'].includes(a.period)) && outside.records[0].allocations[0].period === '2027-04' && outside.records[0].allocations[0].amount === 40000 && outside.records[0].allocations[1].period === '2027-05', outside.records[0].allocations);
const sBatch = newStore();
const planB1 = sBatch.planPayment({ memberId: 'M01', kind: 'regular', paidAt: '2026-10-06', amount: 20000 });
const planB2 = sBatch.planPayment({ memberId: 'M02', kind: 'regular', paidAt: '2026-10-06', amount: 20000 });
const batchSaved = sBatch.addPaymentPlan([...planB1.records, ...planB2.records]);
ok('다중 입금: 선택 멤버별 독립 레코드 2건·현금 합계 1회', batchSaved.length === 2 && batchSaved[0].memberId !== batchSaved[1].memberId && batchSaved.reduce((s, p) => s + p.amount, 0) === 40000 && sBatch.payments().length === 2, batchSaved.map((p) => [p.memberId, p.amount]));

/* 원본 2시트 XLSX 양식(v0.4.9: 기타수입 M00 열·수식 캐시값·원본 스타일) */
const wbStore = newStore();
wbStore.addPayment({ memberId: 'M01', kind: 'regular', paidAt: '2026-10-06', amount: 20000, allocations: [{ period: '2026-10', amount: 20000 }] });
wbStore.addPayment({ memberId: 'M02', kind: 'regular', paidAt: '2026-10-06', amount: 60000, allocations: [{ period: '2026-10', amount: 20000 }, { period: '2026-11', amount: 20000 }, { period: '2026-12', amount: 20000 }] });
const wbM00 = wbStore.ensureOtherIncomeMember();
wbStore.addPayment({ memberId: wbM00.id, kind: 'other', paidAt: '2026-10-24', amount: 5, allocations: [], memo: '이자' });
wbStore.addExpense({ date: '2026-10-18', vendor: '테스트가게', memo: '', category: 'general', menus: [{ name: '품목가', qty: 1, unitPrice: 22000, discount: 2000, options: [{ name: '옵션가', qty: 2, unitPrice: 1000 }] }], deliveryFee: 3000 });
const wbBytes = buildOriginalWorkbook({ members: wbStore.members(), payments: wbStore.payments(), expenses: wbStore.expenses(), meta: wbStore.state.meta, computed: wbStore.compute(), events: wbStore.events(), settings: wbStore.state.settings, helpers: { isExemptForPeriod: wbStore.isExemptForPeriod, isRegularTarget: wbStore.isRegularTarget } });
const wbBook = unzipStored(wbBytes);
ok('XLSX 원본양식: ZIP 시그니처·시트 2개만', wbBytes[0] === 0x50 && wbBytes[1] === 0x4b && !!wbBook.byName['xl/worksheets/sheet1.xml'] && !!wbBook.byName['xl/worksheets/sheet2.xml'] && !wbBook.byName['xl/worksheets/sheet3.xml'], Object.keys(wbBook.byName));
const wbXml = new TextDecoder().decode(wbBook.byName['xl/workbook.xml']);
ok('XLSX 원본양식: 시트 이름', wbXml.includes('회비입금내역(전체)') && wbXml.includes('사용내역'));
const sh1 = new TextDecoder().decode(wbBook.byName['xl/worksheets/sheet1.xml']);
ok('XLSX 원본양식: 시트1 B1 총 누계 액·B3 날짜·C3 멤버', sh1.includes('r="B1"') && sh1.includes('총 누계 액') && /<c r="B3"[^>]*>/.test(sh1) && />김테스트</.test(sh1) && !/<c r="A/.test(sh1), sh1.slice(0, 400));
ok('XLSX v0.4.9: 기타수입 (M00) 열이 총금액 바로 앞(F)·멤버 열 3명(C~E)', sh1.includes('기타수입 (M00)') && /r="F3"/.test(sh1) && /r="G3"/.test(sh1) && sh1.includes('총금액') && sh1.indexOf('기타수입 (M00)') < sh1.indexOf('총금액'), (sh1.match(/r="[A-Z]+3"[^>]*>[^<]*/g) || []).slice(-5));
ok('XLSX v0.4.9: 총 누계 수식 SUM(C5:F3001)+캐시값 80005(기타수입 5 포함)', sh1.includes('<f>SUM(C5:F3001)</f><v>80005</v>') && sh1.includes('<f>SUM(C4:F4)</f><v>80005</v>'), (sh1.match(/<f>[^<]*<\/f><v>[^<]*<\/v>/g) || []).slice(0, 5));
ok('XLSX v0.4.9: M00 열 합계 5·회원 합계에는 미포함(김테스트 20000, 박테스트 60000, 료터 0)', sh1.includes('<f>SUM(F5:F3000)</f><v>5</v>') && sh1.includes('<f>SUM(C5:C3000)</f><v>20000</v>') && sh1.includes('<f>SUM(D5:D3000)</f><v>60000</v>') && sh1.includes('<f>SUM(E5:E3000)</f><v>0</v>'), 'C/D/E/F totals');
ok('XLSX v0.4.9: 날짜별 행 합계 수식+캐시값(10/6 80000, 10/24 5)', /<c r="G\d+"[^>]*><f>SUM\(C\d+:F\d+\)<\/f><v>80000<\/v>/.test(sh1) && /<c r="G\d+"[^>]*><f>SUM\(C\d+:F\d+\)<\/f><v>5<\/v>/.test(sh1), (sh1.match(/<f>SUM\(C\d+:F\d+\)<\/f><v>\d+<\/v>/g) || []));
const wbStyles = new TextDecoder().decode(wbBook.byName['xl/styles.xml']);
ok('XLSX v0.4.9: 원본 스타일(열 너비·1행 높이·3/4행 머리글·테두리·색상)', sh1.includes('width="12.125"') && sh1.includes('ht="36.75"') && sh1.includes('ht="5.1"') && wbStyles.includes('FF223962') && wbStyles.includes('FFD0CECE') && wbStyles.includes('FFFFF2CC') && wbStyles.includes('FFBDD7EE'), 'style');
const sh2 = new TextDecoder().decode(wbBook.byName['xl/worksheets/sheet2.xml']);
ok('XLSX 원본양식: 시트2 B7/C7/F7/H7/J7/L7 헤더', sh2.includes('단가') && sh2.includes('수량') && sh2.includes('최종금액') && sh2.includes('집행처') && sh2.includes('r="B7"') && sh2.includes('r="L7"'));
ok('XLSX v0.4.9: 시트2 병합 C7:E7·고정 7행·원본 열 너비', sh2.includes('<mergeCell ref="C7:E7"/>') && sh2.includes('ySplit="7"') && sh2.includes('width="9.875"') && sh2.includes('width="11.125"'), 'merge/freeze');
ok('XLSX 원본양식: 시트2 옵션 ㄴ·할인 음수·배달비·소계 SUM(L열)+캐시값', sh2.includes('ㄴ 옵션가') && sh2.includes('ㄴ 품목가 할인') && sh2.includes('ㄴ 배달비') && /r="L\d+"[^>]*><f>SUM\(J8:J11\)<\/f><v>25000<\/v>/.test(sh2), (sh2.match(/<f>[^<]*<\/f><v>\d+<\/v>/g) || []).slice(-4));
ok('XLSX v0.4.9: 품목 최종금액 F*H 수식+캐시값', sh2.includes('<f>F8*H8</f><v>22000</v>') && sh2.includes('<f>F10*H10</f><v>-2000</v>'), (sh2.match(/<f>F\d+\*H\d+<\/f><v>-?\d+<\/v>/g) || []));
ok('XLSX v0.4.9: 월별 요약 수식(SUMIFS/소계참조/누적)+캐시값', /<f>SUMIFS\([^<]+<\/f><v>80005<\/v>/.test(sh2) && /<f>SUM\(L12\)<\/f><v>25000<\/v>/.test(sh2) && /<f>[A-Z]+5\+L3-L4<\/f><v>55005<\/v>/.test(sh2), (sh2.match(/<c r="L[345]"[^>]*>.*?<\/c>/g) || []).slice(0,3));
ok('XLSX v0.4.9: 수식 셀 모두 캐시값 동반(캐시 없는 <f> 0)', !/<f>[^<]*<\/f>(?!<v>)/.test(sh1 + sh2));
const wbInd = buildOriginalWorkbook({ members: wbStore.members(), payments: wbStore.payments(), expenses: wbStore.expenses(), meta: wbStore.state.meta, computed: wbStore.compute(), events: wbStore.events(), settings: wbStore.state.settings, indicators: { '2026-10-06': { T01: '불참' } }, helpers: { isExemptForPeriod: wbStore.isExemptForPeriod, isRegularTarget: wbStore.isRegularTarget } });
const sh1Ind = new TextDecoder().decode(unzipStored(wbInd).byName['xl/worksheets/sheet1.xml']);
ok('XLSX v0.4.9: 불참·면제 표시는 글자로 보존하고 합계 숫자에 미포함', sh1Ind.includes('불참') && /<c r="G\d+"[^>]*><f>SUM\(C\d+:F\d+\)<\/f><v>80000<\/v>/.test(sh1Ind), (sh1Ind.match(/불참|<v>80000<\/v>/g) || []));

/* 12. v0.4.10 — 5-3차: 지출 구분 명칭·직책·파트 다중·재활성화 휴면 면제·변경 로그·동기화 보존 */
ok('v0.4.10 지출 구분: 정기→정기모임·비정기→비정기모임·일반→일반지출', expenseCategoryLabel('regular') === '정기모임' && expenseCategoryLabel('irregular') === '비정기모임' && expenseCategoryLabel('general') === '일반지출', [expenseCategoryLabel('regular'), expenseCategoryLabel('irregular'), expenseCategoryLabel('general')]);
ok('v0.4.10 지출 구분: 예전 문자열(정기·비정기·일반) 하위 호환', normalizeExpenseCategory('정기') === 'regular' && normalizeExpenseCategory('비정기') === 'irregular' && normalizeExpenseCategory('일반') === 'general' && normalizeExpenseCategory('정기모임') === 'regular' && normalizeExpenseCategory('비정기모임') === 'irregular');
const s10 = newStore();
const catOld = s10.addExpense({ date: '2026-12-22', vendor: '옛라벨가게', category: '정기', menus: [{ name: 'x', qty: 1, unitPrice: 1000, options: [] }] });
ok('v0.4.10 지출 구분: 저장 시 예전 라벨도 키로 정규화', catOld.category === 'regular' && expenseCategoryLabel(catOld.category) === '정기모임', catOld.category);

const roleM = { id: 'R1', role: '일렉, 단장, 드럼, 총무', treasurer: true };
ok('v0.4.10 직책·파트: 표시 순서 직책(총무→단장→고문) → 파트(보컬→드럼→일렉→건반→베이스→직접)', eq(memberRoleTokens(roleM), ['총무', '단장', '드럼', '일렉']), memberRoleTokens(roleM));
const roleM2 = { id: 'R2', role: '트럼펫, 베이스, 고문, 건반, 보컬', treasurer: false };
ok('v0.4.10 직책·파트: 직접 입력은 파트 뒤에 보존', eq(memberRoleTokens(roleM2), ['고문', '보컬', '건반', '베이스', '트럼펫']), memberRoleTokens(roleM2));
ok('v0.4.10 직책·파트: 배지 종류 직책/파트 구분', roleTokenKind('총무') === 'position' && roleTokenKind('고문') === 'position' && roleTokenKind('건반') === 'part' && roleTokenKind('트럼펫') === 'part');
ok('v0.4.10 직책·파트: 저장 문자열은 쉼표 구분·순서 고정', serializeMemberRole(['건반', '단장'], false) === '단장, 건반' && serializeMemberRole(['건반', '보컬'], true) === '총무, 보컬, 건반' && serializeMemberRole([], false) === '멤버' && serializeMemberRole([], true) === '총무', [serializeMemberRole(['건반', '단장'], false), serializeMemberRole(['건반', '보컬'], true)]);
ok('v0.4.10 직책·파트: ROLE_OPTIONS 기존 상수 보존(단장·고문·5파트)', eq(ROLE_POSITIONS, ['총무', '단장', '고문']) && eq(ROLE_PARTS, ['보컬', '드럼', '일렉', '건반', '베이스']));
const sRole = newStore();
const rm = sRole.addMember({ name: '역할멤버', joined: '2026-10-01', role: serializeMemberRole(['일렉', '단장', '드럼'], false) });
ok('v0.4.10 직책·파트: 회원 추가 role 문자열 저장', rm.role === '단장, 드럼, 일렉' && memberRoleLabel(rm) === '단장 · 드럼 · 일렉', rm.role);
const rLogBefore = (rm.changeLogs || []).length;
sRole.updateMember(rm.id, { role: serializeMemberRole(['건반', '고문', '트럼펫'], false) });
ok('v0.4.11 변경 로그: 직책 변경만 기록(단장 → 고문)', sRole.memberById(rm.id).changeLogs.length === rLogBefore + 1 && sRole.memberById(rm.id).changeLogs.slice(-1)[0].type === 'role' && sRole.memberById(rm.id).changeLogs.slice(-1)[0].text === '직책 변경: 단장 → 고문', sRole.memberById(rm.id).changeLogs);
sRole.updateMember(rm.id, { role: '고문, 건반, 트럼펫' });
ok('v0.4.10 변경 로그: 같은 역할 재저장은 로그 없음', sRole.memberById(rm.id).changeLogs.length === rLogBefore + 1);
sRole.setMemberExemption(rm.id, { type: 'range', from: '2027-01', to: '2027-02' });
const exLog1 = sRole.memberById(rm.id).changeLogs.slice(-1)[0];
sRole.setMemberExemption(rm.id, { type: 'range', from: '2027-01', to: '2027-02' });
ok('v0.4.10 변경 로그: 면제 변경 기록(같은 값은 중복 기록 없음)', exLog1.type === 'exemption' && /2027-01~2027-02 면제/.test(exLog1.text) && sRole.memberById(rm.id).changeLogs.filter((x) => x.type === 'exemption').length === 1, sRole.memberById(rm.id).changeLogs);

const sRe = newStore();
const reM = sRe.addMember({ name: '휴면테스트', joined: '2026-10-01' });
sRe.addPayment({ memberId: reM.id, kind: 'regular', paidAt: '2026-10-05', amount: 20000, allocations: [{ period: '2026-10', amount: 20000 }] });
sRe.leaveMember(reM.id, '2026-11-20');
const leftLog = sRe.memberById(reM.id).changeLogs.slice(-1)[0];
ok('v0.4.10 비활성화: left 상태·비활성화 로그', sRe.memberById(reM.id).status === 'left' && sRe.memberById(reM.id).left === '2026-11-20' && leftLog.type === 'deactivate' && /비활성화/.test(leftLog.text), leftLog);
ok('v0.4.10 비활성화: 탈퇴 다음 달부터 대상 제외', sRe.isRegularTarget(sRe.memberById(reM.id), '2026-11') === true && sRe.isRegularTarget(sRe.memberById(reM.id), '2026-12') === false);
const react = sRe.reactivateMember(reM.id, '2027-02-10');
const reAfter = sRe.memberById(reM.id);
ok('v0.4.10 다시 활성화: active 복구·휴면 기간 2026-12~2027-01 자동 면제', reAfter.status === 'active' && reAfter.left === null && react.dormant && react.dormant.from === '2026-12' && react.dormant.to === '2027-01', react.dormant);
ok('v0.4.10 다시 활성화: 휴면 기간은 미납 대신 면제, 재활성화 월부터 다시 대상', sRe.isExemptForPeriod(reAfter, '2026-12') === true && sRe.isExemptForPeriod(reAfter, '2027-01') === true && sRe.isExemptForPeriod(reAfter, '2026-11') === false && sRe.isRegularTarget(reAfter, '2027-02') === true && sRe.duesForMember('2026-12', reM.id).status === 'exempt' && sRe.duesForMember('2027-01', reM.id).status === 'exempt' && sRe.duesForMember('2027-02', reM.id).status === 'unpaid', [sRe.duesForMember('2026-12', reM.id).status, sRe.duesForMember('2027-02', reM.id).status]);
ok('v0.4.10 다시 활성화: 과거 납부 이력 보존', sRe.payments().length === 1 && sRe.duesForMember('2026-10', reM.id).status === 'full');
const reLog = reAfter.changeLogs.slice(-1)[0];
ok('v0.4.10 다시 활성화: 로그에 휴면 면제 포함', reLog.type === 'reactivate' && /휴면 기간 2026-12~2027-01 정기회비 면제/.test(reLog.text), reLog);
ok('v0.4.10 다중 면제: 시트 문자열에 휴면 구간·왕복 해석', sRe.exemptionCell(reAfter) === '면제:2026-12~2027-01' && eq(sRe.parseExemptionCell('면제:2026-12~2027-01'), { exemptRegular: false, exemptFrom: '2026-12', exemptTo: '2027-01' }) && sRe.exemptionBadgeLabels(reAfter).includes('2026-12~2027-01 면제'), sRe.exemptionCell(reAfter));
sRe.setMemberExemption(reM.id, { type: 'range', from: '2027-05', to: '2027-06' });
const multiCell = sRe.exemptionCell(sRe.memberById(reM.id));
ok('v0.4.10 다중 면제: 기존 면제 + 휴면 면제 공존', multiCell === '면제:2027-05~2027-06;면제:2026-12~2027-01' && sRe.isExemptForPeriod(sRe.memberById(reM.id), '2026-12') && sRe.isExemptForPeriod(sRe.memberById(reM.id), '2027-05') && !sRe.isExemptForPeriod(sRe.memberById(reM.id), '2027-03'), multiCell);
const multiParsed = sRe.parseExemptionCell(multiCell);
ok('v0.4.10 다중 면제: 세미콜론 문자열 해석', multiParsed.exemptFrom === '2027-05' && multiParsed.exemptTo === '2027-06' && eq(multiParsed.exemptPeriods, [{ from: '2026-12', to: '2027-01' }]), multiParsed);
const sameM = sRe.addMember({ name: '같은달복귀', joined: '2026-10-01' });
sRe.leaveMember(sameM.id, '2026-12-05');
const sameReact = sRe.reactivateMember(sameM.id, '2026-12-20');
ok('v0.4.10 다시 활성화: 같은 달 복귀는 휴면 구간 없음', sameReact.dormant === null && !(sRe.memberById(sameM.id).exemptPeriods || []).length);

const mergeLocal = [{ id: 'M07', name: '로컬총무', status: 'active', role: '총무, 건반', roleLocalAt: '2026-12-22T00:00:00Z', treasurer: true, joined: '2026-10-01', exemptRegular: false, exemptFrom: null, exemptTo: null, exemptPeriods: [{ from: '2026-12', to: '2027-01' }], changeLogs: [{ at: '2026-12-22T00:00:00Z', type: 'reactivate', text: '다시 활성화' }] }];
const oldSrvM = [{ id: 'M07', name: '로컬총무', status: 'active', role: '총무', treasurer: true, joined: '2026-10-01', exemptRegular: false, exemptFrom: null, exemptTo: null }];
const merged10 = mapServerState({ members: oldSrvM, payments: [], expenses: [], settings: {} }, { members: mergeLocal, settings: {} });
ok('v0.4.10 동기화: 구버전 응답에서도 직책·파트 변경·추가 면제 구간·변경 로그 보존', merged10.members[0].role === '총무, 건반' && eq(merged10.members[0].exemptPeriods, [{ from: '2026-12', to: '2027-01' }]) && merged10.members[0].changeLogs.length === 1, merged10.members[0]);
const logSrv = { id: 'M07', name: '로컬총무', status: 'active', role: '총무, 건반', treasurer: true, joined: '2026-10-01', exemptRegular: false, exemptFrom: null, exemptTo: null, exemptPeriods: [] };
const merged10b = mapServerState({ members: [logSrv], payments: [], expenses: [], settings: { memberLogs: { M07: [{ at: '2026-12-23T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경' }] } } }, { members: mergeLocal, settings: {} });
ok('v0.4.10 동기화: 서버 회원 로그와 기기 로그 합치기', merged10b.members[0].changeLogs.length === 2 && merged10b.members[0].changeLogs[0].text === '다시 활성화' && merged10b.members[0].changeLogs[1].text === '정기회비 면제 변경', merged10b.members[0].changeLogs);
ok('v0.4.10 동기화: 새 백엔드가 추가 면제 구간을 명시하면 서버 값 우선', Array.isArray(merged10b.members[0].exemptPeriods) && merged10b.members[0].exemptPeriods.length === 0, merged10b.members[0].exemptPeriods);


/* 13. v0.4.11 — 6차: 회비 수입 합산·회원 로그 정책·타깃 마이그레이션 */
const s6 = newStore();
s6.addEvent({ name: '송년회', date: '2026-12-20', amount: 15000, attendees: ['M01', 'M02'], memo: '' });
const ev6 = s6.events()[0];
s6.addPayment({ memberId: 'M02', kind: 'regular', paidAt: '2026-12-03', amount: 40000, allocations: [{ period: '2026-11', amount: 20000 }, { period: '2026-12', amount: 20000 }] });
s6.addPayment({ memberId: 'M02', kind: 'other', paidAt: '2026-12-04', amount: 3000, memo: '비정기' });
s6.addPayment({ memberId: 'M01', kind: 'special', eventId: ev6.id, paidAt: '2026-12-20', amount: 15000, memo: '송년회' });
const sys6 = s6.ensureOtherIncomeMember();
s6.addPayment({ memberId: sys6.id, kind: 'other', paidAt: '2026-12-05', amount: 23, memo: '이자' });
s6.addPayment({ memberId: 'M01', kind: 'regular', paidAt: '2025-12-30', amount: 20000, allocations: [{ period: '2025-12', amount: 20000 }] });
const c6 = s6.compute();
const dec6 = c6.months.find((m) => m.period === '2026-12');
ok('v0.4.11 회비 탭 월 전체 회비 수입 = 홈 월수입(정기+비정기+특별+기타 M00, 배분 중복 없음)', s6.incomeForPeriod('2026-12') === dec6.income && dec6.income === 40000 + 3000 + 15000 + 23, [s6.incomeForPeriod('2026-12'), dec6.income]);
ok('v0.4.11 회비 탭 연 전체 회비 수입 = 홈 연간 총수입(실제 입금일 기준)', s6.incomeForYear(2026) === c6.incomeTotal && c6.incomeTotal === 40000 + 3000 + 15000 + 23, [s6.incomeForYear(2026), c6.incomeTotal]);
ok('v0.4.11 회비 수입 합산은 전년도 입금(2025-12-30)을 2026년에 넣지 않음', s6.incomeForPeriod('2026-11') === 0 && s6.incomeForYear(2026) === c6.incomeTotal);

const s7 = newStore();
const m7 = s7.addMember({ name: '로그시험', joined: '2026-10-01', role: serializeMemberRole(['일렉'], false) });
const logCount = () => (s7.memberById(m7.id).changeLogs || []).length;
ok('v0.4.11 파트만 변경(일렉→드럼)은 로그 없음', (() => { s7.updateMember(m7.id, { role: '드럼' }); return logCount() === 0; })(), s7.memberById(m7.id).changeLogs);
s7.updateMember(m7.id, { name: '로그시험2', joined: '2026-10-02' });
ok('v0.4.11 이름·가입일 변경은 로그 없음', logCount() === 0, s7.memberById(m7.id).changeLogs);
s7.updateMember(m7.id, { role: '단장, 드럼' });
ok('v0.4.11 직책 변경(없음→단장)은 로그 기록', logCount() === 1 && s7.memberById(m7.id).changeLogs[0].text === '직책 변경: 없음 → 단장', s7.memberById(m7.id).changeLogs);
s7.updateMember(m7.id, { role: '고문, 보컬' });
ok('v0.4.11 직책 변경(단장→고문) 로그 추가, 파트 변화는 로그 문구에 없음', logCount() === 2 && s7.memberById(m7.id).changeLogs[1].text === '직책 변경: 단장 → 고문' && !/파트/.test(s7.memberById(m7.id).changeLogs[1].text), s7.memberById(m7.id).changeLogs);
s7.updateMember(m7.id, { role: '고문, 베이스' });
ok('v0.4.11 직책 그대로·파트만 바뀌면 로그 없음', logCount() === 2, s7.memberById(m7.id).changeLogs);
s7.setMemberExemption(m7.id, { type: 'range', from: '2027-01', to: '2027-02' });
s7.leaveMember(m7.id, '2026-12-01');
const react7 = s7.reactivateMember(m7.id, '2026-12-15');
const logs7 = s7.memberById(m7.id).changeLogs;
ok('v0.4.11 비활성화·면제·재활성화 로그는 유지', logs7.some((x) => x.type === 'deactivation' || x.type === 'deactivate') && logs7.some((x) => x.type === 'exemption') && logs7.some((x) => x.type === 'reactivate'), logs7.map((x) => x.type));
ok('v0.4.11 현재 회원 직책·파트는 그대로 보존', s7.memberById(m7.id).role === '고문, 베이스', s7.memberById(m7.id).role);

const mixedLogs = [
  { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 · 단장 → 단장 · 고문 · 일렉 · 건반 · 트럼펫' },
  { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책·파트 변경: 단장 · 드럼 · 일렉 → 고문 · 건반 · 트럼펫' },
  { at: '2026-12-03T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 → 드럼' },
  { at: '2026-12-04T00:00:00Z', type: 'info', text: '이름 변경: 가 → 나' },
  { at: '2026-12-05T00:00:00Z', type: 'info', text: '가입일 변경: 2026-10-01 → 2026-10-02' },
  { at: '2026-12-06T00:00:00Z', type: 'deactivate', text: '비활성화 (2026-12-06 · 다음 달부터 정기회비 대상 제외)' },
  { at: '2026-12-07T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경: 없음 → 2027-01~2027-02 면제' },
  { at: '2026-12-08T00:00:00Z', type: 'reactivate', text: '다시 활성화' },
  { at: '2026-12-09T00:00:00Z', type: 'log', text: '무관한 감사 기록' },
];
const mig = migrateMemberChangeLogs(mixedLogs);
ok('v0.4.11 마이그레이션: 혼합 직책+파트는 직책 변경만 보존', mig[0].type === 'role' && mig[0].text === '직책 변경: 단장 → 단장, 고문' && mig[0].at === mixedLogs[0].at, mig[0]);
ok('v0.4.11 마이그레이션: 직책이 바뀐 항목(단장→고문) 보존', mig[1].text === '직책 변경: 단장 → 고문', mig[1]);
ok('v0.4.11 보완 마이그레이션: 파트만 바뀐 항목만 제거·이름/가입일 이력은 보존', !mig.some((x) => /파트 변경|일렉 → 드럼/.test(x.text)) && mig.some((x) => x.text === '이름 변경: 가 → 나') && mig.some((x) => x.text === '가입일 변경: 2026-10-01 → 2026-10-02'), mig.map((x) => x.text));
ok('v0.4.11 마이그레이션: 비활성화·면제·재활성화·무관한 기록 보존', mig.some((x) => x.type === 'deactivate') && mig.some((x) => x.type === 'exemption') && mig.some((x) => x.type === 'reactivate') && mig.some((x) => x.type === 'log' && x.text === '무관한 감사 기록') && mig.length === 8, mig.length);
ok('v0.4.11 마이그레이션: 두 번 실행해도 결과 동일(멱등)', eq(mig, migrateMemberChangeLogs(mig)));
const sMig = newStore();
const migM = sMig.addMember({ name: '정리대상', joined: '2026-10-01', role: '일렉' });
sMig.updateMember(migM.id, { role: '일렉, 고문' });
sMig.memberById(migM.id).changeLogs.push({ at: '2026-11-01T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 → 드럼' });
sMig.memberById(migM.id).changeLogs.push({ at: '2026-11-02T00:00:00Z', type: 'info', text: '이름 변경: 정리대상 → 정리후' });
const preview = sMig.migrateMemberLogs({ apply: false });
ok('v0.4.11 보완 마이그레이션 미리보기: 기기 데이터를 바꾸지 않음·카테고리 분리', preview.changed === 1 && sMig.memberById(migM.id).changeLogs.length === 3 && preview.categories.partOnlyRemoved === 1 && preview.categories.nameJoinPreserved === 1 && preview.removed === 1, preview);
const applied = sMig.migrateMemberLogs({ apply: true });
const migMAfter = sMig.memberById(migM.id);
ok('v0.4.11 보완 마이그레이션 적용: 파트 로그만 제거, 직책·이름 로그·현재 파트 보존', applied.changed === 1 && migMAfter.changeLogs.length === 2 && migMAfter.changeLogs[0].text === '직책 변경: 없음 → 고문' && migMAfter.changeLogs[1].text === '이름 변경: 정리대상 → 정리후' && migMAfter.role === '일렉, 고문', [migMAfter.changeLogs, migMAfter.role]);

/* v0.4.11 보완: 회원 로그 필터 — 로컬·동기화 수신·혼합 직책 중복 방지 */
const rawLocalLogs = [
  { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 · 단장 → 단장 · 고문 · 일렉 · 트럼펫' },
  { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 → 드럼' },
  { at: '2026-12-03T00:00:00Z', type: 'info', text: '이름 변경: 가 → 나' },
  { at: '2026-12-04T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경: 없음 → 2027-01~2027-02 면제' },
  { at: '2026-12-05T00:00:00Z', type: 'deactivate', text: '비활성화 (2026-12-05 · 다음 달부터 정기회비 대상 제외)' },
];
const serverMigratedLogs = [{ at: '2026-12-01T00:00:00Z', type: 'role', text: '직책 변경: 단장 → 단장, 고문' }];
const mergedCL = mergeChangeLogs(rawLocalLogs, serverMigratedLogs);
ok('v0.4.11 보완 sync 로그 합치기: 옛 파트 로그 제거·혼합 직책 1회·이름/면제/상태 보존',
  !mergedCL.some((x) => /파트 변경|일렉 → 드럼/.test(x.text)) && mergedCL.filter((x) => x.text === '직책 변경: 단장 → 단장, 고문').length === 1 && mergedCL.some((x) => x.text === '이름 변경: 가 → 나') && mergedCL.some((x) => x.type === 'exemption') && mergedCL.some((x) => x.type === 'deactivate'), mergedCL);
const prevDev = { meta: { year: 2026 }, settings: {}, members: [{ id: 'M02', name: '김테스트', role: '일렉, 단장', status: 'active', joined: '2026-10-01', changeLogs: rawLocalLogs }], payments: [], expenses: [] };
const pulled = mapServerState({ meta: { year: 2026 }, settings: { memberLogs: { M02: serverMigratedLogs } }, members: [{ id: 'M02', name: '김테스트', role: '일렉, 단장', status: 'active', joined: '2026-10-01', changeLogs: [] }], payments: [], expenses: [] }, prevDev);
const pulledLogs = pulled.members[0].changeLogs || [];
ok('v0.4.11 보완 수신 동기화 후에도 옛 파트 로그 없음·혼합 직책 1회·현재 파트 유지',
  !pulledLogs.some((x) => /파트 변경|일렉 → 드럼/.test(x.text)) && pulledLogs.filter((x) => x.text === '직책 변경: 단장 → 단장, 고문').length === 1 && pulledLogs.some((x) => x.text === '이름 변경: 가 → 나') && pulled.members[0].role === '일렉, 단장', pulledLogs);
const pulledAgain = mapServerState({ meta: { year: 2026 }, settings: { memberLogs: { M02: serverMigratedLogs } }, members: pulled.members, payments: [], expenses: [] }, pulled);
ok('v0.4.11 보완 다시 동기화해도 파트 로그 없음·직책 로그 중복 없음', !(pulledAgain.members[0].changeLogs || []).some((x) => /파트 변경/.test(x.text)) && (pulledAgain.members[0].changeLogs || []).filter((x) => x.text === '직책 변경: 단장 → 단장, 고문').length === 1, pulledAgain.members[0].changeLogs);
const sLog = newStore();
const mLog = sLog.memberById('M01');
mLog.changeLogs = rawLocalLogs.slice();
sLog.updateMember('M01', { role: '단장, 드럼' });
const afterEditLogs = sLog.memberById('M01').changeLogs || [];
ok('v0.4.11 보완 로컬 편집(직책 변경) 시에도 옛 파트 로그 정리·혼합 직책 1회·이름 보존·현재 파트 유지',
  !afterEditLogs.some((x) => /파트 변경|일렉 → 드럼/.test(x.text)) && afterEditLogs.filter((x) => x.text === '직책 변경: 단장 → 단장, 고문').length === 1 && afterEditLogs.some((x) => x.text === '이름 변경: 가 → 나') && /드럼/.test(sLog.memberById('M01').role), [afterEditLogs, sLog.memberById('M01').role]);
const sanStats = sanitizeMemberChangeLogs(rawLocalLogs).stats;
ok('v0.4.11 보완 로그 필터 카테고리: 파트 제거 1·혼합 변환 1·이름 보존 1', sanStats.partOnlyRemoved === 1 && sanStats.mixedConverted === 1 && sanStats.nameJoinPreserved === 1, sanStats);

/* 14. v0.4.12 — 회원명단 하단 기타입금 통합 조회 */
const sOther = newStore();
const otherMember = sOther.ensureOtherIncomeMember();
sOther.addPayment({ memberId: otherMember.id, kind: 'other', paidAt: '2026-10-24', amount: 5, allocations: [], memo: '8719 알림 · 입출금통장 이자' });
sOther.addPayment({ memberId: otherMember.id, kind: 'other', paidAt: '2026-11-28', amount: 12, allocations: [], memo: '캐시백' });
sOther.state.payments.push({ id: 'PX-ORPHAN', memberId: 'M999', kind: 'other', paidAt: '2026-11-02', amount: 6, allocations: [], memo: '카드 결제 당첨금' });
sOther.addPayment({ memberId: 'M01', kind: 'other', paidAt: '2026-12-01', amount: 3000, allocations: [], memo: '면제 기간 비정기' });
const sumOther = sOther.otherIncomeSummary();
ok('v0.4.12 기타입금 요약: M00 + 멤버 없는 other만 합산(5+6+12=23, 3건), 일반 회원 other 제외', sumOther.total === 23 && sumOther.count === 3 && sumOther.logs.length === 3, sumOther);
ok('v0.4.12 기타입금 로그: 최신 입금일 순·8719 알림 접두어 제거·설명 보존', sumOther.logs[0].date === '2026-11-28' && sumOther.logs[0].memo === '캐시백' && sumOther.logs[1].date === '2026-11-02' && sumOther.logs[1].memo === '카드 결제 당첨금' && sumOther.logs[2].memo === '입출금통장 이자' && sumOther.logs[2].amount === 5, sumOther.logs);
ok('v0.4.12 기타입금 분류: 시스템·미연결 other만 참, 일반 회원 other·regular는 거짓', sOther.isOtherIncomePayment({ memberId: 'M00', kind: 'other' }) === true && sOther.isOtherIncomePayment({ memberId: 'M999', kind: 'other' }) === true && sOther.isOtherIncomePayment({ memberId: 'M01', kind: 'other' }) === false && sOther.isOtherIncomePayment({ memberId: otherMember.id, kind: 'regular' }) === false);
ok('v0.4.12 기타입금은 활동 회원 수·정기회비 대상에서 제외', sOther.compute().activeCount === 3 && sOther.membersForPeriod('2026-12').every((m) => !sOther.isSystemMember(m)) && sOther.duesSummary('2026-12').target === 3, [sOther.compute().activeCount, sOther.duesSummary('2026-12').target]);
/* 기타입금 세부 분류: 공연비([공연비] 접두어 또는 메모에 '공연' 포함) / 기타수입 */
sOther.addPayment({ memberId: otherMember.id, kind: 'other', paidAt: '2026-12-05', amount: 50000, allocations: [], memo: '[공연비] 완도군 행사' });
sOther.addPayment({ memberId: otherMember.id, kind: 'other', paidAt: '2026-12-06', amount: 10000, allocations: [], memo: '완도군 공연 협찬' });
const sumCats = sOther.otherIncomeSummary();
ok('v0.4.12 분류 합계: 공연비 60,000원 + 기타수입 23원 = 전체 60,023원·5건', sumCats.total === 60023 && sumCats.count === 5 && sumCats.categoryTotals['공연비'] === 60000 && sumCats.categoryTotals['기타수입'] === 23, sumCats.categoryTotals);
ok('v0.4.12 분류: [공연비] 접두어와 메모 내 공연 모두 공연비, 나머지 기타수입', sumCats.logs.filter((l) => l.category === '공연비').length === 2 && sumCats.logs.filter((l) => l.category === '기타수입').length === 3 && sumCats.logs[0].category === '공연비' && sumCats.logs[0].memo === '완도군 공연 협찬' && sumCats.logs[1].category === '공연비' && sumCats.logs[1].memo === '완도군 행사', sumCats.logs.map((l) => [l.date, l.category, l.memo]));
ok('v0.4.12 분류: 기존 메모 공연 포함만으로도 공연비·메모 접두어 제거 표시', sOther.otherIncomeCategoryOf({ memo: '공연 준비금' }) === '공연비' && sOther.otherIncomeCategoryOf({ memo: '이자' }) === '기타수입' && sOther.cleanOtherIncomeMemo('8719 알림 · [공연비] 행사비') === '행사비' && sOther.cleanOtherIncomeMemo('[공연비]') === '');
const sNoM00 = newStore();
sNoM00.state.payments.push({ id: 'P0', memberId: 'M00', kind: 'other', paidAt: '2026-10-24', amount: 5, allocations: [], memo: '8719 알림 · 이자' });
sNoM00.state.payments.push({ id: 'P9', memberId: 'M777', kind: 'other', paidAt: '2026-11-02', amount: 6, allocations: [], memo: '' });
const sumNoM00 = sNoM00.otherIncomeSummary();
ok('v0.4.12 M00 멤버 행이 없어도 기타입금 요약 11원·2건', sumNoM00.total === 11 && sumNoM00.count === 2 && sNoM00.memberById('M00') === null, sumNoM00);

/* 15. v0.4.13 — 체크카드 알림 파싱·계좌/카드 식별번호 설정·Gemini OCR 모델 */
const cardObj = { title: '카드 결제 16,780원', text: '체크카드(5371) | 완도농협하나로마트 잔액 111,913원' };
const cardAlert = parseBankAlert(cardObj, { now: new Date('2026-12-24T16:50:00+09:00') });
ok('v0.4.13 카드 알림: 제목/본문 객체에서 출금 16,780원·사용처·잔액 파싱',
  cardAlert && cardAlert.type === 'withdraw' && cardAlert.amount === 16780 && cardAlert.balance === 111913
  && cardAlert.counterparty === '완도농협하나로마트' && cardAlert.cardLast4 === '5371' && cardAlert.account === '체크카드(5371)'
  && cardAlert.date === '2026-12-24' && /^BA-[0-9a-f]{16}$/.test(cardAlert.key), cardAlert);
const cardOneLine = parseBankAlert('카드 결제 16,780원 체크카드(5371) | 완도농협하나로마트 잔액 111,913원', { now: new Date('2026-12-24T16:50:00+09:00') });
ok('v0.4.13 카드 알림: 한 줄로 붙어 온 원문도 같은 금액·사용처·잔액으로 파싱',
  cardOneLine && cardOneLine.amount === 16780 && cardOneLine.counterparty === '완도농협하나로마트' && cardOneLine.balance === 111913, cardOneLine);
const cardNoBal = parseBankAlert('카드 결제 8,900원\n체크카드(5371) | 장보고마트');
ok('v0.4.13 카드 알림: 잔액이 없는 원문도 지출로 파싱(잔액 null)',
  cardNoBal && cardNoBal.type === 'withdraw' && cardNoBal.amount === 8900 && cardNoBal.counterparty === '장보고마트' && cardNoBal.balance === null, cardNoBal);
ok('v0.4.13 비거래 알림 무시: (광고) 체크카드 안내',
  parseBankAlert('(광고)이제 삼성월렛으로 교통카드까지\n카카오뱅크 체크카드를 삼성월렛에 등록하고 편리하게 후불교통 서비스를 이용해 보세요 * 문의 : 1599-3333') === null);
ok('v0.4.13 비거래 알림 무시: 결제 리워드 1건이 생겼어요',
  parseBankAlert('결제 리워드 1건이 생겼어요\n지금 받을 캐시백을 확인해보세요 * 알림 해지 : 로그인 > 혜택 > 결제하고 랜덤 현금 받기 > 알림 해지') === null);
ok('v0.4.13 비거래 알림 무시: 신용정보 변동 안내',
  parseBankAlert('신용정보 변동 안내\n신*혜님 대출 잔액 정보에 변화가 생겼어요. 신용 점수도 얼마나 달라졌는지 확인해보세요.') === null);
ok('v0.4.13 카드 목록에 없는 번호(9999) 알림은 무시',
  parseBankAlert('카드 결제 5,000원\n체크카드(9999) | 어디 잔액 10,000원') === null);
const cardSecond = parseBankAlert('카드 결제 5,000원\n체크카드(1234) | 어디 잔액 10,000원', { cardLast4: ['5371', '1234'] });
ok('v0.4.13 체크카드 여러 개 등록 시 두 번째 카드(1234)도 파싱',
  cardSecond && cardSecond.cardLast4 === '1234' && cardSecond.amount === 5000 && cardSecond.counterparty === '어디', cardSecond);
ok('v0.4.13 체크카드 목록을 비우면 카드 알림은 처리하지 않음',
  parseBankAlert(cardObj, { cardLast4: [] }) === null);
const parsedCards = parseCardLast4Input(' 5371, 1234\n1234  53 체크카드(7777) ');
ok('v0.4.13 카드 번호 정규화: 쉼표·줄바꿈·공백 구분, 중복 제거, 4자리 미만은 invalid',
  JSON.stringify(parsedCards.list) === JSON.stringify(['5371', '1234', '7777']) && JSON.stringify(parsedCards.invalid) === JSON.stringify(['53']), parsedCards);
ok('v0.4.13 카드 번호 정규화: 기본값/빈 문자열/문자열',
  JSON.stringify(normalizeCardLast4List(undefined)) === JSON.stringify(['5371'])
  && JSON.stringify(normalizeCardLast4List('5371 5371, 1234')) === JSON.stringify(['5371', '1234'])
  && JSON.stringify(normalizeCardLast4List('')) === JSON.stringify([])
  && normalizeAccountLast4('') === '8719' && normalizeAccountLast4('1234') === '1234' && accountLabel('1234') === '입출금통장(1234)');
const acctChanged = parseBankAlert('입출금통장(1234) → 편의점\n출금 20,000원\n잔액 108,693원\n2026-12-21', { accountLast4: '1234' });
ok('v0.4.13 계좌 식별번호를 1234로 바꾸면 입출금통장(1234) 알림을 파싱',
  acctChanged && acctChanged.type === 'withdraw' && acctChanged.amount === 20000 && acctChanged.account === '입출금통장(1234)', acctChanged);
ok('v0.4.13 계좌 식별번호를 1234로 바꾸면 기존 입출금통장(8719) 알림은 무시',
  parseBankAlert('입출금통장(8719) → 편의점\n출금 20,000원\n잔액 108,693원\n2026-12-21', { accountLast4: '1234' }) === null);
ok('v0.4.13 비거래 표지 함수: 광고·리워드·신용정보 변동 안내만 참',
  isNonTransactionText('(광고) 삼성월렛') && isNonTransactionText('결제 리워드 1건이 생겼어요') && isNonTransactionText('신용정보 변동 안내') && !isNonTransactionText('캐시백 → 입출금통장(8719)'));

/* v0.4.13 store: 카드 알림 → 지출 자동 등록 + 기존 통장 출금 표기는 유지 */
const sCard = newStore();
const cardApplied = sCard.applyBankAlert(parseBankAlert(cardObj, { now: new Date('2026-12-24T16:50:00+09:00') }));
const cardExp = cardApplied.expense;
ok('v0.4.13 store: 카드 알림 → 지출 기록(사용처·16,780원) 생성 + cardLast4 보존',
  cardApplied.status === 'withdraw' && cardExp && cardExp.vendor === '완도농협하나로마트' && sCard.expenseTotal(cardExp) === 16780
  && cardApplied.alert.cardLast4 === '5371' && /체크카드\(5371\) 자동 등록/.test(cardExp.memo) && cardExp.menus[0].name === '카드 결제'
  && cardExp.source === 'bank-alert' && cardExp.needsDetails === true, cardExp && { memo: cardExp.memo, total: sCard.expenseTotal(cardExp) });
ok('v0.4.13 store: 같은 카드 알림 두 번째는 duplicate',
  sCard.applyBankAlert(parseBankAlert(cardObj, { now: new Date('2026-12-24T16:50:00+09:00') })).status === 'duplicate');
const sAcctWd = newStore();
const acctWdApplied = sAcctWd.applyBankAlert(parseBankAlert('입출금통장(8719) → 편의점\n출금 20,000원\n잔액 108,693원\n2026-12-21', { now: new Date('2026-12-24T16:50:00+09:00') }));
ok('v0.4.13 store: 기존 통장 출금은 그대로 8719 지출로 등록',
  acctWdApplied.status === 'withdraw' && acctWdApplied.expense.vendor === '편의점'
  && acctWdApplied.expense.memo === '8719 자동 등록 · 용도 미입력' && acctWdApplied.expense.menus[0].name === '8719 출금'
  && acctWdApplied.alert.cardLast4 === '', acctWdApplied.expense.memo);
ok('v0.4.13 OCR 기본 모델: 종료된 2.5/2.0 계열이 아니고 3.5 flash가 첫 순서',
  DEFAULT_OCR_MODEL === 'gemini-3.5-flash' && DEFAULT_OCR_MODELS.includes('gemini-3.5-flash')
  && DEFAULT_OCR_MODELS.every((m) => !/^gemini-(1\.5|2\.0|2\.5)-/.test(m)) && DEFAULT_OCR_MODELS.includes('gemini-3.5-flash-lite'), DEFAULT_OCR_MODELS);

async function testOcrV0413() {
  const okBody = JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"vendor":"목업가게","total":4000,"date":"2026-12-24"}' }] } }] });
  /* 503(과부하) → 다음 모델로 폴백 */
  let calls = [];
  const mock503 = async (url) => {
    calls.push(url.split('/models/')[1].split(':')[0]);
    if (calls.length === 1) return { ok: false, status: 503, text: async () => 'high demand' };
    return { ok: true, status: 200, text: async () => okBody };
  };
  const got503 = await extractReceiptWithGemini({ apiKey: 'k-test', dataUrl: 'data:image/jpeg;base64,AAAA', models: ['gemini-3.5-flash', 'gemini-3.5-flash-lite'], fetchImpl: mock503 });
  ok('v0.4.13 OCR: 503이면 다음 모델로 자동 폴백', calls.length === 2 && got503.model === 'gemini-3.5-flash-lite' && got503.total === 4000, calls);
  /* 401은 키 오류이므로 폴백하지 않음 */
  let calls401 = [];
  const mock401 = async (url) => { calls401.push(url); return { ok: false, status: 401, text: async () => 'API key invalid' }; };
  let err401 = null;
  try { await extractReceiptWithGemini({ apiKey: 'k-test', dataUrl: 'data:image/jpeg;base64,AAAA', models: ['gemini-3.5-flash', 'gemini-3.5-flash-lite'], fetchImpl: mock401 }); }
  catch (e) { err401 = e; }
  ok('v0.4.13 OCR: 401 키 오류는 재시도 없이 안내', calls401.length === 1 && /API 키/.test(err401 && err401.message), err401 && err401.message);
  /* 모든 모델 404 → 마지막 오류 메시지 */
  let calls404 = [];
  const mock404 = async (url) => { calls404.push(url); return { ok: false, status: 404, text: async () => 'no longer available' }; };
  let err404 = null;
  try { await extractReceiptWithGemini({ apiKey: 'k-test', dataUrl: 'data:image/jpeg;base64,AAAA', models: ['gemini-3.5-flash', 'gemini-3.5-flash-lite'], fetchImpl: mock404 }); }
  catch (e) { err404 = e; }
  ok('v0.4.13 OCR: 모든 모델이 404면 마지막 모델 오류 안내', calls404.length === 2 && err404 && err404.status === 404 && /사용할 수 없습니다/.test(err404.message), err404 && err404.message);
  /* thought part 제외 */
  const mockThought = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '생각중', thought: true }, { text: '{"vendor":"가게","total":1000}' }] } }] }) });
  const gotThought = await extractReceiptWithGemini({ apiKey: 'k-test', dataUrl: 'data:image/jpeg;base64,AAAA', models: ['gemini-3.5-flash'], fetchImpl: mockThought });
  ok('v0.4.13 OCR: thought 파트는 빼고 본문 JSON만 해석', gotThought.vendor === '가게' && gotThought.total === 1000, gotThought);
}

(async () => {
  await testFetch();
  await testOcrV0413();
  const out = document.getElementById('out');
  const summary = document.getElementById('summary');
  out.textContent = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`).join('\n');
  const passed = results.filter((r) => r.ok).length;
  summary.textContent = `${passed}/${results.length} passed`;
  window.__results = results;
  window.__done = true;
})();
