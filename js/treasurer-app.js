/**
 * 블루포켓 v0.4.8 — 총무 1인 전용 화면.
 *
 * - 로그인 없이 바로 총무 대시보드로 들어간다(설정에서 기존 로그인·전체 메뉴 모드로 전환 가능).
 * - 하단 메뉴는 홈·회원명단·회비·지출·설정 5개.
 * - 회원명단: 멤버 추가·비활성화, 가입일, 기간 면제, 멤버별 납부 총액·로그.
 * - 회비: 정기회비 규칙(적용 시작월별 금액)·변경 로그, 특별 행사 관리.
 * - 연결 설정(localStorage)에 Apps Script 주소와 총무 토큰을 넣으면 구글 시트와 양방향 동기화한다.
 * - 입출금통장(8719) 알림은 네이티브 브리지 또는 수동 붙여넣기로 받아 회비/지출에 자동 반영한다.
 * - 영수증 사진은 Gemini API로 읽고, Apps Script를 통해 비공개 드라이브 폴더에 올린다.
 */

import {
  createStore, fmtWon, fmtDate, won, kstPeriod, kstDateStr, monthLabel,
  EXPENSE_CATEGORIES, expenseCategoryLabel, hasItemDiscountModel, menuSubtotal,
} from './store.js';
import { bootConfig, isConnected, setConfig, clearConfig, ApiClient, validateAppsScriptUrl } from './api.js';
import { mapServerState } from './sync.js';
import { parseBankAlert, matchMember, describeBankAlert } from './bank-alert.js';
import { extractReceiptWithGemini } from './receipt-ocr.js';
import { backupJsonText, parseBackupJson, buildCsvZip } from './treasurer-backup.js';
import { buildOriginalWorkbook } from './xlsx.js';

const store = createStore();
let CONN = bootConfig();
let CONNECTED = isConnected(CONN);
let api = CONNECTED ? new ApiClient(CONN, null, {}) : null;
const OUTBOX_KEY = 'bluepocket.outbox.v1';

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
const tabbar = document.getElementById('tabbar');

const TABS = ['home', 'members', 'dues', 'expense', 'settings'];
const Y = store.year();
const TODAY = kstPeriod();
const NOW_PERIOD = TODAY.slice(0, 4) === String(Y) ? TODAY : `${Y}-12`;

const ui = {
  tab: 'home',
  homePeriod: NOW_PERIOD,
  duesPeriod: NOW_PERIOD,
  expensePeriod: NOW_PERIOD,
  /** 설정 탭 접힘 아코디언의 펼침 상태(기본은 모두 접힘) */
  acc: {},
  bankText: '',
  bankPreview: null,
  bankPreviewError: '',
  sync: { status: CONNECTED ? 'connecting' : 'local', lastSync: '', error: '' },
  native: { available: false, notificationAccess: false, batteryOptimizationIgnored: false, pendingCount: 0, remoteUrl: '', checked: false },
};

let sheetCtx = {};
let syncBusy = false;
let nativeChecked = false;

/* 백그라운드 서버 반영 큐(v0.4.7): 기기 저장은 즉시, 구글 시트 반영은 뒤에서 순서대로 진행한다. */
let bgChain = Promise.resolve();
const bgState = { inflight: 0 };
let outboxRetryTimer = null;

/* ------------------------------------------------------------------ */
/* 공통 유틸                                                          */
/* ------------------------------------------------------------------ */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function money(n) { return fmtWon(n) + '원'; }
function ic(path, cls = '') {
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
const I = {
  home: '<path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1v-8.5Z"/>',
  wallet: '<rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18"/><path d="M16.5 15h2"/>',
  receipt: '<path d="M6 3h12a1 1 0 0 1 1 1v17l-3-2-2 2-2-2-3 2V4a1 1 0 0 1 1-1Z"/><path d="M9 8h6M9 12h4"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chevL: '<path d="M15 5l-7 7 7 7"/>',
  chevR: '<path d="M9 5l7 7-7 7"/>',
  chevD: '<path d="M6 9l6 6 6-6"/>',
  camera: '<path d="M4 8.5h3l1.6-2h6.8L17 8.5h3v10H4v-10Z"/><circle cx="12" cy="13" r="3"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-5 3.5 3.5L16 12l4 4"/>',
  check: '<path d="M4.5 12.5l5 5 10-11"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  alert: '<path d="M12 4l9 16H3l9-16Z"/><path d="M12 10v4"/><path d="M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>',
  bank: '<path d="M3 10h18"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8"/><path d="M3 18h18M4 7l8-4 8 4"/>',
  backup: '<path d="M12 4v10"/><path d="M8 10l4 4 4-4"/><path d="M4 18h16"/>',
  upload: '<path d="M12 16V5"/><path d="M8 9l4-4 4 4"/><path d="M4 19h16"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1-.1l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  edit: '<path d="M4 20h4l10-10-4-4L4 16v4Z"/><path d="M14 6l4 4"/>',
  shield: '<path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3Z"/>',
  lock: '<rect x="4" y="10" width="16" height="10" rx="2.5"/><path d="M8 10V7.5a4 4 0 0 1 8 0V10"/>',
  bell: '<path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 5 2 6 2 6H4.5s2-1 2-6Z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  empty: '<path d="M4 7h16v13H4V7Z"/><path d="M4 7l3-3h10l3 3"/><path d="M9 13h6"/>',
  zoomIn: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/><path d="M11 8.5v5M8.5 11h5"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 9.5h17M8 3v4M16 3v4"/>',
  users: '<circle cx="9" cy="8.5" r="3"/><path d="M3 19a6 6 0 0 1 12 0"/><circle cx="17" cy="9.5" r="2.3"/><path d="M15.6 19a4.6 4.6 0 0 1 5.4 0"/>',
  event: '<path d="M4 8.5 12 4l8 4.5v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-10Z"/><path d="M4 9.5h16"/><path d="M9 13.5v3M15 13.5v3"/>',
};

function toast(msg, bad = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('bad', !!bad);
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

function downloadBlob(blob, filename) {
  const bridge = nativeBridge();
  if (bridge && typeof bridge.saveBase64File === 'function' && typeof FileReader !== 'undefined') {
    const fr = new FileReader();
    fr.onload = () => {
      const data = String(fr.result || '');
      bridge.saveBase64File(filename, blob.type || 'application/octet-stream', data.split(',')[1] || '');
    };
    fr.readAsDataURL(blob);
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function stampNow() {
  const p = kstDateStr().replace(/-/g, '');
  return p;
}

function serializeExpense(e) {
  const ownMenus = e.menus || [];
  const itemModel = hasItemDiscountModel(e);
  const menus = ownMenus.map((m) => {
    const out = {
      name: m.name, qty: m.qty, unitPrice: m.unitPrice,
      options: (m.options || []).map((o) => ({ name: o.name, qty: o.qty, unitPrice: o.unitPrice })),
    };
    if (Object.prototype.hasOwnProperty.call(m, 'discount')) out.discount = won(m.discount);
    return out;
  });
  const totalOnly = menus.length ? 0 : won(e.totalOnly != null ? e.totalOnly : e.total);
  /* 품목별 할인 기록도 예전 Apps Script(지출 전체 할인만 지원)가 같은 합계를 계산하도록
     할인 합계를 기존 할인 필드에 함께 보낸다. 새 백엔드는 품목별 할인을 우선한다. */
  const itemDiscountSum = menus.length && itemModel
    ? ownMenus.reduce((s, m) => s + Math.max(0, won(m.discount)), 0) : 0;
  const legacyDiscount = menus.length && !itemModel && e.discountApplied !== false ? won(e.discount) : 0;
  const discount = itemModel ? itemDiscountSum : legacyDiscount;
  return {
    id: e.id, date: e.date, vendor: e.vendor, memo: e.memo,
    category: e.category || '',
    /* 품목 없는 총액 기록: 새 백엔드는 totalOnly로 받고, 옛 백엔드 호환용으로만 합계 행을 함께 보낸다.
       앱 안 기록은 품목 없이 총액만으로 보존된다(동기화 병합). */
    menus: menus.length ? menus : (totalOnly > 0
      ? [{ name: e.memo && e.memo !== '엑셀 이관' ? e.memo : (e.vendor || '지출'), qty: 1, unitPrice: totalOnly, options: [] }]
      : []),
    totalOnly,
    total: store.expenseTotal(e),
    deliveryFee: menus.length ? (e.deliveryFee || 0) : 0,
    discount,
    discountApplied: menus.length ? (itemModel ? itemDiscountSum > 0 : (e.discountApplied !== false && !!(e.discountApplied || e.discount))) : false,
    source: e.source || 'manual', needsDetails: !!e.needsDetails,
  };
}

/** 화면에 보이지 않게 할 이관 메모를 제외한 메모 */
function visibleMemo(memo) {
  const m = String(memo || '').trim();
  return m === '엑셀 이관' ? '' : m;
}
function expenseCategoryBadge(e) {
  const label = expenseCategoryLabel(e && e.category);
  return label ? `<span class="badge badge-cat badge-cat-${esc(e.category)}">${esc(label)}</span>` : '';
}

function treasurerMember() {
  return store.members().find((m) => m.treasurer) || store.members()[0] || null;
}

function ensureTreasurerSession() {
  const t = treasurerMember();
  store.setRole('treasurer', t ? t.id : undefined);
}

/* ------------------------------------------------------------------ */
/* 테마 / 배율                                                        */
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
  const target = dir > 0 ? steps.find((v) => v > resolved + 0.5)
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
    } catch (e) { /* 미리보기 실패는 무시 */ }
  }
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('이미지를 읽을 수 없습니다'));
    img.src = URL.createObjectURL(file);
  });
}
function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file).catch(() => loadImage(file));
  return loadImage(file);
}
function canvasToBlob(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('이미지를 읽지 못했습니다'));
    fr.readAsDataURL(blob);
  });
}

/** OCR·업로드용 영수증 사진: 긴 변 1000px, 380KB 이하 JPEG */
async function prepareReceiptImage(file) {
  const bitmap = await loadBitmap(file);
  let maxSide = 1000;
  let quality = 0.82;
  let out = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    const blob = await canvasToBlob(canvas, quality);
    if (!blob) throw new Error('이미지를 변환하지 못했습니다');
    out = { blob, width: w, height: h, bytes: blob.size };
    if (blob.size <= 380 * 1024) break;
    if (attempt < 2) quality = Math.max(0.55, quality - 0.12);
    else maxSide = Math.max(640, Math.round(maxSide * 0.82));
  }
  out.dataUrl = await blobToDataUrl(out.blob);
  return out;
}

/* ------------------------------------------------------------------ */
/* 서버 동기화 / 오프라인 대기열                                       */
/* ------------------------------------------------------------------ */

function readOutbox() {
  try { return JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]'); } catch (e) { return []; }
}
function writeOutbox(list) {
  try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(list.slice(-100))); } catch (e) {}
}
function outboxKeyOf(action, payload) {
  return `${action}:${payload && (payload.id || payload.key || '')}`;
}
function enqueueOutbox(action, payload) {
  const list = readOutbox();
  const key = outboxKeyOf(action, payload);
  const copy = JSON.parse(JSON.stringify(payload || {}));
  if (key !== `${action}:`) {
    /* 같은 기록을 다시 저장하면 대기열의 예전 내용을 최신 내용으로 바꾼다(데이터 유실 방지). */
    const idx = list.findIndex((x) => outboxKeyOf(x.action, x.payload) === key);
    if (idx >= 0) {
      list[idx] = { action, payload: copy, at: new Date().toISOString() };
      writeOutbox(list);
      return;
    }
  }
  list.push({ action, payload: copy, at: new Date().toISOString() });
  writeOutbox(list);
}

function nowTimeStr() {
  return new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

/** 지금 진행 중인 백그라운드 서버 쓰기 체인이 끝날 때까지 기다린다. */
async function waitForBackground() {
  let p;
  do { p = bgChain; await p; } while (p !== bgChain);
}

function noteServerSuccess() {
  ui.sync.status = 'connected';
  ui.sync.error = '';
  ui.sync.lastSync = nowTimeStr();
}

/** 서버 쓰기 하나를 백그라운드 체인에 넣는다. 실패하면 outbox에 보존한다. */
function serverWriteInBackground(action, payload, opts = {}) {
  if (!CONNECTED || !api) return Promise.resolve();
  const copy = JSON.parse(JSON.stringify(payload || {}));
  return runInBackground(async () => {
    if (!CONNECTED || !api) return;
    try {
      const res = await api.post(action, copy);
      noteServerSuccess();
      if (typeof opts.after === 'function') { try { await opts.after(res); } catch (e2) {} }
    } catch (e) {
      enqueueOutbox(action, copy);
      if (e && e.tokenRejected) ui.sync.error = '총무 토큰이 맞지 않습니다. 설정을 확인해 주세요.';
    }
  });
}

/** 백그라운드 작업(순서 보장). 작업 안에서 오류를 처리하고, 끝나면 동기화 상태를 갱신한다. */
function runInBackground(task) {
  bgState.inflight += 1;
  updateSyncStatus();
  const run = async () => {
    try {
      await task();
    } catch (e) {
      if (e && e.tokenRejected) ui.sync.error = '총무 토큰이 맞지 않습니다. 설정을 확인해 주세요.';
    } finally {
      bgState.inflight = Math.max(0, bgState.inflight - 1);
      updateSyncStatus();
      if (bgState.inflight === 0 && readOutbox().length) scheduleOutboxRetry();
    }
  };
  bgChain = bgChain.then(run);
  return bgChain;
}

/** 실패한 대기 쓰기를 잠시 뒤 한 번 더 조용히 재전송한다. */
function scheduleOutboxRetry() {
  if (outboxRetryTimer) return;
  outboxRetryTimer = setTimeout(async () => {
    outboxRetryTimer = null;
    if (!CONNECTED || !api) { updateSyncStatus(); return; }
    try {
      await waitForBackground();
      const n = await flushOutbox();
      if (n) noteServerSuccess();
    } catch (e) { /* 실패는 대기 N건 표시로 남는다 */ }
    updateSyncStatus();
  }, 15000);
}

async function serverWrite(action, payload) {
  if (!CONNECTED || !api) return { ok: true, localOnly: true };
  try {
    await api.post(action, payload);
    return { ok: true };
  } catch (e) {
    enqueueOutbox(action, payload);
    return { ok: false, queued: true, error: e };
  }
}

async function flushOutbox() {
  if (!CONNECTED || !api) return 0;
  const list = readOutbox();
  if (!list.length) return 0;
  let done = 0;
  const rest = [];
  for (let i = 0; i < list.length; i++) {
    try {
      await api.post(list[i].action, list[i].payload);
      done += 1;
    } catch (e) {
      rest.push(...list.slice(i));
      break;
    }
  }
  writeOutbox(rest);
  return done;
}

async function refreshFromServer({ quiet = false } = {}) {
  if (!CONNECTED || !api) {
    ui.sync.status = 'local';
    render();
    return false;
  }
  if (syncBusy) return false;
  syncBusy = true;
  ui.sync.status = 'connecting';
  if (!quiet) render(); else updateSyncStatus();
  try {
    /* 먼저 기기에서 시작된 백그라운드 쓰기를 끝내고 대기열을 비운 뒤에 서버 상태를 읽는다. */
    await waitForBackground();
    await flushOutbox();
    const data = await api.post('state', {});
    if (readOutbox().length) {
      /* 아직 서버에 못 보낸 기기 변경이 있으면 서버 상태로 덮지 않는다(데이터 유실 방지). */
      noteServerSuccess();
      syncBusy = false;
      updateSyncStatus();
      return false;
    }
    const next = mapServerState(data, store.state);
    store.replaceState(next);
    ensureTreasurerSession();
    noteServerSuccess();
    if (!quiet) toast('구글 시트와 동기화했습니다');
    syncBusy = false;
    render();
    return true;
  } catch (e) {
    ui.sync.status = 'error';
    ui.sync.error = e && e.tokenRejected ? '총무 토큰이 맞지 않습니다. 설정을 확인해 주세요.' : (e.message || '시트에 연결하지 못했습니다');
    syncBusy = false;
    if (!quiet) toast(ui.sync.error, true);
    render();
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 8719 알림 처리                                                     */
/* ------------------------------------------------------------------ */

async function applyParsedAlert(parsed) {
  let res;
  try {
    res = store.applyBankAlert(parsed);
  } catch (e) {
    toast(e.message || '알림을 반영하지 못했습니다', true);
    return null;
  }
  if (res.status === 'duplicate') {
    toast('이미 반영된 알림입니다');
    return res;
  }
  /* 기기 반영은 이미 끝났다. 서버 쓰기는 순서대로 백그라운드에서 보낸다. */
  if (res.payment) serverWriteInBackground('payments.save', res.payment);
  if (res.expense) serverWriteInBackground('expenses.save', serializeExpense(res.expense));
  serverWriteInBackground('bankAlerts.save', res.alert);
  if (res.status === 'other-income') {
    toast(`기타수입 ${money(res.alert.amount)}을 자동 반영했습니다`);
  } else if (res.status === 'matched-deposit') {
    const m = store.memberById(res.alert.memberId);
    toast(`${m ? m.name : '멤버'} 님 입금 ${money(res.alert.amount)}을 회비에 반영했습니다`);
  } else if (res.status === 'unmatched-deposit') {
    toast(`미확인 입금 ${money(res.alert.amount)}으로 저장했습니다`);
  } else if (res.status === 'withdraw') {
    toast(`출금 ${money(res.alert.amount)}을 지출에 등록했습니다`);
  }
  render();
  return res;
}

/** 네이티브 브리지 또는 수동 입력 원문 하나를 받아 반영한다. */
async function processBankAlertInput(input, opts = {}) {
  const parsed = parseBankAlert(input, opts);
  if (!parsed) return { status: 'ignored', reason: 'not-8719-or-format' };
  return applyParsedAlert(parsed);
}

window.onBankAlert = function (payload) {
  try {
    const raw = typeof payload === 'string' && /^[\[{]/.test(payload.trim()) ? JSON.parse(payload) : payload;
    return processBankAlertInput(raw);
  } catch (e) { return null; }
};
window.onNativeBankAlerts = function (payload) {
  try {
    const list = typeof payload === 'string' ? JSON.parse(payload) : payload;
    const arr = Array.isArray(list) ? list : [list];
    arr.forEach((item) => processBankAlertInput(item && (item.text || item.body) ? item : item));
  } catch (e) {}
};
window.onNativeAlerts = function () { drainNativeQueue(); };

function nativeBridge() {
  return (typeof window !== 'undefined' && (window.BluepocketNative || window.AndroidBridge)) || null;
}

function checkNativeStatus() {
  const bridge = nativeBridge();
  ui.native.available = !!bridge && typeof bridge.getPermissionStatus === 'function';
  if (!ui.native.available) return ui.native;
  try {
    const raw = bridge.getPermissionStatus();
    const st = typeof raw === 'string' ? JSON.parse(raw) : raw;
    ui.native.notificationAccess = !!st.notificationAccess;
    ui.native.batteryOptimizationIgnored = !!st.batteryOptimizationIgnored;
    ui.native.pendingCount = Number(st.pendingCount) || 0;
    ui.native.remoteUrl = String(st.remoteUrl || '');
    ui.native.checked = true;
  } catch (e) {}
  return ui.native;
}

function drainNativeQueue() {
  const bridge = nativeBridge();
  if (!bridge) return;
  try {
    const raw = typeof bridge.drainPendingAlerts === 'function' ? bridge.drainPendingAlerts()
      : (typeof bridge.drainBankAlerts === 'function' ? bridge.drainBankAlerts() : '[]');
    const arr = typeof raw === 'string' ? JSON.parse(raw || '[]') : (raw || []);
    if (!Array.isArray(arr) || !arr.length) return;
    arr.forEach((item) => processBankAlertInput(item && (item.text || item.body) ? item : item));
  } catch (e) {}
}

/* ------------------------------------------------------------------ */
/* 화면 렌더                                                          */
/* ------------------------------------------------------------------ */

function syncStatusInfo() {
  const outbox = readOutbox().length;
  if (!CONNECTED) return { kind: 'local', text: '' };
  if (bgState.inflight > 0) {
    return { kind: 'syncing', text: outbox ? `동기화 중… · 대기 ${outbox}건` : '동기화 중…' };
  }
  if (outbox > 0) return { kind: 'pending', text: `동기화 대기 ${outbox}건 · 잠시 뒤 다시 보냅니다` };
  if (ui.sync.status === 'connecting') return { kind: 'syncing', text: '구글 시트 연결 중…' };
  if (ui.sync.status === 'error') return { kind: 'error', text: `시트 연결 오류 · ${ui.sync.error || '기기 저장 사용 중'}` };
  if (ui.sync.status === 'connected') return { kind: 'done', text: `동기화 완료${ui.sync.lastSync ? ' · ' + ui.sync.lastSync : ''}` };
  return { kind: 'local', text: '' };
}

function settingsSyncLabel() {
  if (!CONNECTED) return '연결 전 (샘플/로컬)';
  const info = syncStatusInfo();
  if (info.kind === 'done') return '구글 시트 연결됨';
  if (info.text) return info.text;
  return ui.sync.status === 'connected' ? '구글 시트 연결됨' : '연결 중…';
}

/** 상단 동기화 상태 표시(동기화 중 / 대기 N건 / 완료)만 갱신한다. 화면 본문은 건드리지 않는다. */
function updateSyncStatus() {
  const el = document.getElementById('sync-status');
  const info = syncStatusInfo();
  if (el) {
    if (!info.text) {
      el.hidden = true;
      el.innerHTML = '';
    } else {
      el.hidden = false;
      el.className = `sync-status sync-${info.kind}`;
      const icon = info.kind === 'done' ? I.check
        : (info.kind === 'syncing' ? I.refresh : I.alert);
      el.innerHTML = `${ic(icon, 'sync-ic')}<span>${esc(info.text)}</span>`;
    }
  }
  const settingEl = document.getElementById('settings-sync-state');
  if (settingEl) settingEl.textContent = settingsSyncLabel();
  const flushBtn = document.getElementById('outbox-flush-btn');
  if (flushBtn) flushBtn.textContent = `대기 쓰기 ${readOutbox().length}건 서버로 보내기`;
}

function renderBanners() {
  const bits = [];
  if (!CONNECTED) {
    bits.push(`<div class="callout warn status-banner">${ic(I.info)}<div><b>구글 시트 연결 전</b> · 샘플 데이터로 보이고 있습니다. 설정에서 Apps Script 주소와 총무 토큰을 넣어 주세요.</div></div>`);
  } else if (ui.sync.status === 'error') {
    bits.push(`<div class="callout danger status-banner">${ic(I.alert)}<div><b>시트 연결 오류</b> · ${esc(ui.sync.error)} 기기 캐시로 계속 볼 수 있습니다.</div></div>`);
  }
  if (ui.native.available && !ui.native.notificationAccess) {
    bits.push(`<div class="callout warn status-banner">${ic(I.bell)}<div><b>8719 알림 자동 반영을 켜 주세요</b> · 알림 접근 권한이 필요합니다. <button type="button" class="link-btn" data-action="native-notification-settings">알림 접근 설정</button></div></div>`);
  }
  return bits.join('');
}

/* ------------------------------------------------------------------ */
/* v0.4.8: 서버 백엔드 버전·회원명단·정기회비 규칙·특별 행사            */
/* ------------------------------------------------------------------ */

/** 구버전 Apps Script(0.4.8 미만)가 아직 배포되어 있는지. meta.buildVersion으로 판단한다. */
function serverIsLegacy() {
  if (!CONNECTED) return false;
  const bv = String((store.state.meta && store.state.meta.buildVersion) || '');
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(bv);
  if (!m) return false;
  const v = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
  return v > 0 && v < 408;
}

function fmtStamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(d);
    const g = (t) => (parts.find((p) => p.type === t) || {}).value;
    return `${g('year')}.${g('month')}.${g('day')} ${g('hour')}:${g('minute')}`;
  } catch (e) { return d.toLocaleString('ko-KR'); }
}

function memberExemptionBadge(m) {
  const e = store.exemptionOf(m);
  if (e.type === 'always') return '<span class="badge badge-muted">면제</span>';
  if (e.type === 'from') return `<span class="badge badge-muted">${esc(e.from)}~ 면제</span>`;
  if (e.type === 'range') return `<span class="badge badge-muted">${esc(e.from)}~${esc(e.to)} 면제</span>`;
  return '';
}

function rosterMembers() {
  return store.members()
    .filter((m) => !store.isSystemMember(m) && (m.status === 'active' || m.status === 'left' || m.status === 'pending'))
    .sort((a, b) => (a.status === 'left' ? 1 : 0) - (b.status === 'left' ? 1 : 0) || String(a.id).localeCompare(String(b.id)));
}

function renderMembers() {
  const list = rosterMembers();
  const active = list.filter((m) => m.status === 'active');
  const exemptNow = active.filter((m) => store.isExemptForPeriod(m, NOW_PERIOD));
  const legacy = serverIsLegacy();
  return `
    ${renderBanners()}
    <section class="section">
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">활동 회원</div><div class="stat-value num">${active.length}명</div></div>
        <div class="stat"><div class="stat-label">이번 달 면제</div><div class="stat-value num">${exemptNow.length}명</div></div>
        <div class="stat"><div class="stat-label">이번 달 회비</div><div class="stat-value num">${money(store.duesForPeriod(NOW_PERIOD))}</div></div>
      </div>
    </section>
    ${legacy ? `<div class="callout warn status-banner">${ic(I.info)}<div>새 백엔드(v0.4.8) 배포 전까지 면제 기간·회비 변경은 이 기기에 보관되고, 배포 후 시트로 전송됩니다.</div></div>` : ''}
    <section class="section">
      <div class="section-head"><h2>회원명단</h2><span class="hint">눌러서 가입일·면제·납부 기록</span></div>
      <div class="card">
        ${list.length ? list.map((m) => {
          const sum = store.memberPaymentSummary(m.id);
          const left = m.status === 'left';
          return `<button type="button" class="row row-btn member-row" data-action="member-detail" data-id="${esc(m.id)}">
            <span class="row-main">
              <span class="row-title">${esc(m.name)}${m.treasurer ? '<span class="badge badge-accent">총무</span>' : ''}${left ? '<span class="badge badge-muted">비활성</span>' : ''}${m.status === 'pending' ? '<span class="badge badge-warn">승인 대기</span>' : ''}${memberExemptionBadge(m)}</span>
              <span class="row-sub"><span>가입 ${fmtDate(m.joined)}</span><span>납부 ${money(sum.total)}</span></span>
            </span>
            ${ic(I.chevR, 'row-chev')}
          </button>`;
        }).join('') : '<div class="empty">등록된 회원이 없습니다.</div>'}
      </div>
    </section>`;
}

function exemptionFieldsHtml(m) {
  const e = store.exemptionOf(m);
  return `
    <div class="field">
      <label for="mem-exempt-type">정기회비 면제</label>
      <select name="exemptType" id="mem-exempt-type">
        <option value="none" ${e.type === 'none' ? 'selected' : ''}>면제 없음</option>
        <option value="always" ${e.type === 'always' ? 'selected' : ''}>전체 면제(상시)</option>
        <option value="from" ${e.type === 'from' ? 'selected' : ''}>시작월부터 계속 면제</option>
        <option value="range" ${e.type === 'range' ? 'selected' : ''}>기간 면제(시작월~종료월)</option>
      </select>
      <span class="hint">면제한 달은 정기회비 대상에서 빠집니다. 예전에 낸 기록은 그대로 남습니다.</span>
    </div>
    <div class="field-row" id="mem-exempt-months" ${e.type === 'from' || e.type === 'range' ? '' : 'hidden'}>
      <div class="field"><label for="mem-exempt-from">면제 시작월</label><input type="month" id="mem-exempt-from" name="exemptFrom" value="${esc(e.from || '')}"></div>
      <div class="field" id="mem-exempt-to-field" ${e.type === 'range' ? '' : 'hidden'}><label for="mem-exempt-to">면제 종료월</label><input type="month" id="mem-exempt-to" name="exemptTo" value="${esc(e.to || '')}"></div>
    </div>`;
}

function openMemberDetailSheet(memberId) {
  const m = store.memberById(memberId);
  if (!m) return;
  const sum = store.memberPaymentSummary(memberId);
  const legacy = serverIsLegacy();
  const logs = sum.logs.length ? sum.logs.map((g) => `<div class="hist-row">
      <span class="hist-label">${fmtDate(g.date)}</span>
      <span class="hist-date"><span class="badge badge-muted">${esc(g.kindLabel)}</span>${g.eventName || g.memo ? ' · ' + esc(g.eventName ? (g.eventName + (g.memo ? ' · ' + g.memo : '')) : g.memo) : ''}</span>
      <span class="hist-amt num">+${fmtWon(g.amount)}</span>
    </div>`).join('') : '<div class="empty">입금 기록이 없습니다.</div>';
  const html = `
    <form data-form="member-edit" data-id="${esc(m.id)}">
      <div class="member-sum">
        <div class="ms-row"><span>정기</span><b class="num">${money(sum.regular)}</b></div>
        <div class="ms-row"><span>비정기</span><b class="num">${money(sum.irregular)}</b></div>
        <div class="ms-row ms-total"><span>납부 총액</span><b class="num">${money(sum.total)}</b></div>
      </div>
      <div class="field-row">
        <div class="field"><label for="mem-name">이름</label><input type="text" id="mem-name" name="name" value="${esc(m.name)}" required></div>
        <div class="field"><label for="mem-joined">가입일</label><input type="date" id="mem-joined" name="joined" value="${esc(String(m.joined || '').slice(0, 10))}" required></div>
      </div>
      ${exemptionFieldsHtml(m)}
      ${legacy && (m.exemptFrom || m.treasurer) ? '<p class="hint" style="margin:-4px 0 8px">새 백엔드 배포 전까지 이 회원의 면제 설정 저장은 이 기기에 보관됩니다.</p>' : ''}
      <div class="btn-row">
        <button type="submit" class="btn btn-primary btn-sm">정보 저장</button>
        ${m.status === 'active' && !m.treasurer ? `<button type="button" class="btn btn-danger btn-sm" data-action="deactivate-member" data-id="${esc(m.id)}">비활성화</button>` : ''}
        ${m.status === 'left' ? `<button type="button" class="btn btn-ghost btn-sm" data-action="reactivate-member" data-id="${esc(m.id)}">다시 활성화</button>` : ''}
      </div>
    </form>
    <div class="divider"></div>
    <div class="hist-head"><div class="hist-title-row"><b>입금 로그</b><span class="hist-total num">${sum.count}건</span></div></div>
    <div class="hist-list">${logs}</div>
    <button type="button" class="btn btn-ghost btn-block" data-action="close-sheet" style="margin-top:14px">닫기</button>`;
  openSheet(`${m.name}`, html, { kind: 'member-detail', id: m.id });
}

function openMemberAddSheet() {
  const html = `
    <form data-form="member-add">
      <div class="field"><label for="new-member-name">이름</label><input type="text" id="new-member-name" name="name" required></div>
      <div class="field"><label for="new-member-joined">가입일</label><input type="date" id="new-member-joined" name="joined" value="${NOW_PERIOD}-01" required>
        <span class="hint">가입일이 속한 달부터 정기회비 대상이 됩니다.</span></div>
      <div class="field"><label for="new-member-memo">메모</label><input type="text" id="new-member-memo" name="note"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">회원 추가</button><button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button></div>
    </form>`;
  openSheet('회원 추가', html, { kind: 'member-add' });
}

/** 서버 members.save(members.v2.save)에 보낼 멤버 모양 */
function memberServerPayload(m) {
  return {
    id: m.id, name: m.name, joined: m.joined, role: m.role || '멤버', note: m.note || '',
    exemptRegular: !!m.exemptRegular, exemptFrom: m.exemptFrom || null, exemptTo: m.exemptTo || null,
    exemptCell: store.exemptionCell(m),
  };
}

function openDuesChangeSheet() {
  const rules = store.duesRules();
  const last = rules[rules.length - 1];
  const cur = store.duesForPeriod(NOW_PERIOD);
  const html = `
    <form data-form="dues-change">
      <div class="kv"><dt>지금 정기회비</dt><dd class="num">${money(cur)}</dd></div>
      <div class="kv"><dt>이미 예정된 변경</dt><dd>${last && last.from > NOW_PERIOD ? `${esc(last.from)}부터 ${money(last.amount)}` : '없음'}</dd></div>
      <div class="divider"></div>
      <div class="field-row">
        <div class="field"><label for="dues-amount">새 정기회비(원)</label><input type="number" id="dues-amount" name="amount" min="1" step="1" inputmode="numeric" value="${cur}" required></div>
        <div class="field"><label for="dues-from">적용 시작월</label><input type="month" id="dues-from" name="from" value="${esc((last && last.from > NOW_PERIOD) ? last.from : NOW_PERIOD)}${''}" required></div>
      </div>
      <p class="hint" style="margin:-4px 0 10px">지정한 달부터 새 금액이 적용되고, 그 전 달 계산은 그대로입니다. 이미 예정된 변경이 있으면 그 달 이후나 같은 달을 골라 주세요.</p>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary">금액 변경</button>
        <button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button>
      </div>
    </form>`;
  openSheet('정기회비 변경', html, { kind: 'dues-change' });
}

function renderDuesRulesSection() {
  const rules = store.duesRules();
  const logs = store.duesChangeLog();
  const ruleRows = rules.map((r) => `<div class="row dues-rule">
      <span class="row-main"><span class="row-title">${esc(r.from.slice(0, 4))}년 ${Number(r.from.slice(5))}월부터</span></span>
      <span class="row-amount num">${money(r.amount)}</span>
    </div>`).join('');
  const logRows = logs.length ? logs.map((g) => `<div class="row dues-log">
      <span class="row-main">
        <span class="row-title">${esc(fmtStamp(g.at))}</span>
        <span class="row-sub"><span>${fmtWon(g.prevAmount)}원 → ${fmtWon(g.newAmount)}원</span><span>${esc(g.from)}부터 적용</span></span>
      </span>
    </div>`).join('') : '<div class="empty">정기회비를 변경한 기록이 없습니다.</div>';
  return `<section class="section">
    <div class="section-head"><h2>정기회비</h2><button type="button" class="btn btn-soft btn-sm" data-action="edit-dues">금액 변경</button></div>
    <div class="card">
      <div class="dues-rule-head"><span>적용 시작월</span><span>월 정기회비</span></div>
      ${ruleRows}
      <div class="divider"></div>
      <div class="dues-subhead">변경 로그</div>
      ${logRows}
    </div>
  </section>`;
}

function renderEventsSection() {
  const list = store.events().slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const rows = list.map((ev) => {
    const att = ev.attendees || [];
    const paidCnt = att.filter((id) => (store.specialStatus(ev.id, id) || {}).status === 'full').length;
    const paidSum = att.reduce((s, id) => s + ((store.specialStatus(ev.id, id) || {}).paid || 0), 0);
    return `<button type="button" class="row row-btn" data-action="event-detail" data-id="${esc(ev.id)}">
      <span class="row-main">
        <span class="row-title">${esc(ev.name)} <span class="badge badge-muted">특별</span></span>
        <span class="row-sub"><span>${fmtDate(ev.date)}</span><span>참석 ${att.length}명 · 완납 ${paidCnt}명</span><span>${money(paidSum)} / ${money((Number(ev.amount) || 0) * att.length)}</span></span>
      </span>
      ${ic(I.chevR, 'row-chev')}
    </button>`;
  }).join('');
  return `<section class="section">
    <div class="section-head"><h2>특별 행사</h2><button type="button" class="btn btn-soft btn-sm" data-action="add-event">${ic(I.plus)}행사 추가</button></div>
    <div class="card">${rows || '<div class="empty">등록된 특별 행사가 없습니다.</div>'}</div>
  </section>`;
}

function openEventDetailSheet(eventId) {
  const ev = eventId ? store.eventById(eventId) : null;
  const list = store.members().filter((m) => (m.status === 'active' || m.status === 'left') && !store.isSystemMember(m));
  const e = ev || { name: '', date: kstDateStr(), amount: '', attendees: [], memo: '' };
  const attendeeRows = ev ? (ev.attendees || []).map((id) => {
    const m = store.memberById(id);
    const st = store.specialStatus(ev.id, id) || { paid: 0, charge: 0, status: 'unpaid' };
    const cls = st.status === 'full' ? 'badge-pos' : (st.status === 'partial' ? 'badge-warn' : 'badge-neg');
    const label = st.status === 'full' ? '완납' : (st.status === 'partial' ? '부분' : '미납');
    return `<div class="attend-row">
      <span class="attend-name">${esc(m ? m.name : id)}${m && m.status === 'left' ? ' <small>비활성</small>' : ''}</span>
      <span class="badge ${cls}">${label}</span>
      <span class="num attend-amt">${money(st.paid)} / ${money(st.charge)}</span>
      <button type="button" class="icon-btn icon-btn-sm" data-action="add-event-payment" data-event="${esc(ev.id)}" data-member="${esc(id)}" aria-label="특별회비 입금 기록">${ic(I.plus)}</button>
    </div>`;
  }).join('') : '';
  const html = `
    <form data-form="event" data-id="${ev ? esc(ev.id) : ''}">
      <div class="field"><label for="ev-name">행사 이름</label><input type="text" id="ev-name" name="name" value="${esc(e.name)}" required></div>
      <div class="field-row">
        <div class="field"><label for="ev-date">행사 날짜</label><input type="date" id="ev-date" name="date" value="${esc(String(e.date).slice(0, 10))}" required></div>
        <div class="field"><label for="ev-amount">1인당 금액(원)</label><input type="number" id="ev-amount" name="amount" min="1" step="1" inputmode="numeric" value="${e.amount === '' ? '' : Number(e.amount)}" required></div>
      </div>
      <div class="field">
        <label>참석자 <span class="hint">참석자만 특별회비를 냅니다</span></label>
        <div class="check-list">
          ${list.map((m) => `<label class="check"><input type="checkbox" name="attendee" value="${esc(m.id)}" ${(e.attendees || []).includes(m.id) ? 'checked' : ''}><span>${esc(m.name)}${m.status === 'left' ? ' <small>비활성</small>' : ''}</span></label>`).join('')}
        </div>
      </div>
      <div class="field"><label for="ev-memo">메모</label><input type="text" id="ev-memo" name="memo" value="${esc(e.memo || '')}"></div>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary btn-sm">${ev ? '행사 수정 저장' : '행사 추가'}</button>
        ${ev ? `<button type="button" class="btn btn-danger btn-sm" data-action="delete-event" data-id="${esc(ev.id)}">삭제</button>` : ''}
      </div>
    </form>
    ${ev ? `<div class="divider"></div><div class="field"><label>참석자 납부 현황</label>${attendeeRows || '<div class="empty">참석자가 없습니다.</div>'}</div>` : ''}
    <button type="button" class="btn btn-ghost btn-block" data-action="close-sheet" style="margin-top:8px">닫기</button>`;
  openSheet(ev ? '특별 행사' : '특별 행사 추가', html, { kind: 'event', id: ev ? ev.id : null });
}

function render() {
  ensureTreasurerSession();
  gate.hidden = true;
  blocked.hidden = true;
  app.hidden = false;
  document.getElementById('preview-strip').hidden = true;
  document.getElementById('topbar-role').textContent = '총무 전용';
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === ui.tab));
  const fn = {
    home: renderHome, members: renderMembers, dues: renderDues, expense: renderExpense, settings: renderSettings,
  }[ui.tab] || renderHome;
  view.innerHTML = fn();
  /* 설정 아코디언은 펼침 상태를 기억한다(기본 접힘). */
  view.querySelectorAll('details.acc').forEach((d) => {
    if (d.dataset.acc && ui.acc[d.dataset.acc]) d.open = true;
    d.addEventListener('toggle', () => { if (d.dataset.acc) ui.acc[d.dataset.acc] = d.open; });
  });
  renderActionBar();
  hydrateReceipts();
  checkNativeStatus();
  updateSyncStatus();
}

function renderActionBar() {
  let html = '';
  if (ui.tab === 'members') {
    html = `<button type="button" class="btn btn-primary btn-block" data-action="add-member">${ic(I.plus)}회원 추가</button>`;
  } else if (ui.tab === 'dues') {
    html = `<button type="button" class="btn btn-primary btn-block" data-action="add-payment">${ic(I.plus)}입금 기록 추가</button>`;
  } else if (ui.tab === 'expense') {
    html = `<button type="button" class="btn btn-primary btn-block" data-action="add-expense">${ic(I.plus)}지출 기록 추가</button>`;
  }
  actionBar.innerHTML = html;
  actionBar.hidden = !html;
  document.body.classList.toggle('has-action-bar', !!html);
}

function goTab(tab) {
  if (!TABS.includes(tab)) return;
  ui.tab = tab;
  render();
  window.scrollTo(0, 0);
}

function monthNav(scope) {
  const p = scope === 'home' ? ui.homePeriod : (scope === 'dues' ? ui.duesPeriod : ui.expensePeriod);
  const m = Number(p.slice(5));
  return `<div class="month-nav month-nav-mini">
    <button type="button" class="icon-btn icon-btn-sm" data-action="month" data-scope="${scope}" data-dir="-1" ${m > 1 ? '' : 'disabled'} aria-label="이전 달">${ic(I.chevL)}</button>
    <div class="month-nav-label">${Y}년 ${m}월</div>
    <button type="button" class="icon-btn icon-btn-sm" data-action="month" data-scope="${scope}" data-dir="1" ${m < 12 ? '' : 'disabled'} aria-label="다음 달">${ic(I.chevR)}</button>
  </div>`;
}

function statusBadge(status) {
  if (status === 'full') return '<span class="badge badge-pos">완납</span>';
  if (status === 'partial') return '<span class="badge badge-warn">부분납부</span>';
  if (status === 'unpaid') return '<span class="badge badge-neg">미납</span>';
  if (status === 'exempt') return '<span class="badge badge-muted">면제</span>';
  if (status === 'before') return '<span class="badge badge-muted">가입 전</span>';
  return '<span class="badge badge-muted">대상 아님</span>';
}

function unmatchedAlerts() {
  return store.bankAlerts().filter((a) => a.status === 'unmatched');
}
function pendingDetailExpenses() {
  return store.expenses().filter((e) => e.needsDetails);
}

function renderUnmatchedCard() {
  const list = unmatchedAlerts();
  if (!list.length) return '';
  return `<section class="section">
    <div class="section-head"><h2>미확인 입금</h2><span class="hint">${list.length}건 · 멤버 연결 대기</span></div>
    <div class="card bank-unmatched">
      ${list.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).map((a) => `
        <div class="row">
          <span class="row-main">
            <span class="row-title">${esc(a.counterparty)} <span class="badge badge-warn">미확인 입금</span></span>
            <span class="row-sub"><span>${fmtDate(a.date)}</span><span>잔액 ${a.balance == null ? '—' : money(a.balance)}</span></span>
          </span>
          <span class="row-amount pos num">+${fmtWon(a.amount)}</span>
          <button type="button" class="btn btn-soft btn-sm" data-action="link-bank" data-key="${esc(a.key)}">멤버 연결</button>
        </div>`).join('')}
    </div>
  </section>`;
}

function renderHome() {
  const c = store.compute();
  const period = ui.homePeriod;
  const monthInfo = c.months.find((m) => m.period === period) || { income: 0, expense: 0, balance: c.balance };
  const activeMembers = store.members().filter((m) => m.status === 'active');
  const pendingExp = pendingDetailExpenses();
  const recent = [
    ...store.payments().map((p) => ({
      kind: 'payment', date: p.paidAt, id: p.id,
      title: (store.memberById(p.memberId) || {}).name || '멤버',
      sub: (p.memo && p.memo !== '엑셀 이관' ? p.memo : (p.kind === 'other' ? '기타수입' : '회비 입금')), amount: p.amount, positive: true,
      editable: p.kind !== 'other',
    })),
    ...store.expenses().map((e) => ({
      kind: 'expense', date: e.date, id: e.id,
      title: e.vendor || '지출', sub: visibleMemo(e.memo) || expenseCategoryLabel(e.category) || '지출',
      badge: expenseCategoryBadge(e), amount: store.expenseTotal(e), positive: false,
      editable: true,
    })),
  ].sort((a, b) => (String(b.date) + b.id).localeCompare(String(a.date) + a.id)).slice(0, 5);

  return `
    ${renderBanners()}
    <section class="section">
      <div class="hero">
        <div class="hero-top">
          <div class="hero-left">
            <div class="hero-label">${ic(I.wallet)} 현재 잔액 <span class="hero-year">${c.year}년</span></div>
            <div class="hero-balance num">${money(c.balance)}</div>
          </div>
          <div class="hero-annual" aria-label="연간 총수입과 총지출">
            <div class="annual-row"><span>연간 총수입</span><b class="num pos">${money(c.incomeTotal)}</b></div>
            <div class="annual-row"><span>연간 총지출</span><b class="num neg">${money(c.expenseTotal)}</b></div>
          </div>
        </div>
      </div>
      <div class="stat-grid">
        <button type="button" class="stat" data-action="goto-tab" data-tab="dues"><div class="stat-label">이번 달 수입</div><div class="stat-value pos num">${money(monthInfo.income)}</div></button>
        <button type="button" class="stat" data-action="goto-tab" data-tab="expense"><div class="stat-label">이번 달 지출</div><div class="stat-value neg num">${money(monthInfo.expense)}</div></button>
        <button type="button" class="stat" data-action="show-active-members"><div class="stat-label">활동 멤버</div><div class="stat-value num">${activeMembers.length}명</div></button>
      </div>
    </section>

    ${renderUnmatchedCard()}

    ${pendingExp.length ? `<section class="section">
      <div class="card">
        <button type="button" class="row row-btn" data-action="goto-expense-pending">
          <span class="row-main">
            <span class="row-title">${ic(I.receipt)} 영수증·용도 미입력 ${pendingExp.length}건</span>
            <span class="row-sub"><span>8719 출금 알림으로 자동 등록된 지출을 확인해 주세요</span></span>
          </span>
          ${ic(I.chevR, 'row-chev')}
        </button>
      </div>
    </section>` : ''}

    <section class="section">
      <div class="section-head"><h2>월별 수입·지출</h2><span class="hint">누적 잔액</span></div>
      <div class="card card-flat">
        <div class="mflow-head"><span>월</span><span>수입</span><span>지출</span><span>누적 잔액</span></div>
        <div class="mflow-row mflow-carry"><span class="mflow-m">이월</span><span class="mflow-in">—</span><span class="mflow-out">—</span><span class="mflow-bal num">${fmtWon(c.carryover)}</span></div>
        ${c.months.filter((m) => m.income || m.expense).map((m) => `
        <div class="mflow-row">
          <span class="mflow-m">${m.month}월</span>
          <span class="mflow-in num">${m.income ? fmtWon(m.income) : '—'}</span>
          <span class="mflow-out num">${m.expense ? fmtWon(m.expense) : '—'}</span>
          <span class="mflow-bal num ${m.balance < 0 ? 'neg' : ''}">${fmtWon(m.balance)}</span>
        </div>`).join('') || '<div class="empty">기록이 없습니다.</div>'}
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>최근 입출금</h2><button type="button" class="link-btn" data-action="goto-tab" data-tab="expense">지출 전체</button></div>
      <div class="card">
        ${recent.length ? recent.map((r) => {
          const inner = `<span class="row-main">
              <span class="row-title">${esc(r.title)}${r.badge || ''}</span>
              <span class="row-sub"><span>${fmtDate(r.date)}</span><span>${esc(r.sub)}</span></span>
            </span>
            <span class="row-amount num ${r.positive ? 'pos' : 'neg'}">${r.positive ? '+' : '−'}${fmtWon(r.amount)}</span>`;
          if (r.editable === false) return `<div class="row">${inner}</div>`;
          return `
          <button type="button" class="row row-btn" data-action="${r.kind === 'expense' ? 'edit-expense' : 'edit-payment'}" data-id="${esc(r.id)}">
            ${inner}
            ${ic(I.chevR, 'row-chev')}
          </button>`;
        }).join('') : '<div class="empty">기록이 없습니다.</div>'}
      </div>
    </section>
  `;
}

function renderDues() {
  const period = ui.duesPeriod;
  const sum = store.duesSummary(period);
  const duesAmt = store.duesForPeriod(period);
  const monthPayments = store.payments()
    .filter((p) => String(p.paidAt).slice(0, 7) === period)
    .sort((a, b) => (String(b.paidAt) + b.id).localeCompare(String(a.paidAt) + a.id));
  const payments = monthPayments;
  const yearDuesIncome = store.payments()
    .filter((p) => p.kind !== 'other' && String(p.paidAt).slice(0, 4) === period.slice(0, 4))
    .reduce((sum2, p) => sum2 + (Number(p.amount) || 0), 0);
  const monthDuesIncome = monthPayments
    .filter((p) => p.kind !== 'other')
    .reduce((sum2, p) => sum2 + (Number(p.amount) || 0), 0);

  return `
    ${renderBanners()}
    ${monthNav('dues')}
    <section class="section">
      <div class="stat-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));margin-top:0">
        <div class="stat"><div class="stat-label">${period.slice(0, 4)}년 전체 회비 수입</div><div class="stat-value pos num">${money(yearDuesIncome)}</div></div>
        <div class="stat"><div class="stat-label">${Number(period.slice(5))}월 전체 회비 수입</div><div class="stat-value pos num">${money(monthDuesIncome)}</div></div>
      </div>
    </section>
    <section class="section">
      <div class="card">
        <div class="dues-hero">
          <div class="dues-left">
            <div class="dues-label">납부 ${sum.paid}명 / 대상 ${sum.target}명</div>
            <div class="dues-amount num">${money(sum.amount)}</div>
          </div>
          <div class="dues-right">
            <div class="dues-status">부분 ${sum.partial} · 미납 ${sum.unpaid}</div>
            <div class="dues-dates">월 정기회비 ${money(duesAmt)}</div>
          </div>
        </div>
        <div class="progress"><i style="width:${sum.target ? Math.min(100, Math.round((sum.paid / sum.target) * 100)) : 0}%"></i></div>
        <div class="dues-list">
          ${sum.rows.map((r) => `<button type="button" class="dues-member dues-member-btn" data-action="member-history" data-id="${esc(r.member.id)}">
            <span class="dm-name">${esc(r.member.name)} <small>${esc(r.member.role || '')}</small></span>
            ${statusBadge(r.status)}
            <span class="dm-amt num">${r.status !== 'exempt' && r.allocated ? fmtWon(r.allocated) : ''}</span>
          </button>`).join('') || '<div class="empty">이 달 대상 멤버가 없습니다.</div>'}
        </div>
      </div>
    </section>

    ${renderDuesRulesSection()}

    ${renderUnmatchedCard()}

    ${renderEventsSection()}

    <section class="section">
      <div class="section-head"><h2>이 달 입금 기록</h2><span class="hint">${payments.length}건</span></div>
      <div class="card">
        ${payments.length ? payments.map((p) => {
          const m = store.memberById(p.memberId);
          const kindBadge = p.kind === 'special' ? '비정기' : (p.kind === 'other' ? (store.isSystemMember(m) ? '기타수입' : '비정기') : '정기');
          const label = (kindBadge === '기타수입' && (!m || store.isSystemMember(m)))
            ? (String(p.memo || '').replace(/^8719 알림 · /, '') || '기타수입')
            : (m ? m.name : p.memberId);
          const memo = [
            p.kind === 'special' ? ((store.eventById(p.eventId) || {}).name || '') : '',
            (p.memo && p.memo !== '엑셀 이관' && label !== String(p.memo).replace(/^8719 알림 · /, '')) ? p.memo : '',
          ].filter(Boolean).join(' · ');
          return `<div class="row">
            <span class="row-main">
              <span class="row-title">${esc(label)} <span class="badge badge-muted">${kindBadge}</span></span>
              <span class="row-sub"><span>${fmtDate(p.paidAt)}</span>${memo ? `<span>${esc(memo)}</span>` : ''}</span>
            </span>
            <span class="row-amount pos num">+${fmtWon(p.amount)}</span>
            <span class="member-actions">
              <button type="button" class="icon-btn icon-btn-sm" data-action="edit-payment" data-id="${esc(p.id)}" aria-label="수정">${ic(I.edit)}</button>
            </span>
          </div>`;
        }).join('') : '<div class="empty">이 달 입금 기록이 없습니다.</div>'}
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px">
        <button type="button" class="btn btn-ghost btn-block" data-action="add-irregular-payment">${ic(I.plus)}비정기 추가</button>
        <button type="button" class="btn btn-ghost btn-block" data-action="add-other-payment">${ic(I.plus)}기타수입 추가</button>
      </div>
    </section>
  `;
}

function renderExpense() {
  const period = ui.expensePeriod;
  const info = store.compute().months.find((m) => m.period === period);
  const list = store.expenses()
    .filter((e) => String(e.date).slice(0, 7) === period)
    .slice().sort((a, b) => (String(b.date) + b.id).localeCompare(String(a.date) + a.id));

  return `
    ${renderBanners()}
    ${monthNav('expense')}
    <section class="section">
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">당월 수입</div><div class="stat-value pos num">${money(info ? info.income : 0)}</div></div>
        <div class="stat"><div class="stat-label">당월 지출</div><div class="stat-value neg num">${money(info ? info.expense : 0)}</div></div>
        <div class="stat"><div class="stat-label">누적 잔액</div><div class="stat-value num">${money(info ? info.balance : 0)}</div></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>지출 내역</h2><span class="hint">${Number(period.slice(5))}월 · ${list.length}건</span></div>
      ${list.length ? list.map((e) => expenseCard(e)).join('') : `<div class="card"><div class="empty">${ic(I.empty)}이 달 지출 기록이 없습니다.</div></div>`}
    </section>
  `;
}

function expenseCard(e) {
  const menus = (e.menus || []).map((m) => {
    const sum = won(m.unitPrice) * (Number(m.qty) || 0);
    const disc = Object.prototype.hasOwnProperty.call(m, 'discount') ? Math.max(0, won(m.discount)) : 0;
    return `<div class="item">
      <span class="item-name">${esc(m.name)}</span>
      <span class="item-calc num">${fmtWon(m.unitPrice)} × ${m.qty}</span>
      <span class="item-sum num">${fmtWon(sum)}</span>
    </div>${(m.options || []).map((o) => `<div class="item item-opt">
      <span class="item-name">${esc(o.name)}</span>
      <span class="item-calc num">${fmtWon(o.unitPrice)} × ${o.qty}</span>
      <span class="item-sum num">${fmtWon(won(o.unitPrice) * (Number(o.qty) || 0))}</span>
    </div>`).join('')}${disc ? `<div class="item item-opt item-disc">
      <span class="item-name">품목 할인</span>
      <span class="item-calc"></span>
      <span class="item-sum num neg">−${fmtWon(disc)}</span>
    </div>` : ''}`;
  }).join('');
  /* 예전 기록의 지출 전체 할인은 품목별 할인 기록이 아닐 때만 표시한다. */
  const legacyDiscount = !hasItemDiscountModel(e) && e.discount && e.discountApplied !== false ? won(e.discount) : 0;
  const extras = `${e.deliveryFee ? `<div class="item"><span class="item-name">배송비</span><span></span><span class="item-sum num">${fmtWon(e.deliveryFee)}</span></div>` : ''}
    ${legacyDiscount ? `<div class="item"><span class="item-name">할인</span><span></span><span class="item-sum num neg">−${fmtWon(legacyDiscount)}</span></div>` : ''}`;

  const receipt = e.receipt
    ? `<button type="button" class="receipt-line" data-action="view-receipt" data-id="${esc(e.id)}">
         <img class="receipt-thumb" data-receipt-id="${esc(e.id)}" alt="영수증" src="data:image/svg+xml;charset=utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E">
         <span>${e.receipt.pending ? '드라이브 업로드 중…' : (e.receipt.uploaded === false ? '기기에만 저장됨' : '영수증 보기')}</span>
       </button>`
    : `<span class="hint">영수증 없음</span>`;

  return `<div class="card exp-card" id="exp-${esc(e.id)}">
    <div class="exp-head">
      <div style="flex:1;min-width:0">
        <div class="exp-vendor">${esc(e.vendor)} ${expenseCategoryBadge(e)} ${e.needsDetails ? '<span class="badge badge-warn">영수증/용도 미입력</span>' : ''}</div>
        <div class="exp-meta"><span>${fmtDate(e.date)}</span>${visibleMemo(e.memo) ? `<span>${esc(visibleMemo(e.memo))}</span>` : ''}</div>
      </div>
      <div class="exp-total num">${money(store.expenseTotal(e))}</div>
    </div>
    <div class="items">${menus}${extras}</div>
    <div class="exp-foot">
      ${receipt}
      <div class="exp-actions">
        <button type="button" class="icon-btn icon-btn-sm" data-action="edit-expense" data-id="${esc(e.id)}" aria-label="수정">${ic(I.edit)}</button>
        <button type="button" class="icon-btn icon-btn-sm" data-action="delete-expense" data-id="${esc(e.id)}" aria-label="삭제">${ic(I.trash)}</button>
      </div>
    </div>
  </div>`;
}

function saveConnectionFromForm() {
  const form = document.querySelector('form[data-form="settings-connection"]');
  if (!form) return CONN;
  const fd = new FormData(form);
  const checked = validateAppsScriptUrl(String(fd.get('appsScriptUrl') || ''));
  if (!checked.ok) throw new Error(checked.message);
  const next = setConfig({
    appsScriptUrl: checked.url,
    treasurerToken: String(fd.get('treasurerToken') || '').replace(/\s+/g, ''),
  });
  CONN = next;
  CONNECTED = isConnected(CONN);
  api = CONNECTED ? new ApiClient(CONN, null, {}) : null;
  if (ui.sync.status === 'local' && CONNECTED) ui.sync.status = 'connecting';
  return next;
}

function saveOcrFromForm() {
  const form = document.querySelector('form[data-form="settings-ocr"]');
  if (!form) return CONN;
  const fd = new FormData(form);
  const next = setConfig({
    geminiApiKey: String(fd.get('geminiApiKey') || '').replace(/\s+/g, ''),
    geminiModel: String(fd.get('geminiModel') || 'gemini-2.5-flash').trim(),
  });
  CONN = next;
  return next;
}

function openMemberHistorySheet(memberId) {
  const m = store.memberById(memberId);
  if (!m) return;
  const pays = store.payments().filter((p) => p.memberId === memberId)
    .sort((a, b) => String(b.paidAt).localeCompare(String(a.paidAt)));
  const total = pays.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const html = `
    <div class="hist-head"><div class="hist-title-row">
      <b>${esc(m.name)} 입금 기록</b><span class="hist-total num">${money(total)}</span>
    </div></div>
    <div class="hist-list">
      ${pays.length ? pays.map((p) => `<div class="hist-row">
        <span class="hist-label">${fmtDate(p.paidAt)}</span>
        <span class="hist-date"><span class="badge badge-muted">${p.kind === 'special' ? '비정기' : (p.kind === 'other' ? (store.isSystemMember(store.memberById(p.memberId)) ? '기타수입' : '비정기') : '정기')}</span>${(p.allocations || []).length ? ' · ' + p.allocations.map((a) => esc(a.period)).join(', ') : ''}</span>
        <span class="hist-amt num">+${fmtWon(p.amount)}</span>
      </div>`).join('') : '<div class="empty">입금 기록이 없습니다.</div>'}
    </div>
    <button type="button" class="btn btn-ghost btn-block" data-action="close-sheet" style="margin-top:14px">닫기</button>`;
  openSheet('입금 기록', html, { kind: 'history' });
}

function renderSettings() {
  const cfg = CONN;
  const s = store.settings.get();
  const n = ui.native;
  const unmatched = unmatchedAlerts().length;
  const modelOpts = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  const currentModel = cfg.geminiModel || 'gemini-2.5-flash';
  const modelList = Array.from(new Set([...modelOpts, currentModel]));
  const ocrState = cfg.geminiApiKey ? `키 설정됨 · ${currentModel}` : '키 없음';
  const bankState = n.available ? (n.notificationAccess ? '알림 접근 허용 · 자동 반영' : '알림 접근 권한 필요') : '웹 수동 입력';
  const legacy = serverIsLegacy();
  const accOpen = (k) => (ui.acc[k] ? 'open' : '');

  return `
    ${renderBanners()}
    <section class="section">
      <details class="acc" data-acc="conn" ${accOpen('conn')}>
        <summary>
          <span class="acc-sum-main"><span class="acc-sum-title">구글 시트 연결</span><span class="acc-sum-state" id="settings-sync-state">${esc(settingsSyncLabel())}</span></span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner">
          ${legacy ? `<div class="callout warn" style="margin-bottom:10px">${ic(I.info)}<div>서버 백엔드가 구버전입니다. 새 백엔드(v0.4.8)를 재배포하면 면제 기간·회비 변경이 시트에 저장됩니다.</div></div>` : ''}
          <form data-form="settings-connection">
            <div class="field">
              <label for="conn-url">Apps Script 웹 앱 주소 (/exec)</label>
              <input type="url" id="conn-url" name="appsScriptUrl" value="${esc(cfg.appsScriptUrl || '')}" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off">
            </div>
            <div class="field">
              <label for="conn-token">총무 전용 토큰</label>
              <input type="password" id="conn-token" name="treasurerToken" value="${esc(cfg.treasurerToken || '')}" placeholder="Apps Script 설정 시트의 TREASURER_TOKEN" autocomplete="off">
              <span class="hint">주소와 토큰은 공개 GitHub 저장소에 올리지 않고 이 브라우저에만 저장합니다.</span>
            </div>
            <div class="btn-row">
              <button type="submit" class="btn btn-primary btn-sm">${ic(I.check)}설정 저장</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="test-connection">${ic(I.link)}연결 확인</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="sync-now">${ic(I.refresh)}지금 동기화</button>
            </div>
          </form>
          <div class="btn-row" style="margin-top:8px">
            <button type="button" class="btn btn-ghost btn-sm" data-action="clear-connection">연결 설정 지우기</button>
            <button type="button" class="btn btn-ghost btn-sm" id="outbox-flush-btn" data-action="flush-outbox">대기 쓰기 ${readOutbox().length}건 서버로 보내기</button>
          </div>
        </div>
      </details>

      <details class="acc" data-acc="ocr" ${accOpen('ocr')}>
        <summary>
          <span class="acc-sum-main"><span class="acc-sum-title">영수증 OCR (Gemini 키)</span><span class="acc-sum-state">${esc(ocrState)}</span></span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner">
          <form data-form="settings-ocr">
            <div class="field">
              <label for="ocr-key">Gemini API 키 (영수증 OCR)</label>
              <input type="password" id="ocr-key" name="geminiApiKey" value="${esc(cfg.geminiApiKey || '')}" placeholder="AIza…" autocomplete="off">
              <span class="hint">영수증 사진을 읽을 때만 브라우저에서 Google로 직접 보냅니다. 이 기기에만 저장합니다.</span>
            </div>
            <div class="field">
              <label for="ocr-model">영수증 OCR 모델</label>
              <select name="geminiModel" id="ocr-model">
                ${modelList.map((m) => `<option value="${esc(m)}" ${m === currentModel ? 'selected' : ''}>${esc(m)}</option>`).join('')}
              </select>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">${ic(I.check)}OCR 설정 저장</button>
          </form>
        </div>
      </details>

      <details class="acc" data-acc="bank" ${accOpen('bank')}>
        <summary>
          <span class="acc-sum-main"><span class="acc-sum-title">입출금통장(8719) 알림</span><span class="acc-sum-state">${esc(bankState)}${unmatched ? ` · 미확인 입금 ${unmatched}건` : ''}</span></span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner">
          ${n.available ? `
            <div class="kv"><dt>알림 접근 권한</dt><dd>${n.notificationAccess ? '<span class="badge badge-pos">허용</span>' : '<span class="badge badge-warn">필요</span>'}</dd></div>
            <div class="kv"><dt>배터리 최적화 제외</dt><dd>${n.batteryOptimizationIgnored ? '<span class="badge badge-pos">제외됨</span>' : '<span class="badge badge-muted">권장</span>'}</dd></div>
            <div class="btn-row" style="margin-top:8px">
              <button type="button" class="btn btn-soft btn-sm" data-action="native-notification-settings">${ic(I.bell)}알림 접근 설정</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="native-battery">${ic(I.shield)}배터리 최적화 제외</button>
            </div>
            <form data-form="native-url" style="margin-top:12px">
              <div class="field" style="margin-bottom:6px">
                <label>앱 시작 주소 (선택)</label>
                <input type="url" name="remoteUrl" value="${esc(n.remoteUrl || '')}" placeholder="비우면 앱에 내장된 화면을 씁니다">
                <span class="hint">https 주소를 넣으면 앱을 열 때 그 주소를 불러옵니다. 비워 저장하면 다시 내장 화면을 씁니다.</span>
              </div>
              <button type="submit" class="btn btn-ghost btn-sm">주소 저장 · 다시 열기</button>
            </form>
          ` : `<p class="hint" style="margin-bottom:8px">안드로이드 앱(APK)을 설치하면 알림 접근 권한을 켠 뒤 8719 통장 알림이 자동으로 들어옵니다. 아래에 붙여넣어 시험할 수도 있습니다.</p>`}
          <div class="divider"></div>
          <div class="field" style="margin-bottom:6px">
            <label for="bank-alert-text">알림 텍스트 수동 붙여넣기 / 테스트</label>
            <textarea id="bank-alert-text" rows="4" placeholder="입출금통장(8719) → 사용처&#10;출금 20,000원&#10;잔액 200,000원&#10;26. 12. 20.">${esc(ui.bankText)}</textarea>
            <span class="hint">입출금통장(8719)이 들어간 알림만 처리합니다. 다른 통장 알림은 무시됩니다.</span>
          </div>
          <div id="bank-preview">${renderBankPreview()}</div>
          <div class="btn-row" style="margin-top:8px">
            <button type="button" class="btn btn-primary btn-sm" data-action="bank-apply-manual">${ic(I.check)}알림 장부에 반영</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="bank-clear">지우기</button>
          </div>
        </div>
      </details>

      <details class="acc" data-acc="backup" ${accOpen('backup')}>
        <summary>
          <span class="acc-sum-main"><span class="acc-sum-title">백업</span><span class="acc-sum-state">JSON · CSV · XLSX(원본 2시트)</span></span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner">
          <div class="btn-row">
            <button type="button" class="btn btn-primary btn-sm" data-action="export-json">${ic(I.backup)}JSON 내보내기</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="export-xlsx">${ic(I.backup)}XLSX (원본 양식)</button>
          </div>
          <div class="btn-row" style="margin-top:8px">
            <button type="button" class="btn btn-ghost btn-sm" data-action="export-csv">${ic(I.backup)}CSV ZIP</button>
            <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
              ${ic(I.upload)}JSON 가져오기
              <input type="file" accept=".json,application/json" data-backup-input style="position:absolute;inset:0;opacity:0;font-size:0">
            </label>
          </div>
          <p class="hint" style="margin-top:8px">XLSX는 기존 장부와 같은 2시트(회비입금내역(전체)·사용내역) 양식입니다. 가져오기는 먼저 건수를 확인하고, 확인을 누를 때만 이 기기와 구글 시트에 복원합니다. 설정·토큰은 백업에 포함되지 않습니다.</p>
        </div>
      </details>
    </section>

    <section class="section">
      <div class="section-head"><h2>화면 설정</h2><span class="hint">이 기기에 저장</span></div>
      <div class="card">
        <div class="field" style="margin-bottom:10px">
          <label>화면 배율</label>
          <div class="seg" id="scale-seg">
            ${SCALES.map((x) => `<button type="button" class="${s.scale === x.k ? 'on' : ''}" data-action="set-scale" data-scale="${x.k}">${x.label}</button>`).join('')}
          </div>
          <span class="hint">자동은 휴대폰 100%, 태블릿·PC 120%입니다.</span>
        </div>
        <div class="field" style="margin-bottom:0">
          <label>테마</label>
          <div class="seg">
            <button type="button" class="${s.theme !== 'light' ? 'on' : ''}" data-action="set-theme" data-theme="dark">다크</button>
            <button type="button" class="${s.theme === 'light' ? 'on' : ''}" data-action="set-theme" data-theme="light">라이트</button>
          </div>
        </div>
      </div>
    </section>

    <div class="mode-foot">
      ${s.treasurerOnly === false
        ? `<button type="button" class="link-btn" data-action="enable-treasurer-only">총무 전용 모드로 되돌리기</button>`
        : `<button type="button" class="link-btn" data-action="enable-legacy-mode">전체 메뉴 모드 켜기</button>`}
    </div>

    <p class="version-foot">블루포켓 v0.4.8 · 총무 1인 전용</p>
  `;
}

function renderBankPreview() {
  if (ui.bankPreviewError) return `<div class="callout danger">${ic(I.alert)}<div>${esc(ui.bankPreviewError)}</div></div>`;
  if (!ui.bankPreview) return '';
  const a = ui.bankPreview;
  const isOther = a.type === 'deposit' && !!a.otherIncome;
  const m = a.type === 'deposit' && !isOther ? matchMember(a.counterparty, store.members()) : null;
  const kind = a.type === 'deposit' ? '입금' : '출금';
  const target = a.type === 'deposit'
    ? (isOther ? '<span class="badge badge-pos">기타수입 자동 분류</span>'
      : (m ? `<span class="badge badge-pos">${esc(m.name)} 회비 입금</span>` : '<span class="badge badge-warn">미확인 입금</span>'))
    : '<span class="badge badge-muted">지출 자동 등록</span>';
  const dup = store.bankAlerts().some((x) => x.key === a.key);
  return `<div class="bank-preview ${dup ? 'is-dup' : ''}">
    <div class="bank-preview-head">
      <b>${kind} ${money(a.amount)}</b> ${target} ${dup ? '<span class="badge badge-muted">이미 반영됨</span>' : ''}
    </div>
    <div class="bank-preview-grid">
      <span>날짜</span><b>${esc(a.date)}</b>
      <span>상대방</span><b>${esc(a.counterparty)}</b>
      <span>잔액</span><b>${a.balance == null ? '—' : money(a.balance)}</b>
      <span>중복 키</span><b class="mono">${esc(a.key)}</b>
    </div>
  </div>`;
}

function updateBankPreview() {
  const ta = document.getElementById('bank-alert-text');
  ui.bankText = ta ? ta.value : '';
  ui.bankPreview = null; ui.bankPreviewError = '';
  if (ui.bankText.trim()) {
    const p = parseBankAlert(ui.bankText, { now: new Date() });
    if (!p) ui.bankPreviewError = '입출금통장(8719) 알림이 아니거나 화살표·금액을 읽지 못했습니다.';
    else ui.bankPreview = p;
  }
  const box = document.getElementById('bank-preview');
  if (box) box.innerHTML = renderBankPreview();
}

/* ------------------------------------------------------------------ */
/* 중앙 모달 · 모바일 키보드 대응                                        */
/* ------------------------------------------------------------------ */

/** 화면 키보드가 올라와 보이는 영역(visualViewport)에 맞게 모달 위치를 맞춘다.
 *  html에 zoom을 쓰므로 px 값은 zoom으로 나눠 보정한다. */
function updateViewportVars() {
  const root = document.documentElement;
  const vv = window.visualViewport;
  if (!vv || typeof vv.height !== 'number') return;
  const zoom = parseFloat(root.style.zoom) || 1;
  const h = vv.height / zoom;
  const top = (vv.offsetTop || 0) / zoom;
  root.style.setProperty('--vvh', `${Math.round(h)}px`);
  root.style.setProperty('--vv-top', `${Math.round(top)}px`);
  root.style.setProperty('--modal-mid', `${Math.round(top + h / 2)}px`);
  root.style.setProperty('--modal-max', `${Math.max(220, Math.round(h - 24))}px`);
}

function openSheet(title, html, ctx = {}) {
  sheetCtx = Object.assign({ prevScroll: window.scrollY }, ctx);
  /* 모든 팝업은 가운데 모달이다. */
  sheet.classList.add('sheet-modal');
  sheetTitle.textContent = title;
  sheetBody.innerHTML = html;
  updateViewportVars();
  sheet.hidden = false;
  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';
  sheetBody.scrollTop = 0;
}
function closeSheet() {
  sheet.classList.remove('sheet-modal');
  sheet.hidden = true;
  backdrop.hidden = true;
  document.body.style.overflow = '';
  if (sheetCtx.prevScroll != null) window.scrollTo(0, sheetCtx.prevScroll);
  sheetCtx = {};
}

window.addEventListener('resize', updateViewportVars);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', updateViewportVars);
  window.visualViewport.addEventListener('scroll', updateViewportVars);
}
/* 키보드가 올라와 입력칸이 가려지면 모달 본문을 스크롤해 보이게 한다. */
document.addEventListener('focusin', (e) => {
  if (!e.target || !sheetBody.contains(e.target)) return;
  setTimeout(() => {
    try { e.target.scrollIntoView({ block: 'center', inline: 'nearest' }); }
    catch (err) { try { e.target.scrollIntoView(); } catch (e2) {} }
  }, 260);
});

function askConfirm(message, okLabel, onOk) {
  openSheet('확인', `<p class="confirm-text">${esc(message)}</p>
    <div class="btn-row" style="margin-top:14px">
      <button type="button" class="btn btn-primary" data-action="confirm-ok">${esc(okLabel || '확인')}</button>
      <button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button>
    </div>`, { kind: 'confirm', onOk });
}

function openUnmatchedLinkSheet(key) {
  const a = store.bankAlerts().find((x) => x.key === key);
  if (!a) return;
  const members = store.members().filter((m) => m.status === 'active' || m.status === 'left');
  openSheet('미확인 입금 · 멤버 연결', `
    <div class="bank-preview" style="margin-bottom:12px">
      <div class="bank-preview-head"><b>${money(a.amount)}</b> <span class="badge badge-warn">미확인 입금</span></div>
      <div class="bank-preview-grid">
        <span>날짜</span><b>${esc(a.date)}</b>
        <span>상대방</span><b>${esc(a.counterparty)}</b>
        <span>잔액</span><b>${a.balance == null ? '—' : money(a.balance)}</b>
      </div>
    </div>
    <form data-form="link-bank" data-key="${esc(a.key)}">
      <div class="field">
        <label for="link-member">이 입금을 어느 멤버 회비로 연결할까요?</label>
        <select id="link-member" name="memberId" required>
          <option value="">멤버 선택</option>
          ${members.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}${m.status === 'left' ? ' (탈퇴)' : ''}</option>`).join('')}
        </select>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary">${ic(I.link)}연결하고 입금 반영</button>
        <button type="button" class="btn btn-ghost" data-action="ignore-bank" data-key="${esc(a.key)}">무시</button>
      </div>
    </form>
  `, { kind: 'link-bank', key });
}

function openPaymentSheet(paymentId, presetKind, preset = {}) {
  const existing = paymentId ? store.payments().find((p) => p.id === paymentId) : null;
  const members = store.members().filter((m) => !store.isSystemMember(m) && (m.status === 'active' || m.status === 'left' || (existing && m.id === existing.memberId)));
  const evs = store.events().slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const p = existing || {
    memberId: preset.memberId || '', eventId: preset.eventId || '',
    kind: presetKind === 'special' ? 'special' : (presetKind === 'other' || presetKind === 'irregular' ? 'other' : 'regular'),
    paidAt: `${ui.duesPeriod}-01`,
    amount: presetKind === 'special' ? (preset.amount || '') : (presetKind ? '' : store.duesForPeriod(ui.duesPeriod)),
    memo: '',
  };
  const payKindSel = existing
    ? (existing.kind === 'special' ? 'special' : (existing.kind === 'other'
      ? (store.isSystemMember(store.memberById(existing.memberId)) ? 'other' : 'irregular')
      : 'regular'))
    : (presetKind === 'special' ? 'special' : (presetKind === 'other' ? 'other' : (presetKind === 'irregular' ? 'irregular' : 'regular')));
  openSheet(existing ? '입금 기록 수정' : '입금 기록 추가', `
    <form data-form="payment" data-id="${esc(existing ? existing.id : '')}">
      <div class="field">
        <label>구분</label>
        <select name="payKind">
          <option value="regular" ${payKindSel === 'regular' ? 'selected' : ''}>정기</option>
          <option value="irregular" ${payKindSel === 'irregular' ? 'selected' : ''}>비정기</option>
          <option value="other" ${payKindSel === 'other' ? 'selected' : ''}>기타수입</option>
          <option value="special" ${payKindSel === 'special' ? 'selected' : ''}>특별회비</option>
        </select>
      </div>
      <div class="field" id="pay-event-field" ${payKindSel === 'special' ? '' : 'hidden'}>
        <label>특별 행사</label>
        <select name="eventId">
          <option value="">행사 선택</option>
          ${evs.map((ev) => `<option value="${esc(ev.id)}" ${ev.id === p.eventId ? 'selected' : ''}>${esc(ev.name)} · ${money(ev.amount)} · ${fmtDate(ev.date)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>멤버</label>
        <select name="memberId" required>
          <option value="">멤버 선택</option>
          ${members.map((m) => `<option value="${esc(m.id)}" ${m.id === p.memberId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field-row">
        <div class="field"><label>입금일</label><input type="date" name="paidAt" value="${esc(p.paidAt)}" required></div>
        <div class="field"><label>금액(원)</label><input type="number" name="amount" value="${Number(p.amount) || ''}" min="1" step="1" inputmode="numeric" required></div>
      </div>
      <div class="field">
        <label>메모</label>
        <input type="text" name="memo" value="${esc(visibleMemo(p.memo))}" placeholder="선택">
        <span class="hint">정기는 가장 오래된 미납 월부터 자동 배분됩니다. 비정기·기타수입·특별회비는 회비 배분 없이 잔액에만 반영됩니다. 기타수입은 이자·캐시백·당첨금 묶음입니다.</span>
      </div>
      <div class="btn-row" style="margin-top:8px">
        <button type="submit" class="btn btn-primary">${existing ? '수정 저장' : '입금 추가'}</button>
        ${existing ? `<button type="button" class="btn btn-danger" data-action="delete-payment" data-id="${esc(existing.id)}">삭제</button>` : ''}
      </div>
    </form>
  `, {
    kind: 'payment', id: existing ? existing.id : null,
    preservedMemo: existing && visibleMemo(existing.memo) !== String(existing.memo || '').trim() ? existing.memo : '',
  });
}

function receiptSlotHtml(receipt) {
  if (receipt && (receipt.previewUrl || receipt.dataUrl || sheetCtx.pendingReceipt)) {
    const src = sheetCtx.pendingReceipt?.previewUrl || receipt.previewUrl || receipt.dataUrl
      || (receipt.sample ? 'assets/sample-receipt.svg' : '');
    return `<div class="receipt-edit">
      <img src="${src}" alt="영수증 미리보기" class="receipt-edit-thumb">
      <div class="receipt-edit-meta">
        <b>${receipt.width || '—'} × ${receipt.height || '—'}px</b>
        <span>${receipt.bytes ? Math.round(receipt.bytes / 1024) + 'KB · ' : ''}${sheetCtx.pendingReceipt ? '저장하면 드라이브에 올라갑니다' : (receipt.uploaded === false ? '기기에만 저장됨' : '드라이브 저장됨')}</span>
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

/* 지출 품목·옵션 편집기 (추가/수정 공통) — v0.4.8 컴팩트 한 줄 배치 */
function optionRowHtml(o, mi, oi) {
  return `<div class="opt-row" data-opt-row>
    <input type="text" name="opt-name" value="${esc(o.name || '')}" aria-label="옵션명">
    <input type="number" name="opt-price" value="${o.unitPrice === '' || o.unitPrice == null ? '' : o.unitPrice}" inputmode="numeric" min="0" step="1" aria-label="옵션 단가">
    <input type="hidden" name="opt-qty" value="${o.qty ?? 1}">
    <button type="button" class="icon-btn icon-btn-sm" data-action="option-remove" data-menu="${mi}" data-opt="${oi}" aria-label="옵션 삭제">${ic(I.x)}</button>
  </div>`;
}

function menuBlockHtml(m, mi) {
  const disc = m.discount === '' || m.discount == null ? '' : m.discount;
  const opts = m.options || [];
  return `<div class="menu-block" data-menu-block>
    <div class="menu-line">
      <input type="text" name="menu-name" value="${esc(m.name || '')}" aria-label="품목명">
      <input type="number" name="menu-price" value="${m.unitPrice === '' || m.unitPrice == null ? '' : m.unitPrice}" inputmode="numeric" min="0" step="1" aria-label="단가">
      <input type="number" name="menu-qty" value="${m.qty ?? 1}" inputmode="numeric" min="1" step="1" aria-label="수량">
      <button type="button" class="icon-btn icon-btn-sm" data-action="menu-remove" data-menu="${mi}" aria-label="품목 삭제">${ic(I.x)}</button>
    </div>
    <div class="menu-disc">
      <label><span>품목 할인</span><input type="number" name="menu-discount" value="${disc}" inputmode="numeric" min="0" step="1" aria-label="품목 할인"><span>원</span></label>
    </div>
    <div class="opt-list">${opts.length ? `<div class="opt-cols" aria-hidden="true"><span>옵션명</span><span>단가</span><span></span></div>${opts.map((o, oi) => optionRowHtml(o, mi, oi)).join('')}` : ''}</div>
    <button type="button" class="opt-add" data-action="option-add" data-menu="${mi}">${ic(I.plus)}옵션 추가</button>
  </div>`;
}

function readExpenseDraft(form) {
  const menus = Array.from(form.querySelectorAll('[data-menu-block]')).map((block) => ({
    name: block.querySelector('[name="menu-name"]').value.trim(),
    unitPrice: Number(block.querySelector('[name="menu-price"]').value) || 0,
    qty: Number(block.querySelector('[name="menu-qty"]').value) || 0,
    discount: Number(block.querySelector('[name="menu-discount"]').value) || 0,
    options: Array.from(block.querySelectorAll('[data-opt-row]')).map((row) => ({
      name: row.querySelector('[name="opt-name"]').value.trim(),
      unitPrice: Number(row.querySelector('[name="opt-price"]').value) || 0,
      qty: Number(row.querySelector('[name="opt-qty"]').value) || 0,
    })),
  }));
  return {
    category: form.elements.category.value || '',
    date: form.elements.date.value || '',
    totalInput: Number(form.elements.total.value) || 0,
    vendor: form.elements.vendor.value.trim(),
    menus,
    deliveryFee: Number(form.elements.deliveryFee.value) || 0,
    memo: form.elements.memo.value.trim(),
  };
}

function draftItemsTotal(draft) {
  const items = draft.menus.reduce((sum, m) => sum
    + won(m.unitPrice) * (Number(m.qty) || 0)
    + m.options.reduce((os, o) => os + won(o.unitPrice) * (Number(o.qty) || 0), 0)
    - won(m.discount), 0);
  return items + won(draft.deliveryFee);
}

function refreshExpenseTotals() {
  const form = sheetBody.querySelector('form[data-form="expense"]');
  if (!form) return;
  const draft = readExpenseDraft(form);
  const total = sheetCtx.expenseMode === 'total' ? draft.totalInput : draftItemsTotal(draft);
  if (sheetCtx.expenseMode !== 'total') form.elements.total.value = total > 0 ? String(total) : '';
  const totalEl = document.getElementById('expense-total');
  if (totalEl) totalEl.textContent = money(total);
}

/** 예전 기록의 지출 전체 할인(품목별 할인 모델이 아닐 때만) */
function legacyDiscountOf(e) {
  if (!e || hasItemDiscountModel(e)) return 0;
  return e.discountApplied === false ? 0 : Math.max(0, won(e.discount));
}

/** 편집기에 채울 품목 목록. 예전 전체 할인은 첫 품목의 할인으로 옮겨 합계를 그대로 유지한다. */
function menusForEditor(e) {
  const menus = ((e && e.menus) || []).map((m) => ({
    name: m.name || '', qty: m.qty ?? 1, unitPrice: m.unitPrice ?? '',
    discount: Object.prototype.hasOwnProperty.call(m, 'discount') ? (Number(m.discount) || '') : '',
    options: (m.options || []).map((o) => ({ name: o.name || '', qty: o.qty ?? 1, unitPrice: o.unitPrice ?? '' })),
  }));
  const legacy = legacyDiscountOf(e);
  if (legacy > 0 && menus.length) menus[0].discount = (Number(menus[0].discount) || 0) + legacy;
  return menus;
}

function renderMenusEditor(menus) {
  const box = document.getElementById('menus-editor');
  if (!box) return;
  box.innerHTML = menus.length ? menus.map(menuBlockHtml).join('')
    : '<p class="hint" style="margin:2px 0 8px">품목이 없습니다. 품목을 추가하거나 총액만으로 입력하세요.</p>';
  refreshExpenseTotals();
}

function setExpenseMode(mode) {
  const form = sheetBody.querySelector('form[data-form="expense"]');
  if (!form) return;
  const draft = readExpenseDraft(form);
  sheetCtx.expenseMode = mode;
  const itemsBox = document.getElementById('expense-items-box');
  const extrasBox = document.getElementById('expense-extras-box');
  const totalBox = document.getElementById('expense-total-box');
  const toggle = document.getElementById('expense-mode-toggle');
  const totalInput = form.elements.total;
  if (mode === 'total') {
    const computed = draftItemsTotal(draft);
    if (computed > 0) totalInput.value = String(computed);
    totalInput.readOnly = false;
    if (itemsBox) itemsBox.hidden = true;
    if (extrasBox) extrasBox.hidden = true;
    if (totalBox) totalBox.hidden = false;
    if (toggle) toggle.textContent = '품목으로 입력';
  } else {
    totalInput.readOnly = true;
    if (itemsBox) itemsBox.hidden = false;
    if (extrasBox) extrasBox.hidden = false;
    if (totalBox) totalBox.hidden = true;
    if (toggle) toggle.textContent = '품목 없이 총액만 입력';
    if (!form.querySelector('[data-menu-block]')) {
      const seed = draft.totalInput > 0
        ? [{ name: draft.memo || draft.vendor || '', qty: 1, unitPrice: draft.totalInput, discount: '', options: [] }]
        : [{ name: '', qty: 1, unitPrice: '', discount: '', options: [] }];
      renderMenusEditor(seed);
      return;
    }
  }
  refreshExpenseTotals();
}

function openExpenseSheet(expenseId) {
  const existing = expenseId ? store.expenses().find((e) => e.id === expenseId) : null;
  const hasItems = !!(existing && (existing.menus || []).length);
  const e = existing || {
    date: `${ui.expensePeriod}-${String(Math.min(28, Number(kstDateStr().slice(8, 10)) || 1)).padStart(2, '0')}`,
    vendor: '', memo: '', category: 'general',
    menus: [{ name: '', qty: 1, unitPrice: '', discount: '', options: [] }],
    deliveryFee: 0, receipt: null,
  };
  const mode = existing && !hasItems ? 'total' : 'items';
  const total = existing ? store.expenseTotal(existing) : 0;
  const legacyDiscount = legacyDiscountOf(existing);
  const editorMenus = menusForEditor(e);
  const html = `
    <form data-form="expense" data-id="${esc(existing ? existing.id : '')}">
      <div class="field">
        <label>지출 구분</label>
        <input type="hidden" name="category" value="${esc(e.category || '')}">
        <div class="cat-row" role="group" aria-label="지출 구분">
          ${EXPENSE_CATEGORIES.map((c) => `<button type="button" class="cat-chip ${e.category === c.key ? 'on' : ''}" data-action="exp-cat" data-cat="${c.key}" aria-pressed="${e.category === c.key}">${c.label}</button>`).join('')}
        </div>
        ${existing && !e.category ? '<span class="hint">기존 기록은 아직 구분이 없습니다. 저장하려면 하나를 골라 주세요.</span>' : ''}
      </div>
      <div class="field-row exp-top-row">
        <div class="field"><label for="exp-vendor">사용처 · 가게명</label><input type="text" id="exp-vendor" name="vendor" value="${esc(e.vendor || '')}"></div>
        <div class="field"><label for="exp-date">날짜</label>
          <span class="date-wrap">${ic(I.calendar)}<input type="date" id="exp-date" name="date" value="${esc(e.date)}" required></span>
        </div>
      </div>
      <div class="field" id="expense-total-box" ${mode === 'total' ? '' : 'hidden'}>
        <label for="exp-total">총액(원)</label>
        <input type="number" id="exp-total" name="total" value="${total || ''}" min="1" step="1" inputmode="numeric" ${mode === 'items' ? 'readonly' : ''}>
      </div>

      <div id="expense-items-box" ${mode === 'total' ? 'hidden' : ''}>
        <div class="field" style="margin-bottom:6px">
          <label>품목</label>
          ${legacyDiscount > 0 ? `<p class="hint" id="legacy-discount-note" style="margin:0 0 6px">예전 통합 할인 ${money(legacyDiscount)}을 첫 품목의 할인으로 옮겼습니다. 품목별로 나눠 고친 뒤 저장해 주세요.</p>` : ''}
          <div class="menu-cols" aria-hidden="true"><span>품목명</span><span>단가</span><span>수량</span><span></span></div>
          <div id="menus-editor">${editorMenus.map(menuBlockHtml).join('')}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-action="menu-add" style="align-self:flex-start">${ic(I.plus)}품목 추가</button>
        </div>
      </div>

      <div class="order-extras" id="expense-extras-box" ${mode === 'total' ? 'hidden' : ''}>
        <label class="extra-row"><span>배송비</span><input type="number" name="deliveryFee" value="${e.deliveryFee || ''}" inputmode="numeric" min="0" step="1"></label>
        <div class="order-total"><span>합계</span><b class="num" id="expense-total">${money(total)}</b></div>
      </div>
      <button type="button" class="link-btn" id="expense-mode-toggle" data-action="expense-mode-toggle" style="margin:8px 0 2px">${mode === 'total' ? '품목으로 입력' : '품목 없이 총액만 입력'}</button>

      <div class="field" style="margin-top:10px">
        <label>영수증 사진</label>
        <div id="receipt-slot">${receiptSlotHtml(e.receipt)}</div>
        <div id="ocr-status" class="hint"></div>
      </div>
      <div class="field"><label for="exp-memo">용도 · 메모</label><input type="text" id="exp-memo" name="memo" value="${esc(visibleMemo(e.memo))}"></div>
      <div class="btn-row exp-save-row">
        <button type="submit" class="btn btn-primary">${existing ? '수정 저장' : '지출 추가'}</button>
        ${existing ? `<button type="button" class="btn btn-danger" data-action="delete-expense" data-id="${esc(existing.id)}">삭제</button>` : ''}
      </div>
    </form>`;
  openSheet(existing ? '지출 기록 수정' : '지출 기록 추가', html, {
    kind: 'expense', modal: true, expenseMode: mode,
    expenseId: existing ? existing.id : null,
    pendingReceipt: null, existingReceipt: e.receipt || null,
    preservedMemo: existing && visibleMemo(existing.memo) !== String(existing.memo || '').trim() ? existing.memo : '',
  });
  refreshExpenseTotals();
}

function openReceiptView(expenseId) {
  const e = store.expenses().find((x) => x.id === expenseId);
  if (!e || !e.receipt) return;
  const r = e.receipt;
  openSheet('영수증', `<div class="zoom-stage"><img id="zoom-img" class="zoom-img" alt="영수증"></div>
    <div class="zoom-bar"><span class="zoom-meta" id="zoom-meta">${r.width || '—'} × ${r.height || '—'}px · ${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : ''}</span></div>
    <p class="hint" id="receipt-load-note">불러오는 중…</p>`, { kind: 'receipt', expenseId });
  (async () => {
    let url = '';
    try {
      const blob = await idb.get(expenseId);
      if (blob) url = URL.createObjectURL(blob);
    } catch (err) {}
    if (!url && r.id && CONNECTED && api) {
      try {
        const got = await api.post('receipts.get', { expenseId });
        url = got.dataUrl;
      } catch (err) { toast('드라이브에서 영수증을 불러오지 못했습니다', true); }
    }
    const img = document.getElementById('zoom-img');
    const note = document.getElementById('receipt-load-note');
    if (img && url) { img.src = url; if (note) note.hidden = true; }
    else if (note) note.textContent = '영수증 이미지를 불러오지 못했습니다.';
  })();
}

/* ------------------------------------------------------------------ */
/* 영수증 OCR                                                         */
/* ------------------------------------------------------------------ */

async function onReceiptFile(file) {
  if (!file) return;
  const status = document.getElementById('ocr-status');
  try {
    if (status) status.textContent = '영수증 사진을 줄이는 중…';
    const pr = await prepareReceiptImage(file);
    const previewUrl = URL.createObjectURL(pr.blob);
    sheetCtx.pendingReceipt = {
      blob: pr.blob, dataUrl: pr.dataUrl, width: pr.width, height: pr.height,
      bytes: pr.bytes, capturedAt: new Date().toISOString(), previewUrl, uploaded: false,
    };
    const slot = document.getElementById('receipt-slot');
    if (slot) slot.innerHTML = receiptSlotHtml({ width: pr.width, height: pr.height, bytes: pr.bytes, previewUrl });
    const cfg = bootConfig();
    if (!cfg.geminiApiKey) {
      if (status) status.textContent = '사진은 첨부했습니다. Gemini 키를 설정하면 가게명·금액·날짜를 자동으로 읽습니다.';
      return;
    }
    if (status) status.textContent = 'Gemini로 영수증을 읽는 중…';
    const models = Array.from(new Set([cfg.geminiModel || 'gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.0-flash']));
    const res = await extractReceiptWithGemini({ apiKey: cfg.geminiApiKey, dataUrl: pr.dataUrl, models });
    sheetCtx.pendingReceipt.ocr = res;
    const form = sheetBody.querySelector('form[data-form="expense"]');
    let note = '';
    if (form) {
      if (res.vendor) form.elements.vendor.value = res.vendor;
      if (res.date) form.elements.date.value = res.date;
      const memo = form.elements.memo;
      if (res.itemsSummary && (!memo.value || memo.value.includes('용도 미입력'))) memo.value = res.itemsSummary;
      if ((res.items || []).length) {
        /* 인식된 품목·옵션·배송·할인을 편집 필드에만 채운다. 저장은 사용자가 확인한 뒤에만 한다. */
        sheetCtx.expenseMode = 'items';
        document.getElementById('expense-items-box').hidden = false;
        document.getElementById('expense-extras-box').hidden = false;
        const totalBox = document.getElementById('expense-total-box');
        if (totalBox) totalBox.hidden = true;
        document.getElementById('expense-mode-toggle').textContent = '품목 없이 총액만 입력';
        form.elements.total.readOnly = true;
        form.elements.deliveryFee.value = res.deliveryFee ? String(res.deliveryFee) : '';
        /* 품목별 할인: OCR이 품목마다 읽어 준 할인을 쓰고, 주문 전체 할인이 남으면 첫 품목 할인에 더한다. */
        const ocrMenus = res.items.map((m) => ({
          name: m.name || '', qty: m.qty ?? 1, unitPrice: m.unitPrice ?? '',
          discount: won(m.discount) > 0 ? m.discount : '',
          options: (m.options || []).map((o) => ({ name: o.name || '', qty: o.qty ?? 1, unitPrice: o.unitPrice ?? '' })),
        }));
        const alreadyDiscounted = ocrMenus.reduce((s, m) => s + won(m.discount), 0);
        const restDiscount = won(res.discount) - alreadyDiscounted;
        if (restDiscount > 0 && ocrMenus.length) {
          ocrMenus[0].discount = (Number(ocrMenus[0].discount) || 0) + restDiscount;
        }
        renderMenusEditor(ocrMenus);
        const computed = draftItemsTotal(readExpenseDraft(form));
        if (res.total && computed !== res.total) {
          note = ` 품목 합계 ${money(computed)}와 영수증 총액 ${money(res.total)}가 달라 확인이 필요합니다.`;
        }
      } else if (res.total) {
        const draft = readExpenseDraft(form);
        const hasTypedItems = draft.menus.some((m) => m.name || m.unitPrice);
        if (sheetCtx.expenseMode === 'total' || !hasTypedItems) {
          form.elements.total.value = String(res.total);
          if (sheetCtx.expenseMode !== 'total') setExpenseMode('total');
        } else {
          note = ` 영수증 총액 ${money(res.total)}는 기존 품목을 덮지 않았습니다.`;
        }
      }
      refreshExpenseTotals();
    }
    const itemNote = (res.items || []).length ? ` · 품목 ${res.items.length}개` : '';
    if (status) status.textContent = `영수증에서 읽음: ${res.vendor || '가게명 없음'} · ${res.total ? money(res.total) : '금액 없음'}${res.date ? ' · ' + res.date : ''}${itemNote}. 확인 후 저장해 주세요.${note}`;
    toast('영수증 내용을 입력칸에 채웠습니다. 확인 후 저장해 주세요');
  } catch (err) {
    if (status) status.textContent = err.message || '영수증을 읽지 못했습니다';
    toast(err.message || '영수증을 읽지 못했습니다', true);
  }
}

/* ------------------------------------------------------------------ */
/* 기기 저장 직후 백그라운드 영수증 업로드                              */
/* ------------------------------------------------------------------ */

function setFormBusy(form, on) {
  if (!form) return;
  form.dataset.busy = on ? '1' : '';
  form.querySelectorAll('button[type="submit"]').forEach((b) => { b.disabled = !!on; });
}

function attachReceiptLocalOnly(expenseId, pr) {
  const cur = store.expenses().find((x) => x.id === expenseId);
  if (!cur) return;
  store.attachReceipt(expenseId, {
    width: pr.width, height: pr.height, bytes: pr.bytes,
    capturedAt: pr.capturedAt, ocr: pr.ocr || null, uploaded: false, localOnly: true,
  });
}

/** 지출 저장 후 영수증 사진을 서버에 올린다. 실패해도 사진은 기기에 남는다. */
function persistReceiptInBackground(expenseId, pr) {
  if (!CONNECTED || !api) return;
  runInBackground(async () => {
    if (!CONNECTED || !api) return;
    const cur = store.expenses().find((x) => x.id === expenseId);
    if (!cur) return; /* 업로드 중 기록이 삭제됨 */
    const payload = serializeExpense(cur);
    try {
      await api.post('expenses.save', payload);
      noteServerSuccess();
    } catch (e) {
      enqueueOutbox('expenses.save', payload);
      attachReceiptLocalOnly(expenseId, pr);
      if (sheet.hidden && ui.tab === 'expense') render();
      return;
    }
    try {
      const up = await api.post('receipts.upload', { expenseId, dataUrl: pr.dataUrl });
      const still = store.expenses().find((x) => x.id === expenseId);
      if (!still) return;
      store.attachReceipt(expenseId, {
        id: up.fileId, width: pr.width, height: pr.height, bytes: pr.bytes,
        capturedAt: pr.capturedAt, ocr: pr.ocr || null, uploaded: true,
      });
      noteServerSuccess();
      if (sheet.hidden && ui.tab === 'expense') render();
    } catch (err) {
      attachReceiptLocalOnly(expenseId, pr);
      toast('영수증을 드라이브에 올리지 못했습니다: ' + (err.message || '오류'), true);
      if (sheet.hidden && ui.tab === 'expense') render();
    }
  });
}

/* ------------------------------------------------------------------ */
/* 이벤트                                                             */
/* ------------------------------------------------------------------ */

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const act = el.dataset.action;
  const id = el.dataset.id;
  const key = el.dataset.key;

  if (act === 'goto-tab') { goTab(el.dataset.tab); return; }
  if (act === 'show-active-members') {
    const list = store.members().filter((m) => m.status === 'active');
    openSheet(`활동 멤버 ${list.length}명`, `<div class="card">${list.length ? list.map((m) => `
      <div class="row"><span class="row-main"><span class="row-title">${esc(m.name)}</span></span>
      <span class="hint">${esc(m.role || '')}</span></div>`).join('') : '<div class="empty">활동 멤버가 없습니다.</div>'}</div>`);
    return;
  }
  if (act === 'goto-expense-pending') {
    const pending = pendingDetailExpenses().map((e) => e.date).sort();
    if (pending.length) ui.expensePeriod = pending[pending.length - 1].slice(0, 7);
    goTab('expense');
    if (pending.length) toast(`${Number(ui.expensePeriod.slice(5))}월 지출에서 미입력 항목을 확인해 주세요`);
    return;
  }
  if (act === 'month') {
    const scope = el.dataset.scope;
    const dir = Number(el.dataset.dir);
    const keyP = scope === 'home' ? 'homePeriod' : (scope === 'dues' ? 'duesPeriod' : 'expensePeriod');
    const p = ui[keyP]; const m = Number(p.slice(5)); const ny = Number(p.slice(0, 4));
    let nm = m + dir, y = ny;
    if (nm < 1) { nm = 12; y -= 1; }
    if (nm > 12) { nm = 1; y += 1; }
    ui[keyP] = `${y}-${String(nm).padStart(2, '0')}`;
    render();
    return;
  }
  if (act === 'open-expense' || act === 'edit-expense') { openExpenseSheet(id); return; }
  if (act === 'add-expense') { openExpenseSheet(null); return; }
  if (act === 'add-payment') { openPaymentSheet(null); return; }
  if (act === 'add-other-payment') { openPaymentSheet(null, 'other'); return; }
  if (act === 'add-irregular-payment') { openPaymentSheet(null, 'irregular'); return; }
  if (act === 'edit-payment') { openPaymentSheet(id); return; }
  if (act === 'add-member') { openMemberAddSheet(); return; }
  if (act === 'member-detail') { openMemberDetailSheet(id); return; }
  if (act === 'edit-dues') { openDuesChangeSheet(); return; }
  if (act === 'add-event') { openEventDetailSheet(null); return; }
  if (act === 'event-detail') { openEventDetailSheet(id); return; }
  if (act === 'add-event-payment') {
    const ev = store.eventById(el.dataset.event);
    openPaymentSheet(null, 'special', { eventId: el.dataset.event, memberId: el.dataset.member, amount: ev ? ev.amount : '' });
    return;
  }
  if (act === 'delete-event') {
    askConfirm('이 특별 행사를 삭제할까요? 납부 기록이 있으면 삭제되지 않습니다.', '삭제', () => {
      try {
        store.removeEvent(id);
      } catch (err) { toast(err.message || '삭제하지 못했습니다', true); return; }
      serverWriteInBackground('events.delete', { id });
      closeSheet();
      toast('특별 행사를 삭제했습니다');
      render();
    });
    return;
  }
  if (act === 'deactivate-member') {
    const m = store.memberById(id);
    if (!m) return;
    askConfirm(`${m.name} 님을 비활성화할까요? 명단에서 빠지고 다음 달부터 정기회비 대상에서 제외됩니다. 남은 납부 기록은 유지됩니다.`, '비활성화', () => {
      try {
        store.leaveMember(id);
      } catch (err) { toast(err.message || '비활성화하지 못했습니다', true); return; }
      serverWriteInBackground('members.leave', { id });
      closeSheet();
      toast(`${m.name} 님을 비활성화했습니다`);
      render();
    });
    return;
  }
  if (act === 'reactivate-member') {
    const m = store.memberById(id);
    if (!m) return;
    store.approveMember(id);
    serverWriteInBackground('members.approve', { id });
    closeSheet();
    toast(`${m.name} 님을 다시 활성화했습니다`);
    render();
    return;
  }
  if (act === 'view-receipt') { openReceiptView(id); return; }
  if (act === 'link-bank') { openUnmatchedLinkSheet(key); return; }
  if (act === 'receipt-clear') {
    sheetCtx.pendingReceipt = null;
    const slot = document.getElementById('receipt-slot');
    if (slot) slot.innerHTML = receiptSlotHtml(sheetCtx.existingReceipt || null);
    const st = document.getElementById('ocr-status'); if (st) st.textContent = '';
    return;
  }
  if (act === 'exp-cat') {
    const form = sheetBody.querySelector('form[data-form="expense"]');
    if (form) {
      form.elements.category.value = el.dataset.cat;
      form.querySelectorAll('.cat-chip').forEach((chip) => {
        const on = chip.dataset.cat === el.dataset.cat;
        chip.classList.toggle('on', on);
        chip.setAttribute('aria-pressed', String(on));
      });
    }
    return;
  }
  if (act === 'expense-mode-toggle') {
    setExpenseMode(sheetCtx.expenseMode === 'total' ? 'items' : 'total');
    return;
  }
  if (act === 'menu-add' || act === 'menu-remove' || act === 'option-add' || act === 'option-remove') {
    const form = sheetBody.querySelector('form[data-form="expense"]');
    if (!form) return;
    const draft = readExpenseDraft(form);
    const mi = Number(el.dataset.menu);
    if (act === 'menu-add') draft.menus.push({ name: '', qty: 1, unitPrice: '', discount: '', options: [] });
    if (act === 'menu-remove') draft.menus.splice(mi, 1);
    if (act === 'option-add' && draft.menus[mi]) draft.menus[mi].options.push({ name: '', qty: 1, unitPrice: '' });
    if (act === 'option-remove' && draft.menus[mi]) draft.menus[mi].options.splice(Number(el.dataset.opt), 1);
    renderMenusEditor(draft.menus);
    return;
  }
  if (act === 'close-sheet') { closeSheet(); return; }
  if (act === 'confirm-ok') {
    const fn = sheetCtx.onOk; closeSheet();
    if (typeof fn === 'function') await fn();
    return;
  }
  if (act === 'delete-expense') {
    const exp = store.expenses().find((x) => x.id === id);
    if (!exp) return;
    askConfirm(`'${exp.vendor}' ${money(store.expenseTotal(exp))} 지출을 삭제할까요?`, '삭제', () => {
      /* 기기에서 먼저 삭제하고 화면을 바로 갱신한다. 서버 삭제는 뒤에서 진행한다. */
      store.removeExpense(id);
      idb.del(id).catch(() => {});
      serverWriteInBackground('expenses.delete', { id });
      toast('지출을 삭제했습니다');
      render();
    });
    return;
  }
  if (act === 'delete-payment') {
    const p = store.payments().find((x) => x.id === id);
    if (!p) return;
    askConfirm(`${fmtDate(p.paidAt)} ${money(p.amount)} 입금을 삭제할까요?`, '삭제', () => {
      store.removePayment(id);
      serverWriteInBackground('payments.delete', { id });
      toast('입금을 삭제했습니다');
      render();
    });
    return;
  }
  if (act === 'ignore-bank') {
    closeSheet();
    store.ignoreBankAlert(key);
    serverWriteInBackground('bankAlerts.save', store.bankAlerts().find((a) => a.key === key));
    toast('미확인 입금을 무시 처리했습니다');
    render();
    return;
  }
  if (act === 'set-scale') { applyScale(el.dataset.scale); render(); return; }
  if (act === 'set-theme') { applyTheme(el.dataset.theme); render(); return; }
  if (act === 'sync-now') {
    try { saveConnectionFromForm(); } catch (err) { toast(err.message || '설정을 저장하지 못했습니다', true); return; }
    if (!CONNECTED || !api) { toast('Apps Script 주소와 총무 토큰을 넣어 주세요', true); return; }
    if (syncBusy) { toast('이미 동기화 중입니다'); return; }
    await refreshFromServer();
    return;
  }
  if (act === 'member-history') { openMemberHistorySheet(el.dataset.id); return; }
  if (act === 'test-connection') {
    try { saveConnectionFromForm(); } catch (err) { toast(err.message || '설정을 저장하지 못했습니다', true); return; }
    if (!CONNECTED || !api) { toast('Apps Script 주소와 총무 토큰을 넣어 주세요', true); return; }
    try { const me = await api.post('me', {}); toast(`연결 성공 · ${me.name || me.email || '총무'}`); }
    catch (err) { toast(err.tokenRejected ? '총무 토큰이 맞지 않습니다' : (err.message || '연결하지 못했습니다'), true); }
    return;
  }
  if (act === 'clear-connection') {
    askConfirm('이 기기에 저장된 Apps Script 주소·총무 토큰·Gemini 키를 지울까요?', '지우기', () => {
      clearConfig(); location.reload();
    });
    return;
  }
  if (act === 'flush-outbox') {
    if (!CONNECTED) { toast('연결 설정이 없습니다', true); return; }
    await waitForBackground();
    const n = await flushOutbox();
    toast(n ? `대기 쓰기 ${n}건을 보냈습니다` : '보낼 대기 쓰기가 없습니다');
    updateSyncStatus();
    if (n) await refreshFromServer({ quiet: true });
    return;
  }
  if (act === 'bank-clear') {
    ui.bankText = ''; ui.bankPreview = null; ui.bankPreviewError = '';
    const ta = document.getElementById('bank-alert-text'); if (ta) ta.value = '';
    const box = document.getElementById('bank-preview'); if (box) box.innerHTML = '';
    return;
  }
  if (act === 'bank-apply-manual') {
    updateBankPreview();
    if (!ui.bankPreview) { toast(ui.bankPreviewError || '8719 알림을 읽지 못했습니다', true); return; }
    const res = await processBankAlertInput(ui.bankText);
    if (res && res.status !== 'ignored') {
      ui.bankText = ''; ui.bankPreview = null; ui.bankPreviewError = '';
      const ta = document.getElementById('bank-alert-text'); if (ta) ta.value = '';
      const box = document.getElementById('bank-preview'); if (box) box.innerHTML = '';
    }
    return;
  }
  if (act === 'native-notification-settings') {
    const b = nativeBridge();
    if (b && typeof b.openNotificationSettings === 'function') b.openNotificationSettings();
    else toast('안드로이드 앱에서 알림 접근 설정을 열 수 있습니다');
    return;
  }
  if (act === 'native-battery') {
    const b = nativeBridge();
    if (b && typeof b.requestBatteryOptimization === 'function') b.requestBatteryOptimization();
    return;
  }
  if (act === 'export-json') {
    const text = backupJsonText(store.snapshot(), store.compute());
    downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), `bluepocket-backup-${stampNow()}.json`);
    toast('JSON 백업을 내려받았습니다');
    return;
  }
  if (act === 'export-csv') {
    const bytes = buildCsvZip(store.snapshot());
    downloadBlob(new Blob([bytes], { type: 'application/zip' }), `bluepocket-csv-${stampNow()}.zip`);
    toast('CSV ZIP 백업을 내려받았습니다');
    return;
  }
  if (act === 'export-xlsx') {
    const bytes = buildOriginalWorkbook({
      members: store.members(), payments: store.payments(), expenses: store.expenses(),
      meta: store.state.meta, computed: store.compute(), events: store.events(), settings: store.state.settings,
    });
    downloadBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `bluepocket-ledger-${stampNow()}.xlsx`);
    toast('XLSX 백업을 내려받았습니다');
    return;
  }
  if (act === 'enable-legacy-mode') {
    askConfirm('기존 Google 로그인·멤버 승인·악보함·공지/알림 메뉴를 다시 켤까요? 총무 전용 화면은 설정에서 다시 돌아올 수 있습니다.', '켜기', () => {
      store.settings.set({ treasurerOnly: false, showHiddenMenus: true });
      location.href = location.pathname;
    });
    return;
  }
  if (act === 'enable-treasurer-only') {
    store.settings.set({ treasurerOnly: true, showHiddenMenus: false });
    location.href = location.pathname;
    return;
  }
});

document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'bank-alert-text') updateBankPreview();
  if (e.target && e.target.closest && e.target.closest('form[data-form="expense"]')) refreshExpenseTotals();
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el && el.matches('select[name="exemptType"]')) {
    const form = el.closest('form');
    const wrap = form && form.querySelector('#mem-exempt-months');
    const toField = form && form.querySelector('#mem-exempt-to-field');
    const v = el.value;
    if (wrap) wrap.hidden = !(v === 'from' || v === 'range');
    if (toField) toField.hidden = v !== 'range';
    return;
  }
  if (el && el.matches('select[name="payKind"]')) {
    const form = el.closest('form');
    const evField = form && form.querySelector('#pay-event-field');
    if (evField) evField.hidden = el.value !== 'special';
    return;
  }
  if (el && el.matches('[data-receipt-input]')) {
    const file = el.files && el.files[0];
    if (file) await onReceiptFile(file);
    return;
  }
  if (el && el.matches('[data-backup-input]')) {
    const file = el.files && el.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const obj = parseBackupJson(text);
      const st = obj.state;
      askConfirm(`백업을 복원할까요? 멤버 ${st.members.length}명 · 입금 ${st.payments.length}건 · 지출 ${st.expenses.length}건${CONNECTED ? '을 이 기기와 구글 시트에 반영합니다.' : '을 이 기기에 반영합니다.'}`, '복원', () => {
        store.replaceState(st);
        ensureTreasurerSession();
        if (CONNECTED) {
          serverWriteInBackground('backup.restore', store.snapshot());
          toast('기기에 복원했고 구글 시트에 반영 중입니다');
        } else {
          toast('이 기기에 백업을 복원했습니다');
        }
        render();
      });
    } catch (err) { toast(err.message || '백업을 읽지 못했습니다', true); }
    el.value = '';
    return;
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  if (form.dataset.busy === '1') return; /* 저장 버튼 중복 클릭 잠금 */
  const kind = form.dataset.form;
  setFormBusy(form, true);
  const fd = new FormData(form);
  try {
    if (kind === 'settings-connection') {
      saveConnectionFromForm();
      toast('설정을 저장했습니다.');
      render();
      return;
    }
    if (kind === 'settings-ocr') {
      saveOcrFromForm();
      toast('OCR 설정을 저장했습니다.');
      render();
      return;
    }
    if (kind === 'native-url') {
      const bridge = nativeBridge();
      const url = String(fd.get('remoteUrl') || '').trim();
      if (!bridge || typeof bridge.setRemoteUrl !== 'function') throw new Error('안드로이드 앱에서만 설정할 수 있습니다');
      bridge.setRemoteUrl(url);
      setFormBusy(form, false);
      toast(url ? '온라인 주소를 저장했습니다. 다시 엽니다' : '내장 화면으로 되돌립니다. 다시 엽니다');
      return;
    }
    if (kind === 'payment') {
      const paidAt = String(fd.get('paidAt') || '');
      const amount = Number(fd.get('amount')) || 0;
      const memo = String(fd.get('memo') || '').trim() || sheetCtx.preservedMemo || '';
      const payKindSel = String(fd.get('payKind') || 'regular');
      const payKind = payKindSel === 'regular' ? 'regular' : (payKindSel === 'special' ? 'special' : 'other');
      let memberId = String(fd.get('memberId') || '');
      const eventId = String(fd.get('eventId') || '');
      if (payKindSel === 'other') memberId = store.ensureOtherIncomeMember().id;
      if (!memberId) throw new Error('멤버를 선택하세요');
      if (payKind === 'special' && !eventId) throw new Error('특별 행사를 선택하세요');
      const existing = form.dataset.id ? store.payments().find((p) => p.id === form.dataset.id) : null;
      const allocations = payKind !== 'regular' ? []
        : (existing && existing.kind === 'regular' && existing.amount === amount && existing.paidAt === paidAt
          ? existing.allocations
          : store.previewAllocation(memberId, amount, paidAt));
      const payload = { memberId, kind: payKind, eventId: payKind === 'special' ? eventId : '', paidAt, amount, allocations, memo };
      const saved = existing ? store.updatePayment(existing.id, payload) : store.addPayment(payload);
      /* 기기 저장이 끝났으니 모달을 바로 닫고 화면을 갱신한다. 서버 반영은 뒤에서 한다. */
      closeSheet();
      serverWriteInBackground('payments.save', saved);
      toast(existing ? '입금 기록을 수정했습니다' : '입금을 추가했습니다');
      render();
      return;
    }
    if (kind === 'expense') {
      const draft = readExpenseDraft(form);
      const { date, vendor } = draft;
      const memo = draft.memo || sheetCtx.preservedMemo || '';
      if (!draft.category) throw new Error('지출 구분을 골라 주세요');
      if (!vendor) throw new Error('사용처를 입력하세요');
      const existing = form.dataset.id ? store.expenses().find((x) => x.id === form.dataset.id) : null;
      const pendingReceipt = sheetCtx.pendingReceipt && sheetCtx.pendingReceipt.blob ? sheetCtx.pendingReceipt : null;
      let menus = [];
      let deliveryFee = 0;
      let totalOnly = 0;
      if (sheetCtx.expenseMode === 'total') {
        totalOnly = won(draft.totalInput);
        if (!(totalOnly > 0)) throw new Error('총액을 입력하세요');
      } else {
        menus = draft.menus
          .filter((m) => m.name || m.unitPrice || m.discount || m.options.some((o) => o.name || o.unitPrice))
          .map((m) => {
            if (!m.name) throw new Error('품목 이름을 입력하세요');
            if (!(m.qty > 0)) throw new Error(`'${m.name}' 수량을 1 이상으로 입력하세요`);
            if (m.unitPrice < 0) throw new Error(`'${m.name}' 단가는 0원 이상이어야 합니다`);
            if (!(m.discount >= 0)) throw new Error(`'${m.name}' 할인 금액은 0원 이상이어야 합니다`);
            const options = m.options
              .filter((o) => o.name || o.unitPrice)
              .map((o) => {
                if (!o.name) throw new Error(`'${m.name}' 옵션 이름을 입력하세요`);
                if (!(o.qty > 0)) throw new Error(`'${o.name}' 옵션 수량을 1 이상으로 입력하세요`);
                if (o.unitPrice < 0) throw new Error(`'${o.name}' 옵션 단가는 0원 이상이어야 합니다`);
                return o;
              });
            const sub = won(m.unitPrice) * (Number(m.qty) || 0)
              + options.reduce((s, o) => s + won(o.unitPrice) * (Number(o.qty) || 0), 0);
            if (won(m.discount) > sub) throw new Error(`'${m.name}' 할인은 품목 금액(${fmtWon(sub)}원) 이하로 입력하세요`);
            return Object.assign({}, m, { discount: won(m.discount), options });
          });
        if (!menus.length) throw new Error('품목을 1개 이상 입력하거나 총액만으로 입력하세요');
        deliveryFee = won(draft.deliveryFee);
        if (deliveryFee < 0) throw new Error('배송비는 0원 이상이어야 합니다');
        if (!(draftItemsTotal({ menus, deliveryFee }) > 0)) throw new Error('합계가 0원 이하입니다. 금액을 확인하세요');
      }
      const hasReceipt = !!pendingReceipt || !!(existing && existing.receipt);
      const hasUse = !!(visibleMemo(memo) && !memo.includes('용도 미입력'));
      const needsDetails = existing && existing.needsDetails ? !(hasReceipt || hasUse) : false;
      const payload = {
        date, vendor, memo, category: draft.category,
        menus, deliveryFee, discount: 0, discountApplied: false, totalOnly,
        receipt: existing ? existing.receipt : null,
        source: existing ? (existing.source || 'manual') : 'manual',
        needsDetails,
      };
      const saved = existing ? store.updateExpense(existing.id, payload) : store.addExpense(payload);
      if (pendingReceipt) {
        if (CONNECTED && api) {
          store.attachReceipt(saved.id, {
            width: pendingReceipt.width, height: pendingReceipt.height, bytes: pendingReceipt.bytes,
            capturedAt: pendingReceipt.capturedAt, ocr: pendingReceipt.ocr || null, uploaded: false, pending: true,
          });
        } else {
          attachReceiptLocalOnly(saved.id, pendingReceipt);
        }
        idb.put(saved.id, pendingReceipt.blob).catch(() => toast('영수증 사진을 기기에 저장하지 못했습니다', true));
      }
      /* 기기 저장이 끝났으니 모달을 바로 닫고 화면을 갱신한다. 서버 반영은 백그라운드에서 한다. */
      closeSheet();
      render();
      toast(existing ? '지출을 수정했습니다' : '지출을 추가했습니다');
      if (pendingReceipt) persistReceiptInBackground(saved.id, pendingReceipt);
      else serverWriteInBackground('expenses.save', serializeExpense(store.expenses().find((x) => x.id === saved.id) || saved));
      return;
    }
    if (kind === 'member-add') {
      const name = String(fd.get('name') || '').trim();
      const joined = String(fd.get('joined') || '').trim();
      const note = String(fd.get('note') || '').trim();
      const added = store.addMember({ name, joined, role: '멤버', note });
      closeSheet();
      toast('회원을 추가했습니다');
      render();
      /* 서버가 새 ID를 발급하므로 반영 뒤 조용히 다시 읽어 맞춘다. */
      serverWriteInBackground('members.save', {
        name: added.name, joined: added.joined, role: added.role || '멤버', note: added.note || '',
        exemptRegular: false, exemptFrom: null, exemptTo: null,
      }, { after: () => { setTimeout(() => { if (CONNECTED) refreshFromServer({ quiet: true }); }, 60); } });
      return;
    }
    if (kind === 'member-edit') {
      const id = form.dataset.id;
      const cur = store.memberById(id);
      if (!cur) throw new Error('멤버를 찾을 수 없습니다');
      const name = String(fd.get('name') || '').trim();
      const joined = String(fd.get('joined') || '').trim();
      const etype = String(fd.get('exemptType') || 'none');
      const efrom = String(fd.get('exemptFrom') || '').slice(0, 7);
      const eto = String(fd.get('exemptTo') || '').slice(0, 7);
      if ((etype === 'from' || etype === 'range') && !/^\d{4}-\d{2}$/.test(efrom)) throw new Error('면제 시작월을 선택하세요');
      if (etype === 'range' && !/^\d{4}-\d{2}$/.test(eto)) throw new Error('면제 종료월을 선택하세요');
      if (etype === 'range' && eto < efrom) throw new Error('면제 종료월은 시작월보다 앞설 수 없습니다');
      store.updateMember(id, { name, joined });
      store.setMemberExemption(id, { type: etype, from: efrom, to: eto });
      const updated = store.memberById(id);
      const payload = memberServerPayload(updated);
      /* 구버전 백엔드는 면제 기간 문자열을 저장하지 못하므로, 면제 정보가 걸린 저장은 새 액션으로 보내
         새 백엔드 배포 뒤(outbox 재전송)에 시트에 반영되게 한다. */
      const needsV2 = serverIsLegacy() && (!!cur.exemptFrom || !!updated.exemptFrom || !!cur.treasurer);
      closeSheet();
      toast('회원 정보를 저장했습니다');
      render();
      serverWriteInBackground(needsV2 ? 'members.v2.save' : 'members.save', payload);
      return;
    }
    if (kind === 'dues-change') {
      const amount = Number(fd.get('amount')) || 0;
      const from = String(fd.get('from') || '').slice(0, 7);
      store.changeDues({ amount, from });
      closeSheet();
      toast(`${from}부터 ${fmtWon(amount)}원으로 변경했습니다`);
      render();
      serverWriteInBackground('dues.save', {
        duesHistory: store.state.settings.duesHistory,
        duesChangeLog: store.state.settings.duesChangeLog,
      });
      return;
    }
    if (kind === 'event') {
      const payload = {
        name: String(fd.get('name') || '').trim(),
        date: String(fd.get('date') || ''),
        amount: Number(fd.get('amount')) || 0,
        attendees: Array.from(form.querySelectorAll('input[name="attendee"]:checked')).map((x) => x.value),
        memo: String(fd.get('memo') || '').trim(),
      };
      const savedEv = form.dataset.id ? store.updateEvent(form.dataset.id, payload) : store.addEvent(payload);
      closeSheet();
      toast(form.dataset.id ? '특별 행사를 수정했습니다' : '특별 행사를 추가했습니다');
      render();
      serverWriteInBackground('events.save', savedEv);
      return;
    }
    if (kind === 'link-bank') {
      const memberId = String(fd.get('memberId') || '');
      if (!memberId) throw new Error('멤버를 선택하세요');
      const key = form.dataset.key;
      const res = store.linkBankAlert(key, memberId);
      closeSheet();
      serverWriteInBackground('payments.save', res.payment);
      serverWriteInBackground('bankAlerts.save', res.alert);
      const m = store.memberById(memberId);
      toast(`${m ? m.name : '멤버'} 님 입금 ${money(res.alert.amount)}으로 연결했습니다`);
      render();
      return;
    }
  } catch (err) {
    setFormBusy(form, false);
    toast(err.message || '저장하지 못했습니다', true);
  }
});

document.getElementById('sheet-close').addEventListener('click', closeSheet);
backdrop.addEventListener('click', closeSheet);
document.getElementById('btn-theme').addEventListener('click', () => {
  const cur = store.settings.get().theme;
  applyTheme(cur === 'light' ? 'dark' : 'light');
  render();
});
document.querySelectorAll('[data-scale-step]').forEach((btn) => {
  btn.addEventListener('click', () => stepScale(Number(btn.dataset.scaleStep)));
});
const switchRole = document.getElementById('btn-switch-role');
if (switchRole) switchRole.hidden = true;

let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (store.settings.get().scale !== 'auto') return;
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  applyScale('auto');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    checkNativeStatus();
    if (ui.tab === 'settings') render();
    drainNativeQueue();
    updateSyncStatus();
  }
});
window.addEventListener('online', () => {
  if (!CONNECTED) return;
  if (readOutbox().length && !outboxRetryTimer) scheduleOutboxRetry();
});

/* ------------------------------------------------------------------ */
/* 탭바 · 부트                                                         */
/* ------------------------------------------------------------------ */

function setupTabbar() {
  if (!tabbar) return;
  tabbar.classList.add('tabbar-5');
  tabbar.innerHTML = `
    <button type="button" class="tab" data-tab="home">${ic(I.home)}<span>홈</span></button>
    <button type="button" class="tab" data-tab="members">${ic(I.users)}<span>회원명단</span></button>
    <button type="button" class="tab" data-tab="dues">${ic(I.wallet)}<span>회비</span></button>
    <button type="button" class="tab" data-tab="expense">${ic(I.receipt)}<span>지출</span></button>
    <button type="button" class="tab" data-tab="settings">${ic(I.gear)}<span>설정</span></button>`;
  tabbar.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => goTab(t.dataset.tab)));
}

async function boot() {
  const s = store.settings.get();
  applyTheme(s.theme);
  applyScale(s.scale);
  updateViewportVars();
  setupTabbar();
  ensureTreasurerSession();
  gate.hidden = true;
  blocked.hidden = true;
  app.hidden = false;
  checkNativeStatus();
  render();

  if (CONNECTED) {
    await refreshFromServer({ quiet: true });
  }
  setTimeout(() => {
    const bootEl = document.getElementById('boot');
    if (bootEl) {
      bootEl.classList.add('out');
      setTimeout(() => { bootEl.hidden = true; }, 320);
    }
  }, 180);
  setTimeout(drainNativeQueue, 500);
}

boot();

/* 테스트·점검용 훅 */
window.__bp = {
  store, ui,
  refreshFromServer,
  processBankAlertInput,
  parseBankAlert,
  applyParsedAlert,
  serializeExpense,
  readOutbox,
  serverWriteInBackground,
  waitForBackground,
  updateSyncStatus,
  updateViewportVars,
  bgState,
  openSheet,
  closeSheet,
  render,
  openMemberDetailSheet,
  openMemberAddSheet,
  openDuesChangeSheet,
  openEventDetailSheet,
  openPaymentSheet,
  serverIsLegacy,
  async linkBankAlertForTest(key, memberId) {
    const res = store.linkBankAlert(key, memberId);
    serverWriteInBackground('payments.save', res.payment);
    serverWriteInBackground('bankAlerts.save', res.alert);
    render();
    return res;
  },
  get connected() { return CONNECTED; },
  get config() { return bootConfig(); },
};
