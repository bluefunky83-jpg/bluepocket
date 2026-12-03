/**
 * 블루포켓 UI (1차 검수 빌드)
 * - 화면 렌더링, 이벤트 위임, 모달(바텀시트), 영수증 리사이즈, 내보내기.
 * - 쓰기 동작은 전부 store의 권한 가드를 거친다(총무가 아니면 FORBIDDEN).
 */

import { createStore, ROLES, PAYMENT_STATES, fmtWon, fmtDate, fmtPeriod, won } from './store.js';
import { buildLedgerWorkbook, buildJsonBackup } from './xlsx.js';
import { listFolder, sampleChildren, driveMode, modeLabel, clearCache, DEFAULT_FOLDER_ID } from './drive.js';

const store = createStore();
const app = document.getElementById('app');
const view = document.getElementById('view');
const gate = document.getElementById('gate');
const blocked = document.getElementById('blocked');
const sheet = document.getElementById('sheet');
const sheetBody = document.getElementById('sheet-body');
const sheetTitle = document.getElementById('sheet-title');
const backdrop = document.getElementById('sheet-backdrop');
const toastEl = document.getElementById('toast');

const Y = store.state.meta.year;
const NOW_PERIOD = `${Y}-12`;

/** 지출 탭은 최근 지출이 있는 달을 기본으로 연다(검수 시 빈 달이 먼저 보이지 않도록). */
function latestExpensePeriod() {
  const dates = store.expenses().map((e) => e.date).sort();
  return dates.length ? dates[dates.length - 1].slice(0, 7) : NOW_PERIOD;
}

const ui = {
  tab: 'home',
  period: { dues: NOW_PERIOD, expense: latestExpensePeriod() },
  musicPath: [],
  music: null,
  musicLoading: false,
};

let sheetCtx = {};

/* ------------------------------------------------------------------ */
/* 유틸                                                               */
/* ------------------------------------------------------------------ */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function money(n) { return fmtWon(n) + '원'; }
function signed(n) { return (n > 0 ? '+' : n < 0 ? '−' : '') + fmtWon(Math.abs(n)) + '원'; }
function ic(path, cls = '') {
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
}
const I = {
  chevL: '<path d="M15 5l-7 7 7 7"/>',
  chevR: '<path d="M9 5l7 7-7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h9A1.5 1.5 0 0 1 21 10v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V7.5Z"/>',
  file: '<path d="M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7l-4-4Z"/><path d="M14 3v4h4"/>',
  download: '<path d="M12 4v11"/><path d="M8 11l4 4 4-4"/><path d="M5 19h14"/>',
  camera: '<path d="M4 8.5h3l1.6-2h6.8L17 8.5h3v10H4v-10Z"/><circle cx="12" cy="13" r="3"/>',
  check: '<path d="M4.5 12.5l5 5 10-11"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  shield: '<path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3Z"/>',
  user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>',
  users: '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19c0-3.1 2.5-5.2 5.5-5.2s5.5 2.1 5.5 5.2"/><path d="M16 5.6a3 3 0 0 1 0 5.8"/><path d="M17.5 19c0-2.2-.8-3.9-2-5"/>',
  ban: '<circle cx="12" cy="12" r="8"/><path d="M6.5 17.5l11-11"/>',
  alert: '<path d="M12 4l9 16H3l9-16Z"/><path d="M12 10v4"/><path d="M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  edit: '<path d="M4 20h4l10-10-4-4L4 16v4Z"/><path d="M14 6l4 4"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  backup: '<path d="M12 4v10"/><path d="M8 10l4 4 4-4"/><path d="M4 18h16"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>',
  music: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  receipt: '<path d="M6 3h12v18l-3-2-2 2-2-2-3 2V3Z"/><path d="M9 8h6M9 12h4"/>',
  wallet: '<rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18"/><path d="M16.5 15h2"/>',
  handover: '<path d="M4 12h9"/><path d="M9 8l4 4-4 4"/><path d="M14 4h5v16h-5"/>',
  scale: '<path d="M5 12h14"/><circle cx="12" cy="12" r="8"/>',
  empty: '<path d="M4 7h16v13H4V7Z"/><path d="M4 7l3-3h10l3 3"/><path d="M9 13h6"/>',
};

function toast(msg, bad = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('bad', !!bad);
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

/* ------------------------------------------------------------------ */
/* 테마 / 배율                                                         */
/* ------------------------------------------------------------------ */

const SCALES = [{ k: 'auto', label: '자동' }, { k: '1.0', label: '100%' }, { k: '1.1', label: '110%' }, { k: '1.2', label: '120%' }, { k: '1.3', label: '130%' }];

function resolveScale(setting) {
  if (setting === 'auto') return window.innerWidth >= 768 ? 1.2 : 1.0;
  const n = parseFloat(setting);
  return n >= 0.5 && n <= 3 ? n : 1;
}

function applyScale(setting) {
  const s = SCALES.some((x) => x.k === setting) ? setting : 'auto';
  store.settings.set({ scale: s });
  const scale = resolveScale(s);
  document.documentElement.style.zoom = String(scale);
  document.documentElement.setAttribute('data-scale', s);
  const label = document.getElementById('scale-value');
  if (label) label.textContent = Math.round(scale * 100) + '%';
}

function stepScale(dir) {
  // '자동'은 화면 폭에 따라 100/120%가 되므로, 지금 보이는 배율에서 가장 가까운 다음 단계로 간다.
  const cur = store.settings.get().scale;
  const resolved = resolveScale(cur) * 100;
  const steps = [100, 110, 120, 130];
  const target = dir > 0
    ? steps.find((v) => v > resolved + 0.5)
    : [...steps].reverse().find((v) => v < resolved - 0.5);
  if (!target) { toast('더 조절할 수 없습니다'); return; }
  applyScale((target / 100).toFixed(1));
  toast(`화면 배율 ${target}%`);
}

function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  store.settings.set({ theme: t });
  document.documentElement.setAttribute('data-theme', t);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'light' ? '#f4f6fb' : '#060b16');
}

/* ------------------------------------------------------------------ */
/* 영수증 저장(IndexedDB)                                              */
/* ------------------------------------------------------------------ */

const idb = (() => {
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('no-idb'));
      const req = indexedDB.open('bluepocket', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('receipts')) db.createObjectStore('receipts');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function run(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('receipts', mode);
      const st = tx.objectStore('receipts');
      const r = fn(st);
      tx.oncomplete = () => resolve(r && r.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  return {
    put: (key, blob) => run('readwrite', (st) => st.put(blob, key)),
    get: (key) => run('readonly', (st) => st.get(key)),
    del: (key) => run('readwrite', (st) => st.delete(key)),
  };
})();

async function hydrateReceipts(root = document) {
  const imgs = root.querySelectorAll('img[data-receipt-id]');
  for (const img of imgs) {
    const id = img.getAttribute('data-receipt-id');
    try {
      const blob = await idb.get(id);
      if (blob) {
        img.src = URL.createObjectURL(blob);
        img.dataset.loaded = '1';
      } else if (img.dataset.sample === '1') {
        img.src = 'assets/sample-receipt.svg';
      }
    } catch (e) { /* 미리보기 실패는 무시 */ }
  }
}

/** 긴 변 500px 기준 리사이즈(비율 유지, JPEG 일반 화질) */
async function resizeForReceipt(file, targetWidth = 500, quality = 0.72) {
  const bitmap = await loadBitmap(file);
  const scale = Math.min(1, targetWidth / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
  return {
    blob,
    width: w,
    height: h,
    bytes: blob ? blob.size : 0,
    sourceWidth: bitmap.width,
    sourceHeight: bitmap.height,
    scale,
  };
}

function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file).catch(() => loadImage(file));
  }
  return loadImage(file);
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('이미지를 읽을 수 없습니다'));
    img.src = URL.createObjectURL(file);
  });
}

/* ------------------------------------------------------------------ */
/* 게이트 / 역할                                                       */
/* ------------------------------------------------------------------ */

const ROLE_ICON = { treasurer: I.shield, member: I.user, pending: I.user, blocked: I.ban };
const ROLE_SUB = {
  treasurer: '입금·지출 입력, 멤버 승인, 백업, 인수인계',
  member: '잔액·월별 현황·내역·악보함 조회',
  pending: '승인 전 화면(접근 차단) 확인',
  blocked: '탈퇴·차단 계정의 접근 차단 확인',
};

function renderGate() {
  const list = document.getElementById('role-list');
  list.innerHTML = Object.keys(ROLES).map((k) => {
    const r = ROLES[k];
    return `<button type="button" class="role-item ${k === 'treasurer' ? 'is-primary' : ''}" data-action="pick-role" data-role="${k}">
      <span class="role-ic">${ic(ROLE_ICON[k] || I.user)}</span>
      <span class="role-text"><strong>${esc(r.label)}</strong><span>${esc(ROLE_SUB[k] || '')}</span></span>
      <span class="role-go">${ic(I.chevR)}</span>
    </button>`;
  }).join('');
  document.getElementById('gate-version').textContent = store.state.meta.buildVersion;
}

function showGate() {
  gate.hidden = false;
  app.hidden = true;
  blocked.hidden = true;
  window.scrollTo(0, 0);
}

function enterRole(role) {
  store.setRole(role);
  gate.hidden = true;
  const ok = store.canAccess();
  app.hidden = !ok;
  blocked.hidden = ok;
  if (!ok) renderBlocked();
  else {
    render();
    window.scrollTo(0, 0);
  }
}

function renderBlocked() {
  const role = store.session.role;
  const isPending = role === 'pending';
  document.getElementById('blocked-title').textContent = isPending ? '승인 대기 중입니다' : '접근이 차단되었습니다';
  document.getElementById('blocked-text').textContent = isPending
    ? '총무가 가입을 승인하면 회비 현황과 악보함을 볼 수 있습니다. 승인 전에는 어떤 데이터도 내려가지 않습니다.'
    : '탈퇴·차단 처리된 계정입니다. 과거 납부 기록은 장부에 보존되지만, 이 계정으로는 열람할 수 없습니다.';
}

/* ------------------------------------------------------------------ */
/* 화면 렌더                                                            */
/* ------------------------------------------------------------------ */

const TABS = ['home', 'dues', 'expense', 'music', 'manage'];

function render() {
  if (!store.canAccess()) { renderBlocked(); return; }
  const role = store.session.role;
  document.getElementById('topbar-role').textContent = ROLES[role].label + (role === 'treasurer' ? ' · 관리 권한' : ' · 조회 전용');
  const strip = document.getElementById('preview-strip-text');
  strip.textContent = `검수용 미리보기 · 샘플 데이터 · ${ROLES[role].label}`;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === ui.tab));
  const fn = { home: renderHome, dues: renderDues, expense: renderExpense, music: renderMusic, manage: renderManage }[ui.tab];
  view.innerHTML = fn();
  hydrateReceipts();
  view.scrollTop = 0;
  window.scrollTo({ top: 0 });
}

function goTab(tab) {
  if (!TABS.includes(tab)) return;
  ui.tab = tab;
  render();
}

/* ---------------- 홈 ---------------- */
function renderHome() {
  const c = store.compute();
  const period = ui.period.dues;
  const sum = store.duesSummary(period);
  const monthInfo = c.months.find((m) => m.period === period) || { accrued: 0, used: 0, balance: c.balance };
  const treas = store.isTreasurer();
  const checks = store.checks();
  const recentExpenses = store.expenses().slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2);
  const recentPayments = store.payments().filter((p) => p.state === 'paid').slice().sort((a, b) => b.paidAt.localeCompare(a.paidAt)).slice(0, 3);
  const activeMembers = store.members().filter((m) => m.status === 'active');

  const chips = sum.rows.map((r) => {
    const cls = r.status === 'paid' ? 'paid' : r.status === 'absent' ? 'absent' : r.status === 'exempt' ? 'exempt' : 'unpaid';
    const label = r.status === 'paid' ? money(r.amount) : r.status === 'absent' ? '불참' : r.status === 'exempt' ? '해당없음' : '미납/미기록';
    return `<span class="chip ${cls} ${r.member.status === 'left' ? 'left' : ''}"><i></i>${esc(r.member.name)} ${esc(label)}</span>`;
  }).join('');

  const monthRows = c.months.filter((m) => m.accrued || m.used).map((m) => {
    const max = Math.max(1, ...c.months.map((x) => Math.max(x.accrued, x.used)));
    return `<button type="button" class="row" data-action="goto-month" data-month="${m.period}" style="background:none;border:0;border-bottom:1px solid var(--border);width:100%;text-align:left;cursor:pointer">
      <span class="row-main">
        <span class="row-title">${m.month}월</span>
        <span class="row-sub"><span>적립 ${money(m.accrued)}</span><span>사용 ${money(m.used)}</span></span>
      </span>
      <span class="row-amount ${m.balance < 0 ? 'neg' : ''}">${money(m.balance)}</span>
    </button>`;
  }).join('');

  return `
    <section class="section">
      <div class="hero">
        <div class="hero-label">${ic(I.wallet, 'h-ic')} 현재 잔액 <span class="badge badge-muted" style="margin-left:4px">${c.year}년</span></div>
        <div class="hero-balance num">${money(c.balance)}</div>
        <div class="hero-meta">
          <span class="pill pill-pos">수입 ${money(c.incomeTotal)}</span>
          <span class="pill pill-neg">지출 ${money(c.expenseTotal)}</span>
          <span class="pill pill-accent">${period.slice(5)}월 납부 ${sum.paid}/${sum.rows.length}</span>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat">
          <div class="stat-label">이번 달 적립</div>
          <div class="stat-value pos num">${money(monthInfo.accrued)}</div>
        </div>
        <div class="stat">
          <div class="stat-label">이번 달 사용</div>
          <div class="stat-value neg num">${money(monthInfo.used)}</div>
        </div>
        <div class="stat">
          <div class="stat-label">활동 멤버</div>
          <div class="stat-value num">${activeMembers.length}명</div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>${period.slice(5)}월 회비 현황</h2>
        <span class="hint">대상 ${sum.rows.length}명</span>
      </div>
      <div class="card">
        <div class="row" style="padding-top:0">
          <span class="row-main">
            <span class="row-title">납부 ${sum.paid}명 <span class="badge badge-muted">미납 ${sum.unpaid}</span> <span class="badge badge-muted">불참 ${sum.absent}</span></span>
            <span class="row-sub"><span>${fmtPeriod(period)}</span></span>
          </span>
          <span class="row-amount pos">${money(sum.amount)}</span>
        </div>
        <div class="progress"><i style="width:${sum.rows.length ? Math.round((sum.paid / sum.rows.length) * 100) : 0}%"></i></div>
        <div class="chips">${chips || '<span class="hint">이 달 대상 멤버가 없습니다.</span>'}</div>
        ${treas ? `<div class="btn-row" style="margin-top:12px">
          <button type="button" class="btn btn-soft btn-sm" data-action="add-payment" data-period="${period}">${ic(I.plus)}입금 기록</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="goto-tab" data-tab="dues">월별 전체 보기</button>
        </div>` : ''}
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>월별 흐름</h2><span class="hint">귀속 월 기준</span></div>
      <div class="card card-flat">${monthRows || '<div class="empty">기록이 없습니다.</div>'}</div>
    </section>

    <section class="section">
      <div class="section-head"><h2>최근 지출</h2><button type="button" class="link-btn" data-action="goto-tab" data-tab="expense">전체</button></div>
      <div class="card">
        ${recentExpenses.length ? recentExpenses.map((e) => `
          <div class="row">
            <span class="row-main">
              <span class="row-title">${esc(e.vendor)} ${e.receipt ? `<span class="badge badge-muted">영수증</span>` : ''}</span>
              <span class="row-sub"><span>${fmtDate(e.date)}</span><span>${e.items.length}개 항목</span></span>
            </span>
            <span class="row-amount neg num">${money(store.expenseTotal(e))}</span>
          </div>`).join('') : '<div class="empty">지출 기록이 없습니다.</div>'}
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>최근 입금</h2><button type="button" class="link-btn" data-action="goto-tab" data-tab="dues">전체</button></div>
      <div class="card">
        ${recentPayments.length ? recentPayments.map((p) => {
          const m = store.memberById(p.memberId);
          return `<div class="row">
            <span class="row-main">
              <span class="row-title">${esc(m ? m.name : p.memberId)} <span class="badge badge-accent">${p.period.slice(5)}월 귀속</span></span>
              <span class="row-sub"><span>입금 ${fmtDate(p.paidAt)}</span></span>
            </span>
            <span class="row-amount pos num">${money(p.amount)}</span>
          </div>`;
        }).join('') : '<div class="empty">입금 기록이 없습니다.</div>'}
      </div>
    </section>

    ${treas ? `
    <section class="section">
      <div class="section-head"><h2>데이터 점검</h2><button type="button" class="link-btn" data-action="open-sheet" data-sheet="checks">자세히</button></div>
      <div class="card">
        ${checks.length ? checks.slice(0, 2).map((ck) => `
          <div class="row">
            <span class="row-main">
              <span class="row-title">${esc(ck.title)}</span>
              <span class="row-sub"><span>${esc(ck.body).slice(0, 60)}…</span></span>
            </span>
            <span class="badge ${ck.level === 'danger' ? 'badge-neg' : ck.level === 'warn' ? 'badge-warn' : 'badge-muted'}">${ck.level === 'danger' ? '확인' : ck.level === 'warn' ? '주의' : '참고'}</span>
          </div>`).join('') : '<div class="empty">확인이 필요한 항목이 없습니다.</div>'}
      </div>
    </section>` : ''}
  `;
}

/* ---------------- 회비 ---------------- */
function monthNav(scope, extra = '') {
  const p = ui.period[scope];
  const m = Number(p.slice(5));
  const canPrev = m > 1;
  const canNext = m < 12;
  return `<div class="month-nav">
    <button type="button" class="icon-btn" data-action="month" data-scope="${scope}" data-dir="-1" ${canPrev ? '' : 'disabled'}>${ic(I.chevL)}</button>
    <div style="text-align:center">
      <div class="month-label">${Y}년 ${m}월</div>
      <small>${extra}</small>
    </div>
    <button type="button" class="icon-btn" data-action="month" data-scope="${scope}" data-dir="1" ${canNext ? '' : 'disabled'}>${ic(I.chevR)}</button>
  </div>`;
}

function renderDues() {
  const period = ui.period.dues;
  const sum = store.duesSummary(period);
  const treas = store.isTreasurer();
  const monthInfo = store.compute().months.find((m) => m.period === period);

  const rows = sum.rows.map((r) => {
    const badge = r.status === 'paid'
      ? `<span class="badge badge-pos">입금</span>`
      : r.status === 'absent'
        ? `<span class="badge badge-muted">불참</span>`
        : r.status === 'exempt'
          ? `<span class="badge badge-muted">해당없음(-)</span>`
          : `<span class="badge badge-warn">미납·미기록</span>`;
    const left = r.member.status === 'left' ? `<span class="badge badge-muted">탈퇴·이력</span>` : '';
    const sub = r.entries.length
      ? r.entries.map((e) => e.state === 'paid' ? `입금 ${fmtDate(e.paidAt)}` : PAYMENT_STATES[e.state]).join(' · ')
      : '기록 없음';
    return `<div class="row">
      <span class="row-main">
        <span class="row-title">${esc(r.member.name)} ${badge}${left}</span>
        <span class="row-sub"><span>${esc(sub)}</span>${r.status === 'paid' && r.entries.some((e) => e.period !== e.paidAt.slice(0, 7)) ? '<span class="badge badge-warn">입금월 다름</span>' : ''}</span>
      </span>
      <span class="row-amount ${r.status === 'paid' ? 'pos' : 'zero'} num">${r.status === 'paid' ? money(r.amount) : ''}</span>
      ${treas ? `<button type="button" class="icon-btn icon-btn-sm" data-action="edit-member-period" data-member="${r.member.id}" data-period="${period}" aria-label="수정">${ic(I.edit)}</button>` : ''}
    </div>`;
  }).join('');

  const yearRows = store.compute().months.map((m) => {
    const s = store.duesSummary(m.period);
    return `<button type="button" class="row" data-action="goto-month" data-month="${m.period}" style="background:none;border:0;border-bottom:1px solid var(--border);width:100%;text-align:left;cursor:pointer">
      <span class="row-main">
        <span class="row-title">${m.month}월 <span class="badge badge-muted">${s.paid}/${s.rows.length}명</span></span>
        <span class="row-sub"><span>적립 ${money(m.accrued)}</span></span>
      </span>
      <span class="row-amount ${m.balance < 0 ? 'neg' : ''} num">${money(m.balance)}</span>
    </button>`;
  }).join('');

  return `
    ${monthNav('dues', `당월 적립 ${money(monthInfo ? monthInfo.accrued : 0)}`)}
    <section class="section">
      <div class="card">
        <div class="row" style="padding-top:0">
          <span class="row-main">
            <span class="row-title">납부 ${sum.paid}명 / 대상 ${sum.rows.length}명</span>
            <span class="row-sub"><span>불참 ${sum.absent}</span><span>해당없음 ${sum.exempt}</span><span>미기록 ${sum.unpaid}</span></span>
          </span>
          <span class="row-amount pos num">${money(sum.amount)}</span>
        </div>
        <div class="progress"><i style="width:${sum.rows.length ? Math.round((sum.paid / sum.rows.length) * 100) : 0}%"></i></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>${Number(period.slice(5))}월 납부 명단</h2><span class="hint">귀속 월 ${period}</span></div>
      <div class="card">${rows || '<div class="empty">이 달 대상 멤버가 없습니다.</div>'}</div>
      <div class="callout" style="margin-top:10px">${ic(I.info)}<div>귀속 월과 실제 입금일을 따로 저장합니다. 같은 달에 여러 번 입금해도 월별 카드 하나로 모입니다. '해당없음(-)'과 '불참'은 청구 대상이 아니라는 뜻으로 구분해 보존합니다.</div></div>
      ${treas ? `<div class="fab-row"><button type="button" class="btn btn-primary btn-block" data-action="add-payment" data-period="${period}">${ic(I.plus)}입금 기록 추가</button></div>` : ''}
    </section>

    <section class="section">
      <div class="section-head"><h2>연간 요약</h2><span class="hint">월을 눌러 이동</span></div>
      <div class="card card-flat">${yearRows}</div>
      ${treas ? `
      <div class="section-head" style="margin-top:14px"><h2>개인 누계</h2><span class="hint">총무 화면에만 표시</span></div>
      <div class="card card-flat">
        ${store.compute().memberTotals.map((t) => `<div class="row">
          <span class="row-main"><span class="row-title">${esc(t.member.name)} ${t.member.status === 'left' ? '<span class="badge badge-muted">탈퇴</span>' : ''}</span><span class="row-sub"><span>${t.count}회 입금</span></span></span>
          <span class="row-amount num">${money(t.total)}</span>
        </div>`).join('')}
      </div>` : ''}
    </section>
  `;
}

/* ---------------- 지출 ---------------- */
function renderExpense() {
  const period = ui.period.expense;
  const treas = store.isTreasurer();
  const info = store.compute().months.find((m) => m.period === period);
  const list = store.expenses().filter((e) => e.date.slice(0, 7) === period).sort((a, b) => a.date.localeCompare(b.date));

  const cards = list.map((e) => {
    const items = e.items.map((it) => {
      const sub = it.name.startsWith('ㄴ');
      const sum = won(it.unitPrice) * (Number(it.qty) || 0);
      return `<div class="item ${sub ? 'sub' : ''}">
        <span class="item-name">${esc(it.name)}</span>
        <span class="item-calc num">${fmtWon(it.unitPrice)} × ${it.qty}</span>
        <span class="item-sum num ${sum < 0 ? 'neg' : ''}">${fmtWon(sum)}</span>
      </div>`;
    }).join('');
    const receipt = e.receipt
      ? `<div class="receipt-line">
           <img class="receipt-thumb" data-receipt-id="${esc(e.id)}" ${e.receipt.sample ? 'data-sample="1"' : ''} alt="영수증" src="${e.receipt.sample ? 'assets/sample-receipt.svg' : 'data:image/svg+xml;charset=utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E'}">
           <span>영수증 ${e.receipt.width || 500}px${e.receipt.bytes ? ` · ${Math.round(e.receipt.bytes / 1024)}KB` : ''}</span>
           ${treas ? `<button type="button" class="link-btn" data-action="open-receipt" data-id="${e.id}">보기/교체</button>` : ''}
         </div>`
      : treas ? `<button type="button" class="btn btn-ghost btn-sm" data-action="open-receipt" data-id="${e.id}">${ic(I.camera)}영수증 첨부</button>` : '<span class="hint">영수증 없음</span>';

    return `<div class="card">
      <div class="exp-head">
        <div style="flex:1;min-width:0">
          <div class="exp-vendor">${esc(e.vendor)}</div>
          <div class="exp-meta"><span>${fmtDate(e.date)}</span><span>${e.items.length}개 항목</span>${e.memo ? `<span>${esc(e.memo)}</span>` : ''}</div>
        </div>
        <div class="exp-total num">${money(store.expenseTotal(e))}</div>
      </div>
      <div class="items">${items}</div>
      <div class="exp-foot">
        ${receipt}
        ${treas ? `<div style="display:flex;gap:6px;flex:none">
          <button type="button" class="icon-btn icon-btn-sm" data-action="edit-expense" data-id="${esc(e.id)}" aria-label="수정">${ic(I.edit)}</button>
          <button type="button" class="icon-btn icon-btn-sm" data-action="delete-expense" data-id="${esc(e.id)}" aria-label="삭제">${ic(I.trash)}</button>
        </div>` : ''}
      </div>
    </div>`;
  }).join('');

  return `
    ${monthNav('expense', `사용 ${money(info ? info.used : 0)}`)}
    <section class="section">
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">당월 적립</div><div class="stat-value pos num">${money(info ? info.accrued : 0)}</div></div>
        <div class="stat"><div class="stat-label">당월 사용</div><div class="stat-value neg num">${money(info ? info.used : 0)}</div></div>
        <div class="stat"><div class="stat-label">누적 잔액</div><div class="stat-value num">${money(info ? info.balance : 0)}</div></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>지출 내역</h2><span class="hint">${list.length}건</span></div>
      ${cards || `<div class="card"><div class="empty">${ic(I.empty)}이 달 지출 기록이 없습니다.</div></div>`}
      ${treas ? `<div class="fab-row"><button type="button" class="btn btn-primary btn-block" data-action="add-expense" data-period="${period}">${ic(I.plus)}지출 기록 추가</button></div>` : ''}
    </section>
  `;
}

/* ---------------- 악보함 ---------------- */
function renderMusic() {
  const settings = store.settings.get();
  const mode = driveMode(settings);
  const path = ui.musicPath;
  const root = store.state.driveTree;

  if (!ui.music) {
    if (!ui.musicLoading) {
      ui.musicLoading = true;
      setTimeout(loadMusic, 0);
    }
    return `<section class="section"><div class="card"><div class="empty">${ic(I.music)}악보함을 불러오는 중…</div></div></section>`;
  }

  const nodes = ui.music.nodes;
  const crumbs = [`<button type="button" data-action="music-root">악보 &gt; 청바지밴드</button>`]
    .concat(path.map((p, i) => (i === path.length - 1
      ? `<span>${esc(p.name)}</span>`
      : `<button type="button" data-action="music-crumb" data-index="${i}">${esc(p.name)}</button>`))).join(' <span>/</span> ');

  const items = nodes.map((n) => {
    if (n.type === 'folder') {
      return `<button type="button" class="tree-item" data-action="music-open" data-id="${esc(n.id)}" data-name="${esc(n.name)}">
        <span class="tree-ic folder">${ic(I.folder)}</span>
        <span class="tree-main"><span class="tree-name">${esc(n.name)}</span><span class="tree-sub">폴더 · ${esc(n.modified || '')}</span></span>
        ${ic(I.chevR)}
      </button>`;
    }
    const body = `<span class="tree-ic">${ic(I.file)}</span>
      <span class="tree-main"><span class="tree-name">${esc(n.name)}</span><span class="tree-sub">${esc(shortMime(n.mime))}${n.size ? ' · ' + Math.round(n.size / 1024) + 'KB' : ''} · ${esc(n.modified || '')}</span></span>
      ${ic(I.download)}`;
    // 실제 파일은 앵커로 두어 브라우저 기본 다운로드를 그대로 쓴다(JS 우회 없음).
    return n.real && n.downloadUrl
      ? `<a class="tree-item" href="${esc(n.downloadUrl)}" rel="noopener" download>${body}</a>`
      : `<button type="button" class="tree-item" data-action="music-file" data-id="${esc(n.id)}" data-name="${esc(n.name)}" data-url="" data-real="0">${body}</button>`;
  }).join('');

  const notice = ui.music.notice
    ? `<div class="callout warn" style="margin-bottom:10px">${ic(I.alert)}<div>${esc(ui.music.notice)}</div></div>`
    : '';
  // 현재 폴더를 드라이브 웹에서 바로 연다(팝업 차단을 피해 실제 링크로 둔다).
  const currentFolderId = path.length ? path[path.length - 1].id : (mode === 'mock' ? store.state.driveTree.id : (settings.driveFolderId || DEFAULT_FOLDER_ID));
  const driveUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(currentFolderId)}`;

  return `
    <section class="section">
      <div class="section-head">
        <h2>악보함</h2>
        <span class="badge ${mode === 'mock' ? 'badge-warn' : 'badge-pos'}">${esc(modeLabel(mode))}</span>
      </div>
      <div class="card">
        <div class="crumbs">${crumbs}</div>
        ${notice}
        <div class="tree">${items || `<div class="empty">${ic(I.empty)}이 폴더가 비어 있습니다.</div>`}</div>
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button type="button" class="btn btn-ghost btn-sm" data-action="music-refresh">${ic(I.refresh)}새로고침</button>
        <a class="btn btn-ghost btn-sm" href="${driveUrl}" target="_blank" rel="noopener">${ic(I.folder)}드라이브에서 열기</a>
        ${store.isTreasurer() ? `<button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="drive">${ic(I.folder)}연결 설정</button>` : ''}
      </div>
      <div class="callout" style="margin-top:10px">${ic(I.info)}<div>앱 안에 미리보기 뷰어를 두지 않습니다. 파일을 누르면 브라우저 기본 다운로드로 저장됩니다. 총무가 드라이브에 새 곡 폴더를 올리면 목록에 그대로 나타납니다.</div></div>
    </section>
  `;
}

function shortMime(mime) {
  if (!mime) return '파일';
  if (mime.includes('pdf')) return 'PDF';
  if (mime.includes('image')) return '이미지';
  if (mime.includes('audio')) return '오디오';
  if (mime.includes('sheet')) return '스프레드시트';
  if (mime.includes('document')) return '문서';
  return mime.split('/').pop();
}

async function loadMusic() {
  const settings = store.settings.get();
  const path = ui.musicPath;
  const folderId = path.length ? path[path.length - 1].id : (settings.driveFolderId || DEFAULT_FOLDER_ID);
  const mode = driveMode(settings);

  try {
    if (mode === 'mock') {
      const nodes = path.length ? sampleChildren(store.state.driveTree, path.map((p) => p.id)) : sampleChildren(store.state.driveTree, []);
      ui.music = {
        nodes,
        mode,
        notice: ui.music && ui.music.notice ? ui.music.notice : '검수용 더미 드라이브 폴더입니다(실제 곡 아님). 파일을 누르면 실제로 내려받습니다. 실제 밴드 폴더는 관리 > 악보함 연결에서 Drive API 키 또는 Apps Script 주소를 넣으면 실시간으로 나옵니다.',
      };
    } else {
      const res = await listFolder(folderId, settings, store.state.driveTree);
      ui.music = { nodes: res.nodes, mode: res.mode, notice: res.notice };
    }
  } finally {
    ui.musicLoading = false;
    if (ui.tab === 'music') render();
  }
}

/* ---------------- 관리 ---------------- */
function renderManage() {
  const treas = store.isTreasurer();
  const c = store.compute();
  const settings = store.settings.get();
  const mode = driveMode(settings);
  const me = store.currentMember();
  const members = store.members();
  const pending = members.filter((m) => m.status === 'pending');
  const active = members.filter((m) => m.status === 'active');
  const left = members.filter((m) => m.status === 'left');
  const blockedM = members.filter((m) => m.status === 'blocked');
  const checks = store.checks();

  const memberRow = (m) => `<div class="row">
    <span class="row-main">
      <span class="row-title">${esc(m.name)}
        ${m.status === 'active' ? '<span class="badge badge-pos">활동</span>' : ''}
        ${m.status === 'left' ? '<span class="badge badge-muted">탈퇴·이력 유지</span>' : ''}
        ${m.status === 'pending' ? '<span class="badge badge-warn">승인 대기</span>' : ''}
        ${m.status === 'blocked' ? '<span class="badge badge-neg">차단</span>' : ''}
      </span>
      <span class="row-sub"><span>${esc(m.email || '')}</span><span>가입 ${fmtDate(m.joined)}</span>${m.left ? `<span>탈퇴 ${fmtDate(m.left)}</span>` : ''}</span>
    </span>
    <span style="display:flex;gap:5px;flex:none">
      ${m.status === 'pending' ? `<button type="button" class="btn btn-soft btn-sm" data-action="approve-member" data-id="${m.id}">승인</button>` : ''}
      ${m.status === 'active' ? `<button type="button" class="btn btn-ghost btn-sm" data-action="leave-member" data-id="${m.id}">탈퇴</button>` : ''}
      ${m.status === 'blocked' ? `<button type="button" class="btn btn-ghost btn-sm" data-action="approve-member" data-id="${m.id}">해제</button>` : ''}
      ${m.status !== 'blocked' ? `<button type="button" class="icon-btn icon-btn-sm" data-action="block-member" data-id="${m.id}" aria-label="차단">${ic(I.ban)}</button>` : ''}
    </span>
  </div>`;

  const scaleSeg = `<div class="seg" id="scale-seg">
    ${SCALES.map((s) => `<button type="button" class="${settings.scale === s.k ? 'on' : ''}" data-action="set-scale" data-scale="${s.k}">${s.label}</button>`).join('')}
  </div>`;

  return `
    <section class="section">
      <div class="card">
        <div class="row" style="padding-top:0">
          <span class="role-ic">${ic(treas ? I.shield : I.user)}</span>
          <span class="row-main">
            <span class="row-title">${esc(me.name)} <span class="badge ${treas ? 'badge-accent' : 'badge-muted'}">${ROLES[store.session.role].label}</span></span>
            <span class="row-sub"><span>${treas ? '입금·지출 입력, 멤버 승인, 백업, 인수인계' : '조회 전용 · 입력과 승인은 총무만'}</span></span>
          </span>
        </div>
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="switch-role">역할 전환(검수)</button>
        </div>
      </div>
    </section>

    ${treas ? `
    <section class="section">
      <div class="section-head"><h2>멤버 관리</h2><span class="hint">활동 ${active.length} · 대기 ${pending.length}</span></div>
      <div class="card">
        ${pending.length ? `<div class="callout warn" style="margin-bottom:8px">${ic(I.alert)}<div>승인 대기 ${pending.length}명. 승인하면 즉시 열람 권한이 생깁니다.</div></div>` : ''}
        ${members.map(memberRow).join('')}
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-soft btn-sm" data-action="open-sheet" data-sheet="add-member">${ic(I.plus)}멤버 추가</button>
        </div>
      </div>
      <div class="callout" style="margin-top:8px">${ic(I.info)}<div>탈퇴 처리하면 과거 납부·지출 기록은 그대로 보존되고, 다음 달부터 월별 납부 대상에서 빠지며 접근 권한이 회수됩니다.</div></div>
    </section>

    <section class="section">
      <div class="section-head"><h2>백업 · 내보내기</h2><span class="hint">총무 전용</span></div>
      <div class="card">
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-sm" data-action="export-xlsx">${ic(I.backup)}엑셀(XLSX) 내보내기</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="export-json">${ic(I.backup)}JSON 백업</button>
        </div>
        <div class="row" style="margin-top:8px">
          <span class="row-main"><span class="row-title">현재 값</span><span class="row-sub"><span>수입 ${money(c.incomeTotal)}</span><span>지출 ${money(c.expenseTotal)}</span><span>잔액 ${money(c.balance)}</span></span></span>
        </div>
        <div class="callout" style="margin-top:8px">${ic(I.info)}<div>XLSX는 기존 워크북의 두 시트(회비입금내역(전체) · 사용내역) 구조로 만들고, 멤버·백업정보 시트를 더합니다. 요약 3행은 앱 계산값, 상세 금액과 소계는 수식으로 남깁니다.</div></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>데이터 점검</h2><span class="hint">${checks.length}건</span></div>
      <div class="card">${checks.length ? checks.map((ck) => `
        <div class="row">
          <span class="row-main">
            <span class="row-title">${esc(ck.title)}</span>
            <span class="row-sub"><span>${esc(ck.body)}</span></span>
            ${ck.items ? `<span class="row-sub" style="margin-top:4px">${ck.items.map((it) => `<span class="badge badge-muted">${esc(it)}</span>`).join(' ')}</span>` : ''}
          </span>
          <span class="badge ${ck.level === 'danger' ? 'badge-neg' : ck.level === 'warn' ? 'badge-warn' : 'badge-muted'}">${ck.level === 'danger' ? '확인' : ck.level === 'warn' ? '주의' : '참고'}</span>
        </div>`).join('') : '<div class="empty">확인이 필요한 항목이 없습니다.</div>'}</div>
    </section>

    <section class="section">
      <div class="section-head"><h2>인수인계</h2><span class="hint">총무 교체</span></div>
      <div class="card">
        <div class="btn-row"><button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="handover">${ic(I.handover)}인수인계 절차 보기</button></div>
      </div>
    </section>` : `
    <section class="section">
      <div class="section-head"><h2>내 납부 이력</h2><span class="hint">${esc(me.name)}</span></div>
      <div class="card">
        ${store.payments().filter((p) => p.memberId === me.id).length ? store.payments().filter((p) => p.memberId === me.id).sort((a, b) => b.period.localeCompare(a.period)).map((p) => `<div class="row">
          <span class="row-main"><span class="row-title">${p.period.slice(5)}월 귀속 ${p.state === 'paid' ? '<span class="badge badge-pos">입금</span>' : `<span class="badge badge-muted">${PAYMENT_STATES[p.state]}</span>`}</span><span class="row-sub"><span>입금 ${fmtDate(p.paidAt)}</span></span></span>
          <span class="row-amount ${p.state === 'paid' ? 'pos' : 'zero'} num">${p.state === 'paid' ? money(p.amount) : ''}</span>
        </div>`).join('') : '<div class="empty">납부 기록이 없습니다.</div>'}
        <div class="callout" style="margin-top:8px">${ic(I.info)}<div>멤버 화면에서는 다른 멤버의 개인 누계를 보여 주지 않습니다. 개인 누계는 총무 화면에만 있습니다.</div></div>
      </div>
    </section>`}

    <section class="section">
      <div class="section-head"><h2>악보함 연결</h2><span class="badge ${mode === 'mock' ? 'badge-warn' : 'badge-pos'}">${esc(modeLabel(mode))}</span></div>
      <div class="card">
        <div class="kv"><dt>폴더</dt><dd class="mono">${esc(settings.driveFolderId)}</dd></div>
        <div class="btn-row" style="margin-top:10px">
          ${treas ? `<button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="drive">${ic(I.folder)}연결 설정</button>` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-action="music-refresh-manage">${ic(I.refresh)}캐시 비우기</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>화면 설정</h2><span class="hint">이 기기에 저장</span></div>
      <div class="card">
        <div class="field" style="margin-bottom:10px">
          <label>화면 배율</label>
          ${scaleSeg}
          <span class="hint">자동은 휴대폰 100%, 태블릿·PC 120%입니다. 고른 배율은 앱을 다시 열어도 유지됩니다.</span>
        </div>
        <div class="field" style="margin-bottom:0">
          <label>테마</label>
          <div class="seg">
            <button type="button" class="${settings.theme !== 'light' ? 'on' : ''}" data-action="set-theme" data-theme="dark">다크 (기본)</button>
            <button type="button" class="${settings.theme === 'light' ? 'on' : ''}" data-action="set-theme" data-theme="light">라이트</button>
          </div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>앱 정보</h2><span class="hint">${esc(store.state.meta.buildVersion)}</span></div>
      <div class="card">
        <div class="kv"><dt>앱</dt><dd>블루포켓 · ${esc(store.state.meta.band)}</dd></div>
        <div class="kv"><dt>빌드</dt><dd>${esc(store.state.meta.buildVersion)} (${esc(store.state.meta.buildDate)})</dd></div>
        <div class="kv"><dt>데이터</dt><dd>${store.state.meta.dataMode === 'sample' ? '샘플(가상) 데이터' : '실데이터'}</dd></div>
        <div class="kv"><dt>검수용</dt><dd>1차 검수 빌드 · 운영 배포 전</dd></div>
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="checklist">검수 체크리스트</button>
          ${treas ? `<button type="button" class="btn btn-danger btn-sm" data-action="reset-data">샘플 데이터 초기화</button>` : ''}
        </div>
      </div>
    </section>
  `;
}

/* ------------------------------------------------------------------ */
/* 바텀시트                                                            */
/* ------------------------------------------------------------------ */

function openSheet(title, html, ctx = {}) {
  sheetCtx = ctx;
  sheetTitle.textContent = title;
  sheetBody.innerHTML = html;
  sheet.hidden = false;
  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';
  hydrateReceipts(sheetBody);
}
function closeSheet() {
  sheet.hidden = true;
  backdrop.hidden = true;
  document.body.style.overflow = '';
  sheetCtx = {};
}

function periodOptions(selected) {
  return Array.from({ length: 12 }, (_, i) => {
    const p = `${Y}-${String(i + 1).padStart(2, '0')}`;
    return `<option value="${p}" ${p === selected ? 'selected' : ''}>${Y}년 ${i + 1}월</option>`;
  }).join('');
}

function memberOptions(period, selected) {
  const list = store.membersForPeriod(period);
  const extra = list.length ? '' : '<option value="">대상 멤버 없음</option>';
  return extra + list.map((m) => `<option value="${m.id}" ${m.id === selected ? 'selected' : ''}>${esc(m.name)}${m.status === 'left' ? ' (탈퇴)' : ''}</option>`).join('');
}

function openPaymentSheet({ payment, memberId, period }) {
  const isEdit = !!payment;
  const p = payment || { memberId: memberId || '', period: period || ui.period.dues, paidAt: new Date().toISOString().slice(0, 10), amount: 0, state: 'paid', memo: '' };
  const html = `
    <form data-form="payment" data-id="${esc(p.id || '')}">
      <div class="field">
        <label>멤버</label>
        <select name="memberId" required>${memberOptions(p.period, p.memberId)}</select>
      </div>
      <div class="field-row">
        <div class="field">
          <label>귀속 월</label>
          <select name="period" required>${periodOptions(p.period)}</select>
        </div>
        <div class="field">
          <label>실제 입금일</label>
          <input type="date" name="paidAt" value="${esc(p.paidAt)}" required>
        </div>
      </div>
      <div class="field">
        <label>상태</label>
        <select name="state">
          <option value="paid" ${p.state === 'paid' ? 'selected' : ''}>입금</option>
          <option value="exempt" ${p.state === 'exempt' ? 'selected' : ''}>해당없음 (-)</option>
          <option value="absent" ${p.state === 'absent' ? 'selected' : ''}>불참</option>
          <option value="blank" ${p.state === 'blank' ? 'selected' : ''}>미기록 (공란)</option>
        </select>
      </div>
      <div class="field">
        <label>금액</label>
        <input type="number" name="amount" inputmode="numeric" min="0" step="1" value="${p.amount || ''}" placeholder="예: 18000">
        <span class="hint">입금 상태에서만 금액을 반영합니다. '-'·불참은 0원으로 저장됩니다.</span>
      </div>
      <div class="field">
        <label>메모</label>
        <input type="text" name="memo" value="${esc(p.memo || '')}" placeholder="선택">
      </div>
      <div class="btn-row" style="margin-top:4px">
        <button type="submit" class="btn btn-primary">${isEdit ? '수정 저장' : '기록 추가'}</button>
        ${isEdit ? `<button type="button" class="btn btn-danger" data-action="delete-payment" data-id="${esc(p.id)}">삭제</button>` : ''}
      </div>
    </form>`;
  openSheet(isEdit ? '입금 기록 수정' : '입금 기록 추가', html, { kind: 'payment' });
}

function itemRowHtml(it, i) {
  return `<div class="exp-item" data-row="${i}" style="display:grid;grid-template-columns:minmax(0,1fr) 46px 84px 30px;gap:5px;margin-bottom:6px;align-items:center">
    <input type="text" name="item-name" value="${esc(it.name || '')}" placeholder="항목 (하위는 ㄴ )" style="font-size:13px;padding:9px 10px">
    <input type="number" name="item-qty" value="${it.qty ?? ''}" inputmode="numeric" min="0" step="1" placeholder="수량" style="font-size:13px;padding:9px 8px;text-align:right">
    <input type="number" name="item-price" value="${it.unitPrice ?? ''}" inputmode="numeric" step="1" placeholder="단가" style="font-size:13px;padding:9px 8px;text-align:right">
    <button type="button" class="icon-btn icon-btn-sm" data-action="item-remove" data-index="${i}" aria-label="항목 삭제">${ic(I.x)}</button>
  </div>`;
}

function openExpenseSheet({ expense, period }) {
  const isEdit = !!expense;
  const e = expense || { date: `${period || ui.period.expense}-01`, vendor: '', memo: '', items: [{ name: '', qty: 1, unitPrice: '' }], receipt: null };
  const rows = e.items.map(itemRowHtml).join('');
  const html = `
    <form data-form="expense" data-id="${esc(e.id || '')}">
      <div class="field-row">
        <div class="field"><label>날짜</label><input type="date" name="date" value="${esc(e.date)}" required></div>
        <div class="field"><label>집행처</label><input type="text" name="vendor" value="${esc(e.vendor || '')}" placeholder="예: 샘플치킨"></div>
      </div>
      <div class="field"><label>메모</label><input type="text" name="memo" value="${esc(e.memo || '')}" placeholder="선택"></div>

      <div class="field" style="margin-top:2px">
        <label>항목 <span class="hint">하위 옵션·배달비·할인은 이름을 'ㄴ'으로 시작</span></label>
        <div id="items-editor">${rows}</div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="item-add">${ic(I.plus)}항목 추가</button>
          <span class="badge badge-accent num" id="expense-total">합계 ${money(store.expenseTotal(e))}</span>
        </div>
      </div>

      <div class="field">
        <label>영수증</label>
        <div id="receipt-slot">${receiptSlotHtml(e.receipt)}</div>
      </div>

      <div class="btn-row" style="margin-top:6px">
        <button type="submit" class="btn btn-primary">${isEdit ? '수정 저장' : '지출 추가'}</button>
        ${isEdit ? `<button type="button" class="btn btn-danger" data-action="delete-expense" data-id="${esc(e.id)}">삭제</button>` : ''}
      </div>
    </form>`;
  openSheet(isEdit ? '지출 기록 수정' : '지출 기록 추가', html, { kind: 'expense', pendingReceipt: e.receipt || null });
}

function receiptSlotHtml(receipt) {
  if (receipt) {
    const src = receipt.previewUrl || (receipt.sample ? 'assets/sample-receipt.svg' : '');
    return `<div style="display:flex;gap:10px;align-items:center">
      <img src="${src}" alt="영수증 미리보기" style="width:52px;height:52px;object-fit:cover;border-radius:10px;border:1px solid var(--border);background:var(--surface-3)">
      <div style="flex:1;min-width:0">
        <div style="font-size:12px;font-weight:650">${receipt.width || 500}×${receipt.height || 0}px · ${Math.round((receipt.bytes || 0) / 1024)}KB</div>
        <div class="hint">가로 500px · JPEG 일반 화질${receipt.readable ? ' · 판독 확인됨' : ''}</div>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-action="receipt-clear">교체</button>
    </div>`;
  }
  return `<div style="display:flex;gap:8px;flex-wrap:wrap">
    <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
      ${ic(I.camera)}촬영
      <input type="file" accept="image/*" capture="environment" data-receipt-input style="position:absolute;inset:0;opacity:0;font-size:0">
    </label>
    <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
      ${ic(I.image || I.file)}갤러리
      <input type="file" accept="image/*" data-receipt-input style="position:absolute;inset:0;opacity:0;font-size:0">
    </label>
    <span class="hint" style="align-self:center">선택 즉시 가로 500px로 줄입니다</span>
  </div>`;
}

function openReceiptSheet(expenseId) {
  const e = store.expenses().find((x) => x.id === expenseId);
  if (!e) return;
  const html = `
    <div class="callout" style="margin-bottom:12px">${ic(I.info)}<div>영수증은 비공개 드라이브 폴더에 저장됩니다. 공개 링크는 만들지 않습니다. 가로 500px(비율 유지), JPEG 일반 화질로 줄여 올립니다.</div></div>
    <div id="receipt-slot">${receiptSlotHtml(e.receipt)}</div>
    <div class="btn-row" style="margin-top:14px">
      <button type="button" class="btn btn-primary" data-action="save-receipt">영수증 저장</button>
      <button type="button" class="btn btn-ghost" data-action="close-sheet">닫기</button>
    </div>`;
  openSheet('영수증', html, { kind: 'receipt', expenseId, pendingReceipt: e.receipt || null });
}

function askConfirm(message, okLabel, onOk) {
  const html = `<p style="font-size:13px;color:var(--text-2);line-height:1.65">${esc(message)}</p>
    <div class="btn-row" style="margin-top:16px">
      <button type="button" class="btn btn-danger" data-action="confirm-ok">${esc(okLabel)}</button>
      <button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button>
    </div>`;
  openSheet('확인', html, { kind: 'confirm', onOk });
}

function openDriveSheet() {
  const s = store.settings.get();
  const html = `
    <div class="callout" style="margin-bottom:12px">${ic(I.info)}<div>기본값은 샘플 목록입니다. 아래 중 하나를 넣으면 실제 드라이브 폴더를 읽습니다.</div></div>
    <div class="field">
      <label>Drive API 키 (공개 폴더용)</label>
      <input type="text" name="driveApiKey" value="${esc(s.driveApiKey)}" placeholder="AIza...">
      <span class="hint">Google Cloud에서 Drive API 사용 설정 후 만든 키. 링크 보기가 켜친 폴더만 읽습니다. 이 기기에만 저장됩니다.</span>
    </div>
    <div class="field">
      <label>Apps Script 웹앱 주소 (비공개 폴더용)</label>
      <input type="url" name="appsScriptUrl" value="${esc(s.appsScriptUrl)}" placeholder="https://script.google.com/macros/s/.../exec">
      <span class="hint">backend/Code.gs를 배포하면 총무 계정 권한으로 목록을 읽고, 로그인 확인도 서버에서 합니다.</span>
    </div>
    <div class="field">
      <label>폴더 ID</label>
      <input type="text" name="driveFolderId" value="${esc(s.driveFolderId)}" placeholder="1yWdSBtb...">
      <span class="hint">기본값은 검수용 더미 폴더입니다. 실제 밴드 폴더 ID는 <code>1KpLorvLLL8Fot901JD7uTEuhFxxCmebB</code>(악보 &gt; 청바지밴드)이며, 배포 후 이 칸에 넣으면 됩니다.</span>
    </div>
    <div class="btn-row">
      <button type="button" class="btn btn-primary" data-action="save-drive">저장</button>
      <button type="button" class="btn btn-ghost" data-action="test-drive">연결 확인</button>
    </div>
    <div id="drive-test" style="margin-top:12px"></div>`;
  openSheet('악보함 드라이브 연결', html, { kind: 'drive' });
}

function openHandoverSheet() {
  const html = `
    <ol class="note-list">
      <li>새 총무의 Google 계정을 확인합니다(개인 Gmail 권장).</li>
      <li>멤버 목록에서 새 총무를 <b>활동</b>으로 두고, 기존 총무 권한을 넘깁니다(서버 역할 변경).</li>
      <li>Google Sheets 장부 파일의 소유권을 새 총무 계정으로 이전합니다(공유 → 소유권 이전).</li>
      <li>영수증 폴더의 소유권도 새 총무 계정으로 이전합니다. 이전 전에는 두 계정이 모두 접근할 수 있습니다.</li>
      <li>XLSX·JSON 백업을 내려 새 총무에게 전달합니다(이중 보관).</li>
      <li>이전 총무 계정은 <b>탈퇴·이력 유지</b>로 바꿔 접근을 회수합니다. 과거 납부 기록은 남습니다.</li>
      <li>감사 로그에서 권한 변경 이력을 확인합니다.</li>
    </ol>
    <div class="callout warn" style="margin-top:12px">${ic(I.alert)}<div>소유권 이전은 Google 계정의 확인 절차가 필요합니다. 1차 검수 빌드에서는 절차만 제공하고, 실제 이전은 백엔드(Code.gs) 연결 후 총무 계정에서 실행합니다.</div></div>`;
  openSheet('총무 인수인계 절차', html, { kind: 'handover' });
}

function openChecksSheet() {
  const checks = store.checks();
  const html = checks.length ? checks.map((ck) => `
    <div class="card" style="margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
        <strong style="font-size:13.5px">${esc(ck.title)}</strong>
        <span class="badge ${ck.level === 'danger' ? 'badge-neg' : ck.level === 'warn' ? 'badge-warn' : 'badge-muted'}">${ck.level === 'danger' ? '확인' : ck.level === 'warn' ? '주의' : '참고'}</span>
      </div>
      <p style="font-size:12px;color:var(--text-2);margin-top:6px;line-height:1.6">${esc(ck.body)}</p>
      ${ck.items ? `<div class="chips">${ck.items.map((it) => `<span class="chip">${esc(it)}</span>`).join('')}</div>` : ''}
    </div>`).join('') : '<div class="empty">확인이 필요한 항목이 없습니다.</div>';
  openSheet('데이터 점검', html + `<div class="callout" style="margin-top:6px">${ic(I.info)}<div>원본에서 '-'·'불참'·공란이 섞여 있던 자리는 앱이 임의로 해석하지 않고 그대로 표시합니다.</div></div>`, { kind: 'checks' });
}

const CHECKLIST = [
  ['가상 데이터만 사용(실명·실금액 없음)', true],
  ['총무 화면: 개인 누계 표시', true],
  ['멤버 화면: 개인 누계·멤버 관리 비표시', true],
  ['귀속 월과 실제 입금일 분리', true],
  ['같은 달 여러 건 입금', true],
  ['-, 불참, 공란 구분 보존', true],
  ['탈퇴 · 이력 유지(대상 제외·권한 회수)', true],
  ['지출 하위 항목(ㄴ)·단가·수량·할인·소계', true],
  ['영수증 가로 500px 리사이즈 + 판독 확인', true],
  ['XLSX 내보내기(원본 워크북 구조)', true],
  ['화면 배율 100~130% 가로 넘침 없음', true],
  ['멤버 역할 직접 쓰기 차단(FORBIDDEN)', true],
  ['승인 대기·차단 접근 차단 화면', true],
  ['실기기 PWA 설치', false],
  ['Apps Script 백엔드 배포·실데이터 연결', false],
  ['악보함 실시간 목록(키/웹앱)', false],
  ['영수증 실제 업로드(비공개 드라이브)', false],
  ['iOS Safari·삼성 인터넷 확인', false],
];

function openChecklistSheet() {
  const html = CHECKLIST.map(([label, done]) => `
    <div class="row">
      <span class="row-main"><span class="row-title">${esc(label)}</span></span>
      <span class="badge ${done ? 'badge-pos' : 'badge-warn'}">${done ? '확인' : '미확인'}</span>
    </div>`).join('');
  openSheet('검수 체크리스트', `<div class="card" style="margin-bottom:10px">${html}</div>
    <div class="callout">${ic(I.info)}<div>'미확인'은 1차 빌드에서 시험하지 못한 항목입니다. 다음 단계에서 확인합니다.</div></div>`, { kind: 'checklist' });
}

function openAddMemberSheet() {
  const html = `
    <form data-form="member">
      <div class="field"><label>이름</label><input type="text" name="name" required placeholder="예: 홍길동"></div>
      <div class="field"><label>이메일 (Google 로그인)</label><input type="email" name="email" placeholder="예: name@gmail.com"></div>
      <div class="field"><label>가입일</label><input type="date" name="joined" value="${new Date().toISOString().slice(0, 10)}"></div>
      <div class="field">
        <label>상태</label>
        <select name="status"><option value="active">활동</option><option value="pending">승인 대기</option></select>
      </div>
      <button type="submit" class="btn btn-primary btn-block">멤버 추가</button>
    </form>`;
  openSheet('멤버 추가', html, { kind: 'member' });
}

function openScaleSheet() {
  const s = store.settings.get();
  const html = `
    <div class="seg">${SCALES.map((x) => `<button type="button" class="${s.scale === x.k ? 'on' : ''}" data-action="set-scale" data-scale="${x.k}">${x.label}</button>`).join('')}</div>
    <p class="hint" style="margin-top:10px">다른 멤버들이 글자를 크게 보도록 110~130%를 고를 수 있습니다. 고른 값은 이 기기에 저장됩니다(자동: 휴대폰 100%, 태블릿·PC 120%).</p>`;
  openSheet('화면 배율', html, { kind: 'scale' });
}

function openRoleSheet() {
  const html = `<div class="role-list">${Object.keys(ROLES).map((k) => `
    <button type="button" class="role-item" data-action="pick-role" data-role="${k}">
      <span class="role-ic">${ic(ROLE_ICON[k] || I.user)}</span>
      <span class="role-text"><strong>${esc(ROLES[k].label)}</strong><span>${esc(ROLE_SUB[k] || '')}</span></span>
      <span class="role-go">${ic(I.chevR)}</span>
    </button>`).join('')}</div>
    <div class="callout" style="margin-top:12px">${ic(I.info)}<div>역할을 바꾸면 화면과 권한이 즉시 바뀝니다. 승인 대기·차단 역할은 접근 차단 화면을 보여 줍니다.</div></div>`;
  openSheet('역할 전환 (검수용)', html, { kind: 'role' });
}

/* ------------------------------------------------------------------ */
/* 이벤트                                                              */
/* ------------------------------------------------------------------ */

document.addEventListener('click', async (e) => {
  const tabBtn = e.target.closest('.tab');
  if (tabBtn) { goTab(tabBtn.dataset.tab); return; }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;

  try {
    switch (a) {
      case 'pick-role':
        closeSheet();
        enterRole(el.dataset.role);
        return;
      case 'switch-role':
        openRoleSheet();
        return;
      case 'btn-blocked-switch':
        showGate();
        return;
      case 'goto-tab':
        goTab(el.dataset.tab);
        return;
      case 'goto-month': {
        const target = el.dataset.month;
        ui.period.dues = target;
        ui.period.expense = target;
        goTab(ui.tab === 'expense' ? 'expense' : 'dues');
        return;
      }
      case 'month': {
        const scope = el.dataset.scope;
        const p = ui.period[scope];
        const m = Number(p.slice(5)) + Number(el.dataset.dir);
        if (m < 1 || m > 12) return;
        ui.period[scope] = `${Y}-${String(m).padStart(2, '0')}`;
        render();
        return;
      }
      case 'set-scale':
        applyScale(el.dataset.scale);
        render();
        return;
      case 'set-theme':
        applyTheme(el.dataset.theme);
        render();
        return;
      case 'open-sheet': {
        const which = el.dataset.sheet;
        if (which === 'handover') openHandoverSheet();
        else if (which === 'checks') openChecksSheet();
        else if (which === 'drive') openDriveSheet();
        else if (which === 'add-member') openAddMemberSheet();
        else if (which === 'checklist') openChecklistSheet();
        return;
      }
      case 'close-sheet':
        closeSheet();
        return;
      case 'add-payment':
        openPaymentSheet({ period: el.dataset.period || ui.period.dues });
        return;
      case 'edit-payment': {
        const p = store.payments().find((x) => x.id === el.dataset.id);
        if (p) openPaymentSheet({ payment: p });
        return;
      }
      case 'edit-member-period': {
        const memberId = el.dataset.member;
        const period = el.dataset.period;
        const existing = store.payments().find((p) => p.memberId === memberId && p.period === period);
        if (existing) openPaymentSheet({ payment: existing });
        else openPaymentSheet({ memberId, period });
        return;
      }
      case 'delete-payment':
        askConfirm('이 입금 기록을 삭제할까요? 되돌릴 수 없습니다.', '삭제', () => {
          store.removePayment(el.dataset.id);
          toast('삭제했습니다');
          render();
        });
        return;
      case 'add-expense':
        openExpenseSheet({ period: el.dataset.period || ui.period.expense });
        return;
      case 'edit-expense': {
        const ex = store.expenses().find((x) => x.id === el.dataset.id);
        if (ex) openExpenseSheet({ expense: ex });
        return;
      }
      case 'delete-expense':
        askConfirm('이 지출 기록을 삭제할까요? 되돌릴 수 없습니다.', '삭제', () => {
          store.removeExpense(el.dataset.id);
          toast('삭제했습니다');
          render();
        });
        return;
      case 'item-add': {
        const wrap = document.getElementById('items-editor');
        if (!wrap) return;
        const idx = wrap.querySelectorAll('.exp-item').length;
        wrap.insertAdjacentHTML('beforeend', itemRowHtml({ name: '', qty: 1, unitPrice: '' }, idx));
        return;
      }
      case 'item-remove': {
        const wrap = document.getElementById('items-editor');
        const rows = wrap.querySelectorAll('.exp-item');
        if (rows.length <= 1) { toast('항목은 1개 이상 필요합니다', true); return; }
        rows[Number(el.dataset.index)].remove();
        renumberItems();
        updateExpenseTotal();
        return;
      }
      case 'open-receipt':
        openReceiptSheet(el.dataset.id);
        return;
      case 'receipt-clear': {
        const slot = document.getElementById('receipt-slot');
        sheetCtx.pendingReceipt = null;
        if (slot) slot.innerHTML = receiptSlotHtml(null);
        return;
      }
      case 'music-open': {
        ui.musicPath = ui.musicPath.concat([{ id: el.dataset.id, name: el.dataset.name }]);
        ui.music = null;
        render();
        return;
      }
      case 'music-crumb':
        ui.musicPath = ui.musicPath.slice(0, Number(el.dataset.index) + 1);
        ui.music = null;
        render();
        return;
      case 'music-root':
        ui.musicPath = [];
        ui.music = null;
        render();
        return;
      case 'music-refresh':
        clearCache();
        ui.music = null;
        render();
        toast('목록을 새로 불러옵니다');
        return;
      case 'music-file': {
        const url = el.dataset.url;
        if (!url) return;
        if (el.dataset.real !== '1') {
          toast('샘플 항목입니다. 실제 드라이브 폴더를 연결하면 내려받을 수 있습니다.', true);
          return;
        }
        // 같은 탭에서 내려받기: uc?export=download 는 첨부로 응답하므로 화면은 그대로 남는다.
        const aEl = document.createElement('a');
        aEl.href = url;
        aEl.setAttribute('download', el.dataset.name || '');
        aEl.rel = 'noopener';
        document.body.appendChild(aEl);
        aEl.click();
        aEl.remove();
        toast('브라우저 기본 다운로드로 저장합니다');
        return;
      }
      case 'music-open-drive': {
        const node = ui.musicPath.length ? ui.musicPath[ui.musicPath.length - 1] : null;
        const folderId = node ? node.id : (store.settings.get().driveFolderId || DEFAULT_FOLDER_ID);
        const url = ui.music && ui.music.mode === 'mock' && !node
          ? `https://drive.google.com/drive/folders/${store.state.driveTree.id}`
          : `https://drive.google.com/drive/folders/${folderId}`;
        window.open(url, '_blank', 'noopener');
        return;
      }
      case 'music-refresh-manage':
        clearCache();
        toast('악보함 캐시를 비웠습니다');
        return;
      case 'approve-member':
        store.approveMember(el.dataset.id);
        toast('승인했습니다. 이제 열람할 수 있습니다');
        render();
        return;
      case 'leave-member':
        askConfirm('탈퇴 처리할까요? 과거 기록은 보존되고, 이후 월 대상에서 빠집니다.', '탈퇴 처리', () => {
          store.leaveMember(el.dataset.id, new Date().toISOString().slice(0, 10));
          toast('탈퇴 처리했습니다 (이력 유지)');
          render();
        });
        return;
      case 'block-member':
        askConfirm('이 멤버의 접근을 차단할까요?', '차단', () => {
          store.blockMember(el.dataset.id);
          toast('차단했습니다');
          render();
        });
        return;
      case 'export-xlsx': {
        const c = store.compute();
        const bytes = buildLedgerWorkbook({
          members: store.members(), payments: store.payments(), expenses: store.expenses(),
          meta: store.state.meta, computed: c,
        });
        const name = `블루포켓_장부_${Y}${String(new Date().getMonth() + 1).padStart(2, '0')}${String(new Date().getDate()).padStart(2, '0')}_${store.state.meta.dataMode === 'sample' ? '샘플' : '실데이터'}.xlsx`;
        downloadBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
        toast('XLSX를 내려받았습니다');
        return;
      }
      case 'export-json': {
        const c = store.compute();
        const text = buildJsonBackup(store.state, c);
        downloadBlob(new Blob([text], { type: 'application/json' }), `블루포켓_백업_${Y}.json`);
        toast('JSON 백업을 내려받았습니다');
        return;
      }
      case 'reset-data':
        askConfirm('샘플 데이터를 처음 상태로 되돌릴까요? 이 기기의 입력이 사라집니다.', '초기화', () => {
          store.reset();
          ui.music = null;
          toast('초기화했습니다');
          render();
        });
        return;
      case 'confirm-ok': {
        const fn = sheetCtx.onOk;
        closeSheet();
        if (fn) fn();
        return;
      }
      case 'save-receipt': {
        if (!sheetCtx.pendingReceipt || !sheetCtx.expenseId) return;
        const r = sheetCtx.pendingReceipt;
        store.attachReceipt(sheetCtx.expenseId, {
          width: r.width, height: r.height, bytes: r.bytes, capturedAt: r.capturedAt, readable: !!r.readable,
        });
        if (r.blob) { try { await idb.put(sheetCtx.expenseId, r.blob); } catch (err) {} }
        closeSheet();
        toast('영수증을 첨부했습니다');
        render();
        return;
      }
      case 'save-drive': {
        const body = sheetBody;
        const patch = {
          driveApiKey: body.querySelector('[name="driveApiKey"]').value.trim(),
          appsScriptUrl: body.querySelector('[name="appsScriptUrl"]').value.trim(),
          driveFolderId: body.querySelector('[name="driveFolderId"]').value.trim() || DEFAULT_FOLDER_ID,
        };
        store.settings.set(patch);
        clearCache();
        ui.music = null;
        closeSheet();
        toast('저장했습니다. 악보함을 다시 엽니다');
        goTab('music');
        return;
      }
      case 'test-drive': {
        const body = sheetBody;
        const probe = {
          driveApiKey: body.querySelector('[name="driveApiKey"]').value.trim(),
          appsScriptUrl: body.querySelector('[name="appsScriptUrl"]').value.trim(),
          driveFolderId: body.querySelector('[name="driveFolderId"]').value.trim() || DEFAULT_FOLDER_ID,
        };
        const out = document.getElementById('drive-test');
        out.innerHTML = `<div class="callout">${ic(I.info)}<div>확인 중…</div></div>`;
        const res = await listFolder(probe.driveFolderId, probe, store.state.driveTree);
        out.innerHTML = res.failed || res.mode === 'mock'
          ? `<div class="callout warn">${ic(I.alert)}<div>${esc(res.notice || '연결되지 않았습니다.')}</div></div>`
          : `<div class="callout">${ic(I.check)}<div>연결됨 · ${res.nodes.length}개 항목을 읽었습니다.</div></div>`;
        return;
      }
      default:
        return;
    }
  } catch (err) {
    if (err && err.code === 'FORBIDDEN') { toast(err.message, true); return; }
    toast(err.message || '처리하지 못했습니다', true);
  }
});

/* 영수증 입력 */
document.addEventListener('change', async (e) => {
  const input = e.target.closest('[data-receipt-input]');
  if (!input) return;
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const r = await resizeForReceipt(file);
    const previewUrl = URL.createObjectURL(r.blob);
    sheetCtx.pendingReceipt = {
      width: r.width, height: r.height, bytes: r.bytes,
      sourceWidth: r.sourceWidth, sourceHeight: r.sourceHeight,
      capturedAt: new Date().toISOString(),
      previewUrl,
      blob: r.blob,
      readable: false,
    };
    const slot = document.getElementById('receipt-slot');
    const warn = r.sourceWidth < 500
      ? `<div class="callout warn" style="margin-top:8px">${ic(I.alert)}<div>원본 가로가 500px보다 작아 확대하지 않고 그대로 저장합니다. 글자가 흐리면 다시 촬영하세요.</div></div>`
      : r.bytes < 25000
        ? `<div class="callout warn" style="margin-top:8px">${ic(I.alert)}<div>압축 결과가 작습니다(${Math.round(r.bytes / 1024)}KB). 글자가 뭉개졌는지 확인하세요.</div></div>`
        : '';
    if (slot) {
      slot.innerHTML = `<div style="display:flex;gap:10px;align-items:center">
        <img src="${previewUrl}" alt="영수증 미리보기" style="width:64px;height:64px;object-fit:cover;border-radius:10px;border:1px solid var(--border)">
        <div style="flex:1;min-width:0">
          <div style="font-size:12px;font-weight:650">${r.width}×${r.height}px · ${Math.round(r.bytes / 1024)}KB</div>
          <div class="hint">원본 ${r.sourceWidth}×${r.sourceHeight} → 가로 500px 기준</div>
        </div>
      </div>
      <label class="check" style="margin-top:10px"><input type="checkbox" id="readable-check"><span>확대했을 때 금액과 상호가 읽힙니다 (판독 확인)</span></label>
      ${warn}`;
    }
    document.getElementById('readable-check')?.addEventListener('change', (ev) => {
      if (sheetCtx.pendingReceipt) sheetCtx.pendingReceipt.readable = ev.target.checked;
    });
  } catch (err) {
    toast('이미지를 처리하지 못했습니다: ' + err.message, true);
  }
});

/* 폼 제출 */
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const kind = form.dataset.form;
  try {
    if (kind === 'payment') {
      const fd = new FormData(form);
      const payload = {
        memberId: fd.get('memberId'),
        period: fd.get('period'),
        paidAt: fd.get('paidAt'),
        state: fd.get('state'),
        amount: fd.get('amount') ? Number(fd.get('amount')) : 0,
        memo: fd.get('memo'),
      };
      const id = form.dataset.id;
      if (id) store.updatePayment(id, payload);
      else store.addPayment(payload);
      closeSheet();
      toast('저장했습니다');
      render();
    } else if (kind === 'expense') {
      const fd = new FormData(form);
      const items = Array.from(form.querySelectorAll('.exp-item')).map((row) => ({
        name: row.querySelector('[name="item-name"]').value,
        qty: Number(row.querySelector('[name="item-qty"]').value) || 0,
        unitPrice: Number(row.querySelector('[name="item-price"]').value) || 0,
      })).filter((it) => it.name.trim());
      const payload = {
        date: fd.get('date'),
        vendor: fd.get('vendor'),
        memo: fd.get('memo'),
        items,
        receipt: sheetCtx.pendingReceipt
          ? {
            width: sheetCtx.pendingReceipt.width,
            height: sheetCtx.pendingReceipt.height,
            bytes: sheetCtx.pendingReceipt.bytes,
            capturedAt: sheetCtx.pendingReceipt.capturedAt,
            readable: !!sheetCtx.pendingReceipt.readable,
          }
          : null,
      };
      let saved;
      if (form.dataset.id) saved = store.updateExpense(form.dataset.id, payload);
      else saved = store.addExpense(payload);
      if (sheetCtx.pendingReceipt && sheetCtx.pendingReceipt.blob) {
        try { await idb.put(saved.id, sheetCtx.pendingReceipt.blob); } catch (err) { /* 미리보기에서는 저장 실패 허용 */ }
      } else if (sheetCtx.pendingReceipt && !sheetCtx.pendingReceipt.blob) {
        saved.receipt = Object.assign({}, saved.receipt, { sample: true });
        store.persist();
      }
      closeSheet();
      toast('저장했습니다');
      render();
    } else if (kind === 'member') {
      const fd = new FormData(form);
      store.addMember({
        name: fd.get('name'),
        email: fd.get('email'),
        joined: fd.get('joined'),
        status: fd.get('status'),
      });
      closeSheet();
      toast('멤버를 추가했습니다');
      render();
    }
  } catch (err) {
    toast(err.code === 'FORBIDDEN' ? err.message : (err.message || '저장하지 못했습니다'), true);
  }
});

/* 입력 중 합계 갱신 */
document.addEventListener('input', (e) => {
  if (e.target.closest('#items-editor')) updateExpenseTotal();
});

function renumberItems() {
  const wrap = document.getElementById('items-editor');
  if (!wrap) return;
  wrap.querySelectorAll('.exp-item').forEach((row, i) => {
    row.dataset.row = String(i);
    const btn = row.querySelector('[data-action="item-remove"]');
    if (btn) btn.dataset.index = String(i);
  });
}

function updateExpenseTotal() {
  const wrap = document.getElementById('items-editor');
  const label = document.getElementById('expense-total');
  if (!wrap || !label) return;
  const total = Array.from(wrap.querySelectorAll('.exp-item')).reduce((s, row) => {
    const qty = Number(row.querySelector('[name="item-qty"]').value) || 0;
    const price = Number(row.querySelector('[name="item-price"]').value) || 0;
    return s + qty * price;
  }, 0);
  label.textContent = `합계 ${money(total)}`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

document.getElementById('sheet-close').addEventListener('click', closeSheet);
backdrop.addEventListener('click', closeSheet);
document.getElementById('btn-theme').addEventListener('click', () => {
  const cur = store.settings.get().theme;
  applyTheme(cur === 'light' ? 'dark' : 'light');
  render();
});
document.getElementById('btn-switch-role').addEventListener('click', openRoleSheet);
document.getElementById('btn-blocked-switch').addEventListener('click', showGate);
document.getElementById('scale-value').addEventListener('click', openScaleSheet);
document.querySelectorAll('[data-scale-step]').forEach((btn) => {
  btn.addEventListener('click', () => stepScale(Number(btn.dataset.scaleStep)));
});

/* 창 폭이 바뀌면 '자동' 배율을 다시 계산 */
let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (store.settings.get().scale !== 'auto') return;
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  applyScale('auto');
});

/* 미리보기용 디버그 훅 — 비총무 상태에서 직접 쓰기를 시도해 서버(스토어) 가드를 확인한다 */
window.__bp = {
  store,
  tryUnauthorizedWrite() {
    try {
      store.addPayment({ memberId: 'M01', period: '2026-12', paidAt: '2026-12-05', amount: 10000, state: 'paid' });
      return 'ALLOWED (권한 가드 없음 — 문제)';
    } catch (e) {
      return e.code === 'FORBIDDEN' ? 'DENIED:FORBIDDEN' : 'ERROR:' + e.message;
    }
  },
};

/* ------------------------------------------------------------------ */
/* 부트                                                               */
/* ------------------------------------------------------------------ */

function boot() {
  const s = store.settings.get();
  applyTheme(s.theme);
  applyScale(s.scale);
  renderGate();
  showGate();

  // 검수 편의: 주소에 ?role=treasurer 처럼 붙이면 게이트를 건너뛴다.
  const params = new URLSearchParams(location.search);
  const role = params.get('role');
  if (role && ROLES[role]) {
    enterRole(role);
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }

  const bootEl = document.getElementById('boot');
  setTimeout(() => {
    bootEl.classList.add('out');
    setTimeout(() => { bootEl.hidden = true; }, 320);
  }, 240);
}

boot();
