/* 블루포켓 v0.4.11 backend/Code.gs 격리 테스트 (브라우저에서 모의 Apps Script 서비스로 실행).
 * 실제 구글 시트·드라이브·Apps Script에는 접근하지 않는다. */
const RESULTS = [];
function check(name, cond, detail = '') {
  const pass = !!cond;
  RESULTS.push({ name, ok: pass, detail: String(detail) });
  const out = document.getElementById('out');
  if (out) out.textContent += (pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + String(detail).slice(0, 500) : '') + '\n';
}
const EQ = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------------- 모의 Google Apps Script 환경 ---------------- */
const MOCK = {
  sheets: {},
  props: { ACTIVE_SHEET_ID: 'TEST_SHEET', ACTIVE_RECEIPT_FOLDER_ID: 'FOLDER1', TREASURER_EMAIL: 'tester@example.com' },
  files: {},
  fileSeq: 0,
  faults: {},
  appendLog: [],
};

class Range {
  constructor(sheet, row, col, numRows, numCols) {
    this.sheet = sheet; this.row = row; this.col = col; this.numRows = numRows; this.numCols = numCols;
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const rr = this.sheet.values[this.row - 1 + r] || [];
      const row = [];
      for (let c = 0; c < this.numCols; c++) row.push(rr[this.col - 1 + c] === undefined ? '' : rr[this.col - 1 + c]);
      out.push(row);
    }
    return out;
  }
  setValues(vals) {
    if (this.sheet.name === '지출' && this.col === 1 && this.numCols >= 13 && MOCK.faults.failExpenseHeaderSet) { MOCK.faults.failExpenseHeaderSet = 0; throw new Error('HEADER_SET_FAIL'); }
    if (this.sheet.name === '지출' && this.col === 1 && this.numCols >= 13) {
      if (MOCK.faults.corruptHeaderDeliveryOnce) { MOCK.faults.corruptHeaderDeliveryOnce = 0; vals = vals.map((r) => r.slice()); vals[0][10] = 0; }
      if (MOCK.faults.corruptHeaderTotalOnce) { MOCK.faults.corruptHeaderTotalOnce = 0; vals = vals.map((r) => r.slice()); vals[0][4] = Math.max(0, Number(vals[0][4]) - 500); }
    }
    for (let r = 0; r < this.numRows; r++) {
      while (!this.sheet.values[this.row - 1 + r]) this.sheet.values.push([]);
      const target = this.sheet.values[this.row - 1 + r];
      for (let c = 0; c < this.numCols; c++) target[this.col - 1 + c] = vals[r] && vals[r][c] !== undefined ? vals[r][c] : '';
    }
  }
  setValue(v) { this.setValues([[v]]); }
  getValue() { return this.getValues()[0][0]; }
}
class Sheet {
  constructor(name, headers) { this.name = name; this.values = [headers.slice()]; }
  getLastRow() { return this.values.length; }
  getDataRange() { return new Range(this, 1, 1, Math.max(1, this.values.length), Math.max(1, (this.values[0] || []).length)); }
  getRange(row, col, numRows = 1, numCols = 1) { return new Range(this, row, col, numRows, numCols); }
  appendRow(row) {
    MOCK.appendLog.push({ sheet: this.name, row: row.slice() });
    if (this.name === '지출항목' && MOCK.faults.failItemAppendAt > 0) {
      MOCK.faults.failItemAppendAt -= 1;
      if (MOCK.faults.failItemAppendAt === 0) throw new Error('ITEM_APPEND_FAIL');
    }
    if (this.name === '지출항목' && MOCK.faults.corruptItemNameOnce) {
      MOCK.faults.corruptItemNameOnce = false;
      row = row.slice(); row[4] = String(row[4]) + '!';
    }
    if (this.name === '지출항목' && MOCK.faults.corruptItemDiscountOnce && row[2] === 'menu' && Number(row[7]) > 0) {
      MOCK.faults.corruptItemDiscountOnce = false;
      row = row.slice(); row[7] = 0; /* 500원 할인이 0으로 읽히는 손상 */
    }
    if (this.name === '지출항목' && MOCK.faults.corruptOptionParentOnce && row[2] === 'option') {
      MOCK.faults.corruptOptionParentOnce = false;
      row = row.slice(); row[3] = '99';
    }
    if (this.name === '지출' && MOCK.faults.corruptHeaderDeliveryOnce) {
      MOCK.faults.corruptHeaderDeliveryOnce = 0;
      row = row.slice(); row[10] = 0;
    }
    if (this.name === '지출' && MOCK.faults.corruptHeaderTotalOnce) {
      MOCK.faults.corruptHeaderTotalOnce = 0;
      row = row.slice(); row[4] = Math.max(0, Number(row[4]) - 500);
    }
    this.values.push(row.slice());
  }
  deleteRow(i) { this.values.splice(i - 1, 1); }
}
function resetBackend() {
  MOCK.sheets = {};
  MOCK.files = {}; MOCK.fileSeq = 0; MOCK.faults = {}; MOCK.appendLog = [];
  MOCK.sheets['지출'] = new Sheet('지출', ['ID', '날짜', '집행처', '메모', '합계', '영수증파일ID', '기록자', '기록시각', '출처', '세부필요', '배달비', '할인', '구분']);
  MOCK.sheets['지출항목'] = new Sheet('지출항목', ['지출ID', '순번', '종류', '부모순번', '이름', '단가', '수량', '할인']);
  MOCK.sheets['설정'] = new Sheet('설정', ['키', '값']);
  MOCK.sheets['감사로그'] = new Sheet('감사로그', ['시각', '이메일', '동작', '대상', '내용']);
  MOCK.sheets['멤버'] = new Sheet('멤버', ['멤버ID', '이름', '이메일', '구글SUB', '역할', '상태', '가입일', '탈퇴일', '정기회비면제', '메모', '거절일', '거절사유']);
  MOCK.sheets['입금'] = new Sheet('입금', ['ID', '멤버ID', '구분', '모임ID', '입금일', '금액', '배분', '메모', '기록자', '기록시각']);
  MOCK.sheets['모임'] = new Sheet('모임', ['ID', '이름', '날짜', '1인당', '참석자', '메모']);
  MOCK.sheets['공지'] = new Sheet('공지', ['ID', '제목', '내용', '고정', '악보', '계좌', '작성시각', '수정시각']);
  MOCK.sheets['거절이력'] = new Sheet('거절이력', ['ID', '멤버ID', '이름', '이메일', '거절일', '사유', '처리자']);
  MOCK.sheets['기기'] = new Sheet('기기', ['기기토큰', '멤버ID', '등록일', '플랫폼', 'UA']);
  MOCK.sheets['인수인계'] = new Sheet('인수인계', ['ID', '시작시각', '진행자', '대상', '상태', '새시트ID', '새폴더ID', '검증', '완료시각']);
  MOCK.sheets['은행알림'] = new Sheet('은행알림', ['KEY', '유형', '날짜', '금액', '잔액', '상대방', '원문', '상태', '멤버ID', '기록ID', '기록시각']);
}
function sheetByName(name) { return MOCK.sheets[name] || null; }
function setSetting(key, value) {
  const sh = MOCK.sheets['설정'];
  for (let i = 1; i < sh.values.length; i++) {
    if (String(sh.values[i][0]) === key) { sh.values[i][1] = value; return; }
  }
  sh.values.push([key, value]);
}
function getSettingMock(key) {
  const sh = MOCK.sheets['설정'];
  for (let i = 1; i < sh.values.length; i++) if (String(sh.values[i][0]) === key) return String(sh.values[i][1]);
  return '';
}
function installMocks() {
  window.PropertiesService = { getScriptProperties: () => ({ getProperty: (k) => (MOCK.props[k] === undefined ? '' : MOCK.props[k]) }) };
  window.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
  window.SpreadsheetApp = {
    openById: () => ({
      getId: () => 'TEST_SHEET',
      getSheetByName: (n) => sheetByName(n),
      getActiveSpreadsheet: () => null,
    }),
    getActiveSpreadsheet: () => null,
  };
  window.Utilities = {
    formatDate: (d, tz, fmt) => {
      const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(d);
      const g = (t) => (p.find((x) => x.type === t) || {}).value;
      if (fmt === 'yyyy-MM-dd') return `${g('year')}-${g('month')}-${g('day')}`;
      return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}:${g('second')}`;
    },
    base64Decode: (s) => {
      const raw = atob(s);
      const arr = [];
      for (let i = 0; i < raw.length; i++) arr.push(raw.charCodeAt(i));
      return arr;
    },
    base64Encode: (bytes) => btoa(String.fromCharCode(...bytes)),
    newBlob: (bytes, mime, name) => ({ bytes, mime, name }),
  };
  window.CacheService = { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) };
  window.ContentService = { MimeType: { JSON: 'application/json' }, createTextOutput: (s) => ({ s, setMimeType() { return this; } }) };
  window.DriveApp = {
    getFileById: (id) => {
      const f = MOCK.files[id];
      if (!f) throw new Error('FILE_NOT_FOUND:' + id);
      return {
        getId: () => id,
        isTrashed: () => !!f.trashed,
        setTrashed: (v) => {
          if (v && MOCK.faults.trashThrows) { MOCK.faults.trashThrows = 0; throw new Error('TRASH_FAIL'); }
          f.trashed = !!v;
        },
        getBlob: () => ({ getContentType: () => f.mime, getBytes: () => f.bytes }),
        getName: () => f.name,
      };
    },
    getFolderById: (id) => ({
      createFile: (blob, name) => {
        MOCK.fileSeq += 1;
        const fid = 'F' + MOCK.fileSeq;
        MOCK.files[fid] = { id: fid, name, mime: blob.mime, bytes: blob.bytes, trashed: false };
        return window.DriveApp.getFileById(fid);
      },
    }),
  };
}
const WHO = { email: 'tester@example.com', isTreasurer: true, memberId: 'M01', status: 'active' };
function seedExpense(id, opts = {}) {
  const sh = MOCK.sheets['지출'];
  sh.values.push([id, opts.date || '2026-12-10', opts.vendor || '기존가게', opts.memo || '기존메모', opts.total != null ? opts.total : 9000,
    opts.receiptId || '', 'tester@example.com', '2026-12-10T10:00:00', 'manual', '', opts.deliveryFee != null ? opts.deliveryFee : 1000, 0, '정기']);
  const items = MOCK.sheets['지출항목'];
  (opts.items || [
    [id, 1, 'menu', '', '생수', 1000, 2, 0],
    [id, 2, 'menu', '', '김밥', 3000, 2, 500],
    [id, 3, 'option', 2, '소스', 500, 1, ''],
  ]).forEach((r) => items.values.push(r.slice()));
}
function seedMember(id, name, role) {
  MOCK.sheets['멤버'].values.push([id, name, '', '', role, '활동', '2026-10-01', '', '', '', '', '']);
}
const JPEG = 'data:image/jpeg;base64,' + btoa('fake-jpeg-bytes-1234567890');
const JPEG2 = 'data:image/jpeg;base64,' + btoa('fake-jpeg-bytes-abcdefghijk');

async function run() {
  installMocks();
  const src = await (await fetch('../backend/Code.gs')).text();
  (0, eval)(src);

  /* 1. buildVersion */
  resetBackend();
  const st1 = stateFor_(WHO);
  check('v0.4.11 Code.gs buildVersion = v0.4.11', st1.meta.buildVersion === 'v0.4.11', st1.meta.buildVersion);
  check('v0.4.11 Code.gs state(총무)에 settings.opState 포함', st1.settings && typeof st1.settings.opState === 'object', st1.settings && Object.keys(st1.settings.opState || {}));

  /* 2. saveExpense_ opId·rev·중복·구버전 차단 */
  resetBackend();
  seedExpense('E100', { memo: '원래메모' });
  const ePayload = {
    id: 'E100', date: '2026-12-10', vendor: '새가게', memo: '새메모', category: 'regular',
    menus: [
      { name: '생수', qty: 2, unitPrice: 1000, options: [], discount: 0 },
      { name: '김밥', qty: 2, unitPrice: 3000, options: [{ name: '소스', qty: 1, unitPrice: 500 }], discount: 500 },
    ],
    deliveryFee: 1000, discount: 0, discountApplied: false, totalOnly: 0,
    opId: 'op-e1', rev: 1,
  };
  const r1 = saveExpense_(WHO, ePayload);
  check('expenses.save 신규 작업 저장: 합계 9,000·id 반환', r1.id === 'E100' && r1.total === 9000, r1);
  check('expenses.save 품목 3행(메뉴2+옵션1) 저장·H열 할인 500', MOCK.sheets['지출항목'].values.length === 4 && MOCK.sheets['지출항목'].values[2][7] === 500, MOCK.sheets['지출항목'].values);
  check('expenses.save OP_STATE 기록(opId·rev)', (() => { const s = opStateAll_(); return s['expenses:E100'] && s['expenses:E100'].opId === 'op-e1' && s['expenses:E100'].rev === 1 && s['expenses:E100'].result.total === 9000; })(), opStateAll_());
  const dup = saveExpense_(WHO, Object.assign({}, ePayload, { vendor: '덮어쓰기시도' }));
  check('같은 opId 재시도는 중복 적용 없음(duplicate·기존 값 유지)', dup.duplicate === true && String(MOCK.sheets['지출'].values[1][2]) === '새가게' && MOCK.sheets['지출항목'].values.length === 4, dup);
  let staleErr = '';
  try { saveExpense_(WHO, Object.assign({}, ePayload, { opId: 'op-old', rev: 0, vendor: '구버전가게' })); } catch (e) { staleErr = String(e.message || e); }
  check('더 낮은 rev의 구버전 payload는 STALE_REVISION으로 거절·기존 행 유지', staleErr === 'STALE_REVISION' && String(MOCK.sheets['지출'].values[1][2]) === '새가게', staleErr);
  let staleEq = '';
  try { saveExpense_(WHO, Object.assign({}, ePayload, { opId: 'op-other', rev: 1, vendor: '동시가게' })); } catch (e) { staleEq = String(e.message || e); }
  check('같은 rev의 다른 작업(opId)도 STALE_REVISION으로 거절(동시 수정 보호)', staleEq === 'STALE_REVISION' && String(MOCK.sheets['지출'].values[1][2]) === '새가게', staleEq);
  const r2 = saveExpense_(WHO, Object.assign({}, ePayload, { opId: 'op-e2', rev: 2, vendor: '최신가게' }));
  check('더 높은 rev의 최신 수정은 적용', r2.id === 'E100' && String(MOCK.sheets['지출'].values[1][2]) === '최신가게' && opStateAll_()['expenses:E100'].rev === 2, r2);

  /* 3. saveExpense_ 부분 쓰기 실패 시 스냅샷 복구 */
  resetBackend();
  seedExpense('E200', { memo: '원래메모', vendor: '원래가게' });
  const beforeExp = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const beforeItems = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  const failPayload = {
    id: 'E200', date: '2026-12-10', vendor: '실패가게', memo: '실패메모', category: 'regular',
    menus: [
      { name: '메뉴A', qty: 1, unitPrice: 1000, options: [], discount: 0 },
      { name: '메뉴B', qty: 1, unitPrice: 2000, options: [{ name: '옵션B', qty: 1, unitPrice: 300 }], discount: 100 },
      { name: '메뉴C', qty: 1, unitPrice: 3000, options: [], discount: 0 },
    ],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0,
    opId: 'op-fail1', rev: 1,
  };
  MOCK.faults.failItemAppendAt = 3; // 3번째 품목 append 에서 실패
  let failErr = '';
  try { saveExpense_(WHO, failPayload); } catch (e) { failErr = String(e.message || e); }
  check('품목 행 append 중간 실패 → 오류 전파', failErr === 'ITEM_APPEND_FAIL', failErr);
  check('부분 쓰기 실패 시 헤더·품목 이전 스냅샷으로 복구(유실 없음)', EQ(MOCK.sheets['지출'].values, beforeExp) && EQ(MOCK.sheets['지출항목'].values, beforeItems), MOCK.sheets['지출항목'].values);
  check('실패한 작업은 OP_STATE에 확정 기록되지 않음', !opStateAll_()['expenses:E200'], opStateAll_()['expenses:E200']);
  MOCK.faults.failItemAppendAt = 0;
  // 같은 작업 재시도 성공
  const rRetry = saveExpense_(WHO, failPayload);
  check('실패 후 같은 opId·rev 재시도 성공·헤더·품목 정합', rRetry.total === 6200 && String(MOCK.sheets['지출'].values[1][2]) === '실패가게' && MOCK.sheets['지출항목'].values.length === 5 && opStateAll_()['expenses:E200'].opId === 'op-fail1', [rRetry, MOCK.sheets['지출항목'].values.length]);

  /* 4. 저장 후 재읽기 검증 실패 시 복구 */
  resetBackend();
  seedExpense('E210', { memo: '검증원래', vendor: '검증원래가게' });
  const vBeforeExp = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const vBeforeItems = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  MOCK.faults.corruptItemNameOnce = true;
  let verifyErr = '';
  try {
    saveExpense_(WHO, { id: 'E210', date: '2026-12-10', vendor: '검증새가게', memo: '검증새', category: 'regular',
      menus: [{ name: '원래품목', qty: 1, unitPrice: 5000, options: [], discount: 0 }],
      deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-v1', rev: 1 });
  } catch (e) { verifyErr = String(e.message || e); }
  check('저장 후 품목 내용 검증 실패 → EXPENSE_VERIFY_FAILED', verifyErr === 'EXPENSE_VERIFY_FAILED', verifyErr);
  check('검증 실패 시 이전 유효 헤더·품목 스냅샷 복구', EQ(MOCK.sheets['지출'].values, vBeforeExp) && EQ(MOCK.sheets['지출항목'].values, vBeforeItems), MOCK.sheets['지출항목'].values);
  check('검증 실패 작업은 OP_STATE 미확정', !opStateAll_()['expenses:E210']);

  /* 헤더 setValues 자체 실패 복구 */
  resetBackend();
  seedExpense('E220', { memo: '헤더원래' });
  const hBefore = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const hiBefore = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  MOCK.faults.failExpenseHeaderSet = 1;
  let hErr = '';
  try {
    saveExpense_(WHO, { id: 'E220', date: '2026-12-10', vendor: '헤더실패', memo: 'x', category: 'regular',
      menus: [{ name: 'A', qty: 1, unitPrice: 1000, options: [], discount: 0 }], deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-h1', rev: 1 });
  } catch (e) { hErr = String(e.message || e); }
  check('헤더 쓰기 실패 → 이전 상태 유지·복구', hErr === 'HEADER_SET_FAIL' && EQ(MOCK.sheets['지출'].values, hBefore) && EQ(MOCK.sheets['지출항목'].values, hiBefore), hErr);

  /* 품목·옵션·할인 보존(부분 필드만 바뀐 수정) */
  resetBackend();
  seedExpense('E230', { memo: '보존원래' });
  const menusPreserve = [
    { name: '생수', qty: 2, unitPrice: 1000, options: [], discount: 0 },
    { name: '김밥', qty: 2, unitPrice: 3000, options: [{ name: '소스', qty: 1, unitPrice: 500 }], discount: 500 },
  ];
  saveExpense_(WHO, { id: 'E230', date: '2026-12-10', vendor: '기존가게', memo: '메모만변경', category: 'regular',
    menus: menusPreserve, deliveryFee: 1000, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-p1', rev: 1 });
  const expRead = expenses_().find((x) => x.id === 'E230');
  check('헤더만 바꾼 저장도 품목·옵션·할인 모두 보존', expRead.menus.length === 2 && expRead.menus[1].options[0].name === '소스' && expRead.menus[1].options[0].unitPrice === 500 && expRead.menus[1].discount === 500 && expRead.deliveryFee === 1000 && expRead.total === 9000, expRead);
  const partialPatch = saveExpense_(WHO, { id: 'E230', date: '2026-12-10', vendor: '기존가게', memo: '메모만패치', category: 'regular', opId: 'op-p2', rev: 2 });
  const expRead2 = expenses_().find((x) => x.id === 'E230');
  check('menus/total 없는 부분 패치도 품목·옵션·할인·배송비·합계 보존', partialPatch.total === 9000 && expRead2.memo === '메모만패치' && expRead2.menus.length === 2 && expRead2.menus[1].options[0].name === '소스' && expRead2.menus[1].discount === 500 && expRead2.deliveryFee === 1000, expRead2);

  /* 5. savePayment_ opId 중복·rev 구버전 */
  resetBackend();
  seedMember('M01', '테스터', '총무');
  seedMember('M02', '김테스트', '멤버');
  const pay = { id: 'P100', memberId: 'M02', kind: 'other', paidAt: '2026-12-20', amount: 5000, allocations: [], memo: '시험', opId: 'op-pay1', rev: 1 };
  const pr1 = savePayment_(WHO, pay);
  check('payments.save 신규 저장', pr1.id === 'P100' && MOCK.sheets['입금'].values.length === 2, pr1);
  const pdup = savePayment_(WHO, Object.assign({}, pay, { amount: 99999 }));
  check('payments.save 같은 opId 중복 재시도 → duplicate·금액 유지', pdup.duplicate === true && Number(MOCK.sheets['입금'].values[1][5]) === 5000, pdup);
  let pstale = '';
  try { savePayment_(WHO, Object.assign({}, pay, { opId: 'op-pay-old', rev: 1, amount: 7777 })); } catch (e) { pstale = String(e.message || e); }
  check('payments.save 구버전 rev 거절(STALE_REVISION)', pstale === 'STALE_REVISION' && Number(MOCK.sheets['입금'].values[1][5]) === 5000, pstale);
  const pr2 = savePayment_(WHO, Object.assign({}, pay, { opId: 'op-pay2', rev: 2, amount: 6000 }));
  check('payments.save 높은 rev 최신 수정 적용', pr2.id === 'P100' && Number(MOCK.sheets['입금'].values[1][5]) === 6000 && opStateAll_()['payments:P100'].rev === 2, pr2);
  let dstale = '';
  try { deleteById_('payments', 'P100', WHO, 'payments.delete', { id: 'P100', opId: 'op-del-old', rev: 1 }); } catch (e) { dstale = String(e.message || e); }
  check('payments.delete 구버전 rev 거절', dstale === 'STALE_REVISION' && MOCK.sheets['입금'].values.length === 2, dstale);
  const d1 = deleteById_('payments', 'P100', WHO, 'payments.delete', { id: 'P100', opId: 'op-del1', rev: 3 });
  check('payments.delete 최신 rev 삭제 성공', d1.deleted === true && MOCK.sheets['입금'].values.length === 1, d1);

  /* 6. uploadReceipt_ 계약: 초기/재시도/교체/정리/실패 */
  resetBackend();
  seedExpense('E300', { receiptId: '', total: 5000 });
  const up1 = uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG, opId: 'rop1', baseFileId: '' });
  check('영수증 최초 업로드(opId·baseFileId "") → 새 파일·시트 receipt_id 갱신', up1.fileId === 'F1' && String(MOCK.sheets['지출'].values[1][5]) === 'F1' && MOCK.files['F1'] && !MOCK.files['F1'].trashed, up1);
  const up1b = uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG, opId: 'rop1', baseFileId: '' });
  check('같은 opId 재시도 → 파일 재사용(중복 생성 0)', up1b.reused === true && up1b.fileId === 'F1' && Object.keys(MOCK.files).length === 1, up1b);
  const up2 = uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG2, opId: 'rop2', baseFileId: 'F1' });
  check('의도적 교체(새 opId·baseFileId=F1) → 새 파일 F2·시트 갱신·옛 F1 휴지통', up2.fileId === 'F2' && String(MOCK.sheets['지출'].values[1][5]) === 'F2' && MOCK.files['F1'].trashed === true && up2.replacedFileId === 'F1' && up2.trashOld === true, up2);
  let baseErr = '';
  try { uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG, opId: 'rop3', baseFileId: 'F1' }); } catch (e) { baseErr = String(e.message || e); }
  check('baseFileId 불일치(구버전 교체) → RECEIPT_BASE_MISMATCH·새 파일 없음·시트 유지', baseErr === 'RECEIPT_BASE_MISMATCH' && Object.keys(MOCK.files).length === 2 && String(MOCK.sheets['지출'].values[1][5]) === 'F2' && !MOCK.files['F2'].trashed, baseErr);
  MOCK.faults.trashThrows = 1;
  const up3 = uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG, opId: 'rop4', baseFileId: 'F2' });
  check('옛 파일 휴지통 실패해도 교체는 성공(cleanupFailed)·새 파일 연결', up3.fileId === 'F3' && up3.cleanupFailed === true && String(MOCK.sheets['지출'].values[1][5]) === 'F3' && MOCK.files['F2'].trashed === false && !MOCK.files['F3'].trashed, up3);
  // 시트 행 갱신 실패 시 새 파일 되돌림·기존 참조 유지
  MOCK.faults.failExpenseHeaderSet = 0;
  const origSetValues = Range.prototype.setValues;
  Range.prototype.setValues = function (vals) {
    if (this.sheet.name === '지출' && this.col === 6 && this.numCols === 1 && MOCK.faults.receiptRowWriteFail) { MOCK.faults.receiptRowWriteFail = 0; throw new Error('RECEIPT_ROW_FAIL'); }
    return origSetValues.call(this, vals);
  };
  MOCK.faults.receiptRowWriteFail = 1;
  let rowErr = '';
  try { uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG2, opId: 'rop5', baseFileId: 'F3' }); } catch (e) { rowErr = String(e.message || e); }
  Range.prototype.setValues = origSetValues;
  const aliveIds = Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed);
  check('시트 receipt_id 쓰기 실패 → 새 파일 휴지통 처리·기존 F3 유지·고아 파일 없음', rowErr === 'RECEIPT_ROW_FAIL' && String(MOCK.sheets['지출'].values[1][5]) === 'F3' && MOCK.files['F3'].trashed === false && aliveIds.length === 2 && aliveIds.includes('F3') && aliveIds.includes('F2'), { rowErr, aliveIds });
  // 구버전(opId 없음)은 기존 파일이 살아 있으면 재사용
  const legacy = uploadReceipt_(WHO, { expenseId: 'E300', dataUrl: JPEG });
  check('구버전(opId 없음) 재시도 → 기존 유효 파일 재사용(호환)', legacy.reused === true && legacy.fileId === 'F3', legacy);
  // 영수증 상태가 opId 재시도에 기록됨
  check('RECEIPT_STATE에 마지막 opId·fileId 기록', (() => { const st = receiptStateAll_()['E300']; return st && st.opId === 'rop4' && st.fileId === 'F3'; })(), receiptStateAll_()['E300']);

  /* 7. 회원 변경 로그 타깃 마이그레이션(실장부 아님, 합성 설정) */
  resetBackend();
  seedMember('M01', '테스터', '총무');
  seedMember('M02', '김테스트', '단장, 일렉');
  seedMember('M03', '박테스트', '고문, 드럼');
  const logsSeed = {
    M01: [
      { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 · 단장 → 단장 · 고문 · 일렉 · 건반 · 트럼펫' },
      { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책·파트 변경: 단장 · 드럼 · 일렉 → 고문 · 건반 · 트럼펫' },
      { at: '2026-12-03T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 → 드럼' },
      { at: '2026-12-04T00:00:00Z', type: 'info', text: '이름 변경: 가 → 나' },
      { at: '2026-12-05T00:00:00Z', type: 'info', text: '가입일 변경: 2026-10-01 → 2026-10-02' },
      { at: '2026-12-06T00:00:00Z', type: 'deactivate', text: '비활성화 (2026-12-06 · 다음 달부터 정기회비 대상 제외)' },
      { at: '2026-12-07T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경: 없음 → 2027-01~2027-02 면제' },
      { at: '2026-12-08T00:00:00Z', type: 'reactivate', text: '다시 활성화 · 휴면 기간 2026-12~2026-12 정기회비 면제 처리' },
      { at: '2026-12-09T00:00:00Z', type: 'log', text: '무관한 감사 기록' },
    ],
    M02: [
      { at: '2026-12-01T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경: 없음 → 면제' },
      { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 → 건반' },
    ],
  };
  setSetting('MEMBER_LOGS', JSON.stringify(logsSeed));
  const membersBefore = JSON.parse(JSON.stringify(MOCK.sheets['멤버'].values));
  const preview = migrateMemberLogs_();
  check('migrateMemberLogs_ 미리보기: 시트를 바꾸지 않음', preview.applied === false && preview.changed === 2 && JSON.parse(getSettingMock('MEMBER_LOGS')).M01.length === 9, preview);
  check('migrateMemberLogs_ 미리보기 카테고리 분리: 파트 제거만·혼합 직책 보존·이름/가입일 보존', preview.categories && preview.categories.partOnlyRemoved === 2 && preview.categories.mixedConverted === 2 && preview.categories.nameJoinPreserved === 2 && preview.removed === 2, preview.categories);
  const applied = migrateMemberLogs_(true);
  const outLogs = JSON.parse(getSettingMock('MEMBER_LOGS'));
  check('migrateMemberLogs_(true) 적용: 변경 회원 수·제거 수(파트 2건만)', applied.applied === true && applied.changed === 2 && applied.removed === 2 && applied.converted === 2, applied);
  check('혼합 직책+파트 → 직책 변경만 보존, 이름·가입일 이력 보존, 파트만 제거', EQ(outLogs.M01.slice(0, 5), [
    { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책 변경: 단장 → 단장, 고문' },
    { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책 변경: 단장 → 고문' },
    { at: '2026-12-04T00:00:00Z', type: 'info', text: '이름 변경: 가 → 나' },
    { at: '2026-12-05T00:00:00Z', type: 'info', text: '가입일 변경: 2026-10-01 → 2026-10-02' },
    { at: '2026-12-06T00:00:00Z', type: 'deactivate', text: '비활성화 (2026-12-06 · 다음 달부터 정기회비 대상 제외)' },
  ]), outLogs.M01);
  check('비활성화·면제·재활성화·무관한 감사 이력 보존(이름/가입일 포함 8건)', outLogs.M01.some((x) => x.type === 'reactivate') && outLogs.M01.some((x) => x.type === 'log' && x.text === '무관한 감사 기록') && outLogs.M01.length === 8 && !outLogs.M01.some((x) => /파트 변경|일렉 → 드럼/.test(x.text)), outLogs.M01);
  check('파트만 바뀐 회원(M02) 로그는 면제만 남음', outLogs.M02.length === 1 && outLogs.M02[0].type === 'exemption', outLogs.M02);
  check('현재 회원 직책·파트(멤버 시트)는 그대로 보존', EQ(MOCK.sheets['멤버'].values, membersBefore), MOCK.sheets['멤버'].values);
  check('마이그레이션 감사로그 기록', MOCK.sheets['감사로그'].values.some((r) => r[2] === 'members.logs.migrate'));
  check('migrateMemberLogs_ 재실행은 변경 없음(멱등)', migrateMemberLogs_(true).changed === 0);

  /* 7b. 마이그레이션 뒤 옛 로그를 가진 기기의 편집이 서버에 파트 로그를 복원하지 않음 + 수신 필터 */
  resetBackend();
  seedMember('M01', '테스터', '총무');
  seedMember('M02', '김테스트', '일렉, 단장');
  const migratedSeed = [
    { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책 변경: 단장 → 단장, 고문' },
    { at: '2026-12-03T00:00:00Z', type: 'info', text: '이름 변경: 가 → 나' },
    { at: '2026-12-04T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경: 없음 → 2027-01~2027-02 면제' },
  ];
  setSetting('MEMBER_LOGS', JSON.stringify({ M02: migratedSeed }));
  saveMember_(WHO, { id: 'M02', name: '김테스트', role: '일렉, 단장', changeLogs: [
    { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 · 단장 → 단장 · 고문 · 일렉 · 트럼펫' },
    { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 → 드럼' },
    { at: '2026-12-03T00:00:00Z', type: 'info', text: '이름 변경: 가 → 나' },
    { at: '2026-12-05T00:00:00Z', type: 'deactivate', text: '비활성화 (2026-12-05 · 다음 달부터 정기회비 대상 제외)' },
  ] });
  const mlog1 = memberLogsAll_().M02 || [];
  check('7b 서버 수신 로그 필터: 파트 로그 복원 없음·혼합 직책 변경 1회·이름/면제/상태 보존', !mlog1.some((x) => /파트 변경|일렉 → 드럼/.test(x.text)) && mlog1.filter((x) => x.text === '직책 변경: 단장 → 단장, 고문').length === 1 && mlog1.some((x) => x.text === '이름 변경: 가 → 나') && mlog1.some((x) => x.type === 'exemption') && mlog1.some((x) => x.type === 'deactivate'), mlog1);
  check('7b stateFor_ memberLogs도 같은 필터 적용', !((stateFor_(WHO).settings.memberLogs.M02 || []).some((x) => /파트 변경|일렉 → 드럼/.test(x.text))) && (stateFor_(WHO).settings.memberLogs.M02 || []).some((x) => x.text === '직책 변경: 단장 → 단장, 고문'));
  const roleRow = MOCK.sheets['멤버'].values.find((r) => String(r[0]) === 'M02');
  check('7b 현재 회원 파트(역할 토큰)는 보존', !!roleRow && roleTokens_(roleRow[4]).includes('일렉') && roleTokens_(roleRow[4]).includes('단장'), roleRow);
  saveMember_(WHO, { id: 'M02', name: '김테스트', role: '일렉, 단장', changeLogs: [
    { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책·파트 변경: 건반 → 베이스' },
    { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책·파트 변경: 일렉 · 단장 → 단장 · 고문 · 일렉 · 트럼펫' },
  ] });
  const mlog2 = memberLogsAll_().M02 || [];
  check('7b 다시 편집해도 파트 로그 없음·직책 변경 중복 없음', !mlog2.some((x) => /파트 변경|건반 → 베이스/.test(x.text)) && mlog2.filter((x) => x.text === '직책 변경: 단장 → 단장, 고문').length === 1, mlog2);

  /* 9. ID 없는 신규 생성 opId 멱등(회원·입금·지출) */
  resetBackend();
  seedMember('M01', '테스터', '총무');
  const mCreate = { name: '신규회원', joined: '2026-12-22', role: '일렉', opId: 'op-m-new' };
  const mc1 = saveMember_(WHO, mCreate);
  const mc2 = saveMember_(WHO, mCreate);
  const mCount = MOCK.sheets['멤버'].values.filter((r) => String(r[1]) === '신규회원').length;
  check('9 members.save ID 없는 신규 생성: 같은 opId 재전송 같은 ID·중복 0', !!mc1.id && mc2.id === mc1.id && mc2.duplicate === true && mCount === 1, { mc1, mc2, mCount });
  const pCreate = { memberId: 'M01', kind: 'other', paidAt: '2026-12-22', amount: 3000, allocations: [], memo: '신규입금', opId: 'op-p-new' };
  const pc1 = savePayment_(WHO, pCreate);
  const pc2 = savePayment_(WHO, pCreate);
  const pCount = MOCK.sheets['입금'].values.filter((r) => String(r[7]) === '신규입금').length;
  check('9 payments.save ID 없는 신규 생성: 같은 opId 재전송 같은 ID·중복 0', !!pc1.id && pc2.id === pc1.id && pc2.duplicate === true && pCount === 1 && (opCreateGet_('payments', 'op-p-new') || {}).id === pc1.id, { pc1, pc2, pCount });
  const eCreate = { date: '2026-12-22', vendor: '신규가게', memo: '신규지출', category: 'general',
    menus: [{ name: '커피', qty: 2, unitPrice: 1500, options: [], discount: 0 }],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-e-new', rev: 1 };
  const ec1 = saveExpense_(WHO, eCreate);
  const ec2 = saveExpense_(WHO, eCreate);
  const eCount = MOCK.sheets['지출'].values.filter((r) => String(r[2]) === '신규가게').length;
  check('9 expenses.save ID 없는 신규 생성: 같은 opId 재전송 같은 ID·중복 0(품목 포함)', !!ec1.id && ec2.id === ec1.id && ec2.duplicate === true && eCount === 1 && MOCK.sheets['지출항목'].values.filter((r) => String(r[0]) === ec1.id).length === 1, { ec1, ec2, eCount, items: MOCK.sheets['지출항목'].values.length });

  /* 10. 행 없는 삭제도 삭제 리비전 유지(지출·입금) → 지연 save 차단 */
  resetBackend();
  seedMember('M01', '테스터', '총무');
  let nfE = '';
  try { deleteById_('expenses', 'E404', WHO, 'expenses.delete', { id: 'E404', opId: 'op-del404', rev: 2 }); } catch (e) { nfE = String(e.message || e); }
  check('10 행 없는 expenses.delete도 삭제 리비전 커밋 후 NOT_FOUND', nfE === 'NOT_FOUND' && opStateAll_()['expenses:E404'] && opStateAll_()['expenses:E404'].rev === 2 && opStateAll_()['expenses:E404'].deleted === true, { nfE, st: opStateAll_()['expenses:E404'] });
  let lateE = '';
  try { saveExpense_(WHO, { id: 'E404', date: '2026-12-22', vendor: '지연가게', memo: '', category: 'general', menus: [{ name: 'x', qty: 1, unitPrice: 1000, options: [], discount: 0 }], deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-save-old-e', rev: 1 }); } catch (e) { lateE = String(e.message || e); }
  check('10 삭제 리비전 뒤 지연 expenses.save(rev 1)는 STALE_REVISION·행 재생성 없음', lateE === 'STALE_REVISION' && !MOCK.sheets['지출'].values.some((r) => String(r[0]) === 'E404'), lateE);
  let nfP = '';
  try { deleteById_('payments', 'P404', WHO, 'payments.delete', { id: 'P404', opId: 'op-pdel404', rev: 2 }); } catch (e) { nfP = String(e.message || e); }
  check('10 행 없는 payments.delete도 삭제 리비전 유지', nfP === 'NOT_FOUND' && opStateAll_()['payments:P404'] && opStateAll_()['payments:P404'].rev === 2 && opStateAll_()['payments:P404'].deleted === true, { nfP, st: opStateAll_()['payments:P404'] });
  let lateP = '';
  try { savePayment_(WHO, { id: 'P404', memberId: 'M01', kind: 'other', paidAt: '2026-12-22', amount: 1000, allocations: [], memo: '지연입금', opId: 'op-save-old-p', rev: 1 }); } catch (e) { lateP = String(e.message || e); }
  check('10 삭제 리비전 뒤 지연 payments.save(rev 1)도 STALE_REVISION', lateP === 'STALE_REVISION' && !MOCK.sheets['입금'].values.some((r) => String(r[0]) === 'P404'), lateP);

  /* 11. 지출 정합성: 할인·부모순번·배송비·재계산 총액 검증 + 날짜 없는 패치 + OP_STATE 실패 롤백 */
  resetBackend();
  seedExpense('E500', { total: 9000, receiptId: '' });
  const beforeD = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const beforeDI = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  MOCK.faults.corruptItemDiscountOnce = true;
  let discErr = '';
  try { saveExpense_(WHO, { id: 'E500', date: '2026-12-10', vendor: '할인가게', category: 'regular',
    menus: [{ name: '세트', qty: 1, unitPrice: 10000, options: [], discount: 500 }],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-d500', rev: 1 }); } catch (e) { discErr = String(e.message || e); }
  check('11 품목 할인 500원이 0으로 읽히면 EXPENSE_VERIFY_FAILED·이전 스냅샷 복구', discErr === 'EXPENSE_VERIFY_FAILED' && EQ(MOCK.sheets['지출'].values, beforeD) && EQ(MOCK.sheets['지출항목'].values, beforeDI), discErr);
  const discOk = saveExpense_(WHO, { id: 'E500', date: '2026-12-10', vendor: '할인가게', category: 'regular',
    menus: [{ name: '세트', qty: 1, unitPrice: 10000, options: [], discount: 500 }],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-d500', rev: 1 });
  check('11 손상 없으면 같은 저장 성공(10,000 − 500 = 9,500)', discOk.total === 9500 && num_(MOCK.sheets['지출'].values[1][4]) === 9500 && num_(MOCK.sheets['지출항목'].values[1][7]) === 500, discOk);

  resetBackend();
  seedExpense('E510', { total: 8000 });
  const bP = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const bPI = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  MOCK.faults.corruptOptionParentOnce = true;
  let parErr = '';
  try { saveExpense_(WHO, { id: 'E510', date: '2026-12-10', vendor: '옵션가게', category: 'regular',
    menus: [{ name: '김밥', qty: 2, unitPrice: 3000, options: [{ name: '소스', qty: 1, unitPrice: 500 }], discount: 0 }],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-par1', rev: 1 }); } catch (e) { parErr = String(e.message || e); }
  check('11 옵션 부모 순번이 어긋나면 EXPENSE_VERIFY_FAILED·복구', parErr === 'EXPENSE_VERIFY_FAILED' && EQ(MOCK.sheets['지출'].values, bP) && EQ(MOCK.sheets['지출항목'].values, bPI), parErr);

  resetBackend();
  seedExpense('E520', { total: 9000 });
  const bF = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const bFI = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  MOCK.faults.corruptHeaderDeliveryOnce = true;
  let feeErr = '';
  try { saveExpense_(WHO, { id: 'E520', date: '2026-12-10', vendor: '배송가게', category: 'regular',
    menus: [{ name: '김밥', qty: 2, unitPrice: 3000, options: [], discount: 0 }],
    deliveryFee: 1000, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-fee1', rev: 1 }); } catch (e) { feeErr = String(e.message || e); }
  check('11 헤더 배송비가 다르게 읽히면 EXPENSE_VERIFY_FAILED·복구', feeErr === 'EXPENSE_VERIFY_FAILED' && EQ(MOCK.sheets['지출'].values, bF) && EQ(MOCK.sheets['지출항목'].values, bFI), feeErr);

  resetBackend();
  seedExpense('E530', { total: 9000 });
  const bT = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const bTI = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  MOCK.faults.corruptHeaderTotalOnce = true;
  let totErr = '';
  try { saveExpense_(WHO, { id: 'E530', date: '2026-12-10', vendor: '총액가게', category: 'regular',
    menus: [{ name: '김밥', qty: 2, unitPrice: 3000, options: [], discount: 0 }],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-tot1', rev: 1 }); } catch (e) { totErr = String(e.message || e); }
  check('11 재읽기 헤더 총액·재계산 총액 검증 실패 → EXPENSE_VERIFY_FAILED·복구', totErr === 'EXPENSE_VERIFY_FAILED' && EQ(MOCK.sheets['지출'].values, bT) && EQ(MOCK.sheets['지출항목'].values, bTI), totErr);

  /* 11b. 날짜 없는 메모 전용(sparse)·전체 필드 수정 모두 기존 필드 병합 후 검증 */
  resetBackend();
  seedExpense('E540', { memo: '원래메모', total: 9000 });
  const sparseRes = saveExpense_(WHO, { id: 'E540', memo: '메모만날짜없이', opId: 'op-sp1', rev: 1 });
  const afterSparse = expenses_().find((x) => x.id === 'E540');
  check('11b 날짜 없는 메모 전용 패치도 기존 날짜·품목 병합 후 성공', sparseRes.total === 9000 && afterSparse.memo === '메모만날짜없이' && afterSparse.date === '2026-12-10' && afterSparse.menus.length === 2 && afterSparse.menus[1].discount === 500, afterSparse);
  const fullRes = saveExpense_(WHO, { id: 'E540', date: '2026-12-11', vendor: '전체수정가게', memo: '전체수정', category: 'irregular',
    menus: [{ name: '생수', qty: 2, unitPrice: 1000, options: [], discount: 0 }, { name: '김밥', qty: 2, unitPrice: 3000, options: [{ name: '소스', qty: 1, unitPrice: 500 }], discount: 500 }],
    deliveryFee: 1000, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-full1', rev: 2 });
  const afterFull = expenses_().find((x) => x.id === 'E540');
  check('11b 전체 필드 수정도 정합 검증 통과(할인·배송비·품목 유지)', fullRes.total === 9000 && afterFull.vendor === '전체수정가게' && afterFull.menus.length === 2 && afterFull.menus[1].discount === 500 && afterFull.deliveryFee === 1000, afterFull);
  const fullNoDate = saveExpense_(WHO, { id: 'E540', vendor: '전체수정가게2', category: 'general',
    menus: [{ name: '생수', qty: 2, unitPrice: 1000, options: [], discount: 0 }, { name: '김밥', qty: 2, unitPrice: 3000, options: [{ name: '소스', qty: 1, unitPrice: 500 }], discount: 500 }],
    deliveryFee: 1000, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-full2', rev: 3 });
  const afterFull2 = expenses_().find((x) => x.id === 'E540');
  check('11b 전체 필드에서 날짜만 빠진 수정도 기존 날짜 병합 후 성공', fullNoDate.total === 9000 && afterFull2.date === '2026-12-11' && afterFull2.vendor === '전체수정가게2' && afterFull2.category === 'general', afterFull2);

  /* 11c. OP_STATE 저장 실패 시 헤더·품목 스냅샷까지 함께 롤백 */
  resetBackend();
  seedExpense('E550', { memo: '메타실패원래', vendor: '원래가게', total: 9000 });
  const mBefore = JSON.parse(JSON.stringify(MOCK.sheets['지출'].values));
  const mBeforeI = JSON.parse(JSON.stringify(MOCK.sheets['지출항목'].values));
  const origSetSetting = window.setSetting_;
  let metaFired = false;
  window.setSetting_ = function (k, v) { if (k === 'OP_STATE' && !metaFired) { metaFired = true; throw new Error('OP_STATE_FAIL'); } return origSetSetting(k, v); };
  let metaErr = '';
  try {
    saveExpense_(WHO, { id: 'E550', date: '2026-12-10', vendor: '메타실패가게', memo: '메타실패', category: 'regular',
      menus: [{ name: '메타메뉴', qty: 1, unitPrice: 5000, options: [], discount: 0 }],
      deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-meta1', rev: 1 });
  } catch (e) { metaErr = String(e.message || e); }
  window.setSetting_ = origSetSetting;
  check('11c 행 쓰기 뒤 OP_STATE 실패 → 오류 전파·헤더·품목 이전 스냅샷 롤백', metaErr === 'OP_STATE_FAIL' && EQ(MOCK.sheets['지출'].values, mBefore) && EQ(MOCK.sheets['지출항목'].values, mBeforeI) && !opStateAll_()['expenses:E550'], { metaErr, st: opStateAll_()['expenses:E550'] });
  const metaRetry = saveExpense_(WHO, { id: 'E550', date: '2026-12-10', vendor: '메타실패가게', memo: '메타실패', category: 'regular',
    menus: [{ name: '메타메뉴', qty: 1, unitPrice: 5000, options: [], discount: 0 }],
    deliveryFee: 0, discount: 0, discountApplied: false, totalOnly: 0, opId: 'op-meta1', rev: 1 });
  check('11c 같은 opId·rev 재시도 성공', metaRetry.total === 5000 && String(MOCK.sheets['지출'].values[1][2]) === '메타실패가게' && opStateAll_()['expenses:E550'].opId === 'op-meta1', metaRetry);

  /* 12. uploadReceipt_: RECEIPT_STATE 저장 실패 복구 + cleanupFailed 추적·재시도 */
  resetBackend();
  seedExpense('E600', { receiptId: '', total: 5000 });
  const origSetReceipt = window.setReceiptState_;
  let rsFired = false;
  window.setReceiptState_ = function (all) { if (!rsFired) { rsFired = true; throw new Error('RECEIPT_STATE_FAIL'); } return origSetReceipt(all); };
  let rsErr = '';
  try { uploadReceipt_(WHO, { expenseId: 'E600', dataUrl: JPEG, opId: 'rop-state1', baseFileId: '' }); } catch (e) { rsErr = String(e.message || e); }
  window.setReceiptState_ = origSetReceipt;
  const aliveAfterFail = Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed);
  check('12 시트 F열 연결 뒤 RECEIPT_STATE 실패 → 시트 참조 복구·새 파일 휴지통·살아있는 중복 0', rsErr === 'RECEIPT_STATE_FAIL' && String(MOCK.sheets['지출'].values[1][5] || '') === '' && aliveAfterFail.length === 0 && !receiptStateAll_()['E600'], { rsErr, aliveAfterFail, st: receiptStateAll_()['E600'] });
  const rsRetry = uploadReceipt_(WHO, { expenseId: 'E600', dataUrl: JPEG, opId: 'rop-state1', baseFileId: '' });
  const aliveAfterRetry = Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed);
  check('12 같은 opId 재시도 → 새 파일 1개만 살아남아 정합', rsRetry.reused === false && aliveAfterRetry.length === 1 && String(MOCK.sheets['지출'].values[1][5]) === rsRetry.fileId && aliveAfterRetry[0] === rsRetry.fileId, { rsRetry, aliveAfterRetry });

  resetBackend();
  seedExpense('E610', { receiptId: 'F0', total: 5000 });
  MOCK.files['F0'] = { id: 'F0', name: 'old', mime: 'image/jpeg', bytes: [1, 2, 3], trashed: false };
  let rsFired2 = false;
  window.setReceiptState_ = function (all) { if (!rsFired2) { rsFired2 = true; throw new Error('RECEIPT_STATE_FAIL2'); } return origSetReceipt(all); };
  let rsErr2 = '';
  try { uploadReceipt_(WHO, { expenseId: 'E610', dataUrl: JPEG2, opId: 'rop-state2', baseFileId: 'F0' }); } catch (e) { rsErr2 = String(e.message || e); }
  window.setReceiptState_ = origSetReceipt;
  const alive2 = Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed);
  check('12 교체 중 RECEIPT_STATE 실패 → 시트 F0 유지·새 파일 휴지통·F0만 생존', rsErr2 === 'RECEIPT_STATE_FAIL2' && String(MOCK.sheets['지출'].values[1][5]) === 'F0' && alive2.length === 1 && alive2[0] === 'F0' && !receiptStateAll_()['E610'], { rsErr2, alive2 });
  const rsRetry2 = uploadReceipt_(WHO, { expenseId: 'E610', dataUrl: JPEG2, opId: 'rop-state2', baseFileId: 'F0' });
  const alive2b = Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed);
  check('12 같은 opId 교체 재시도 → 새 파일 확정·F0 휴지통·중복 0', rsRetry2.reused === false && rsRetry2.fileId !== 'F0' && String(MOCK.sheets['지출'].values[1][5]) === rsRetry2.fileId && alive2b.length === 1 && MOCK.files['F0'].trashed === true, { rsRetry2, alive2b });

  /* cleanupFailed 추적: 정리 재시도 때 재업로드 없이 구 파일만 정리 */
  resetBackend();
  seedExpense('E620', { receiptId: '', total: 5000 });
  const c1 = uploadReceipt_(WHO, { expenseId: 'E620', dataUrl: JPEG, opId: 'rop-c1', baseFileId: '' });
  MOCK.faults.trashThrows = 1;
  const c2 = uploadReceipt_(WHO, { expenseId: 'E620', dataUrl: JPEG2, opId: 'rop-c2', baseFileId: c1.fileId });
  const stC2 = receiptStateAll_()['E620'];
  check('12 cleanupFailed·이전 파일 ID를 RECEIPT_STATE에 추적', c2.cleanupFailed === true && c2.fileId !== c1.fileId && stC2 && stC2.cleanupFailed === true && stC2.replacedFileId === c1.fileId && MOCK.files[c1.fileId].trashed === false, { c2, stC2 });
  const filesBeforeReplay = Object.keys(MOCK.files).length;
  const c3 = uploadReceipt_(WHO, { expenseId: 'E620', dataUrl: JPEG2, opId: 'rop-c2', baseFileId: c1.fileId });
  const stC3 = receiptStateAll_()['E620'];
  check('12 같은 opId 정리 재시도 → 재업로드 없이 구 파일만 휴지통·cleanupFailed 해제', c3.reused === true && c3.fileId === c2.fileId && c3.trashOld === true && c3.cleanupFailed === false && Object.keys(MOCK.files).length === filesBeforeReplay && MOCK.files[c1.fileId].trashed === true && stC3.cleanupFailed === false, { c3, stC3, files: Object.keys(MOCK.files).length, before: filesBeforeReplay });

  /* 13. v0.4.11 2차 보완: 전임 작업 reconcile — 증명된 직전 커밋만 조회·다른 작업/기기 변경은 거절 */
  resetBackend();
  seedExpense('E700', { receiptId: '', total: 5000 });
  const ra0 = uploadReceipt_(WHO, { expenseId: 'E700', dataUrl: JPEG, opId: 'rop-a0', baseFileId: '' });
  const raA = uploadReceipt_(WHO, { expenseId: 'E700', dataUrl: JPEG2, opId: 'rop-a1', baseFileId: ra0.fileId });
  const recA = uploadReceipt_(WHO, { expenseId: 'E700', opId: 'rop-a1', reconcile: true });
  check('13 reconcile: 현재 RECEIPT_STATE·시트가 일치하는 전임 작업(op-a1)의 fileId만 반환(재업로드 0)', recA.reused === true && recA.fileId === raA.fileId && String(MOCK.sheets['지출'].values[1][5]) === raA.fileId && Object.keys(MOCK.files).length === 2, recA);
  let recBad = '';
  try { uploadReceipt_(WHO, { expenseId: 'E700', opId: 'rop-unrelated', reconcile: true }); } catch (e) { recBad = String(e.message || e); }
  check('13 다른 작업 opId는 reconcile 거절(다른 기기 변경 보호)', recBad === 'RECEIPT_PREDECESSOR_NOT_FOUND', recBad);
  let staleBaseErr = '';
  try { uploadReceipt_(WHO, { expenseId: 'E700', dataUrl: JPEG, opId: 'rop-b1', baseFileId: ra0.fileId }); } catch (e) { staleBaseErr = String(e.message || e); }
  check('13 응답 유실 A 뒤 B가 옛 base(ra0)로 올리면 RECEIPT_BASE_MISMATCH', staleBaseErr === 'RECEIPT_BASE_MISMATCH' && Object.keys(MOCK.files).length === 2, staleBaseErr);
  const rb = uploadReceipt_(WHO, { expenseId: 'E700', dataUrl: JPEG, opId: 'rop-b1', baseFileId: recA.fileId });
  check('13 reconcile 뒤 B는 새 base로 정확히 1회 업로드(F3)·시트 갱신·옛 F2 정리', rb.reused === false && rb.fileId !== raA.fileId && String(MOCK.sheets['지출'].values[1][5]) === rb.fileId && Object.keys(MOCK.files).length === 3 && MOCK.files[raA.fileId].trashed === true && MOCK.files[rb.fileId].trashed === false, rb);
  let recOld = '';
  try { uploadReceipt_(WHO, { expenseId: 'E700', opId: 'rop-a1', reconcile: true }); } catch (e) { recOld = String(e.message || e); }
  check('13 다른 기기(B)가 커밋한 뒤 이전 opId reconcile은 거절', recOld === 'RECEIPT_PREDECESSOR_NOT_FOUND', recOld);

  /* 14. v0.4.11 2차 보완: pendingCleanup 누적 보존 + 수동 정리(receipts.cleanup) */
  resetBackend();
  seedExpense('E710', { receiptId: '', total: 5000 });
  const rc1 = uploadReceipt_(WHO, { expenseId: 'E710', dataUrl: JPEG, opId: 'rop-c1', baseFileId: '' });
  MOCK.faults.trashThrows = 1;
  const rc2 = uploadReceipt_(WHO, { expenseId: 'E710', dataUrl: JPEG2, opId: 'rop-c2', baseFileId: rc1.fileId });
  check('14 F1→F2 정리 실패: cleanupFailed·pendingCleanup=[F1]', rc2.cleanupFailed === true && Array.isArray(rc2.pendingCleanup) && rc2.pendingCleanup.length === 1 && rc2.pendingCleanup[0] === rc1.fileId && MOCK.files[rc1.fileId].trashed === false, rc2);
  const rc3 = uploadReceipt_(WHO, { expenseId: 'E710', dataUrl: JPEG, opId: 'rop-c3', baseFileId: rc2.fileId });
  const stC3b = receiptStateAll_()['E710'];
  check('14 F2→F3 성공 뒤에도 F1 정리 대기 보존(F2는 휴지통)·cleanupFailed 유지', rc3.fileId !== rc2.fileId && MOCK.files[rc2.fileId].trashed === true && MOCK.files[rc1.fileId].trashed === false && rc3.cleanupFailed === true && stC3b && Array.isArray(stC3b.pendingCleanup) && stC3b.pendingCleanup.length === 1 && stC3b.pendingCleanup[0] === rc1.fileId && String(MOCK.sheets['지출'].values[1][5]) === rc3.fileId, { rc3, stC3b });
  const filesBeforeCleanup = Object.keys(MOCK.files).length;
  const cl1 = cleanupReceipt_(WHO, { expenseId: 'E710' });
  const stCl = receiptStateAll_()['E710'];
  check('14 수동 정리: 구 파일 F1만 휴지통·활성 F3 유지·재업로드 0·시트 참조 유지', cl1.cleaned.length === 1 && cl1.cleaned[0] === rc1.fileId && cl1.remaining.length === 0 && cl1.cleanupFailed === false && MOCK.files[rc1.fileId].trashed === true && MOCK.files[rc3.fileId].trashed === false && Object.keys(MOCK.files).length === filesBeforeCleanup && String(MOCK.sheets['지출'].values[1][5]) === rc3.fileId && stCl.cleanupFailed === false && (stCl.pendingCleanup || []).length === 0, { cl1, stCl });
  check('14 최종 현재 파일 1개만 생존', Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed).length === 1 && !MOCK.files[rc3.fileId].trashed, Object.keys(MOCK.files).filter((id) => !MOCK.files[id].trashed));
  const clAgain = cleanupReceipt_(WHO, { expenseId: 'E710' });
  check('14 정리 재요청은 멱등(정리할 것 없음·활성 파일 그대로)', clAgain.cleaned.length === 0 && clAgain.remaining.length === 0 && !MOCK.files[rc3.fileId].trashed, clAgain);

  /* 8. stateFor_ opState 노출·비총무 미노출 */
  check('stateFor_(총무) settings.opState에 expenses:E300 없음(리셋 후)·형식 객체', typeof stateFor_(WHO).settings.opState === 'object');
  const nonT = stateFor_({ email: 'member@example.com', isTreasurer: false, memberId: 'M02', status: 'active' });
  check('stateFor_(일반 멤버)에는 settings.opState 없음', nonT.settings && nonT.settings.opState === undefined, nonT.settings);

  const failed = RESULTS.filter((r) => !r.ok);
  const summary = document.getElementById('summary');
  if (summary) summary.textContent = `${RESULTS.length - failed.length}/${RESULTS.length} passed`;
  window.__results = RESULTS;
  window.__done = true;
}

run().catch((e) => {
  const out = document.getElementById('out');
  if (out) out.textContent += '\nERROR ' + (e && e.stack || e) + '\n';
  window.__results = RESULTS.concat([{ name: '치명적 오류: ' + (e && e.message || e), ok: false, detail: String(e && e.stack || e) }]);
  window.__done = true;
});
