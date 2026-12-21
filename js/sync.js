/**
 * 연결 모드 동기화 — 서버(Apps Script)가 원본, 기기는 화면·캐시.
 *
 *  - demo 모드에서는 아무 것도 하지 않는다(전부 기기 저장).
 *  - 쓰기는 먼저 서버에 보내고, 성공한 뒤에 기기 상태를 갱신한다.
 *    서버가 거부하면 화면에 이유를 보여 주고, 기기 상태는 서버에서 다시 읽어 맞춘다.
 *  - 로그인 토큰은 api 모듈 메모리에만 있다.
 */

export function mapServerState(data, prev) {
  const base = prev ? JSON.parse(JSON.stringify(prev)) : { meta: {}, settings: {}, members: [], events: [], payments: [], expenses: [], notices: [], rejections: [], handovers: [], bankAlerts: [] };
  base.meta = Object.assign({}, base.meta, data.meta || {});
  base.settings = Object.assign({}, base.settings, data.settings || {});
  base.members = data.members || [];
  base.events = data.events || [];
  base.payments = data.payments || [];
  base.expenses = data.expenses || [];
  base.notices = data.notices || [];
  base.rejections = data.rejections || [];
  base.handovers = data.handovers || [];
  base.bankAlerts = data.bankAlerts || [];
  if (data.viewer) base.viewer = data.viewer;
  return base;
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
