/**
 * 블루포켓 v0.4.1 — 총무 1인 전용 화면.
 *
 * - 로그인 없이 바로 총무 대시보드로 들어간다(설정에서 기존 로그인·전체 메뉴 모드로 전환 가능).
 * - 악보함·멤버 승인·공지/알림 탭은 기본 숨김. 하단 메뉴는 홈·회비·지출·설정 4개.
 * - 연결 설정(localStorage)에 Apps Script 주소와 총무 토큰을 넣으면 구글 시트와 양방향 동기화한다.
 * - 입출금통장(8719) 알림은 네이티브 브리지 또는 수동 붙여넣기로 받아 회비/지출에 자동 반영한다.
 * - 영수증 사진은 Gemini API로 읽고, Apps Script를 통해 비공개 드라이브 폴더에 올린다.
 */

import {
  createStore, fmtWon, fmtDate, won, kstPeriod, kstDateStr, monthLabel,
} from './store.js';
import { bootConfig, isConnected, setConfig, clearConfig, ApiClient } from './api.js';
import { mapServerState } from './sync.js';
import { parseBankAlert, matchMember, describeBankAlert } from './bank-alert.js';
import { extractReceiptWithGemini } from './receipt-ocr.js';
import { backupJsonText, parseBackupJson, buildCsvZip } from './treasurer-backup.js';

const store = createStore();
const CONN = bootConfig();
const CONNECTED = isConnected(CONN);
const api = CONNECTED ? new ApiClient(CONN, null, {}) : null;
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

const TABS = ['home', 'dues', 'expense', 'settings'];
const Y = store.year();
const TODAY = kstPeriod();
const NOW_PERIOD = TODAY.slice(0, 4) === String(Y) ? TODAY : `${Y}-12`;

const ui = {
  tab: 'home',
  homePeriod: NOW_PERIOD,
  duesPeriod: NOW_PERIOD,
  expensePeriod: NOW_PERIOD,
  bankText: '',
  bankPreview: null,
  bankPreviewError: '',
  sync: { status: CONNECTED ? 'connecting' : 'local', lastSync: '', error: '' },
  native: { available: false, notificationAccess: false, batteryOptimizationIgnored: false, pendingCount: 0, remoteUrl: '', checked: false },
};

let sheetCtx = {};
let syncBusy = false;
let nativeChecked = false;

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
  return {
    id: e.id, date: e.date, vendor: e.vendor, memo: e.memo,
    menus: (e.menus || []).map((m) => ({
      name: m.name, qty: m.qty, unitPrice: m.unitPrice,
      options: (m.options || []).map((o) => ({ name: o.name, qty: o.qty, unitPrice: o.unitPrice })),
    })),
    deliveryFee: e.deliveryFee || 0, discount: e.discount || 0,
    source: e.source || 'manual', needsDetails: !!e.needsDetails,
  };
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
function enqueueOutbox(action, payload) {
  const list = readOutbox();
  const key = `${action}:${payload && (payload.id || payload.key || '')}`;
  if (key !== `${action}:` && list.some((x) => `${x.action}:${x.payload && (x.payload.id || x.payload.key || '')}` === key)) return;
  list.push({ action, payload: JSON.parse(JSON.stringify(payload || {})), at: new Date().toISOString() });
  writeOutbox(list);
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
  if (!quiet) render();
  try {
    await flushOutbox();
    const data = await api.post('state', {});
    const next = mapServerState(data, store.state);
    store.replaceState(next);
    ensureTreasurerSession();
    ui.sync.status = 'connected';
    ui.sync.error = '';
    ui.sync.lastSync = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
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
  if (res.payment) await serverWrite('payments.save', res.payment);
  if (res.expense) await serverWrite('expenses.save', serializeExpense(res.expense));
  await serverWrite('bankAlerts.save', res.alert);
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

function renderBanners() {
  const bits = [];
  if (!CONNECTED) {
    bits.push(`<div class="callout warn status-banner">${ic(I.info)}<div><b>구글 시트 연결 전</b> · 샘플 데이터로 보이고 있습니다. 설정에서 Apps Script 주소와 총무 토큰을 넣어 주세요.</div></div>`);
  } else if (ui.sync.status === 'error') {
    bits.push(`<div class="callout danger status-banner">${ic(I.alert)}<div><b>시트 연결 오류</b> · ${esc(ui.sync.error)} 기기 캐시로 계속 볼 수 있습니다.</div></div>`);
  } else if (ui.sync.status === 'connected') {
    bits.push(`<div class="sync-line">${ic(I.check)}<span>구글 시트 연결됨${ui.sync.lastSync ? ' · ' + esc(ui.sync.lastSync) : ''}</span></div>`);
  }
  if (ui.native.available && !ui.native.notificationAccess) {
    bits.push(`<div class="callout warn status-banner">${ic(I.bell)}<div><b>8719 알림 자동 반영을 켜 주세요</b> · 알림 접근 권한이 필요합니다. <button type="button" class="link-btn" data-action="native-notification-settings">알림 접근 설정</button></div></div>`);
  }
  return bits.join('');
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
    home: renderHome, dues: renderDues, expense: renderExpense, settings: renderSettings,
  }[ui.tab] || renderHome;
  view.innerHTML = fn();
  renderActionBar();
  hydrateReceipts();
  checkNativeStatus();
}

function renderActionBar() {
  let html = '';
  if (ui.tab === 'dues') {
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
      sub: p.memo || (p.kind === 'other' ? '기타수입' : '회비 입금'), amount: p.amount, positive: true,
      editable: p.kind !== 'other',
    })),
    ...store.expenses().map((e) => ({
      kind: 'expense', date: e.date, id: e.id,
      title: e.vendor || '지출', sub: e.memo || '지출', amount: store.expenseTotal(e), positive: false,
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
        <div class="stat"><div class="stat-label">이번 달 수입</div><div class="stat-value pos num">${money(monthInfo.income)}</div></div>
        <div class="stat"><div class="stat-label">이번 달 지출</div><div class="stat-value neg num">${money(monthInfo.expense)}</div></div>
        <div class="stat"><div class="stat-label">활동 멤버</div><div class="stat-value num">${activeMembers.length}명</div></div>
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
      <div class="section-head"><h2>최근 입출금</h2><button type="button" class="link-btn" data-action="goto-tab" data-tab="expense">지출 전체</button></div>
      <div class="card">
        ${recent.length ? recent.map((r) => {
          const inner = `<span class="row-main">
              <span class="row-title">${esc(r.title)}</span>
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
  const payments = store.payments()
    .filter((p) => String(p.paidAt).slice(0, 7) === period)
    .sort((a, b) => (String(b.paidAt) + b.id).localeCompare(String(a.paidAt) + a.id));

  return `
    ${renderBanners()}
    ${monthNav('dues')}
    <section class="section">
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
        <div class="progress"><i style="width:${sum.target ? Math.min(100, Math.round((sum.paid / sum.target) * 100)) : 0}%"></i></div>
        <div class="dues-list">
          ${sum.rows.map((r) => `<div class="dues-member">
            <span class="dm-name">${esc(r.member.name)} <small>${esc(r.member.role || '')}</small></span>
            ${statusBadge(r.status)}
            <span class="dm-amt num">${r.allocated ? fmtWon(r.allocated) : ''}</span>
          </div>`).join('') || '<div class="empty">이 달 대상 멤버가 없습니다.</div>'}
        </div>
      </div>
    </section>

    ${renderUnmatchedCard()}

    <section class="section">
      <div class="section-head"><h2>이 달 입금 기록</h2><span class="hint">${payments.length}건</span></div>
      <div class="card">
        ${payments.length ? payments.map((p) => {
          const m = store.memberById(p.memberId);
          const kindBadge = p.kind === 'special' ? '특별' : (p.kind === 'other' ? '기타수입' : '정기');
          return `<div class="row">
            <span class="row-main">
              <span class="row-title">${esc(m ? m.name : p.memberId)} <span class="badge badge-muted">${kindBadge}</span></span>
              <span class="row-sub"><span>${fmtDate(p.paidAt)}</span>${p.memo ? `<span>${esc(p.memo)}</span>` : ''}</span>
            </span>
            <span class="row-amount pos num">+${fmtWon(p.amount)}</span>
            <span class="member-actions">
              ${p.kind === 'other' ? '' : `<button type="button" class="icon-btn icon-btn-sm" data-action="edit-payment" data-id="${esc(p.id)}" aria-label="수정">${ic(I.edit)}</button>`}
            </span>
          </div>`;
        }).join('') : '<div class="empty">이 달 입금 기록이 없습니다.</div>'}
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
  const extras = `${e.deliveryFee ? `<div class="item"><span class="item-name">배달비</span><span></span><span class="item-sum num">${fmtWon(e.deliveryFee)}</span></div>` : ''}
    ${e.discount ? `<div class="item"><span class="item-name">할인</span><span></span><span class="item-sum num neg">−${fmtWon(e.discount)}</span></div>` : ''}`;

  const receipt = e.receipt
    ? `<button type="button" class="receipt-line" data-action="view-receipt" data-id="${esc(e.id)}">
         <img class="receipt-thumb" data-receipt-id="${esc(e.id)}" alt="영수증" src="data:image/svg+xml;charset=utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E">
         <span>${e.receipt.uploaded === false ? '기기에만 저장됨' : '영수증 보기'}</span>
       </button>`
    : `<span class="hint">영수증 없음</span>`;

  return `<div class="card exp-card" id="exp-${esc(e.id)}">
    <div class="exp-head">
      <div style="flex:1;min-width:0">
        <div class="exp-vendor">${esc(e.vendor)} ${e.needsDetails ? '<span class="badge badge-warn">영수증/용도 미입력</span>' : ''}</div>
        <div class="exp-meta">${e.memo ? `<span>${esc(e.memo)}</span>` : '<span>메모 없음</span>'}</div>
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

function renderSettings() {
  const cfg = CONN;
  const s = store.settings.get();
  const n = ui.native;
  const unmatched = unmatchedAlerts().length;
  const modelOpts = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  const currentModel = cfg.geminiModel || 'gemini-2.5-flash';
  const modelList = Array.from(new Set([...modelOpts, currentModel]));

  return `
    ${renderBanners()}
    <section class="section">
      <div class="section-head"><h2>시트 연결 · OCR 키</h2><span class="hint">이 기기에만 저장</span></div>
      <div class="card">
        <div class="kv"><dt>연결 상태</dt><dd>${CONNECTED ? (ui.sync.status === 'connected' ? '구글 시트 연결됨' : ui.sync.status === 'connecting' ? '연결 중…' : '오류 · 캐시 사용') : '연결 전 (샘플/로컬)'}</dd></div>
        <form data-form="settings-connection">
          <div class="field">
            <label>Apps Script 웹 앱 주소 (/exec)</label>
            <input type="url" name="appsScriptUrl" value="${esc(cfg.appsScriptUrl || '')}" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off">
          </div>
          <div class="field">
            <label>총무 전용 토큰</label>
            <input type="password" name="treasurerToken" value="${esc(cfg.treasurerToken || '')}" placeholder="Apps Script 설정 시트의 TREASURER_TOKEN" autocomplete="off">
            <span class="hint">주소와 토큰은 공개 GitHub 저장소에 올리지 않고 이 브라우저에만 저장합니다.</span>
          </div>
          <div class="field">
            <label>Gemini API 키 (영수증 OCR)</label>
            <input type="password" name="geminiApiKey" value="${esc(cfg.geminiApiKey || '')}" placeholder="AIza…" autocomplete="off">
            <span class="hint">영수증 사진을 읽을 때만 브라우저에서 Google로 직접 보냅니다.</span>
          </div>
          <div class="field">
            <label>영수증 OCR 모델</label>
            <select name="geminiModel">
              ${modelList.map((m) => `<option value="${esc(m)}" ${m === currentModel ? 'selected' : ''}>${esc(m)}</option>`).join('')}
            </select>
          </div>
          <div class="btn-row">
            <button type="submit" class="btn btn-primary btn-sm">${ic(I.check)}설정 저장</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="test-connection">${ic(I.link)}연결 확인</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="sync-now">${ic(I.refresh)}지금 동기화</button>
          </div>
        </form>
        <div class="btn-row" style="margin-top:8px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="clear-connection">연결 설정 지우기</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="flush-outbox">대기 쓰기 ${readOutbox().length}건 서버로 보내기</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>입출금통장(8719) 알림</h2><span class="hint">${unmatched ? `미확인 입금 ${unmatched}건` : '자동 반영'}</span></div>
      <div class="card">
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
          <textarea id="bank-alert-text" rows="4" placeholder="입출금통장(8719) → 사용처&#10;출금 20,000원&#10;잔액 128,693원&#10;26. 12. 20.">${esc(ui.bankText)}</textarea>
          <span class="hint">입출금통장(8719)이 들어간 알림만 처리합니다. 다른 통장 알림은 무시됩니다.</span>
        </div>
        <div id="bank-preview">${renderBankPreview()}</div>
        <div class="btn-row" style="margin-top:8px">
          <button type="button" class="btn btn-primary btn-sm" data-action="bank-apply-manual">${ic(I.check)}알림 장부에 반영</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="bank-clear">지우기</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>백업</h2><span class="hint">JSON · CSV</span></div>
      <div class="card">
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-sm" data-action="export-json">${ic(I.backup)}JSON 내보내기</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="export-csv">${ic(I.backup)}CSV ZIP</button>
        </div>
        <div class="btn-row" style="margin-top:8px">
          <label class="btn btn-ghost btn-sm" style="position:relative;overflow:hidden">
            ${ic(I.upload)}JSON 가져오기
            <input type="file" accept=".json,application/json" data-backup-input style="position:absolute;inset:0;opacity:0;font-size:0">
          </label>
        </div>
        <p class="hint" style="margin-top:8px">가져오기는 먼저 건수를 확인하고, 확인을 누를 때만 이 기기와 구글 시트에 복원합니다. 설정·토큰은 백업에 포함되지 않습니다.</p>
      </div>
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

    <section class="section">
      <div class="section-head"><h2>모드</h2><span class="hint">나중에 다시 켜기</span></div>
      <div class="card">
        <p class="hint" style="margin-bottom:8px">
          지금은 총무 1인 전용으로 로그인 없이 바로 들어오며, 악보함·멤버 승인·공지/알림 메뉴는 숨겨져 있습니다.
          필요할 때 기존 멤버용 인증과 전체 메뉴를 다시 켤 수 있습니다.
        </p>
        <div class="btn-row">
          ${s.treasurerOnly === false
            ? `<button type="button" class="btn btn-soft btn-sm" data-action="enable-treasurer-only">총무 전용 모드로 되돌리기</button>`
            : `<button type="button" class="btn btn-ghost btn-sm" data-action="enable-legacy-mode">기존 로그인·전체 메뉴 모드 켜기</button>`}
        </div>
        <p class="hint" style="margin-top:8px">기존 모드에서 되돌아오려면 주소 끝에 <code>?treasurer=1</code>을 붙여 엽니다.</p>
      </div>
    </section>

    <p class="version-foot">블루포켓 ${esc(store.state.meta.buildVersion || 'v0.4.1')} · 총무 1인 전용</p>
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
/* 바텀시트                                                            */
/* ------------------------------------------------------------------ */

function openSheet(title, html, ctx = {}) {
  sheetCtx = Object.assign({ prevScroll: window.scrollY }, ctx);
  sheetTitle.textContent = title;
  sheetBody.innerHTML = html;
  sheet.hidden = false;
  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';
  sheetBody.scrollTop = 0;
}
function closeSheet() {
  sheet.hidden = true;
  backdrop.hidden = true;
  document.body.style.overflow = '';
  if (sheetCtx.prevScroll != null) window.scrollTo(0, sheetCtx.prevScroll);
  sheetCtx = {};
}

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

function openPaymentSheet(paymentId) {
  const existing = paymentId ? store.payments().find((p) => p.id === paymentId) : null;
  const members = store.members().filter((m) => m.status === 'active' || m.status === 'left');
  const p = existing || {
    memberId: '', kind: 'regular', paidAt: `${ui.duesPeriod}-01`, amount: store.regularDues(), memo: '',
  };
  openSheet(existing ? '입금 기록 수정' : '입금 기록 추가', `
    <form data-form="payment" data-id="${esc(existing ? existing.id : '')}">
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
        <input type="text" name="memo" value="${esc(p.memo || '')}" placeholder="선택">
        <span class="hint">정기회비는 가장 오래된 미납 월부터 자동 배분됩니다.</span>
      </div>
      <div class="btn-row" style="margin-top:8px">
        <button type="submit" class="btn btn-primary">${existing ? '수정 저장' : '입금 추가'}</button>
        ${existing ? `<button type="button" class="btn btn-danger" data-action="delete-payment" data-id="${esc(existing.id)}">삭제</button>` : ''}
      </div>
    </form>
  `, { kind: 'payment', id: existing ? existing.id : null });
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

function openExpenseSheet(expenseId) {
  const existing = expenseId ? store.expenses().find((e) => e.id === expenseId) : null;
  const e = existing || {
    date: `${ui.expensePeriod}-${String(Math.min(28, Number(kstDateStr().slice(8, 10)) || 1)).padStart(2, '0')}`,
    vendor: '', memo: '', menus: [{ name: '', qty: 1, unitPrice: '', options: [] }],
    deliveryFee: 0, discount: 0, receipt: null,
  };
  const total = existing ? store.expenseTotal(existing) : 0;
  const menuSummary = existing && (existing.menus || []).length > 1
    ? `<div class="ocr-items"><b>기존 품목</b> ${esc((existing.menus || []).map((m) => `${m.name} ${fmtWon(m.unitPrice)}×${m.qty}`).join(' · '))}</div>` : '';
  const html = `
    <form data-form="expense" data-id="${esc(existing ? existing.id : '')}">
      <div class="field-row">
        <div class="field"><label>날짜</label><input type="date" id="exp-date" name="date" value="${esc(e.date)}" required></div>
        <div class="field"><label>총액(원)</label><input type="number" id="exp-total" name="total" value="${total || ''}" min="1" step="1" inputmode="numeric" required></div>
      </div>
      <div class="field"><label>사용처 · 가게명</label><input type="text" id="exp-vendor" name="vendor" value="${esc(e.vendor || '')}" placeholder="예: 멕시카나치킨 완도점"></div>
      <div class="field"><label>용도 · 메모</label><input type="text" id="exp-memo" name="memo" value="${esc(e.memo || '')}" placeholder="예: 12월 합주 뒤풀이"></div>
      ${menuSummary}
      <div class="field" style="margin-top:10px">
        <label>영수증 사진</label>
        <div id="receipt-slot">${receiptSlotHtml(e.receipt)}</div>
        <div id="ocr-status" class="hint"></div>
      </div>
      <div class="btn-row" style="margin-top:6px">
        <button type="submit" class="btn btn-primary">${existing ? '수정 저장' : '지출 추가'}</button>
        ${existing ? `<button type="button" class="btn btn-danger" data-action="delete-expense" data-id="${esc(existing.id)}">삭제</button>` : ''}
      </div>
    </form>`;
  openSheet(existing ? '지출 기록 수정' : '지출 기록 추가', html, {
    kind: 'expense', expenseId: existing ? existing.id : null,
    pendingReceipt: null, existingReceipt: e.receipt || null,
  });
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
    if (form) {
      if (res.vendor) form.elements.vendor.value = res.vendor;
      if (res.total) form.elements.total.value = String(res.total);
      if (res.date) form.elements.date.value = res.date;
      const memo = form.elements.memo;
      if (res.itemsSummary && (!memo.value || memo.value.includes('용도 미입력'))) memo.value = res.itemsSummary;
    }
    if (status) status.textContent = `영수증에서 읽음: ${res.vendor || '가게명 없음'} · ${res.total ? money(res.total) : '금액 없음'}${res.date ? ' · ' + res.date : ''}`;
    toast('영수증에서 가게명·금액·날짜를 읽었습니다');
  } catch (err) {
    if (status) status.textContent = err.message || '영수증을 읽지 못했습니다';
    toast(err.message || '영수증을 읽지 못했습니다', true);
  }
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
  if (act === 'edit-payment') { openPaymentSheet(id); return; }
  if (act === 'view-receipt') { openReceiptView(id); return; }
  if (act === 'link-bank') { openUnmatchedLinkSheet(key); return; }
  if (act === 'receipt-clear') {
    sheetCtx.pendingReceipt = null;
    const slot = document.getElementById('receipt-slot');
    if (slot) slot.innerHTML = receiptSlotHtml(sheetCtx.existingReceipt || null);
    const st = document.getElementById('ocr-status'); if (st) st.textContent = '';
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
    askConfirm(`'${exp.vendor}' ${money(store.expenseTotal(exp))} 지출을 삭제할까요?`, '삭제', async () => {
      store.removeExpense(id);
      await idb.del(id).catch(() => {});
      await serverWrite('expenses.delete', { id });
      toast('지출을 삭제했습니다');
      render();
    });
    return;
  }
  if (act === 'delete-payment') {
    const p = store.payments().find((x) => x.id === id);
    if (!p) return;
    askConfirm(`${fmtDate(p.paidAt)} ${money(p.amount)} 입금을 삭제할까요?`, '삭제', async () => {
      store.removePayment(id);
      await serverWrite('payments.delete', { id });
      toast('입금을 삭제했습니다');
      render();
    });
    return;
  }
  if (act === 'ignore-bank') {
    closeSheet();
    store.ignoreBankAlert(key);
    await serverWrite('bankAlerts.save', store.bankAlerts().find((a) => a.key === key));
    toast('미확인 입금을 무시 처리했습니다');
    render();
    return;
  }
  if (act === 'set-scale') { applyScale(el.dataset.scale); render(); return; }
  if (act === 'set-theme') { applyTheme(el.dataset.theme); render(); return; }
  if (act === 'sync-now') { await refreshFromServer(); return; }
  if (act === 'test-connection') {
    if (!CONNECTED || !api) { toast('먼저 Apps Script 주소와 총무 토큰을 저장해 주세요', true); return; }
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
    const n = await flushOutbox();
    toast(n ? `대기 쓰기 ${n}건을 보냈습니다` : '보낼 대기 쓰기가 없습니다');
    await refreshFromServer({ quiet: true });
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
});

document.addEventListener('change', async (e) => {
  const el = e.target;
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
      askConfirm(`백업을 복원할까요? 멤버 ${st.members.length}명 · 입금 ${st.payments.length}건 · 지출 ${st.expenses.length}건${CONNECTED ? '을 이 기기와 구글 시트에 반영합니다.' : '을 이 기기에 반영합니다.'}`, '복원', async () => {
        store.replaceState(st);
        ensureTreasurerSession();
        if (CONNECTED) {
          const res = await serverWrite('backup.restore', store.snapshot());
          if (res.ok) await refreshFromServer({ quiet: true });
          else toast('기기에 복원했고, 서버 반영은 대기열에 넣었습니다', true);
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
  const kind = form.dataset.form;
  const fd = new FormData(form);
  try {
    if (kind === 'settings-connection') {
      setConfig({
        appsScriptUrl: String(fd.get('appsScriptUrl') || '').trim(),
        treasurerToken: String(fd.get('treasurerToken') || '').trim(),
        geminiApiKey: String(fd.get('geminiApiKey') || '').trim(),
        geminiModel: String(fd.get('geminiModel') || 'gemini-2.5-flash').trim(),
      });
      closeSheet();
      toast('설정을 저장했습니다. 화면을 다시 엽니다.');
      setTimeout(() => location.reload(), 450);
      return;
    }
    if (kind === 'native-url') {
      const bridge = nativeBridge();
      const url = String(fd.get('remoteUrl') || '').trim();
      if (!bridge || typeof bridge.setRemoteUrl !== 'function') throw new Error('안드로이드 앱에서만 설정할 수 있습니다');
      bridge.setRemoteUrl(url);
      toast(url ? '온라인 주소를 저장했습니다. 다시 엽니다' : '내장 화면으로 되돌립니다. 다시 엽니다');
      return;
    }
    if (kind === 'payment') {
      const memberId = String(fd.get('memberId') || '');
      const paidAt = String(fd.get('paidAt') || '');
      const amount = Number(fd.get('amount')) || 0;
      const memo = String(fd.get('memo') || '');
      if (!memberId) throw new Error('멤버를 선택하세요');
      const existing = form.dataset.id ? store.payments().find((p) => p.id === form.dataset.id) : null;
      const allocations = existing && existing.kind === 'regular' && existing.amount === amount && existing.paidAt === paidAt
        ? existing.allocations
        : store.previewAllocation(memberId, amount, paidAt);
      const payload = { memberId, kind: 'regular', paidAt, amount, allocations, memo };
      const saved = existing ? store.updatePayment(existing.id, payload) : store.addPayment(payload);
      const res = await serverWrite('payments.save', saved);
      closeSheet();
      toast(res.ok ? (existing ? '입금 기록을 수정했습니다' : '입금을 추가했습니다') : '입금을 기기에 저장했고 서버 반영을 기다립니다');
      render();
      return;
    }
    if (kind === 'expense') {
      const date = String(fd.get('date') || '');
      const vendor = String(fd.get('vendor') || '').trim();
      const memo = String(fd.get('memo') || '').trim();
      const total = Number(fd.get('total')) || 0;
      if (!vendor) throw new Error('사용처를 입력하세요');
      if (!(total > 0)) throw new Error('총액을 입력하세요');
      const existing = form.dataset.id ? store.expenses().find((x) => x.id === form.dataset.id) : null;
      const oldTotal = existing ? store.expenseTotal(existing) : 0;
      const keepItems = existing && oldTotal === total;
      const menus = keepItems ? existing.menus
        : [{ id: 'M1', name: memo || vendor || '지출', qty: 1, unitPrice: total, options: [] }];
      const deliveryFee = keepItems ? (existing.deliveryFee || 0) : 0;
      const discount = keepItems ? (existing.discount || 0) : 0;
      const hasReceipt = !!sheetCtx.pendingReceipt || !!(existing && existing.receipt);
      const hasUse = !!(memo && !memo.includes('용도 미입력'));
      const needsDetails = existing && existing.needsDetails ? !(hasReceipt || hasUse) : false;
      const payload = {
        date, vendor, memo, menus, deliveryFee, discount,
        receipt: existing ? existing.receipt : null,
        source: existing ? (existing.source || 'manual') : 'manual',
        needsDetails,
      };
      const saved = existing ? store.updateExpense(existing.id, payload) : store.addExpense(payload);
      let serverRes = await serverWrite('expenses.save', serializeExpense(saved));
      if (sheetCtx.pendingReceipt && sheetCtx.pendingReceipt.blob) {
        const pr = sheetCtx.pendingReceipt;
        try { await idb.put(saved.id, pr.blob); } catch (err) { toast('영수증 사진을 기기에 저장하지 못했습니다', true); }
        if (CONNECTED && api) {
          try {
            const up = await api.post('receipts.upload', { expenseId: saved.id, dataUrl: pr.dataUrl });
            const rec = {
              id: up.fileId, width: pr.width, height: pr.height, bytes: pr.bytes,
              capturedAt: pr.capturedAt, ocr: pr.ocr || null, uploaded: true,
            };
            const updated = store.attachReceipt(saved.id, rec);
            serverRes = await serverWrite('expenses.save', serializeExpense(updated));
          } catch (err) {
            store.attachReceipt(saved.id, {
              width: pr.width, height: pr.height, bytes: pr.bytes,
              capturedAt: pr.capturedAt, ocr: pr.ocr || null, uploaded: false,
            });
            toast('영수증을 드라이브에 올리지 못했습니다: ' + (err.message || '오류'), true);
          }
        } else {
          store.attachReceipt(saved.id, {
            width: pr.width, height: pr.height, bytes: pr.bytes,
            capturedAt: pr.capturedAt, ocr: pr.ocr || null, uploaded: false, localOnly: true,
          });
        }
      }
      closeSheet();
      toast(serverRes.ok ? (existing ? '지출을 수정했습니다' : '지출을 추가했습니다') : '지출을 기기에 저장했고 서버 반영을 기다립니다');
      render();
      return;
    }
    if (kind === 'link-bank') {
      const memberId = String(fd.get('memberId') || '');
      if (!memberId) throw new Error('멤버를 선택하세요');
      const key = form.dataset.key;
      const res = store.linkBankAlert(key, memberId);
      await serverWrite('payments.save', res.payment);
      await serverWrite('bankAlerts.save', res.alert);
      closeSheet();
      const m = store.memberById(memberId);
      toast(`${m ? m.name : '멤버'} 님 입금 ${money(res.alert.amount)}으로 연결했습니다`);
      render();
      return;
    }
  } catch (err) {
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
  }
});

/* ------------------------------------------------------------------ */
/* 탭바 · 부트                                                         */
/* ------------------------------------------------------------------ */

function setupTabbar() {
  if (!tabbar) return;
  tabbar.classList.add('tabbar-4');
  tabbar.innerHTML = `
    <button type="button" class="tab" data-tab="home">${ic(I.home)}<span>홈</span></button>
    <button type="button" class="tab" data-tab="dues">${ic(I.wallet)}<span>회비</span></button>
    <button type="button" class="tab" data-tab="expense">${ic(I.receipt)}<span>지출</span></button>
    <button type="button" class="tab" data-tab="settings">${ic(I.gear)}<span>설정</span></button>`;
  tabbar.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => goTab(t.dataset.tab)));
}

async function boot() {
  const s = store.settings.get();
  applyTheme(s.theme);
  applyScale(s.scale);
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
  async linkBankAlertForTest(key, memberId) {
    const res = store.linkBankAlert(key, memberId);
    await serverWrite('payments.save', res.payment);
    await serverWrite('bankAlerts.save', res.alert);
    render();
    return res;
  },
  get connected() { return CONNECTED; },
  get config() { return bootConfig(); },
};
