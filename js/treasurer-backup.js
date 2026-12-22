/**
 * 총무 전용 백업: JSON 스냅샷과 CSV 묶음(ZIP).
 * 비밀값(웹 앱 주소·토큰·Gemini 키)은 넣지 않는다.
 */

import { zipStore } from './zip.js';

export function makeBackupObject(state, computed, now = new Date()) {
  return {
    app: 'bluepocket',
    kind: 'treasurer-backup',
    schemaVersion: 3,
    buildVersion: state?.meta?.buildVersion || 'v0.4.1',
    exportedAt: now.toISOString(),
    totals: computed ? {
      income: computed.incomeTotal, expense: computed.expenseTotal,
      balance: computed.balance, carryover: computed.carryover,
    } : undefined,
    state,
  };
}

export function backupJsonText(state, computed, now) {
  return JSON.stringify(makeBackupObject(state, computed, now), null, 2);
}

export function parseBackupJson(text) {
  let obj;
  try { obj = JSON.parse(String(text || '')); } catch (e) { throw new Error('JSON 파일을 읽지 못했습니다'); }
  const state = obj && obj.state ? obj.state : obj;
  if (!state || !Array.isArray(state.members) || !Array.isArray(state.payments) || !Array.isArray(state.expenses)) {
    throw new Error('블루포켓 백업 형식이 아닙니다');
  }
  return obj && obj.state ? obj : { app: 'bluepocket', kind: 'backup', schemaVersion: 2, state };
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(headers, rows) {
  const lines = [headers, ...rows].map((r) => r.map(csvCell).join(','));
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}
function allocText(p) {
  return (p.allocations || []).map((a) => `${a.period}:${a.amount}`).join(';');
}
function itemDiscountOf(m) {
  return m && Object.prototype.hasOwnProperty.call(m, 'discount') ? Math.max(0, Math.round(Number(m.discount) || 0)) : 0;
}
function expenseCsvTotal(e) {
  const menus = e.menus || [];
  if (!menus.length) return Math.round(Number(e.totalOnly != null ? e.totalOnly : e.total) || 0);
  const itemModel = menus.some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount'));
  const items = menus.reduce((s, m) => s + Number(m.unitPrice || 0) * Number(m.qty || 0)
    + (m.options || []).reduce((x, o) => x + Number(o.unitPrice || 0) * Number(o.qty || 0), 0)
    - (itemModel ? itemDiscountOf(m) : 0), 0);
  const legacy = itemModel ? 0 : Number(e.discount || 0);
  return items + Number(e.deliveryFee || 0) - legacy;
}
function itemText(e) {
  const parts = (e.menus || []).map((m) => {
    const opts = (m.options || []).map((o) => `${o.name}×${o.qty}@${o.unitPrice}`).join('/');
    const disc = itemDiscountOf(m) ? ` [할인 ${itemDiscountOf(m)}]` : '';
    return `${m.name}×${m.qty}@${m.unitPrice}${opts ? '(' + opts + ')' : ''}${disc}`;
  });
  if (e.deliveryFee) parts.push(`배달비:${e.deliveryFee}`);
  if (e.discount && !(e.menus || []).some((m) => Object.prototype.hasOwnProperty.call(m, 'discount'))) parts.push(`할인:${e.discount}`);
  return parts.join(' / ');
}

export function buildCsvFiles(state) {
  const members = state.members || [];
  const nameOf = (id) => (members.find((m) => m.id === id) || {}).name || '';
  const paymentsCsv = toCsv(
    ['입금ID', '날짜', '멤버ID', '이름', '구분', '금액', '배분', '메모'],
    (state.payments || []).slice().sort((a, b) => String(a.paidAt).localeCompare(String(b.paidAt)))
      .map((p) => [p.id, p.paidAt, p.memberId, nameOf(p.memberId), p.kind === 'special' ? '특별' : (p.kind === 'other' ? '기타수입' : '정기'), p.amount, allocText(p), p.memo || ''])
  );
  const expensesCsv = toCsv(
    ['지출ID', '날짜', '집행처', '메모', '합계', '품목', '영수증파일ID', '출처'],
    (state.expenses || []).slice().sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((e) => {
        return [e.id, e.date, e.vendor || '', e.memo || '', expenseCsvTotal(e), itemText(e), e.receipt?.id || '', e.source || ''];
      })
  );
  const membersCsv = toCsv(
    ['멤버ID', '이름', '상태', '역할', '가입일', '정기회비면제'],
    members.map((m) => [m.id, m.name, m.status, m.role || '', m.joined || '', m.exemptRegular ? 'Y' : ''])
  );
  const bankCsv = toCsv(
    ['KEY', '유형', '날짜', '금액', '잔액', '상대방', '상태', '멤버ID', '기록ID'],
    (state.bankAlerts || []).map((a) => [a.key, a.type, a.date, a.amount, a.balance, a.counterparty, a.status, a.memberId || '', a.recordId || ''])
  );
  return { membersCsv, paymentsCsv, expensesCsv, bankCsv };
}

export function buildCsvZip(state, now = new Date()) {
  const csv = buildCsvFiles(state);
  return zipStore([
    { name: '멤버.csv', data: csv.membersCsv },
    { name: '입금.csv', data: csv.paymentsCsv },
    { name: '지출.csv', data: csv.expensesCsv },
    { name: '은행알림.csv', data: csv.bankCsv },
  ], now);
}
