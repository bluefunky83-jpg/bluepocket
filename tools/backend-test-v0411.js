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
  const applied = migrateMemberLogs_(true);
  const outLogs = JSON.parse(getSettingMock('MEMBER_LOGS'));
  check('migrateMemberLogs_(true) 적용: 변경 회원 수·제거 수', applied.applied === true && applied.changed === 2 && applied.removed === 4, applied);
  check('혼합 직책+파트 → 직책 변경만 보존, 파트만/이름/가입일 제거', EQ(outLogs.M01.slice(0, 4), [
    { at: '2026-12-01T00:00:00Z', type: 'role', text: '직책 변경: 단장 → 단장, 고문' },
    { at: '2026-12-02T00:00:00Z', type: 'role', text: '직책 변경: 단장 → 고문' },
    { at: '2026-12-06T00:00:00Z', type: 'deactivate', text: '비활성화 (2026-12-06 · 다음 달부터 정기회비 대상 제외)' },
    { at: '2026-12-07T00:00:00Z', type: 'exemption', text: '정기회비 면제 변경: 없음 → 2027-01~2027-02 면제' },
  ]), outLogs.M01);
  check('비활성화·면제·재활성화·무관한 감사 이력 보존', outLogs.M01.some((x) => x.type === 'reactivate') && outLogs.M01.some((x) => x.type === 'log' && x.text === '무관한 감사 기록') && outLogs.M01.length === 6, outLogs.M01.length);
  check('파트만 바뀐 회원(M02) 로그는 면제만 남음', outLogs.M02.length === 1 && outLogs.M02[0].type === 'exemption', outLogs.M02);
  check('현재 회원 직책·파트(멤버 시트)는 그대로 보존', EQ(MOCK.sheets['멤버'].values, membersBefore), MOCK.sheets['멤버'].values);
  check('마이그레이션 감사로그 기록', MOCK.sheets['감사로그'].values.some((r) => r[2] === 'members.logs.migrate'));
  check('migrateMemberLogs_ 재실행은 변경 없음(멱등)', migrateMemberLogs_(true).changed === 0);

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
