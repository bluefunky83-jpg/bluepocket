import { parseBankAlert, matchMember, alertHash } from '../js/bank-alert.js';
import { parseReceiptJson, extractReceiptWithGemini } from '../js/receipt-ocr.js';
import { createStore, emptyState, clone } from '../js/store.js';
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
