/**
 * 블루포켓 UI (2차 수정 빌드 v0.3.0)
 * - 승인/차단 문구, 생일 제거, 홈 잔액 2줄, 월 기준 회비 아코디언, 특별모임 참석자 상세,
 *   공지 인라인 아코디언, 현 총무 탈퇴 차단, 가입 거절 이력, 인수인계·백업/복원.
 * - 쓰기 동작은 전부 store의 권한 가드를 거친다(총무가 아니면 FORBIDDEN).
 * - 저장 실패는 숨기지 않고 화면에 보여 준다(PERSIST).
 */

import {
  createStore, ROLES, ROLE_OPTIONS, fmtWon, fmtDate, fmtPeriod, won,
  kstToday, kstDateStr, kstPeriod, monthLabel, expenseCategoryLabel,
} from './store.js';
import { buildLedgerWorkbook, buildJsonBackup } from './xlsx.js';
import { listFolder, sampleChildren, driveMode, clearCache, DEFAULT_FOLDER_ID, parseFolderId } from './drive.js';
import { buildBackupZip, validateSnapshot, restoreFromZip, applyRestored, buildSnapshot } from './backup.js';
import { runHandover, makeMockAdapter } from './handover.js';
import { bootConfig, isConnected, GoogleAuth, ApiClient, createServerAdapter, setConfig } from './api.js';
import { createSync } from './sync.js';
import { enablePush, pushState } from './push.js';
import { blockedCopy, annualRows, showWithdrawButton } from './view-model.js';

const store = createStore();
const CONN = bootConfig();
const CONNECTED = isConnected(CONN) && !!CONN.clientId;
const auth = CONNECTED ? new GoogleAuth(CONN, { onChange: () => {} }) : null;
const api = CONNECTED ? new ApiClient(CONN, auth, {
  onAuthRequired: () => { try { auth.signOut(); } catch (e) {} toast('로그인이 만료되었습니다. 다시 로그인해 주세요.', true); showGate(); },
}) : null;
const sync = CONNECTED ? createSync({
  store, api,
  onError: (err) => toast(err.message || '서버에 저장하지 못했습니다', true),
  onData: () => { try { render(); } catch (e) {} },
}) : null;
const app = document.getElementById('app');
const view = document.getElementById('view');
const gate = document.getElementById('gate');
const blocked = document.getElementById('blocked');
const sheet = document.getElementById('sheet');
const sheetBody = document.getElementById('sheet-body');
const sheetTitle = document.getElementById('sheet-title');
const backdrop = document.getElementById('sheet-backdrop');
const toastEl = document.getElementById('toast');
const actionBar = document.getElementById('action-bar');

const Y = store.state.meta.year;
const TODAY = kstToday();
const NOW_PERIOD = TODAY.y === Y ? kstPeriod() : `${Y}-12`;

function latestExpensePeriod() {
  const dates = store.expenses().map((e) => e.date).sort();
  return dates.length ? dates[dates.length - 1].slice(0, 7) : NOW_PERIOD;
}

const ui = {
  tab: 'home',
  homePeriod: NOW_PERIOD,
  duesPeriod: NOW_PERIOD,
  expensePeriod: latestExpensePeriod(),
  duesOpen: new Set(),
  expenseDates: new Set(),
  noticesOpen: new Set(),
  eventsOpen: new Set(),
  expenseFocus: null,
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
function visibleMemo(memo) { const t = String(memo || '').trim(); return t === '엑셀 이관' ? '' : t; }
function expenseCategoryBadge(e) {
  const label = expenseCategoryLabel(e && e.category);
  return label ? `<span class="badge badge-cat badge-cat-${esc(e.category)}">${esc(label)}</span>` : '';
}
function money(n) { return fmtWon(n) + '원'; }
function ic(path, cls = '') {
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
const I = {
  chevL: '<path d="M15 5l-7 7 7 7"/>',
  chevR: '<path d="M9 5l7 7-7 7"/>',
  chevD: '<path d="M6 9l6 6 6-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h9A1.5 1.5 0 0 1 21 10v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V7.5Z"/>',
  file: '<path d="M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7l-4-4Z"/><path d="M14 3v4h4"/>',
  download: '<path d="M12 4v11"/><path d="M8 11l4 4 4-4"/><path d="M5 19h14"/>',
  camera: '<path d="M4 8.5h3l1.6-2h6.8L17 8.5h3v10H4v-10Z"/><circle cx="12" cy="13" r="3"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-5 3.5 3.5L16 12l4 4"/>',
  check: '<path d="M4.5 12.5l5 5 10-11"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  shield: '<path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3Z"/>',
  user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>',
  users: '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19c0-3.1 2.5-5.2 5.5-5.2s5.5 2.1 5.5 5.2"/><path d="M16 5.6a3 3 0 0 1 0 5.8"/><path d="M17.5 19c0-2.2-.8-3.9-2-5"/>',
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
  bell: '<path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 5 2 6 2 6H4.5s2-1 2-6Z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  pin: '<path d="M9 4h6l-1 6 4 4H6l4-4-1-6Z"/><path d="M12 14v6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  megaphone: '<path d="M4 10v4l12 5V5L4 10Z"/><path d="M16 8a3 3 0 0 1 0 8"/><path d="M7 14v5"/>',
  back: '<path d="M9 6l-6 6 6 6"/><path d="M3 12h13a4 4 0 0 0 4-4"/>',
  zoomIn: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/><path d="M11 8.5v5M8.5 11h5"/>',
  zoomOut: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/><path d="M8.5 11h5"/>',
  empty: '<path d="M4 7h16v13H4V7Z"/><path d="M4 7l3-3h10l3 3"/><path d="M9 13h6"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"/>',
  lock: '<rect x="4" y="10" width="16" height="10" rx="2.5"/><path d="M8 10V7.5a4 4 0 0 1 8 0V10"/><path d="M12 14v2.5"/>',
};

function toast(msg, bad = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('bad', !!bad);
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, 2800);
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
  try { store.settings.set({ scale: s }); } catch (e) { toast(e.message, true); }
  const scale = resolveScale(s);
  document.documentElement.style.zoom = String(scale);
  document.documentElement.setAttribute('data-scale', s);
  const label = document.getElementById('scale-value');
  if (label) label.textContent = Math.round(scale * 100) + '%';
}
function stepScale(dir) {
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
  try { store.settings.set({ theme: t }); } catch (e) { toast(e.message, true); }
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
      if (img.complete && img.naturalWidth) {
        img.dataset.nw = String(img.naturalWidth);
        img.dataset.nh = String(img.naturalHeight);
      } else {
        img.addEventListener('load', () => {
          img.dataset.nw = String(img.naturalWidth);
          img.dataset.nh = String(img.naturalHeight);
        }, { once: true });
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
  return { blob, width: w, height: h, bytes: blob ? blob.size : 0, sourceWidth: bitmap.width, sourceHeight: bitmap.height };
}
function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file).catch(() => loadImage(file));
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
/* 로그인 / 접근 제한                                                  */
/* ------------------------------------------------------------------ */

const ROLE_ICON = { treasurer: I.shield, member: I.user, pending: I.user, blocked: I.lock };
const ROLE_SUB = {
  treasurer: '입금·지출 입력과 멤버 관리',
  member: '회비·지출·공지·악보함 조회',
  pending: '승인 전 화면',
  blocked: '접근이 제한된 계정',
};

function renderGate() {
  const list = document.getElementById('role-list');
  const head = document.querySelector('.gate-card-head h2');
  const note = document.querySelector('.gate-note');
  if (CONNECTED) {
    if (head) head.textContent = 'Google 로그인';
    if (note) {
      note.innerHTML = '승인된 밴드 멤버만 이용할 수 있습니다. 로그인 후 승인 상태와 역할은 서버에서 확인합니다.';
    }
    list.innerHTML = `
      <div id="google-signin" class="google-signin"></div>
      <p class="gate-foot" id="signin-status">Google 계정으로 로그인해 주세요.</p>`;
    if (auth) {
      auth.renderButton(document.getElementById('google-signin'), {
        onCredential: async () => {
          try {
            await onServerLogin();
          } catch (err) {
            toast(err.message || '로그인하지 못했습니다', true);
          }
        },
      }).catch((err) => {
        const box = document.getElementById('signin-status');
        if (box) box.textContent = err.message || 'Google 로그인을 불러오지 못했습니다';
      });
    }
    document.getElementById('gate-version').textContent = store.state.meta.buildVersion;
    return;
  }
  if (head) head.textContent = '로그인';
  if (note) {
    note.innerHTML = '실제 배포에서는 Google 로그인 후 <b>단장님이 승인한 멤버</b>만 이용할 수 있습니다. 검수용 화면에서 역할을 골라 주세요.';
  }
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
  ui.tab = 'home';
  try { history.replaceState({ bp: 'gate' }, '', location.pathname); } catch (e) {}
  window.scrollTo(0, 0);
}

function enterRole(role) {
  if (CONNECTED) { renderGate(); return; }
  store.setRole(role);
  gate.hidden = true;
  const ok = store.canAccess();
  app.hidden = !ok;
  blocked.hidden = ok;
  if (!ok) {
    renderBlocked();
    window.scrollTo(0, 0);
  } else {
    render();
    window.scrollTo(0, 0);
    setTimeout(() => { try { maybeNotifyNewNotice(); } catch (e) {} }, 1200);
  }
}

/** 연결 모드: 서버가 확인한 내 역할로만 화면을 연다. ?role= 미리보기는 쓰지 않는다. */
async function onServerLogin() {
  if (!sync || !auth) throw new Error('연결 설정이 없습니다');
  sync.enable();
  const me = await sync.login();
  const role = me && me.allowed ? (me.isTreasurer ? 'treasurer' : 'member') : (me && me.status === '대기' ? 'pending' : 'blocked');
  store.setRole(role, me && me.memberId ? me.memberId : undefined);
  if (role === 'treasurer' || role === 'member') {
    await sync.pull();
  }
  gate.hidden = true;
  const ok = store.canAccess();
  app.hidden = !ok;
  blocked.hidden = ok;
  document.getElementById('preview-strip').hidden = true;
  if (!ok) { renderBlocked(); window.scrollTo(0, 0); return; }
  render();
  window.scrollTo(0, 0);
}

function renderBlocked() {
  const copy = blockedCopy(store.session.role);
  document.getElementById('blocked-title').textContent = copy.title;
  document.getElementById('blocked-text').innerHTML = copy.lines.map(esc).join('<br>');
}

/* ------------------------------------------------------------------ */
/* 화면 렌더                                                            */
/* ------------------------------------------------------------------ */

const TABS = ['home', 'dues', 'expense', 'notices', 'music', 'manage'];

function render() {
  if (!store.canAccess()) { renderBlocked(); return; }
  const role = store.session.role;
  const roleLabel = store.isTreasurer() ? '총무' : (role === 'treasurer' ? '멤버' : (ROLES[role] ? ROLES[role].label : '멤버'));
  document.getElementById('topbar-role').textContent = roleLabel;
  const strip = document.getElementById('preview-strip-text');
  strip.textContent = `검수용 · 샘플 데이터 · ${roleLabel}`;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === ui.tab));
  const fn = {
    home: renderHome, dues: renderDues, expense: renderExpense,
    notices: renderNotices, music: renderMusic, manage: renderManage,
  }[ui.tab];
  view.innerHTML = fn();
  renderActionBar();
  hydrateReceipts();
  if (ui.tab === 'expense' && ui.expenseFocus) {
    setTimeout(() => document.getElementById('exp-' + ui.expenseFocus.id)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60);
  }
}

function renderActionBar() {
  const treas = store.isTreasurer();
  let html = '';
  if (treas && ui.tab === 'dues') {
    html = `<button type="button" class="btn btn-primary btn-block" data-action="add-payment" data-period="${ui.duesPeriod}">${ic(I.plus)}입금 기록 추가</button>`;
  } else if (treas && ui.tab === 'expense') {
    html = `<button type="button" class="btn btn-primary btn-block" data-action="add-expense" data-period="${ui.expensePeriod}">${ic(I.plus)}지출 기록 추가</button>`;
  }
  actionBar.innerHTML = html;
  actionBar.hidden = !html;
  document.body.classList.toggle('has-action-bar', !!html);
}

function goTab(tab) {
  if (!TABS.includes(tab)) return;
  ui.tab = tab;
  ui.expenseFocus = null;
  render();
}

function monthNav(scope, onHome = false) {
  const p = onHome ? ui.homePeriod : (scope === 'dues' ? ui.duesPeriod : ui.expensePeriod);
  const m = Number(p.slice(5));
  return `<div class="month-nav month-nav-mini">
    <button type="button" class="icon-btn icon-btn-sm" data-action="month" data-scope="${scope}" data-home="${onHome ? 1 : 0}" data-dir="-1" ${m > 1 ? '' : 'disabled'} aria-label="이전 달">${ic(I.chevL)}</button>
    <div class="month-nav-label">${Y}년 ${m}월</div>
    <button type="button" class="icon-btn icon-btn-sm" data-action="month" data-scope="${scope}" data-home="${onHome ? 1 : 0}" data-dir="1" ${m < 12 ? '' : 'disabled'} aria-label="다음 달">${ic(I.chevR)}</button>
  </div>`;
}

/* ---------------- 홈 ---------------- */
function statusBadge(status, allocated, dues) {
  if (status === 'full') return '<span class="badge badge-pos">완납</span>';
  if (status === 'partial') return '<span class="badge badge-warn">부분납부</span>';
  if (status === 'unpaid') return '<span class="badge badge-neg">미납</span>';
  if (status === 'exempt') return '<span class="badge badge-muted">면제</span>';
  if (status === 'before') return '<span class="badge badge-muted">가입 전</span>';
  if (status === 'after') return '<span class="badge badge-muted">대상 아님</span>';
  return '';
}

function renderHome() {
  const c = store.compute();
  const treas = store.isTreasurer();
  const period = ui.homePeriod;
  const monthInfo = c.months.find((m) => m.period === NOW_PERIOD) || { income: 0, expense: 0, balance: c.balance };
  const me = store.currentMember();
  const activeMembers = store.members().filter((m) => m.status === 'active');
  const recentExpenses = store.expenses().slice().sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id)).slice(0, 3);

  const duesSection = treas ? treasHomeDues(period) : memberHomeDues(period, me);

  const monthRows = c.months.filter((m) => m.income || m.expense).map((m) => `
    <div class="mflow-row">
      <span class="mflow-m">${m.month}월</span>
      <span class="mflow-in num">${m.income ? fmtWon(m.income) : '—'}</span>
      <span class="mflow-out num">${m.expense ? fmtWon(m.expense) : '—'}</span>
      <span class="mflow-bal num ${m.balance < 0 ? 'neg' : ''}">${fmtWon(m.balance)}</span>
    </div>`).join('');

  return `
    <section class="section">
      <div class="hero">
        <div class="hero-top">
          <div class="hero-left">
            <div class="hero-label">${ic(I.wallet)} 현재 잔액 <span class="hero-year">${c.year}년</span></div>
            <div class="hero-balance num">${money(c.balance)}</div>
          </div>
          <div class="hero-annual" aria-label="연간 총수입과 총지출">
            ${annualRows(c).map((r) => `<div class="annual-row"><span>${r.label}</span><b class="num ${r.tone}">${money(r.amount)}</b></div>`).join('')}
          </div>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat"><div class="stat-label">이번 달 수입</div><div class="stat-value pos num">${money(monthInfo.income)}</div></div>
        <div class="stat"><div class="stat-label">이번 달 지출</div><div class="stat-value neg num">${money(monthInfo.expense)}</div></div>
        <div class="stat"><div class="stat-label">활동 멤버</div><div class="stat-value num">${activeMembers.length}명</div></div>
      </div>
    </section>

    ${duesSection}

    <section class="section">
      <div class="section-head"><h2>월별 수입·지출</h2><span class="hint">누적 잔액</span></div>
      <div class="card card-flat">
        <div class="mflow-head"><span>월</span><span>수입</span><span>지출</span><span>누적 잔액</span></div>
        <div class="mflow-row mflow-carry"><span class="mflow-m">이월</span><span class="mflow-in">—</span><span class="mflow-out">—</span><span class="mflow-bal num">${fmtWon(c.carryover)}</span></div>
        ${monthRows || '<div class="empty">기록이 없습니다.</div>'}
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>최근 지출</h2><button type="button" class="link-btn" data-action="goto-tab" data-tab="expense">전체</button></div>
      <div class="card">
        ${recentExpenses.length ? recentExpenses.map((e) => `
          <button type="button" class="row row-btn" data-action="open-expense" data-id="${esc(e.id)}">
            <span class="row-main">
              <span class="row-title">${esc(e.vendor)} ${expenseCategoryBadge(e)} ${e.receipt ? '<span class="badge badge-muted">영수증</span>' : ''}</span>
              <span class="row-sub"><span>${fmtDate(e.date)}</span>${visibleMemo(e.memo) ? `<span>${esc(visibleMemo(e.memo))}</span>` : ''}</span>
            </span>
            <span class="row-amount neg num">${money(store.expenseTotal(e))}</span>
            ${ic(I.chevR, 'row-chev')}
          </button>`).join('') : '<div class="empty">지출 기록이 없습니다.</div>'}
      </div>
    </section>
  `;
}

function memberHomeDues(period, me) {
  const d = store.duesForMember(period, me.id);
  const summary = store.memberDuesSummary(me.id, NOW_PERIOD);
  const dates = d.dates.map(fmtDate).join(', ');
  let statusMain = '';
  let statusSub = '';
  if (d.status === 'full') { statusMain = '납부완료'; statusSub = dates; }
  else if (d.status === 'partial') { statusMain = '부분납부'; statusSub = `${money(d.allocated)} / ${money(d.dues)}${dates ? ' · ' + dates : ''}`; }
  else if (d.status === 'unpaid') { statusMain = '미납'; statusSub = '입금 기록 없음'; }
  else if (d.status === 'exempt') { statusMain = '정기회비 면제'; statusSub = ''; }
  else if (d.status === 'before') { statusMain = '가입 전'; statusSub = `가입 ${fmtDate(me.joined)}`; }
  else { statusMain = '대상 아님'; statusSub = ''; }

  const unpaid = summary.unpaidMonths.length
    ? summary.unpaidMonths.map((r) => `${monthLabel(r.period)}${r.status === 'partial' ? ` (${fmtWon(r.shortfall)}원 부족)` : ''}`).join(', ')
    : '미납 내역 없음';

  return `
    <section class="section">
      <div class="section-head"><h2>${Number(period.slice(5))}월 회비 현황</h2>${monthNav('home', true)}</div>
      <div class="card">
        <div class="dues-hero">
          <div class="dues-left">
            <div class="dues-label">월 정기회비</div>
            <div class="dues-amount num">${money(store.regularDues())}</div>
          </div>
          <div class="dues-right">
            <div class="dues-status ${d.status === 'full' ? 'pos' : d.status === 'unpaid' ? 'neg' : ''}">${statusMain}</div>
            <div class="dues-dates">${esc(statusSub)}</div>
          </div>
        </div>
        <div class="dues-row"><span>미납 월</span><b>${esc(unpaid)}</b></div>
        <div class="dues-row"><span>올해 정기회비</span><b>${summary.paidMonths} / ${summary.targetMonths}개월</b></div>
      </div>
    </section>`;
}

function treasHomeDues(period) {
  const sum = store.duesSummary(period);
  return `
    <section class="section">
      <div class="section-head"><h2>${Number(period.slice(5))}월 회비 현황</h2>${monthNav('home', true)}</div>
      <div class="card">
        <div class="dues-hero">
          <div class="dues-left">
            <div class="dues-label">납부 ${sum.paid}명 / 대상 ${sum.target}명</div>
            <div class="dues-amount num">${money(sum.amount)}</div>
          </div>
          <div class="dues-right">
            <div class="dues-status">부분 ${sum.partial} · 미납 ${sum.unpaid}</div>
            <div class="dues-dates">월 정기회비 ${money(store.regularDues())}</div>
          </div>
        </div>
        <div class="progress"><i style="width:${sum.target ? Math.round((sum.paid / sum.target) * 100) : 0}%"></i></div>
        <div class="dues-list">
          ${sum.rows.map((r) => `<div class="dues-member">
            <span class="dm-name">${esc(r.member.name)} <small>${esc(r.member.role || '')}</small></span>
            ${statusBadge(r.status)}
            <span class="dm-amt num">${r.allocated ? fmtWon(r.allocated) : ''}</span>
          </div>`).join('') || '<div class="empty">이 달 대상 멤버가 없습니다.</div>'}
        </div>
      </div>
    </section>`;
}

/* ---------------- 회비 ---------------- */
function renderDues() {
  const treas = store.isTreasurer();
  return treas ? duesTreasurer() : duesMember();
}

function duesMember() {
  const me = store.currentMember();
  const period = ui.duesPeriod;
  const d = store.duesForMember(period, me.id);
  const summary = store.memberDuesSummary(me.id, NOW_PERIOD);
  const pct = summary.targetMonths ? Math.round((summary.paidMonths / summary.targetMonths) * 100) : 0;
  const monthRows = summary.months.map((r) => {
    const future = r.period > NOW_PERIOD;
    const label = future ? '예정' : r.status === 'full' ? '완납' : r.status === 'partial' ? `부분 ${fmtWon(r.allocated)}원` : r.status === 'unpaid' ? '미납' : r.status === 'exempt' ? '면제' : r.status === 'before' ? '가입 전' : '대상 아님';
    const cls = future ? 'muted' : r.status === 'full' ? 'pos' : r.status === 'unpaid' ? 'neg' : r.status === 'partial' ? 'warn' : 'muted';
    return `<div class="mrow"><span class="mrow-m">${r.period.slice(5)}월</span><span class="mrow-v ${cls}">${label}</span><span class="mrow-d">${r.dates.length ? r.dates.map(fmtDate).join(', ') : ''}</span></div>`;
  }).join('');

  const specials = summary.specials.length ? summary.specials.map((s) => {
    const open = ui.duesOpen.has('S' + s.event.id);
    const label = s.status === 'full' ? '납부완료' : s.status === 'partial' ? '부분납부' : '미납';
    const cls = s.status === 'full' ? 'badge-pos' : s.status === 'partial' ? 'badge-warn' : 'badge-neg';
    return `<div class="acc ${open ? 'open' : ''}">
      <button type="button" class="acc-head" data-action="toggle-dues" data-key="S${esc(s.event.id)}">
        <span class="acc-title">${esc(s.event.name)}</span>
        <span class="badge ${cls}">${label}</span>
        <span class="acc-amt num">${money(s.charge)}</span>
        ${ic(I.chevD, 'acc-chev')}
      </button>
      <div class="acc-body">
        <div class="kv"><dt>모임 날짜</dt><dd>${fmtDate(s.event.date)}</dd></div>
        <div class="kv"><dt>청구 금액</dt><dd>${money(s.charge)}</dd></div>
        <div class="kv"><dt>납부 금액</dt><dd>${money(s.paid)}</dd></div>
        <div class="kv"><dt>입금일</dt><dd>${s.dates.length ? s.dates.map(fmtDate).join(', ') : '—'}</dd></div>
        ${s.event.memo ? `<div class="kv"><dt>메모</dt><dd>${esc(s.event.memo)}</dd></div>` : ''}
      </div>
    </div>`;
  }).join('') : '<div class="empty">참석한 특별 모임이 없습니다.</div>';

  return `
    ${monthNav('dues', false)}
    <section class="section">
      <div class="card">
        <div class="dues-hero">
          <div class="dues-left">
            <div class="dues-label">정기회비 납부</div>
            <div class="dues-amount num">${summary.paidMonths} / ${summary.targetMonths}</div>
          </div>
          <div class="dues-right">
            <div class="dues-status">${monthLabel(period)} ${d.status === 'full' ? '완납' : d.status === 'partial' ? '부분납부' : d.status === 'exempt' ? '면제' : d.status === 'unpaid' ? '미납' : ''}</div>
            <div class="dues-dates">${d.dates.length ? d.dates.map(fmtDate).join(', ') : '입금 기록 없음'}</div>
          </div>
        </div>
        <div class="progress"><i style="width:${pct}%"></i></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>연간 요약</h2><span class="hint">${Y}년</span></div>
      <div class="card card-flat">
        <div class="month-list">${monthRows}</div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>특별모임 회비</h2><span class="hint">참석한 모임만</span></div>
      <div class="card card-flat">${specials}</div>
    </section>
  `;
}

function duesTreasurer() {
  const period = ui.duesPeriod;
  const sum = store.duesSummary(period);
  const c = store.compute();

  /* 멤버별 아코디언 — 헤더 금액은 "선택한 귀속 월"의 정기 + 특별만 */
  const accs = sum.rows.map((r) => {
    const m = r.member;
    const month = store.duesMonthTotal(m.id, period);
    const rows = store.memberPaymentsForMonth(m.id, period);
    const open = ui.duesOpen.has(m.id);
    const detail = rows.map((p) => `<div class="pay-row">
        <span class="pay-main"><b>${esc(p.label)}</b><small>${fmtDate(p.paidAt)}${p.memo ? ' · ' + esc(p.memo) : ''}${p.kind === 'regular' && p.amount < store.regularDues() ? ` · 이 달 ${fmtWon(p.amount)}원` : ''}</small></span>
        <span class="num">${money(p.amount)}</span>
        <button type="button" class="icon-btn icon-btn-sm" data-action="edit-payment" data-id="${esc(p.paymentId)}" aria-label="수정">${ic(I.edit)}</button>
      </div>`).join('') || '<div class="empty">이 달 납부 기록이 없습니다.</div>';

    return `<div class="acc ${open ? 'open' : ''}">
      <button type="button" class="acc-head" data-action="toggle-dues" data-key="${esc(m.id)}">
        <span class="acc-title">${esc(m.name)} <small>${esc(m.role || '')}</small></span>
        ${statusBadge(r.status)}
        <span class="acc-amt num">${money(month.total)}</span>
        ${ic(I.chevD, 'acc-chev')}
      </button>
      <div class="acc-body">
        <div class="acc-month">${monthLabel(period)} 정기 ${month.regular ? money(month.regular) : '0원'}${month.special ? ` · 특별 ${money(month.special)}` : ''}${r.status === 'partial' ? ` (${fmtWon(store.regularDues() - r.allocated)}원 부족)` : ''}</div>
        ${detail}
        <div class="btn-row" style="margin-top:8px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="add-payment" data-member="${esc(m.id)}" data-period="${period}">${ic(I.plus)}입금 기록</button>
        </div>
      </div>
    </div>`;
  }).join('');

  /* 특별모임 — 기본 접힘, 펼치면 전체 참석자와 개별 납부 상태 */
  const eventList = store.events().slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const eventAccs = eventList.map((ev) => {
    const attendeeRows = (ev.attendees || []).map((id) => {
      const m = store.memberById(id);
      const st = store.specialStatus(ev.id, id);
      const label = st.status === 'full' ? '완납' : st.status === 'partial' ? '부분' : '미납';
      const cls = st.status === 'full' ? 'badge-pos' : st.status === 'partial' ? 'badge-warn' : 'badge-neg';
      return `<div class="attend-row">
        <span class="attend-name">${esc(m ? m.name : id)} <small>${esc(m?.role || '')}${m?.status === 'left' ? ' · 탈퇴' : ''}</small></span>
        <span class="badge ${cls}">${label}</span>
        <span class="num attend-amt">${money(st.paid)} / ${money(st.charge)}</span>
        <button type="button" class="icon-btn icon-btn-sm" data-action="add-event-payment" data-event="${esc(ev.id)}" data-member="${esc(id)}" aria-label="납부 기록">${ic(I.plus)}</button>
      </div>`;
    }).join('') || '<div class="empty">참석자가 없습니다.</div>';
    const paidFull = (ev.attendees || []).filter((id) => store.specialStatus(ev.id, id)?.status === 'full').length;
    const open = ui.eventsOpen.has(ev.id);
    return `<div class="acc ${open ? 'open' : ''}">
      <div class="acc-head acc-head-split">
        <button type="button" class="acc-toggle" data-action="toggle-event" data-id="${esc(ev.id)}">
          <span class="acc-title">${esc(ev.name)} <small>${fmtDate(ev.date)}</small></span>
          <span class="acc-sub">참석 ${(ev.attendees || []).length}명 · 납부 ${paidFull}명</span>
          <span class="acc-amt num">${money(ev.amount)}</span>
          ${ic(I.chevD, 'acc-chev')}
        </button>
        <button type="button" class="icon-btn icon-btn-sm" data-action="edit-event" data-id="${esc(ev.id)}" aria-label="모임 수정">${ic(I.edit)}</button>
      </div>
      <div class="acc-body">
        ${ev.memo ? `<div class="acc-month">${esc(ev.memo)}</div>` : ''}
        ${attendeeRows}
      </div>
    </div>`;
  }).join('');

  const yearRows = c.months.map((m) => {
    const s = store.duesSummary(m.period);
    return `<button type="button" class="row row-btn" data-action="goto-dues-month" data-month="${m.period}">
      <span class="row-main"><span class="row-title">${m.month}월 <span class="badge badge-muted">${s.paid}/${s.target}명</span></span>
      <span class="row-sub"><span>수입 ${money(m.income)}</span><span>누적 ${money(m.balance)}</span></span></span>
      ${ic(I.chevR, 'row-chev')}
    </button>`;
  }).join('');

  return `
    ${monthNav('dues', false)}
    <section class="section">
      <div class="card">
        <div class="dues-hero">
          <div class="dues-left">
            <div class="dues-label">납부 ${sum.paid}명 / 대상 ${sum.target}명</div>
            <div class="dues-amount num">${money(sum.amount)}</div>
          </div>
          <div class="dues-right">
            <div class="dues-status">부분 ${sum.partial} · 미납 ${sum.unpaid}</div>
            <div class="dues-dates">${fmtPeriod(period)}</div>
          </div>
        </div>
        <div class="progress"><i style="width:${sum.target ? Math.round((sum.paid / sum.target) * 100) : 0}%"></i></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>멤버별 납부</h2><span class="hint">${monthLabel(period)} 기준 · 눌러서 펼치기</span></div>
      <div class="card card-flat">${accs || '<div class="empty">대상 멤버가 없습니다.</div>'}</div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>특별모임</h2>
        <button type="button" class="btn btn-soft btn-sm" data-action="new-event">${ic(I.plus)}모임 추가</button>
      </div>
      <div class="card card-flat">${eventAccs || '<div class="empty">등록된 특별모임이 없습니다.</div>'}</div>
    </section>

    <section class="section">
      <div class="section-head"><h2>연간 요약</h2><span class="hint">월을 눌러 이동</span></div>
      <div class="card card-flat">${yearRows}</div>
    </section>

    <section class="section">
      <div class="section-head"><h2>개인 누계</h2><span class="hint">연간 누적 이력 · 총무 화면에만 표시</span></div>
      <div class="card card-flat">
        ${c.memberTotals.map((t) => `<button type="button" class="row row-btn" data-action="open-history" data-id="${esc(t.member.id)}">
          <span class="row-main"><span class="row-title">${esc(t.member.name)} ${t.member.status === 'left' ? '<span class="badge badge-muted">탈퇴</span>' : ''}</span>
          <span class="row-sub"><span>정기 ${money(t.regular)}</span><span>특별 ${money(t.special)}</span></span></span>
          <span class="row-amount num">${money(t.total)}</span>
          ${ic(I.chevR, 'row-chev')}
        </button>`).join('')}
      </div>
    </section>
  `;
}

/* ---------------- 지출 ---------------- */
function renderExpense() {
  const period = ui.expensePeriod;
  const treas = store.isTreasurer();
  const info = store.compute().months.find((m) => m.period === period);
  const list = store.expenses().filter((e) => e.date.slice(0, 7) === period);

  const byDate = new Map();
  list.forEach((e) => {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  });
  const dates = Array.from(byDate.keys()).sort().reverse();

  const groups = dates.map((date) => {
    const orders = byDate.get(date).slice().sort((a, b) => a.id.localeCompare(b.id));
    const daily = orders.reduce((s, e) => s + store.expenseTotal(e), 0);
    const open = ui.expenseDates.has(date);
    return `<div class="date-acc ${open ? 'open' : ''}">
      <button type="button" class="date-head" data-action="toggle-date" data-date="${date}">
        <span class="date-label">${fmtDate(date)}</span>
        <span class="date-total num">${money(daily)}</span>
        ${ic(I.chevD, 'acc-chev')}
      </button>
      <div class="date-body">
        ${orders.map((e) => expenseCard(e, treas)).join('')}
      </div>
    </div>`;
  }).join('');

  return `
    ${ui.expenseFocus?.fromHome ? `<button type="button" class="focus-back" data-action="back-home">${ic(I.chevL)}홈으로</button>` : ''}
    ${monthNav('expense', false)}
    <section class="section">
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">당월 수입</div><div class="stat-value pos num">${money(info ? info.income : 0)}</div></div>
        <div class="stat"><div class="stat-label">당월 지출</div><div class="stat-value neg num">${money(info ? info.expense : 0)}</div></div>
        <div class="stat"><div class="stat-label">누적 잔액</div><div class="stat-value num">${money(info ? info.balance : 0)}</div></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>지출 내역</h2><span class="hint">${Number(period.slice(5))}월</span></div>
      ${groups || `<div class="card"><div class="empty">${ic(I.empty)}이 달 지출 기록이 없습니다.</div></div>`}
    </section>
  `;
}

function expenseCard(e, treas) {
  const focus = ui.expenseFocus?.id === e.id;
  const menuRows = (e.menus || []).map((m) => {
    const sum = won(m.unitPrice) * (Number(m.qty) || 0);
    return `<div class="item">
      <span class="item-name">${esc(m.name)}</span>
      <span class="item-calc num">${fmtWon(m.unitPrice)} × ${m.qty}</span>
      <span class="item-sum num">${fmtWon(sum)}</span>
    </div>${(m.options || []).map((o) => `<div class="item item-opt">
      <span class="item-name">${esc(o.name)}</span>
      <span class="item-calc num">${fmtWon(o.unitPrice)} × ${o.qty}</span>
      <span class="item-sum num">${fmtWon(won(o.unitPrice) * (Number(o.qty) || 0))}</span>
    </div>`).join('')}`;
  }).join('');
  const extras = `${e.deliveryFee ? `<div class="item"><span class="item-name">배송비</span><span></span><span class="item-sum num">${fmtWon(e.deliveryFee)}</span></div>` : ''}
    ${e.discount ? `<div class="item"><span class="item-name">할인</span><span></span><span class="item-sum num neg">−${fmtWon(e.discount)}</span></div>` : ''}`;

  const receipt = e.receipt
    ? `<button type="button" class="receipt-line" data-action="open-receipt-view" data-id="${esc(e.id)}">
         <img class="receipt-thumb" data-receipt-id="${esc(e.id)}" ${e.receipt.sample ? 'data-sample="1"' : ''} alt="영수증" src="${e.receipt.sample ? 'assets/sample-receipt.svg' : 'data:image/svg+xml;charset=utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E'}">
         <span>영수증 ${e.receipt.width || '—'}×${e.receipt.height || '—'}px${e.receipt.bytes ? ` · ${Math.round(e.receipt.bytes / 1024)}KB` : ''}</span>
       </button>`
    : treas ? `<button type="button" class="btn btn-ghost btn-sm" data-action="open-receipt-edit" data-id="${esc(e.id)}">${ic(I.camera)}영수증 첨부</button>` : '<span class="hint">영수증 없음</span>';

  return `<div class="card exp-card ${focus ? 'is-focus' : ''}" id="exp-${esc(e.id)}">
    <div class="exp-head">
      <div style="flex:1;min-width:0">
        <div class="exp-vendor">${esc(e.vendor)} ${expenseCategoryBadge(e)}</div>
        <div class="exp-meta"><span>${fmtDate(e.date)}</span>${visibleMemo(e.memo) ? `<span>${esc(visibleMemo(e.memo))}</span>` : ''}</div>
      </div>
      <div class="exp-total num">${money(store.expenseTotal(e))}</div>
    </div>
    <div class="items">${menuRows}${extras}</div>
    <div class="exp-foot">
      ${receipt}
      ${treas ? `<div class="exp-actions">
        <button type="button" class="icon-btn icon-btn-sm" data-action="edit-expense" data-id="${esc(e.id)}" aria-label="수정">${ic(I.edit)}</button>
        <button type="button" class="icon-btn icon-btn-sm" data-action="delete-expense" data-id="${esc(e.id)}" aria-label="삭제">${ic(I.trash)}</button>
      </div>` : ''}
    </div>
  </div>`;
}

/* ---------------- 공지 ---------------- */
function renderNotices() {
  const treas = store.isTreasurer();
  const list = store.notices();
  const me = store.currentMember();
  const settings = store.settings.get();
  const push = pushState();
  const canNotify = typeof Notification !== 'undefined';
  const perm = canNotify ? Notification.permission : 'unsupported';
  const mine = settings.pushAskedAt?.[me.id] || '';

  const rows = list.map((n) => {
    const open = ui.noticesOpen.has(n.id);
    const account = n.account ? store.state.settings.account : null;
    return `<div class="notice-item ${n.pinned ? 'pinned' : ''} ${open ? 'open' : ''}">
      <button type="button" class="notice-head" data-action="toggle-notice" data-id="${esc(n.id)}" aria-expanded="${open ? 'true' : 'false'}">
        <span class="notice-top">
          ${n.pinned ? `<span class="badge badge-accent">${ic(I.pin)}고정</span>` : ''}
          ${n.music ? '<span class="badge badge-muted">악보</span>' : ''}
          <span class="notice-date">${fmtDate(n.createdAt.slice(0, 10))}</span>
          ${ic(I.chevD, 'acc-chev')}
        </span>
        <span class="notice-title">${esc(n.title)}</span>
        ${open ? '' : `<span class="notice-body">${esc(n.body)}</span>`}
      </button>
      <div class="notice-detail">
        <p class="notice-view-body">${esc(n.body).replace(/\n/g, '<br>')}</p>
        ${account ? `<div class="account-box">
          <div class="account-info"><b>${esc(account.bank)}</b><span class="num">${esc(account.number)}</span><small>예금주 ${esc(account.holder)}</small></div>
          <button type="button" class="btn btn-soft btn-sm" data-action="copy-account" data-number="${esc(account.number)}">${ic(I.copy)}복사</button>
        </div>` : ''}
        ${treas ? `<div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="edit-notice" data-id="${esc(n.id)}">${ic(I.edit)}수정</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="pin-notice" data-id="${esc(n.id)}">${ic(I.pin)}${n.pinned ? '고정 해제' : '고정'}</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="delete-notice" data-id="${esc(n.id)}">${ic(I.trash)}삭제</button>
        </div>` : ''}
      </div>
    </div>`;
  }).join('');

  const pushBox = (!treas) ? `
    <div class="callout" style="margin-bottom:10px">${ic(I.bell)}<div style="flex:1">
      <b>새 공지 알림</b><br>${push.configured
        ? (perm === 'granted' ? '이 기기에서 앱이 닫혀 있어도 새 공지를 알려 드립니다.' : (push.supported ? '알림을 허용하면 앱이 닫혀 있어도 새 공지를 알려 드립니다.' : esc(push.reason)))
        : 'Firebase 설정이 없어 검수 모드입니다. 앱을 열어 둔 동안에만 알림을 보여 줍니다.'}
      ${push.configured && push.supported && perm === 'default' ? `<button type="button" class="link-btn" data-action="enable-notify" style="margin-left:6px">알림 받기</button>` : ''}
      ${!push.configured && canNotify && perm === 'default' ? `<button type="button" class="link-btn" data-action="enable-notify" style="margin-left:6px">앱 안 알림 받기</button>` : ''}
    </div></div>` : '';

  return `
    <section class="section">
      <div class="section-head">
        <h2>공지</h2>
        ${treas ? `<button type="button" class="btn btn-soft btn-sm" data-action="new-notice">${ic(I.plus)}공지 작성</button>` : `<span class="hint">${list.length}건</span>`}
      </div>
      ${pushBox}
      <div class="notice-list">${rows || '<div class="card"><div class="empty">등록된 공지가 없습니다.</div></div>'}</div>
      ${treas ? `<div class="notice-admin-hint">공지를 누르면 내용이 펼쳐집니다. 목록의 연필로 수정합니다.</div>` : ''}
    </section>
  `;
}

/* ---------------- 악보함 ---------------- */
function renderMusic() {
  const settings = store.settings.get();
  const mode = driveMode(settings);
  const path = ui.musicPath;
  const me = store.currentMember();
  const bannerNotice = store.musicNoticeFor(me.id);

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
    return n.real && n.downloadUrl
      ? `<a class="tree-item" href="${esc(n.downloadUrl)}" rel="noopener" download>${body}</a>`
      : `<button type="button" class="tree-item" data-action="music-file" data-id="${esc(n.id)}" data-name="${esc(n.name)}" data-url="" data-real="0">${body}</button>`;
  }).join('');

  const currentFolderId = path.length ? path[path.length - 1].id : (settings.driveFolderId || DEFAULT_FOLDER_ID);
  const driveUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(currentFolderId)}`;
  const banner = bannerNotice ? `<div class="music-banner">
      ${ic(I.bell)}<span>새로운 악보가 추가되었습니다. 악보함을 새로 고쳐 확인해 주세요.</span>
      <button type="button" class="link-btn" data-action="music-refresh-banner">악보함 바로가기</button>
    </div>` : '';

  return `
    ${banner}
    <section class="section">
      <div class="section-head">
        <h2>악보함</h2>
        <span class="hint">${ui.music.notice ? esc(ui.music.notice) : ''}</span>
      </div>
      <div class="card">
        <div class="crumbs">${crumbs}</div>
        <div class="tree">${items || `<div class="empty">${ic(I.empty)}이 폴더가 비어 있습니다.</div>`}</div>
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button type="button" class="btn btn-ghost btn-sm" data-action="music-refresh">${ic(I.refresh)}새로고침</button>
        <a class="btn btn-ghost btn-sm" href="${driveUrl}" target="_blank" rel="noopener">${ic(I.folder)}드라이브에서 열기</a>
      </div>
    </section>
    ${path.length ? `<button type="button" class="music-back" data-action="music-up">${ic(I.back)}뒤로가기</button>` : ''}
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

async function fetchMusic() {
  const settings = store.settings.get();
  const path = ui.musicPath;
  const folderId = path.length ? path[path.length - 1].id : (settings.driveFolderId || DEFAULT_FOLDER_ID);
  const mode = driveMode(settings);

  try {
    if (mode === 'mock') {
      const atRoot = !path.length;
      const matchesBundled = folderId === store.state.driveTree.id;
      const nodes = atRoot && !matchesBundled
        ? []
        : (path.length ? sampleChildren(store.state.driveTree, path.map((p) => p.id)) : sampleChildren(store.state.driveTree, []));
      return {
        ok: true,
        mode,
        nodes,
        notice: (atRoot && !matchesBundled) ? '이 폴더의 실시간 목록은 서버 연결 후 표시됩니다.' : null,
      };
    }
    const res = await listFolder(folderId, settings, store.state.driveTree);
    return { ok: !res.failed, mode: res.mode, nodes: res.nodes, notice: res.notice };
  } catch (e) {
    return { ok: false, mode, nodes: [], notice: e.message || '악보함을 불러오지 못했습니다' };
  }
}

async function loadMusic() {
  const res = await fetchMusic();
  ui.music = res;
  ui.musicLoading = false;
  if (ui.tab === 'music') render();
}

/** 악보 공지 [악보함 바로가기]: 새로고침이 성공한 뒤에만 이동하고, 그때만 배너를 닫는다. */
async function refreshMusicAndGo() {
  ui.musicLoading = true;
  ui.music = null;
  const res = await fetchMusic();
  ui.music = res;
  ui.musicLoading = false;
  if (res.ok) {
    const me = store.currentMember();
    const s = store.settings.get();
    const map = Object.assign({}, s.musicRefreshAt || {}, { [me.id]: new Date().toISOString() });
    try { store.settings.set({ musicRefreshAt: map }); } catch (err) { toast(err.message, true); }
    goTab('music');
    toast('악보함을 새로 불러왔습니다');
  } else {
    goTab('music');
    toast('악보함을 새로 고치지 못했습니다. 잠시 뒤 다시 시도해 주세요.', true);
  }
}

/* ---------------- 관리 ---------------- */
function renderManage() {
  const treas = store.isTreasurer();
  const c = store.compute();
  const settings = store.settings.get();
  const me = store.currentMember();
  const members = store.members();
  const pending = members.filter((m) => m.status === 'pending');
  const active = members.filter((m) => m.status === 'active' || m.status === 'left');
  const rejected = store.rejections();
  const push = pushState();

  const memberRow = (m) => `<div class="row">
    <span class="row-main">
      <span class="row-title">${esc(m.name)} <span class="badge badge-muted">${esc(m.role || '')}</span>
        ${m.status === 'left' ? '<span class="badge badge-muted">탈퇴</span>' : ''}
        ${m.status === 'pending' ? '<span class="badge badge-warn">승인 대기</span>' : ''}
      </span>
      <span class="row-sub"><span>${esc(m.email || '')}</span><span>가입 ${fmtDate(m.joined)}</span>${m.left ? `<span>탈퇴 ${fmtDate(m.left)}</span>` : ''}</span>
    </span>
    <span class="member-actions">
      ${m.status === 'pending' ? `
        <button type="button" class="btn btn-soft btn-sm" data-action="approve-member" data-id="${m.id}">승인</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="reject-member" data-id="${m.id}">거절</button>` : ''}
      ${m.status === 'active' ? `
        <button type="button" class="icon-btn icon-btn-sm" data-action="edit-member" data-id="${m.id}" aria-label="수정">${ic(I.edit)}</button>
        ${showWithdrawButton({ isTreasurer: treas, isSelf: m.id === me.id }) ? `<button type="button" class="btn btn-ghost btn-sm" data-action="leave-member" data-id="${m.id}">탈퇴</button>` : ''}` : ''}
    </span>
  </div>`;

  const scaleSeg = `<div class="seg" id="scale-seg">
    ${SCALES.map((s) => `<button type="button" class="${settings.scale === s.k ? 'on' : ''}" data-action="set-scale" data-scale="${s.k}">${s.label}</button>`).join('')}
  </div>`;

  const history = store.memberHistory(me.id, Y);

  return `
    ${treas ? `
    <section class="section">
      <div class="card">
        <div class="row" style="padding-top:0">
          <span class="role-ic">${ic(I.shield)}</span>
          <span class="row-main">
            <span class="row-title">${esc(me.name)} <span class="badge badge-accent">총무</span> <span class="badge badge-muted">${esc(me.role || '')}</span></span>
            <span class="row-sub"><span>${esc(me.email || '')}</span></span>
          </span>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>멤버 관리</h2>
        <button type="button" class="btn btn-soft btn-sm" data-action="open-sheet" data-sheet="add-member">${ic(I.plus)}멤버 추가</button>
      </div>
      <div class="card">
        ${pending.length ? `<div class="callout warn" style="margin-bottom:8px">${ic(I.alert)}<div>승인 대기 ${pending.length}명. 승인하면 바로 열람할 수 있습니다.</div></div>` : ''}
        ${active.map(memberRow).join('')}
        ${pending.map(memberRow).join('')}
        ${!active.length && !pending.length ? '<div class="empty">멤버가 없습니다.</div>' : ''}
      </div>
      ${rejected.length ? `<div class="card" style="margin-top:10px">
        <div class="section-head" style="margin:0 0 4px"><h2 style="font-size:12px">가입 거절 이력</h2><span class="hint">내부 보존</span></div>
        ${rejected.slice().reverse().map((r) => `<div class="hist-row">
          <span class="hist-label">${esc(r.name)} <small style="color:var(--muted)">${esc(r.email || '')}${r.reason ? ' · ' + esc(r.reason) : ''}</small></span>
          <span class="hist-date">${fmtDate(r.rejectedAt)}</span>
          <span class="badge badge-muted">거절</span>
        </div>`).join('')}
      </div>` : ''}
    </section>

    <section class="section">
      <div class="section-head"><h2>백업</h2><span class="hint">총무 전용</span></div>
      <div class="card">
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-sm" data-action="export-xlsx">${ic(I.backup)}엑셀</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="export-json">${ic(I.backup)}전체 JSON</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="export-zip">${ic(I.backup)}영수증 포함 ZIP</button>
        </div>
        <div class="kv" style="margin-top:6px"><dt>현재 값</dt><dd class="num">수입 ${money(c.incomeTotal)} · 지출 ${money(c.expenseTotal)} · 잔액 ${money(c.balance)}</dd></div>
        <div class="btn-row" style="margin-top:10px">
          <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
            ${ic(I.refresh)}백업 복원 검증
            <input type="file" accept=".json,.zip,application/json,application/zip" data-restore-input style="position:absolute;inset:0;opacity:0;font-size:0">
          </label>
        </div>
        <p class="hint" style="margin-top:8px">복원은 먼저 검증만 하고, 확인을 누를 때만 이 기기의 샘플 데이터에 적용합니다. 실제 운영 데이터는 덮어쓰지 않습니다.</p>
        <div id="restore-out" style="margin-top:8px"></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>인수인계</h2><span class="hint">총무 교체</span></div>
      <div class="card">
        <div class="kv"><dt>현재 저장 위치</dt><dd>${esc(store.state.meta.storage?.sheetId ? String(store.state.meta.storage.sheetId).slice(0, 18) : '—')}${store.state.meta.storage?.sheetId && String(store.state.meta.storage.sheetId).length > 18 ? '…' : ''}</dd></div>
        <div class="kv"><dt>인수인계 이력</dt><dd>${(store.state.handovers || []).length}회</dd></div>
        <div class="btn-row" style="margin-top:8px"><button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="handover">${ic(I.handover)}인수인계 시작</button></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>악보함 연결</h2><span class="hint">${esc(settings.driveFolderId === store.state.driveTree.id ? '검수용 폴더' : '연결됨')}</span></div>
      <div class="card">
        <div class="btn-row"><button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="drive">${ic(I.folder)}공유 폴더 연결</button></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>서버 연결</h2><span class="hint">${CONNECTED ? '연결 모드' : '검수 모드'}</span></div>
      <div class="card">
        <div class="kv"><dt>모드</dt><dd>${CONNECTED ? 'Google 로그인 · 서버 저장' : '가상 데이터(이 기기 저장)'}</dd></div>
        <div class="kv"><dt>웹 앱</dt><dd>${CONNECTED ? esc(String(CONN.appsScriptUrl).replace(/^https?:\/\//, '').slice(0, 34)) : '설정 없음'}</dd></div>
        <div class="kv"><dt>공지 푸시</dt><dd>${push.configured ? (push.supported ? '사용 가능' : esc(push.reason)) : 'Firebase 설정 없음'}</dd></div>
        <div class="btn-row" style="margin-top:8px"><button type="button" class="btn btn-ghost btn-sm" data-action="open-sheet" data-sheet="connection">${ic(I.gear)}연결 설정</button></div>
      </div>
    </section>` : `
    <section class="section">
      <div class="card">
        <div class="row" style="padding-top:0">
          <span class="role-ic">${ic(I.user)}</span>
          <span class="row-main">
            <span class="row-title">${esc(me.name)} <span class="badge badge-muted">${esc(me.role || '')}</span></span>
            <span class="row-sub"><span>${esc(me.email || '')}</span></span>
          </span>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>내 납부 이력</h2><span class="hint">${Y}년</span></div>
      <div class="card">
        ${history.length ? history.map((h) => `<div class="row">
          <span class="row-main"><span class="row-title">${esc(h.label)}</span><span class="row-sub"><span>${fmtDate(h.date)}</span></span></span>
          <span class="row-amount pos num">${money(h.amount)}</span>
        </div>`).join('') : '<div class="empty">납부 기록이 없습니다.</div>'}
      </div>
    </section>`}

    <section class="section">
      <div class="section-head"><h2>화면 설정</h2><span class="hint">이 기기에 저장</span></div>
      <div class="card">
        <div class="field" style="margin-bottom:10px">
          <label>화면 배율</label>
          ${scaleSeg}
          <span class="hint">자동은 휴대폰 100%, 태블릿·PC 120%입니다.</span>
        </div>
        <div class="field" style="margin-bottom:0">
          <label>테마</label>
          <div class="seg">
            <button type="button" class="${settings.theme !== 'light' ? 'on' : ''}" data-action="set-theme" data-theme="dark">다크</button>
            <button type="button" class="${settings.theme === 'light' ? 'on' : ''}" data-action="set-theme" data-theme="light">라이트</button>
          </div>
        </div>
      </div>
    </section>

    ${treas ? `<div class="reset-row"><button type="button" class="link-btn" data-action="reset-data">샘플 데이터 초기화</button><span class="hint">검수용</span></div>` : ''}
    <p class="version-foot">블루포켓 ${esc(store.state.meta.buildVersion)}</p>
  `;
}

/* ------------------------------------------------------------------ */
/* 바텀시트                                                            */
/* ------------------------------------------------------------------ */

function openSheet(title, html, ctx = {}) {
  sheetCtx = Object.assign({ prevScroll: window.scrollY }, ctx);
  sheetTitle.textContent = title;
  sheetBody.innerHTML = html;
  sheet.hidden = false;
  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';
  hydrateReceipts(sheetBody);
}
function closeSheet() {
  const prev = sheetCtx.prevScroll || 0;
  sheet.hidden = true;
  backdrop.hidden = true;
  document.body.style.overflow = '';
  sheetCtx = {};
  window.scrollTo(0, prev);
}

function periodOptions(selected) {
  return Array.from({ length: 12 }, (_, i) => {
    const p = `${Y}-${String(i + 1).padStart(2, '0')}`;
    return `<option value="${p}" ${p === selected ? 'selected' : ''}>${Y}년 ${i + 1}월</option>`;
  }).join('');
}

  function memberOptions(selected, includeAll = false) {
  const list = store.members().filter((m) => m.status === 'active' || m.status === 'left');
  return list.map((m) => `<option value="${m.id}" ${m.id === selected ? 'selected' : ''}>${esc(m.name)}${m.role ? ' · ' + esc(m.role) : ''}${m.status === 'left' ? ' (탈퇴)' : ''}</option>`).join('');
}

/* -------- 입금 기록 시트 -------- */
function openPaymentSheet({ payment, memberId, period, kind, eventId }) {
  const isEdit = !!payment;
  const p = payment || {
    memberId: memberId || (store.isTreasurer() ? store.membersForPeriod(period || NOW_PERIOD)[0]?.id : store.currentMember().id),
    kind: kind === 'special' ? 'special' : 'regular',
    paidAt: kstDateStr(),
    amount: kind === 'special' ? (store.eventById(eventId)?.amount || '') : store.regularDues(),
    allocations: [],
    eventId: eventId || '',
    memo: '',
  };
  const events = store.events();
  const html = `
    <form data-form="payment" data-id="${esc(p.id || '')}">
      <div class="field">
        <label>구분</label>
        <div class="seg" id="pay-kind">
          <button type="button" class="${p.kind !== 'special' ? 'on' : ''}" data-action="pay-kind" data-kind="regular">정기회비</button>
          <button type="button" class="${p.kind === 'special' ? 'on' : ''}" data-action="pay-kind" data-kind="special">특별회비</button>
        </div>
      </div>
      <div class="field">
        <label>멤버</label>
        <select name="memberId" id="pay-member" required>${memberOptions(p.memberId)}</select>
      </div>
      <div class="field" id="pay-event-field" ${p.kind === 'special' ? '' : 'hidden'}>
        <label>모임</label>
        <select name="eventId" id="pay-event">
          <option value="">모임 선택</option>
          ${events.map((ev) => `<option value="${ev.id}" ${ev.id === p.eventId ? 'selected' : ''}>${esc(ev.name)} · ${money(ev.amount)} · ${esc(String(ev.date).slice(0, 4))}.${esc(String(ev.date).slice(5, 7))}.${esc(String(ev.date).slice(8, 10))}</option>`).join('')}
        </select>
        <span class="hint" id="pay-event-hint"></span>
      </div>
      <div class="field-row">
        <div class="field"><label>실제 입금일</label><input type="date" name="paidAt" id="pay-date" value="${esc(p.paidAt)}" required></div>
        <div class="field"><label>금액</label><input type="number" name="amount" id="pay-amount" inputmode="numeric" min="0" step="1" value="${p.amount || ''}" required></div>
      </div>
      <div id="alloc-wrap" ${p.kind === 'special' ? 'hidden' : ''}>
        <div class="alloc-box">
          <div class="alloc-head">
            <b>배분 미리보기</b>
            <span class="hint">가장 오래된 미납 월부터 채웁니다</span>
          </div>
          <div id="alloc-rows" class="alloc-rows"></div>
          <div class="alloc-foot">
            <button type="button" class="btn btn-ghost btn-sm" data-action="alloc-auto">자동 배분</button>
            <span class="alloc-sum" id="alloc-sum"></span>
          </div>
        </div>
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
  openSheet(isEdit ? '입금 기록 수정' : '입금 기록 추가', html, {
    kind: 'payment',
    paymentKind: p.kind,
    allocations: (p.allocations || []).slice(),
    eventId: p.eventId || '',
    isEdit,
  });
  if (p.kind !== 'special') {
    fillAllocRows(p.allocations && p.allocations.length ? p.allocations : null);
  } else {
    updateEventHint();
  }
}

function fillAllocRows(manual) {
  const memberId = document.getElementById('pay-member')?.value;
  const amount = Number(document.getElementById('pay-amount')?.value) || 0;
  const paidAt = document.getElementById('pay-date')?.value;
  const rows = manual || store.previewAllocation(memberId, amount, paidAt);
  sheetCtx.allocations = rows;
  const wrap = document.getElementById('alloc-rows');
  if (!wrap) return;
  if (!rows.length) {
    const m = memberId ? store.memberById(memberId) : null;
    if (m && m.exemptRegular) {
      wrap.innerHTML = '<div class="hint">정기회비 면제 멤버입니다. 특별회비만 기록할 수 있습니다.</div>';
      updateAllocSum();
      return;
    }
  }
  wrap.innerHTML = rows.length ? rows.map((a) => {
    const [yy, mm] = a.period.split('-');
    return `<label class="alloc-row">
      <span>${yy}년 ${Number(mm)}월</span>
      <input type="number" min="0" step="1" value="${a.amount}" data-alloc="${a.period}" inputmode="numeric">
      <span class="alloc-won">원</span>
    </label>`;
  }).join('') : '<div class="hint">배분할 월이 없습니다. 금액과 가입일을 확인하세요.</div>';
  updateAllocSum();
}

function updateAllocSum() {
  const wrap = document.getElementById('alloc-rows');
  const label = document.getElementById('alloc-sum');
  const amount = Number(document.getElementById('pay-amount')?.value) || 0;
  if (!wrap || !label) return;
  let sum = 0;
  wrap.querySelectorAll('[data-alloc]').forEach((inp) => { sum += Number(inp.value) || 0; });
  const ok = sum === amount && amount > 0;
  label.innerHTML = `배분 ${money(sum)} / 입금 ${money(amount)} ${ok ? '<span class="badge badge-pos">일치</span>' : '<span class="badge badge-neg">불일치</span>'}`;
}

function updateEventHint() {
  const memberId = document.getElementById('pay-member')?.value;
  const eventId = document.getElementById('pay-event')?.value;
  const hint = document.getElementById('pay-event-hint');
  if (!hint) return;
  if (!eventId) { hint.textContent = '모임을 고르면 청구 금액을 채웁니다.'; return; }
  const st = store.specialStatus(eventId, memberId);
  if (!st) { hint.textContent = ''; return; }
  hint.textContent = st.attendee
    ? `참석자 · 청구 ${money(st.charge)} · 납부 ${money(st.paid)}`
    : '이 멤버는 참석자가 아닙니다. 참석자만 청구할 수 있습니다.';
  const amountEl = document.getElementById('pay-amount');
  if (amountEl && st.attendee && !amountEl.value) amountEl.value = String(st.charge);
}

/* -------- 지출 기록 시트 -------- */
function optionRowHtml(o, mi, oi) {
  return `<div class="opt-row" data-opt="${mi}-${oi}">
    <input type="text" name="opt-name" value="${esc(o.name || '')}" placeholder="옵션">
    <input type="number" name="opt-qty" value="${o.qty ?? 1}" inputmode="numeric" min="0" step="1" placeholder="수량">
    <input type="number" name="opt-price" value="${o.unitPrice ?? ''}" inputmode="numeric" step="1" placeholder="단가">
    <button type="button" class="icon-btn icon-btn-sm" data-action="option-remove" data-menu="${mi}" data-opt="${oi}" aria-label="옵션 삭제">${ic(I.x)}</button>
  </div>`;
}

function menuBlockHtml(m, mi) {
  return `<div class="menu-block" data-menu="${mi}">
    <div class="menu-row">
      <input type="text" name="menu-name" value="${esc(m.name || '')}" placeholder="메뉴 이름">
      <input type="number" name="menu-qty" value="${m.qty ?? 1}" inputmode="numeric" min="0" step="1" placeholder="수량">
      <input type="number" name="menu-price" value="${m.unitPrice ?? ''}" inputmode="numeric" step="1" placeholder="단가">
      <button type="button" class="icon-btn icon-btn-sm" data-action="menu-remove" data-menu="${mi}" aria-label="메뉴 삭제">${ic(I.x)}</button>
    </div>
    <div class="opt-list">${(m.options || []).map((o, oi) => optionRowHtml(o, mi, oi)).join('')}</div>
    <button type="button" class="opt-add" data-action="option-add" data-menu="${mi}">${ic(I.plus)}옵션 추가</button>
  </div>`;
}

function openExpenseSheet({ expense, period }) {
  const isEdit = !!expense;
  const e = expense || {
    date: `${period || ui.expensePeriod}-01`, vendor: '', memo: '',
    menus: [{ id: 'M1', name: '', qty: 1, unitPrice: '', options: [] }],
    deliveryFee: 0, discount: 0, receipt: null,
  };
  const html = `
    <form data-form="expense" data-id="${esc(e.id || '')}">
      <div class="field-row">
        <div class="field"><label>날짜</label><input type="date" name="date" value="${esc(e.date)}" required></div>
        <div class="field"><label>집행처</label><input type="text" name="vendor" value="${esc(e.vendor || '')}" placeholder="예: 샘플치킨"></div>
      </div>
      <div class="field"><label>메모</label><input type="text" name="memo" value="${esc(visibleMemo(e.memo))}" placeholder="선택"></div>

      <div class="field" style="margin-top:2px">
        <label>메뉴</label>
        <div id="menus-editor">${e.menus.map(menuBlockHtml).join('')}</div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="menu-add" style="align-self:flex-start;margin-top:2px">${ic(I.plus)}메뉴 추가</button>
      </div>

      <div class="order-extras">
        <label class="extra-row"><span>배달비</span><input type="number" name="deliveryFee" id="delivery-fee" value="${e.deliveryFee || ''}" inputmode="numeric" min="0" step="1" placeholder="0"></label>
        <label class="extra-row"><input type="checkbox" id="discount-check" ${e.discount ? 'checked' : ''}><span>할인</span><input type="number" name="discount" id="discount-amount" value="${e.discount || ''}" inputmode="numeric" min="0" step="1" placeholder="0" ${e.discount ? '' : 'disabled'}></label>
        <div class="order-total">합계 <b class="num" id="expense-total">${money(store.expenseTotal(e))}</b></div>
      </div>

      <div class="field" style="margin-top:10px">
        <label>영수증</label>
        <div id="receipt-slot">${receiptSlotHtml(e.receipt)}</div>
      </div>

      <div class="btn-row" style="margin-top:6px">
        <button type="submit" class="btn btn-primary">${isEdit ? '수정 저장' : '지출 추가'}</button>
        ${isEdit ? `<button type="button" class="btn btn-danger" data-action="delete-expense" data-id="${esc(e.id)}">삭제</button>` : ''}
      </div>
    </form>`;
  openSheet(isEdit ? '지출 기록 수정' : '지출 기록 추가', html, { kind: 'expense', pendingReceipt: e.receipt || null, expenseId: e.id || null });
}

function receiptSlotHtml(receipt) {
  if (receipt) {
    const src = receipt.previewUrl || (receipt.sample ? 'assets/sample-receipt.svg' : '');
    return `<div class="receipt-edit">
      <img src="${src}" alt="영수증 미리보기" class="receipt-edit-thumb">
      <div class="receipt-edit-meta">
        <b>${receipt.width || '—'} × ${receipt.height || '—'}px</b>
        <span>가로 500px · JPEG 일반 화질${receipt.bytes ? ` · ${Math.round(receipt.bytes / 1024)}KB` : ''}</span>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-action="receipt-clear">교체</button>
    </div>`;
  }
  return `<div class="receipt-pick">
    <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
      ${ic(I.camera)}촬영
      <input type="file" accept="image/*" capture="environment" data-receipt-input style="position:absolute;inset:0;opacity:0;font-size:0">
    </label>
    <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
      ${ic(I.image)}갤러리
      <input type="file" accept="image/*" data-receipt-input style="position:absolute;inset:0;opacity:0;font-size:0">
    </label>
  </div>`;
}

function openReceiptView(expenseId) {
  const e = store.expenses().find((x) => x.id === expenseId);
  if (!e || !e.receipt) return;
  const r = e.receipt;
  const src = r.sample ? 'assets/sample-receipt.svg' : '';
  const html = `
    <div class="zoom-stage"><img id="zoom-img" class="zoom-img" data-receipt-id="${esc(e.id)}" ${r.sample ? 'data-sample="1"' : ''} src="${src}" alt="영수증"></div>
    <div class="zoom-bar">
      <span class="zoom-meta" id="zoom-meta">${r.width || '—'} × ${r.height || '—'}px · ${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : ''}</span>
      <div class="zoom-tools">
        <button type="button" class="icon-btn icon-btn-sm" data-action="zoom-out" aria-label="축소">${ic(I.zoomOut)}</button>
        <span id="zoom-value">100%</span>
        <button type="button" class="icon-btn icon-btn-sm" data-action="zoom-in" aria-label="확대">${ic(I.zoomIn)}</button>
      </div>
    </div>`;
  openSheet('영수증', html, { kind: 'receipt', zoom: 1, expenseId });
  const img = document.getElementById('zoom-img');
  if (img) {
    const setMeta = () => {
      const meta = document.getElementById('zoom-meta');
      if (meta && img.naturalWidth) meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}px · ${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : ''}`;
    };
    if (img.complete) setMeta(); else img.addEventListener('load', setMeta, { once: true });
  }
}

function openReceiptEdit(expenseId) {
  const e = store.expenses().find((x) => x.id === expenseId);
  if (!e) return;
  const html = `<div id="receipt-slot">${receiptSlotHtml(e.receipt)}</div>
    <div class="btn-row" style="margin-top:14px">
      <button type="button" class="btn btn-primary" data-action="save-receipt">영수증 저장</button>
      <button type="button" class="btn btn-ghost" data-action="close-sheet">닫기</button>
    </div>`;
  openSheet('영수증', html, { kind: 'receipt', expenseId, pendingReceipt: e.receipt || null });
}

/* -------- 개인 납부 이력 팝업 -------- */
function openHistorySheet(memberId, y = Y) {
  const m = store.memberById(memberId);
  if (!m) return;
  const history = store.memberHistory(memberId, y);
  const total = history.reduce((s, h) => s + h.amount, 0);
  const html = `
    <div class="hist-head">
      <div class="hist-title-row">
        <b>${esc(m.name)} 납부 이력</b>
        <span class="hist-total num">${money(total)}</span>
      </div>
      <div class="hist-year">
        <button type="button" class="icon-btn icon-btn-sm" data-action="hist-year" data-id="${esc(memberId)}" data-year="${y - 1}" aria-label="이전 해">${ic(I.chevL)}</button>
        <span>${y}년</span>
        <button type="button" class="icon-btn icon-btn-sm" data-action="hist-year" data-id="${esc(memberId)}" data-year="${y + 1}" aria-label="다음 해">${ic(I.chevR)}</button>
      </div>
    </div>
    <div class="hist-list">
      ${history.length ? history.map((h) => `<div class="hist-row">
        <span class="hist-label">${esc(h.label)}</span>
        <span class="hist-date">${fmtDate(h.date)}</span>
        <span class="hist-amt num">${money(h.amount)}</span>
      </div>`).join('') : '<div class="empty">이 해의 납부 기록이 없습니다.</div>'}
    </div>
    <button type="button" class="btn btn-ghost btn-block" data-action="close-sheet" style="margin-top:14px">닫기</button>`;
  openSheet('납부 이력', html, { kind: 'history', historyScroll: 0 });
}

/* -------- 멤버 추가/수정 -------- */
function openAddMemberSheet() {
  const html = `
    <form data-form="member">
      <div class="field"><label>이름</label><input type="text" name="name" required placeholder="예: 멤버J"></div>
      <div class="field"><label>이메일 (로그인)</label><input type="email" name="email" placeholder="예: name@gmail.com"></div>
      <div class="field-row">
        <div class="field"><label>가입일</label><input type="date" name="joined" value="${kstDateStr()}"></div>
        <div class="field"><label>직책·파트</label>
          <select name="role">${ROLE_OPTIONS.map((r) => `<option value="${r}" ${r === '보컬' ? 'selected' : ''}>${r}</option>`).join('')}</select>
        </div>
      </div>
      <div class="field">
        <label>상태</label>
        <select name="status"><option value="active">활동</option><option value="pending">승인 대기</option></select>
      </div>
      <label class="check" style="margin-bottom:10px"><input type="checkbox" name="exemptRegular"><span>정기회비 면제</span></label>
      <button type="submit" class="btn btn-primary btn-block">멤버 추가</button>
    </form>`;
  openSheet('멤버 추가', html, { kind: 'member' });
}

function openMemberEditSheet(memberId) {
  const m = store.memberById(memberId);
  if (!m) return;
  const html = `
    <form data-form="member-edit" data-id="${esc(m.id)}">
      <div class="field"><label>이름</label><input type="text" name="name" value="${esc(m.name)}" required></div>
      <div class="field"><label>로그인 이메일</label><input type="email" value="${esc(m.email || '')}" readonly disabled><span class="hint">로그인 계정이라 앱에서 바꿀 수 없습니다.</span></div>
      <div class="field-row">
        <div class="field"><label>가입일</label><input type="date" name="joined" value="${esc(m.joined)}"></div>
        <div class="field"><label>직책·파트</label>
          <select name="role">${ROLE_OPTIONS.map((r) => `<option value="${r}" ${r === m.role ? 'selected' : ''}>${r}</option>`).join('')}</select>
        </div>
      </div>
      <label class="check" style="margin:4px 0 12px"><input type="checkbox" name="exemptRegular" ${m.exemptRegular ? 'checked' : ''}><span>정기회비 면제 (월 회비 모수에서 제외)</span></label>

      <div class="callout" style="margin-bottom:10px">${ic(I.info)}<div>총무 권한은 인수인계에서만 바뀝니다.</div></div>
      <button type="submit" class="btn btn-primary btn-block">저장</button>
    </form>`;
  openSheet('멤버 수정', html, { kind: 'member-edit' });
}

/* -------- 특별모임 -------- */
function openEventSheet(eventId) {
  const ev = eventId ? store.eventById(eventId) : null;
  const list = store.members().filter((m) => m.status === 'active' || m.status === 'left');
  const html = `
    <form data-form="event" data-id="${ev ? esc(ev.id) : ''}">
      <div class="field"><label>모임 이름</label><input type="text" name="name" value="${ev ? esc(ev.name) : ''}" placeholder="예: 12월 송년회" required></div>
      <div class="field-row">
        <div class="field"><label>모임 날짜</label><input type="date" name="date" value="${ev ? esc(ev.date) : kstDateStr()}" required></div>
        <div class="field"><label>1인당 금액</label><input type="number" name="amount" min="0" step="1" value="${ev ? ev.amount : ''}" placeholder="예: 25000" required></div>
      </div>
      <div class="field">
        <label>참석자 <span class="hint">참석자만 청구합니다</span></label>
        <div class="check-list">
          ${list.map((m) => `<label class="check"><input type="checkbox" name="attendee" value="${m.id}" ${ev && (ev.attendees || []).includes(m.id) ? 'checked' : ''}><span>${esc(m.name)} <small>${esc(m.role || '')}${m.status === 'left' ? ' · 탈퇴' : ''}</small></span></label>`).join('')}
        </div>
      </div>
      <div class="field"><label>메모</label><input type="text" name="memo" value="${ev ? esc(ev.memo || '') : ''}" placeholder="선택"></div>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary">${ev ? '수정 저장' : '모임 추가'}</button>
        ${ev ? `<button type="button" class="btn btn-danger" data-action="delete-event" data-id="${esc(ev.id)}">삭제</button>` : ''}
      </div>
    </form>`;
  openSheet(ev ? '특별모임 수정' : '특별모임 추가', html, { kind: 'event' });
}

/* -------- 공지 작성/보기 -------- */
function openNoticeSheet(noticeId) {
  const n = store.noticeById(noticeId);
  if (!n) return;
  const treas = store.isTreasurer();
  const account = n.account ? store.state.settings.account : null;
  const html = `
    <div class="notice-view">
      <div class="notice-view-meta">${fmtDate(n.createdAt.slice(0, 10))}${n.pinned ? ' · 고정' : ''}${n.music ? ' · 악보 관련' : ''}</div>
      <p class="notice-view-body">${esc(n.body).replace(/\n/g, '<br>')}</p>
      ${account ? `<div class="account-box">
        <div class="account-info"><b>${esc(account.bank)}</b><span class="num">${esc(account.number)}</span><small>예금주 ${esc(account.holder)}</small></div>
        <button type="button" class="btn btn-soft btn-sm" data-action="copy-account" data-number="${esc(account.number)}">${ic(I.copy)}복사</button>
      </div>` : ''}
    </div>
    ${treas ? `<div class="btn-row" style="margin-top:14px">
      <button type="button" class="btn btn-ghost btn-sm" data-action="edit-notice" data-id="${esc(n.id)}">${ic(I.edit)}수정</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="pin-notice" data-id="${esc(n.id)}">${ic(I.pin)}${n.pinned ? '고정 해제' : '고정'}</button>
      <button type="button" class="btn btn-danger btn-sm" data-action="delete-notice" data-id="${esc(n.id)}">${ic(I.trash)}삭제</button>
    </div>` : ''}`;
  openSheet(n.title, html, { kind: 'notice' });
}

function openNoticeEditSheet(noticeId) {
  const n = noticeId ? store.noticeById(noticeId) : null;
  const html = `
    <form data-form="notice" data-id="${n ? esc(n.id) : ''}">
      <div class="field"><label>제목</label><input type="text" name="title" value="${n ? esc(n.title) : ''}" required placeholder="예: 12월 송년회 안내"></div>
      <div class="field"><label>내용</label><textarea name="body" rows="6" placeholder="멤버에게 보여 줄 내용">${n ? esc(n.body) : ''}</textarea></div>
      <label class="check" style="margin-bottom:8px"><input type="checkbox" name="pinned" ${n && n.pinned ? 'checked' : ''}><span>상단 고정</span></label>
      <label class="check" style="margin-bottom:8px"><input type="checkbox" name="music" ${n && n.music ? 'checked' : ''}><span>악보 관련 공지 (악보함 상단 배너 표시)</span></label>
      <label class="check" style="margin-bottom:12px"><input type="checkbox" name="account" ${n && n.account ? 'checked' : ''}><span>고정 계좌 안내 (계좌번호 복사 버튼 표시)</span></label>
      <button type="submit" class="btn btn-primary btn-block">${n ? '수정 저장' : '공지 등록'}</button>
    </form>`;
  openSheet(n ? '공지 수정' : '공지 작성', html, { kind: 'notice-edit' });
}

/* -------- 악보함 연결 -------- */
function openDriveSheet() {
  const s = store.settings.get();
  const html = `
    <div class="callout" style="margin-bottom:12px">${ic(I.info)}<div>총무가 공유한 드라이브 폴더 링크를 붙여 넣으면 악보함과 연결합니다.</div></div>
    <div class="field">
      <label>공유 폴더 링크</label>
      <input type="url" name="driveUrl" id="drive-url" placeholder="https://drive.google.com/drive/folders/..." value="">
      <span class="hint">폴더를 열었을 때 주소창의 링크를 그대로 붙여 넣으세요.</span>
    </div>
    <div class="btn-row">
      <button type="button" class="btn btn-primary" data-action="test-drive">연결 확인</button>
      <button type="button" class="btn btn-ghost" data-action="save-drive">저장</button>
    </div>
    <div id="drive-test" style="margin-top:12px"></div>`;
  openSheet('악보함 연결', html, { kind: 'drive', current: s.driveFolderId });
}

/* -------- 인수인계 -------- */
function openHandoverSheet() {
  const me = store.currentMember();
  const candidates = store.members().filter((m) => m.status === 'active' && m.id !== me.id);
  const html = `
    <div class="steps">
      <div class="step"><b>1</b><span>새 총무를 고릅니다.</span></div>
      <div class="step"><b>2</b><span>새 총무가 동의하고 자신의 Google Drive 접근을 허용합니다.</span></div>
      <div class="step"><b>3</b><span>새 총무 드라이브에 장부·영수증을 복사하고 행·합계·영수증을 검증합니다.</span></div>
      <div class="step"><b>4</b><span>검증이 끝나면 저장 위치와 총무 권한을 한 번에 넘기고, 이전 총무는 일반 멤버가 됩니다.</span></div>
    </div>
    <div class="field" style="margin-top:12px">
      <label>새 총무</label>
      <select id="handover-to">${candidates.map((m) => `<option value="${m.id}">${esc(m.name)} · ${esc(m.role || '')}</option>`).join('')}</select>
    </div>
    <label class="check" style="margin-bottom:8px"><input type="checkbox" id="handover-consent"><span>새 총무가 인수인계에 동의했습니다.</span></label>
    <label class="check" style="margin-bottom:12px"><input type="checkbox" id="handover-drive"><span>새 총무가 Google Drive 접근을 허용했습니다.</span></label>
    <button type="button" class="btn btn-primary btn-block" data-action="start-handover">인수인계 시작</button>
    <div id="handover-out" style="margin-top:12px"></div>`;
  openSheet('총무 인수인계', html, { kind: 'handover' });
}

function handoverStepLabel(key) {
  return {
    begin: '인수인계 준비', target: '새 저장소 만들기', copy: '데이터·영수증 복사',
    verify: '무결성 검증', commit: '저장 위치·역할 전환', revoke: '이전 총무 권한 회수',
  }[key] || key;
}

function renderHandoverSteps(steps, final) {
  const out = document.getElementById('handover-out');
  if (!out) return;
  const rows = steps.map((s) => `<div class="hs-row">
    <span>${esc(handoverStepLabel(s.key))}${s.detail ? `<small class="hs-detail">${esc(s.detail)}</small>` : ''}</span>
    <b class="badge ${s.status === 'done' ? 'badge-pos' : s.status === 'failed' ? 'badge-neg' : 'badge-warn'}">${s.status === 'done' ? '완료' : s.status === 'failed' ? '중단' : '진행'}</b>
  </div>`).join('');
  let tail = '';
  if (final) {
    tail = final.ok
      ? `<div class="callout" style="margin-top:10px">${ic(I.check)}<div>인수인계를 마쳤습니다. 새 총무에게 저장 위치와 권한이 넘어갔고, 이전 총무는 일반 멤버가 되었습니다.</div></div>`
      : `<div class="callout danger" style="margin-top:10px">${ic(I.alert)}<div>인수인계를 중단했습니다${final.stage ? ` (${esc(handoverStepLabel(final.stage))})` : ''}. ${esc(final.message || '')}<br>기존 데이터와 역할은 그대로입니다.${final.problems && final.problems.length ? '<br>' + final.problems.slice(0, 3).map(esc).join(' / ') : ''}</div></div>`;
  }
  out.innerHTML = `<div class="handover-status">${rows}</div>${tail}`;
}

function openConnectionSheet() {
  const c = CONN;
  const f = c.firebase || {};
  const html = `
    <div class="callout" style="margin-bottom:12px">${ic(I.lock)}<div>여기서 저장하는 값은 이 기기 브라우저(localStorage)에만 남습니다. 비밀키·서비스 계정은 앱에 넣지 않습니다. 실제 계정·권한·배포는 디렉터가 별도로 승인해야 합니다.</div></div>
    <form data-form="connection">
      <div class="field"><label>Apps Script 웹 앱 URL (/exec)</label><input type="url" name="appsScriptUrl" value="${esc(c.appsScriptUrl || '')}" placeholder="https://script.google.com/macros/s/.../exec"></div>
      <div class="field"><label>OAuth Client ID</label><input type="text" name="clientId" value="${esc(c.clientId || '')}" placeholder="....apps.googleusercontent.com"></div>
      <div class="field"><label>GAS 계정 이메일 (편집자 공유 대상)</label><input type="email" name="gasAccountEmail" value="${esc(c.gasAccountEmail || '')}"></div>
      <div class="field"><label>Firebase 프로젝트 ID</label><input type="text" name="fbProjectId" value="${esc(f.projectId || '')}"></div>
      <div class="field"><label>Firebase API 키</label><input type="text" name="fbApiKey" value="${esc(f.apiKey || '')}"></div>
      <div class="field"><label>Firebase Sender ID</label><input type="text" name="fbSenderId" value="${esc(f.messagingSenderId || '')}"></div>
      <div class="field"><label>FCM VAPID 공개 키</label><input type="text" name="vapidKey" value="${esc(c.vapidKey || '')}"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">저장 후 다시 열기</button></div>
    </form>`;
  openSheet('서버 연결 설정', html, { kind: 'connection' });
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
      case 'btn-blocked-back':
        showGate();
        return;
      case 'goto-tab':
        goTab(el.dataset.tab);
        return;
      case 'goto-dues-month':
        ui.duesPeriod = el.dataset.month;
        goTab('dues');
        return;
      case 'month': {
        const scope = el.dataset.scope;
        const home = el.dataset.home === '1';
        const cur = home ? ui.homePeriod : (scope === 'dues' ? ui.duesPeriod : ui.expensePeriod);
        const mm = Number(cur.slice(5)) + Number(el.dataset.dir);
        if (mm < 1 || mm > 12) return;
        const next = `${Y}-${String(mm).padStart(2, '0')}`;
        if (home) ui.homePeriod = next;
        else if (scope === 'dues') ui.duesPeriod = next;
        else ui.expensePeriod = next;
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
      case 'toggle-dues': {
        const k = el.dataset.key;
        if (ui.duesOpen.has(k)) ui.duesOpen.delete(k); else ui.duesOpen.add(k);
        render();
        return;
      }
      case 'toggle-date': {
        const d = el.dataset.date;
        if (ui.expenseDates.has(d)) ui.expenseDates.delete(d); else ui.expenseDates.add(d);
        render();
        return;
      }
      case 'toggle-notice': {
        const id = el.dataset.id;
        if (ui.noticesOpen.has(id)) ui.noticesOpen.delete(id); else ui.noticesOpen.add(id);
        render();
        return;
      }
      case 'toggle-event': {
        const id = el.dataset.id;
        if (ui.eventsOpen.has(id)) ui.eventsOpen.delete(id); else ui.eventsOpen.add(id);
        render();
        return;
      }
      case 'add-event-payment': {
        const ev = store.eventById(el.dataset.event);
        openPaymentSheet({ kind: 'special', eventId: el.dataset.event, memberId: el.dataset.member, period: ev ? String(ev.date).slice(0, 7) : ui.duesPeriod });
        return;
      }
      case 'open-expense': {
        const ex = store.expenses().find((x) => x.id === el.dataset.id);
        if (!ex) return;
        ui.expensePeriod = ex.date.slice(0, 7);
        ui.expenseDates.add(ex.date);
        ui.expenseFocus = { id: ex.id, date: ex.date, fromHome: true };
        ui.tab = 'expense';
        render();
        return;
      }
      case 'back-home':
        ui.expenseFocus = null;
        ui.tab = 'home';
        render();
        return;
      case 'open-sheet': {
        const which = el.dataset.sheet;
        if (which === 'add-member') openAddMemberSheet();
        else if (which === 'handover') openHandoverSheet();
        else if (which === 'drive') openDriveSheet();
        return;
      }
      case 'close-sheet':
        closeSheet();
        return;
      case 'add-payment':
        openPaymentSheet({ period: el.dataset.period || ui.duesPeriod, memberId: el.dataset.member });
        return;
      case 'edit-payment': {
        const p = store.payments().find((x) => x.id === el.dataset.id);
        if (p) openPaymentSheet({ payment: p });
        return;
      }
      case 'delete-payment':
        askConfirm('이 입금 기록을 삭제할까요? 되돌릴 수 없습니다.', '삭제', () => {
          store.removePayment(el.dataset.id);
          toast('삭제했습니다');
          render();
        });
        return;
      case 'pay-kind': {
        const kind = el.dataset.kind;
        sheetCtx.paymentKind = kind;
        document.querySelectorAll('#pay-kind button').forEach((b) => b.classList.toggle('on', b.dataset.kind === kind));
        const eventField = document.getElementById('pay-event-field');
        const allocWrap = document.getElementById('alloc-wrap');
        if (eventField) eventField.hidden = kind !== 'special';
        if (allocWrap) allocWrap.hidden = kind === 'special';
        if (kind === 'special') updateEventHint();
        else fillAllocRows();
        return;
      }
      case 'alloc-auto':
        fillAllocRows();
        return;
      case 'add-expense':
        openExpenseSheet({ period: el.dataset.period || ui.expensePeriod });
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
      case 'menu-add': {
        const wrap = document.getElementById('menus-editor');
        const mi = wrap.querySelectorAll('.menu-block').length;
        wrap.insertAdjacentHTML('beforeend', menuBlockHtml({ name: '', qty: 1, unitPrice: '', options: [] }, mi));
        renumberMenus();
        updateExpenseTotal();
        return;
      }
      case 'menu-remove': {
        const wrap = document.getElementById('menus-editor');
        const blocks = wrap.querySelectorAll('.menu-block');
        if (blocks.length <= 1) { toast('메뉴는 1개 이상 필요합니다', true); return; }
        blocks[Number(el.dataset.menu)].remove();
        renumberMenus();
        updateExpenseTotal();
        return;
      }
      case 'option-add': {
        const block = document.querySelector(`.menu-block[data-menu="${el.dataset.menu}"]`);
        if (!block) return;
        const mi = Number(el.dataset.menu);
        const oi = block.querySelectorAll('.opt-row').length;
        block.querySelector('.opt-list').insertAdjacentHTML('beforeend', optionRowHtml({ name: '', qty: 1, unitPrice: '' }, mi, oi));
        return;
      }
      case 'option-remove': {
        const block = document.querySelector(`.menu-block[data-menu="${el.dataset.menu}"]`);
        if (!block) return;
        const rows = block.querySelectorAll('.opt-row');
        rows[Number(el.dataset.opt)]?.remove();
        return;
      }
      case 'open-receipt-view':
        openReceiptView(el.dataset.id);
        return;
      case 'open-receipt-edit':
        openReceiptEdit(el.dataset.id);
        return;
      case 'receipt-clear': {
        const slot = document.getElementById('receipt-slot');
        sheetCtx.pendingReceipt = null;
        if (slot) slot.innerHTML = receiptSlotHtml(null);
        return;
      }
      case 'zoom-in':
      case 'zoom-out': {
        const step = a === 'zoom-in' ? 0.5 : -0.5;
        const next = Math.max(1, Math.min(4, (sheetCtx.zoom || 1) + step));
        sheetCtx.zoom = next;
        const img = document.getElementById('zoom-img');
        const val = document.getElementById('zoom-value');
        if (img) img.style.width = `${Math.round(next * 100)}%`;
        if (val) val.textContent = Math.round(next * 100) + '%';
        return;
      }
      case 'open-history':
        openHistorySheet(el.dataset.id);
        return;
      case 'hist-year':
        openHistorySheet(el.dataset.id, Number(el.dataset.year));
        return;
      case 'music-open': {
        ui.musicPath = ui.musicPath.concat([{ id: el.dataset.id, name: el.dataset.name }]);
        ui.music = null;
        pushNav();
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
      case 'music-up':
        if (ui.musicPath.length) {
          ui.musicPath = ui.musicPath.slice(0, -1);
          ui.music = null;
          render();
        }
        return;
      case 'music-refresh':
        clearCache();
        ui.music = null;
        render();
        toast('악보함을 새로 불러왔습니다');
        return;
      case 'music-refresh-banner':
        clearCache();
        await refreshMusicAndGo();
        return;
      case 'music-file': {
        const url = el.dataset.url;
        if (!url) return;
        if (el.dataset.real !== '1') { toast('이 항목은 내려받을 수 없습니다.', true); return; }
        const aEl = document.createElement('a');
        aEl.href = url;
        aEl.setAttribute('download', el.dataset.name || '');
        aEl.rel = 'noopener';
        document.body.appendChild(aEl);
        aEl.click();
        aEl.remove();
        toast('다운로드를 시작합니다');
        return;
      }
      case 'approve-member':
        if (sync && sync.enabled) await sync.memberApproved(el.dataset.id);
        store.approveMember(el.dataset.id);
        toast('승인했습니다');
        render();
        return;
      case 'reject-member': {
        const m = store.memberById(el.dataset.id);
        openSheet('가입 거절', `<p class="hint" style="margin-bottom:8px">${esc(m ? m.name : '')} 님의 가입을 거절합니다. 거절 이력은 내부에 보존되고, 다시 신청하면 새로 승인해야 합니다.</p>
          <div class="field"><label>사유 (내부 기록)</label><input type="text" id="reject-reason" placeholder="예: 밴드 활동 이력 확인 필요"></div>
          <div class="btn-row"><button type="button" class="btn btn-danger" data-action="confirm-reject" data-id="${esc(el.dataset.id)}">거절</button><button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button></div>`, { kind: 'reject' });
        return;
      }
      case 'confirm-reject': {
        const reason = document.getElementById('reject-reason')?.value || '';
        try {
          if (sync && sync.enabled) await sync.memberRejected(el.dataset.id, reason);
          store.rejectMember(el.dataset.id, reason, kstDateStr());
          closeSheet();
          toast('가입을 거절했습니다');
          render();
        } catch (err) {
          toast(err.message || '거절하지 못했습니다', true);
        }
        return;
      }
      case 'leave-member':
        askConfirm('탈퇴 처리할까요? 과거 기록은 보존되고 다음 달부터 회비 대상에서 빠집니다.', '탈퇴 처리', () => {
          try {
            if (sync && sync.enabled) sync.memberLeft(el.dataset.id);
            store.leaveMember(el.dataset.id, kstDateStr());
            toast('탈퇴 처리했습니다');
            render();
          } catch (err) {
            toast(err.message || '탈퇴 처리하지 못했습니다', true);
          }
        });
        return;
      case 'edit-member':
        openMemberEditSheet(el.dataset.id);
        return;
      case 'new-event':
        openEventSheet(null);
        return;
      case 'edit-event':
        openEventSheet(el.dataset.id);
        return;
      case 'delete-event':
        askConfirm('이 특별모임을 삭제할까요? 납부 기록이 있으면 삭제되지 않습니다.', '삭제', () => {
          store.removeEvent(el.dataset.id);
          toast('삭제했습니다');
          render();
        });
        return;
      case 'new-notice':
        openNoticeEditSheet(null);
        return;
      case 'edit-notice':
        closeSheet();
        openNoticeEditSheet(el.dataset.id);
        return;
      case 'pin-notice':
        store.toggleNoticePin(el.dataset.id);
        toast('공지 고정을 바꿨습니다');
        render();
        return;
      case 'delete-notice':
        askConfirm('이 공지를 삭제할까요?', '삭제', () => {
          store.removeNotice(el.dataset.id);
          toast('삭제했습니다');
          render();
        });
        return;
      case 'copy-account': {
        const number = el.dataset.number || '';
        try {
          await navigator.clipboard.writeText(number);
          toast('계좌번호를 복사했습니다');
        } catch (err) {
          toast('복사하지 못했습니다. 계좌번호를 길게 눌러 복사해 주세요.', true);
        }
        return;
      }
      case 'enable-notify': {
        try {
          if (CONNECTED && api) {
            const res = await enablePush(api);
            toast(res.ok ? '새 공지 알림을 등록했습니다' : (res.reason || '알림을 등록하지 못했습니다'), !res.ok);
          } else {
            const perm = await Notification.requestPermission();
            toast(perm === 'granted' ? '앱을 열어 둔 동안 새 공지를 알려 드립니다' : '알림이 허용되지 않았습니다', perm !== 'granted');
          }
          const me = store.currentMember();
          const s = store.settings.get();
          try { store.settings.set({ pushAskedAt: Object.assign({}, s.pushAskedAt || {}, { [me.id]: new Date().toISOString() }) }); } catch (err) {}
          render();
        } catch (err) { toast('알림 권한을 요청하지 못했습니다', true); }
        return;
      }
      case 'save-receipt': {
        if (!sheetCtx.pendingReceipt || !sheetCtx.expenseId) return;
        const r = sheetCtx.pendingReceipt;
        store.attachReceipt(sheetCtx.expenseId, {
          width: r.width, height: r.height, bytes: r.bytes, capturedAt: r.capturedAt, readable: !!r.readable,
        });
        if (r.blob) { try { await idb.put(sheetCtx.expenseId, r.blob); } catch (err) { toast('영수증 이미지를 기기에 저장하지 못했습니다', true); } }
        closeSheet();
        toast('영수증을 첨부했습니다');
        render();
        return;
      }
      case 'test-drive': {
        const input = document.getElementById('drive-url');
        const out = document.getElementById('drive-test');
        const id = parseFolderId(input.value);
        if (!id) { out.innerHTML = `<div class="callout warn">${ic(I.alert)}<div>링크를 확인해 주세요. 드라이브 폴더 주소가 아닙니다.</div></div>`; return; }
        out.innerHTML = `<div class="callout">${ic(I.info)}<div>연결을 확인하는 중…</div></div>`;
        const probe = Object.assign({}, store.settings.get(), { driveFolderId: id, driveApiKey: '', appsScriptUrl: '' });
        const res = await listFolder(id, probe, store.state.driveTree);
        out.innerHTML = res.failed
          ? `<div class="callout warn">${ic(I.alert)}<div>링크는 확인했지만 목록을 읽지 못했습니다. 서버 연결 후 표시됩니다.</div></div>`
          : `<div class="callout">${ic(I.check)}<div>링크를 확인했습니다 (폴더 ID ${esc(id.slice(0, 6))}…). 저장하면 악보함에 연결됩니다.</div></div>`;
        sheetCtx.driveId = id;
        return;
      }
      case 'save-drive': {
        const input = document.getElementById('drive-url');
        const id = parseFolderId(input.value) || sheetCtx.driveId;
        if (!id) { toast('공유 폴더 링크를 입력하세요', true); return; }
        store.settings.set({ driveFolderId: id });
        clearCache();
        ui.music = null;
        closeSheet();
        toast('악보함 연결을 저장했습니다');
        goTab('music');
        return;
      }
      case 'start-handover': {
        const to = document.getElementById('handover-to')?.value;
        const consent = document.getElementById('handover-consent')?.checked;
        const drive = document.getElementById('handover-drive')?.checked;
        const out = document.getElementById('handover-out');
        const target = store.memberById(to);
        if (!to || !target) { toast('새 총무를 고르세요', true); return; }
        if (!consent || !drive) { toast('새 총무의 동의와 Drive 접근 허용을 확인하세요', true); return; }
        if (CONNECTED && auth) {
          try { await auth.getDriveToken(); } catch (err) { toast(err.message || 'Drive 접근을 허용해야 인수인계할 수 있습니다', true); return; }
        }
        if (out) out.innerHTML = `<div class="callout">${ic(I.info)}<div>인수인계를 진행하는 중…</div></div>`;
        let steps = [];
        const adapter = CONNECTED
          ? createServerAdapter({ api, auth, gasAccountEmail: CONN.gasAccountEmail })
          : makeMockAdapter();
        try {
          const res = await runHandover({
            store, adapter, toMemberId: to,
            onStep: (key, status, detail) => {
              const i = steps.findIndex((x) => x.key === key);
              if (i < 0) steps.push({ key, status, detail }); else steps[i] = { key, status, detail };
              renderHandoverSteps(steps);
            },
          });
          renderHandoverSteps(steps, res);
          if (res.ok) {
            toast('인수인계를 마쳤습니다');
            setTimeout(() => { closeSheet(); render(); }, 900);
          } else {
            toast(res.message || '인수인계를 중단했습니다', true);
          }
        } catch (err) {
          toast(err.message || '인수인계를 시작하지 못했습니다', true);
        }
        return;
      }
      case 'export-xlsx': {
        const c = store.compute();
        const bytes = buildLedgerWorkbook({
          members: store.members(), payments: store.payments(), expenses: store.expenses(), notices: store.notices(),
          meta: store.state.meta, computed: c, events: store.events(), settings: store.state.settings,
        });
        const name = `블루포켓_장부_${Y}${String(TODAY.m).padStart(2, '0')}${String(TODAY.d).padStart(2, '0')}_${store.state.meta.dataMode === 'sample' ? '샘플' : '실데이터'}.xlsx`;
        downloadBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
        toast('엑셀 파일을 내려받았습니다');
        return;
      }
      case 'export-json': {
        const c = store.compute();
        const text = buildSnapshot(store.state, c);
        downloadBlob(new Blob([text], { type: 'application/json' }), `블루포켓_전체백업_${Y}.json`);
        toast('전체 JSON 백업을 내려받았습니다');
        return;
      }
      case 'export-zip': {
        const c = store.compute();
        const me = store.currentMember();
        const zip = await buildBackupZip({
          state: store.state, computed: c,
          getReceipt: async (expenseId) => {
            try { const blob = await idb.get(expenseId); return blob ? new Uint8Array(await blob.arrayBuffer()) : null; } catch (e) { return null; }
          },
        });
        downloadBlob(new Blob([zip.bytes], { type: 'application/zip' }), `블루포켓_백업_영수증포함_${Y}.zip`);
        const miss = zip.manifest.receipts.filter((r) => !r.included).length;
        toast(miss ? `ZIP 백업을 내려받았습니다 (영수증 ${miss}건은 기기에 없어 제외)` : '영수증 포함 ZIP 백업을 내려받았습니다');
        return;
      }
      case 'reset-data':
        askConfirm('샘플 데이터를 처음 상태로 되돌릴까요? 이 기기의 입력이 사라집니다.', '초기화', () => {
          store.reset();
          ui.homePeriod = NOW_PERIOD;
          ui.duesPeriod = NOW_PERIOD;
          ui.expensePeriod = latestExpensePeriod();
          ui.duesOpen.clear();
          ui.expenseDates.clear();
          ui.music = null;
          toast('초기화했습니다');
          render();
        });
        return;
      case 'restore-apply': {
        const restored = sheetCtx.restore;
        if (!restored || !restored.ok) { toast('복원할 검증 결과가 없습니다', true); return; }
        applyRestored(store, restored);
        if (restored.receipts && restored.receipts.size) {
          for (const [expenseId, bytes] of restored.receipts) {
            try { await idb.put(expenseId, new Blob([bytes], { type: 'image/jpeg' })); } catch (e) {}
          }
        }
        ui.homePeriod = NOW_PERIOD;
        ui.duesPeriod = NOW_PERIOD;
        ui.expensePeriod = latestExpensePeriod();
        ui.duesOpen.clear();
        ui.expenseDates.clear();
        ui.noticesOpen.clear();
        ui.eventsOpen.clear();
        ui.music = null;
        toast('백업을 이 기기에 복원했습니다');
        closeSheet();
        render();
        return;
      }
      case 'confirm-ok': {
        const fn = sheetCtx.onOk;
        closeSheet();
        if (fn) fn();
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

function askConfirm(message, okLabel, onOk) {
  const html = `<p style="font-size:13px;color:var(--text-2);line-height:1.65">${esc(message)}</p>
    <div class="btn-row" style="margin-top:16px">
      <button type="button" class="btn btn-danger" data-action="confirm-ok">${esc(okLabel)}</button>
      <button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button>
    </div>`;
  openSheet('확인', html, { kind: 'confirm', onOk });
}

/* 영수증 입력 */
document.addEventListener('change', async (e) => {
  if (e.target.matches('[data-restore-input]')) {
    const input = e.target;
    const out = document.getElementById('restore-out');
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      let result;
      const buf = new Uint8Array(await file.arrayBuffer());
      const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
      if (isZip) result = restoreFromZip(buf);
      else result = validateSnapshot(new TextDecoder().decode(buf));
      sheetCtx.restore = result;
      if (out) {
        out.innerHTML = result.ok
          ? `<div class="callout">${ic(I.check)}<div><b>복원 검증 통과</b><br>멤버 ${result.state.members.length}명 · 입금 ${result.state.payments.length}건 · 지출 ${result.state.expenses.length}건 · 영수증 ${result.receipts ? result.receipts.size : 0}건<br>총수입 ${money(result.totals.income)} · 총지출 ${money(result.totals.expense)} · 잔액 ${money(result.totals.balance)}</div></div>
            <div class="btn-row" style="margin-top:8px"><button type="button" class="btn btn-primary btn-sm" data-action="restore-apply">이 기기에 복원</button></div>`
          : `<div class="callout danger">${ic(I.alert)}<div><b>복원 검증 실패</b><br>${result.problems.slice(0, 5).map(esc).join('<br>')}</div></div>`;
      }
    } catch (err) {
      if (out) out.innerHTML = `<div class="callout danger">${ic(I.alert)}<div>파일을 읽지 못했습니다: ${esc(err.message)}</div></div>`;
    }
    input.value = '';
    return;
  }
  if (e.target.id === 'pay-member' || e.target.id === 'pay-date') {
    if (sheetCtx.paymentKind !== 'special') fillAllocRows();
    else updateEventHint();
    return;
  }
  if (e.target.id === 'pay-amount') {
    if (sheetCtx.paymentKind !== 'special') fillAllocRows();
    return;
  }
  if (e.target.id === 'pay-event') { updateEventHint(); return; }
  if (e.target.id === 'discount-check') {
    const amt = document.getElementById('discount-amount');
    if (amt) { amt.disabled = !e.target.checked; if (!e.target.checked) amt.value = ''; }
    updateExpenseTotal();
    return;
  }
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
      capturedAt: new Date().toISOString(), previewUrl, blob: r.blob,
    };
    const slot = document.getElementById('receipt-slot');
    const warn = r.sourceWidth < 500
      ? `<div class="callout warn" style="margin-top:8px">${ic(I.alert)}<div>원본 가로가 500px보다 작아 확대하지 않고 저장합니다.</div></div>`
      : r.bytes < 25000
        ? `<div class="callout warn" style="margin-top:8px">${ic(I.alert)}<div>압축 결과가 작습니다(${Math.round(r.bytes / 1024)}KB). 글자가 흐리면 다시 촬영하세요.</div></div>`
        : '';
    if (slot) {
      slot.innerHTML = `<div class="receipt-edit">
        <img src="${previewUrl}" alt="영수증 미리보기" class="receipt-edit-thumb">
        <div class="receipt-edit-meta"><b>${r.width} × ${r.height}px</b><span>원본 ${r.sourceWidth} × ${r.sourceHeight} → 가로 500px 기준</span></div>
      </div>${warn}`;
    }
  } catch (err) {
    toast('이미지를 처리하지 못했습니다: ' + err.message, true);
  }
});

/* 입력 중 합계 갱신 */
document.addEventListener('input', (e) => {
  if (e.target.closest('#menus-editor')) updateExpenseTotal();
  if (e.target.id === 'delivery-fee' || e.target.id === 'discount-amount') updateExpenseTotal();
  if (e.target.matches('[data-alloc]')) updateAllocSum();
});

function renumberMenus() {
  document.querySelectorAll('#menus-editor .menu-block').forEach((block, mi) => {
    block.dataset.menu = String(mi);
    block.querySelectorAll('[data-action="menu-remove"]').forEach((b) => { b.dataset.menu = String(mi); });
    block.querySelectorAll('.opt-row').forEach((row, oi) => {
      row.dataset.opt = `${mi}-${oi}`;
      row.querySelectorAll('[data-action="option-remove"]').forEach((b) => { b.dataset.menu = String(mi); b.dataset.opt = String(oi); });
    });
    block.querySelectorAll('[data-action="option-add"]').forEach((b) => { b.dataset.menu = String(mi); });
  });
}

function updateExpenseTotal() {
  const wrap = document.getElementById('menus-editor');
  const label = document.getElementById('expense-total');
  if (!wrap || !label) return;
  let total = 0;
  wrap.querySelectorAll('.menu-block').forEach((block) => {
    const qty = Number(block.querySelector('[name="menu-qty"]')?.value) || 0;
    const price = Number(block.querySelector('[name="menu-price"]')?.value) || 0;
    total += qty * price;
    block.querySelectorAll('.opt-row').forEach((row) => {
      const oq = Number(row.querySelector('[name="opt-qty"]')?.value) || 0;
      const op = Number(row.querySelector('[name="opt-price"]')?.value) || 0;
      total += oq * op;
    });
  });
  total += Number(document.getElementById('delivery-fee')?.value) || 0;
  const discOn = document.getElementById('discount-check')?.checked;
  total -= discOn ? (Number(document.getElementById('discount-amount')?.value) || 0) : 0;
  label.textContent = money(Math.max(total, 0)) + (total < 0 ? ' (확인 필요)' : '');
}

/* 폼 제출 */
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const kind = form.dataset.form;
  try {
    if (kind === 'payment') {
      const fd = new FormData(form);
      const payKind = sheetCtx.paymentKind === 'special' ? 'special' : 'regular';
      const payload = {
        memberId: fd.get('memberId'),
        kind: payKind,
        eventId: fd.get('eventId'),
        paidAt: fd.get('paidAt'),
        amount: fd.get('amount') ? Number(fd.get('amount')) : 0,
        memo: fd.get('memo'),
      };
      if (payKind === 'regular') {
        payload.allocations = Array.from(form.querySelectorAll('[data-alloc]')).map((inp) => ({ period: inp.dataset.alloc, amount: Number(inp.value) || 0 }));
      }
      const id = form.dataset.id;
      const saved = id ? store.updatePayment(id, payload) : store.addPayment(payload);
      if (sync && sync.enabled) await sync.paymentSaved(saved);
      closeSheet();
      toast('저장했습니다');
      render();
    } else if (kind === 'expense') {
      const fd = new FormData(form);
      const menus = Array.from(form.querySelectorAll('.menu-block')).map((block, i) => ({
        id: `M${i + 1}`,
        name: block.querySelector('[name="menu-name"]').value,
        qty: Number(block.querySelector('[name="menu-qty"]').value) || 0,
        unitPrice: Number(block.querySelector('[name="menu-price"]').value) || 0,
        options: Array.from(block.querySelectorAll('.opt-row')).map((row, j) => ({
          id: `O${i + 1}-${j + 1}`,
          name: row.querySelector('[name="opt-name"]').value,
          qty: Number(row.querySelector('[name="opt-qty"]').value) || 0,
          unitPrice: Number(row.querySelector('[name="opt-price"]').value) || 0,
        })),
      }));
      const discountOn = document.getElementById('discount-check')?.checked;
      const payload = {
        date: fd.get('date'),
        vendor: fd.get('vendor'),
        memo: String(fd.get('memo') || '').trim()
          || (form.dataset.id ? (store.expenses().find((x) => x.id === form.dataset.id) || {}).memo || '' : ''),
        menus,
        deliveryFee: Number(fd.get('deliveryFee')) || 0,
        discount: discountOn ? (Number(fd.get('discount')) || 0) : 0,
        discountApplied: !!discountOn,
        receipt: sheetCtx.pendingReceipt
          ? {
            width: sheetCtx.pendingReceipt.width,
            height: sheetCtx.pendingReceipt.height,
            bytes: sheetCtx.pendingReceipt.bytes,
            capturedAt: sheetCtx.pendingReceipt.capturedAt,
            readable: !!sheetCtx.pendingReceipt.readable,
            sample: !!sheetCtx.pendingReceipt.sample,
          }
          : null,
      };
      let saved;
      if (form.dataset.id) saved = store.updateExpense(form.dataset.id, payload);
      else saved = store.addExpense(payload);
      if (sync && sync.enabled) await sync.expenseSaved(saved);
      if (sheetCtx.pendingReceipt && sheetCtx.pendingReceipt.blob) {
        try { await idb.put(saved.id, sheetCtx.pendingReceipt.blob); } catch (err) { toast('영수증 이미지를 기기에 저장하지 못했습니다', true); }
      }
      closeSheet();
      toast('저장했습니다');
      render();
    } else if (kind === 'member') {
      const fd = new FormData(form);
      const added = store.addMember({
        name: fd.get('name'), email: fd.get('email'), joined: fd.get('joined'),
        status: fd.get('status'), role: fd.get('role'), exemptRegular: fd.get('exemptRegular') === 'on',
      });
      if (sync && sync.enabled) await sync.memberSaved(added);
      closeSheet();
      toast('멤버를 추가했습니다');
      render();
    } else if (kind === 'member-edit') {
      const fd = new FormData(form);
      const updated = store.updateMember(form.dataset.id, {
        name: fd.get('name'),
        joined: fd.get('joined'),
        role: fd.get('role'),
        exemptRegular: fd.get('exemptRegular') === 'on',
      });
      if (sync && sync.enabled) await sync.memberSaved(updated);
      closeSheet();
      toast('저장했습니다');
      render();
    } else if (kind === 'event') {
      const fd = new FormData(form);
      const payload = {
        name: fd.get('name'), date: fd.get('date'), amount: Number(fd.get('amount')) || 0,
        attendees: Array.from(form.querySelectorAll('input[name="attendee"]:checked')).map((x) => x.value),
        memo: fd.get('memo'),
      };
      const evSaved = form.dataset.id ? store.updateEvent(form.dataset.id, payload) : store.addEvent(payload);
      if (sync && sync.enabled) await sync.eventSaved(evSaved);
      closeSheet();
      toast(form.dataset.id ? '모임을 수정했습니다' : '모임을 추가했습니다');
      render();
    } else if (kind === 'notice') {
      const fd = new FormData(form);
      const payload = {
        title: fd.get('title'), body: fd.get('body'),
        pinned: fd.get('pinned') === 'on', music: fd.get('music') === 'on', account: fd.get('account') === 'on',
      };
      const nSaved = form.dataset.id ? store.updateNotice(form.dataset.id, payload) : store.addNotice(payload);
      if (sync && sync.enabled) await sync.noticeSaved(nSaved);
      closeSheet();
      toast(form.dataset.id ? '공지를 수정했습니다' : '공지를 등록했습니다');
      if (ui.tab !== 'notices') goTab('notices'); else render();
    } else if (kind === 'connection') {
      const fd = new FormData(form);
      const patch = {
        appsScriptUrl: String(fd.get('appsScriptUrl') || '').trim(),
        clientId: String(fd.get('clientId') || '').trim(),
        gasAccountEmail: String(fd.get('gasAccountEmail') || '').trim(),
        vapidKey: String(fd.get('vapidKey') || '').trim(),
        firebase: {
          projectId: String(fd.get('fbProjectId') || '').trim(),
          apiKey: String(fd.get('fbApiKey') || '').trim(),
          messagingSenderId: String(fd.get('fbSenderId') || '').trim(),
          authDomain: String(fd.get('fbProjectId') || '').trim() ? `${String(fd.get('fbProjectId')).trim()}.firebaseapp.com` : '',
          appId: '',
        },
      };
      setConfig(patch);
      closeSheet();
      toast(patch.appsScriptUrl && patch.clientId ? '연결 설정을 저장했습니다. 화면을 다시 엽니다.' : '연결 설정을 지웠습니다. 검수 모드로 동작합니다.');
      setTimeout(() => location.reload(), 700);
    }
  } catch (err) {
    toast(err.code === 'FORBIDDEN' ? err.message : (err.message || '저장하지 못했습니다'), true);
  }
});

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

/* ------------------------------------------------------------------ */
/* 뒤로가기                                                            */
/* ------------------------------------------------------------------ */

function pushNav() {
  try { history.pushState({ bp: 'inapp' }, '', location.href); } catch (e) {}
}

window.addEventListener('popstate', () => {
  if (!sheet.hidden) {
    closeSheet();
    pushNav();
    return;
  }
  if (ui.tab === 'expense' && ui.expenseFocus?.fromHome) {
    ui.expenseFocus = null;
    ui.tab = 'home';
    render();
    pushNav();
    return;
  }
  if (ui.tab === 'music' && ui.musicPath.length) {
    ui.musicPath = ui.musicPath.slice(0, -1);
    ui.music = null;
    render();
    pushNav();
    return;
  }
  // 루트에서는 브라우저 기본 동작(앱 나가기)을 막지 않는다.
});

/* ------------------------------------------------------------------ */
/* 부트                                                               */
/* ------------------------------------------------------------------ */

document.getElementById('sheet-close').addEventListener('click', closeSheet);
backdrop.addEventListener('click', closeSheet);
document.getElementById('btn-theme').addEventListener('click', () => {
  const cur = store.settings.get().theme;
  applyTheme(cur === 'light' ? 'dark' : 'light');
  render();
});
document.getElementById('scale-value').addEventListener('click', () => {});
document.querySelectorAll('[data-scale-step]').forEach((btn) => {
  btn.addEventListener('click', () => stepScale(Number(btn.dataset.scaleStep)));
});
document.getElementById('btn-switch-role')?.addEventListener('click', () => { showGate(); });
document.getElementById('btn-blocked-back')?.addEventListener('click', showGate);

let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (store.settings.get().scale !== 'auto') return;
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  applyScale('auto');
});

/* 새 공지 알림(앱을 열어 둔 동안): 마지막으로 본 이후 새 공지가 있으면 1회 알림 */
function maybeNotifyNewNotice() {
  if (!store.canAccess() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const me = store.currentMember();
  const s = store.settings.get();
  const seen = s.lastNoticeSeenAt || '';
  const latest = store.notices().slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if (!latest) return;
  if (seen && String(latest.createdAt) <= seen) return;
  try {
    const note = new Notification('블루포켓 새 공지', { body: latest.title, tag: 'bluepocket-notice' });
    note.onclick = () => { window.focus(); goTab('notices'); };
  } catch (e) {}
  try { store.settings.set({ lastNoticeSeenAt: latest.createdAt }); } catch (e) {}
}

function boot() {
  const s = store.settings.get();
  applyTheme(s.theme);
  applyScale(s.scale);
  renderGate();

  const params = new URLSearchParams(location.search);
  const role = params.get('role');
  if (role && ROLES[role] && !CONNECTED) {
    // 검수 모드에서만 역할 미리보기를 허용한다. 연결 모드에서는 ?role=을 무시한다.
    showGate();
    enterRole(role);
    pushNav();
    if (store.canAccess()) setTimeout(maybeNotifyNewNotice, 1200);
  } else {
    showGate();
  }
  const tab = params.get('tab');
  if (tab && TABS.includes(tab) && !CONNECTED) {
    ui.tab = tab;
    if (store.canAccess()) render();
    const noticeId = params.get('notice');
    if (noticeId) ui.noticesOpen.add(noticeId);
  }
  document.getElementById('preview-strip').hidden = CONNECTED;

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

/* 검수용 훅: 비총무 상태에서 직접 쓰기를 시도해 데이터 계층 가드를 확인한다. */
window.__bp = {
  store,
  ui,
  tryUnauthorizedWrite() {
    try {
      store.addPayment({ memberId: 'M01', kind: 'regular', paidAt: kstDateStr(), amount: 20000, allocations: [{ period: NOW_PERIOD, amount: 20000 }] });
      return 'ALLOWED (권한 가드 없음 — 문제)';
    } catch (e) {
      return e.code === 'FORBIDDEN' ? 'DENIED:FORBIDDEN' : 'ERROR:' + e.message;
    }
  },
};
