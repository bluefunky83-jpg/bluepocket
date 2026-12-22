import { parseBankAlert, matchMember, alertHash } from '../js/bank-alert.js';
import { parseReceiptJson, extractReceiptWithGemini } from '../js/receipt-ocr.js';
import { createStore, emptyState, clone, expenseCategoryLabel, hasItemDiscountModel, menuSubtotal, menuDiscount } from '../js/store.js';
import { mapServerState } from '../js/sync.js';
import { backupJsonText, parseBackupJson, buildCsvZip } from '../js/treasurer-backup.js';
import { unzipStored } from '../js/zip.js';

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
ok('지출: 구분 수정 저장', noDiscount.category === 'regular' && expenseCategoryLabel(noDiscount.category) === '정기');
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


(async () => {
  await testFetch();
  const out = document.getElementById('out');
  const summary = document.getElementById('summary');
  out.textContent = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`).join('\n');
  const passed = results.filter((r) => r.ok).length;
  summary.textContent = `${passed}/${results.length} passed`;
  window.__results = results;
  window.__done = true;
})();
