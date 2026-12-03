/**
 * 블루포켓 store — 상태, 계산, 권한 가드, 저장.
 *
 * 이 계층은 화면과 분리되어 있어 node에서도 그대로 검증할 수 있다(storage 주입).
 * 실제 배포에서는 같은 계산을 Apps Script가 서버에서 수행하고, 이 모듈은
 * 서버가 내려준 payload를 그리는 역할만 한다(문서 docs/ARCHITECTURE.md).
 *
 * 중요: 쓰기 함수는 모두 assertTreasurer()를 통과해야 한다. 화면에서 버튼을
 * 숨기는 것과 별개로, 데이터 계층에서도 비총무 쓰기를 거부한다.
 */

import { SAMPLE_DATA, YEAR } from './data.sample.js';

const STORAGE_KEY = 'bluepocket.state.v1';
const SETTINGS_KEY = 'bluepocket.settings';

export const ROLES = {
  treasurer: { key: 'treasurer', label: '총무', sub: '입력·수정·승인·백업', memberId: 'M04' },
  member: { key: 'member', label: '승인 멤버', sub: '조회 전용', memberId: 'M01' },
  pending: { key: 'pending', label: '승인 대기', sub: '가입 신청만 된 상태', memberId: 'M08' },
  blocked: { key: 'blocked', label: '차단·탈퇴', sub: '접근 차단', memberId: 'M06' },
};

export const PAYMENT_STATES = {
  paid: '입금',
  exempt: '해당없음(-)',
  absent: '불참',
  blank: '미기록(공란)',
};

export const STATE_MARK = { paid: 'paid', exempt: '-', absent: '불참', blank: '' };

function clone(v) { return JSON.parse(JSON.stringify(v)); }

export function ym(dateStr) { return String(dateStr || '').slice(0, 7); }
export function monthIndex(period) { return Number(String(period).slice(5, 7)); }
export function won(n) { return Math.round(Number(n) || 0); }
export function fmtWon(n) { return won(n).toLocaleString('ko-KR'); }
export function fmtDate(d) {
  if (!d) return '';
  const [y, m, day] = String(d).slice(0, 10).split('-');
  return `${y}.${m}.${day}`;
}
export function fmtPeriod(p) {
  if (!p) return '';
  const [y, m] = String(p).split('-');
  return `${y}년 ${Number(m)}월`;
}

export function emptyState() {
  const s = clone(SAMPLE_DATA);
  return s;
}

export function createStore(options = {}) {
  const storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : memoryStorage());
  const seed = options.seed || emptyState;
  let state = loadState();

  function loadState() {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.members) && Array.isArray(parsed.payments)) return parsed;
      }
    } catch (e) { /* 손상된 저장값은 샘플로 되돌린다 */ }
    return seed();
  }

  function persist() {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      // 저장 공간 부족 등 — 화면에는 메모리 상태가 유지된다.
      if (typeof console !== 'undefined') console.warn('저장 실패', e);
    }
  }

  /* ---------------- settings (기기 저장) ---------------- */
  const settings = {
    get() {
      try {
        const raw = storage.getItem(SETTINGS_KEY);
        return Object.assign({ theme: 'dark', scale: 'auto', driveApiKey: '', appsScriptUrl: '', driveFolderId: '1KpLorvLLL8Fot901JD7uTEuhFxxCmebB' }, raw ? JSON.parse(raw) : {});
      } catch (e) {
        return { theme: 'dark', scale: 'auto', driveApiKey: '', appsScriptUrl: '', driveFolderId: '1KpLorvLLL8Fot901JD7uTEuhFxxCmebB' };
      }
    },
    set(patch) {
      const next = Object.assign(this.get(), patch);
      try { storage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch (e) {}
      return next;
    },
  };

  /* ---------------- session ---------------- */
  let session = { role: 'treasurer' };

  function setRole(role) {
    if (!ROLES[role]) role = 'member';
    session = { role };
    return session;
  }
  function currentMember() {
    const cfg = ROLES[session.role];
    const m = state.members.find((x) => x.id === cfg.memberId);
    return m || { id: cfg.memberId, name: cfg.label };
  }
  function isTreasurer() { return session.role === 'treasurer'; }
  function isViewer() { return session.role === 'member'; }
  function canAccess() { return session.role === 'treasurer' || session.role === 'member'; }

  function assertTreasurer(action) {
    if (!isTreasurer()) {
      const err = new Error('FORBIDDEN: 총무만 할 수 있는 작업입니다' + (action ? ` (${action})` : ''));
      err.code = 'FORBIDDEN';
      throw err;
    }
    return true;
  }

  /* ---------------- members ---------------- */
  function members() { return state.members.slice(); }
  function memberById(id) { return state.members.find((m) => m.id === id) || null; }

  /** 해당 월에 회비 대상인 멤버: 가입월 <= 월, 탈퇴월 >= 월 */
  function membersForPeriod(period) {
    return state.members
      .filter((m) => m.status === 'active' || m.status === 'left')
      .filter((m) => {
        const joined = m.joined ? ym(m.joined) : '0000-00';
        if (joined > period) return false;
        if (m.status === 'left') {
          const leftYm = m.left ? ym(m.left) : '9999-99';
          if (leftYm < period) return false; // 탈퇴 다음 달부터 대상 제외
        }
        return true;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function addMember({ name, email, status = 'active', joined, note = '' }) {
    assertTreasurer('멤버 추가');
    if (!name || !String(name).trim()) throw new Error('이름을 입력하세요');
    const id = 'M' + String(state.members.length + 1).padStart(2, '0') + '-' + Math.random().toString(36).slice(2, 5);
    const m = { id, name: String(name).trim(), email: String(email || '').trim(), status, joined: joined || new Date().toISOString().slice(0, 10), left: null, role: 'member', note };
    state.members.push(m);
    persist();
    return m;
  }

  function updateMember(id, patch) {
    assertTreasurer('멤버 정보 변경');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    Object.assign(m, patch);
    persist();
    return m;
  }

  /** 탈퇴 처리: 이력 유지, 이후 월 대상 제외, 접근 권한 회수 */
  function leaveMember(id, dateStr) {
    assertTreasurer('탈퇴 처리');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    m.status = 'left';
    m.left = dateStr || new Date().toISOString().slice(0, 10);
    persist();
    return m;
  }

  function approveMember(id) {
    assertTreasurer('멤버 승인');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    m.status = 'active';
    m.left = null;
    if (!m.joined) m.joined = new Date().toISOString().slice(0, 10);
    persist();
    return m;
  }

  function blockMember(id, note = '차단') {
    assertTreasurer('멤버 차단');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    m.status = 'blocked';
    m.note = note;
    persist();
    return m;
  }

  /* ---------------- payments ---------------- */
  function payments() { return state.payments.slice(); }

  function nextId(prefix, list) {
    return prefix + String(list.length + 1).padStart(3, '0') + '-' + Math.random().toString(36).slice(2, 5);
  }

  function normalizePayment(input) {
    const stateKey = input.state || 'paid';
    if (!PAYMENT_STATES[stateKey]) throw new Error('알 수 없는 상태입니다');
    if (!input.memberId || !memberById(input.memberId)) throw new Error('멤버를 선택하세요');
    if (!/^\d{4}-\d{2}$/.test(input.period || '')) throw new Error('귀속 월을 선택하세요');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidAt || '')) throw new Error('입금일을 입력하세요');
    let amount = won(input.amount);
    if (stateKey !== 'paid') amount = 0;
    if (stateKey === 'paid' && amount <= 0) throw new Error('입금 상태는 금액이 1원 이상이어야 합니다');
    return {
      memberId: input.memberId,
      period: input.period,
      paidAt: input.paidAt,
      amount,
      state: stateKey,
      memo: String(input.memo || ''),
    };
  }

  function addPayment(input) {
    assertTreasurer('입금 추가');
    const p = Object.assign({ id: nextId('P', state.payments) }, normalizePayment(input));
    state.payments.push(p);
    persist();
    return p;
  }

  function updatePayment(id, input) {
    assertTreasurer('입금 수정');
    const idx = state.payments.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('입금 기록을 찾을 수 없습니다');
    state.payments[idx] = Object.assign({ id }, normalizePayment(input));
    persist();
    return state.payments[idx];
  }

  function removePayment(id) {
    assertTreasurer('입금 삭제');
    const idx = state.payments.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('입금 기록을 찾을 수 없습니다');
    state.payments.splice(idx, 1);
    persist();
  }

  /* ---------------- expenses ---------------- */
  function expenses() { return state.expenses.slice(); }

  function expenseTotal(e) {
    return e.items.reduce((sum, it) => sum + won(it.unitPrice) * (Number(it.qty) || 0), 0);
  }

  function normalizeExpense(input) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) throw new Error('날짜를 입력하세요');
    const items = (input.items || [])
      .map((it) => ({ name: String(it.name || '').trim(), qty: Number(it.qty), unitPrice: won(it.unitPrice) }))
      .filter((it) => it.name);
    if (!items.length) throw new Error('지출 항목을 1개 이상 입력하세요');
    items.forEach((it) => {
      if (!(it.qty > 0)) throw new Error(`'${it.name}' 수량을 1 이상으로 입력하세요`);
    });
    const total = items.reduce((s, it) => s + it.unitPrice * it.qty, 0);
    if (total <= 0) throw new Error('합계가 0원 이하입니다. 금액을 확인하세요');
    return {
      date: input.date,
      vendor: String(input.vendor || '').trim() || '미기재',
      memo: String(input.memo || ''),
      items,
      receipt: input.receipt || null,
    };
  }

  function addExpense(input) {
    assertTreasurer('지출 추가');
    const e = Object.assign({ id: nextId('E', state.expenses) }, normalizeExpense(input));
    state.expenses.push(e);
    persist();
    return e;
  }

  function updateExpense(id, input) {
    assertTreasurer('지출 수정');
    const idx = state.expenses.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('지출 기록을 찾을 수 없습니다');
    const prev = state.expenses[idx];
    state.expenses[idx] = Object.assign({ id }, normalizeExpense(input), { receipt: input.receipt === undefined ? prev.receipt : input.receipt });
    persist();
    return state.expenses[idx];
  }

  function attachReceipt(id, receipt) {
    assertTreasurer('영수증 첨부');
    const e = state.expenses.find((x) => x.id === id);
    if (!e) throw new Error('지출 기록을 찾을 수 없습니다');
    e.receipt = receipt;
    persist();
    return e;
  }

  function removeExpense(id) {
    assertTreasurer('지출 삭제');
    const idx = state.expenses.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('지출 기록을 찾을 수 없습니다');
    state.expenses.splice(idx, 1);
    persist();
  }

  /* ---------------- 계산 ---------------- */
  function compute() {
    const incomeTotal = state.payments.filter((p) => p.state === 'paid').reduce((s, p) => s + won(p.amount), 0);
    const expenseTotal = state.expenses.reduce((s, e) => s + expenseTotalOf(e), 0);
    const months = [];
    let running = 0;
    const year = state.meta.year || YEAR;
    for (let m = 1; m <= 12; m++) {
      const period = `${year}-${String(m).padStart(2, '0')}`;
      const accrued = state.payments
        .filter((p) => p.state === 'paid' && p.period === period)
        .reduce((s, p) => s + won(p.amount), 0);
      const used = state.expenses
        .filter((e) => ym(e.date) === period)
        .reduce((s, e) => s + expenseTotalOf(e), 0);
      running += accrued - used;
      months.push({ month: m, period, accrued, used, balance: running });
    }
    const memberTotals = membersForYear().map((m) => ({
      member: m,
      total: state.payments.filter((p) => p.state === 'paid' && p.memberId === m.id).reduce((s, p) => s + won(p.amount), 0),
      count: state.payments.filter((p) => p.state === 'paid' && p.memberId === m.id).length,
    }));
    return {
      year,
      incomeTotal,
      expenseTotal,
      balance: incomeTotal - expenseTotal,
      months,
      memberTotals,
      activeCount: state.members.filter((m) => m.status === 'active').length,
      paymentCount: state.payments.filter((p) => p.state === 'paid').length,
      expenseCount: state.expenses.length,
      receiptMissing: state.expenses.filter((e) => !e.receipt).length,
    };
  }

  function expenseTotalOf(e) {
    return e.items.reduce((sum, it) => sum + won(it.unitPrice) * (Number(it.qty) || 0), 0);
  }

  function membersForYear() {
    return state.members
      .filter((m) => m.status === 'active' || m.status === 'left')
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 월별 현황: 대상 멤버별 입금 상태 */
  function duesFor(period) {
    return membersForPeriod(period).map((m) => {
      const entries = state.payments.filter((p) => p.memberId === m.id && p.period === period);
      const paidEntries = entries.filter((p) => p.state === 'paid');
      const amount = paidEntries.reduce((s, p) => s + won(p.amount), 0);
      let status = 'blank';
      if (paidEntries.length) status = 'paid';
      else if (entries.some((p) => p.state === 'absent')) status = 'absent';
      else if (entries.some((p) => p.state === 'exempt')) status = 'exempt';
      return {
        member: m,
        entries,
        paidEntries,
        amount,
        status,
        dates: paidEntries.map((p) => p.paidAt).sort(),
      };
    });
  }

  function duesSummary(period) {
    const rows = duesFor(period);
    return {
      rows,
      target: rows.filter((r) => r.member.status === 'active').length + rows.filter((r) => r.member.status === 'left').length,
      paid: rows.filter((r) => r.status === 'paid').length,
      unpaid: rows.filter((r) => r.status === 'blank').length,
      absent: rows.filter((r) => r.status === 'absent').length,
      exempt: rows.filter((r) => r.status === 'exempt').length,
      amount: rows.reduce((s, r) => s + r.amount, 0),
    };
  }

  /** 데이터 점검: 원본 엑셀에서 모호했던 값들을 그대로 드러낸다 */
  function checks(period) {
    const out = [];
    const monthsWithData = Array.from(new Set(state.payments.map((p) => p.period))).sort();
    const blankRows = [];
    monthsWithData.forEach((p) => {
      duesFor(p).forEach((r) => {
        if (r.status === 'blank' && r.member.status === 'active') blankRows.push({ period: p, member: r.member });
      });
    });
    if (blankRows.length) {
      out.push({
        level: 'warn',
        title: `공란(미기록) ${blankRows.length}건`,
        body: '원본에서 빈 칸이던 자리입니다. 미납인지 해당 없음인지 앱이 임의로 정하지 않습니다. 총무가 확인해 상태를 지정해 주세요.',
        items: blankRows.slice(0, 6).map((b) => `${b.period} · ${b.member.name}`),
      });
    }

    const exemptCount = state.payments.filter((p) => p.state === 'exempt').length;
    const absentCount = state.payments.filter((p) => p.state === 'absent').length;
    if (exemptCount && absentCount) {
      out.push({
        level: 'info',
        title: "'-' 와 '불참'이 함께 쓰였습니다",
        body: `원본에서 '-' ${exemptCount}건, '불참' ${absentCount}건이 서로 다른 표기로 쓰였습니다. 둘 다 청구 대상이 아니라는 뜻으로 보고 구분해서 보존합니다.`,
      });
    }

    const mismatch = state.payments.filter((p) => p.state === 'paid' && ym(p.paidAt) !== p.period);
    if (mismatch.length) {
      out.push({
        level: 'info',
        title: `귀속 월과 입금 월이 다른 기록 ${mismatch.length}건`,
        body: '귀속 월 기준으로 합계에 반영하고, 실제 입금일도 함께 보관합니다.',
        items: mismatch.slice(0, 6).map((p) => `${memberById(p.memberId)?.name || p.memberId} · ${p.period} 귀속 / ${p.paidAt} 입금`),
      });
    }

    const zeroPaid = state.payments.filter((p) => p.state === 'paid' && won(p.amount) <= 0);
    if (zeroPaid.length) {
      out.push({ level: 'danger', title: `0원 입금 기록 ${zeroPaid.length}건`, body: '금액을 확인해 주세요.' });
    }

    const orphanSub = state.expenses.filter((e) => (e.items[0]?.name || '').startsWith('ㄴ'));
    if (orphanSub.length) {
      out.push({
        level: 'warn',
        title: '상위 항목 없이 시작하는 하위 항목',
        body: `'ㄴ'로 시작하는 항목이 첫 줄인 지출이 ${orphanSub.length}건 있습니다.`,
        items: orphanSub.map((e) => `${fmtDate(e.date)} ${e.vendor}`),
      });
    }

    const leftAfter = state.payments.filter((p) => {
      const m = memberById(p.memberId);
      return m && m.status === 'left' && m.left && p.period > ym(m.left) && p.state === 'paid';
    });
    if (leftAfter.length) {
      out.push({ level: 'warn', title: '탈퇴 이후 월 납부 기록', body: `${leftAfter.length}건이 있습니다. 이력에는 보존하되 월별 대상에서는 제외했습니다.` });
    }

    if (expenseTotalOf(state.expenses.find((e) => e.items.some((it) => it.unitPrice < 0)) || { items: [] }) !== 0) {
      out.push({
        level: 'info',
        title: '할인(음수 단가) 항목이 있습니다',
        body: "할인은 음수 금액 한 줄로 기록하고, 소계는 그 줄까지 더해 계산합니다. 원본 엑셀에서 할인 줄이 소계 범위에서 빠진 사례가 있어 자동 합계로 검증했습니다.",
      });
    }

    return out;
  }

  function snapshot() {
    return clone(state);
  }

  function reset() {
    state = seed();
    persist();
    return state;
  }

  return {
    get state() { return state; },
    settings,
    get session() { return session; },
    setRole, currentMember, isTreasurer, isViewer, canAccess, assertTreasurer,
    members, memberById, membersForPeriod, addMember, updateMember, leaveMember, approveMember, blockMember,
    payments, addPayment, updatePayment, removePayment,
    expenses, addExpense, updateExpense, removeExpense, attachReceipt, expenseTotal: expenseTotalOf,
    compute, duesFor, duesSummary, checks, snapshot, reset, persist,
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}
