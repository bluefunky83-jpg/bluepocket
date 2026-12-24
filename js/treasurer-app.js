/**
 * 블루포켓 v0.4.13 — 총무 1인 전용 화면.
 *
 * - 로그인 없이 바로 총무 대시보드로 들어간다(설정에서 기존 로그인·전체 메뉴 모드로 전환 가능).
 * - 하단 메뉴는 홈·회원명단·회비·지출·설정 5개.
 * - 회원명단: 멤버 추가·비활성화, 가입일, 기간 면제, 멤버별 납부 총액·로그.
 * - 회비: 정기회비 규칙(적용 시작월별 금액)·변경 로그, 특별 행사 관리.
 * - 연결 설정(localStorage)에 Apps Script 주소와 총무 토큰을 넣으면 구글 시트와 양방향 동기화한다.
 * - 통장·체크카드 알림은 네이티브 브리지 또는 수동 붙여넣기로 받아 회비/지출에 자동 반영한다.
 * - 영수증 사진은 Gemini API로 읽고, Apps Script를 통해 비공개 드라이브 폴더에 올린다.
 */

import {
  createStore, fmtWon, fmtDate, won, kstPeriod, kstDateStr, monthLabel,
  EXPENSE_CATEGORIES, expenseCategoryLabel, hasItemDiscountModel, menuSubtotal,
  memberRoleTokens, memberRoleLabel, roleTokenKind, serializeMemberRole, ROLE_POSITIONS, ROLE_PARTS,
  OTHER_INCOME_MEMBER_ID,
} from './store.js';
import { bootConfig, isConnected, setConfig, clearConfig, ApiClient, validateAppsScriptUrl, normalizeAppsScriptUrl } from './api.js';
import { mapServerState } from './sync.js';
import { parseBankAlert, matchMember, describeBankAlert, normalizeAccountLast4, parseCardLast4Input, formatCardLast4List, accountLabel } from './bank-alert.js';
import { extractReceiptWithGemini, DEFAULT_OCR_MODELS, DEFAULT_OCR_MODEL } from './receipt-ocr.js';
import { backupJsonText, parseBackupJson, buildCsvZip } from './treasurer-backup.js';
import { buildOriginalWorkbook } from './xlsx.js';

const store = createStore();
let CONN = bootConfig();
let CONNECTED = isConnected(CONN);
let api = CONNECTED ? new ApiClient(CONN, null, {}) : null;
const OUTBOX_KEY = 'bluepocket.outbox.v1';
/* v0.4.11 2차 보완: 오프라인 신규 회원의 임시 ID → 서버 할당 ID 매핑을 재시작 후에도 유지한다. */
const IDMAP_KEY = 'bluepocket.idmap.v1';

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
/** v0.4.11 보완: 장부 연도를 고정 상수로 붙들지 않고 항상 현재 state(meta.year)에서 파생한다.
 *  장부 연도가 없거나 잘못된 경우 null을 돌려 명시적으로 처리한다(암묵 2026년 가정 없음). */
function currentLedgerYear() {
  const raw = store.state && store.state.meta ? store.state.meta.year : undefined;
  const y = Number(raw);
  return Number.isInteger(y) && y >= 2000 && y <= 2999 ? y : null;
}
/** v0.4.11: 현재 달력 월을 장부 연도 안으로 맞춘다(연도 경계는 유효 월 1~12월로 고정).
 *  ledgerYear 인자가 없으면 현재 state의 장부 연도를 쓰고, 명시적으로 null/빈 값이면 장부 연도 미제공으로 보고
 *  달력 월을 그대로 돌려준다. */
function periodForToday(todayPeriod, ledgerYear) {
  const t = String(todayPeriod || '').slice(0, 7);
  let ly = null;
  if (arguments.length >= 2) {
    const n = Number(ledgerYear);
    if (ledgerYear !== null && ledgerYear !== undefined && ledgerYear !== '' && Number.isInteger(n) && n >= 2000 && n <= 2999) ly = String(n);
  } else {
    const n = currentLedgerYear();
    ly = n != null ? String(n) : null;
  }
  if (!/^\d{4}-\d{2}$/.test(t)) return ly ? `${ly}-12` : '';
  if (!ly) return t; /* 장부 연도 미제공: 달력 월을 그대로 사용 */
  if (t.slice(0, 4) === ly) return t;
  return t < `${ly}-01` ? `${ly}-01` : `${ly}-12`;
}
function currentCalendarPeriod() { return periodForToday(kstPeriod(), currentLedgerYear()); }
const NOW_PERIOD = currentCalendarPeriod();

const ui = {
  tab: 'home',
  homePeriod: NOW_PERIOD,
  duesPeriod: NOW_PERIOD,
  expensePeriod: NOW_PERIOD,
  /** v0.4.11: 지출 카드 아코디언 펼침 상태(기본 접힘) */
  expOpen: {},
  /** 설정 탭 접힘 아코디언의 펼침 상태(기본은 모두 접힘) */
  acc: {},
  bankText: '',
  bankPreview: null,
  bankPreviewError: '',
  sync: { status: CONNECTED ? 'connecting' : 'local', lastSync: '', error: '', outboxError: '' },
  native: { available: false, notificationAccess: false, batteryOptimizationIgnored: false, pendingCount: 0, remoteUrl: '', checked: false },
};

let sheetCtx = {};
let syncBusy = false;
let nativeChecked = false;

/* 백그라운드 서버 반영 큐(v0.4.7): 기기 저장은 즉시, 구글 시트 반영은 뒤에서 순서대로 진행한다. */
let bgChain = Promise.resolve();
const bgState = { inflight: 0 };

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
  note: '<path d="M6 3.5h8.5L18 7v13.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14.5 3.5V7H18"/><path d="M8 11h7M8 14.5h7M8 18h4"/>',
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

/* v0.4.9 영수증 캐시 키: 파일ID·토큰·계정 컨텍스트를 분리해 오래된/다른 계정 영수증 재사용을 막는다. */
function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
function receiptCtxId() {
  const c = (typeof CONN !== 'undefined' && CONN) || bootConfig();
  return fnv1a(`${normalizeAppsScriptUrl(c.appsScriptUrl || '')}|${c.treasurerToken || ''}`);
}
function receiptCacheKey(expenseId, receipt) {
  const fileId = receipt && receipt.id ? String(receipt.id) : 'local';
  return `r2:${receiptCtxId()}:${fileId}:${String(expenseId)}`;
}
/** v0.4.11 보완: 대기 영수증 이미지는 작업(opId)별 키에 따로 저장한다.
 *  같은 지출에 교체가 연달아 대기해도 앞선 작업의 완료가 뒤 작업의 이미지를 지우지 않는다.
 *  opId 없는 예전(v0.4.10 이하) 대기 항목은 공유 키를 그대로 읽는다. */
function pendingReceiptImageKey(expenseId, opId) {
  const base = `pending:${receiptCtxId()}:${String(expenseId)}`;
  return opId ? `${base}:${String(opId)}` : base;
}
function dataUrlToBlob(dataUrl) {
  const s = String(dataUrl || '');
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/.exec(s);
  if (!m) return new Blob([s], { type: 'application/octet-stream' });
  const mime = m[1] || 'application/octet-stream';
  const raw = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
const receiptMetrics = [];
function recordReceiptMetric(entry) {
  receiptMetrics.push(entry);
  if (receiptMetrics.length > 50) receiptMetrics.splice(0, receiptMetrics.length - 50);
  if (window.__bp) window.__bp.receiptMetrics = receiptMetrics;
}

async function findCachedReceiptBlob(expenseId, receipt) {
  const keys = [];
  /* 대기 중(새 사진·교체 사진)이면 새 pending 이미지를 먼저 보여 준다(기존 서버 파일 캐시보다 우선). */
  if (receipt && receipt.pending) {
    if (receipt.pendingOpId) keys.push(pendingReceiptImageKey(expenseId, receipt.pendingOpId));
    keys.push(pendingReceiptImageKey(expenseId));
  }
  if (receipt) keys.push(receiptCacheKey(expenseId, receipt));
  keys.push(pendingReceiptImageKey(expenseId));
  /* v0.4.8 이전에 기기에만 저장된 로컬 영수증만 예전 키(expenseId)를 읽는다. 서버 영수증에는 쓰지 않는다. */
  if (receipt && !receipt.id && (receipt.localOnly || receipt.uploaded === false)) keys.push(String(expenseId));
  for (const key of keys) {
    try {
      const blob = await idb.get(key);
      if (blob) return { blob, key };
    } catch (e) { /* 다음 키 시도 */ }
  }
  return null;
}

async function hydrateReceipts(root = document) {
  const imgs = root.querySelectorAll('img[data-receipt-id]');
  for (const img of imgs) {
    const id = img.getAttribute('data-receipt-id');
    try {
      const exp = store.expenses().find((e) => e.id === id);
      const hit = await findCachedReceiptBlob(id, exp && exp.receipt);
      if (hit && hit.blob) {
        img.src = URL.createObjectURL(hit.blob);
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
/* 서버 동기화 / Durable Outbox (v0.4.11)                              */
/* ------------------------------------------------------------------ */

const OUTBOX_PROBE_KEY = 'bluepocket.outbox.probe';
const OPREV_KEY = 'bluepocket.oprev.v1';
let outboxError = '';

function outboxActionMeta(action, payload) {
  const p = payload || {};
  if (action === 'payments.save') return { kind: 'payment', kindLabel: '입금', amount: p.amount != null ? Number(p.amount) : null, summary: p.memo || p.memberId || '' };
  if (action === 'payments.delete') return { kind: 'payment', kindLabel: '입금 삭제', amount: null, summary: p.id || '' };
  if (action === 'expenses.save') return { kind: 'expense', kindLabel: '지출', amount: p.total != null ? Number(p.total) : (p.totalOnly != null ? Number(p.totalOnly) : null), summary: p.vendor || p.id || '' };
  if (action === 'expenses.delete') return { kind: 'expense', kindLabel: '지출 삭제', amount: null, summary: p.id || '' };
  if (action === 'receipts.upload') return { kind: 'receipt', kindLabel: '영수증', amount: p.amount != null ? Number(p.amount) : null, summary: p.summary || p.expenseId || '' };
  if (action === 'receipts.cleanup') return { kind: 'receipt', kindLabel: '영수증 정리', amount: null, summary: p.summary || p.expenseId || '' };
  if (action === 'events.save' || action === 'events.delete') return { kind: 'other', kindLabel: '특별 행사', amount: p.amount != null ? Number(p.amount) : null, summary: p.name || p.id || '' };
  if (action === 'members.save' || action === 'members.v2.save' || action === 'members.leave' || action === 'members.approve') return { kind: 'other', kindLabel: '회원', amount: null, summary: p.name || p.id || '' };
  if (action === 'dues.save') return { kind: 'other', kindLabel: '회비 규칙', amount: null, summary: '' };
  if (action === 'bankAlerts.save' || action === 'bankAlerts.delete') return { kind: 'other', kindLabel: '8719 알림', amount: p.amount != null ? Number(p.amount) : null, summary: p.counterparty || p.key || '' };
  return { kind: 'other', kindLabel: action, amount: null, summary: p.id || p.key || '' };
}
function newOutboxId() { return 'ob_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function newOpId() { return 'op_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10); }

/** 레코드별 클라이언트 리비전. 서버 OP_STATE의 값과 합쳐 단조 증가시킨다. */
function readOpRevs() {
  try { const v = JSON.parse(localStorage.getItem(OPREV_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; }
}
function writeOpRevs(map) { try { localStorage.setItem(OPREV_KEY, JSON.stringify(map)); } catch (e) { /* 없으면 다음 저장 때 다시 */ } }
function opRevKeyOf(action, id) { return `${String(action).split('.')[0]}:${String(id)}`; }
function nextRev(action, id) {
  if (!id) return null;
  const key = opRevKeyOf(action, id);
  const map = readOpRevs();
  const next = (Number(map[key]) || 0) + 1;
  map[key] = next;
  writeOpRevs(map);
  return next;
}
function syncOpRevs(opState) {
  if (!opState || typeof opState !== 'object') return;
  const map = readOpRevs();
  let changed = false;
  Object.keys(opState).forEach((k) => {
    const r = Number(opState[k] && opState[k].rev) || 0;
    if (r > (Number(map[k]) || 0)) { map[k] = r; changed = true; }
  });
  if (changed) writeOpRevs(map);
}

/* ------------------------------------------------------------------ */
/* v0.4.11 2차 보완: 오프라인 신규 회원 임시ID → 서버ID 영속 매핑·참조 치환 */
/* ------------------------------------------------------------------ */

function readIdMap() {
  try { const v = JSON.parse(localStorage.getItem(IDMAP_KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { return {}; }
}
function writeIdMap(map) {
  try { localStorage.setItem(IDMAP_KEY, JSON.stringify(map)); return true; } catch (e) { return false; }
}
/**
 * 회원 신규 생성의 서버 할당 ID를 받은 모든 성공 경로(재시도·중복 응답 포함)에서 호출한다.
 * - 임시ID → 서버ID 매핑을 localStorage에 먼저 영속화
 * - 로컬 상태(회원·입금·행사 참석자·은행알림·거절이력·로그 키)와 대기 중인 큐의 참조를
 *   이름 매칭 없이 ID로만 일괄 치환한다.
 * - 이 함수는 멱등하며 재시작 뒤 reconcileStoredIdMaps()가 다시 적용한다.
 */
function applyMemberIdentityMapping(tempId, serverId, meta = {}) {
  const from = String(tempId || '');
  const to = String(serverId || '');
  if (!from || !to || from === to) return false;
  const map = readIdMap();
  const prev = map[from];
  if (!prev || prev.serverId !== to) {
    map[from] = { serverId: to, kind: 'member', opId: meta.opId ? String(meta.opId) : '', at: new Date().toISOString() };
    writeIdMap(map);
  }
  /* 1) 로컬 상태의 참조 일괄 치환 */
  let stateChanged = false;
  try {
    const st = store.state;
    if (st) {
      (st.members || []).forEach((m) => { if (m && m.id === from) { m.id = to; stateChanged = true; } });
      (st.payments || []).forEach((p) => { if (p && p.memberId === from) { p.memberId = to; stateChanged = true; } });
      (st.events || []).forEach((ev) => {
        if (ev && Array.isArray(ev.attendees) && ev.attendees.indexOf(from) >= 0) {
          ev.attendees = ev.attendees.map((x) => (x === from ? to : x));
          stateChanged = true;
        }
      });
      (st.bankAlerts || []).forEach((a) => { if (a && a.memberId === from) { a.memberId = to; stateChanged = true; } });
      (st.rejections || []).forEach((r) => { if (r && r.memberId === from) { r.memberId = to; stateChanged = true; } });
      (st.handovers || []).forEach((h) => {
        if (!h) return;
        if (h.from === from) { h.from = to; stateChanged = true; }
        if (h.to === from) { h.to = to; stateChanged = true; }
      });
      if (st.settings && st.settings.memberLogs && Object.prototype.hasOwnProperty.call(st.settings.memberLogs, from)) {
        st.settings.memberLogs[to] = st.settings.memberLogs[from];
        delete st.settings.memberLogs[from];
        stateChanged = true;
      }
      if (stateChanged) store.persist();
      try {
        if (store.session && store.session.memberId === from) store.setRole(store.session.role, to);
      } catch (e) { /* 세션 참조는 선택적 */ }
    }
  } catch (e) { /* 상태 저장에 실패해도 매핑·큐 치환은 유지 */ }
  /* 2) 대기 중인 큐의 후속 쓰기(입금·회원 편집·은행알림·행사 등) 참조도 함께 치환 */
  try {
    const list = readOutbox();
    let changed = false;
    const next = list.map((x) => {
      const p = x.payload || {};
      const memberAction = x.action === 'members.save' || x.action === 'members.v2.save' || x.action === 'members.leave'
        || x.action === 'members.approve' || x.action === 'members.reject';
      if (memberAction && p.id === from) {
        x.payload = Object.assign({}, p, { id: to });
        changed = true;
      } else if (x.action === 'payments.save' && p.memberId === from) {
        x.payload = Object.assign({}, p, { memberId: to });
        changed = true;
      } else if (x.action === 'bankAlerts.save' && p.memberId === from) {
        x.payload = Object.assign({}, p, { memberId: to });
        changed = true;
      } else if (x.action === 'events.save' && Array.isArray(p.attendees) && p.attendees.indexOf(from) >= 0) {
        x.payload = Object.assign({}, p, { attendees: p.attendees.map((v) => (v === from ? to : v)) });
        changed = true;
      } else if (x.action === 'backup.restore' && p && typeof p === 'object') {
        try {
          const deep = JSON.parse(JSON.stringify(p));
          let hit = false;
          (deep.members || []).forEach((m) => { if (m && m.id === from) { m.id = to; hit = true; } });
          (deep.payments || []).forEach((y) => { if (y && y.memberId === from) { y.memberId = to; hit = true; } });
          (deep.events || []).forEach((ev) => {
            if (ev && Array.isArray(ev.attendees) && ev.attendees.indexOf(from) >= 0) {
              ev.attendees = ev.attendees.map((v) => (v === from ? to : v)); hit = true;
            }
          });
          (deep.bankAlerts || []).forEach((a) => { if (a && a.memberId === from) { a.memberId = to; hit = true; } });
          if (hit) { x.payload = deep; changed = true; }
        } catch (e) { /* 복원 스냅샷은 치환 실패해도 큐를 막지 않는다 */ }
      }
      return x;
    });
    if (changed) writeOutbox(next);
  } catch (e) { /* 큐 쓰기 실패 시에도 매핑은 남아 다음 시도에 다시 적용된다 */ }
  return true;
}
/** 저장된 임시ID→서버ID 매핑을 재시작 뒤에도 상태·큐에 다시 적용한다(멱등). */
function reconcileStoredIdMaps() {
  let map;
  try { map = readIdMap(); } catch (e) { return; }
  Object.keys(map || {}).forEach((tempId) => {
    const m = map[tempId];
    if (m && m.kind === 'member' && m.serverId) applyMemberIdentityMapping(tempId, m.serverId, { opId: m.opId });
  });
}

/** 예전(v0.4.9~v0.4.10) pending 항목 호환: opId가 없으면 고정된 legacy opId·rev 1을 부여한다. */
function normalizeOutboxEntry(x, i = 0) {
  const m = outboxActionMeta(x.action, x.payload || {});
  const id = x.id || `legacy_${i}_${x.at || ''}`;
  const hasOpField = Object.prototype.hasOwnProperty.call(x, 'opId');
  const hasRevField = Object.prototype.hasOwnProperty.call(x, 'rev');
  let opId = hasOpField && x.opId ? String(x.opId) : '';
  if (!opId && x.action === 'receipts.upload') opId = String((x.payload && (x.payload.opId || x.payload.receiptOpId)) || '');
  const legacy = !opId;
  if (!opId) opId = `legacy_${id}`;
  const rev = hasRevField && x.rev != null && x.rev !== '' ? Number(x.rev) : (legacy ? 1 : null);
  return {
    id,
    opId,
    rev,
    legacy,
    action: x.action,
    payload: x.payload || {},
    kind: x.kind || m.kind,
    kindLabel: x.kindLabel || m.kindLabel,
    amount: x.amount != null ? x.amount : m.amount,
    summary: x.summary != null ? x.summary : m.summary,
    at: x.at || new Date().toISOString(),
    attempts: Number(x.attempts) || 0,
    lastError: x.lastError || '',
    lastAttemptAt: x.lastAttemptAt || '',
    conflict: !!x.conflict,
    conflictAt: x.conflictAt || '',
    imageKey: x.imageKey || (x.action === 'receipts.upload' ? pendingReceiptImageKey(x.payload && x.payload.expenseId, legacy ? '' : opId) : ''),
    /* v0.4.11 2차 보완: 아직 확인되지 않은 앞선 영수증 작업 사슬과 대체된 pending 이미지 키를 보존한다. */
    predecessorOpIds: Array.isArray(x.predecessorOpIds) ? x.predecessorOpIds.map(String).filter(Boolean) : [],
    supersededImageKeys: Array.isArray(x.supersededImageKeys) ? x.supersededImageKeys.map(String).filter(Boolean) : [],
  };
}
function readOutbox() {
  try {
    const raw = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
    return Array.isArray(raw) ? raw.map(normalizeOutboxEntry) : [];
  } catch (e) { return []; }
}
function writeOutbox(list) {
  try {
    /* v0.4.9: 100건에서 조용히 밀어내지 않는다. 저장 실패는 그대로 알린다. */
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(list));
    return true;
  } catch (e) {
    const err = new Error('저장 공간이 부족해 미전송 기록을 보관하지 못했습니다. 기존 미전송 기록은 유지됩니다.');
    err.code = 'OUTBOX_FULL';
    err.cause = e;
    throw err;
  }
}
function probeOutboxStorage(bytes = 4096) {
  try {
    localStorage.setItem(OUTBOX_PROBE_KEY, 'x'.repeat(Math.max(1024, bytes)));
    localStorage.removeItem(OUTBOX_PROBE_KEY);
    const cur = localStorage.getItem(OUTBOX_KEY) || '[]';
    localStorage.setItem(OUTBOX_KEY, cur);
    return true;
  } catch (e) { return false; }
}
/** 저장 공간이 부족하면 새 로컬 쓰기를 막는다(미전송 데이터 유실 방지). */
function assertOutboxWritable(extraBytes = 4096) {
  if (!CONNECTED) return true;
  if (!probeOutboxStorage(extraBytes)) {
    outboxError = '저장 공간이 부족해 새 기록을 보관할 수 없습니다. 미전송 기록을 먼저 보내거나 공간을 확보해 주세요.';
    ui.sync.outboxError = outboxError;
    updateSyncStatus();
    const err = new Error(outboxError);
    err.code = 'OUTBOX_FULL';
    throw err;
  }
  outboxError = '';
  ui.sync.outboxError = '';
  return true;
}
function guardOutboxSpace() {
  if (!CONNECTED) return true;
  try { assertOutboxWritable(4096); return true; }
  catch (e) { toast(e.message || '저장 공간이 부족합니다', true); return false; }
}
function outboxKeyOf(action, payload) {
  const p = payload || {};
  if (action === 'receipts.upload' || action === 'receipts.cleanup') return `${action}:${p.expenseId || ''}`;
  const id = p.id || p.key || '';
  if (id) return `${action}:${id}`;
  /* v0.4.11 2차 보완: ID 없는 신규 생성(회원 추가)은 임시 식별자로 구분해
     서로 다른 두 신규 회원이 같은 키로 합쳐지지 않게 한다. */
  const temp = p.tempId || '';
  if (temp) return `${action}:temp:${String(temp)}`;
  return `${action}:`;
}
/**
 * v0.4.11: 전송 전 영속화(write-ahead). 새 작업은 항상 먼저 outbox에 기록한다.
 * 같은 레코드의 대기 항목은 최신 payload + 새 opId + 높은 rev로 교체한다.
 */
function enqueueOutbox(action, payload, opts = {}) {
  let list = readOutbox();
  const key = outboxKeyOf(action, payload);
  const meta = outboxActionMeta(action, payload);
  const now = new Date().toISOString();
  const opId = opts.opId || (action === 'receipts.upload' ? (payload && (payload.opId || payload.receiptOpId)) : '') || newOpId();
  const hasRevOpt = Object.prototype.hasOwnProperty.call(opts, 'rev');
  const rev = hasRevOpt ? opts.rev : null;
  const entry = {
    id: opts.id || newOutboxId(),
    opId,
    rev,
    legacy: !!opts.legacy,
    action, payload: JSON.parse(JSON.stringify(payload || {})),
    kind: opts.kind || meta.kind, kindLabel: opts.kindLabel || meta.kindLabel,
    amount: opts.amount != null ? opts.amount : meta.amount,
    summary: opts.summary != null ? opts.summary : meta.summary,
    at: now, attempts: 0, lastError: opts.lastError || '', lastAttemptAt: opts.lastError ? now : '',
    conflict: false,
    imageKey: opts.imageKey || (action === 'receipts.upload' ? pendingReceiptImageKey(payload && payload.expenseId, opts.legacy ? '' : opId) : ''),
    predecessorOpIds: [],
    supersededImageKeys: [],
  };
  /* v0.4.11 보완: 같은 레코드의 대기 중 save(새 지출·신규 입금)가 아직 전송 전이면 삭제와 병합한다.
     삭제(rev 2)만 보내고 save(rev 1)가 뒤따라 행을 다시 만들지 않게 하며, 지출이면 딸린 영수증 대기 항목도 정리한다. */
  if (action === 'expenses.delete' || action === 'payments.delete') {
    const prefix = action.split('.')[0];
    const targetId = String((payload && payload.id) || '');
    const dropKeys = [];
    list = list.filter((x) => {
      if (!x || !x.payload) return true;
      const saveHit = x.action === prefix + '.save' && String(x.payload.id || '') === targetId;
      const recHit = action === 'expenses.delete' && x.action === 'receipts.upload' && String(x.payload.expenseId || '') === targetId;
      if (saveHit || recHit) {
        if (recHit) {
          if (x.imageKey) dropKeys.push(x.imageKey);
          (x.supersededImageKeys || []).forEach((k) => { if (k) dropKeys.push(k); });
        }
        return false;
      }
      return true;
    });
    dropKeys.forEach((k) => { try { idb.del(k).catch(() => {}); } catch (e) {} });
  }
  const replaceable = /^(payments\.(save|delete)|expenses\.(save|delete)|events\.(save|delete)|members\.(save|v2\.save|leave|approve|reject)|notices\.(save|delete)|bankAlerts\.(save|delete)|dues\.save|receipts\.upload|receipts\.cleanup)$/.test(action);
  const idx = replaceable ? list.findIndex((x) => outboxKeyOf(x.action, x.payload) === key) : -1;
  if (idx >= 0) {
    /* 항목 id·최초 시각은 유지하되 opId·rev·payload는 새 작업으로 바꾼다. */
    const prev = list[idx];
    entry.id = prev.id || entry.id;
    entry.at = prev.at || now;
    if (opts.legacy == null) entry.legacy = prev.legacy && opts.opId ? false : prev.legacy;
    if (action === 'receipts.upload') {
      /* v0.4.11 2차 보완: 앞선 미확정 영수증 작업(A)을 증명 가능한 전임 작업(opId) 사슬로 보존하고,
         더 앞서 대체된 pending 이미지 키도 물려받아 B 성공 뒤 함께 지운다. */
      const preds = [];
      const addPred = (v) => { const s = String(v || ''); if (s && s !== opId && preds.indexOf(s) < 0) preds.push(s); };
      if (prev.action === 'receipts.upload') {
        addPred(prev.opId);
        (prev.predecessorOpIds || []).forEach(addPred);
      }
      if (payload && payload.predecessorOpId) addPred(payload.predecessorOpId);
      entry.predecessorOpIds = preds;
      const sup = [];
      const addSup = (k) => { const s = String(k || ''); if (s && s !== entry.imageKey && sup.indexOf(s) < 0) sup.push(s); };
      if (prev.action === 'receipts.upload') {
        (prev.supersededImageKeys || []).forEach(addSup);
        if (prev.imageKey) addSup(prev.imageKey);
      }
      entry.supersededImageKeys = sup;
    } else if (action === 'receipts.cleanup') {
      entry.predecessorOpIds = prev.predecessorOpIds || [];
      entry.supersededImageKeys = prev.supersededImageKeys || [];
    }
    list[idx] = entry;
  } else {
    if (action === 'receipts.upload' && payload && payload.predecessorOpId) {
      const s = String(payload.predecessorOpId);
      if (s && s !== opId) entry.predecessorOpIds = [s];
    }
    list.push(entry);
  }
  try { writeOutbox(list); } catch (e) { outboxError = e.message; ui.sync.outboxError = outboxError; throw e; }
  outboxError = '';
  ui.sync.outboxError = '';
  return entry;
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

/** 백그라운드 작업(순서 보장)을 체인에 넣고, 작업의 반환값을 돌려준다. 자동 재시도 타이머는 없다(v0.4.11). */
function runInBackgroundTask(task) {
  let result;
  bgState.inflight += 1;
  updateSyncStatus();
  const run = async () => {
    try {
      result = await task();
    } catch (e) {
      if (e && e.tokenRejected) ui.sync.error = '총무 토큰이 맞지 않습니다. 설정을 확인해 주세요.';
    } finally {
      bgState.inflight = Math.max(0, bgState.inflight - 1);
      updateSyncStatus();
    }
  };
  bgChain = bgChain.then(run);
  return bgChain.then(() => result);
}
function runInBackground(task) { return runInBackgroundTask(task).then(() => undefined); }

/**
 * outbox 항목 하나를 서버로 보낸다. 서버 성공 확인 뒤에만 그 항목을 제거한다.
 * 전송 중 더 새로운 작업(opId)으로 교체됐다면 새 항목은 건드리지 않는다.
 * 실패·중단 항목은 자동으로 다시 보내지 않는다(수동 개별/전체 재시도만).
 */
async function transmitOutboxEntry(entryId, opId, opts = {}) {
  if (!CONNECTED || !api) return { ok: false, error: '연결 설정이 없습니다' };
  /* 재시작 등으로 상태·큐 치환이 남아 있으면 보낼 기록을 읽기 전에 영속 매핑을 다시 적용한다. */
  reconcileStoredIdMaps();
  const list = readOutbox();
  const entry = list.find((x) => x.id === entryId);
  if (!entry) return { ok: true, gone: true };
  if (opId && entry.opId !== opId) return { ok: true, supersededLocal: true };
  try {
    const res = await postOutboxEntry(entry, { manual: !!opts.manual });
    /* 서버 성공 확인 후에만 제거한다. 도중에 더 새 작업으로 바뀌었으면 남겨 둔다. */
    const cur = readOutbox();
    const still = cur.find((x) => x.id === entryId);
    if (still && still.opId === entry.opId) writeOutbox(cur.filter((x) => x.id !== entryId));
    outboxError = ''; ui.sync.outboxError = '';
    noteServerSuccess();
    if (typeof opts.after === 'function') { try { await opts.after(res); } catch (e2) {} }
    updateSyncStatus();
    return Object.assign({ ok: true }, res || {});
  } catch (e) {
    if (e && e.code === 'STALE_REVISION') {
      /* v0.4.11 보완: 서버에 더 최신 저장이 있어 이 구버전 편집은 반영되지 않았다.
         항목을 지우거나 성공으로 넘기지 않고, 검토할 충돌 상태로 보존한다.
         성공 건수에서 제외되고 딸린 영수증 업로드도 차단된다. 최신 서버 데이터는 덮지 않는다. */
      const cur = readOutbox();
      const still = cur.find((x) => x.id === entryId);
      if (still && still.opId === entry.opId) {
        markOutboxConflict(still, e);
        try { writeOutbox(cur); } catch (e2) {}
      }
      updateSyncStatus();
      return { ok: false, conflict: true, stale: true, error: (still && still.lastError) || '충돌: 서버에 더 최신 저장이 있습니다', entry: still || entry };
    }
    if (e && e.tokenRejected) ui.sync.error = '총무 토큰이 맞지 않습니다. 설정을 확인해 주세요.';
    const cur = readOutbox();
    const still = cur.find((x) => x.id === entryId);
    if (still && still.opId === entry.opId) {
      markOutboxFailure(still, e);
      try { writeOutbox(cur); } catch (e2) {}
    }
    updateSyncStatus();
    return { ok: false, error: (e && (e.message || e.code)) || '전송 실패', entry: still || entry };
  }
}

/**
 * 서버 쓰기 하나를 준비한다: outbox에 먼저 영속화(write-ahead)한 뒤 백그라운드 체인에서 한 번 보낸다.
 * 실패하면 항목이 남고, 자동 재시도 없이 설정의 수동 재시도로만 다시 보낸다.
 */
function serverWriteInBackground(action, payload, opts = {}) {
  if (!CONNECTED || !api) return Promise.resolve({ ok: true, localOnly: true });
  const copy = JSON.parse(JSON.stringify(payload || {}));
  const recId = (action === 'payments.save' || action === 'payments.delete' || action === 'expenses.save' || action === 'expenses.delete')
    ? String(copy.id || '') : '';
  const opId = opts.opId || newOpId();
  const rev = /^(payments|expenses)\.(save|delete)$/.test(action) && recId
    ? (opts.rev != null ? opts.rev : nextRev(action, recId)) : null;
  let entry;
  try {
    entry = enqueueOutbox(action, copy, Object.assign({}, opts.outbox || {}, { opId, rev }));
  } catch (e) {
    outboxError = e.message || '저장 공간이 부족해 미전송 기록을 보관하지 못했습니다.';
    ui.sync.outboxError = outboxError;
    updateSyncStatus();
    toast(outboxError, true);
    return Promise.resolve({ ok: false, queued: false, error: e });
  }
  updateSyncStatus();
  return runInBackground(async () => {
    await transmitOutboxEntry(entry.id, entry.opId, { after: opts.after });
  });
}

async function serverWrite(action, payload) {
  if (!CONNECTED || !api) return { ok: true, localOnly: true };
  const copy = JSON.parse(JSON.stringify(payload || {}));
  const recId = !/^(receipts\.)/.test(action) ? String(copy.id || '') : '';
  const opId = newOpId();
  const rev = /^(payments|expenses)\.(save|delete)$/.test(action) && recId ? nextRev(action, recId) : null;
  let entry;
  try { entry = enqueueOutbox(action, copy, { opId, rev }); }
  catch (e) { return { ok: false, queued: false, error: e }; }
  return runInBackgroundTask(() => transmitOutboxEntry(entry.id, entry.opId));
}

async function ensureReceiptBlobForEntry(entry) {
  const expenseId = entry.payload && entry.payload.expenseId;
  const keys = [];
  if (entry.imageKey) keys.push(entry.imageKey);
  if (expenseId) {
    keys.push(pendingReceiptImageKey(expenseId, entry.opId));
    keys.push(pendingReceiptImageKey(expenseId));
    keys.push(String(expenseId));
  }
  for (const key of keys) {
    try { const blob = await idb.get(key); if (blob) return blob; } catch (e) {}
  }
  return null;
}
/** 대기 기록 하나를 서버로 보낸다. 성공 확인 뒤에만 호출부가 목록에서 지운다. */
function receiptAckError(message, code) {
  const err = new Error(message);
  err.code = code || 'RECEIPT_ACK_INVALID';
  return err;
}
/** v0.4.11 보완: 서버 응답이 교체/재사용 계약을 실제로 확인했는지 검증한다.
 *  구버전 Apps Script는 교체 요청에 {fileId: baseFileId, reused: true}를 돌려주는데, 이걸 성공으로 받으면
 *  큐를 지우고 새 이미지를 옛 ID 캐시에 덮는다. 확인되지 않은 응답은 재시도 가능한 실패로 남긴다. */
function validateReceiptAck(entry, res) {
  const payload = entry.payload || {};
  const mode = payload.mode || (payload.baseFileId ? 'replace' : 'initial');
  const baseId = payload.baseFileId != null ? String(payload.baseFileId) : '';
  const fileId = res && res.fileId ? String(res.fileId) : '';
  if (!res || typeof res !== 'object' || !fileId) {
    throw receiptAckError('영수증 업로드 응답에 파일 ID가 없습니다. 이미지는 기기에 보관 중입니다.');
  }
  if (res.opId != null && String(res.opId) !== String(entry.opId)) {
    throw receiptAckError('영수증 작업 ID가 일치하지 않습니다. 구버전 Apps Script일 수 있습니다. 이미지는 기기에 보관 중이며 서버 업데이트 후 재시도할 수 있습니다.', 'RECEIPT_ACK_MISMATCH');
  }
  if (res.reused) {
    /* 같은 작업 재시도 재사용은 opId가 정확히 일치해야 성공으로 본다. */
    if (!res.opId || String(res.opId) !== String(entry.opId)) {
      throw receiptAckError('서버가 영수증 교체를 확인하지 못했습니다(구버전 Apps Script). 이미지는 기기에 보관 중이며 서버 업데이트 후 재시도할 수 있습니다.', 'RECEIPT_ACK_LEGACY');
    }
    if (mode === 'replace' && baseId && fileId === baseId) {
      throw receiptAckError('서버가 새 영수증 파일을 확인하지 못했습니다(구버전 Apps Script). 이미지는 기기에 보관 중이며 서버 업데이트 후 재시도할 수 있습니다.', 'RECEIPT_ACK_LEGACY');
    }
    return;
  }
  /* 새 파일 응답: 교체라면 기존 파일 ID와 다른 새 ID여야 한다. */
  if (mode === 'replace' && baseId && fileId === baseId) {
    throw receiptAckError('영수증 교체가 새 파일 ID로 확인되지 않았습니다. 이미지는 기기에 보관 중입니다.', 'RECEIPT_ACK_INVALID');
  }
}
/** 앞선 영수증 작업 A가 완료됐을 때, 뒤에 대기 중인 교체 B의 baseFileId를 A의 새 파일로 이어 준다. */
function reconcileReceiptSuccessor(expenseId, completedOpId, newFileId, prevIds) {
  const list = readOutbox();
  let changed = false;
  const prevSet = new Set((prevIds || []).filter(Boolean).map(String));
  const next = list.map((x) => {
    if (x.action !== 'receipts.upload' || x.opId === completedOpId) return x;
    if (String((x.payload && x.payload.expenseId) || '') !== String(expenseId)) return x;
    const base = x.payload.baseFileId != null ? String(x.payload.baseFileId) : '';
    if (base === String(newFileId)) {
      if (Array.isArray(x.predecessorOpIds) && x.predecessorOpIds.indexOf(completedOpId) >= 0) {
        x.predecessorOpIds = x.predecessorOpIds.filter((o) => o !== completedOpId);
        changed = true;
      }
      return x;
    }
    if (base === '' || prevSet.has(base)) {
      x.payload = Object.assign({}, x.payload, { baseFileId: newFileId, mode: 'replace' });
      /* 앞선 작업 A가 정상 확인됐으니 B의 전임 사슬은 해소됐다. */
      if (Array.isArray(x.predecessorOpIds) && x.predecessorOpIds.length) x.predecessorOpIds = [];
      changed = true;
    }
    return x;
  });
  if (changed) { try { writeOutbox(next); } catch (e) {} }
}
/**
 * v0.4.11 2차 보완: B 재시도가 RECEIPT_BASE_MISMATCH로 막혔을 때, 보존한 전임 작업(A) 중
 * 서버에서 커밋이 증명되는 opId 하나만 조회(reconcile)해 새 fileId를 받아온다.
 * 다른 기기가 다른 작업으로 교체한 경우 서버는 증명을 거절하므로 덮어쓰지 않는다.
 */
async function reconcileReceiptPredecessor(entry, expenseId) {
  const preds = Array.isArray(entry.predecessorOpIds) ? entry.predecessorOpIds.slice() : [];
  for (const predOp of preds) {
    try {
      const r = await api.post('receipts.upload', { expenseId, opId: predOp, reconcile: true });
      if (!r || !r.fileId) continue;
      const newBase = String(r.fileId);
      const cur = readOutbox();
      const hit = cur.find((x) => x.id === entry.id);
      if (hit && hit.opId === entry.opId) {
        hit.payload = Object.assign({}, hit.payload, { baseFileId: newBase, mode: 'replace' });
        hit.predecessorOpIds = [];
        try { writeOutbox(cur); } catch (e) {}
        entry.payload = hit.payload;
        entry.predecessorOpIds = [];
      }
      /* 로컬 기기의 유효 서버 참조도 A의 새 파일로 이어 두되 B pending 이미지·플래그는 보존한다. */
      const curExp = store.expenses().find((e) => e.id === expenseId);
      if (curExp && curExp.receipt && curExp.receipt.pending && String(curExp.receipt.pendingOpId) === String(entry.opId)) {
        store.attachReceipt(expenseId, Object.assign({}, curExp.receipt, { id: newBase, uploaded: true, localOnly: false, prevFileId: newBase }));
      }
      return newBase;
    } catch (e) { /* 이 전임 후보는 서버 현재 커밋과 다름 → 다음 후보 확인 */ }
  }
  return '';
}
/** v0.4.11 2차 보완: 교체 성공 뒤 구 파일 정리가 남았으면(cleanupFailed) 업로드와 독립된 정리 대기 작업을 둔다. */
function ensureReceiptCleanupTask(expenseId, summary) {
  if (!CONNECTED || !api || !expenseId) return;
  try {
    const list = readOutbox();
    const key = outboxKeyOf('receipts.cleanup', { expenseId: String(expenseId) });
    if (list.some((x) => x.action === 'receipts.cleanup' && outboxKeyOf(x.action, x.payload) === key)) return;
    enqueueOutbox('receipts.cleanup', { expenseId: String(expenseId), summary: summary || '' }, {});
    updateSyncStatus();
  } catch (e) { /* 정리 작업 큐잉 실패는 서버 pendingCleanup에 남아 새로고침 뒤 다시 안내된다 */ }
}
function clearReceiptCleanupTask(expenseId) {
  try {
    const list = readOutbox();
    const next = list.filter((x) => !(x.action === 'receipts.cleanup' && String(x.payload && x.payload.expenseId) === String(expenseId)));
    if (next.length !== list.length) { writeOutbox(next); updateSyncStatus(); }
  } catch (e) {}
}
/** 대기 기록 하나를 서버로 보낸다. 성공 확인 뒤에만 호출부가 목록에서 지운다. */
async function postOutboxEntry(entry, opts = {}) {
  const payload = entry.payload || {};
  let sendPayload;
  let receiptBlob = null;
  if (entry.action === 'receipts.cleanup') {
    /* 구 파일만 휴지통으로 보내는 수동 정리 재시도: 재업로드·활성 참조 변경은 하지 않는다. */
    const expenseId = String(payload.expenseId || '');
    const cres = await api.post('receipts.cleanup', { expenseId });
    const remaining = cres && Array.isArray(cres.remaining) ? cres.remaining : [];
    if (remaining.length || (cres && cres.cleanupFailed)) {
      const err = new Error('구 영수증 파일이 아직 정리되지 않았습니다. 다시 시도할 수 있습니다.');
      err.code = 'RECEIPT_CLEANUP_PENDING';
      throw err;
    }
    return { ok: true, result: cres, cleaned: cres && cres.cleaned };
  }
  if (entry.action === 'receipts.upload') {
    const expenseId = payload.expenseId;
    receiptBlob = await ensureReceiptBlobForEntry(entry);
    if (!receiptBlob) {
      const err = new Error('영수증 이미지를 기기에서 찾을 수 없습니다');
      err.code = 'NO_IMAGE';
      throw err;
    }
    const dataUrl = await blobToDataUrl(receiptBlob);
    /* v0.4.11 Q20 계약: 같은 작업 재시도는 opId로, 의도적 교체는 baseFileId로 구분한다. */
    sendPayload = { expenseId, dataUrl, opId: entry.opId, mode: payload.mode || 'initial' };
    if (payload.baseFileId !== undefined) sendPayload.baseFileId = payload.baseFileId;
  } else {
    sendPayload = JSON.parse(JSON.stringify(payload));
    if (entry.opId) sendPayload.opId = entry.opId;
    if (entry.rev != null) sendPayload.rev = entry.rev;
    /* v0.4.11 보완: 예전에 큐에 들어간 회원 변경 로그도 같은 필터를 통과시켜 보낸다. */
    if ((entry.action === 'members.save' || entry.action === 'members.v2.save') && Array.isArray(sendPayload.changeLogs)) {
      sendPayload.changeLogs = store.sanitizeMemberChangeLogs(sendPayload.changeLogs).entries.slice(-200);
    }
  }
  let res;
  try {
    res = await api.post(entry.action, sendPayload);
  } catch (e) {
    if (/\.delete$/.test(String(entry.action)) && e && (e.code === 'NOT_FOUND' || /NOT_FOUND/.test(String(e.message || '')))) {
      return { ok: true, alreadyDone: true };
    }
    const code = String((e && e.code) || '');
    if (entry.action === 'receipts.upload' && opts.manual && code === 'RECEIPT_BASE_MISMATCH'
      && Array.isArray(entry.predecessorOpIds) && entry.predecessorOpIds.length) {
      /* 수동 재시도에서만, 증명된 전임 작업 A의 커밋을 조회해 B의 baseFileId를 갱신한 뒤 B를 한 번만 올린다. */
      const newBase = await reconcileReceiptPredecessor(entry, payload.expenseId);
      if (!newBase) {
        const err = new Error('영수증 기준 파일이 서버와 다릅니다(이전 작업 확인 실패). 다른 기기에서 변경됐을 수 있습니다.');
        err.code = 'RECEIPT_BASE_MISMATCH';
        throw err;
      }
      sendPayload = Object.assign({}, sendPayload, { baseFileId: newBase, mode: 'replace', opId: entry.opId });
      res = await api.post(entry.action, sendPayload);
    } else {
      throw e;
    }
  }
  /* v0.4.11 2차 보완: ID 없는 회원 신규 생성의 성공(중복 응답·재시도 포함)은 임시ID→서버ID를 영속·치환한다. */
  if ((entry.action === 'members.save' || entry.action === 'members.v2.save') && !(payload && payload.id) && res && res.id) {
    const tempId = payload && payload.tempId ? String(payload.tempId) : '';
    if (tempId) applyMemberIdentityMapping(tempId, String(res.id), { opId: entry.opId });
  }
  if (entry.action === 'receipts.upload') {
    /* 응답을 검증하기 전에는 메타·캐시·pending 상태를 절대 바꾸지 않는다. */
    validateReceiptAck(entry, res);
    const expenseId = payload.expenseId;
    const cur = store.expenses().find((e) => e.id === expenseId);
    const prev = (cur && cur.receipt) || {};
    const pendingOpId = prev.pendingOpId ? String(prev.pendingOpId) : '';
    /* 뒤에 대기 중인 교체 B가 있으면 이 작업 A는 B의 pending 상태를 건드리지 않는다. */
    const newerPending = !!(prev.pending && pendingOpId && pendingOpId !== entry.opId);
    const oldId = prev.id ? String(prev.id) : '';
    if (cur && !newerPending) {
      const nextReceipt = Object.assign({}, prev, {
        id: res.fileId, uploaded: true, localOnly: false, pending: false,
        width: prev.width || payload.width || null,
        height: prev.height || payload.height || null,
        bytes: prev.bytes || payload.bytes || (receiptBlob ? receiptBlob.size : null),
        capturedAt: prev.capturedAt || payload.capturedAt || null,
        ocr: prev.ocr || payload.ocr || null,
      });
      delete nextReceipt.pendingOpId; delete nextReceipt.prevFileId;
      store.attachReceipt(expenseId, nextReceipt);
    } else if (cur && newerPending) {
      /* A 완료 시점에 B가 아직 대기 중: B의 pending 플래그·메타·이미지는 보존하고
         서버 참조만 A의 새 파일로 갱신한다. B의 baseFileId는 A의 새 파일로 이어 준다. */
      const nextReceipt = Object.assign({}, prev, { id: res.fileId, uploaded: true, localOnly: false, prevFileId: res.fileId });
      store.attachReceipt(expenseId, nextReceipt);
      const prevIds = [oldId, payload.baseFileId != null ? String(payload.baseFileId) : '', prev.prevFileId ? String(prev.prevFileId) : ''];
      reconcileReceiptSuccessor(expenseId, entry.opId, res.fileId, prevIds);
    }
    try { await idb.put(receiptCacheKey(expenseId, { id: res.fileId }), receiptBlob); } catch (e) {}
    /* 이 작업이 소유한 대기 이미지와, 이 작업이 대체해 온 앞선 pending 이미지들을 정리한다. */
    const dropKeys = new Set();
    dropKeys.add(entry.imageKey || pendingReceiptImageKey(expenseId, entry.opId));
    (entry.supersededImageKeys || []).forEach((k) => { if (k) dropKeys.add(k); });
    for (const k of dropKeys) { try { await idb.del(k); } catch (e) {} }
    if (!newerPending) { try { await idb.del(pendingReceiptImageKey(expenseId)); } catch (e) {} }
    /* 교체 확정: 구 파일 캐시(파일ID 포함 키)를 무효화한다. 다른 기기는 새 fileId 키로 받는다. */
    const oldIds = new Set();
    if (oldId && oldId !== res.fileId) oldIds.add(oldId);
    if (res.replacedFileId && res.replacedFileId !== res.fileId) oldIds.add(String(res.replacedFileId));
    if (payload.baseFileId && String(payload.baseFileId) !== res.fileId) oldIds.add(String(payload.baseFileId));
    for (const oid of oldIds) {
      try { await idb.del(receiptCacheKey(expenseId, { id: oid })); } catch (e) {}
    }
    if (oldIds.size) { try { await idb.del(String(expenseId)); } catch (e) {} }
    /* v0.4.11 2차 보완: 구 파일 정리 실패는 업로드 성공과 분리해 수동 정리 대기 작업으로 보존한다. */
    const pendingCleanup = res && Array.isArray(res.pendingCleanup) ? res.pendingCleanup : [];
    if (res && (res.cleanupFailed || pendingCleanup.length)) {
      ensureReceiptCleanupTask(expenseId, cur ? (cur.vendor || '') : (payload.summary || ''));
    } else {
      clearReceiptCleanupTask(expenseId);
    }
    if (sheet.hidden && ui.tab === 'expense') render();
  }
  return { ok: true, result: res, fileId: res && res.fileId };
}

function markOutboxFailure(entry, err) {
  entry.attempts = (Number(entry.attempts) || 0) + 1;
  entry.lastAttemptAt = new Date().toISOString();
  entry.lastError = (err && (err.message || err.code)) || '전송 실패';
  return entry;
}
/** v0.4.11 보완: 서버가 더 최신 저장을 갖고 있어 거절된 편집을 충돌 상태로 보존한다. */
function markOutboxConflict(entry, err) {
  entry.attempts = (Number(entry.attempts) || 0) + 1;
  entry.lastAttemptAt = new Date().toISOString();
  entry.conflict = true;
  entry.conflictAt = entry.lastAttemptAt;
  entry.lastError = '충돌: 서버에 더 최신 저장이 있어 이 편집은 반영하지 않았습니다. 내용을 확인해 주세요.';
  return entry;
}

/** 대기 기록을 순서대로 전부 보낸다(수동 전체 재시도). 성공한 것만 목록에서 지우고 충돌 건은 성공 건수에서 제외한다. */
async function flushOutbox() {
  if (!CONNECTED || !api) return 0;
  return runInBackgroundTask(async () => {
    let done = 0;
    const seen = new Set();
    while (true) {
      const list = readOutbox();
      const entry = list.find((x) => !seen.has(x.id) && !x.conflict);
      if (!entry) break;
      seen.add(entry.id);
      /* 의존 지출 저장이 아직 남아 있으면(충돌 포함) 영수증은 보내지 않는다. */
      if (entry.action === 'receipts.upload') {
        const dep = list.find((x) => x.action === 'expenses.save' && String(x.payload && x.payload.id) === String(entry.payload.expenseId));
        if (dep) continue;
      }
      const res = await transmitOutboxEntry(entry.id, entry.opId, { manual: true });
      if (res && res.ok) { done += 1; continue; }
      if (res && res.conflict) continue; /* 충돌 보존·성공 건수 제외 */
      break;
    }
    updateSyncStatus();
    return done;
  });
}

/** 개별 재시도(수동). 영수증이면 같은 지출의 대기 중 expenses.save를 먼저 보낸다(의존성 보존). */
async function retryOutboxEntry(id) {
  if (!CONNECTED || !api) return { ok: false, error: '연결 설정이 없습니다' };
  return runInBackgroundTask(async () => {
    let list = readOutbox();
    let entry = list.find((x) => x.id === id);
    if (!entry) return { ok: false, error: '미전송 기록을 찾을 수 없습니다' };
    if (entry.action === 'receipts.upload') {
      const dep = list.find((x) => x.action === 'expenses.save' && String(x.payload && x.payload.id) === String(entry.payload.expenseId));
      if (dep) {
        const dres = await transmitOutboxEntry(dep.id, dep.opId, { manual: true });
        if (!dres || !dres.ok) return { ok: false, error: (dres && dres.error) || '전송 실패' };
        list = readOutbox();
        entry = list.find((x) => x.id === id);
        if (!entry) return { ok: true };
      }
    }
    const res = await transmitOutboxEntry(entry.id, entry.opId, { manual: true });
    if (res && res.ok) return Object.assign({ ok: true }, res);
    return { ok: false, conflict: !!(res && res.conflict), stale: !!(res && res.stale), error: (res && res.error) || '전송 실패' };
  });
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
    /* 진행 중인 백그라운드 쓰기만 기다린다. 실패·중단 대기 항목은 자동 재시도하지 않는다(v0.4.11). */
    await waitForBackground();
    const data = await api.post('state', {});
    /* 서버의 리비전 상태를 기기 카운터에 합쳐 다음 저장이 더 높은 rev를 쓰게 한다. */
    syncOpRevs(data && data.settings && data.settings.opState);
    if (readOutbox().length) {
      /* 아직 서버에 못 보낸 기기 변경(강제 종료 복구 포함)이 있으면 서버 상태로 덮지 않는다. */
      noteServerSuccess();
      syncBusy = false;
      updateSyncStatus();
      return false;
    }
    const next = mapServerState(data, store.state);
    if (next.settings) delete next.settings.opState;
    store.replaceState(next);
    ensureTreasurerSession();
    syncPeriodsWithLedgerYear();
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
/* 통장·체크카드 알림 처리 (v0.4.13)                                  */
/* ------------------------------------------------------------------ */

/** 설정에 저장된 계좌·체크카드 식별번호를 파서 옵션으로 넘긴다. */
function bankAlertOpts(extra = {}) {
  const cfg = (typeof CONN !== 'undefined' && CONN) || bootConfig();
  return Object.assign({
    accountLast4: normalizeAccountLast4(cfg.bankAccountLast4),
    cardLast4: cfg.cardLast4List,
  }, extra);
}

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
  if (res.payments && res.payments.length) res.payments.forEach((p) => serverWriteInBackground('payments.save', p));
  else if (res.payment) serverWriteInBackground('payments.save', res.payment);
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
    toast(res.alert && res.alert.cardLast4
      ? `카드 결제 ${money(res.alert.amount)}을 지출에 등록했습니다`
      : `출금 ${money(res.alert.amount)}을 지출에 등록했습니다`);
  }
  render();
  return res;
}

/** 네이티브 브리지 또는 수동 입력 원문 하나를 받아 반영한다. */
async function processBankAlertInput(input, opts = {}) {
  const parsed = parseBankAlert(input, Object.assign(bankAlertOpts(), opts));
  if (!parsed) return { status: 'ignored', reason: 'not-bank-or-card-or-format' };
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
  return (typeof window !== 'undefined' && (window.BluePocketNative || window.BluepocketNative || window.AndroidBridge)) || null;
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

/** 안드로이드 앱 임시 촬영 캐시(cacheDir/capture)를 비운다. 갤러리에는 아무것도 저장되지 않는다. */
function clearNativeCaptureCache() {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.clearCaptureCache !== 'function') return;
  try { bridge.clearCaptureCache(); } catch (e) {}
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
  if (outbox > 0) return { kind: 'pending', text: `동기화 대기 ${outbox}건 · 설정에서 재시도해 주세요` };
  if (ui.sync.outboxError) return { kind: 'error', text: `미전송 기록 오류 · ${ui.sync.outboxError}` };
  if (ui.sync.status === 'connecting') return { kind: 'syncing', text: '구글 시트 연결 중…' };
  if (ui.sync.status === 'error') return { kind: 'error', text: `시트 연결 오류 · ${ui.sync.error || '기기 저장 사용 중'}` };
  /* v0.4.10: 동기화 완료는 조용히 숨긴다(마지막 동기화 시각은 설정 > 구글 시트 연결). */
  if (ui.sync.status === 'connected') return { kind: 'done', text: '' };
  return { kind: 'local', text: '' };
}

function settingsSyncLabel() {
  if (!CONNECTED) return '연결 전 (샘플/로컬)';
  const info = syncStatusInfo();
  if (info.kind === 'done') return `구글 시트 연결됨${ui.sync.lastSync ? ' · 마지막 동기화 ' + ui.sync.lastSync : ''}`;
  if (info.text) return info.text;
  return ui.sync.status === 'connected' ? `구글 시트 연결됨${ui.sync.lastSync ? ' · 마지막 동기화 ' + ui.sync.lastSync : ''}` : '연결 중…';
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
  refreshOutboxUI();
}

function outboxBadgeClass(kind) {
  return kind === 'payment' ? 'badge-pos' : (kind === 'expense' ? 'badge-neg' : (kind === 'receipt' ? 'badge-accent' : 'badge-muted'));
}
function renderOutboxListHtml() {
  const list = readOutbox();
  if (!list.length) return '<div class="empty">미전송 기록이 없습니다.</div>';
  return list.map((e) => `
    <div class="outbox-row" data-outbox-id="${esc(e.id)}">
      <div class="outbox-main">
        <span class="outbox-top">
          <span class="badge ${outboxBadgeClass(e.kind)}">${esc(e.kindLabel || '전송')}</span>
          ${e.conflict ? '<span class="badge badge-warn">충돌</span>' : ''}
          ${e.amount != null && Number.isFinite(Number(e.amount)) ? `<b class="num outbox-amt">${money(e.amount)}</b>` : ''}
          <span class="hint">${esc(fmtStamp(e.at))}</span>
        </span>
        <span class="outbox-sub">${esc(e.summary || '')}${e.attempts ? ` · 시도 ${e.attempts}회` : ''}${e.lastError ? ` · <span class="neg">${esc(e.lastError)}</span>` : ''}</span>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-action="retry-outbox" data-id="${esc(e.id)}">${e.conflict ? '충돌 확인' : '재시도'}</button>
    </div>`).join('');
}
function refreshOutboxUI() {
  const list = readOutbox();
  const countEl = document.getElementById('outbox-count');
  if (countEl) countEl.textContent = list.length ? `${list.length}건` : '없음';
  const summaryEl = document.getElementById('outbox-acc-state');
  const conflictCount = list.filter((x) => x.conflict).length;
  if (summaryEl) summaryEl.textContent = list.length
    ? `미전송 ${list.length}건${conflictCount ? ` · 충돌 ${conflictCount}건` : ''} · 실패 사유 확인 후 재시도`
    : '없음 · 모두 전송됨';
  const listEl = document.getElementById('outbox-list');
  if (listEl) listEl.innerHTML = renderOutboxListHtml();
  const allBtn = document.getElementById('outbox-flush-all');
  if (allBtn) allBtn.disabled = !list.length;
  const flushBtn = document.getElementById('outbox-flush-btn');
  if (flushBtn) flushBtn.textContent = `대기 쓰기 ${list.length}건 서버로 보내기`;
}

function renderBanners() {
  const bits = [];
  if (!CONNECTED) {
    bits.push(`<div class="callout warn status-banner">${ic(I.info)}<div><b>구글 시트 연결 전</b> · 샘플 데이터로 보이고 있습니다. 설정에서 Apps Script 주소와 총무 토큰을 넣어 주세요.</div></div>`);
  } else if (ui.sync.status === 'error') {
    bits.push(`<div class="callout danger status-banner">${ic(I.alert)}<div><b>시트 연결 오류</b> · ${esc(ui.sync.error)} 기기 캐시로 계속 볼 수 있습니다.</div></div>`);
  }
  if (CONNECTED && ui.sync.outboxError) {
    bits.push(`<div class="callout danger status-banner">${ic(I.alert)}<div><b>미전송 기록 보관 오류</b> · ${esc(ui.sync.outboxError)}</div></div>`);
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
  return store.exemptionBadgeLabels(m).map((l) => `<span class="badge badge-muted">${esc(l)}</span>`).join('');
}

/** 직책(파란색 badge-accent) → 파트(틸 badge-part) 순서 배지 */
function memberRoleBadges(m) {
  const tokens = memberRoleTokens(m);
  if (!tokens.length) return '';
  return `<span class="member-roles">${tokens.map((t) => `<span class="badge ${roleTokenKind(t) === 'position' ? 'badge-accent' : 'badge-part'}">${esc(t)}</span>`).join('')}</span>`;
}

/** 멤버 추가/수정 모달의 직책·파트 다중 선택 칩 */
function roleEditorHtml(m) {
  const treasurer = !!(m && m.treasurer);
  const tokens = memberRoleTokens(m || { role: '', treasurer: false }).filter((t) => t !== '총무');
  const options = [...ROLE_POSITIONS.filter((t) => t !== '총무'), ...ROLE_PARTS];
  const customs = tokens.filter((t) => !options.includes(t));
  const chips = [];
  if (treasurer) chips.push('<button type="button" class="role-chip role-position on" data-token="총무" disabled aria-pressed="true" title="총무 권한은 인수인계로만 바뀝니다">총무</button>');
  options.forEach((t) => {
    const on = tokens.includes(t);
    chips.push(`<button type="button" class="role-chip ${roleTokenKind(t) === 'position' ? 'role-position' : 'role-part'} ${on ? 'on' : ''}" data-action="role-chip" data-token="${esc(t)}" aria-pressed="${on}">${esc(t)}</button>`);
  });
  customs.forEach((t) => chips.push(`<button type="button" class="role-chip role-part on" data-action="role-chip" data-token="${esc(t)}" data-custom="1" aria-pressed="true">${esc(t)}</button>`));
  return `<div class="field role-field" data-role-editor>
    <label>직책·파트 <span class="hint">여러 개 선택 가능 · 직책 → 파트 순서로 표시</span></label>
    <div class="role-chips" role="group" aria-label="직책·파트 선택">${chips.join('')}</div>
    <div class="role-custom-row">
      <input type="text" id="member-role-custom" data-role-custom-input placeholder="직접 입력" autocomplete="off">
      <button type="button" class="btn btn-ghost btn-sm" data-action="role-add-custom">추가</button>
    </div>
  </div>`;
}
function readRoleTokensFromForm(form) {
  return Array.from(form.querySelectorAll('.role-chip[data-action="role-chip"].on')).map((b) => b.dataset.token).filter(Boolean);
}

function rosterMembers() {
  return store.members()
    .filter((m) => !store.isSystemMember(m) && (m.status === 'active' || m.status === 'left' || m.status === 'pending'))
    .sort((a, b) => (a.status === 'left' ? 1 : 0) - (b.status === 'left' ? 1 : 0) || String(a.id).localeCompare(String(b.id)));
}

function renderMembers() {
  const list = rosterMembers();
  const active = list.filter((m) => m.status === 'active');
  const nowPeriod = currentCalendarPeriod();
  const exemptNow = active.filter((m) => store.isExemptForPeriod(m, nowPeriod));
  const otherIncome = store.otherIncomeSummary();
  const legacy = serverIsLegacy();
  return `
    ${renderBanners()}
    <section class="section">
      <div class="section-head members-head"><h2>회원명단</h2></div>
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">활동 회원</div><div class="stat-value num">${active.length}명</div></div>
        <div class="stat"><div class="stat-label">이번 달 면제</div><div class="stat-value num">${exemptNow.length}명</div></div>
        <button type="button" class="stat" data-action="open-dues-info" aria-label="이번 달 회비 규칙·금액 변경·변경 로그 보기"><div class="stat-label">이번 달 회비</div><div class="stat-value num">${money(store.duesForPeriod(nowPeriod))}</div></button>
      </div>
    </section>
    ${legacy ? `<div class="callout warn status-banner">${ic(I.info)}<div>새 백엔드(v0.4.11) 배포 전까지 면제 기간·회비 변경은 이 기기에 보관되고, 배포 후 시트로 전송됩니다.</div></div>` : ''}
    <section class="section">
      <details class="acc members-acc" data-members-acc open>
        <summary>
          <span class="acc-sum-main">
            <span class="acc-sum-title">회원 목록 <span class="hint">활동 중 ${active.length}명 · 전체 ${list.length}명</span></span>
            <span class="acc-sum-state">눌러서 가입일·면제·납부 기록 · 접으면 기타입금만 보기</span>
          </span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner members-acc-inner">
          ${list.length ? list.map((m) => {
            const sum = store.memberPaymentSummary(m.id);
            const left = m.status === 'left';
            const hasLogs = (m.changeLogs || []).length > 0;
            return `<div class="row member-row" data-id="${esc(m.id)}">
              <button type="button" class="member-main row-main" data-action="member-detail" data-id="${esc(m.id)}">
                <span class="row-title"><span class="member-name">${esc(m.name)}</span>${memberRoleBadges(m)}${left ? '<span class="badge badge-muted">비활성</span>' : ''}${m.status === 'pending' ? '<span class="badge badge-warn">승인 대기</span>' : ''}${memberExemptionBadge(m)}</span>
                <span class="row-sub"><span>가입 ${fmtDate(m.joined)}</span><span>납부 ${money(sum.total)}</span></span>
              </button>
              ${hasLogs ? `<button type="button" class="icon-btn icon-btn-sm member-log-btn" data-action="member-logs" data-id="${esc(m.id)}" aria-label="변경 로그" title="변경 로그">${ic(I.note)}</button>` : ''}
              ${ic(I.chevR, 'row-chev')}
            </div>`;
          }).join('') : '<div class="empty">등록된 회원이 없습니다.</div>'}
        </div>
      </details>
      <div class="card other-income-card">
        <div class="row other-income-row" data-id="${esc(OTHER_INCOME_MEMBER_ID)}">
          <button type="button" class="member-main row-main other-income-main" data-action="member-history" data-id="${esc(OTHER_INCOME_MEMBER_ID)}" aria-label="기타입금 입금 기록 보기">
            <span class="row-title"><span class="member-name">기타입금</span><span class="badge badge-muted">회비 외</span></span>
            <span class="row-sub"><span>총 ${otherIncome.count}건</span><span>이자·당첨금·캐시백 등</span></span>
          </button>
          <span class="row-amount ${otherIncome.total > 0 ? 'pos' : 'zero'} num">+${fmtWon(otherIncome.total)}</span>
          ${ic(I.chevR, 'row-chev')}
        </div>
      </div>
    </section>`;
}

function exemptionFieldsHtml(m) {
  const e = store.exemptionOf(m);
  const extras = Array.isArray(m && m.exemptPeriods) ? m.exemptPeriods : [];
  const extrasText = extras.map((r) => (r.to ? `${r.from}~${r.to}` : `${r.from}~`)).join(', ');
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
      ${extras.length ? `<span class="hint" id="mem-exempt-extras">추가 면제 구간: ${esc(extrasText)} 면제</span>` : ''}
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
      <div class="member-detail-roles">${memberRoleBadges(m) || '<span class="hint">직책·파트 없음</span>'}${m.status === 'left' ? '<span class="badge badge-muted">비활성</span>' : ''}</div>
      <div class="field-row">
        <div class="field"><label for="mem-name">이름</label><input type="text" id="mem-name" name="name" value="${esc(m.name)}" required></div>
        <div class="field"><label for="mem-joined">가입일</label><input type="date" id="mem-joined" name="joined" value="${esc(String(m.joined || '').slice(0, 10))}" required></div>
      </div>
      ${roleEditorHtml(m)}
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
      <div class="field"><label for="new-member-joined">가입일</label><input type="date" id="new-member-joined" name="joined" value="${currentCalendarPeriod()}-01" required>
        <span class="hint">가입일이 속한 달부터 정기회비 대상이 됩니다.</span></div>
      ${roleEditorHtml(null)}
      <div class="field"><label for="new-member-memo">메모</label><input type="text" id="new-member-memo" name="note"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">회원 추가</button><button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button></div>
    </form>`;
  openSheet('회원 추가', html, { kind: 'member-add' });
}

/** 회원 변경 로그 모달(로그가 있는 멤버만 메모장 아이콘으로 연다) */
function openMemberLogsSheet(memberId) {
  const m = store.memberById(memberId);
  if (!m) return;
  const logs = store.normalizeChangeLogs(m.changeLogs).slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const rows = logs.length ? logs.map((g) => `<div class="hist-row member-log-row">
      <span class="hist-label">${esc(fmtStamp(g.at) || '—')}</span>
      <span class="hist-date">${esc(g.text)}</span>
    </div>`).join('') : '<div class="empty">기록된 변경이 없습니다.</div>';
  openSheet(`${m.name} 변경 로그`, `<div class="hist-list">${rows}</div>
    <button type="button" class="btn btn-ghost btn-block" data-action="close-sheet" style="margin-top:14px">닫기</button>`, { kind: 'member-logs', id: m.id });
}

/** 서버 members.save(members.v2.save)에 보낼 멤버 모양 */
function memberServerPayload(m) {
  const payload = {
    id: m.id, name: m.name, joined: m.joined, role: m.role || '멤버', note: m.note || '',
    exemptRegular: !!m.exemptRegular, exemptFrom: m.exemptFrom || null, exemptTo: m.exemptTo || null,
    exemptPeriods: Array.isArray(m.exemptPeriods) ? m.exemptPeriods : [],
    exemptCell: store.exemptionCell(m),
  };
  /* v0.4.11 보완: 전송 직전에도 같은 필터를 적용해 옛 파트 로그가 서버로 돌아가지 않게 한다. */
  if (Array.isArray(m.changeLogs) && m.changeLogs.length) {
    const filtered = store.sanitizeMemberChangeLogs(m.changeLogs).entries.slice(-200);
    if (filtered.length) payload.changeLogs = filtered;
  }
  return payload;
}

function openDuesChangeSheet() {
  const rules = store.duesRules();
  const last = rules[rules.length - 1];
  const nowPeriod = currentCalendarPeriod();
  const cur = store.duesForPeriod(nowPeriod);
  const html = `
    <form data-form="dues-change">
      <div class="kv"><dt>지금 정기회비</dt><dd class="num">${money(cur)}</dd></div>
      <div class="kv"><dt>이미 예정된 변경</dt><dd>${last && last.from > nowPeriod ? `${esc(last.from)}부터 ${money(last.amount)}` : '없음'}</dd></div>
      <div class="divider"></div>
      <div class="field-row">
        <div class="field"><label for="dues-amount">새 정기회비(원)</label><input type="number" id="dues-amount" name="amount" min="1" step="1" inputmode="numeric" value="${cur}" required></div>
        <div class="field"><label for="dues-from">적용 시작월</label><input type="month" id="dues-from" name="from" value="${esc((last && last.from > nowPeriod) ? last.from : nowPeriod)}${''}" required></div>
      </div>
      <p class="hint" style="margin:-4px 0 10px">지정한 달부터 새 금액이 적용되고, 그 전 달 계산은 그대로입니다. 이미 예정된 변경이 있으면 그 달 이후나 같은 달을 골라 주세요.</p>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary">금액 변경</button>
        <button type="button" class="btn btn-ghost" data-action="close-sheet">취소</button>
      </div>
    </form>`;
  openSheet('정기회비 변경', html, { kind: 'dues-change' });
}

/** v0.4.10~: 정기회비 규칙·금액 변경·변경 로그는 회원명단 '이번 달 회비' 요약 카드에서 연다. */
function openDuesInfoSheet() {
  const rules = store.duesRules();
  const logs = store.duesChangeLog();
  const nowPeriod = currentCalendarPeriod();
  const cur = store.duesForPeriod(nowPeriod);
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
  const html = `<div class="dues-info-head">
      <div class="kv"><dt>${nowPeriod.slice(0, 4)}년 ${Number(nowPeriod.slice(5))}월 정기회비</dt><dd class="num dues-info-amt">${money(cur)}</dd></div>
    </div>
    <div class="card">
      <div class="dues-rule-head"><span>적용 시작월</span><span>월 정기회비</span></div>
      ${ruleRows}
      <div class="divider"></div>
      <div class="dues-subhead">변경 로그</div>
      ${logRows}
    </div>
    <div class="btn-row" style="margin-top:12px">
      <button type="button" class="btn btn-primary btn-sm" data-action="edit-dues">금액 변경</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="close-sheet">닫기</button>
    </div>`;
  openSheet('이번달회비', html, { kind: 'dues-info' });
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
  syncPeriodsWithLedgerYear();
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
  view.querySelectorAll('details.acc, details.acc-outbox').forEach((d) => {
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

const PERIOD_KEY_BY_TAB = { home: 'homePeriod', dues: 'duesPeriod', expense: 'expensePeriod' };
/** 다른 월 기반 탭에 들어가면 항상 현재 달력 월로 맞춘다(활성 탭 안에서의 월 이동은 유지). */
function resetTabPeriod(tab) {
  const key = PERIOD_KEY_BY_TAB[tab];
  if (key) ui[key] = currentCalendarPeriod();
}
function goTab(tab, opts = {}) {
  if (!TABS.includes(tab)) return;
  const changed = ui.tab !== tab;
  ui.tab = tab;
  if (changed && !(opts && opts.keepPeriod)) resetTabPeriod(tab);
  render();
  window.scrollTo(0, 0);
}

function monthPeriodKey(scope) { return scope === 'home' ? 'homePeriod' : (scope === 'dues' ? 'duesPeriod' : 'expensePeriod'); }
/** 유효 기간(장부 연도 1~12월) 안에서만 월을 옮긴다. 옮겼으면 true. */
function shiftMonthPeriod(scope, dir) {
  const keyP = monthPeriodKey(scope);
  const p = String(ui[keyP] || '');
  const y = Number(p.slice(0, 4)); const m = Number(p.slice(5, 7));
  if (!(y >= 2000 && y <= 2999) || !(m >= 1 && m <= 12)) return false;
  const ly = currentLedgerYear();
  if (ly != null && y !== ly) return false;
  if (dir < 0 && m <= 1) return false;
  if (dir > 0 && m >= 12) return false;
  const nm = m + dir;
  ui[keyP] = `${y}-${String(nm).padStart(2, '0')}`;
  return true;
}

/** v0.4.11 보완: 장부 연도가 바뀌면(동기화로 새 연도 장부를 받으면) 장부 연도 밖 기간을 현재 달력 월로 맞춘다.
 *  같은 장부 연도 안에서 사용자가 의도적으로 옮긴 기간은 그대로 둔다. 장부 연도가 없으면 임의 보정하지 않는다. */
function syncPeriodsWithLedgerYear() {
  const ly = currentLedgerYear();
  if (ly == null) return false;
  let changed = false;
  ['homePeriod', 'duesPeriod', 'expensePeriod'].forEach((k) => {
    if (String(ui[k] || '').slice(0, 4) !== String(ly)) { ui[k] = currentCalendarPeriod(); changed = true; }
  });
  return changed;
}

function monthNav(scope) {
  const p = scope === 'home' ? ui.homePeriod : (scope === 'dues' ? ui.duesPeriod : ui.expensePeriod);
  const m = Number(p.slice(5));
  const yLabel = /^\d{4}/.test(String(p)) ? p.slice(0, 4) : '';
  return `<div class="month-nav month-nav-mini" data-month-nav="${scope}">
    <button type="button" class="icon-btn icon-btn-sm" data-action="month" data-scope="${scope}" data-dir="-1" ${m > 1 ? '' : 'disabled'} aria-label="이전 달">${ic(I.chevL)}</button>
    <div class="month-nav-label">${yLabel ? `${yLabel}년 ` : ''}${m}월</div>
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
        <div class="mflow-row mflow-carry"><span class="mflow-m">전년도이월</span><span class="mflow-in">—</span><span class="mflow-out">—</span><span class="mflow-bal num">${fmtWon(c.carryover)}</span></div>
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
  /* v0.4.11: 정기 + 비정기(행사 연동 포함) + 기타수입(M00)까지 실제 납부일 기준으로 모두 합산한다.
     홈 총수입·월수입과 같은 기준(paidAt, 배분 중복 합산 없음)이라 1원 단위로 일치한다. */
  const yearDuesIncome = store.incomeForYear(period.slice(0, 4));
  const monthDuesIncome = store.incomeForPeriod(period);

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
        <details class="acc dues-members-acc" data-dues-members-acc>
          <summary>
            <span class="acc-sum-main"><span class="acc-sum-title">회원별 납부 현황 <span class="hint">${sum.rows.length}명</span></span><span class="acc-sum-state">눌러서 회원별 납부 보기</span></span>
            ${ic(I.chevD, 'acc-chev')}
          </summary>
          <div class="acc-inner">
            <div class="dues-list">
              ${sum.rows.map((r) => `<button type="button" class="dues-member dues-member-btn" data-action="member-history" data-id="${esc(r.member.id)}">
                <span class="dm-name">${esc(r.member.name)} <small>${esc(memberRoleLabel(r.member))}</small></span>
                ${statusBadge(r.status)}
                <span class="dm-amt num">${r.status !== 'exempt' && r.allocated ? fmtWon(r.allocated) : ''}</span>
              </button>`).join('') || '<div class="empty">이 달 대상 멤버가 없습니다.</div>'}
            </div>
          </div>
        </details>
      </div>
    </section>

    ${renderUnmatchedCard()}

    ${renderEventsSection()}

    <section class="section">
      <div class="section-head"><h2>이 달 입금 기록</h2><span class="hint">${payments.length}건</span></div>
      <div class="card">
        ${payments.length ? payments.map((p) => {
          const m = store.memberById(p.memberId);
          const otherIncomePayment = store.isOtherIncomePayment(p);
          const kindBadge = p.kind === 'special' ? '비정기' : (p.kind === 'other' ? (otherIncomePayment ? '기타수입' : '비정기') : '정기');
          const label = otherIncomePayment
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
              <button type="button" class="icon-btn icon-btn-sm" data-action="delete-payment" data-id="${esc(p.id)}" aria-label="삭제">${ic(I.trash)}</button>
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
         <span>${e.receipt.pending ? '드라이브 업로드 중…' : (e.receipt.uploaded === false ? '기기에만 저장됨' : '영수증 보기')}</span>
       </button>`
    : '';
  const memoText = visibleMemo(e.memo);
  /* v0.4.11: 지출 카드는 기본 접힘 아코디언 — 사용처·구분 배지·날짜·총액만 보이고
     탭하면 품목/옵션/할인·영수증·수정/삭제가 펼쳐진다. 카드마다 독립 토글. */
  const open = !!ui.expOpen[e.id];
  return `<div class="card exp-card ${open ? 'is-open' : 'is-collapsed'}" id="exp-${esc(e.id)}" data-exp-id="${esc(e.id)}">
    <button type="button" class="exp-head exp-toggle" data-action="toggle-expense" data-id="${esc(e.id)}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="exp-body-${esc(e.id)}">
      <span class="exp-head-main">
        <span class="exp-vendor">${esc(e.vendor)} ${expenseCategoryBadge(e)}</span>
        <span class="exp-meta"><span>${fmtDate(e.date)}</span></span>
      </span>
      <span class="exp-total num">${money(store.expenseTotal(e))}</span>
      ${ic(I.chevD, 'exp-chev')}
    </button>
    <div class="exp-body" id="exp-body-${esc(e.id)}" ${open ? '' : 'hidden'}>
      ${e.needsDetails ? '<div class="exp-flag-line"><span class="badge badge-warn">영수증/용도 미입력</span></div>' : ''}
      ${memoText ? `<div class="exp-memo-line">${esc(memoText)}</div>` : ''}
      <div class="items">${menus}${extras}</div>
      <div class="exp-foot">
        ${receipt}
        <div class="exp-actions">
          <button type="button" class="icon-btn icon-btn-sm" data-action="edit-expense" data-id="${esc(e.id)}" aria-label="수정">${ic(I.edit)}</button>
          <button type="button" class="icon-btn icon-btn-sm" data-action="delete-expense" data-id="${esc(e.id)}" aria-label="삭제">${ic(I.trash)}</button>
        </div>
      </div>
    </div>
  </div>`;
}

function setExpenseCardOpen(id, open) {
  ui.expOpen[id] = !!open;
  const cards = Array.from(document.querySelectorAll('.exp-card'));
  const card = cards.find((c) => c.dataset.expId === String(id));
  if (!card) return;
  const body = card.querySelector('.exp-body');
  const btn = card.querySelector('.exp-toggle');
  if (body) body.hidden = !open;
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  card.classList.toggle('is-open', !!open);
  card.classList.toggle('is-collapsed', !open);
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
    geminiModel: String(fd.get('geminiModel') || DEFAULT_OCR_MODEL).trim(),
  });
  CONN = next;
  return next;
}

/** v0.4.13: 계좌 식별번호(뒤 4자리)·체크카드 뒤 4자리 목록을 저장한다. */
function saveBankSettingsFromForm() {
  const form = document.querySelector('form[data-form="settings-bank"]');
  if (!form) return CONN;
  const fd = new FormData(form);
  const acctRaw = String(fd.get('bankAccountLast4') || '').trim();
  const acctDigits = acctRaw.replace(/[^0-9]/g, '');
  if (acctRaw && acctDigits.length !== 4) throw new Error('계좌 식별번호는 숫자 4자리로 입력해 주세요');
  const accountLast4 = acctDigits.length === 4 ? acctDigits : '8719';
  const cardRaw = String(fd.get('cardLast4List') || '');
  const parsed = parseCardLast4Input(cardRaw);
  if (parsed.invalid.length) {
    throw new Error(`체크카드 번호 뒤 4자리를 숫자로 입력해 주세요: ${parsed.invalid.slice(0, 3).join(', ')}`);
  }
  const next = setConfig({ bankAccountLast4: accountLast4, cardLast4List: parsed.list });
  CONN = next;
  return next;
}

function openMemberHistorySheet(memberId) {
  const id = String(memberId || '');
  const isOtherIncome = id === OTHER_INCOME_MEMBER_ID;
  const m = store.memberById(id);
  if (!m && !isOtherIncome) return;

  /* v0.4.12: 기타입금 — M00 멤버 행이 없어도 kind='other'의 시스템·미연결 입금을 모아 보여 준다.
     사용자 요청: 맨 위에 총액, 그 아래에 입금 날짜·내용·금액만 간단히(배분·미납 문구 없음). */
  if (isOtherIncome) {
    const sum = store.otherIncomeSummary();
    const cats = ['공연비', '기타수입'];
    const counts = {};
    cats.forEach((c) => { counts[c] = sum.logs.filter((l) => l.category === c).length; });
    const rows = sum.logs.map((p) => `<div class="hist-row other-hist-row" data-category="${esc(p.category)}">
        <span class="hist-label">${fmtDate(p.date)}</span>
        <span class="hist-date other-hist-desc">${p.memo ? esc(p.memo) + ' ' : ''}<span class="badge badge-muted other-cat-badge">${esc(p.category)}</span></span>
        <span class="hist-amt num">+${fmtWon(p.amount)}</span>
      </div>`).join('');
    const html = `
      <div class="hist-head other-hist-head">
        <span class="other-hist-label">기타입금 입금 기록</span>
        <b class="other-hist-total num">${money(sum.total)}</b>
        <div class="other-hist-sums">
          ${cats.map((c) => `<div class="other-hist-sum"><span>${c}</span><b class="num">${money(sum.categoryTotals[c] || 0)}</b></div>`).join('')}
        </div>
        <div class="cat-row other-filter-row" role="group" aria-label="기타입금 분류 필터">
          <button type="button" class="cat-chip other-filter-chip on" data-action="other-filter" data-filter="전체" aria-pressed="true">전체 <small>${sum.count}</small></button>
          ${cats.map((c) => `<button type="button" class="cat-chip other-filter-chip" data-action="other-filter" data-filter="${c}" aria-pressed="false">${c} <small>${counts[c]}</small></button>`).join('')}
        </div>
      </div>
      <div class="hist-list other-income-hist">
        ${sum.count ? rows + '<div class="empty" data-other-filter-empty hidden>해당 입금 기록이 없습니다.</div>' : '<div class="empty">입금 기록이 없습니다.</div>'}
      </div>
      <button type="button" class="btn btn-ghost btn-block" data-action="close-sheet" style="margin-top:14px">닫기</button>`;
    openSheet('입금 기록', html, { kind: 'history' });
    return;
  }

  const pays = store.payments().filter((p) => p.memberId === id)
    .sort((a, b) => String(b.paidAt).localeCompare(String(a.paidAt)));
  const total = pays.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const html = `
    <div class="hist-head"><div class="hist-title-row">
      <b>${esc(m.name)} 입금 기록</b><span class="hist-total num">${money(total)}</span>
    </div></div>
    <div class="hist-list">
      ${pays.length ? pays.map((p) => `<div class="hist-row">
        <span class="hist-label">${fmtDate(p.paidAt)}</span>
        <span class="hist-date"><span class="badge badge-muted">${p.kind === 'special' ? '비정기' : (p.kind === 'other' ? (store.isOtherIncomePayment(p) ? '기타수입' : '비정기') : '정기')}</span>${(p.allocations || []).length ? ' · ' + p.allocations.map((a) => esc(a.period)).join(', ') : ''}</span>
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
  const modelOpts = DEFAULT_OCR_MODELS;
  const currentModel = cfg.geminiModel || DEFAULT_OCR_MODEL;
  const modelList = Array.from(new Set([...modelOpts, currentModel]));
  const ocrState = cfg.geminiApiKey ? `키 설정됨 · ${currentModel}` : '키 없음';
  const acctLast4 = normalizeAccountLast4(cfg.bankAccountLast4);
  const acctLabel = accountLabel(acctLast4);
  const cardList = Array.isArray(cfg.cardLast4List) ? cfg.cardLast4List : [];
  const bankState = n.available ? (n.notificationAccess ? '알림 접근 허용 · 자동 반영' : '알림 접근 권한 필요') : '웹 수동 입력';
  const cardState = cardList.length ? `체크카드 ${cardList.length}개` : '체크카드 없음';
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
          ${legacy ? `<div class="callout warn" style="margin-bottom:10px">${ic(I.info)}<div>서버 백엔드가 구버전입니다. 새 백엔드(v0.4.11)를 재배포하면 면제 기간·회비 변경·직책·파트가 시트에 저장됩니다.</div></div>` : ''}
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

      <details class="acc-outbox" data-acc="outbox" ${accOpen('outbox')}>
        <summary>
          <span class="acc-sum-main"><span class="acc-sum-title">미전송 기록 <span class="outbox-count" id="outbox-count">${readOutbox().length ? `${readOutbox().length}건` : '없음'}</span></span><span class="acc-sum-state" id="outbox-acc-state">${readOutbox().length ? `미전송 ${readOutbox().length}건 · 실패 사유 확인 후 재시도` : '없음 · 모두 전송됨'}</span></span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner">
          <p class="hint" style="margin:0 0 8px">서버에 반영되지 못한 기록입니다. 서버 성공이 확인된 것만 사라집니다. 영수증은 이미지와 연결 정보를 기기에 보관했다가 다시 보냅니다.</p>
          <div class="outbox-list" id="outbox-list">${renderOutboxListHtml()}</div>
          <div class="btn-row" style="margin-top:8px">
            <button type="button" class="btn btn-primary btn-sm" id="outbox-flush-all" data-action="flush-outbox" ${readOutbox().length ? '' : 'disabled'}>전체 재시도 (${readOutbox().length}건)</button>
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
          <span class="acc-sum-main"><span class="acc-sum-title">통장·체크카드 알림</span><span class="acc-sum-state">${esc(acctLabel)} · ${esc(cardState)} · ${esc(bankState)}${unmatched ? ` · 미확인 입금 ${unmatched}건` : ''}</span></span>
          ${ic(I.chevD, 'acc-chev')}
        </summary>
        <div class="acc-inner">
          <form data-form="settings-bank">
            <div class="field">
              <label for="bank-account-last4">계좌 식별번호 (뒤 4자리)</label>
              <input type="text" id="bank-account-last4" name="bankAccountLast4" value="${esc(acctLast4)}" inputmode="numeric" maxlength="4" placeholder="8719" autocomplete="off">
              <span class="hint">알림에 찍히는 입출금통장 번호 뒤 4자리입니다. 화면에는 <b>${esc(acctLabel)}</b>으로 보입니다.</span>
            </div>
            <div class="field">
              <label for="bank-card-last4">체크카드 번호 뒤 4자리 (1개 이상)</label>
              <textarea id="bank-card-last4" name="cardLast4List" rows="2" inputmode="numeric" placeholder="5371, 1234">${esc(formatCardLast4List(cardList))}</textarea>
              <span class="hint">쉼표·공백·줄바꿈으로 구분해 1개 이상 등록할 수 있습니다. 예: <b>5371, 1234</b> · 중복·공백은 자동으로 정리됩니다. 비우면 체크카드 알림은 처리하지 않습니다.</span>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">${ic(I.check)}알림 설정 저장</button>
          </form>
          <div class="divider"></div>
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
          ` : `<p class="hint" style="margin-bottom:8px">안드로이드 앱(APK)을 설치하면 알림 접근 권한을 켠 뒤 통장·체크카드 알림이 자동으로 들어옵니다. 아래에 붙여넣어 시험할 수도 있습니다.</p>`}
          <div class="divider"></div>
          <div class="field" style="margin-bottom:6px">
            <label for="bank-alert-text">알림 텍스트 수동 붙여넣기 / 테스트</label>
            <textarea id="bank-alert-text" rows="4" placeholder="입출금통장(8719) → 사용처&#10;출금 20,000원&#10;잔액 200,000원&#10;26. 12. 20.">${esc(ui.bankText)}</textarea>
            <span class="hint">${esc(acctLabel)} 입출금 또는 체크카드(${cardList.length ? cardList.join(', ') : '없음'}) 결제 알림만 처리합니다. 다른 통장·다른 카드·광고 알림은 무시됩니다.</span>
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
          <p class="hint" style="margin-top:8px">XLSX는 기존 장부와 같은 2시트(회비입금내역(전체)·사용내역) 양식입니다. 회비입금내역에는 <b>기타수입 (M00)</b> 열이 총금액 바로 앞에 들어가고, 수식에는 계산값이 함께 들어가 뷰어에서도 그대로 보입니다. 가져오기는 먼저 건수를 확인하고, 확인을 누를 때만 이 기기와 구글 시트에 복원합니다. 설정·토큰은 백업에 포함되지 않습니다.</p>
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

    <p class="version-foot">블루포켓 v0.4.13 · 총무 1인 전용</p>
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
    const p = parseBankAlert(ui.bankText, bankAlertOpts({ now: new Date() }));
    if (!p) ui.bankPreviewError = '설정된 통장·체크카드 알림이 아니거나 화살표·금액을 읽지 못했습니다.';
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

/** v0.4.10: 안드로이드 뒤로가기·웹 popstate 공용 처리. 모달이 있으면 최상단 모달을 닫고 true,
 *  없으면 '종료하시겠습니까?' 확인 모달(예/아니오)을 띄운다. */
function showExitConfirmSheet() {
  openSheet('종료', `<p class="confirm-text">종료하시겠습니까?</p>
    <div class="btn-row" style="margin-top:14px">
      <button type="button" class="btn btn-primary" data-action="exit-confirm-yes">예</button>
      <button type="button" class="btn btn-ghost" data-action="exit-confirm-no">아니오</button>
    </div>`, { kind: 'exit-confirm' });
}
window.__bpHandleBack = function () {
  try {
    if (sheet && !sheet.hidden) {
      closeSheet();
      return true;
    }
    showExitConfirmSheet();
    return true;
  } catch (e) { return false; }
};
window.addEventListener('popstate', () => {
  let handled = false;
  try { handled = typeof window.__bpHandleBack === 'function' ? !!window.__bpHandleBack() : false; } catch (e) { handled = false; }
  if (handled) { try { history.pushState({ bp: 'back-guard' }, ''); } catch (e) {} }
});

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

function payKindValueFromLabel(label) {
  return label === 'special' ? 'special' : (label === 'other' ? 'other' : (label === 'irregular' ? 'other' : 'regular'));
}
function payKindLabelOfExisting(existing) {
  if (!existing) return 'regular';
  if (existing.kind === 'special') return 'special';
  if (existing.kind === 'other') return store.isOtherIncomePayment(existing) ? 'other' : 'irregular';
  return 'regular';
}
function readPaymentDraft(form) {
  const sel = form.querySelector('select[name="payKind"]');
  const kindSel = String((sel && sel.value) || 'regular');
  const kind = payKindValueFromLabel(kindSel);
  const selected = Array.from(form.querySelectorAll('.member-chip.on')).map((b) => b.dataset.id);
  const paidAt = String(form.elements.paidAt ? form.elements.paidAt.value : '');
  const amount = Number(form.elements.amount ? form.elements.amount.value : 0) || 0;
  const memo = String(form.elements.memo ? form.elements.memo.value : '').trim() || (sheetCtx.preservedMemo || '');
  const eventId = String(form.elements.eventId ? form.elements.eventId.value : '');
  const otherCatSel = form.querySelector('select[name="otherCat"]');
  const otherCat = otherCatSel ? String(otherCatSel.value || '기타수입') : '기타수입';
  return { kindSel, kind, selected, paidAt, amount, memo, eventId, otherCat };
}
function allocPeriodsText(allocations) {
  return (allocations || []).map((a) => `${Number(String(a.period).slice(5, 7))}월 ${fmtWon(a.amount)}원`).join(' · ');
}
function paymentSummaryHtml(draft) {
  if (draft.kindSel === 'other') {
    return `<div class="pay-sum-line"><span class="badge badge-muted">${esc(draft.otherCat || '기타수입')}</span><span>1건</span><b class="num">${draft.amount > 0 ? money(draft.amount) : '금액 입력'}</b></div>`;
  }
  if (!draft.selected.length) {
    return '<div class="hint">멤버를 선택하면 선택 인원수·1인당 금액·총액이 표시됩니다.</div>';
  }
  if (draft.kindSel === 'special' && !draft.eventId) {
    return `<div class="pay-sum-line"><span>선택 ${draft.selected.length}명</span><span>1인당 ${draft.amount > 0 ? money(draft.amount) : '금액 입력'}</span><b class="num">특별 행사를 골라 주세요</b></div>`;
  }
  const count = draft.selected.length;
  const total = draft.amount * count;
  const head = `<div class="pay-sum-line"><span>선택 <b>${count}명</b></span><span>1인당 <b class="num">${draft.amount > 0 ? money(draft.amount) : '금액 입력'}</b></span><b class="num">총액 ${money(total)}</b></div>`;
  const lines = draft.selected.map((mid) => {
    const m = store.memberById(mid);
    const name = esc(m ? m.name : mid);
    if (draft.kindSel === 'special') return `<div class="pay-plan-line"><span>${name}</span><span>특별회비 ${money(draft.amount)}</span></div>`;
    let plan = null;
    try {
      plan = store.planPayment({
        memberId: mid, kind: draft.kind, paidAt: draft.paidAt || kstDateStr(),
        amount: draft.amount, memo: draft.memo, eventId: draft.eventId,
      });
    } catch (e) { plan = null; }
    if (draft.kindSel !== 'regular' || !plan) return `<div class="pay-plan-line"><span>${name}</span><span>비정기 ${money(draft.amount)}</span></div>`;
    if (plan.kind === 'regular' && plan.split && plan.split.exempt) {
      const sp = plan.split;
      if (sp.hasSplit) {
        return `<div class="pay-plan-line pay-split"><span>${name}</span><span>정기 <b class="num">${money(sp.regularAmount)}</b> (${esc(allocPeriodsText(sp.allocations))}) + 비정기 <b class="num">${money(sp.otherAmount)}</b></span></div>`;
      }
      if (sp.regularAmount > 0) {
        return `<div class="pay-plan-line pay-split"><span>${name}</span><span>면제 기간 · 정기 <b class="num">${money(sp.regularAmount)}</b> (${esc(allocPeriodsText(sp.allocations))})</span></div>`;
      }
      return `<div class="pay-plan-line pay-split"><span>${name}</span><span>면제 기간 · 전액 비정기 <b class="num">${money(draft.amount)}</b> (미납 과거 월 없음)</span></div>`;
    }
    const allocText = plan.split && plan.split.allocations && plan.split.allocations.length ? ` (${esc(allocPeriodsText(plan.split.allocations))})` : '';
    return `<div class="pay-plan-line"><span>${name}</span><span>정기 ${money(draft.amount)}${allocText}</span></div>`;
  }).join('');
  return `${head}${lines}`;
}
function refreshPaymentSummary() {
  const form = sheetBody.querySelector('form[data-form="payment"]');
  const box = document.getElementById('pay-summary');
  if (!form || !box) return;
  const draft = readPaymentDraft(form);
  try { box.innerHTML = paymentSummaryHtml(draft); } catch (e) { box.innerHTML = ''; }
}
function updatePaymentFields() {
  const form = sheetBody.querySelector('form[data-form="payment"]');
  if (!form) return;
  const draft = readPaymentDraft(form);
  const eventField = document.getElementById('pay-event-field');
  const memberField = document.getElementById('pay-member-field');
  const otherCatField = document.getElementById('pay-other-cat-field');
  if (eventField) eventField.hidden = draft.kindSel !== 'special';
  if (memberField) memberField.hidden = draft.kindSel === 'other';
  if (otherCatField) otherCatField.hidden = draft.kindSel !== 'other';
  const label = document.getElementById('pay-amount-label');
  if (label) label.textContent = sheetCtx.paymentExisting ? '금액(원)' : (draft.kindSel === 'other' ? '금액(원)' : '1인당 금액(원)');
  refreshPaymentSummary();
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
    ? payKindLabelOfExisting(existing)
    : (presetKind === 'special' ? 'special' : (presetKind === 'other' ? 'other' : (presetKind === 'irregular' ? 'irregular' : 'regular')));
  const specialContext = payKindSel === 'special';
  const selectedIds = existing ? [existing.memberId] : (preset.memberId ? [preset.memberId] : []);
  const actualKind = payKindValueFromLabel(payKindSel);
  const otherCat = existing && existing.kind === 'other' ? store.otherIncomeCategoryOf(existing) : '기타수입';
  const memoForInput = p.kind === 'other' ? String(p.memo || '').replace(/^\[공연비\]\s*/, '').trim() : visibleMemo(p.memo);
  const chips = [
    { k: 'regular', label: '정기' },
    { k: 'irregular', label: '비정기' },
    { k: 'other', label: '기타수입' },
  ];
  if (specialContext) chips.push({ k: 'special', label: '특별회비' });
  const memberChips = members.map((m) => `<button type="button" class="member-chip ${selectedIds.includes(m.id) ? 'on' : ''}" data-action="toggle-pay-member" data-id="${esc(m.id)}" aria-pressed="${selectedIds.includes(m.id)}">${esc(m.name)}${m.status === 'left' ? ' <small>비활성</small>' : ''}</button>`).join('');
  openSheet(existing ? '입금 기록 수정' : '입금 기록 추가', `
    <form data-form="payment" data-id="${esc(existing ? existing.id : '')}" data-single-member="${existing ? '1' : ''}">
      <div class="field">
        <label>구분</label>
        <select name="payKind" aria-hidden="true" tabindex="-1" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none">
          <option value="regular" ${payKindSel === 'regular' ? 'selected' : ''}>정기</option>
          <option value="irregular" ${payKindSel === 'irregular' ? 'selected' : ''}>비정기</option>
          <option value="other" ${payKindSel === 'other' ? 'selected' : ''}>기타수입</option>
          <option value="special" ${payKindSel === 'special' ? 'selected' : ''}>특별회비</option>
        </select>
        <div class="cat-row pay-kind-row" role="group" aria-label="입금 구분">
          ${chips.map((c) => `<button type="button" class="cat-chip pay-kind-chip ${payKindSel === c.k ? 'on' : ''}" data-action="pay-kind" data-kind="${c.k}" aria-pressed="${payKindSel === c.k}">${c.label}</button>`).join('')}
        </div>
      </div>
      <div class="field" id="pay-other-cat-field" ${payKindSel === 'other' ? '' : 'hidden'}>
        <label>기타수입 분류</label>
        <select name="otherCat" aria-hidden="true" tabindex="-1" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none">
          <option value="공연비" ${otherCat === '공연비' ? 'selected' : ''}>공연비</option>
          <option value="기타수입" ${otherCat === '기타수입' ? 'selected' : ''}>기타수입</option>
        </select>
        <div class="cat-row other-cat-row" role="group" aria-label="기타수입 분류">
          ${['공연비', '기타수입'].map((c) => `<button type="button" class="cat-chip other-cat-chip ${otherCat === c ? 'on' : ''}" data-action="other-cat" data-cat="${c}" aria-pressed="${otherCat === c}">${c}</button>`).join('')}
        </div>
        <span class="hint">공연비를 고르면 메모 앞에 [공연비]가 붙어 기타입금 내역에서 공연비로 묶입니다.</span>
      </div>
      <div class="field" id="pay-event-field" ${payKindSel === 'special' ? '' : 'hidden'}>
        <label>특별 행사</label>
        <select name="eventId">
          <option value="">행사 선택</option>
          ${evs.map((ev) => `<option value="${esc(ev.id)}" ${ev.id === p.eventId ? 'selected' : ''}>${esc(ev.name)} · ${money(ev.amount)} · ${fmtDate(ev.date)}</option>`).join('')}
        </select>
      </div>
      <div class="field" id="pay-member-field" ${actualKind === 'other' ? 'hidden' : ''}>
        <label>멤버 <span class="hint" id="pay-member-hint">${existing ? '한 명' : '여러 명 선택 가능'}</span></label>
        <div class="member-chips" role="group" aria-label="멤버 선택">${memberChips || '<span class="hint">선택할 멤버가 없습니다.</span>'}</div>
      </div>
      <div class="field-row">
        <div class="field"><label for="pay-paid-at">입금일</label><input type="date" id="pay-paid-at" name="paidAt" value="${esc(p.paidAt)}" required></div>
        <div class="field"><label for="pay-amount" id="pay-amount-label">${existing ? '금액(원)' : '1인당 금액(원)'}</label><input type="number" id="pay-amount" name="amount" value="${Number(p.amount) || ''}" min="1" step="1" inputmode="numeric" required></div>
      </div>
      <div class="pay-summary" id="pay-summary" aria-live="polite"></div>
      <div class="field">
        <label for="pay-memo">메모</label>
        <input type="text" id="pay-memo" name="memo" value="${esc(memoForInput)}" placeholder="선택">
        <span class="hint">정기는 미납 월부터 자동 배분됩니다. 면제 기간 중 정기 입금은 미납 과거 월에만 배분하고 남은 금액은 같은 입금일의 비정기로 나눕니다(면제 후 미래 월 선납 없음). 비정기·기타수입·특별회비는 배분 없이 잔액에만 반영됩니다.</span>
      </div>
      <div class="btn-row" style="margin-top:8px">
        <button type="submit" class="btn btn-primary">${existing ? '수정 저장' : '입금 추가'}</button>
        ${existing ? `<button type="button" class="btn btn-danger" data-action="delete-payment" data-id="${esc(existing.id)}">삭제</button>` : ''}
      </div>
    </form>
  `, {
    kind: 'payment', id: existing ? existing.id : null, paymentExisting: !!existing,
    preservedMemo: existing && visibleMemo(existing.memo) !== String(existing.memo || '').trim() ? existing.memo : '',
  });
  updatePaymentFields();
}

function receiptSlotHtml(receipt) {
  if (receipt && (receipt.previewUrl || receipt.dataUrl || sheetCtx.pendingReceipt)) {
    const src = sheetCtx.pendingReceipt?.previewUrl || receipt.previewUrl || receipt.dataUrl
      || (receipt.sample ? 'assets/sample-receipt.svg' : '');
    return `<div class="receipt-edit">
      <img src="${src}" alt="영수증 미리보기" class="receipt-edit-thumb">
      <div class="receipt-edit-meta">
        <b>${receipt.width || '—'} × ${receipt.height || '—'}px</b>
        <span>${receipt.bytes ? Math.round(receipt.bytes / 1024) + 'KB · ' : ''}${sheetCtx.pendingReceipt ? '저장하면 드라이브에 올라갑니다' : (receipt.pending ? '드라이브 업로드 대기 · 미전송 기록에 보관됨' : (receipt.uploaded === false ? '기기에만 저장됨' : '드라이브 저장됨'))}</span>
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
  const baseMeta = `${r.width || '—'} × ${r.height || '—'}px · ${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : ''}`;
  openSheet('영수증', `<div class="zoom-stage"><img id="zoom-img" class="zoom-img" alt="영수증"></div>
    <div class="zoom-bar"><span class="zoom-meta" id="zoom-meta">${esc(baseMeta)}</span></div>
    <p class="hint" id="receipt-load-note">불러오는 중…</p>`, { kind: 'receipt', expenseId });
  (async () => {
    const started = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let url = '';
    let source = '';
    let fetchMs = 0;
    let fileId = r.id || '';
    let bytes = r.bytes || null;
    /* 1) 같은 파일ID·같은 계정/토큰 컨텍스트로 캐시된 영수증이면 즉시 표시.
       교체·업로드 대기 중이면 새 pending 이미지를 먼저 보여 준다. */
    try {
      let blob = null;
      if (r.pending) {
        if (r.pendingOpId) { try { blob = await idb.get(pendingReceiptImageKey(expenseId, r.pendingOpId)); } catch (err) {} }
        if (!blob) { try { blob = await idb.get(pendingReceiptImageKey(expenseId)); } catch (err) {} }
      }
      if (!blob) blob = await idb.get(receiptCacheKey(expenseId, r));
      if (blob) { url = URL.createObjectURL(blob); source = r.pending ? 'local' : 'cache'; bytes = blob.size || bytes; }
    } catch (err) {}
    /* 2) 없으면 비공개 서버(receipts.get, 토큰 인증)에서 받아 IndexedDB에 캐시 */
    if (!url && r.id && CONNECTED && api) {
      try {
        const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        const got = await api.post('receipts.get', { expenseId });
        fetchMs = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0);
        if (got && got.dataUrl) {
          const blob = dataUrlToBlob(got.dataUrl);
          bytes = blob.size || bytes;
          url = URL.createObjectURL(blob);
          source = 'server';
          try { await idb.put(receiptCacheKey(expenseId, r), blob); } catch (err) {}
        }
      } catch (err) {
        toast('드라이브에서 영수증을 불러오지 못했습니다', true);
      }
    }
    /* 3) 로컬에만 있거나 아직 업로드 대기 중인 사진 */
    if (!url) {
      try {
        const hit = await findCachedReceiptBlob(expenseId, r);
        if (hit && hit.blob) { url = URL.createObjectURL(hit.blob); source = 'local'; bytes = hit.blob.size || bytes; }
      } catch (err) {}
    }
    const elapsed = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - started);
    const img = document.getElementById('zoom-img');
    const note = document.getElementById('receipt-load-note');
    const meta = document.getElementById('zoom-meta');
    if (img && url) {
      img.src = url;
      if (note) note.hidden = true;
      if (meta) {
        const label = source === 'cache' ? '캐시' : (source === 'server' ? '드라이브' : '기기');
        meta.textContent = `${baseMeta} · ${label} ${source === 'server' ? fetchMs : elapsed}ms${bytes ? ' · ' + Math.round(bytes / 1024) + 'KB' : ''}`;
      }
      recordReceiptMetric({
        expenseId, source, ms: source === 'server' ? fetchMs : elapsed, totalMs: elapsed,
        fileId: fileId || '', bytes: bytes || null, at: new Date().toISOString(),
      });
    } else if (note) {
      note.textContent = '영수증 이미지를 불러오지 못했습니다.';
    }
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
    /* 사진을 메모리·미리보기로 읽어 들였으니 앱 임시 촬영 캐시는 바로 비운다(갤러리에는 저장되지 않음). */
    clearNativeCaptureCache();
    const previewUrl = URL.createObjectURL(pr.blob);
    /* v0.4.11 Q20: 새 업로드·같은 작업 재시도·의도적 교체를 receiptOpId와 baseFileId로 구분한다. */
    const existingReceipt = sheetCtx.existingReceipt || null;
    const baseFileId = existingReceipt && existingReceipt.id ? String(existingReceipt.id) : '';
    sheetCtx.pendingReceipt = {
      blob: pr.blob, dataUrl: pr.dataUrl, width: pr.width, height: pr.height,
      bytes: pr.bytes, capturedAt: new Date().toISOString(), previewUrl, uploaded: false,
      receiptOpId: newOpId(), baseFileId, mode: baseFileId ? 'replace' : 'initial',
    };
    const slot = document.getElementById('receipt-slot');
    if (slot) slot.innerHTML = receiptSlotHtml({ width: pr.width, height: pr.height, bytes: pr.bytes, previewUrl });
    const cfg = bootConfig();
    if (!cfg.geminiApiKey) {
      if (status) status.textContent = '사진은 첨부했습니다. Gemini 키를 설정하면 가게명·금액·날짜를 자동으로 읽습니다.';
      return;
    }
    if (status) status.textContent = 'Gemini로 영수증을 읽는 중…';
    const models = Array.from(new Set([cfg.geminiModel || DEFAULT_OCR_MODEL, ...DEFAULT_OCR_MODELS].filter(Boolean)));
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

function attachReceiptLocalOnly(expenseId, pr, opts = {}) {
  const cur = store.expenses().find((x) => x.id === expenseId);
  if (!cur) return;
  store.attachReceipt(expenseId, {
    width: pr.width, height: pr.height, bytes: pr.bytes,
    capturedAt: pr.capturedAt, ocr: pr.ocr || null, uploaded: false, localOnly: true,
    pending: opts.pending !== false,
  });
}
/* ------------------------------------------------------------------ */
/* 이벤트                                                             */
/* ------------------------------------------------------------------ */

/* v0.4.11: 월 이동(< YYYY년 MM월 >) 좌우 스와이프. 세로 스크롤은 그대로 두고,
   가로 이동이 충분히 클 때만 한 달씩 옮긴다. 유효 기간(1~12월) 경계는 shiftMonthPeriod가 지킨다. */
let monthClickGuard = 0;
let monthSwipe = null;
document.addEventListener('pointerdown', (e) => {
  const nav = e.target && e.target.closest ? e.target.closest('[data-month-nav]') : null;
  if (!nav) { monthSwipe = null; return; }
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  monthSwipe = { id: e.pointerId, x: e.clientX, y: e.clientY, scope: nav.dataset.monthNav, vertical: false };
});
document.addEventListener('pointermove', (e) => {
  if (!monthSwipe || e.pointerId !== monthSwipe.id) return;
  const dx = e.clientX - monthSwipe.x;
  const dy = e.clientY - monthSwipe.y;
  if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) monthSwipe.vertical = true;
});
document.addEventListener('pointerup', (e) => {
  if (!monthSwipe || e.pointerId !== monthSwipe.id) return;
  const sw = monthSwipe;
  monthSwipe = null;
  if (sw.vertical) return;
  const dx = e.clientX - sw.x;
  const dy = e.clientY - sw.y;
  if (Math.abs(dx) < 44) return;
  if (Math.abs(dx) < Math.abs(dy) * 1.4) return;
  monthClickGuard = Date.now() + 400;
  /* 왼쪽으로 밀면 다음 달, 오른쪽으로 밀면 이전 달 */
  if (shiftMonthPeriod(sw.scope, dx < 0 ? 1 : -1)) { render(); window.scrollTo(0, 0); }
});
document.addEventListener('pointercancel', (e) => {
  if (monthSwipe && e.pointerId === monthSwipe.id) monthSwipe = null;
});

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) {
    /* v0.4.11: 지출 카드의 빈 영역(내부 버튼이 아닌 곳)을 탭하면 카드를 펼치고 접는다. */
    const cardEl = e.target.closest && e.target.closest('.exp-card');
    if (cardEl && !e.target.closest('button,a,input,label,select,textarea')) {
      const eid = cardEl.dataset.expId;
      setExpenseCardOpen(eid, !ui.expOpen[eid]);
    }
    return;
  }
  const act = el.dataset.action;
  const id = el.dataset.id;
  const key = el.dataset.key;

  if (act === 'toggle-expense') {
    setExpenseCardOpen(id, !ui.expOpen[id]);
    return;
  }
  if (act === 'goto-tab') { goTab(el.dataset.tab); return; }
  if (act === 'show-active-members') {
    const list = store.members().filter((m) => m.status === 'active');
    openSheet(`활동 멤버 ${list.length}명`, `<div class="card">${list.length ? list.map((m) => `
      <div class="row"><span class="row-main"><span class="row-title">${esc(m.name)}</span></span>
      <span class="hint">${esc(memberRoleLabel(m))}</span></div>`).join('') : '<div class="empty">활동 멤버가 없습니다.</div>'}</div>`);
    return;
  }
  if (act === 'goto-expense-pending') {
    const pending = pendingDetailExpenses().map((e) => e.date).sort();
    const target = pending.length ? pending[pending.length - 1].slice(0, 7) : '';
    goTab('expense', { keepPeriod: true });
    if (target) {
      ui.expensePeriod = target;
      render();
      toast(`${Number(ui.expensePeriod.slice(5))}월 지출에서 미입력 항목을 확인해 주세요`);
    }
    return;
  }
  if (act === 'month') {
    if (Date.now() < monthClickGuard) return;
    const scope = el.dataset.scope;
    const dir = Number(el.dataset.dir);
    if (shiftMonthPeriod(scope, dir)) render();
    return;
  }
  if (act === 'open-expense' || act === 'edit-expense') { openExpenseSheet(id); return; }
  if (act === 'add-expense') { openExpenseSheet(null); return; }
  if (act === 'add-payment') { openPaymentSheet(null); return; }
  if (act === 'add-other-payment') { openPaymentSheet(null, 'other'); return; }
  if (act === 'add-irregular-payment') { openPaymentSheet(null, 'irregular'); return; }
  if (act === 'edit-payment') { openPaymentSheet(id); return; }
  if (act === 'pay-kind') {
    const form = sheetBody.querySelector('form[data-form="payment"]');
    if (!form) return;
    const sel = form.querySelector('select[name="payKind"]');
    if (sel) sel.value = el.dataset.kind;
    form.querySelectorAll('.pay-kind-chip').forEach((chip) => {
      const on = chip.dataset.kind === el.dataset.kind;
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', String(on));
    });
    updatePaymentFields();
    return;
  }
  if (act === 'other-cat') {
    const form = sheetBody.querySelector('form[data-form="payment"]');
    if (!form) return;
    const sel = form.querySelector('select[name="otherCat"]');
    if (sel) sel.value = el.dataset.cat;
    form.querySelectorAll('.other-cat-chip').forEach((chip) => {
      const on = chip.dataset.cat === el.dataset.cat;
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', String(on));
    });
    refreshPaymentSummary();
    return;
  }
  if (act === 'toggle-pay-member') {
    const form = sheetBody.querySelector('form[data-form="payment"]');
    if (!form) return;
    const single = form.dataset.singleMember === '1';
    if (single) {
      form.querySelectorAll('.member-chip.on').forEach((b) => { b.classList.remove('on'); b.setAttribute('aria-pressed', 'false'); });
      el.classList.add('on'); el.setAttribute('aria-pressed', 'true');
    } else {
      const on = !el.classList.contains('on');
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
    }
    refreshPaymentSummary();
    return;
  }
  if (act === 'add-member') { openMemberAddSheet(); return; }
  if (act === 'member-detail') { openMemberDetailSheet(id); return; }
  if (act === 'member-logs') { openMemberLogsSheet(id); return; }
  if (act === 'open-dues-info') { openDuesInfoSheet(); return; }
  if (act === 'edit-dues') { openDuesChangeSheet(); return; }
  if (act === 'role-chip') {
    if (el.disabled) return;
    const on = !el.classList.contains('on');
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', String(on));
    return;
  }
  if (act === 'role-add-custom') {
    const form = sheetBody.querySelector('form[data-form="member-add"], form[data-form="member-edit"]');
    if (!form) return;
    const input = form.querySelector('[data-role-custom-input]');
    const token = String((input && input.value) || '').trim().replace(/[,;/·|]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!token) { if (input) input.focus(); return; }
    const chips = Array.from(form.querySelectorAll('.role-chip[data-action="role-chip"]'));
    let hit = chips.find((b) => b.dataset.token === token);
    if (!hit) {
      hit = document.createElement('button');
      hit.type = 'button'; hit.className = 'role-chip role-part on';
      hit.dataset.action = 'role-chip'; hit.dataset.token = token; hit.dataset.custom = '1';
      hit.setAttribute('aria-pressed', 'true'); hit.textContent = token;
      const group = form.querySelector('.role-chips');
      if (group) group.appendChild(hit);
    } else {
      hit.classList.add('on'); hit.setAttribute('aria-pressed', 'true');
    }
    if (input) { input.value = ''; input.focus(); }
    return;
  }
  if (act === 'exit-confirm-yes') {
    closeSheet();
    try {
      const native = window.BluePocketNative || window.BluepocketNative || window.AndroidBridge;
      if (native && typeof native.exitApp === 'function') native.exitApp();
    } catch (err) { /* 네이티브 종료 브리지가 없으면 그대로 둔다 */ }
    return;
  }
  if (act === 'exit-confirm-no') { closeSheet(); return; }
  if (act === 'add-event') { openEventDetailSheet(null); return; }
  if (act === 'event-detail') { openEventDetailSheet(id); return; }
  if (act === 'add-event-payment') {
    const ev = store.eventById(el.dataset.event);
    openPaymentSheet(null, 'special', { eventId: el.dataset.event, memberId: el.dataset.member, amount: ev ? ev.amount : '' });
    return;
  }
  if (act === 'delete-event') {
    askConfirm('이 특별 행사를 삭제할까요? 납부 기록이 있으면 삭제되지 않습니다.', '삭제', () => {
      if (!guardOutboxSpace()) return;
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
      if (!guardOutboxSpace()) return;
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
    if (!guardOutboxSpace()) return;
    let res;
    try { res = store.reactivateMember(id); }
    catch (err) { toast(err.message || '다시 활성화하지 못했습니다', true); return; }
    serverWriteInBackground('members.approve', { id });
    serverWriteInBackground(serverIsLegacy() ? 'members.v2.save' : 'members.save', memberServerPayload(res.member));
    closeSheet();
    toast(res.dormant
      ? `${m.name} 님을 다시 활성화했습니다 · 휴면 기간 ${res.dormant.from}~${res.dormant.to} 면제 처리`
      : `${m.name} 님을 다시 활성화했습니다`);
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
      if (!guardOutboxSpace()) return;
      /* 기기에서 먼저 삭제하고 화면을 바로 갱신한다. 서버 삭제는 뒤에서 진행한다. */
      const prevReceipt = exp.receipt;
      store.removeExpense(id);
      if (prevReceipt) {
        idb.del(receiptCacheKey(id, prevReceipt)).catch(() => {});
        if (prevReceipt.pendingOpId) idb.del(pendingReceiptImageKey(id, prevReceipt.pendingOpId)).catch(() => {});
      }
      idb.del(pendingReceiptImageKey(id)).catch(() => {});
      idb.del(String(id)).catch(() => {});
      try {
        const removedRec = [];
        const rest = readOutbox().filter((x) => {
          const hit = x.action === 'receipts.upload' && String(x.payload && x.payload.expenseId) === String(id);
          if (hit) removedRec.push(x);
          return !hit;
        });
        removedRec.forEach((x) => { if (x.imageKey) idb.del(x.imageKey).catch(() => {}); });
        writeOutbox(rest);
      } catch (e) {}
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
      if (!guardOutboxSpace()) return;
      store.removePayment(id);
      serverWriteInBackground('payments.delete', { id });
      toast('입금을 삭제했습니다');
      render();
    });
    return;
  }
  if (act === 'ignore-bank') {
    if (!guardOutboxSpace()) return;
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
  if (act === 'other-filter') {
    const filter = el.dataset.filter || '전체';
    sheetBody.querySelectorAll('.other-filter-chip').forEach((chip) => {
      const on = chip.dataset.filter === filter;
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', String(on));
    });
    const list = sheetBody.querySelector('.other-income-hist');
    if (list) {
      let shown = 0;
      list.querySelectorAll('.other-hist-row').forEach((row) => {
        const match = filter === '전체' || row.dataset.category === filter;
        row.hidden = !match;
        if (match) shown++;
      });
      const empty = list.querySelector('[data-other-filter-empty]');
      if (empty) empty.hidden = shown > 0;
    }
    return;
  }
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
    const before = readOutbox().length;
    if (!before) { toast('보낼 대기 쓰기가 없습니다'); return; }
    el.disabled = true;
    await waitForBackground();
    const n = await flushOutbox();
    const left = readOutbox().length;
    if (left) toast(`${n}건 전송 · ${left}건 남음(실패 사유 확인)`, true);
    else toast(`대기 쓰기 ${n}건을 보냈습니다`);
    updateSyncStatus();
    if (ui.tab === 'settings') render();
    if (n) await refreshFromServer({ quiet: true });
    return;
  }
  if (act === 'retry-outbox') {
    if (!CONNECTED) { toast('연결 설정이 없습니다', true); return; }
    el.disabled = true;
    const res = await retryOutboxEntry(id);
    toast(res.ok ? '미전송 기록을 보냈습니다' : (res.conflict ? res.error || '충돌: 서버에 더 최신 저장이 있습니다' : `재시도 실패 · ${res.error || '오류'}`), !res.ok);
    updateSyncStatus();
    if (ui.tab === 'settings') render();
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
    if (!ui.bankPreview) { toast(ui.bankPreviewError || '통장·카드 알림을 읽지 못했습니다', true); return; }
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
      helpers: { isExemptForPeriod: store.isExemptForPeriod, isRegularTarget: store.isRegularTarget },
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
  if (e.target && e.target.closest && e.target.closest('form[data-form="payment"]')) refreshPaymentSummary();
});
document.addEventListener('keydown', (e) => {
  if (!e.target || !e.target.matches || !e.target.matches('[data-role-custom-input]')) return;
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const form = e.target.closest('form');
  const btn = form && form.querySelector('[data-action="role-add-custom"]');
  if (btn) btn.click();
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
    if (form) {
      form.querySelectorAll('.pay-kind-chip').forEach((chip) => {
        const on = chip.dataset.kind === el.value;
        chip.classList.toggle('on', on);
        chip.setAttribute('aria-pressed', String(on));
      });
      updatePaymentFields();
    }
    return;
  }
  if (el && el.matches('select[name="otherCat"]')) {
    const form = el.closest('form');
    if (form) {
      form.querySelectorAll('.other-cat-chip').forEach((chip) => {
        const on = chip.dataset.cat === el.value;
        chip.classList.toggle('on', on);
        chip.setAttribute('aria-pressed', String(on));
      });
      refreshPaymentSummary();
    }
    return;
  }
  if (el && el.matches('[data-receipt-input]')) {
    const file = el.files && el.files[0];
    if (file) await onReceiptFile(file);
    el.value = '';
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
    if (kind === 'settings-bank') {
      saveBankSettingsFromForm();
      toast('알림 설정을 저장했습니다.');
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
      if (sheetCtx.submitted) return;
      const draft = readPaymentDraft(form);
      if (!draft.paidAt) throw new Error('실제 입금일을 입력하세요');
      if (!(draft.amount > 0)) throw new Error('금액은 1원 이상이어야 합니다');
      if (draft.kind === 'special' && !draft.eventId) throw new Error('특별 행사를 선택하세요');
      /* v0.4.12: 기타입금 분류(공연비/기타수입)는 시트 스키마 변경 없이 메모 접두어 [공연비]로 구분한다. */
      let memo = draft.memo;
      if (draft.kindSel === 'other') {
        const cleanMemo = String(memo || '').replace(/^\[공연비\]\s*/, '').trim();
        memo = draft.otherCat === '공연비' ? (cleanMemo ? `[공연비] ${cleanMemo}` : '[공연비]') : cleanMemo;
      }
      const existing = form.dataset.id ? store.payments().find((p) => p.id === form.dataset.id) : null;
      let memberIds = draft.selected.slice();
      if (draft.kindSel === 'other') memberIds = [store.ensureOtherIncomeMember().id];
      if (existing) {
        if (draft.kindSel === 'other' && existing.kind === 'other' && store.isSystemMember(store.memberById(existing.memberId))) memberIds = [existing.memberId];
        if (memberIds.length !== 1) throw new Error('멤버를 선택하세요');
      } else if (!memberIds.length) {
        throw new Error('멤버를 선택하세요');
      }
      if (CONNECTED) assertOutboxWritable(4096);
      if (existing) {
        const memberId = memberIds[0];
        const plan = store.planPayment({ memberId, kind: draft.kind, paidAt: draft.paidAt, amount: draft.amount, memo, eventId: draft.eventId });
        let records = plan.records;
        if (existing.kind === 'regular' && records.length === 1 && records[0].kind === 'regular'
          && existing.amount === draft.amount && existing.paidAt === draft.paidAt && (existing.allocations || []).length) {
          records = [Object.assign({}, records[0], { allocations: existing.allocations })];
        }
        if (draft.kindSel === 'other' && existing.kind === 'other' && store.isSystemMember(store.memberById(existing.memberId))) {
          records = [Object.assign({}, records[0], { memberId: existing.memberId, kind: 'other' })];
        }
        sheetCtx.submitted = true;
        const savedList = store.updatePaymentPlan(existing.id, records);
        closeSheet();
        savedList.forEach((r) => serverWriteInBackground('payments.save', r));
        toast('입금 기록을 수정했습니다');
        render();
        return;
      }
      const allRecords = [];
      memberIds.forEach((mid) => {
        const plan = store.planPayment({ memberId: mid, kind: draft.kind, paidAt: draft.paidAt, amount: draft.amount, memo, eventId: draft.eventId });
        plan.records.forEach((r) => allRecords.push(r));
      });
      sheetCtx.submitted = true;
      const savedList = store.addPaymentPlan(allRecords);
      closeSheet();
      savedList.forEach((r) => serverWriteInBackground('payments.save', r));
      const count = memberIds.length;
      const split = savedList.length > count;
      toast(draft.kindSel === 'other'
        ? `기타수입 ${money(draft.amount)}을 추가했습니다`
        : (count > 1 ? `${count}명 입금을 추가했습니다${split ? ' (면제 기간 분할 포함)' : ''}` : (split ? '입금을 정기·비정기로 나눠 추가했습니다' : '입금을 추가했습니다')));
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
      const prevExpenseSnapshot = existing ? JSON.parse(JSON.stringify(existing)) : null;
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
      if (CONNECTED) assertOutboxWritable(4096 + (pendingReceipt ? pendingReceipt.blob.size : 0));
      const oldReceipt = existing && existing.receipt ? existing.receipt : null;
      let saved = null;
      let outboxEntries = [];
      let receiptOpId = '';
      let receiptImageKey = '';
      let predecessorOpId = '';
      try {
        saved = existing ? store.updateExpense(existing.id, payload) : store.addExpense(payload);
        if (pendingReceipt) {
          receiptOpId = pendingReceipt.receiptOpId || newOpId();
          /* v0.4.11 2차 보완: 아직 확인되지 않은 앞선 교체 작업(A)의 opId를 B에 보존해
             A 응답 유실로 B가 RECEIPT_BASE_MISMATCH에 막혔을 때 수동 재시도가 증명된 A 커밋만 조회하게 한다. */
          predecessorOpId = oldReceipt && oldReceipt.pending && oldReceipt.pendingOpId && String(oldReceipt.pendingOpId) !== String(receiptOpId)
            ? String(oldReceipt.pendingOpId) : '';
          /* v0.4.11 보완: 대기 이미지를 opId별 키에 저장해 뒤따르는 교체가 앞 작업의 이미지를 덮지 않게 한다. */
          receiptImageKey = pendingReceiptImageKey(saved.id, receiptOpId);
          if (CONNECTED && api) {
            /* 교체 실패에도 기존 유효 서버 참조(id)는 로컬에 남겨 둔다. 서버는 새 파일이 확정된 뒤에만 바뀐다. */
            const oldId = oldReceipt && oldReceipt.id ? String(oldReceipt.id) : '';
            const nextReceipt = Object.assign({}, oldReceipt || {}, {
              width: pendingReceipt.width, height: pendingReceipt.height, bytes: pendingReceipt.bytes,
              capturedAt: pendingReceipt.capturedAt, ocr: pendingReceipt.ocr || (oldReceipt && oldReceipt.ocr) || null,
              uploaded: !!oldId, localOnly: !oldId, pending: true,
              pendingOpId: receiptOpId,
            });
            if (predecessorOpId) nextReceipt.predecessorOpId = predecessorOpId; else delete nextReceipt.predecessorOpId;
            if (oldId) nextReceipt.prevFileId = oldId; else { delete nextReceipt.id; delete nextReceipt.prevFileId; }
            store.attachReceipt(saved.id, nextReceipt);
          } else {
            attachReceiptLocalOnly(saved.id, pendingReceipt, { pending: false });
          }
          /* 최초 백그라운드 전송 전에 새 영수증 Blob을 IndexedDB에 먼저 영속화한다. 실패는 명시적으로 알린다. */
          try {
            await idb.put(receiptImageKey, pendingReceipt.blob);
          } catch (err) {
            throw new Error('영수증 사진을 기기에 저장하지 못했습니다. 저장 공간을 확인해 주세요.');
          }
        }
        /* 전송 전에 outbox에 작업과 의존성(expenses.save → receipts.upload)을 먼저 영속화한다. */
        if (CONNECTED && api) {
          try {
            const expNow = store.expenses().find((x) => x.id === saved.id) || saved;
            const expEntry = enqueueOutbox('expenses.save', serializeExpense(expNow), { opId: newOpId(), rev: nextRev('expenses.save', saved.id) });
            outboxEntries.push(expEntry);
            if (pendingReceipt) {
              const recEntry = enqueueOutbox('receipts.upload', {
                expenseId: saved.id, width: pendingReceipt.width, height: pendingReceipt.height, bytes: pendingReceipt.bytes,
                capturedAt: pendingReceipt.capturedAt, ocr: pendingReceipt.ocr || null,
                amount: store.expenseTotal(expNow), summary: expNow.vendor,
                mode: pendingReceipt.mode || (pendingReceipt.baseFileId ? 'replace' : 'initial'),
                baseFileId: pendingReceipt.baseFileId != null ? pendingReceipt.baseFileId : '',
                predecessorOpId: predecessorOpId || undefined,
              }, { opId: receiptOpId, rev: null, legacy: false, imageKey: receiptImageKey });
              outboxEntries.push(recEntry);
            }
          } catch (err) {
            throw err;
          }
        }
        /* 기기 저장·영속화가 끝났으니 모달을 닫고 화면을 갱신한다. 서버 전송은 백그라운드에서 한다. */
        closeSheet();
        render();
        toast(existing ? '지출을 수정했습니다' : '지출을 추가했습니다');
        if (outboxEntries.length) {
          runInBackground(async () => {
            for (const en of outboxEntries) {
              const cur = readOutbox().find((x) => x.id === en.id);
              if (!cur) continue;
              if (en.action === 'receipts.upload') {
                const expId = cur.payload && cur.payload.expenseId;
                const depOpen = readOutbox().find((x) => x.action === 'expenses.save' && String(x.payload && x.payload.id) === String(expId));
                if (depOpen) break; /* 의존성 실패 시 영수증은 대기 상태 유지 */
              }
              const res = await transmitOutboxEntry(cur.id, cur.opId);
              if (!res || !res.ok) break;
            }
          });
        }
      } catch (err) {
        /* 영속화 실패: 이번 시도에서 만든 대기 항목과 기기 변경을 되돌려 거짓 성공을 막는다. */
        try {
          if (existing && prevExpenseSnapshot) {
            const snap = store.snapshot();
            snap.expenses = (snap.expenses || []).map((x) => (x.id === existing.id ? prevExpenseSnapshot : x));
            store.replaceState(snap);
          } else if (saved) {
            try { store.removeExpense(saved.id); } catch (e3) {}
          }
          if (receiptImageKey) { try { await idb.del(receiptImageKey); } catch (e3) {} }
          const orphanIds = new Set(outboxEntries.map((x) => x.id));
          if (orphanIds.size) writeOutbox(readOutbox().filter((x) => !orphanIds.has(x.id)));
        } catch (e2) {}
        throw err;
      }
      return;
    }
    if (kind === 'member-add') {
      if (CONNECTED) assertOutboxWritable(4096);
      const name = String(fd.get('name') || '').trim();
      const joined = String(fd.get('joined') || '').trim();
      const note = String(fd.get('note') || '').trim();
      const role = serializeMemberRole(readRoleTokensFromForm(form), false);
      const added = store.addMember({ name, joined, role, note });
      closeSheet();
      toast('회원을 추가했습니다');
      render();
      /* 서버가 새 ID를 발급하므로 반영 뒤 조용히 다시 읽어 맞춘다.
         v0.4.11 2차 보완: tempId를 함께 보내 이 신규 회원만의 고유 outbox 항목으로 구분하고,
         서버 할당 ID가 오면(tempId→서버ID) 로컬·큐 참조를 일괄 치환한다. */
      serverWriteInBackground('members.save', {
        tempId: added.id,
        name: added.name, joined: added.joined, role: added.role || '멤버', note: added.note || '',
        exemptRegular: false, exemptFrom: null, exemptTo: null, exemptPeriods: [], exemptCell: store.exemptionCell(added),
      }, { after: () => { setTimeout(() => { if (CONNECTED) refreshFromServer({ quiet: true }); }, 60); } });
      return;
    }
    if (kind === 'member-edit') {
      if (CONNECTED) assertOutboxWritable(4096);
      const id = form.dataset.id;
      const cur = store.memberById(id);
      if (!cur) throw new Error('멤버를 찾을 수 없습니다');
      const name = String(fd.get('name') || '').trim();
      const joined = String(fd.get('joined') || '').trim();
      const role = serializeMemberRole(readRoleTokensFromForm(form), !!cur.treasurer);
      const etype = String(fd.get('exemptType') || 'none');
      const efrom = String(fd.get('exemptFrom') || '').slice(0, 7);
      const eto = String(fd.get('exemptTo') || '').slice(0, 7);
      if ((etype === 'from' || etype === 'range') && !/^\d{4}-\d{2}$/.test(efrom)) throw new Error('면제 시작월을 선택하세요');
      if (etype === 'range' && !/^\d{4}-\d{2}$/.test(eto)) throw new Error('면제 종료월을 선택하세요');
      if (etype === 'range' && eto < efrom) throw new Error('면제 종료월은 시작월보다 앞설 수 없습니다');
      store.updateMember(id, { name, joined, role });
      store.setMemberExemption(id, { type: etype, from: efrom, to: eto });
      const updated = store.memberById(id);
      const payload = memberServerPayload(updated);
      /* 구버전 백엔드는 면제 기간·역할을 저장하지 못하므로, 그런 저장은 새 액션으로 보내
         새 백엔드 배포 뒤(outbox 재전송)에 시트에 반영되게 한다. */
      const needsV2 = serverIsLegacy() && (!!cur.exemptFrom || !!updated.exemptFrom || !!cur.treasurer || !!updated.roleLocalAt || !!cur.roleLocalAt);
      closeSheet();
      toast('회원 정보를 저장했습니다');
      render();
      serverWriteInBackground(needsV2 ? 'members.v2.save' : 'members.save', payload);
      return;
    }
    if (kind === 'dues-change') {
      if (CONNECTED) assertOutboxWritable(4096);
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
      if (CONNECTED) assertOutboxWritable(4096);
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
      if (CONNECTED) assertOutboxWritable(4096);
      const memberId = String(fd.get('memberId') || '');
      if (!memberId) throw new Error('멤버를 선택하세요');
      const key = form.dataset.key;
      const res = store.linkBankAlert(key, memberId);
      closeSheet();
      if (res.payments && res.payments.length) res.payments.forEach((p) => serverWriteInBackground('payments.save', p));
      else serverWriteInBackground('payments.save', res.payment);
      serverWriteInBackground('bankAlerts.save', res.alert);
      const m = store.memberById(memberId);
      toast(`${m ? m.name : '멤버'} 님 입금 ${money(res.alert.amount)}으로 연결했습니다`);
      render();
      return;
    }
  } catch (err) {
    setFormBusy(form, false);
    if (sheetCtx) sheetCtx.submitted = false;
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
  /* v0.4.11: 온라인 복귀 시 자동 재시도하지 않는다(수동 재시도만). 상태 표시만 갱신한다. */
  updateSyncStatus();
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
  /* v0.4.11 2차 보완: 재시작 뒤 남아 있는 임시회원 ID 매핑을 상태·큐에 다시 적용한다. */
  reconcileStoredIdMaps();
  render();
  try { if (!history.state || history.state.bp !== 'back-guard') history.pushState({ bp: 'back-guard' }, ''); } catch (e) {}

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
  bankAlertOpts,
  saveBankSettingsFromForm,
  applyParsedAlert,
  serializeExpense,
  readOutbox,
  writeOutbox,
  enqueueOutbox,
  readIdMap,
  applyMemberIdentityMapping,
  reconcileStoredIdMaps,
  flushOutbox,
  retryOutboxEntry,
  outboxKeyOf,
  idb,
  receiptCacheKey,
  pendingReceiptImageKey,
  receiptMetrics,
  recordReceiptMetric,
  openReceiptView,
  refreshPaymentSummary,
  serverWriteInBackground,
  transmitOutboxEntry,
  waitForBackground,
  periodForToday,
  currentLedgerYear,
  currentCalendarPeriod,
  syncPeriodsWithLedgerYear,
  shiftMonthPeriod,
  setExpenseCardOpen,
  nextRev,
  readOpRevs,
  syncOpRevs,
  updateSyncStatus,
  updateViewportVars,
  bgState,
  openSheet,
  closeSheet,
  render,
  openMemberDetailSheet,
  openMemberAddSheet,
  openMemberLogsSheet,
  openDuesInfoSheet,
  openDuesChangeSheet,
  openEventDetailSheet,
  openPaymentSheet,
  serverIsLegacy,
  async linkBankAlertForTest(key, memberId) {
    const res = store.linkBankAlert(key, memberId);
    if (res.payments && res.payments.length) res.payments.forEach((p) => serverWriteInBackground('payments.save', p));
    else serverWriteInBackground('payments.save', res.payment);
    serverWriteInBackground('bankAlerts.save', res.alert);
    render();
    return res;
  },
  get connected() { return CONNECTED; },
  get outboxError() { return outboxError; },
  get config() { return bootConfig(); },
};
