/**
 * 백업·복원 (2차).
 *
 *  - 완전한 JSON 스냅샷: 모든 테이블·설정·공지·거절 이력·인수인계 이력·스키마 버전·안정적 ID.
 *    비밀값(토큰·키·클라이언트 시크릿)은 절대 넣지 않는다.
 *  - 영수증 포함 ZIP: 실제 JPEG 바이너리 + 매니페스트 + 스냅샷.
 *  - 복원 검증: 빈 저장소에 넣기 전에 무결성(합계·ID·참조·영수증)을 먼저 확인한다.
 *    기존 Drive ID/백엔드에 의존하지 않는다(영수증은 ZIP 안에 들어 있다).
 */

import { zipStore, unzipStored } from './zip.js';

export const BACKUP_SCHEMA = 2;

const MONTHS = 12;

function won(n) { return Math.round(Number(n) || 0); }
function expenseTotal(e) {
  const menu = (e.menus || []).reduce((s, m) => s + won(m.unitPrice) * (Number(m.qty) || 0)
    + (m.options || []).reduce((a, o) => a + won(o.unitPrice) * (Number(o.qty) || 0), 0), 0);
  return menu + won(e.deliveryFee) - won(e.discount);
}

/** 스냅샷에 넣으면 안 되는 키(비밀값) — 방어적으로 제거한다. */
const SECRET_KEYS = /^(secret|token|accessToken|refreshToken|idToken|session|apiKey|clientSecret|serviceAccount|privateKey|password)$/i;

function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach((k) => {
      if (SECRET_KEYS.test(k)) return;
      out[k] = scrub(value[k]);
    });
    return out;
  }
  return value;
}

export function buildSnapshot(state, computed, extra = {}) {
  const body = {
    app: 'bluepocket',
    kind: 'full-snapshot',
    schemaVersion: BACKUP_SCHEMA,
    exportedAt: new Date().toISOString(),
    band: state.meta?.band || '청바지밴드',
    year: state.meta?.year,
    /** 인수인계·복원에 쓰는 안정적 메타(저장 위치 ID 포함: 복원에는 필요 없음) */
    meta: scrub(state.meta || {}),
    settings: scrub(state.settings || {}),
    members: scrub(state.members || []),
    events: scrub(state.events || []),
    payments: scrub(state.payments || []),
    expenses: scrub(state.expenses || []),
    notices: scrub(state.notices || []),
    rejections: scrub(state.rejections || []),
    handovers: scrub(state.handovers || []),
    receipts: (state.expenses || []).filter((e) => e.receipt).map((e) => ({
      expenseId: e.id,
      file: `receipts/${e.id}.jpg`,
      width: e.receipt.width || null,
      height: e.receipt.height || null,
      bytes: e.receipt.bytes || null,
      capturedAt: e.receipt.capturedAt || null,
      sha256: null,
    })),
    totals: computed ? {
      income: computed.incomeTotal, expense: computed.expenseTotal,
      balance: computed.balance, carryover: computed.carryover,
    } : null,
    ...extra,
  };
  return JSON.stringify(body, null, 2);
}

/**
 * 영수증 포함 ZIP 백업.
 * @param {{state:object, computed:object, getReceipt:Function}} param0
 *   getReceipt(expenseId) → Uint8Array | null (IndexedDB/서버에서 읽은 JPEG)
 */
export async function buildBackupZip({ state, computed, getReceipt }) {
  const files = [];
  const snapshotText = buildSnapshot(state, computed);
  const snapshot = JSON.parse(snapshotText);
  const manifest = {
    app: 'bluepocket',
    kind: 'receipt-zip',
    schemaVersion: BACKUP_SCHEMA,
    exportedAt: snapshot.exportedAt,
    snapshot: 'snapshot.json',
    receipts: [],
  };
  for (const r of snapshot.receipts) {
    const bytes = getReceipt ? await getReceipt(r.expenseId) : null;
    if (bytes && bytes.length) {
      const copy = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      files.push({ name: r.file, data: copy });
      manifest.receipts.push({ ...r, included: true, size: copy.length, head: Array.from(copy.slice(0, 4)) });
    } else {
      manifest.receipts.push({ ...r, included: false, reason: 'binary-missing' });
    }
  }
  files.push({ name: 'snapshot.json', data: snapshotText });
  files.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2) });
  files.push({
    name: 'README.txt',
    data: '블루포켓 백업입니다. snapshot.json(전체 데이터) + receipts/(영수증 JPEG) + manifest.json(목록·검증 정보).\n'
      + '복원: 앱 > 관리 > 백업/복원에서 이 ZIP을 선택합니다. 비밀값(토큰·키)은 들어 있지 않습니다.\n',
  });
  const bytes = zipStore(files);
  return { bytes, manifest, snapshot };
}

/* ---------------- 검증 ---------------- */

function checkReferences(state) {
  const problems = [];
  const memberIds = new Set((state.members || []).map((m) => m.id));
  const eventIds = new Set((state.events || []).map((e) => e.id));
  const ids = new Set();
  const dup = (kind, id) => {
    const key = `${kind}:${id}`;
    if (ids.has(key)) problems.push(`${kind} ID 중복: ${id}`);
    ids.add(key);
    if (!id) problems.push(`${kind} ID 없음`);
  };
  (state.members || []).forEach((m) => dup('member', m.id));
  (state.events || []).forEach((e) => dup('event', e.id));
  (state.payments || []).forEach((p) => {
    dup('payment', p.id);
    if (!memberIds.has(p.memberId)) problems.push(`입금 ${p.id}: 없는 멤버 ${p.memberId}`);
    if (p.kind === 'special' && !eventIds.has(p.eventId)) problems.push(`입금 ${p.id}: 없는 모임 ${p.eventId}`);
    if (p.kind === 'regular') {
      const sum = (p.allocations || []).reduce((s, a) => s + won(a.amount), 0);
      if (sum !== won(p.amount)) problems.push(`입금 ${p.id}: 배분 합계 ${sum} ≠ 입금 ${won(p.amount)}`);
      (p.allocations || []).forEach((a) => { if (!/^\d{4}-\d{2}$/.test(String(a.period))) problems.push(`입금 ${p.id}: 배분 월 형식 오류 ${a.period}`); });
    }
  });
  (state.expenses || []).forEach((e) => {
    dup('expense', e.id);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date))) problems.push(`지출 ${e.id}: 날짜 형식 오류`);
    if (expenseTotal(e) <= 0) problems.push(`지출 ${e.id}: 합계 0원 이하`);
  });
  (state.notices || []).forEach((n) => dup('notice', n.id));
  (state.events || []).forEach((ev) => (ev.attendees || []).forEach((id) => {
    if (!memberIds.has(id)) problems.push(`모임 ${ev.id}: 없는 참석자 ${id}`);
  }));
  return problems;
}

/** 현금주의 연간 합계·잔액을 스냅샷과 독립적으로 다시 계산한다. */
export function computeTotals(state) {
  const year = Number(state.meta?.year) || new Date().getFullYear();
  const jan1 = `${year}-01-01`;
  const dec31 = `${year}-12-31`;
  const payments = state.payments || [];
  const expenses = state.expenses || [];
  const carryover = payments.filter((p) => p.paidAt < jan1).reduce((s, p) => s + won(p.amount), 0)
    - expenses.filter((e) => e.date < jan1).reduce((s, e) => s + expenseTotal(e), 0);
  const income = payments.filter((p) => p.paidAt >= jan1 && p.paidAt <= dec31).reduce((s, p) => s + won(p.amount), 0);
  const expense = expenses.filter((e) => e.date >= jan1 && e.date <= dec31).reduce((s, e) => s + expenseTotal(e), 0);
  return { year, carryover, income, expense, balance: carryover + income - expense };
}

/**
 * JSON 스냅샷 복원 검증. 저장소에 쓰기 전에 호출한다.
 * @returns {{ok:boolean, problems:string[], state:object|null, totals:object|null}}
 */
export function validateSnapshot(input) {
  const problems = [];
  let state;
  try {
    state = typeof input === 'string' ? JSON.parse(input) : input;
  } catch (e) {
    return { ok: false, problems: ['JSON을 읽을 수 없습니다: ' + e.message], state: null, totals: null };
  }
  if (!state || state.app !== 'bluepocket') problems.push('블루포켓 백업 파일이 아닙니다(app 값 불일치).');
  if (Number(state?.schemaVersion) !== BACKUP_SCHEMA) problems.push(`스키마 버전 불일치: ${state?.schemaVersion} (지원 ${BACKUP_SCHEMA})`);
  if (!Array.isArray(state?.members) || !Array.isArray(state?.payments) || !Array.isArray(state?.expenses)) {
    problems.push('필수 테이블(members/payments/expenses)이 없습니다.');
    return { ok: false, problems, state: null, totals: null };
  }
  problems.push(...checkReferences(state));
  const totals = computeTotals(state);
  const saved = state.totals || null;
  if (saved) {
    if (won(saved.income) !== totals.income) problems.push(`총수입 불일치: 백업 ${won(saved.income)} / 재계산 ${totals.income}`);
    if (won(saved.expense) !== totals.expense) problems.push(`총지출 불일치: 백업 ${won(saved.expense)} / 재계산 ${totals.expense}`);
    if (won(saved.balance) !== totals.balance) problems.push(`잔액 불일치: 백업 ${won(saved.balance)} / 재계산 ${totals.balance}`);
  }
  return { ok: problems.length === 0, problems, state, totals };
}

/**
 * ZIP 백업 복원: 스냅샷+영수증을 읽어 검증한다.
 * @returns {{ok:boolean, problems:string[], state:object|null, totals:object|null, receipts:Map<string,Uint8Array>, manifest:object|null}}
 */
export function restoreFromZip(bytes) {
  const problems = [];
  const receipts = new Map();
  let byName = {};
  try {
    ({ byName } = unzipStored(bytes));
  } catch (e) {
    return { ok: false, problems: [e.message], state: null, totals: null, receipts, manifest: null };
  }
  if (!byName['snapshot.json']) problems.push('snapshot.json이 없습니다.');
  let manifest = null;
  try {
    manifest = byName['manifest.json'] ? JSON.parse(new TextDecoder().decode(byName['manifest.json'])) : null;
  } catch (e) { problems.push('manifest.json을 읽을 수 없습니다.'); }

  const decoded = byName['snapshot.json'] ? new TextDecoder().decode(byName['snapshot.json']) : '{}';
  const check = validateSnapshot(decoded);
  problems.push(...check.problems);

  const listed = (manifest?.receipts || []).filter((r) => r.included);
  listed.forEach((r) => {
    const data = byName[r.file];
    if (!data) { problems.push(`영수증 파일 누락: ${r.file}`); return; }
    const isJpeg = data[0] === 0xff && data[1] === 0xd8;
    if (!isJpeg) problems.push(`영수증이 JPEG가 아닙니다: ${r.file}`);
    receipts.set(r.expenseId, data);
  });
  if (check.state) {
    const need = (check.state.expenses || []).filter((e) => e.receipt);
    need.forEach((e) => {
      if (!receipts.has(e.id)) problems.push(`영수증 바이너리 없음: ${e.id} (스냅샷에는 메타만 있음)`);
    });
  }
  return { ok: problems.length === 0, problems, state: check.state, totals: check.totals, receipts, manifest };
}

/**
 * 빈 저장소에 복원 적용. store는 createStore({storage})로 만든 격리 저장소.
 * 실패하면 아무것도 남기지 않는다.
 */
export function applyRestored(store, restored) {
  if (!restored.ok || !restored.state) {
    const err = new Error('복원 검증에 실패했습니다: ' + restored.problems.slice(0, 3).join(' / '));
    err.code = 'RESTORE_INVALID';
    throw err;
  }
  store.replaceState(restored.state);
  return store;
}
