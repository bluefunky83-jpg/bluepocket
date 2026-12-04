/**
 * 총무 인수인계 (A→B→C 연속 지원).
 *
 * 흐름
 *  1) begin    : 서버에 인수인계 락/버전 토큰을 만들고 현재 데이터 스냅샷을 읽는다.
 *  2) target   : 새 총무의 Google 계정(브라우저 drive.file 토큰)으로 새 Sheet + 영수증 폴더를 만든다.
 *  3) copy     : 스냅샷과 영수증 바이너리를 새 저장소에 쓴다.
 *  4) verify   : 행 수·합계·ID·참조·영수증 개수를 서버가 다시 읽어 대조한다.
 *  5) commit   : 검증이 끝난 뒤에만 저장 위치 포인터와 역할을 원자적으로 바꾼다.
 *               실패하면 기존 데이터·역할을 그대로 둔다(롤백).
 *
 * 이 모듈은 어떤 저장소에도 직접 쓰지 않고 adapter에 위임한다.
 *  - demo 모드: makeMockAdapter() — 메모리에서 같은 절차를 수행(검수·테스트).
 *  - 연결 모드: js/api.js의 createServerAdapter() — Apps Script + Drive/Sheets.
 */

export class HandoverError extends Error {
  constructor(message, stage, problems = []) {
    super(message);
    this.name = 'HandoverError';
    this.code = 'HANDOVER';
    this.stage = stage;
    this.problems = problems;
  }
}

function countSummary(state) {
  const payments = state.payments || [];
  const expenses = state.expenses || [];
  const income = payments.reduce((s, p) => s + Math.round(Number(p.amount) || 0), 0);
  const expense = expenses.reduce((s, e) => {
    const menu = (e.menus || []).reduce((a, m) => a + Math.round(Number(m.unitPrice) || 0) * (Number(m.qty) || 0)
      + (m.options || []).reduce((x, o) => x + Math.round(Number(o.unitPrice) || 0) * (Number(o.qty) || 0), 0), 0);
    return s + menu + Math.round(Number(e.deliveryFee) || 0) - Math.round(Number(e.discount) || 0);
  }, 0);
  return {
    members: (state.members || []).length,
    events: (state.events || []).length,
    payments: payments.length,
    expenses: expenses.length,
    notices: (state.notices || []).length,
    rejections: (state.rejections || []).length,
    receipts: expenses.filter((e) => e.receipt).length,
    income,
    expense,
    balance: income - expense,
  };
}

function sameSummary(a, b) {
  return Object.keys(a).every((k) => a[k] === b[k]);
}

/**
 * @param {object} opts
 *  - store: createStore() 결과
 *  - adapter: 위 adapter 계약 구현
 *  - toMemberId: 새 총무 멤버 ID
 *  - onStep(stepKey, status, detail)
 */
export async function runHandover({ store, adapter, toMemberId, onStep = () => {}, now = new Date() }) {
  store.assertTreasurer('총무 인수인계');
  const fromMemberId = store.currentMember().id;
  const target = store.memberById(toMemberId);
  if (!target) throw new HandoverError('새 총무를 찾을 수 없습니다', 'begin');
  if (target.id === fromMemberId) throw new HandoverError('본인에게는 인수인계할 수 없습니다', 'begin');
  if (target.status !== 'active') throw new HandoverError('활동 중인 멤버에게만 인수인계할 수 있습니다', 'begin');

  const snapshotState = store.snapshot();
  const before = countSummary(snapshotState);
  const versionToken = String(snapshotState.meta?.version || '1');
  const receipts = [];
  for (const e of snapshotState.expenses || []) {
    if (e.receipt) receipts.push({ expenseId: e.id, receipt: e.receipt });
  }

  let lock = null;
  let created = null;
  const steps = [];
  const step = (key, status, detail) => { steps.push({ key, status, detail: detail || '' }); onStep(key, status, detail); };

  try {
    step('begin', 'running');
    lock = await adapter.begin({ fromMemberId, toMemberId, versionToken, at: now.toISOString(), summary: before });
    step('begin', 'done');

    step('target', 'running');
    created = await adapter.createTarget({ toMember: target, fromMember: store.currentMember(), snapshot: snapshotState });
    step('target', 'done', created?.label || '');

    step('copy', 'running');
    const copied = await adapter.copy({ target: created, snapshot: snapshotState, receipts });
    step('copy', 'done', `${copied.payments}건 입금 · ${copied.expenses}건 지출 · 영수증 ${copied.receipts}건`);

    step('verify', 'running');
    const verify = await adapter.verify({ target: created, snapshot: snapshotState, expected: before, receipts });
    if (!verify.ok) throw new HandoverError('복사 검증에 실패해 인수인계를 중단했습니다', 'verify', verify.problems || []);
    const afterCopy = countSummary(store.snapshot());
    if (!sameSummary(before, afterCopy)) {
      throw new HandoverError('복사 중 데이터가 바뀌어 인수인계를 중단했습니다', 'verify', ['복사 중 변경 감지']);
    }
    step('verify', 'done', `행·합계·ID·영수증 ${verify.receipts}건 일치`);

    step('commit', 'running');
    const commit = await adapter.commit({ handoverId: lock.id, target: created, versionToken, fromMemberId, toMemberId, at: now.toISOString() });
    store.switchStorage({
      sheetId: commit.sheetId, receiptFolderId: commit.receiptFolderId,
      ownerEmail: commit.ownerEmail || target.email, fromMemberId, toMemberId,
      at: now.toISOString(), versionToken,
    });
    step('commit', 'done');

    step('revoke', 'running');
    const revoked = await adapter.revoke({ fromMemberId, toMemberId, handoverId: lock.id });
    step('revoke', 'done', revoked?.message || '이전 총무는 일반 멤버로 전환되어 쓰기 권한이 없습니다');

    return { ok: true, steps, from: fromMemberId, to: toMemberId, storage: store.state.meta.storage, count: before, revoked };
  } catch (err) {
    const stage = err.stage || (steps.find((s) => s.status === 'running')?.key) || 'begin';
    step(stage, 'failed', err.message);
    try { if (lock) await adapter.abort({ handoverId: lock.id, reason: err.message, stage }); } catch (e) { /* 롤백 실패는 기록만 */ }
    if (created && typeof adapter.discardTarget === 'function') {
      try { await adapter.discardTarget({ target: created }); } catch (e) { /* 새 저장소 정리 실패는 치명적이지 않다 */ }
    }
    const problems = err.problems || [];
    return {
      ok: false, stage, steps, problems,
      message: err.message,
      roleUnchanged: store.isTreasurer() && store.currentMember().id === fromMemberId,
      storageUnchanged: store.state.meta.storage?.sheetId === snapshotState.meta?.storage?.sheetId,
    };
  }
}

/* ------------------------------------------------------------------ */
/* 검수·테스트용 모의 adapter (실제 Drive/Sheets에 접근하지 않는다)      */
/* ------------------------------------------------------------------ */

export function makeMockAdapter(options = {}) {
  const failAt = options.failAt || null;      // 'target' | 'copy' | 'verify' | 'commit' | 'revoke'
  const tamper = !!options.tamper;            // 복사 데이터를 일부러 틀리게 만든다
  const stores = new Map();
  const logs = [];
  let seq = 0;

  return {
    logs,
    stores,
    async begin({ fromMemberId, toMemberId, versionToken }) {
      if (failAt === 'begin') throw new HandoverError('인수인계 시작 실패(모의)', 'begin');
      seq += 1;
      return { id: `H${seq}`, lockAt: new Date().toISOString(), versionToken, fromMemberId, toMemberId };
    },
    async createTarget({ toMember }) {
      if (failAt === 'target') throw new HandoverError('새 저장소를 만들지 못했습니다(모의)', 'target');
      const id = `TARGET-${toMember.id}-${seq}`;
      stores.set(id, { owner: toMember.email || toMember.name, snapshot: null, receipts: new Map() });
      logs.push({ op: 'createTarget', id });
      return { id, sheetId: `${id}-SHEET`, receiptFolderId: `${id}-FOLDER`, ownerEmail: toMember.email, label: `${toMember.name} 드라이브` };
    },
    async copy({ target, snapshot, receipts }) {
      if (failAt === 'copy') throw new HandoverError('데이터 복사 실패(모의)', 'copy');
      const box = stores.get(target.id);
      const clone = JSON.parse(JSON.stringify(snapshot));
      if (tamper && clone.payments.length) clone.payments[0].amount = Number(clone.payments[0].amount) + 1000;
      box.snapshot = clone;
      receipts.forEach((r) => box.receipts.set(r.expenseId, { width: r.receipt?.width || 0 }));
      logs.push({ op: 'copy', id: target.id, payments: clone.payments.length, receipts: receipts.length });
      return { payments: clone.payments.length, expenses: clone.expenses.length, receipts: receipts.length };
    },
    async verify({ target, expected }) {
      if (failAt === 'verify') throw new HandoverError('검증 실패(모의)', 'verify');
      const box = stores.get(target.id);
      if (!box || !box.snapshot) return { ok: false, problems: ['대상 저장소가 비어 있습니다'], receipts: 0 };
      const got = countSummary(box.snapshot);
      const problems = [];
      if (!sameSummary(expected, got)) {
        Object.keys(expected).forEach((k) => { if (expected[k] !== got[k]) problems.push(`${k}: 기대 ${expected[k]} / 실제 ${got[k]}`); });
      }
      const nonJpeg = [...box.receipts.keys()].filter((k) => !box.receipts.get(k) || box.receipts.get(k).width === undefined);
      if (nonJpeg.length) problems.push('영수증 무결성 오류: ' + nonJpeg.join(','));
      return { ok: problems.length === 0, problems, receipts: box.receipts.size };
    },
    async commit({ target, versionToken, toMemberId }) {
      if (failAt === 'commit') throw new HandoverError('전환 실패(모의)', 'commit');
      logs.push({ op: 'commit', id: target.id, toMemberId });
      return { sheetId: target.sheetId, receiptFolderId: target.receiptFolderId, ownerEmail: target.ownerEmail, versionToken };
    },
    async revoke({ fromMemberId, toMemberId }) {
      if (failAt === 'revoke') throw new HandoverError('권한 회수 실패(모의)', 'revoke');
      logs.push({ op: 'revoke', fromMemberId, toMemberId });
      return { revoked: true, message: '이전 총무 세션은 쓰기 요청에서 거부됩니다' };
    },
    async abort({ handoverId, reason }) { logs.push({ op: 'abort', handoverId, reason }); },
    async discardTarget({ target }) { stores.delete(target.id); logs.push({ op: 'discard', id: target.id }); },
  };
}
