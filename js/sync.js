/**
 * 연결 모드 동기화 — 서버(Apps Script)가 원본, 기기는 화면·캐시.
 *
 *  - demo 모드에서는 아무 것도 하지 않는다(전부 기기 저장).
 *  - 쓰기는 먼저 서버에 보내고, 성공한 뒤에 기기 상태를 갱신한다.
 *    서버가 거부하면 화면에 이유를 보여 주고, 기기 상태는 서버에서 다시 읽어 맞춘다.
 *  - 로그인 토큰은 api 모듈 메모리에만 있다.
 */

import { sanitizeMemberChangeLogs } from './store.js';

function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function hasItemDiscountModel(e) {
  return !!e && (e.menus || []).some((m) => m && hasOwn(m, 'discount') && m.discount !== undefined);
}
function menuDiscountOf(m) {
  return m && hasOwn(m, 'discount') ? Math.max(0, Math.round(Number(m.discount) || 0)) : 0;
}

/** 지출 합계(서버 버전 호환용). opts.ignoreItemDiscount=true면 품목별 할인을 빼지 않은 금액을 구한다. */
function computedTotal(e, opts = {}) {
  const menus = e.menus || [];
  if (!menus.length) return Math.round(Number(e.totalOnly != null ? e.totalOnly : e.total) || 0);
  const itemModel = hasItemDiscountModel(e);
  let total = 0;
  menus.forEach((m) => {
    total += Math.round(Number(m.unitPrice) || 0) * (Number(m.qty) || 0);
    total += (m.options || []).reduce((os, o) => os + Math.round(Number(o.unitPrice) || 0) * (Number(o.qty) || 0), 0);
    if (!opts.ignoreItemDiscount && itemModel) total -= menuDiscountOf(m);
  });
  const legacyDiscount = itemModel ? 0 : (e.discountApplied === false ? 0 : Math.round(Number(e.discount) || 0));
  return total + Math.round(Number(e.deliveryFee) || 0) - legacyDiscount;
}

/**
 * 서버가 아직 내려주지 않는 값(지출 구분·품목별 할인 등)과 품목 없는 총액 기록,
 * 옵션 연결이 끊겨 합계가 어긋난 응답은 기기에 저장된 같은 기록으로 보존한다.
 * 서버 합계와 기기 합계가 같을 때만 품목을 되살려, 다른 편집을 덮지 않는다.
 * 구버전 Apps Script는 품목별 할인을 모르고 합계를 할인 전 금액으로 돌려주므로,
 * 그 경우(서버 합계 = 기기 할인 전 금액)에도 기기의 품목별 할인을 보존한다.
 */
function mergeExpenses(serverList, localList) {
  const localById = new Map((localList || []).map((e) => [String(e.id), e]));
  return (serverList || []).map((se) => {
    const e = Object.assign({}, se);
    const local = localById.get(String(e.id));
    if (!e.category && local && local.category) e.category = local.category;
    if (e.discountApplied === undefined && local && local.discountApplied !== undefined) {
      e.discountApplied = local.discountApplied;
    }
    const serverTotal = Math.round(Number(e.total) || 0);
    if (!(e.menus || []).length && serverTotal > 0) e.totalOnly = serverTotal;
    if (local && serverTotal > 0) {
      const localNet = computedTotal(local);
      const localGross = computedTotal(local, { ignoreItemDiscount: true });
      const matched = localNet === serverTotal || localGross === serverTotal;
      if (matched) {
        if (Number(local.totalOnly) > 0 && !(local.menus || []).length) {
          e.menus = [];
          e.totalOnly = Number(local.totalOnly);
          e.deliveryFee = 0;
          e.discount = 0;
          e.discountApplied = false;
        } else if ((local.menus || []).length
          && (computedTotal(e) !== localNet || (hasItemDiscountModel(local) && !hasItemDiscountModel(e)))) {
          e.menus = JSON.parse(JSON.stringify(local.menus));
          e.deliveryFee = local.deliveryFee || 0;
          e.discount = hasItemDiscountModel(local) ? 0 : (local.discount || 0);
          e.discountApplied = hasItemDiscountModel(local) ? false : local.discountApplied;
          e.totalOnly = 0;
          e.total = localNet;
          if (!e.category && local.category) e.category = local.category;
        }
      }
    }
    return e;
  });
}

export function mapServerState(data, prev) {
  const base = prev ? JSON.parse(JSON.stringify(prev)) : { meta: {}, settings: {}, members: [], events: [], payments: [], expenses: [], notices: [], rejections: [], handovers: [], bankAlerts: [] };
  base.meta = Object.assign({}, base.meta, data.meta || {});
  base.settings = Object.assign({}, base.settings, data.settings || {});
  base.members = mergeMembers(data.members || [], base.members || []);
  /* v0.4.10: 서버가 회원 변경 로그(settings.memberLogs)를 내려주면 기기 로그와 합친다. */
  const serverLogs = (data.settings && data.settings.memberLogs) || {};
  base.members.forEach((m) => {
    const remote = Array.isArray(serverLogs[m.id]) ? serverLogs[m.id] : [];
    const local = Array.isArray(m.changeLogs) ? m.changeLogs : [];
    if (remote.length || local.length) m.changeLogs = mergeChangeLogs(local, remote);
  });
  base.events = data.events || [];
  base.payments = (data.payments || []).map(normalizeServerPayment);
  base.expenses = mergeExpenses(data.expenses || [], base.expenses || []);
  base.notices = data.notices || [];
  base.rejections = data.rejections || [];
  base.handovers = data.handovers || [];
  /* v0.4.13: 서버는 은행알림 표준 열만 저장하므로, 카드 알림 원문에서 카드 뒤 4자리를 다시 채워 둔다. */
  base.bankAlerts = (data.bankAlerts || []).map((a) => {
    if (!a || a.cardLast4 || !a.text) return a;
    const m = /((?:체크|신용|직불|선불)?카드)\s*\(\s*(\d{4})\s*\)/.exec(String(a.text));
    if (!m) return a;
    return Object.assign({}, a, { cardLast4: m[2], cardLabel: `${m[1]}(${m[2]})` });
  });
  if (data.viewer) base.viewer = data.viewer;
  return base;
}

/**
 * 구버전 Apps Script는 입금 구분 '비정기'를 '정기'로 오해해서 내려준다.
 * 정기 입금은 배분 합계가 입금액과 같아야 하므로, 배분이 비어 있는 정기 입금은 비정기(other)로 바로잡는다.
 */
export function normalizeServerPayment(p) {
  if (p && p.kind === 'regular' && !((p.allocations || []).length)) return Object.assign({}, p, { kind: 'other' });
  return p;
}

/** 회원 변경 로그 합치기(같은 시각·내용은 한 번만, 시각 오름차순)
 * v0.4.11 보완: 기기 로그·서버 수신 로그 모두 같은 파트 로그 필터를 통과시켜
 * 마이그레이션 뒤에도 옛 파트 변경 이력이 되살아나지 않게 한다. */
export function mergeChangeLogs(a, b) {
  const seen = new Set();
  const out = [];
  [...sanitizeMemberChangeLogs(a).entries, ...sanitizeMemberChangeLogs(b).entries].forEach((entry) => {
    if (!entry || !entry.text) return;
    const k = `${entry.at}|${entry.type}|${entry.text}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(entry);
  });
  return out.sort((x, y) => String(x.at).localeCompare(String(y.at)));
}

/**
 * 구버전 Apps Script는 면제 기간(exemptFrom/exemptTo)을 내려주지 않는다.
 * 서버 응답에 exemptFrom 필드 자체가 없으면 기기에 남아 있는 면제 기간을 보존한다
 * (새 백엔드는 exemptFrom을 항상 내려주므로 그 때는 서버 값이 기준이다).
 * v0.4.10: 추가 면제 구간(exemptPeriods)과 직책·파트 변경(roleLocalAt)도 같은 원칙으로 보존한다.
 */
export function mergeMembers(serverList, localList) {
  const localById = new Map((localList || []).map((m) => [String(m.id), m]));
  return (serverList || []).map((sm) => {
    const m = Object.assign({}, sm);
    const local = localById.get(String(m.id));
    if (!hasOwn(m, 'exemptFrom') && local && local.exemptFrom) {
      m.exemptFrom = local.exemptFrom;
      m.exemptTo = local.exemptTo || null;
      m.exemptRegular = false;
    }
    if (!hasOwn(m, 'exemptPeriods') && local && Array.isArray(local.exemptPeriods) && local.exemptPeriods.length) {
      m.exemptPeriods = JSON.parse(JSON.stringify(local.exemptPeriods));
    }
    if (local && local.roleLocalAt && local.role && m.role !== local.role) {
      /* 구버전 백엔드는 역할 변경을 저장하지 않는다 — 기기에 남은 변경을 유지한다. */
      m.role = local.role;
      m.roleLocalAt = local.roleLocalAt;
    } else if (local && local.roleLocalAt && m.role === local.role) {
      m.roleLocalAt = local.roleLocalAt;
    }
    if (local && Array.isArray(local.changeLogs) && local.changeLogs.length) {
      m.changeLogs = mergeChangeLogs(m.changeLogs, local.changeLogs);
    }
    return m;
  });
}

export function createSync({ store, api, onError = () => {}, onData = () => {} }) {
  let enabled = false;
  let me = null;

  return {
    get enabled() { return enabled; },
    get me() { return me; },
    enable() { enabled = true; },
    disable() { enabled = false; },

    async login() {
      me = await api.post('me', {});
      return me;
    },

    /** 서버 상태를 받아 기기 상태를 교체한다(연결 모드의 원본). */
    async pull() {
      if (!enabled) return null;
      const data = await api.post('state', {});
      const next = mapServerState(data, store.state);
      store.replaceState(next);
      onData(next);
      return next;
    },

    /** 공통 쓰기: 서버 → 성공 시 기기 상태 갱신 */
    async write(action, payload) {
      if (!enabled) return null;
      try {
        const res = await api.post(action, payload);
        return res;
      } catch (e) {
        onError(e);
        try { await this.pull(); } catch (e2) { /* 재동기화 실패는 원 오류를 유지 */ }
        throw e;
      }
    },

    paymentSaved(p) { return this.write('payments.save', p); },
    paymentDeleted(id) { return this.write('payments.delete', { id }); },
    expenseSaved(e) { return this.write('expenses.save', e); },
    expenseDeleted(id) { return this.write('expenses.delete', { id }); },
    eventSaved(ev) { return this.write('events.save', ev); },
    eventDeleted(id) { return this.write('events.delete', { id }); },
    noticeSaved(n) { return this.write('notices.save', n); },
    noticeDeleted(id) { return this.write('notices.delete', { id }); },
    memberSaved(m) { return this.write('members.save', m); },
    memberApproved(id) { return this.write('members.approve', { id }); },
    memberRejected(id, reason) { return this.write('members.reject', { id, reason }); },
    memberLeft(id) { return this.write('members.leave', { id }); },
    receiptUploaded(expenseId, dataUrl, meta) { return this.write('receipts.upload', Object.assign({ expenseId, dataUrl }, meta)); },
    bankAlertSaved(a) { return this.write('bankAlerts.save', a); },
    bankAlertDeleted(key) { return this.write('bankAlerts.delete', { key }); },
    backupSnapshot() { return this.write('backup.snapshot', {}); },
  };
}
