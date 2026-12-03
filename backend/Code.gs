/**
 * 블루포켓 백엔드 — Google Apps Script (1차 검수 템플릿)
 * ==========================================================================
 * 역할
 *  - 장부 원본: Google Sheets(비공개) — 이 스크립트만 읽고 쓴다.
 *  - 영수증: Google Drive 비공개 폴더(공개 링크 없음).
 *  - 악보함: Drive 공유 폴더 목록(읽기 전용).
 *  - 로그인: Google ID 토큰 검증 → 멤버 시트의 역할 확인 → 서명된 세션 토큰 발급.
 *  - 모든 쓰기는 서버에서 역할을 다시 읽어 검사한다(화면 숨김과 무관).
 *
 * 아직 배포/실행하지 않았다. 배포 절차는 docs/ARCHITECTURE.md 참고.
 * 배포 시 스크립트 속성(Project Settings > Script properties)에 아래 값을 넣는다.
 *   CLIENT_ID          : Google Cloud OAuth 2.0 웹 클라이언트 ID (앱과 동일)
 *   SHEET_ID           : 장부 스프레드시트 ID
 *   RECEIPT_FOLDER_ID  : 영수증 폴더 ID
 *   MUSIC_FOLDER_ID    : 악보함 폴더 ID (악보 > 청바지밴드)
 *   SESSION_SECRET     : 임의의 긴 문자열(세션 서명용)
 *   ALLOWED_ORIGIN     : 배포된 앱 주소 (예: https://bluefunky83-jpg.github.io)
 * ==========================================================================
 */

/* ---------------------------------------------------------------- 설정 */

const CFG = (() => {
  const p = PropertiesService.getScriptProperties();
  return {
    CLIENT_ID: p.getProperty('CLIENT_ID') || '',
    SHEET_ID: p.getProperty('SHEET_ID') || '',
    RECEIPT_FOLDER_ID: p.getProperty('RECEIPT_FOLDER_ID') || '',
    MUSIC_FOLDER_ID: p.getProperty('MUSIC_FOLDER_ID') || '',
    SESSION_SECRET: p.getProperty('SESSION_SECRET') || '',
    ALLOWED_ORIGIN: p.getProperty('ALLOWED_ORIGIN') || '*',
  };
})();

const SESSION_TTL_SEC = 8 * 60 * 60; // 8시간

const T = {
  members: { name: '멤버', headers: ['멤버ID', '이름', '이메일', '역할', '상태', '가입일', '탈퇴일', '메모'] },
  payments: { name: '입금', headers: ['ID', '멤버ID', '귀속월', '입금일', '금액', '상태', '메모', '기록자', '기록시각'] },
  expenses: { name: '지출', headers: ['ID', '날짜', '집행처', '메모', '합계', '영수증ID', '기록자', '기록시각'] },
  items: { name: '지출항목', headers: ['지출ID', '순번', '내역', '단가', '수량', '금액'] },
  settings: { name: '설정', headers: ['키', '값'] },
  audit: { name: '감사로그', headers: ['시각', '이메일', '동작', '대상', '내용'] },
};

const ROLES = { TREASURER: '총무', MEMBER: '멤버', PENDING: '대기', BLOCKED: '차단' };
const MEMBER_STATUS = { ACTIVE: '활동', LEFT: '탈퇴', PENDING: '대기', BLOCKED: '차단' };

/* ---------------------------------------------------------------- 유틸 */

function ok(data) { return json_({ ok: true, data: data }); }
function fail(code, message) { return json_({ ok: false, error: code, message: message }); }

function json_(obj, callback) {
  const body = callback ? callback + '(' + JSON.stringify(obj) + ');' : JSON.stringify(obj);
  const out = ContentService.createTextOutput(body);
  out.setMimeType(callback ? ContentService.MimeType.JAVASCRIPT : ContentService.MimeType.JSON);
  return out;
}

function ss_() {
  if (!CFG.SHEET_ID) throw new Error('SHEET_ID가 설정되지 않았습니다');
  return SpreadsheetApp.openById(CFG.SHEET_ID);
}

function sheet_(key) {
  const def = T[key];
  const sh = ss_().getSheetByName(def.name);
  if (!sh) throw new Error('시트가 없습니다: ' + def.name + ' (setup()을 먼저 실행)');
  return sh;
}

function rows_(key) {
  const sh = sheet_(key);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const values = sh.getRange(2, 1, last - 1, T[key].headers.length).getValues();
  return values.filter((r) => String(r[0]).trim() !== '');
}

function append_(key, arr) {
  sheet_(key).appendRow(arr);
}

function nowIso_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', "yyyy-MM-dd'T'HH:mm:ss"); }
function today_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd'); }

function audit_(email, action, target, detail) {
  append_('audit', [nowIso_(), email, action, target || '', typeof detail === 'string' ? detail : JSON.stringify(detail || {})]);
}

function base64url_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

/* ---------------------------------------------------------------- 초기 설정 */

/** 최초 1회 실행: 시트 구조 만들기. 실행 계정이 첫 총무가 된다. */
function setup() {
  const ss = ss_();
  Object.keys(T).forEach((key) => {
    const def = T[key];
    let sh = ss.getSheetByName(def.name);
    if (!sh) sh = ss.insertSheet(def.name);
    sh.getRange(1, 1, 1, def.headers.length).setValues([def.headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });

  const me = Session.getActiveUser().getEmail();
  if (me && !rows_('members').some((r) => r[2] === me)) {
    append_('members', ['M01', '총무', me, ROLES.TREASURER, MEMBER_STATUS.ACTIVE, today_(), '', '']);
  }
  if (!rows_('settings').length) {
    append_('settings', ['연도', String(new Date().getFullYear())]);
    append_('settings', ['통화', 'KRW']);
  }
  audit_(me, 'setup', '전체', '시트 구조 생성');
  return 'ok';
}

/* ---------------------------------------------------------------- 인증 */

function verifyIdToken_(idToken) {
  if (!idToken) throw new Error('NO_TOKEN');
  const res = UrlFetchApp.fetch(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
    { muteHttpExceptions: true }
  );
  if (res.getResponseCode() !== 200) throw new Error('INVALID_TOKEN');
  const info = JSON.parse(res.getContentText());
  if (info.aud !== CFG.CLIENT_ID) throw new Error('AUD_MISMATCH');
  if (Number(info.exp) * 1000 < Date.now()) throw new Error('TOKEN_EXPIRED');
  if (String(info.email_verified) !== 'true') throw new Error('EMAIL_NOT_VERIFIED');
  return String(info.email).toLowerCase();
}

function issueSession_(email) {
  const payload = { e: email, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC };
  const body = base64url_(Utilities.newBlob(JSON.stringify(payload)).getBytes());
  const sig = base64url_(Utilities.computeHmacSha256Signature(body, CFG.SESSION_SECRET));
  return body + '.' + sig;
}

function verifySession_(token) {
  if (!token) throw new Error('NO_SESSION');
  const [body, sig] = String(token).split('.');
  const expect = base64url_(Utilities.computeHmacSha256Signature(body, CFG.SESSION_SECRET));
  if (sig !== expect) throw new Error('BAD_SESSION');
  const payload = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(body)).getDataAsString());
  if (payload.exp * 1000 < Date.now()) throw new Error('SESSION_EXPIRED');
  return payload.e;
}

/** 이메일로 멤버를 찾고, 접근 가능 여부까지 판정한다(권한 회수 즉시 반영). */
function whoIs_(email) {
  const m = rows_('members').find((r) => String(r[2]).toLowerCase() === email);
  if (!m) return { email: email, known: false, status: 'unknown', role: ROLES.PENDING, memberId: null };
  const status = m[4];
  const role = m[3];
  const allowed = status === MEMBER_STATUS.ACTIVE && (role === ROLES.TREASURER || role === ROLES.MEMBER);
  return {
    email: email,
    known: true,
    memberId: m[0],
    name: m[1],
    role: role,
    status: status,
    allowed: allowed,
    isTreasurer: status === MEMBER_STATUS.ACTIVE && role === ROLES.TREASURER,
  };
}

/** 요청마다 세션을 풀고, 허용 역할이 아니면 즉시 거부한다. */
function auth_(token, needTreasurer) {
  const email = verifySession_(token);
  const who = whoIs_(email);
  if (!who.allowed) throw new Error('FORBIDDEN_ROLE');
  if (needTreasurer && !who.isTreasurer) throw new Error('FORBIDDEN_TREASURER');
  return who;
}

/* ---------------------------------------------------------------- 장부 읽기 */

function readPayments_() {
  return rows_('payments').map((r) => ({
    id: r[0], memberId: r[1], period: r[2], paidAt: r[3],
    amount: Number(r[4]) || 0, state: r[5] || 'paid', memo: r[6] || '',
  }));
}

function readExpenses_() {
  const items = rows_('items');
  return rows_('expenses').map((r) => {
    const id = r[0];
    return {
      id: id, date: r[1] instanceof Date ? Utilities.formatDate(r[1], 'Asia/Seoul', 'yyyy-MM-dd') : String(r[1]),
      vendor: r[2], memo: r[3] || '', total: Number(r[4]) || 0,
      receipt: r[5] ? { id: String(r[5]) } : null,
      items: items.filter((it) => it[0] === id)
        .sort((a, b) => Number(a[1]) - Number(b[1]))
        .map((it) => ({ name: it[2], unitPrice: Number(it[3]) || 0, qty: Number(it[4]) || 0 })),
    };
  });
}

function readMembers_() {
  return rows_('members').map((r) => ({
    id: r[0], name: r[1], email: r[2], role: r[3], status: r[4],
    joined: r[5] instanceof Date ? Utilities.formatDate(r[5], 'Asia/Seoul', 'yyyy-MM-dd') : String(r[5]),
    left: r[6] instanceof Date ? Utilities.formatDate(r[6], 'Asia/Seoul', 'yyyy-MM-dd') : String(r[6] || ''),
    note: r[7] || '',
  }));
}

function stateFor_(who) {
  const members = readMembers_();
  const payments = readPayments_();
  const expenses = readExpenses_();
  return { members: members, payments: payments, expenses: expenses };
}

/**
 * 멤버 화면용 요약. 개인 누계(memberTotals)는 절대 포함하지 않는다.
 * 화면에서 숨기는 것과 별개로, 서버가 payload에서 아예 뺀다.
 */
function summaryFor_(who) {
  const st = stateFor_(who);
  const income = st.payments.filter((p) => p.state === 'paid').reduce((s, p) => s + p.amount, 0);
  const expense = st.expenses.reduce((s, e) => s + e.items.reduce((a, it) => a + it.unitPrice * it.qty, 0), 0);
  const payload = {
    incomeTotal: income,
    expenseTotal: expense,
    balance: income - expense,
    members: st.members
      .filter((m) => m.status === MEMBER_STATUS.ACTIVE || m.status === MEMBER_STATUS.LEFT)
      .map((m) => ({ id: m.id, name: m.name, status: m.status })),
    payments: st.payments,
    expenses: st.expenses,
    viewer: { memberId: who.memberId, isTreasurer: who.isTreasurer },
  };
  if (who.isTreasurer) {
    payload.memberTotals = st.members.map((m) => ({
      memberId: m.id,
      name: m.name,
      total: st.payments.filter((p) => p.memberId === m.id && p.state === 'paid').reduce((s, p) => s + p.amount, 0),
    }));
  }
  return payload;
}

/* ---------------------------------------------------------------- 쓰기 */

function nextId_(prefix, key) {
  const n = rows_(key).length + 1;
  return prefix + ('000' + n).slice(-3);
}

function writePayment_(who, p, existingId) {
  const sh = sheet_('payments');
  const values = sh.getDataRange().getValues();
  const state = p.state || 'paid';
  const amount = state === 'paid' ? Number(p.amount) || 0 : 0;
  if (state === 'paid' && amount <= 0) throw new Error('INVALID_AMOUNT');
  if (!/^\d{4}-\d{2}$/.test(p.period)) throw new Error('INVALID_PERIOD');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.paidAt)) throw new Error('INVALID_DATE');
  if (!rows_('members').some((m) => m[0] === p.memberId)) throw new Error('UNKNOWN_MEMBER');

  const row = [existingId || nextId_('P', 'payments'), p.memberId, p.period, p.paidAt, amount, state, p.memo || '', who.email, nowIso_()];
  if (existingId) {
    const idx = values.findIndex((r) => r[0] === existingId);
    if (idx < 1) throw new Error('NOT_FOUND');
    sh.getRange(idx + 1, 1, 1, row.length).setValues([row]);
    audit_(who.email, 'payments.update', existingId, row);
  } else {
    append_('payments', row);
    audit_(who.email, 'payments.create', row[0], row);
  }
  return row[0];
}

function writeExpense_(who, e, existingId) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw new Error('INVALID_DATE');
  const items = (e.items || []).filter((it) => String(it.name || '').trim());
  if (!items.length) throw new Error('NO_ITEMS');
  items.forEach((it) => { if (!(Number(it.qty) > 0)) throw new Error('INVALID_QTY'); });
  const total = items.reduce((s, it) => s + Number(it.unitPrice) * Number(it.qty), 0);
  if (total <= 0) throw new Error('INVALID_TOTAL');

  const id = existingId || nextId_('E', 'expenses');
  if (existingId) {
    const sh = sheet_('expenses');
    const values = sh.getDataRange().getValues();
    const idx = values.findIndex((r) => r[0] === existingId);
    if (idx < 1) throw new Error('NOT_FOUND');
    sh.getRange(idx + 1, 1, 1, 8).setValues([[id, e.date, e.vendor || '', e.memo || '', total, values[idx][5] || '', who.email, nowIso_()]]);
    clearItems_(id);
  } else {
    append_('expenses', [id, e.date, e.vendor || '', e.memo || '', total, '', who.email, nowIso_()]);
  }
  items.forEach((it, i) => {
    append_('items', [id, i + 1, it.name, Number(it.unitPrice) || 0, Number(it.qty) || 0, (Number(it.unitPrice) || 0) * (Number(it.qty) || 0)]);
  });
  audit_(who.email, existingId ? 'expenses.update' : 'expenses.create', id, { total: total, items: items.length });
  return id;
}

function clearItems_(expenseId) {
  const sh = sheet_('items');
  const values = sh.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) {
    if (values[i][0] === expenseId) sh.deleteRow(i + 1);
  }
}

function deleteRowById_(key, id, who, action) {
  const sh = sheet_(key);
  const values = sh.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) {
    if (values[i][0] === id) { sh.deleteRow(i + 1); audit_(who.email, action, id, ''); return true; }
  }
  return false;
}

/* ---------------------------------------------------------------- 영수증 */

/**
 * 영수증 업로드. 클라이언트가 이미 가로 500px(비율 유지, JPEG)로 줄여 보낸다.
 * payload: { expenseId, dataUrl, width, height }
 */
function uploadReceipt_(who, payload) {
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(payload.dataUrl || '');
  if (!m) throw new Error('INVALID_IMAGE');
  const bytes = Utilities.base64Decode(m[1]);
  if (bytes.length > 400 * 1024) throw new Error('TOO_LARGE');
  const folder = DriveApp.getFolderById(CFG.RECEIPT_FOLDER_ID);
  const file = folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', payload.expenseId + '_' + Date.now() + '.jpg'));
  // 공유 권한을 만들지 않는다(비공개). 필요하면 총무 계정만 접근.
  const sh = sheet_('expenses');
  const values = sh.getDataRange().getValues();
  const idx = values.findIndex((r) => r[0] === payload.expenseId);
  if (idx < 1) throw new Error('NOT_FOUND');
  sh.getRange(idx + 1, 6).setValue(file.getId());
  audit_(who.email, 'receipts.upload', payload.expenseId, { fileId: file.getId(), bytes: bytes.length, width: payload.width, height: payload.height });
  return { fileId: file.getId() };
}

/** 영수증 열람: 세션 확인 후 base64로 돌려준다. 공개 링크를 만들지 않는다. */
function getReceipt_(who, expenseId) {
  const row = rows_('expenses').find((r) => r[0] === expenseId);
  if (!row || !row[5]) throw new Error('NOT_FOUND');
  const file = DriveApp.getFileById(String(row[5]));
  const blob = file.getBlob();
  return { mime: blob.getContentType(), dataUrl: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes()) };
}

/* ---------------------------------------------------------------- 악보함 */

function musicList_(who, folderId) {
  const id = folderId || CFG.MUSIC_FOLDER_ID;
  if (!id) throw new Error('NO_MUSIC_FOLDER');
  const folder = DriveApp.getFolderById(id);
  const out = [];
  const folders = folder.getFolders();
  while (folders.hasNext()) {
    const f = folders.next();
    out.push({ id: f.getId(), name: f.getName(), mimeType: 'application/vnd.google-apps.folder', modifiedTime: f.getLastUpdated().toISOString() });
  }
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    out.push({ id: f.getId(), name: f.getName(), mimeType: f.getMimeType(), size: String(f.getSize()), modifiedTime: f.getLastUpdated().toISOString() });
  }
  return { files: out.sort((a, b) => (a.mimeType === b.mimeType ? a.name.localeCompare(b.name, 'ko') : a.mimeType === 'application/vnd.google-apps.folder' ? -1 : 1)) };
}

/* ---------------------------------------------------------------- 인수인계 */

function handoverPlan_(who) {
  const owners = [];
  try {
    const sheet = DriveApp.getFileById(CFG.SHEET_ID);
    owners.push({ file: '장부 스프레드시트', owner: sheet.getOwner().getEmail() });
  } catch (e) { /* 접근 불가 시 생략 */ }
  try {
    const folder = DriveApp.getFolderById(CFG.RECEIPT_FOLDER_ID);
    owners.push({ file: '영수증 폴더', owner: folder.getOwner().getEmail() });
  } catch (e) { /* 생략 */ }

  return {
    owners: owners,
    steps: [
      '새 총무의 Google 계정을 확인합니다.',
      '멤버 시트에서 새 총무의 역할을 총무로, 기존 총무를 멤버로 바꿉니다.',
      '장부 스프레드시트의 소유권을 새 총무 계정으로 이전합니다(Drive > 공유 > 소유권 이전).',
      '영수증 폴더의 소유권도 새 총무 계정으로 이전합니다.',
      'XLSX·JSON 백업을 새 총무에게 전달합니다.',
      '이전 총무는 상태를 탈퇴로 바꿔 접근을 회수합니다(과거 기록은 보존).',
    ],
    note: '소유권 이전은 Google 계정 확인 절차가 필요해 API로 자동화하지 않았습니다. 실행 전후 감사로그를 남깁니다.',
  };
}

/* ---------------------------------------------------------------- 라우터 */

function doGet(e) {
  const p = (e && e.parameter) || {};
  const callback = p.callback || null;
  try {
    const action = p.action || 'ping';
    if (action === 'ping') return json_({ ok: true, data: { app: 'bluepocket', time: nowIso_() } }, callback);

    if (action === 'login') {
      const email = verifyIdToken_(p.idToken);
      const who = whoIs_(email);
      audit_(email, 'login', who.memberId || '', who.status);
      return json_({ ok: true, data: { session: issueSession_(email), me: who } }, callback);
    }

    const who = auth_(p.session, false);
    switch (action) {
      case 'me':
        return json_({ ok: true, data: who }, callback);
      case 'summary':
        return json_({ ok: true, data: summaryFor_(who) }, callback);
      case 'music.list':
        return json_({ ok: true, data: musicList_(who, p.folderId) }, callback);
      case 'receipts.get':
        return json_({ ok: true, data: getReceipt_(who, p.expenseId) }, callback);
      case 'export.data': {
        if (!who.isTreasurer) throw new Error('FORBIDDEN_TREASURER');
        return json_({ ok: true, data: stateFor_(who) }, callback);
      }
      case 'handover.plan':
        if (!who.isTreasurer) throw new Error('FORBIDDEN_TREASURER');
        return json_({ ok: true, data: handoverPlan_(who) }, callback);
      default:
        return json_({ ok: false, error: 'UNKNOWN_ACTION' }, callback);
    }
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) }, callback);
  }
}

function doPost(e) {
  let body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const who = auth_(body.session, true); // 쓰기는 전부 총무만
    const p = body.payload || {};

    switch (body.action) {
      case 'payments.save':
        return ok({ id: writePayment_(who, p, p.id || null) });
      case 'payments.delete':
        return ok({ deleted: deleteRowById_('payments', p.id, who, 'payments.delete') });
      case 'expenses.save':
        return ok({ id: writeExpense_(who, p, p.id || null) });
      case 'expenses.delete': {
        const deleted = deleteRowById_('expenses', p.id, who, 'expenses.delete');
        clearItems_(p.id);
        return ok({ deleted: deleted });
      }
      case 'receipts.upload':
        return ok(uploadReceipt_(who, p));
      case 'members.add': {
        const id = nextId_('M', 'members');
        append_('members', [id, p.name, String(p.email || '').toLowerCase(), ROLES.MEMBER, p.status || MEMBER_STATUS.PENDING, p.joined || today_(), '', p.note || '']);
        audit_(who.email, 'members.add', id, p);
        return ok({ id: id });
      }
      case 'members.setStatus': {
        const sh = sheet_('members');
        const values = sh.getDataRange().getValues();
        const idx = values.findIndex((r) => r[0] === p.id);
        if (idx < 1) throw new Error('NOT_FOUND');
        sh.getRange(idx + 1, 5).setValue(p.status);
        if (p.status === MEMBER_STATUS.LEFT) sh.getRange(idx + 1, 7).setValue(p.left || today_());
        audit_(who.email, 'members.setStatus', p.id, p.status);
        return ok({ id: p.id, status: p.status });
      }
      case 'members.setRole': {
        const sh = sheet_('members');
        const values = sh.getDataRange().getValues();
        const idx = values.findIndex((r) => r[0] === p.id);
        if (idx < 1) throw new Error('NOT_FOUND');
        sh.getRange(idx + 1, 4).setValue(p.role === ROLES.TREASURER ? ROLES.TREASURER : ROLES.MEMBER);
        audit_(who.email, 'members.setRole', p.id, p.role);
        return ok({ id: p.id, role: p.role });
      }
      default:
        return fail('UNKNOWN_ACTION', '알 수 없는 동작입니다');
    }
  } catch (err) {
    return fail(String(err.message || err), '요청을 처리하지 못했습니다');
  }
}
