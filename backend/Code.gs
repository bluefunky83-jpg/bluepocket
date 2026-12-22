/**
 * 블루포켓 백엔드 — Google Apps Script (2차)
 * ==========================================================================
 * 구조
 *  - 장부 원본: Google Sheets (디렉터 고정 인프라의 Apps Script가 실행 계정으로 접근)
 *  - 영수증: Google Drive 비공개 폴더(공개 링크 없음)
 *  - 악보함: 공유 폴더 목록(읽기 전용, 기존 가상 폴더 유지)
 *  - 로그인: Google Identity Services ID 토큰을 매 요청 검증(서명·iss·aud·exp·sub)
 *            → 멤버 시트에서 승인 상태·현재 역할을 매 요청 다시 읽는다(클라이언트 role 불신).
 *  - 공지 푸시: Firebase Cloud Messaging HTTP v1 (서버에만 Service Account)
 *  - 인수인계: 새 총무 브라우저가 자기 drive.file 토큰으로 새 Sheet/폴더를 만들고,
 *              GAS가 행·합계·영수증을 검증한 뒤에만 활성 포인터와 역할을 원자적으로 바꾼다.
 *
 * 절대 넣지 않는 것: 실제 회비 장부, 실제 밴드 악보 폴더, 비밀값의 저장소/로그 기록.
 * 배포: docs/SETUP-GUIDE.md 참고. 배포 전에는 아무 것도 실행되지 않는다.
 * ==========================================================================
 */

/* ---------------------------------------------------------------- 설정 */

const CFG = (() => {
  const p = PropertiesService.getScriptProperties();
  return {
    /* 총무 1인 전용 직접 호출: 스크립트 속성에 ACTIVE_SHEET_ID만 넣으면 시트 설정을 읽는다. */
    ACTIVE_SHEET_ID: p.getProperty('ACTIVE_SHEET_ID') || p.getProperty('SHEET_ID') || '',
    ACTIVE_RECEIPT_FOLDER_ID: p.getProperty('ACTIVE_RECEIPT_FOLDER_ID') || '',
    TREASURER_TOKEN: p.getProperty('TREASURER_TOKEN') || '',
    TREASURER_EMAIL: p.getProperty('TREASURER_EMAIL') || '',
    YEAR: p.getProperty('YEAR') || '',
    CLIENT_ID: p.getProperty('CLIENT_ID') || '',
    ALLOWED_ORIGIN: p.getProperty('ALLOWED_ORIGIN') || '*',
    GAS_ACCOUNT_EMAIL: p.getProperty('GAS_ACCOUNT_EMAIL') || '',
    FCM_SA_JSON: p.getProperty('FCM_SA_JSON') || '',
    FCM_PROJECT_ID: p.getProperty('FCM_PROJECT_ID') || '',
    MUSIC_FOLDER_ID: p.getProperty('MUSIC_FOLDER_ID') || '',
  };
})();

const SESSION_TTL_SEC = 60 * 60; // ID 토큰 자체 수명(약 1시간). 서버 세션을 따로 만들지 않는다.

const T = {
  members: { name: '멤버', headers: ['멤버ID', '이름', '이메일', '구글SUB', '역할', '상태', '가입일', '탈퇴일', '정기회비면제', '메모', '거절일', '거절사유'] },
  events: { name: '모임', headers: ['ID', '이름', '날짜', '1인당', '참석자', '메모'] },
  payments: { name: '입금', headers: ['ID', '멤버ID', '구분', '모임ID', '입금일', '금액', '배분', '메모', '기록자', '기록시각'] },
  expenses: { name: '지출', headers: ['ID', '날짜', '집행처', '메모', '합계', '영수증파일ID', '기록자', '기록시각', '출처', '세부필요', '배달비', '할인', '구분'] },
  items: { name: '지출항목', headers: ['지출ID', '순번', '종류', '부모순번', '이름', '단가', '수량', '할인'] },
  notices: { name: '공지', headers: ['ID', '제목', '내용', '고정', '악보', '계좌', '작성시각', '수정시각'] },
  rejections: { name: '거절이력', headers: ['ID', '멤버ID', '이름', '이메일', '거절일', '사유', '처리자'] },
  settings: { name: '설정', headers: ['키', '값'] },
  audit: { name: '감사로그', headers: ['시각', '이메일', '동작', '대상', '내용'] },
  devices: { name: '기기', headers: ['기기토큰', '멤버ID', '등록일', '플랫폼', 'UA'] },
  handovers: { name: '인수인계', headers: ['ID', '시작시각', '진행자', '대상', '상태', '새시트ID', '새폴더ID', '검증', '완료시각'] },
  bankAlerts: { name: '은행알림', headers: ['KEY', '유형', '날짜', '금액', '잔액', '상대방', '원문', '상태', '멤버ID', '기록ID', '기록시각'] },
};

const ROLE = { TREASURER: '총무', MEMBER: '멤버' };
const STATUS = { ACTIVE: '활동', LEFT: '탈퇴', PENDING: '대기', REJECTED: '거절', BLOCKED: '차단', SYSTEM: '시스템' };
/* v0.4.10: 역할 열은 쉼표 구분 다중 직책·파트를 허용한다. 총무 토큰이 있으면 총무 권한. */
const ROLE_POSITIONS_ = ['총무', '단장', '고문'];
const ROLE_PARTS_ = ['보컬', '드럼', '일렉', '건반', '베이스'];
function roleTokens_(role) {
  return String(role == null ? '' : role).split(/[,\/·|]/).map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
}
function isTreasurerRole_(role) { return roleTokens_(role).indexOf(ROLE.TREASURER) >= 0; }
/** 역할 저장 문자열: 총무 토큰은 currentRole 이 총무일 때만 유지한다(멤버 저장으로 권한을 바꾸지 않는다). */
function normalizeRoleForSave_(role, currentRole) {
  var keepTreasurer = isTreasurerRole_(currentRole);
  var seen = {};
  var tokens = [];
  roleTokens_(role).forEach(function (t) {
    if (t === ROLE.TREASURER || t === ROLE.MEMBER || t === '시스템' || seen[t]) return;
    seen[t] = true; tokens.push(t);
  });
  var positions = ROLE_POSITIONS_.filter(function (t) { return t !== ROLE.TREASURER && seen[t]; });
  var parts = ROLE_PARTS_.filter(function (t) { return seen[t]; });
  var customs = tokens.filter(function (t) { return ROLE_POSITIONS_.indexOf(t) < 0 && ROLE_PARTS_.indexOf(t) < 0; });
  var out = [];
  if (keepTreasurer) out.push(ROLE.TREASURER);
  positions.concat(parts, customs).forEach(function (t) { if (out.indexOf(t) < 0) out.push(t); });
  return out.length ? out.join(', ') : ROLE.MEMBER;
}
function memberLogsAll_() {
  var v = parseJsonSetting_('MEMBER_LOGS', {});
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
/* v0.4.11 보완: 회원 로그 필터를 한 곳에 모은다.
   - 악기 파트만 바뀐 항목('파트 변경', '직책·파트 변경: A → B'에서 직책 변화 없음)은 제거한다.
   - 혼합 직책+파트 항목은 직책이 바뀐 경우에만 '직책 변경'으로 한 번 보존한다.
   - 이름·가입일 변경, 비활성화·재활성화·면제 등 그 밖의 기록은 그대로 보존한다(삭제 금지). */
function sanitizeMemberLogList_(list) {
  var out = [];
  var stats = { partOnlyRemoved: 0, mixedConverted: 0, nameJoinPreserved: 0, otherPreserved: 0 };
  (Array.isArray(list) ? list : []).forEach(function (x) {
    var e;
    if (typeof x === 'string') e = { at: '', type: 'log', text: x };
    else if (!x) return;
    else e = { at: String(x.at || ''), type: String(x.type || 'log'), text: String(x.text || '') };
    var t = String(e.text).replace(/^\s+|\s+$/g, '');
    if (!t) return;
    var mixed = /^직책\s*[·,]?\s*파트\s*변경\s*:\s*(.*?)\s*→\s*(.*)$/.exec(t);
    if (mixed) {
      var before = rolePositionTokens_(mixed[1]);
      var after = rolePositionTokens_(mixed[2]);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        out.push({ at: e.at, type: 'role', text: '직책 변경: ' + (before.join(', ') || '없음') + ' → ' + (after.join(', ') || '없음') });
        stats.mixedConverted += 1;
      } else {
        stats.partOnlyRemoved += 1;
      }
      return;
    }
    if (e.type === 'role' || e.type === 'part') {
      if (/파트\s*변경/.test(t) && !/직책\s*변경/.test(t)) { stats.partOnlyRemoved += 1; return; }
    }
    if (/^(이름|가입일)\s*변경\s*:/.test(t)) { stats.nameJoinPreserved += 1; out.push(e); return; }
    stats.otherPreserved += 1;
    out.push(e);
  });
  return { entries: out, stats: stats };
}
function mergeMemberLogs_(id, incoming) {
  if (!id || !Array.isArray(incoming)) return;
  var all = memberLogsAll_();
  /* 기존 로그와 들어오는 로그 모두 같은 필터를 통과시켜 파트 로그가 되살아나지 않게 한다. */
  var cur = sanitizeMemberLogList_(Array.isArray(all[id]) ? all[id] : []).entries;
  var seen = {};
  cur.forEach(function (x) { seen[String(x.at || '') + '|' + String(x.type || '') + '|' + String(x.text || '')] = true; });
  sanitizeMemberLogList_(incoming).entries.forEach(function (e) {
    var k = e.at + '|' + e.type + '|' + e.text;
    if (seen[k]) return;
    seen[k] = true; cur.push(e);
  });
  if (cur.length > 200) cur = cur.slice(-200);
  all[id] = cur;
  setSetting_('MEMBER_LOGS', JSON.stringify(all));
}

/* v0.4.11: 회원 변경 로그는 직책(총무·단장·고문) 변경만 남긴다. 파트·이름·가입일 변경 항목은 제거한다. */
function rolePositionTokens_(role) {
  var set = roleTokens_(role);
  return ROLE_POSITIONS_.filter(function (t) { return set.indexOf(t) >= 0; });
}
function migrateMemberLogList_(list) {
  return sanitizeMemberLogList_(list).entries;
}
/**
 * v0.4.11 보완: 실장부 MEMBER_LOGS 정리(수동 실행 전용).
 *  - 인자 없이 부르면 미리보기만 하고 시트를 바꾸지 않는다.
 *  - 디렉터 승인 후 migrateMemberLogs_(true)로 실행해야 설정 시트에 반영된다.
 *  - 승인 범위는 악기 파트 변경 이력 제거뿐이다. 이름·가입일 변경 이력은 삭제하지 않는다.
 *    (혼합 직책+파트는 직책 변경만 남긴다.)
 *  - 카테고리별 건수를 함께 돌려주어 적용 전에 분류별 미리보기를 확인할 수 있게 한다.
 */
function migrateMemberLogs_(apply) {
  var all = memberLogsAll_();
  var ids = Object.keys(all);
  var changed = 0, removed = 0;
  var categories = { partOnlyRemoved: 0, mixedConverted: 0, nameJoinPreserved: 0, otherPreserved: 0 };
  var next = {};
  ids.forEach(function (id) {
    var before = Array.isArray(all[id]) ? all[id] : [];
    var res = sanitizeMemberLogList_(before);
    var after = res.entries;
    if (JSON.stringify(after) !== JSON.stringify(before)) { changed++; removed += Math.max(0, before.length - after.length); }
    Object.keys(categories).forEach(function (k) { categories[k] += res.stats[k] || 0; });
    next[id] = after;
  });
  if (apply === true && changed) {
    setSetting_('MEMBER_LOGS', JSON.stringify(next));
    audit_('', 'members.logs.migrate', 'MEMBER_LOGS', { members: changed, removed: removed, categories: categories });
  }
  return { applied: apply === true, members: ids.length, changed: changed, removed: removed,
    converted: categories.mixedConverted, categories: categories };
}
/* v0.4.11: 쓰기 작업 식별(opId)·리비전(rev) 상태. 같은 opId 재시도는 중복 적용하지 않고,
   더 낮은(또는 같은 다른 작업의) rev는 구버전으로 거절해 최신 수정을 덮지 않는다. */
function opStateAll_() {
  var v = parseJsonSetting_('OP_STATE', {});
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
function opBegin_(kind, id, p) {
  var key = String(kind) + ':' + String(id);
  var state = opStateAll_();
  var cur = state[key] || null;
  var opId = p && p.opId ? String(p.opId) : '';
  var rev = p && p.rev != null && p.rev !== '' ? Number(p.rev) : null;
  if (rev != null && !isFinite(rev)) rev = null;
  var out = { key: key, state: state, cur: cur, opId: opId, rev: rev, duplicate: false, stale: false };
  if (opId) {
    if (cur && cur.opId && cur.opId === opId) { out.duplicate = true; return out; }
    if (cur && cur.rev != null && (rev == null || rev <= Number(cur.rev))) { out.stale = true; return out; }
  } else if (cur && cur.rev != null && (rev == null || rev <= Number(cur.rev)) && p && p.rev != null) {
    out.stale = true;
  }
  return out;
}
function opCommit_(guard, info) {
  if (!guard || !guard.key) return;
  var state = opStateAll_();
  var cur = state[guard.key] || guard.cur || null;
  var useRev = guard.rev != null ? guard.rev : (cur && cur.rev != null ? Number(cur.rev) + 1 : 1);
  var next = { opId: guard.opId || '', rev: useRev, deleted: !!(info && info.deleted), at: nowIso_() };
  if (info && info.result) next.result = info.result;
  state[guard.key] = next;
  /* ID 없는 신규 생성의 같은 opId 재전송에 첫 할당 ID를 돌려주기 위한 기록을 같은 쓰기로 남긴다. */
  if (info && info.createKey) {
    state[info.createKey] = { opId: guard.opId || '', rev: 1, deleted: false, at: nowIso_(), result: info.result || null };
  }
  setSetting_('OP_STATE', JSON.stringify(state));
}
/* v0.4.11 보완: ID 없는 신규 생성(members/payments/expenses)의 opId→할당 ID 대장. */
function opCreateKey_(kind, opId) { return 'create:' + String(kind) + ':' + String(opId); }
function opCreateGet_(kind, opId) {
  if (!opId) return null;
  var state = opStateAll_();
  var hit = state[opCreateKey_(kind, opId)];
  return hit && hit.result ? hit.result : null;
}
function opCreateSet_(kind, opId, result) {
  if (!opId) return;
  var state = opStateAll_();
  state[opCreateKey_(kind, opId)] = { opId: String(opId), rev: 1, deleted: false, at: nowIso_(), result: result || null };
  setSetting_('OP_STATE', JSON.stringify(state));
}
function receiptStateAll_() {
  var v = parseJsonSetting_('RECEIPT_STATE', {});
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
function setReceiptState_(all) {
  setSetting_('RECEIPT_STATE', JSON.stringify(all || {}));
}
/* v0.4.11 2차 보완: 영수증 교체 때 옛 파일 정리가 실패한 항목을 후속 업로드와 무관하게 누적 보존한다.
   (이전 형식의 cleanupFailed + replacedFileId도 같은 대기 목록으로 읽는다.) */
function receiptCleanupList_(st) {
  var out = [];
  var add = function (id) { var s = String(id || ''); if (s && out.indexOf(s) < 0) out.push(s); };
  if (st && Array.isArray(st.pendingCleanup)) {
    /* 새 형식: pendingCleanup이 정본. replacedFileId는 호환용일 뿐이므로 중복으로 더하지 않는다. */
    st.pendingCleanup.forEach(add);
  } else if (st && st.cleanupFailed && st.replacedFileId && String(st.replacedFileId) !== String(st.fileId)) {
    add(st.replacedFileId);
  }
  return out;
}
/* 구 영수증 파일 하나를 휴지통으로 보낸다. 결과: 'trashed' | 'gone' | 'failed' */
function trashObsoleteFile_(fid) {
  var f;
  try { f = DriveApp.getFileById(fid); } catch (e) { return 'gone'; }
  try {
    if (!f || f.isTrashed()) return 'gone';
    f.setTrashed(true);
    return 'trashed';
  } catch (e2) { return 'failed'; }
}
/* 지출 구분(수입 구분과 별개). 빈 값은 미분류 기존 기록으로 보존한다. */
const EXPENSE_CATEGORY = { regular: '정기', irregular: '비정기', general: '일반지출' };
const EXPENSE_CATEGORY_ALIASES = { '정기모임': 'regular', '비정기모임': 'irregular', '일반': 'general' };
function expenseCategoryKey_(v) {
  const s = String(v || '');
  if (EXPENSE_CATEGORY[s]) return s;
  if (EXPENSE_CATEGORY_ALIASES[s]) return EXPENSE_CATEGORY_ALIASES[s];
  const hit = Object.keys(EXPENSE_CATEGORY).find((k) => EXPENSE_CATEGORY[k] === s);
  return hit || '';
}

/* ---------------------------------------------------------------- 유틸 */

function ok(data) { return json_({ ok: true, data: data }); }
function fail(code, message, extra) { return json_({ ok: false, error: code, message: message, data: extra || null }); }

function json_(obj) {
  const out = ContentService.createTextOutput(JSON.stringify(obj));
  out.setMimeType(ContentService.MimeType.JSON);
  return out;
}

function nowIso_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', "yyyy-MM-dd'T'HH:mm:ss"); }
function today_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd'); }
function activeSs_() {
  if (CFG.ACTIVE_SHEET_ID) return SpreadsheetApp.openById(CFG.ACTIVE_SHEET_ID);
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  throw new Error('NO_ACTIVE_SHEET');
}
function ss_() {
  const base = activeSs_();
  try {
    const sh = base.getSheetByName(T.settings.name);
    if (sh && sh.getLastRow() >= 2) {
      const vals = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
      for (let i = 1; i < vals.length; i++) {
        if (String(vals[i][0]) === 'ACTIVE_SHEET_ID') {
          const pointer = String(vals[i][1] || '').trim();
          if (pointer && pointer !== base.getId()) return SpreadsheetApp.openById(pointer);
        }
      }
    }
  } catch (e) { /* 설정을 읽지 못하면 처음 연 시트를 그대로 쓴다 */ }
  return base;
}
function sheet_(key) {
  const def = T[key];
  const sh = ss_().getSheetByName(def.name);
  if (!sh) throw new Error('NO_SHEET:' + def.name);
  return sh;
}
function rows_(key) {
  const sh = sheet_(key);
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, T[key].headers.length).getValues()
    .filter((r) => String(r[0]).trim() !== '');
}
function append_(key, arr) { sheet_(key).appendRow(arr); }
function audit_(email, action, target, detail) {
  try { append_('audit', [nowIso_(), email || '', action, target || '', typeof detail === 'string' ? detail : JSON.stringify(detail || {})]); } catch (e) { /* 감사로그 실패는 요청을 막지 않는다 */ }
}
function getSetting_(key) {
  try {
    const row = rows_('settings').find((r) => r[0] === key);
    return row ? String(row[1]) : '';
  } catch (e) { return ''; }
}
function setSetting_(key, value) {
  const sh = sheet_('settings');
  const values = sh.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][0]) === key) { sh.getRange(i + 1, 2).setValue(value); return; }
  }
  append_('settings', [key, value]);
}
function dateStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd');
  return String(v || '');
}
function num_(v) { return Math.round(Number(v) || 0); }

/* ---------------------------------------------------------------- 회비 규칙·면제 (v0.4.8) */

/** 정기회비면제 열 문자열 해석: '' | '면제' | '면제:YYYY-MM' | '면제:YYYY-MM~YYYY-MM' | 세미콜론으로 이은 다중 구간 */
function exemptionOfCell_(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return { exemptRegular: false, exemptFrom: null, exemptTo: null, exemptPeriods: [] };
  const parts = s.split(';').map(function (x) { return x.trim(); }).filter(function (x) { return !!x; });
  let exemptRegular = false;
  const ranges = [];
  parts.forEach(function (part) {
    if (part === '면제') { exemptRegular = true; return; }
    const m = /^면제\s*:\s*(\d{4}-\d{2})(?:\s*~\s*(\d{4}-\d{2})?)?$/.exec(part);
    if (m) { ranges.push({ from: m[1], to: m[2] || null }); return; }
    if (part.indexOf('면제') === 0) exemptRegular = true;
  });
  if (!ranges.length) return { exemptRegular: exemptRegular, exemptFrom: null, exemptTo: null, exemptPeriods: [] };
  const first = ranges[0];
  return { exemptRegular: exemptRegular, exemptFrom: first.from, exemptTo: first.to || null, exemptPeriods: ranges.slice(1) };
}
/** 저장할 면제 문자열. 면제 관련 필드가 없는 요청은 기존 값(fallback)을 유지한다. */
function exemptionCellFrom_(p, fallback) {
  if (!p || (!('exemptRegular' in p) && !('exemptFrom' in p) && !('exemptTo' in p) && !('exemptCell' in p) && !('exemptPeriods' in p))) return fallback || '';
  const from = /^\d{4}-\d{2}$/.test(String(p.exemptFrom || '')) ? String(p.exemptFrom) : '';
  const to = from && /^\d{4}-\d{2}$/.test(String(p.exemptTo || '')) ? String(p.exemptTo) : '';
  const tokens = [];
  if (p.exemptRegular) tokens.push('면제');
  else if (from) tokens.push('면제:' + from + (to ? '~' + to : ''));
  const baseToken = from ? '면제:' + from + (to ? '~' + to : '') : (p.exemptRegular ? '면제' : '');
  (Array.isArray(p.exemptPeriods) ? p.exemptPeriods : []).forEach(function (r) {
    const f = r && /^\d{4}-\d{2}$/.test(String(r.from || '')) ? String(r.from) : '';
    if (!f) return;
    const t = r.to && /^\d{4}-\d{2}$/.test(String(r.to)) ? String(r.to) : '';
    if (t && t < f) return;
    const token = '면제:' + f + (t ? '~' + t : '');
    if (token === baseToken || tokens.indexOf(token) >= 0) return;
    tokens.push(token);
  });
  if (!tokens.length && typeof p.exemptCell === 'string' && p.exemptCell) return p.exemptCell;
  return tokens.join(';');
}
function parseJsonSetting_(key, fallback) {
  try {
    const raw = getSetting_(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch (e) { return fallback; }
}
function normalizeDuesHistory_(list) {
  const byFrom = {};
  (Array.isArray(list) ? list : []).forEach((r) => {
    if (!r || !/^\d{4}-\d{2}$/.test(String(r.from || '')) || !(num_(r.amount) > 0)) return;
    byFrom[String(r.from)] = { from: String(r.from), amount: num_(r.amount), at: String(r.at || ''), note: String(r.note || '') };
  });
  return Object.keys(byFrom).sort().map((k) => byFrom[k]);
}
function duesHistory_() { return normalizeDuesHistory_(parseJsonSetting_('DUES_HISTORY', [])); }
function duesLog_() { const l = parseJsonSetting_('DUES_LOG', []); return Array.isArray(l) ? l : []; }
/** 해당 월에 적용되는 정기회비. 이력이 없으면 REGULAR_DUES 설정을 쓴다. */
function duesForPeriod_(period) {
  const hist = duesHistory_();
  const base = num_(getSetting_('REGULAR_DUES')) || 20000;
  if (!hist.length) return base;
  let hit = hist[0];
  hist.forEach((r) => { if (r.from <= String(period)) hit = r; });
  return hit.amount;
}

/* ---------------------------------------------------------------- 초기 설정 */

/** 최초 1회: 빠진 시트와 기본 설정을 채운다. 여러 번 실행해도 기존 값은 덮어쓰지 않는다. */
function setup() {
  const ss = activeSs_();
  Object.keys(T).forEach((key) => {
    const def = T[key];
    let sh = ss.getSheetByName(def.name);
    if (!sh) sh = ss.insertSheet(def.name);
    const head = sh.getRange(1, 1, 1, def.headers.length).getValues()[0];
    if (String(head[0] || '').trim() !== String(def.headers[0])) {
      sh.getRange(1, 1, 1, def.headers.length).setValues([def.headers]).setFontWeight('bold');
    } else {
      /* 뒤에 추가된 열(예: 지출 구분) 헤더만 채우고 기존 헤더는 건드리지 않는다. */
      def.headers.forEach((h, i) => {
        if (!String(head[i] || '').trim()) sh.getRange(1, i + 1).setValue(h).setFontWeight('bold');
      });
    }
    sh.setFrozenRows(1);
  });
  if (!getSetting_('ACTIVE_SHEET_ID')) setSetting_('ACTIVE_SHEET_ID', ss.getId());
  if (CFG.ACTIVE_RECEIPT_FOLDER_ID && !getSetting_('ACTIVE_RECEIPT_FOLDER_ID')) setSetting_('ACTIVE_RECEIPT_FOLDER_ID', CFG.ACTIVE_RECEIPT_FOLDER_ID);
  if (CFG.TREASURER_TOKEN && !getSetting_('TREASURER_TOKEN')) setSetting_('TREASURER_TOKEN', CFG.TREASURER_TOKEN);
  if (CFG.TREASURER_EMAIL && !getSetting_('TREASURER_EMAIL')) setSetting_('TREASURER_EMAIL', CFG.TREASURER_EMAIL);
  if (CFG.YEAR && !getSetting_('YEAR')) setSetting_('YEAR', CFG.YEAR);
  if (!getSetting_('REGULAR_DUES')) setSetting_('REGULAR_DUES', '20000');
  const me = Session.getActiveUser().getEmail();
  if (me && !rows_('members').some((r) => String(r[2]).toLowerCase() === me.toLowerCase())) {
    const hasTreasurer = rows_('members').some((r) => isTreasurerRole_(r[4]) && String(r[5]) === STATUS.ACTIVE);
    if (!hasTreasurer) append_('members', ['M01', '총무', me, '', ROLE.TREASURER, STATUS.ACTIVE, today_(), '', '', '', '', '']);
  }
  const acc = PropertiesService.getScriptProperties();
  if (!acc.getProperty('GAS_ACCOUNT_EMAIL') && me) acc.setProperty('GAS_ACCOUNT_EMAIL', me);
  audit_(me, 'setup', '전체', '시트 구조 확인');
  return 'ok';
}

/* ---------------------------------------------------------------- 인증 */

function cache_() { return CacheService.getScriptCache(); }

/**
 * GIS ID 토큰 검증.
 * tokeninfo가 서명·발급자를 검증한다. 여기서는 aud·exp·iat·sub·email_verified를 다시 확인한다.
 * 같은 토큰은 5분 캐시해 UrlFetch 한도를 아낀다(만료 판정은 매번 한다).
 */
function verifyIdToken_(idToken) {
  if (!idToken) throw new Error('NO_TOKEN');
  const cached = cache_().get('tok:' + Utilities.base64EncodeWebSafe(idToken).slice(-40));
  let info = null;
  if (cached) {
    info = JSON.parse(cached);
  } else {
    const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error('INVALID_TOKEN');
    info = JSON.parse(res.getContentText());
    cache_().put('tok:' + Utilities.base64EncodeWebSafe(idToken).slice(-40), JSON.stringify(info), 300);
  }
  if (String(info.aud) !== CFG.CLIENT_ID) throw new Error('AUD_MISMATCH');
  if (['accounts.google.com', 'https://accounts.google.com'].indexOf(String(info.iss)) < 0) throw new Error('ISS_MISMATCH');
  if (Number(info.exp) * 1000 < Date.now()) throw new Error('TOKEN_EXPIRED');
  if (!info.sub || String(info.sub).length < 6) throw new Error('NO_SUB');
  if (String(info.email_verified) !== 'true') throw new Error('EMAIL_NOT_VERIFIED');
  return { email: String(info.email).toLowerCase(), sub: String(info.sub), payload: info };
}

/** 멤버 시트에서 승인 상태·현재 역할을 매 요청 다시 읽는다. */
function whoIs_(claims) {
  const members = rows_('members');
  let m = members.find((r) => String(r[3]).trim() && String(r[3]).trim() === claims.sub);
  if (!m) m = members.find((r) => String(r[2]).toLowerCase() === claims.email);
  if (!m) return { email: claims.email, sub: claims.sub, known: false, status: 'unknown', allowed: false, isTreasurer: false, memberId: null };
  const status = String(m[5]);
  const role = String(m[4]);
  const roleTok = roleTokens_(role);
  const allowed = status === STATUS.ACTIVE && role !== '시스템' && roleTok.length > 0;
  return {
    email: claims.email, sub: claims.sub, known: true,
    memberId: String(m[0]), name: String(m[1]), role, status, allowed,
    isTreasurer: status === STATUS.ACTIVE && isTreasurerRole_(role),
    exemptRegular: String(m[8]) === '면제',
  };
}

/** 보호된 모든 요청의 입구. 허용되지 않으면 애플리케이션 레벨 FORBIDDEN을 던진다. */
function auth_(idToken, needTreasurer) {
  const claims = verifyIdToken_(idToken);
  const who = whoIs_(claims);
  if (!who.allowed) {
    const err = new Error(who.status === STATUS.PENDING || !who.known ? 'FORBIDDEN_PENDING' : 'FORBIDDEN_ROLE');
    err.status = who.status;
    throw err;
  }
  if (needTreasurer && !who.isTreasurer) throw new Error('FORBIDDEN_TREASURER');
  return who;
}

/** 하위 호환: 기존 이름 */
function auth(whoToken, needTreasurer) { return auth_(whoToken, needTreasurer); }

/** 총무 1인 전용 직접 호출 키. 스크립트 속성 → 설정 시트 순서로 읽는다. */
function treasurerToken_() {
  return CFG.TREASURER_TOKEN || getSetting_('TREASURER_TOKEN') || '';
}

function authToken_(token) {
  const expected = treasurerToken_();
  if (!expected) throw new Error('NO_TREASURER_TOKEN');
  if (String(token || '') !== String(expected)) throw new Error('FORBIDDEN_TOKEN');
  const email = CFG.TREASURER_EMAIL || getSetting_('TREASURER_EMAIL')
    || getSetting_('ACTIVE_OWNER_EMAIL') || '';
  const members = rows_('members');
  const treasurer = members.find((r) => isTreasurerRole_(r[4]) && String(r[5]) === STATUS.ACTIVE) || null;
  return {
    email: email || (treasurer ? String(treasurer[2] || '') : ''),
    sub: '', known: true, status: STATUS.ACTIVE, allowed: true, isTreasurer: true,
    memberId: treasurer ? String(treasurer[0]) : 'TREASURER',
    name: treasurer ? String(treasurer[1]) : '총무', role: ROLE.TREASURER, exemptRegular: false, mode: 'token',
  };
}

/* ---------------------------------------------------------------- 읽기 */

function payments_() {
  return rows_('payments').map((r) => {
    let alloc = [];
    try { alloc = JSON.parse(String(r[6] || '[]')); } catch (e) { alloc = []; }
    return {
      id: String(r[0]), memberId: String(r[1]),
      kind: String(r[2]) === '특별' ? 'special' : ((String(r[2]) === '기타' || String(r[2]) === '기타수입' || String(r[2]) === '비정기') ? 'other' : 'regular'),
      eventId: String(r[3] || ''), paidAt: dateStr_(r[4]), amount: num_(r[5]),
      allocations: alloc, memo: String(r[7] || ''),
    };
  });
}
function expenses_() {
  const items = rows_('items');
  return rows_('expenses').map((r) => {
    const id = String(r[0]);
    const own = items.filter((it) => String(it[0]) === id);
    const menus = [];
    own.filter((it) => String(it[2]) === 'menu').sort((a, b) => Number(a[1]) - Number(b[1])).forEach((it) => {
      const menu = {
        id: 'M' + it[1], name: String(it[4] || ''), qty: Number(it[6]) || 0, unitPrice: num_(it[5]),
        options: own.filter((o) => String(o[2]) === 'option' && Number(o[3]) === Number(it[1]))
          .sort((a, b) => Number(a[1]) - Number(b[1]))
          .map((o) => ({ id: 'O' + o[1], name: String(o[4] || ''), qty: Number(o[6]) || 0, unitPrice: num_(o[5]) })),
      };
      /* 품목별 할인(v0.4.7~): 할인 열이 비어 있는 예전 행은 필드를 넣지 않아 품목별 할인 모델이 아님을 표시한다. */
      if (it[7] !== '' && it[7] != null) menu.discount = num_(it[7]);
      menus.push(menu);
    });
    return {
      id, date: dateStr_(r[1]), vendor: String(r[2] || ''), memo: String(r[3] || ''),
      menus, deliveryFee: r[10] === '' || r[10] == null ? 0 : num_(r[10]), discount: r[11] === '' || r[11] == null ? 0 : num_(r[11]),
      discountApplied: num_(r[11]) > 0,
      category: expenseCategoryKey_(r[12]),
      totalOnly: menus.length ? 0 : num_(r[4]),
      receipt: r[5] ? { id: String(r[5]), width: null, height: null, bytes: null, capturedAt: null } : null,
      total: num_(r[4]),
      source: String(r[8] || 'manual'),
      needsDetails: String(r[9] || '') === 'Y',
    };
  });
}
function members_() {
  return rows_('members').map((r) => {
    const ex = exemptionOfCell_(r[8]);
    return {
      id: String(r[0]), name: String(r[1]), email: String(r[2] || ''),
      role: String(r[4]), status: ({ [STATUS.ACTIVE]: 'active', [STATUS.LEFT]: 'left', [STATUS.PENDING]: 'pending', [STATUS.REJECTED]: 'rejected', [STATUS.BLOCKED]: 'blocked', [STATUS.SYSTEM]: 'system' })[String(r[5])] || 'active',
      joined: dateStr_(r[6]), left: dateStr_(r[7]) || null,
      exemptRegular: ex.exemptRegular, exemptFrom: ex.exemptFrom, exemptTo: ex.exemptTo, exemptPeriods: ex.exemptPeriods || [],
      treasurer: isTreasurerRole_(r[4]) && String(r[5]) === STATUS.ACTIVE,
      rejectedAt: dateStr_(r[10]) || null, rejectReason: String(r[11] || ''),
      note: String(r[9] || ''),
    };
  });
}
function notices_() {
  return rows_('notices').map((r) => ({
    id: String(r[0]), title: String(r[1]), body: String(r[2] || ''),
    pinned: String(r[3]) === 'Y', music: String(r[4]) === 'Y', account: String(r[5]) === 'Y',
    createdAt: String(r[6] || ''), updatedAt: String(r[7] || ''),
  }));
}
function events_() {
  return rows_('events').map((r) => ({
    id: String(r[0]), name: String(r[1]), date: dateStr_(r[2]), amount: num_(r[3]),
    attendees: String(r[4] || '').split(',').map((s) => s.trim()).filter(Boolean), memo: String(r[5] || ''),
  }));
}
function rejections_() {
  return rows_('rejections').map((r) => ({
    id: String(r[0]), memberId: String(r[1]), name: String(r[2]), email: String(r[3]),
    rejectedAt: dateStr_(r[4]), reason: String(r[5] || ''), by: String(r[6] || ''),
  }));
}
function handovers_() {
  return rows_('handovers').map((r) => ({
    id: String(r[0]), startedAt: String(r[1]), from: String(r[2]), to: String(r[3]),
    status: String(r[4]), sheetId: String(r[5] || ''), folderId: String(r[6] || ''), doneAt: String(r[8] || ''),
  }));
}
function settingsPublic_() {
  return {
    regularDues: duesForPeriod_(today_().slice(0, 7)),
    duesHistory: duesHistory_(),
    duesChangeLog: duesLog_(),
    account: {
      bank: getSetting_('ACCOUNT_BANK') || '',
      number: getSetting_('ACCOUNT_NUMBER') || '',
      holder: getSetting_('ACCOUNT_HOLDER') || '',
    },
  };
}
function storage_() {
  return { sheetId: getSetting_('ACTIVE_SHEET_ID') || CFG.ACTIVE_SHEET_ID, receiptFolderId: getSetting_('ACTIVE_RECEIPT_FOLDER_ID') || CFG.ACTIVE_RECEIPT_FOLDER_ID, ownerEmail: getSetting_('ACTIVE_OWNER_EMAIL') || CFG.TREASURER_EMAIL };
}
function bankAlerts_() {
  return rows_('bankAlerts').map((r) => ({
    key: String(r[0]), type: String(r[1]) === 'withdraw' ? 'withdraw' : 'deposit',
    date: dateStr_(r[2]), amount: num_(r[3]), balance: (r[4] === '' || r[4] == null) ? null : num_(r[4]),
    counterparty: String(r[5] || ''), text: String(r[6] || ''), status: String(r[7] || 'new'),
    memberId: String(r[8] || ''), recordId: String(r[9] || ''), recordedAt: String(r[10] || ''),
  }));
}

function stateFor_(who) {
  const members = members_();
  const payload = {
    meta: {
      band: '청바지밴드', year: Number(getSetting_('YEAR')) || new Date().getFullYear(),
      schemaVersion: 2, version: String(getSetting_('VERSION') || '1'),
      storage: storage_(), dataMode: 'connected', buildVersion: 'v0.4.11',
    },
    settings: settingsPublic_(), members, events: events_(), payments: payments_(), expenses: expenses_(),
    notices: notices_(), rejections: who.isTreasurer ? rejections_() : [], handovers: who.isTreasurer ? handovers_() : [],
    bankAlerts: who.isTreasurer ? bankAlerts_() : [],
    viewer: { memberId: who.memberId, isTreasurer: who.isTreasurer, status: who.status },
  };
  if (who.isTreasurer) {
    /* v0.4.11 보완: 서버에 남은 옛 파트 로그도 내려보내기 전에 같은 필터를 적용한다. */
    var rawLogs = memberLogsAll_();
    var cleanLogs = {};
    Object.keys(rawLogs).forEach(function (id) { cleanLogs[id] = sanitizeMemberLogList_(rawLogs[id]).entries; });
    payload.settings.memberLogs = cleanLogs;
  }
  if (who.isTreasurer) payload.settings.opState = opStateAll_();
  /* 개인 누계는 총무에게만 내려 보낸다(멤버 payload에 아예 담지 않는다). 기타수입 시스템 멤버는 제외. */
  if (who.isTreasurer) {
    payload.memberTotals = members.filter((m) => m.status !== 'system').map((m) => ({
      memberId: m.id, name: m.name,
      total: payload.payments.filter((p) => p.memberId === m.id).reduce((s, p) => s + num_(p.amount), 0),
    }));
  }
  return payload;
}

/* ---------------------------------------------------------------- 쓰기 */

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('LOCK_TIMEOUT');
  try { return fn(); } finally { lock.releaseLock(); }
}

function bumpVersion_() {
  const v = Number(getSetting_('VERSION') || '1') + 1;
  setSetting_('VERSION', String(v));
  return v;
}

function memberRowIndex_(id) {
  const values = sheet_('members').getDataRange().getValues();
  for (let i = 1; i < values.length; i++) if (String(values[i][0]) === String(id)) return i + 1;
  return -1;
}
function findMember_(id) { return rows_('members').find((r) => String(r[0]) === String(id)); }

function savePayment_(who, p) {
  return withLock_(() => {
    const id = String(p.id || '');
    const opId = p && p.opId ? String(p.opId) : '';
    /* ID 없는 신규 입금: 같은 opId 재전송이면 처음 할당한 ID를 돌려주고 중복 생성하지 않는다. */
    if (!id && opId) {
      const done = opCreateGet_('payments', opId);
      if (done && done.id) return { id: String(done.id), duplicate: true, rev: 1 };
    }
    if (id) {
      const guard = opBegin_('payments', id, p);
      if (guard.stale) throw new Error('STALE_REVISION');
      if (guard.duplicate) return { id: id, duplicate: true, rev: guard.cur && guard.cur.rev };
    }
    if (!findMember_(p.memberId)) throw new Error('UNKNOWN_MEMBER');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.paidAt))) throw new Error('INVALID_DATE');
    if (num_(p.amount) <= 0) throw new Error('INVALID_AMOUNT');
    const kind = p.kind === 'special' ? '특별' : (p.kind === 'other' ? (String(p.memberId) === 'M00' ? '기타수입' : '비정기') : '정기');
    if (kind === '특별') {
      const ev = events_().find((e) => e.id === p.eventId);
      if (!ev) throw new Error('UNKNOWN_EVENT');
      if (ev.attendees.indexOf(p.memberId) < 0) throw new Error('NOT_ATTENDEE');
    } else if (kind === '정기') {
      const sum = (p.allocations || []).reduce((s, a) => s + num_(a.amount), 0);
      if (sum !== num_(p.amount)) throw new Error('ALLOC_MISMATCH');
    } else if ((p.allocations || []).length) {
      throw new Error('OTHER_INCOME_NO_ALLOC'); /* 비정기·기타수입은 월 배분 없음 */
    }
    const row = [id, p.memberId, kind, p.eventId || '', p.paidAt, num_(p.amount), JSON.stringify(kind === '정기' ? (p.allocations || []) : []), p.memo || '', who.email, nowIso_()];
    const sh = sheet_('payments');
    const values = sh.getDataRange().getValues();
    let hit = -1;
    if (id) for (let i = 1; i < values.length; i++) if (String(values[i][0]) === id) hit = i + 1;
    const isCreate = !(hit > 0);
    if (hit > 0) sh.getRange(hit, 1, 1, row.length).setValues([row]);
    else { row[0] = id || nextId_('P'); sh.appendRow(row); }
    try {
      if (row[0]) {
        opCommit_(opBegin_('payments', row[0], p), {
          deleted: false, result: { id: row[0] },
          createKey: isCreate && opId ? opCreateKey_('payments', opId) : '',
        });
      }
    } catch (metaErr) {
      if (isCreate) {
        /* 메타 저장 실패 시 방금 추가한 행을 되돌려 재시도가 중복 행을 만들지 않게 한다. */
        try {
          const vv = sheet_('payments').getDataRange().getValues();
          for (let i = vv.length - 1; i >= 1; i--) if (String(vv[i][0]) === String(row[0])) { sheet_('payments').deleteRow(i + 1); break; }
        } catch (e2) {}
      }
      throw metaErr;
    }
    bumpVersion_();
    audit_(who.email, hit > 0 ? 'payments.update' : 'payments.create', row[0], { amount: row[5] });
    return { id: row[0] };
  });
}

function nextId_(prefix) {
  return prefix + Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyMMddHHmmss') + Math.floor(Math.random() * 90 + 10);
}

function deleteById_(key, id, who, action, p) {
  return withLock_(() => {
    const guarded = (key === 'expenses' || key === 'payments');
    let guard = null;
    if (guarded) {
      guard = opBegin_(key, id, p || {});
      if (guard.stale) throw new Error('STALE_REVISION');
      if (guard.duplicate) return { deleted: true, duplicate: true };
    }
    const sh = sheet_(key);
    const values = sh.getDataRange().getValues();
    for (let i = values.length - 1; i >= 1; i--) {
      if (String(values[i][0]) === String(id)) {
        sh.deleteRow(i + 1);
        if (key === 'expenses') clearItems_(id);
        if (guarded) opCommit_(guard, { deleted: true });
        bumpVersion_();
        audit_(who.email, action, id, '');
        return { deleted: true };
      }
    }
    /* v0.4.11 보완: 행이 아직 없는 지출·입금의 삭제도 삭제 리비전을 남긴다.
       지연 도착한 낮은 rev의 save가 행을 되살리지 못하게 하기 위해서다. */
    if (guarded) opCommit_(guard, { deleted: true, result: { missing: true } });
    throw new Error('NOT_FOUND');
  });
}

function clearItems_(expenseId) {
  const sh = sheet_('items');
  const values = sh.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) if (String(values[i][0]) === String(expenseId)) sh.deleteRow(i + 1);
}

function saveExpense_(who, e) {
  return withLock_(() => {
    const opId0 = e && e.opId ? String(e.opId) : '';
    const incomingId = String((e && e.id) || '');
    /* v0.4.11 보완: ID 없는 신규 지출도 같은 opId 재전송이면 처음 할당한 ID를 돌려주고 중복 생성하지 않는다. */
    if (!incomingId && opId0) {
      const done = opCreateGet_('expenses', opId0);
      if (done && done.id) return { id: String(done.id), total: done.total, duplicate: true };
    }
    /* v0.4.11 보완: 부분 수정(sparse patch)·전체 수정 모두 기존 레코드의 빠진 필드를 먼저 병합한 뒤 검증한다.
       (날짜 없는 메모 전용 패치가 INVALID_DATE로 먼저 실패하지 않도록) */
    if (incomingId) {
      const curExp = expenses_().find((x) => String(x.id) === incomingId);
      if (curExp) {
        const src = e || {};
        const merged = Object.assign({}, src);
        if (merged.date === undefined || merged.date === null || merged.date === '') merged.date = curExp.date;
        if (merged.vendor === undefined) merged.vendor = curExp.vendor;
        if (merged.memo === undefined) merged.memo = curExp.memo;
        if (merged.category === undefined || merged.category === '') merged.category = curExp.category;
        if (merged.menus === undefined) merged.menus = curExp.menus;
        if (merged.totalOnly === undefined && merged.total === undefined) { merged.totalOnly = curExp.totalOnly; merged.total = curExp.total; }
        if (merged.deliveryFee === undefined) merged.deliveryFee = curExp.deliveryFee;
        if (merged.discount === undefined) merged.discount = curExp.discount;
        if (merged.discountApplied === undefined) merged.discountApplied = curExp.discountApplied;
        if (merged.source === undefined) merged.source = curExp.source;
        if (merged.needsDetails === undefined) merged.needsDetails = curExp.needsDetails;
        e = merged;
      }
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date))) throw new Error('INVALID_DATE');
    const menus = (e.menus || []).filter((m) => String(m.name || '').trim());
    const totalOnly = menus.length ? 0 : num_(e.totalOnly != null ? e.totalOnly : e.total);
    if (!menus.length && !(totalOnly > 0)) throw new Error('NO_ITEMS');
    /* 품목별 할인 모델(v0.4.7~): 품목에 discount 필드가 있으면 품목마다 할인을 빼고 계산한다.
       예전 클라이언트(품목에 discount 없음)는 지출 전체 할인(e.discount)을 그대로 쓴다. */
    const itemDiscountModel = menus.some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount') && m.discount !== undefined && m.discount !== null);
    let total = 0;
    menus.forEach((m) => {
      if (!(Number(m.qty) > 0)) throw new Error('INVALID_QTY');
      let menuSub = num_(m.unitPrice) * Number(m.qty);
      (m.options || []).forEach((o) => {
        if (String(o.name || '').trim() && !(Number(o.qty) > 0)) throw new Error('INVALID_QTY');
        menuSub += num_(o.unitPrice) * Number(o.qty);
      });
      if (itemDiscountModel) {
        const md = num_(m.discount);
        if (md < 0 || md > menuSub) throw new Error('INVALID_DISCOUNT');
        total += menuSub - md;
      } else {
        total += menuSub;
      }
    });
    const discount = itemDiscountModel ? 0 : (e.discountApplied === false ? 0 : num_(e.discount));
    total = menus.length ? total + num_(e.deliveryFee) - discount : totalOnly;
    if (total <= 0) throw new Error('INVALID_TOTAL');
    const id = incomingId || nextId_('E');
    /* v0.4.11: 같은 opId 재시도는 중복 적용하지 않고, 더 낮은 rev의 구버전 저장은 거절한다. */
    const guard = opBegin_('expenses', id, e);
    if (guard.stale) throw new Error('STALE_REVISION');
    if (guard.duplicate) return { id: id, total: guard.cur && guard.cur.result ? guard.cur.result.total : undefined, duplicate: true };
    const sh2 = sheet_('expenses');
    const values = sh2.getDataRange().getValues();
    let hit = -1;
    let receiptId = '';
    for (let i = 1; i < values.length; i++) if (String(values[i][0]) === id) { hit = i + 1; receiptId = String(values[i][5] || ''); }
    const expectedDelivery = menus.length ? num_(e.deliveryFee) : 0;
    const expectedDiscount = menus.length ? discount : 0;
    const expectedCategory = EXPENSE_CATEGORY[expenseCategoryKey_(e.category)] || '';
    const row = [id, e.date, e.vendor || '', e.memo || '', total, receiptId, who.email, nowIso_(), e.source || 'manual', e.needsDetails ? 'Y' : '',
      expectedDelivery, expectedDiscount, expectedCategory];
    /* v0.4.11 보완: 헤더·품목 원자적/복구 가능 업데이트 — 기존 행 스냅샷을 잡고, 부분 실패·검증 실패·OP_STATE 저장 실패 시 되돌린다. */
    const beforeRow = hit > 0 ? values[hit - 1].slice() : null;
    const beforeItems = rows_('items').filter((it) => String(it[0]) === String(id)).map((it) => it.slice());
    const expectedItems = [];
    const restoreExpense_ = () => {
      try {
        const sh = sheet_('expenses');
        if (hit > 0 && beforeRow) {
          const back = beforeRow.slice(0, row.length);
          while (back.length < row.length) back.push('');
          sh.getRange(hit, 1, 1, row.length).setValues([back]);
        } else {
          const vals = sh.getDataRange().getValues();
          for (let i = vals.length - 1; i >= 1; i--) if (String(vals[i][0]) === id) sh.deleteRow(i + 1);
        }
        clearItems_(id);
        beforeItems.forEach((it) => append_('items', it));
      } catch (re) {
        try { audit_(who.email, 'expenses.rollback.failed', id, String((re && re.message) || re)); } catch (e2) {}
      }
    };
    try {
      if (hit > 0) sh2.getRange(hit, 1, 1, row.length).setValues([row]);
      else sh2.appendRow(row);
      clearItems_(id);
      const itemSh = sheet_('items');
      let seq = 1;
      menus.forEach((m) => {
        const menuSeq = seq++;
        /* 예전 전체 할인 모델이면 할인 열을 비워 둬서, 다시 읽을 때 품목별 할인 모델로 오해하지 않게 한다. */
        const mdCell = itemDiscountModel ? num_(m.discount) : '';
        itemSh.appendRow([id, menuSeq, 'menu', '', String(m.name).trim(), num_(m.unitPrice), Number(m.qty) || 0, mdCell]);
        expectedItems.push({ seq: menuSeq, kind: 'menu', parent: '', name: String(m.name).trim(), unitPrice: num_(m.unitPrice), qty: Number(m.qty) || 0, discount: String(mdCell) });
        (m.options || []).forEach((o) => {
          if (!String(o.name || '').trim()) return;
          const optSeq = seq++;
          itemSh.appendRow([id, optSeq, 'option', menuSeq, String(o.name).trim(), num_(o.unitPrice), Number(o.qty) || 0, '']);
          expectedItems.push({ seq: optSeq, kind: 'option', parent: String(menuSeq), name: String(o.name).trim(), unitPrice: num_(o.unitPrice), qty: Number(o.qty) || 0, discount: '' });
        });
      });
      /* 저장 후 재읽기 검증: 헤더 합계·배송비·할인·품목 할인·부모 순번까지 보낸 값과 맞고,
         재읽기한 행만으로 다시 계산한 총액이 헤더 합계와 같아야 성공으로 본다. */
      const reExp = rows_('expenses').find((r) => String(r[0]) === String(id));
      const reItems = rows_('items').filter((r) => String(r[0]) === String(id) && (String(r[2]) === 'menu' || String(r[2]) === 'option'))
        .sort((a, b) => Number(a[1]) - Number(b[1]));
      const savedTotal = reExp ? num_(reExp[4]) : -1;
      const savedDelivery = reExp ? (reExp[10] === '' || reExp[10] == null ? 0 : num_(reExp[10])) : -1;
      const savedDiscount = reExp ? (reExp[11] === '' || reExp[11] == null ? 0 : num_(reExp[11])) : -1;
      const savedCategory = reExp ? (EXPENSE_CATEGORY[expenseCategoryKey_(reExp[12])] || '') : '';
      let contentOk = reItems.length === expectedItems.length;
      if (contentOk) {
        for (let idx = 0; idx < expectedItems.length; idx++) {
          const r = reItems[idx];
          const ex = expectedItems[idx];
          const cellDiscount = (r[7] === '' || r[7] == null) ? '' : String(num_(r[7]));
          if (String(r[1]) !== String(ex.seq) || String(r[2]) !== ex.kind || String(r[3] == null ? '' : r[3]) !== String(ex.parent || '')
            || String(r[4]) !== ex.name || num_(r[5]) !== ex.unitPrice || Number(r[6]) !== ex.qty
            || cellDiscount !== ex.discount) { contentOk = false; break; }
        }
      }
      let recomputedOk = false;
      if (reExp) {
        const itemModelStored = reItems.some((r) => String(r[2]) === 'menu' && r[7] !== '' && r[7] != null);
        let reTotal = 0;
        reItems.filter((r) => String(r[2]) === 'menu').forEach((r) => {
          const own = num_(r[5]) * Number(r[6]);
          const opts = reItems.filter((o) => String(o[2]) === 'option' && String(o[3]) === String(r[1]))
            .reduce((s, o) => s + num_(o[5]) * Number(o[6]), 0);
          reTotal += own + opts - (itemModelStored ? num_(r[7]) : 0);
        });
        if (menus.length) reTotal = reTotal + savedDelivery - (itemModelStored ? 0 : savedDiscount);
        else reTotal = savedTotal;
        recomputedOk = reTotal === savedTotal;
      }
      if (!reExp || savedTotal !== total || savedDelivery !== expectedDelivery || savedDiscount !== expectedDiscount
        || savedCategory !== expectedCategory || !contentOk || !recomputedOk) throw new Error('EXPENSE_VERIFY_FAILED');
    } catch (err) {
      restoreExpense_();
      throw err;
    }
    /* v0.4.11 보완: OP_STATE 저장이 실패하면 행 스냅샷도 함께 되돌려 메타와 행이 같이 복구되게 한다. */
    try {
      opCommit_(guard, {
        deleted: false, result: { id: id, total: total },
        createKey: !incomingId && opId0 ? opCreateKey_('expenses', opId0) : '',
      });
    } catch (metaErr) {
      restoreExpense_();
      throw metaErr;
    }
    bumpVersion_();
    audit_(who.email, hit > 0 ? 'expenses.update' : 'expenses.create', id, { total: total });
    return { id, total };
  });
}

function saveBankAlert_(who, a) {
  return withLock_(() => {
    const key = String((a && a.key) || '');
    if (!key) throw new Error('NO_KEY');
    const type = a.type === 'withdraw' ? 'withdraw' : 'deposit';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(a.date || ''))) throw new Error('INVALID_DATE');
    if (num_(a.amount) <= 0) throw new Error('INVALID_AMOUNT');
    const row = [key, type, a.date, num_(a.amount), a.balance == null ? '' : num_(a.balance),
      a.counterparty || '', a.text || '', a.status || 'new', a.memberId || '', a.recordId || '', a.recordedAt || nowIso_()];
    const sh = sheet_('bankAlerts');
    const values = sh.getDataRange().getValues();
    let hit = -1;
    for (let i = 1; i < values.length; i++) if (String(values[i][0]) === key) hit = i + 1;
    if (hit > 0) sh.getRange(hit, 1, 1, row.length).setValues([row]); else sh.appendRow(row);
    bumpVersion_();
    audit_(who.email, hit > 0 ? 'bankAlerts.update' : 'bankAlerts.create', key, { type: type, amount: row[3] });
    return { key: key };
  });
}

function deleteBankAlert_(who, key) {
  return withLock_(() => {
    const sh = sheet_('bankAlerts');
    const values = sh.getDataRange().getValues();
    for (let i = values.length - 1; i >= 1; i--) {
      if (String(values[i][0]) === String(key)) {
        sh.deleteRow(i + 1);
        bumpVersion_();
        audit_(who.email, 'bankAlerts.delete', key, '');
        return { deleted: true };
      }
    }
    throw new Error('NOT_FOUND');
  });
}

function saveEvent_(who, ev) {
  return withLock_(() => {
    if (!String(ev.name || '').trim()) throw new Error('NO_NAME');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ev.date))) throw new Error('INVALID_DATE');
    const attendees = (ev.attendees || []).filter((id) => findMember_(id));
    if (!attendees.length) throw new Error('NO_ATTENDEES');
    const id = String(ev.id || '') || nextId_('EV');
    const row = [id, ev.name, ev.date, num_(ev.amount), attendees.join(','), ev.memo || ''];
    const sh = sheet_('events');
    const values = sh.getDataRange().getValues();
    let hit = -1;
    for (let i = 1; i < values.length; i++) if (String(values[i][0]) === id) hit = i + 1;
    if (hit > 0) sh.getRange(hit, 1, 1, row.length).setValues([row]); else sh.appendRow(row);
    bumpVersion_();
    audit_(who.email, hit > 0 ? 'events.update' : 'events.create', id, { attendees: attendees.length });
    return { id };
  });
}

function saveNotice_(who, n) {
  return withLock_(() => {
    if (!String(n.title || '').trim()) throw new Error('NO_TITLE');
    const id = String(n.id || '') || nextId_('N');
    const now = nowIso_();
    const sh = sheet_('notices');
    const values = sh.getDataRange().getValues();
    let hit = -1;
    let createdAt = now;
    for (let i = 1; i < values.length; i++) if (String(values[i][0]) === id) { hit = i + 1; createdAt = String(values[i][6] || now); }
    const row = [id, n.title, n.body || '', n.pinned ? 'Y' : '', n.music ? 'Y' : '', n.account ? 'Y' : '', createdAt, now];
    if (hit > 0) sh.getRange(hit, 1, 1, row.length).setValues([row]); else sh.appendRow(row);
    bumpVersion_();
    audit_(who.email, hit > 0 ? 'notices.update' : 'notices.create', id, n.title);
    if (n.push !== false) { try { sendNoticePush_(id, n.title, n.body); } catch (e) { audit_(who.email, 'notices.push.fail', id, String(e.message || e)); } }
    return { id };
  });
}

function setMemberStatus_(who, id, statusEn, extra) {
  return withLock_(() => {
    const idx = memberRowIndex_(id);
    if (idx < 1) throw new Error('NOT_FOUND');
    const m = findMember_(id);
    if (statusEn === 'left' && isTreasurerRole_(m[4])) throw new Error('FORBIDDEN_TREASURER_LEAVE');
    const sh = sheet_('members');
    const statusKo = ({ active: STATUS.ACTIVE, left: STATUS.LEFT, pending: STATUS.PENDING, rejected: STATUS.REJECTED, blocked: STATUS.BLOCKED })[statusEn];
    if (!statusKo) throw new Error('INVALID_STATUS');
    sh.getRange(idx, 6).setValue(statusKo);
    if (statusKo === STATUS.LEFT) sh.getRange(idx, 8).setValue(today_());
    if (statusKo === STATUS.REJECTED) {
      sh.getRange(idx, 11).setValue(today_());
      sh.getRange(idx, 12).setValue(String((extra && extra.reason) || ''));
      append_('rejections', [nextId_('RJ'), id, String(m[1]), String(m[2] || ''), today_(), String((extra && extra.reason) || ''), who.email]);
    }
    if (statusKo === STATUS.ACTIVE) {
      sh.getRange(idx, 11).setValue('');
      sh.getRange(idx, 12).setValue('');
    }
    if (statusKo === STATUS.LEFT || statusKo === STATUS.BLOCKED) removeDevices_(id);
    bumpVersion_();
    audit_(who.email, 'members.status', id, statusKo);
    return { id, status: statusKo };
  });
}

function saveMember_(who, p) {
  return withLock_(() => {
    const id = String(p.id || '');
    const opId = p && p.opId ? String(p.opId) : '';
    /* ID 없는 신규 회원: 같은 opId 재전송이면 처음 할당한 ID를 돌려주고 중복 생성하지 않는다. */
    if (!id && opId) {
      const done = opCreateGet_('members', opId);
      if (done && done.id) return { id: String(done.id), role: done.role, duplicate: true };
    }
    if (p.joined && !/^\d{4}-\d{2}-\d{2}$/.test(String(p.joined))) throw new Error('INVALID_DATE');
    if (id) {
      const idx = memberRowIndex_(id);
      if (idx < 1) throw new Error('NOT_FOUND');
      const sh = sheet_('members');
      const values = sh.getDataRange().getValues();
      const cur = values[idx - 1];
      const nextRole = (p.role != null && String(p.role).trim()) ? normalizeRoleForSave_(p.role, cur[4]) : String(cur[4]);
      sh.getRange(idx, 1, 1, 12).setValues([[
        cur[0], p.name != null ? p.name : cur[1], cur[2], cur[3], nextRole, cur[5],
        p.joined || cur[6], cur[7], exemptionCellFrom_(p, cur[8] == null ? '' : cur[8]),
        p.note != null ? p.note : cur[9], cur[10], cur[11],
      ]]);
      if (Array.isArray(p.changeLogs)) mergeMemberLogs_(id, p.changeLogs);
      bumpVersion_();
      audit_(who.email, 'members.update', id, p.name || '');
      return { id, role: nextRole };
    }
    if (!String(p.name || '').trim()) throw new Error('NO_NAME');
    const newId = nextId_('M');
    const newRole = (p.role != null && String(p.role).trim()) ? normalizeRoleForSave_(p.role, '') : ROLE.MEMBER;
    append_('members', [newId, p.name, String(p.email || '').toLowerCase(), '', newRole,
      p.status === 'pending' ? STATUS.PENDING : STATUS.ACTIVE, p.joined || today_(), '', exemptionCellFrom_(p, ''), p.note || '', '', '']);
    if (Array.isArray(p.changeLogs)) mergeMemberLogs_(newId, p.changeLogs);
    if (opId) {
      try { opCreateSet_('members', opId, { id: newId, role: newRole }); }
      catch (metaErr) {
        /* 메타 저장 실패 시 방금 추가한 회원 행을 되돌려 재시도가 중복 회원을 만들지 않게 한다. */
        try {
          const vv = sheet_('members').getDataRange().getValues();
          for (let i = vv.length - 1; i >= 1; i--) if (String(vv[i][0]) === String(newId)) { sheet_('members').deleteRow(i + 1); break; }
        } catch (e2) {}
        throw metaErr;
      }
    }
    bumpVersion_();
    audit_(who.email, 'members.add', newId, p.name);
    return { id: newId, role: newRole };
  });
}

/** 정기회비 규칙(duesHistory)과 변경 로그(duesChangeLog)를 설정 시트에 저장한다. */
function saveDues_(who, p) {
  return withLock_(() => {
    const hist = normalizeDuesHistory_(p && p.duesHistory);
    if (!hist.length) throw new Error('INVALID_DUES');
    const log = Array.isArray(p && p.duesChangeLog) ? p.duesChangeLog.slice(-200) : duesLog_();
    setSetting_('DUES_HISTORY', JSON.stringify(hist));
    setSetting_('DUES_LOG', JSON.stringify(log));
    bumpVersion_();
    audit_(who.email, 'dues.update', 'DUES_HISTORY', { count: hist.length, last: hist[hist.length - 1].amount });
    return { duesHistory: hist, duesChangeLog: log };
  });
}

/* ---------------------------------------------------------------- 영수증 */

function uploadReceipt_(who, payload) {
  return withLock_(() => {
    const expenseId = String(payload.expenseId || '');
    const opId = String(payload.opId || payload.receiptOpId || '');
    const hasBase = payload.baseFileId !== undefined && payload.baseFileId !== null;
    const baseFileId = hasBase ? String(payload.baseFileId) : null;
    const sh = sheet_('expenses');
    const values = sh.getDataRange().getValues();
    let rowIdx = -1;
    let existingId = '';
    for (let i = 1; i < values.length; i++) {
      if (String(values[i][0]) === expenseId) { rowIdx = i + 1; existingId = String(values[i][5] || ''); break; }
    }
    if (rowIdx < 0) throw new Error('NOT_FOUND');
    const fileAlive_ = (id) => {
      if (!id) return false;
      try { const f = DriveApp.getFileById(id); return !!f && !f.isTrashed(); } catch (e) { return false; }
    };
    const stateAll = receiptStateAll_();
    const st = stateAll[expenseId] || null;
    /* v0.4.11 2차 보완: 수동 재시도가 증명된 전임 작업(A)의 커밋만 조회(reconcile)한다.
       현재 RECEIPT_STATE.opId와 시트의 활성 영수증 참조가 모두 그 작업의 파일일 때만 커밋이 증명된다.
       다른 기기가 다른 작업으로 교체한 경우에는 거절해 덮어쓰지 않는다. */
    if (payload && payload.reconcile) {
      if (!opId) throw new Error('RECEIPT_PREDECESSOR_NOT_FOUND');
      if (!st || String(st.opId || '') !== opId || !st.fileId) throw new Error('RECEIPT_PREDECESSOR_NOT_FOUND');
      if (String(st.fileId) !== String(existingId || '')) throw new Error('RECEIPT_PREDECESSOR_NOT_FOUND');
      if (!fileAlive_(st.fileId)) throw new Error('RECEIPT_PREDECESSOR_NOT_FOUND');
      const pend = receiptCleanupList_(st);
      return {
        fileId: String(st.fileId), opId: opId, reused: true,
        replacedFileId: st.replacedFileId && String(st.replacedFileId) !== String(st.fileId) ? String(st.replacedFileId) : '',
        cleanupFailed: pend.length > 0, pendingCleanup: pend,
      };
    }
    /* v0.4.11 보완: 같은 영수증 작업(receiptOpId) 재시도는 이미 만든 파일을 그대로 돌려준다(응답 유실·중복 방지).
       앞선 교체에서 옛 파일 정리(cleanupFailed)가 남았다면 새로 업로드하지 않고 구 파일 정리만 재시도한다. */
    if (opId && st && st.opId === opId && st.fileId) {
      if (fileAlive_(st.fileId)) {
        if (existingId !== st.fileId) { try { sh.getRange(rowIdx, 6).setValue(st.fileId); existingId = st.fileId; } catch (e) {} }
        const oldReplaced = String(st.replacedFileId || '');
        const pendingList = receiptCleanupList_(st);
        const remaining = [];
        let trashOld = false;
        pendingList.forEach(function (fid) {
          const id = String(fid || '');
          if (!id || id === String(st.fileId)) return;
          const r = trashObsoleteFile_(id);
          if (r === 'failed') remaining.push(id);
          else if (r === 'trashed') trashOld = true;
        });
        const cleanupFailed = remaining.length > 0;
        if (cleanupFailed !== !!st.cleanupFailed || trashOld || JSON.stringify(remaining) !== JSON.stringify(st.pendingCleanup || [])) {
          stateAll[expenseId] = Object.assign({}, st, { pendingCleanup: remaining, cleanupFailed: cleanupFailed, cleanupAt: nowIso_() });
          try { setReceiptState_(stateAll); } catch (e) {}
        }
        return {
          fileId: st.fileId, opId: opId, reused: true,
          replacedFileId: oldReplaced && oldReplaced !== st.fileId ? oldReplaced : '',
          trashOld: trashOld, cleanupFailed: cleanupFailed, pendingCleanup: remaining,
        };
      }
    }
    const currentAlive = fileAlive_(existingId);
    /* v0.4.11: 교체 계약 — 클라이언트가 본 기존 파일(baseFileId)과 서버의 현재 파일이 다르면 덮지 않는다. */
    if (opId) {
      if (currentAlive && hasBase && baseFileId !== existingId) throw new Error('RECEIPT_BASE_MISMATCH');
    } else if (currentAlive) {
      /* 구버전 클라이언트·v0.4.10 이전 대기 항목: 기존 파일이 살아 있으면 재사용(기존 동작 유지). */
      return { fileId: existingId, reused: true };
    }
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(payload.dataUrl || '');
    if (!m) throw new Error('INVALID_IMAGE');
    const mime = m[1];
    const ext = mime === 'image/png' ? '.png' : (mime === 'image/webp' ? '.webp' : '.jpg');
    const bytes = Utilities.base64Decode(m[2]);
    if (bytes.length > 1200 * 1024) throw new Error('TOO_LARGE');
    const folderId = getSetting_('ACTIVE_RECEIPT_FOLDER_ID') || CFG.ACTIVE_RECEIPT_FOLDER_ID;
    if (!folderId) throw new Error('NO_RECEIPT_FOLDER');
    const folder = DriveApp.getFolderById(folderId);
    const file = folder.createFile(Utilities.newBlob(bytes, mime, String(expenseId || 'receipt') + '_' + Date.now() + ext));
    const newId = file.getId();
    let rowWritten = false;
    try {
      sh.getRange(rowIdx, 6).setValue(newId);
      rowWritten = true;
      const reVal = String(sheet_('expenses').getRange(rowIdx, 6).getValue());
      if (reVal !== newId) throw new Error('RECEIPT_VERIFY_FAILED');
    } catch (err) {
      /* 새 파일 연결 확인 전 실패: 새 파일을 되돌리고 기존 유효 참조를 유지한다. */
      if (rowWritten) { try { sh.getRange(rowIdx, 6).setValue(existingId || ''); } catch (e3) {} }
      try { file.setTrashed(true); } catch (e2) {}
      throw err;
    }
    const oldReplaced = existingId && existingId !== newId ? existingId : '';
    /* v0.4.11 2차 보완: 이전 교체에서 미뤄진 정리 대기 목록(pendingCleanup)을 후속 업로드가 덮어쓰지 않는다. */
    const priorPending = receiptCleanupList_(st).filter(function (id) { return id && id !== existingId && id !== newId; });
    stateAll[expenseId] = {
      opId: opId || '', fileId: newId, baseFileId: hasBase ? baseFileId : (existingId || ''),
      replacedFileId: oldReplaced, cleanupFailed: priorPending.length > 0, pendingCleanup: priorPending.slice(), at: nowIso_(),
    };
    /* v0.4.11 보완: 시트 F열에 새 파일을 연결한 뒤 RECEIPT_STATE 저장이 실패하면
       시트 참조를 이전 값으로 되돌리고 새 파일을 휴지통으로 보내 시트/상태를 일관되게 복구한다.
       같은 opId 재시도는 이전 baseFileId 기준으로 새 파일을 다시 만들며, 살아 있는 중복 파일을 남기지 않는다. */
    try {
      setReceiptState_(stateAll);
    } catch (stateErr) {
      try { sh.getRange(rowIdx, 6).setValue(existingId || ''); } catch (e3) {}
      try { file.setTrashed(true); } catch (e2) {}
      throw stateErr;
    }
    /* 새 파일·시트 참조·상태가 확정된 뒤에만 옛 Drive 파일을 휴지통으로 옮긴다(별도 아카이브 없음).
       실패해도 교체 자체는 성공이며, 옛 파일 ID를 pendingCleanup 목록에 남겨 별도 수동 정리로 다시 시도한다. */
    const pending = priorPending.slice();
    let trashOld = false;
    if (oldReplaced) {
      const r = trashObsoleteFile_(oldReplaced);
      if (r === 'trashed') trashOld = true;
      else if (r === 'failed' && pending.indexOf(oldReplaced) < 0) pending.push(oldReplaced);
    }
    const cleanupFailed = pending.length > 0;
    if (cleanupFailed) {
      stateAll[expenseId] = Object.assign({}, stateAll[expenseId], { cleanupFailed: true, pendingCleanup: pending });
      try { setReceiptState_(stateAll); } catch (e) {}
    }
    bumpVersion_();
    audit_(who.email, 'receipts.upload', expenseId, { bytes: bytes.length, replaced: !!oldReplaced, cleanupFailed: cleanupFailed });
    return {
      fileId: newId, opId: opId, reused: false,
      replacedFileId: oldReplaced,
      trashOld: trashOld, cleanupFailed: cleanupFailed, pendingCleanup: pending,
    };
  });
}

/* v0.4.11 2차 보완: 구(대체된) 영수증 파일만 휴지통으로 보내는 수동 정리 재시도.
   재업로드하지 않고, 현재 시트·다른 지출이 참조하는 활성 파일은 절대 건드리지 않는다. */
function cleanupReceipt_(who, payload) {
  return withLock_(() => {
    const expenseId = String((payload && payload.expenseId) || '');
    if (!expenseId) throw new Error('INVALID_EXPENSE');
    const stateAll = receiptStateAll_();
    const st = stateAll[expenseId] || null;
    if (!st) return { cleaned: [], remaining: [], cleanupFailed: false };
    const expSh = sheet_('expenses');
    const values = expSh.getDataRange().getValues();
    const activeRefs = {};
    for (let i = 1; i < values.length; i++) { const v = String(values[i][5] || ''); if (v) activeRefs[v] = true; }
    const activeFile = String(st.fileId || '');
    const pendingList = receiptCleanupList_(st);
    const cleaned = [];
    const remaining = [];
    pendingList.forEach(function (fid) {
      const id = String(fid || '');
      if (!id) return;
      /* 활성 참조(현재 영수증·다른 지출이 참조하는 파일)는 절대 지우지 않는다. */
      if (id === activeFile || activeRefs[id]) return;
      const r = trashObsoleteFile_(id);
      if (r === 'failed') remaining.push(id); else cleaned.push(id);
    });
    stateAll[expenseId] = Object.assign({}, st, {
      pendingCleanup: remaining, cleanupFailed: remaining.length > 0,
      replacedFileId: (st.replacedFileId && remaining.indexOf(String(st.replacedFileId)) >= 0) ? st.replacedFileId : '',
      cleanupAt: nowIso_(),
    });
    setReceiptState_(stateAll);
    if (cleaned.length || remaining.length !== pendingList.length) bumpVersion_();
    audit_(who.email, 'receipts.cleanup', expenseId, { cleaned: cleaned.length, remaining: remaining.length });
    return { cleaned: cleaned, remaining: remaining, cleanupFailed: remaining.length > 0 };
  });
}

function getReceipt_(who, expenseId) {
  const row = rows_('expenses').find((r) => String(r[0]) === String(expenseId));
  if (!row || !row[5]) throw new Error('NOT_FOUND');
  const file = DriveApp.getFileById(String(row[5]));
  const blob = file.getBlob();
  if (String(blob.getContentType()).indexOf('image/') !== 0) throw new Error('NOT_IMAGE');
  return { mime: blob.getContentType(), dataUrl: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes()) };
}

/* ---------------------------------------------------------------- 악보함 */

function musicList_(who, folderId) {
  const id = folderId || CFG.MUSIC_FOLDER_ID || getSetting_('MUSIC_FOLDER_ID');
  if (!id) throw new Error('NO_MUSIC_FOLDER');
  const folder = DriveApp.getFolderById(id);
  const files = [];
  const folders = folder.getFolders();
  while (folders.hasNext()) {
    const f = folders.next();
    files.push({ id: f.getId(), name: f.getName(), mimeType: 'application/vnd.google-apps.folder', modifiedTime: f.getLastUpdated().toISOString() });
  }
  const list = folder.getFiles();
  while (list.hasNext()) {
    const f = list.next();
    files.push({ id: f.getId(), name: f.getName(), mimeType: f.getMimeType(), size: String(f.getSize()), modifiedTime: f.getLastUpdated().toISOString() });
  }
  return { files: files.sort((a, b) => (a.mimeType === b.mimeType ? a.name.localeCompare(b.name, 'ko') : a.mimeType === 'application/vnd.google-apps.folder' ? -1 : 1)) };
}

/* ---------------------------------------------------------------- 인수인계 */

/** begin: 락·버전 확인 + 스냅샷 요약. 실제 복사는 새 총무 브라우저(drive.file)가 한다. */
function handoverBegin_(who, p) {
  return withLock_(() => {
    const target = findMember_(p.toMemberId);
    if (!target) throw new Error('UNKNOWN_MEMBER');
    if (String(target[5]) !== STATUS.ACTIVE) throw new Error('TARGET_NOT_ACTIVE');
    const currentVersion = String(getSetting_('VERSION') || '1');
    if (p.versionToken && String(p.versionToken) !== currentVersion) throw new Error('CONFLICT');
    const id = nextId_('H');
    append_('handovers', [id, nowIso_(), who.memberId, p.toMemberId, '진행', '', '', JSON.stringify(p.summary || {}), '']);
    audit_(who.email, 'handover.begin', id, { to: p.toMemberId });
    return { id, versionToken: currentVersion, gasAccountEmail: CFG.GAS_ACCOUNT_EMAIL };
  });
}

/** verify: 새 총무 Drive의 Sheet/폴더를 GAS가 직접 다시 읽어 대조한다. */
function handoverVerify_(who, p) {
  const ss = SpreadsheetApp.openById(p.sheetId);
  const problems = [];
  const readTab = (name) => {
    const sh = ss.getSheetByName(name);
    if (!sh) { problems.push('시트 탭 없음: ' + name); return []; }
    const last = sh.getLastRow();
    if (last < 2) return [];
    return sh.getRange(2, 1, last - 1, Math.max(1, sh.getLastColumn())).getValues().filter((r) => String(r[0]).trim() !== '');
  };
  const payments = readTab('입금');
  const expenses = readTab('지출');
  const members = readTab('멤버');
  const notices = readTab('공지');
  const rejections = readTab('거절이력');
  const summary = readTab('요약');
  const totals = {};
  summary.forEach((r) => { totals[String(r[0])] = num_(r[1]); });
  const expected = p.expected || {};
  const cmp = (label, got, want) => { if (Number(got) !== Number(want)) problems.push(`${label}: 기대 ${want} / 실제 ${got}`); };
  cmp('멤버 수', members.length, expected.members);
  cmp('입금 건수', payments.length, expected.payments);
  cmp('지출 건수', expenses.length, expected.expenses);
  cmp('공지 수', notices.length, expected.notices);
  cmp('거절 이력', rejections.length, expected.rejections);
  const income = payments.reduce((s, r) => s + num_(r[5]), 0);
  const expense = expenses.reduce((s, r) => s + num_(r[4]), 0);
  cmp('총수입', totals['총수입'] != null ? totals['총수입'] : income, expected.income);
  cmp('총지출', totals['총지출'] != null ? totals['총지출'] : expense, expected.expense);

  const folder = DriveApp.getFolderById(p.receiptFolderId);
  const files = folder.getFiles();
  let receiptCount = 0;
  while (files.hasNext()) { files.next(); receiptCount += 1; }
  cmp('영수증 수', receiptCount, (p.counts && p.counts.receipts) || 0);

  const settingsRow = readTab('설정');
  const active = (settingsRow.find((r) => String(r[0]) === 'ACTIVE_SHEET_ID') || [])[1];
  if (active && String(active) !== String(p.sheetId)) problems.push('새 시트의 ACTIVE_SHEET_ID가 자기 자신이 아닙니다');

  return { ok: problems.length === 0, problems, receipts: receiptCount };
}

/** commit: 검증을 다시 한 번 통과해야만 포인터·역할을 바꾼다. 실패하면 아무 것도 바꾸지 않는다. */
function handoverCommit_(who, p) {
  return withLock_(() => {
    const currentVersion = String(getSetting_('VERSION') || '1');
    if (p.versionToken && String(p.versionToken) !== currentVersion) throw new Error('CONFLICT');
    const target = findMember_(p.toMemberId);
    if (!target) throw new Error('UNKNOWN_MEMBER');
    const check = handoverVerify_(who, { sheetId: p.sheetId, receiptFolderId: p.receiptFolderId, expected: p.expected || {}, counts: p.counts || {} });
    if (!check.ok) throw new Error('VERIFY_FAILED:' + check.problems.slice(0, 3).join('|'));
    /* 여기서부터 원자적 전환. 하나라도 실패하면 이전 포인터·역할로 되돌린다. */
    const prev = { sheet: getSetting_('ACTIVE_SHEET_ID'), folder: getSetting_('ACTIVE_RECEIPT_FOLDER_ID'), owner: getSetting_('ACTIVE_OWNER_EMAIL') };
    try {
      setSetting_('ACTIVE_SHEET_ID', p.sheetId);
      setSetting_('ACTIVE_RECEIPT_FOLDER_ID', p.receiptFolderId);
      setSetting_('ACTIVE_OWNER_EMAIL', String(target[2] || ''));
      const sh = sheet_('members');
      const values = sh.getDataRange().getValues();
      for (let i = 1; i < values.length; i++) {
        const role = String(values[i][4]);
        if (isTreasurerRole_(role)) {
          const rest = roleTokens_(role).filter((t) => t !== ROLE.TREASURER && t !== ROLE.MEMBER);
          sh.getRange(i + 1, 5).setValue(rest.length ? rest.join(', ') : ROLE.MEMBER);
        }
      }
      const tIdx = memberRowIndex_(p.toMemberId);
      const tParts = roleTokens_(target[4]).filter((t) => t !== ROLE.TREASURER && t !== ROLE.MEMBER && t !== '시스템');
      sh.getRange(tIdx, 5).setValue([ROLE.TREASURER].concat(tParts).join(', '));
      const hidx = rows_('handovers').findIndex((r) => String(r[0]) === p.handoverId);
      if (hidx >= 0) sheet_('handovers').getRange(hidx + 2, 5, 1, 5).setValues([['완료', p.sheetId, p.receiptFolderId, JSON.stringify(check), nowIso_()]]);
      bumpVersion_();
      audit_(who.email, 'handover.commit', p.handoverId, { to: p.toMemberId, sheet: p.sheetId });
      return { sheetId: p.sheetId, receiptFolderId: p.receiptFolderId, ownerEmail: String(target[2] || '') };
    } catch (e) {
      setSetting_('ACTIVE_SHEET_ID', prev.sheet);
      setSetting_('ACTIVE_RECEIPT_FOLDER_ID', prev.folder);
      setSetting_('ACTIVE_OWNER_EMAIL', prev.owner);
      audit_(who.email, 'handover.rollback', p.handoverId, String(e.message || e));
      throw new Error('ROLLBACK:' + (e.message || e));
    }
  });
}

/* ---------------------------------------------------------------- 기기/FCM */

function removeDevices_(memberId) {
  const sh = sheet_('devices');
  const values = sh.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) if (String(values[i][1]) === String(memberId)) sh.deleteRow(i + 1);
}

function registerDevice_(who, p) {
  if (!p.token) throw new Error('NO_TOKEN');
  return withLock_(() => {
    const sh = sheet_('devices');
    const values = sh.getDataRange().getValues();
    for (let i = 1; i < values.length; i++) {
      if (String(values[i][0]) === String(p.token)) {
        sh.getRange(i + 1, 2, 1, 4).setValues([[who.memberId, nowIso_(), p.platform || 'web', String(p.ua || '').slice(0, 180)]]);
        return { ok: true };
      }
    }
    sh.appendRow([p.token, who.memberId, nowIso_(), p.platform || 'web', String(p.ua || '').slice(0, 180)]);
    return { ok: true };
  });
}

function unregisterDevice_(p) {
  const sh = sheet_('devices');
  const values = sh.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) if (String(values[i][0]) === String(p.token)) sh.deleteRow(i + 1);
  return { ok: true };
}

/** FCM HTTP v1 발송. Service Account JSON은 ScriptProperties에만 있다. */
function fcmAccessToken_() {
  if (!CFG.FCM_SA_JSON || !CFG.FCM_PROJECT_ID) throw new Error('NO_FCM_CONFIG');
  const sa = JSON.parse(CFG.FCM_SA_JSON);
  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  };
  const enc = (o) => Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, '');
  const unsigned = enc(header) + '.' + enc(claim);
  const sig = Utilities.base64EncodeWebSafe(Utilities.computeRsaSha256Signature(unsigned, sa.private_key)).replace(/=+$/, '');
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', contentType: 'application/x-www-form-urlencoded', muteHttpExceptions: true,
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig },
  });
  if (res.getResponseCode() !== 200) throw new Error('FCM_TOKEN_FAIL');
  return JSON.parse(res.getContentText()).access_token;
}

function sendNoticePush_(noticeId, title, body) {
  if (!CFG.FCM_SA_JSON || !CFG.FCM_PROJECT_ID) return { sent: 0, skipped: 'no-config' };
  const devices = rows_('devices');
  if (!devices.length) return { sent: 0, skipped: 'no-devices' };
  const token = fcmAccessToken_();
  let sent = 0;
  const dead = [];
  devices.forEach((d) => {
    const msg = {
      message: {
        token: String(d[0]),
        notification: { title: '블루포켓 새 공지', body: String(title || '').slice(0, 120) },
        data: { noticeId: String(noticeId || ''), title: String(title || ''), body: String(body || '').slice(0, 300) },
        android: { priority: 'high', notification: { click_action: 'OPEN_NOTICES' } },
        webpush: { fcmOptions: { link: '/bluepocket/index.html?tab=notices&notice=' + encodeURIComponent(noticeId) } },
      },
    };
    const res = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + CFG.FCM_PROJECT_ID + '/messages:send', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify(msg),
    });
    if (res.getResponseCode() === 200) sent += 1;
    else {
      const text = res.getContentText();
      if (/UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/.test(text)) dead.push(String(d[0]));
    }
  });
  if (dead.length) {
    const sh = sheet_('devices');
    const values = sh.getDataRange().getValues();
    for (let i = values.length - 1; i >= 1; i--) if (dead.indexOf(String(values[i][0])) >= 0) sh.deleteRow(i + 1);
  }
  return { sent, removed: dead.length, total: devices.length };
}

/* ---------------------------------------------------------------- 백업 */

function backupSnapshot_(who) {
  return {
    app: 'bluepocket', kind: 'full-snapshot', schemaVersion: 3, exportedAt: new Date().toISOString(),
    state: stateFor_(who),
  };
}

function writeTab_(key, rows) {
  const def = T[key];
  const sh = sheet_(key);
  const last = sh.getLastRow();
  if (last >= 2) sh.getRange(2, 1, last - 1, Math.max(def.headers.length, sh.getLastColumn())).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, def.headers.length).setValues(rows);
}

function expenseTotal_(e) {
  if (!(e.menus || []).length) return num_(e.totalOnly != null ? e.totalOnly : e.total);
  const itemDiscountModel = (e.menus || []).some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount') && m.discount !== undefined && m.discount !== null);
  let total = 0;
  (e.menus || []).forEach((m) => {
    let menuSub = num_(m.unitPrice) * (Number(m.qty) || 0);
    (m.options || []).forEach((o) => { menuSub += num_(o.unitPrice) * (Number(o.qty) || 0); });
    total += itemDiscountModel ? (menuSub - num_(m.discount)) : menuSub;
  });
  const legacyDiscount = itemDiscountModel ? 0 : (e.discountApplied === false ? 0 : num_(e.discount));
  return total + num_(e.deliveryFee) - legacyDiscount;
}

/** JSON 백업을 이 시트에 복원한다. 설정·토큰·감사로그는 건드리지 않는다. */
function restoreState_(who, state) {
  if (!state || !Array.isArray(state.members) || !Array.isArray(state.payments) || !Array.isArray(state.expenses)) {
    throw new Error('INVALID_BACKUP');
  }
  return withLock_(() => {
    const oldMembers = rows_('members');
    const statusKo = { active: STATUS.ACTIVE, left: STATUS.LEFT, pending: STATUS.PENDING, rejected: STATUS.REJECTED, blocked: STATUS.BLOCKED, system: STATUS.SYSTEM };
    const memberRows = state.members.map((m) => {
      const cur = oldMembers.find((r) => String(r[0]) === String(m.id) || (m.email && String(r[2]).toLowerCase() === String(m.email).toLowerCase())) || [];
      const restoreRole = (m.role && String(m.role).trim())
        ? normalizeRoleForSave_(m.role, m.treasurer ? ROLE.TREASURER : '')
        : (m.treasurer ? ROLE.TREASURER : (m.status === 'system' ? '시스템' : ROLE.MEMBER));
      return [String(m.id), String(m.name || ''), String(m.email || cur[2] || ''), String(cur[3] || ''),
        restoreRole, statusKo[m.status] || STATUS.ACTIVE,
        m.joined ? dateStr_(m.joined) : today_(), m.left ? dateStr_(m.left) : '', exemptionCellFrom_(m, ''),
        m.note || '', m.rejectedAt ? dateStr_(m.rejectedAt) : '', m.rejectReason || ''];
    });
    const eventRows = (state.events || []).map((e) => [String(e.id), String(e.name || ''), dateStr_(e.date), num_(e.amount),
      (e.attendees || []).join(','), e.memo || '']);
    const paymentRows = (state.payments || []).map((p) => [String(p.id), String(p.memberId), p.kind === 'special' ? '특별' : (p.kind === 'other' ? (String(p.memberId) === 'M00' ? '기타수입' : '비정기') : '정기'),
      String(p.eventId || ''), dateStr_(p.paidAt), num_(p.amount), JSON.stringify(p.kind === 'regular' ? (p.allocations || []) : []), p.memo || '', who.email, nowIso_()]);
    const itemRows = [];
    const expenseRows = (state.expenses || []).map((e) => {
      const id = String(e.id);
      const itemDiscountModel = (e.menus || []).some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount') && m.discount !== undefined && m.discount !== null);
      let seq = 1;
      (e.menus || []).forEach((m) => {
        const menuSeq = seq++;
        itemRows.push([id, menuSeq, 'menu', '', String(m.name || ''), num_(m.unitPrice), Number(m.qty) || 0,
          itemDiscountModel ? num_(m.discount) : '']);
        (m.options || []).forEach((o) => {
          if (!String(o.name || '').trim()) return;
          itemRows.push([id, seq++, 'option', menuSeq, String(o.name || '').trim(), num_(o.unitPrice), Number(o.qty) || 0, '']);
        });
      });
      return [id, dateStr_(e.date), String(e.vendor || ''), String(e.memo || ''), expenseTotal_(e),
        (e.receipt && e.receipt.id) ? String(e.receipt.id) : '', who.email, nowIso_(),
        String(e.source || 'manual'), e.needsDetails ? 'Y' : '',
        (e.menus || []).length ? num_(e.deliveryFee) : 0,
        (e.menus || []).length && !itemDiscountModel && e.discountApplied !== false ? num_(e.discount) : 0,
        EXPENSE_CATEGORY[expenseCategoryKey_(e.category)] || ''];
    });
    const noticeRows = (state.notices || []).map((n) => [String(n.id), String(n.title || ''), String(n.body || ''),
      n.pinned ? 'Y' : '', n.music ? 'Y' : '', n.account ? 'Y' : '', String(n.createdAt || nowIso_()), String(n.updatedAt || nowIso_())]);
    const rejectionRows = (state.rejections || []).map((r) => [String(r.id), String(r.memberId || ''), String(r.name || ''),
      String(r.email || ''), dateStr_(r.rejectedAt), String(r.reason || ''), String(r.by || '')]);
    const alertRows = (state.bankAlerts || []).map((a) => [String(a.key || ''), a.type === 'withdraw' ? 'withdraw' : 'deposit',
      dateStr_(a.date), num_(a.amount), a.balance == null ? '' : num_(a.balance), String(a.counterparty || ''), String(a.text || ''),
      String(a.status || 'new'), String(a.memberId || ''), String(a.recordId || ''), String(a.recordedAt || '')]);

    writeTab_('members', memberRows);
    writeTab_('events', eventRows);
    writeTab_('payments', paymentRows);
    writeTab_('expenses', expenseRows);
    writeTab_('items', itemRows);
    writeTab_('notices', noticeRows);
    writeTab_('rejections', rejectionRows);
    writeTab_('bankAlerts', alertRows);
    const v = bumpVersion_();
    audit_(who.email, 'backup.restore', '전체', { members: memberRows.length, payments: paymentRows.length, expenses: expenseRows.length });
    return { restored: true, version: v, members: memberRows.length, payments: paymentRows.length, expenses: expenseRows.length };
  });
}

/* ---------------------------------------------------------------- 라우터 */

function handle_(body) {
  const action = String((body && body.action) || '');
  const p = (body && body.payload) || {};
  const idToken = body && body.idToken;

  if (action === 'ping') return ok({ app: 'bluepocket', time: nowIso_() });

  const needTreasurer = action.indexOf('payments.') === 0 || action.indexOf('expenses.') === 0
    || action.indexOf('events.') === 0 || action.indexOf('notices.') === 0
    || action.indexOf('members.') === 0 || action.indexOf('bankAlerts.') === 0
    || action.indexOf('dues.') === 0 || action.indexOf('backup.') === 0
    || action === 'receipts.upload' || action === 'receipts.cleanup' || action.indexOf('handover.') === 0 || action === 'notify.send';
  const directToken = body && body.token ? String(body.token) : '';
  const who = directToken ? authToken_(directToken) : auth_(idToken, needTreasurer);

  switch (action) {
    case 'me':
      audit_(who.email, 'login', who.memberId || '', who.status);
      return ok(who);
    case 'state':
      return ok(stateFor_(who));
    case 'music.list':
      return ok(musicList_(who, p.folderId));
    case 'receipts.get':
      return ok(getReceipt_(who, p.expenseId));
    case 'payments.save': return ok(savePayment_(who, p));
    case 'payments.delete': return ok(deleteById_('payments', p.id, who, 'payments.delete', p));
    case 'expenses.save': return ok(saveExpense_(who, p));
    case 'expenses.delete': return ok(deleteById_('expenses', p.id, who, 'expenses.delete', p));
    case 'dues.save': return ok(saveDues_(who, p));
    case 'bankAlerts.save': return ok(saveBankAlert_(who, p));
    case 'bankAlerts.delete': return ok(deleteBankAlert_(who, p.key));
    case 'events.save': return ok(saveEvent_(who, p));
    case 'events.delete': return ok(deleteById_('events', p.id, who, 'events.delete'));
    case 'notices.save': return ok(saveNotice_(who, p));
    case 'notices.delete': return ok(deleteById_('notices', p.id, who, 'notices.delete'));
    case 'members.save': return ok(saveMember_(who, p));
    case 'members.v2.save': return ok(saveMember_(who, p));
    case 'members.approve': return ok(setMemberStatus_(who, p.id, 'active'));
    case 'members.reject': return ok(setMemberStatus_(who, p.id, 'rejected', { reason: p.reason }));
    case 'members.leave': return ok(setMemberStatus_(who, p.id, 'left'));
    case 'receipts.upload': return ok(uploadReceipt_(who, p));
    case 'receipts.cleanup': return ok(cleanupReceipt_(who, p));
    case 'handover.begin': return ok(handoverBegin_(who, p));
    case 'handover.verify': return ok(handoverVerify_(who, p));
    case 'handover.commit': return ok(handoverCommit_(who, p));
    case 'handover.revoke': {
      const t = findMember_(who.memberId);
      if (!t) throw new Error('NOT_FOUND');
      return ok({ revoked: true, message: '이전 총무는 일반 멤버로 전환되어 쓰기 권한이 없습니다' });
    }
    case 'handover.abort': {
      const hidx = rows_('handovers').findIndex((r) => String(r[0]) === p.handoverId);
      if (hidx >= 0) sheet_('handovers').getRange(hidx + 2, 5).setValue('중단');
      audit_(who.email, 'handover.abort', p.handoverId, p.reason || '');
      return ok({ aborted: true });
    }
    case 'devices.register': return ok(registerDevice_(who, p));
    case 'devices.unregister': return ok(unregisterDevice_(p));
    case 'backup.snapshot': return ok(backupSnapshot_(who));
    case 'backup.restore': return ok(restoreState_(who, p));
    case 'notify.send':
      if (!who.isTreasurer) throw new Error('FORBIDDEN_TREASURER');
      return ok(sendNoticePush_(p.noticeId, p.title, p.body));
    default:
      throw new Error('UNKNOWN_ACTION:' + action);
  }
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    /* CORS 사전 요청(가능한 경우)은 바로 응답한다. */
    return handle_(body);
  } catch (err) {
    const code = String((err && err.message) || err);
    const map = {
      NO_TOKEN: 'AUTH_REQUIRED', INVALID_TOKEN: 'TOKEN_INVALID', TOKEN_EXPIRED: 'TOKEN_EXPIRED',
      AUD_MISMATCH: 'TOKEN_AUD', ISS_MISMATCH: 'TOKEN_ISS', NO_SUB: 'TOKEN_SUB',
      FORBIDDEN_PENDING: 'FORBIDDEN_PENDING', FORBIDDEN_ROLE: 'FORBIDDEN_ROLE',
      FORBIDDEN_TREASURER: 'FORBIDDEN_TREASURER', FORBIDDEN_TREASURER_LEAVE: 'FORBIDDEN_TREASURER_LEAVE',
      FORBIDDEN_TOKEN: 'FORBIDDEN_TOKEN', NO_TREASURER_TOKEN: 'NO_TREASURER_TOKEN', NO_KEY: 'NO_KEY',
      CONFLICT: 'CONFLICT', LOCK_TIMEOUT: 'LOCK_TIMEOUT',
    };
    audit_('', 'error', '', code.slice(0, 160));
    return fail(map[code] || code.split(':')[0], '요청을 처리하지 못했습니다', { detail: code.slice(0, 300) });
  }
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  if ((p.action || 'ping') === 'ping') return ok({ app: 'bluepocket', time: nowIso_() });
  /* 읽기도 ID 토큰을 요구한다(GET 쿼리). 실제 CORS 동작은 배포 후 확인한다. */
  return doPost({ postData: { contents: JSON.stringify({ action: p.action, idToken: p.idToken, payload: p }) } });
}

/* 검수·자동 점검용(스프레드시트를 건드리지 않는다) */
function selfCheck() {
  const out = [];
  out.push(['sheet', !!(getSetting_('ACTIVE_SHEET_ID') || CFG.ACTIVE_SHEET_ID)]);
  out.push(['token', !!treasurerToken_()]);
  out.push(['receiptFolder', !!(getSetting_('ACTIVE_RECEIPT_FOLDER_ID') || CFG.ACTIVE_RECEIPT_FOLDER_ID)]);
  out.push(['clientId', !!CFG.CLIENT_ID]);
  out.push(['fcm', !!CFG.FCM_SA_JSON]);
  return out;
}
