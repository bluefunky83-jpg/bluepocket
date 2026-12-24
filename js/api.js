/**
 * 연결 계층 (2차) — 실제 백엔드와 대화하는 유일한 통로.
 *
 *  - 설정(웹 앱 URL, OAuth Client ID, Firebase 설정)이 없으면 demo 모드로만 동작한다.
 *  - 연결 모드에서는 Google 로그인(GIS ID 토큰)으로 신원을 확인하고,
 *    역할 미리보기(?role=) 우회를 허용하지 않는다.
 *  - ID 토큰은 메모리에만 둔다(저장소·백업·로그에 남기지 않는다).
 *  - 만료·권한 오류는 숨기지 않고 화면에 알리고 재로그인을 요구한다.
 */

const CONFIG_KEY = 'bluepocket.connection.v1';

export const DEFAULT_CONFIG = {
  appsScriptUrl: '',
  /** 총무 1인 전용 직접 호출 키(Apps Script ScriptProperties/설정 시트의 TREASURER_TOKEN) */
  treasurerToken: '',
  /** 영수증 OCR용 Gemini API 키 — 이 기기 localStorage에만 저장한다. */
  geminiApiKey: '',
  geminiModel: 'gemini-3.5-flash',
  /** 입출금통장 알림 식별번호(뒤 4자리, 기본 8719) */
  bankAccountLast4: '8719',
  /** 체크카드 알림 식별번호 목록(뒤 4자리, 1개 이상. 기본 ['5371']) */
  cardLast4List: ['5371'],
  clientId: '',
  gasAccountEmail: '',
  firebase: { apiKey: '', authDomain: '', projectId: '', appId: '', messagingSenderId: '' },
  vapidKey: '',
  /** 'demo' | 'connected' — 값이 채워지면 connected */
  mode: 'demo',
};

export function getConfig() {
  try {
    const raw = window.localStorage.getItem(CONFIG_KEY);
    return mergeConfig(raw ? JSON.parse(raw) : {});
  } catch (e) {
    return mergeConfig({});
  }
}

/**
 * Apps Script 주소 정규화.
 * 복사 과정에서 '/'가 공백으로 바뀌거나 줄바꿈이 끼는 경우를 복원한다.
 * 예: .../macros/s AKfyc.../exec → .../macros/s/AKfyc.../exec
 * 주소 중간에 낀 나머지 공백은 제거한다(배포 ID에는 공백이 들어갈 수 없음).
 */
export function normalizeAppsScriptUrl(raw) {
  let s = String(raw || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  if (!s) return '';
  s = s.replace(/\/macros\/s\s+/i, '/macros/s/');
  s = s.replace(/\s+\/exec(?=[?#]|$)/i, '/exec');
  s = s.replace(/\/\s+exec(?=[?#]|$)/i, '/exec');
  s = s.replace(/\s+/g, '');
  s = s.replace(/(\/macros\/s)(?=[A-Za-z0-9_-]+\/exec(?:[?#]|$))/i, '$1/');
  if (/^script\.google\.com\//i.test(s)) s = 'https://' + s;
  return s;
}

/** 정규화한 주소가 Apps Script 웹 앱 형식인지 검사한다. 빈 값은 허용(연결 해제). */
export function validateAppsScriptUrl(raw) {
  const s = normalizeAppsScriptUrl(raw);
  if (!s) return { ok: true, url: '' };
  let u = null;
  try { u = new URL(s); } catch (e) { /* 아래에서 형식 오류로 처리 */ }
  const ok = !!u && u.protocol === 'https:' && u.hostname === 'script.google.com'
    && /^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(u.pathname);
  return ok
    ? { ok: true, url: s }
    : { ok: false, url: s, message: 'Apps Script 주소 형식이 맞지 않습니다. https://script.google.com/macros/s/.../exec 형태인지 확인해 주세요.' };
}

/* v0.4.13: 종료된 예전 Gemini 모델을 저장하고 있으면 현재 기본 모델로 올린다. */
const LEGACY_GEMINI_MODELS = [
  'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro',
  'gemini-2.0-flash', 'gemini-2.0-flash-lite',
  'gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-pro',
];

/* v0.4.13: 계좌·체크카드 뒤 4자리 설정 정규화(설정 화면·파서와 같은 규칙) */
function normalizeAccountLast4Value(v) {
  const d = String(v == null ? '' : v).replace(/[^0-9]/g, '');
  if (d.length === 4) return d;
  if (d.length > 4) return d.slice(-4);
  return DEFAULT_CONFIG.bankAccountLast4;
}
function normalizeCardListValue(v) {
  if (Array.isArray(v)) {
    const out = [];
    v.forEach((x) => { const d = String(x == null ? '' : x).replace(/[^0-9]/g, ''); if (d.length >= 4) { const s = d.slice(-4); if (!out.includes(s)) out.push(s); } });
    return out;
  }
  if (v == null) return DEFAULT_CONFIG.cardLast4List.slice();
  const out = [];
  String(v).split(/[\s,;/|·]+/).map((s) => s.trim()).filter(Boolean).forEach((t) => {
    const d = t.replace(/[^0-9]/g, '');
    if (d.length >= 4) { const s = d.slice(-4); if (!out.includes(s)) out.push(s); }
  });
  return out;
}

export function mergeConfig(patch) {
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  const next = Object.assign(base, patch || {});
  next.appsScriptUrl = normalizeAppsScriptUrl(next.appsScriptUrl);
  next.firebase = Object.assign({}, DEFAULT_CONFIG.firebase, (patch && patch.firebase) || {});
  if (!next.geminiModel || LEGACY_GEMINI_MODELS.includes(String(next.geminiModel).trim())) {
    next.geminiModel = DEFAULT_CONFIG.geminiModel;
  }
  next.bankAccountLast4 = normalizeAccountLast4Value(next.bankAccountLast4);
  next.cardLast4List = normalizeCardListValue(patch && patch.cardLast4List != null ? patch.cardLast4List : next.cardLast4List);
  next.mode = isConnectedValues(next) ? 'connected' : 'demo';
  return next;
}

export function isConnectedValues(cfg) {
  return !!(cfg && cfg.appsScriptUrl && (cfg.clientId || cfg.treasurerToken));
}

export function setConfig(patch) {
  const next = mergeConfig(Object.assign(getConfig(), patch || {}));
  const raw = JSON.stringify(next);
  window.localStorage.setItem(CONFIG_KEY, raw);
  if (window.localStorage.getItem(CONFIG_KEY) !== raw) {
    throw new Error('설정을 이 기기에 저장하지 못했습니다');
  }
  return next;
}

export function clearConfig() {
  try { window.localStorage.removeItem(CONFIG_KEY); } catch (e) {}
}

/** 부트 시점 설정: index.html의 window.BLUEPOCKET_CONFIG가 있으면 그 값을 우선한다(배포 설정). */
export function bootConfig() {
  const injected = (typeof window !== 'undefined' && window.BLUEPOCKET_CONFIG) || null;
  if (injected && isConnectedValues(injected)) return mergeConfig(injected);
  return getConfig();
}

export function isConnected(cfg = bootConfig()) { return cfg.mode === 'connected'; }

export class ApiError extends Error {
  constructor(message, code, detail) {
    super(message);
    this.name = 'ApiError';
    this.code = code || 'API';
    this.detail = detail || null;
    this.authRequired = /TOKEN|SESSION|AUTH|FORBIDDEN_ROLE/i.test(String(code || ''));
    this.tokenRejected = /FORBIDDEN_TOKEN|NO_TREASURER_TOKEN/i.test(String(code || ''));
  }
}

/* ------------------------------------------------------------------ */
/* Google 로그인 (GIS)                                                 */
/* ------------------------------------------------------------------ */

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src; s.async = true; s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Google 로그인 스크립트를 불러오지 못했습니다'));
    document.head.appendChild(s);
  });
}

/**
 * GoogleAuth — ID 토큰 로그인 + (인수인계 때만) drive.file 접근 토큰.
 * 토큰은 이 객체 메모리에만 있다.
 */
export class GoogleAuth {
  constructor(config, options = {}) {
    this.config = config;
    this.gis = options.gis || null;       // 테스트·모의 주입
    this.idToken = null;
    this.idTokenExp = 0;
    this.driveToken = null;
    this.driveTokenExp = 0;
    this.onChange = options.onChange || (() => {});
  }

  get loggedIn() { return !!this.idToken && Date.now() < this.idTokenExp - 30000; }

  async ensureGis() {
    if (this.gis) return this.gis;
    await loadScript('https://accounts.google.com/gsi/client');
    if (!window.google || !window.google.accounts) throw new Error('Google 로그인을 사용할 수 없습니다');
    this.gis = window.google.accounts;
    return this.gis;
  }

  /** 게이트에 Google 공식 버튼을 그린다. */
  async renderButton(el, { onCredential } = {}) {
    const gis = await this.ensureGis();
    gis.id.initialize({
      client_id: this.config.clientId,
      callback: (res) => {
        if (res && res.credential) {
          this.setIdToken(res.credential);
          if (onCredential) onCredential(res.credential);
        }
      },
      auto_select: false,
      cancel_on_tap_outside: true,
    });
    gis.id.renderButton(el, { theme: 'filled_blue', size: 'large', shape: 'pill', text: 'signin_with', locale: 'ko' });
  }

  setIdToken(token) {
    const claims = decodeJwt(token);
    this.idToken = token;
    this.idTokenExp = (Number(claims.exp) || 0) * 1000 || Date.now() + 55 * 60 * 1000;
    this.onChange(this.me());
    return this.me();
  }

  me() {
    if (!this.idToken) return null;
    const c = decodeJwt(this.idToken);
    return { email: c.email, sub: c.sub, name: c.name || '', picture: c.picture || '' };
  }

  signOut() {
    this.idToken = null; this.idTokenExp = 0; this.driveToken = null; this.driveTokenExp = 0;
    this.onChange(null);
  }

  /** 인수인계 때만 drive.file 범위를 추가로 요청한다(최소 권한). */
  async getDriveToken() {
    if (this.driveToken && Date.now() < this.driveTokenExp - 30000) return this.driveToken;
    const gis = await this.ensureGis();
    return new Promise((resolve, reject) => {
      const client = gis.oauth2.initTokenClient({
        client_id: this.config.clientId,
        scope: 'https://www.googleapis.com/auth/drive.file',
        prompt: '',
        callback: (res) => {
          if (!res || !res.access_token) return reject(new ApiError('Drive 접근을 허용하지 않았습니다', 'DRIVE_CONSENT'));
          this.driveToken = res.access_token;
          this.driveTokenExp = Date.now() + (Number(res.expires_in) || 3600) * 1000;
          resolve(this.driveToken);
        },
        error_callback: (err) => reject(new ApiError('Drive 접근 요청이 취소되었습니다', 'DRIVE_CONSENT', err)),
      });
      client.requestAccessToken({ prompt: 'consent' });
    });
  }
}

export function decodeJwt(token) {
  try {
    const part = String(token).split('.')[1];
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(decodeURIComponent(escape(atob(pad))));
  } catch (e) {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* Apps Script 호출                                                    */
/* ------------------------------------------------------------------ */

/**
 * GAS는 CORS 응답 헤더를 보장하지 않는다. 본문을 text/plain으로 보내는 단순 요청(POST)과
 * GET+callback(JSONP) 두 경로를 둔다. 실제 동작 여부는 배포 후 확인해야 한다.
 */
/**
 * Android WebView(appassets 오리진)에서는 fetch가 Apps Script로 나가지 못하고
 * "Failed to fetch"가 나는 경우가 있어, 네이티브 브리지 HTTP를 우선 사용한다.
 * 브리지가 없으면(웹) 기존 fetch로 동작한다.
 */
function nativeHttp(method, url, body) {
  const bridge = (typeof window !== 'undefined' && (window.BluepocketNative || window.AndroidBridge)) || null;
  if (!bridge || typeof bridge.httpRequest !== 'function') return null;
  if (!window.__bpHttpPending) {
    window.__bpHttpPending = {};
    window.__bpNativeHttp = (id, ok, text) => {
      const p = window.__bpHttpPending[id];
      if (!p) return;
      delete window.__bpHttpPending[id];
      if (ok) p.resolve(String(text == null ? '' : text));
      else p.reject(new ApiError(String(text || '네트워크 오류'), 'NETWORK'));
    };
  }
  return new Promise((resolve, reject) => {
    const id = 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const timer = setTimeout(() => {
      delete window.__bpHttpPending[id];
      reject(new ApiError('서버 응답이 늦어 연결을 중단했습니다', 'NETWORK_TIMEOUT'));
    }, 45000);
    window.__bpHttpPending[id] = {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    };
    try {
      bridge.httpRequest(id, method, url, body || '');
    } catch (e) {
      delete window.__bpHttpPending[id];
      clearTimeout(timer);
      reject(new ApiError('네트워크 요청을 시작하지 못했습니다', 'NETWORK'));
    }
  });
}

export class ApiClient {
  constructor(config, auth, options = {}) {
    this.config = config;
    this.auth = auth;
    this.fetchImpl = options.fetch || ((...a) => fetch(...a));
    this.onAuthRequired = options.onAuthRequired || (() => {});
  }

  async requestText(method, url, body) {
    const viaNative = nativeHttp(method, url, body);
    if (viaNative) return viaNative;
    const res = await this.fetchImpl(url, {
      method,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: method === 'GET' ? undefined : body,
    });
    return res.text();
  }

  async post(action, payload = {}) {
    const url = normalizeAppsScriptUrl(this.config.appsScriptUrl);
    if (!url) throw new ApiError('서버 주소가 설정되지 않았습니다', 'NO_CONFIG');
    const idToken = this.auth?.idToken || '';
    const token = this.config.treasurerToken || '';
    const text = await this.requestText('POST', url, JSON.stringify({ action, idToken, token, payload }));
    return this.parse(text);
  }

  async get(action, params = {}) {
    const url = new URL(normalizeAppsScriptUrl(this.config.appsScriptUrl));
    url.searchParams.set('action', action);
    Object.keys(params).forEach((k) => url.searchParams.set(k, params[k]));
    if (this.auth?.idToken) url.searchParams.set('idToken', this.auth.idToken);
    const text = await this.requestText('GET', url.toString(), '');
    return this.parse(text);
  }

  parse(text) {
    let data;
    try { JSON.parse(text); } catch (e) { throw new ApiError('서버 응답을 읽지 못했습니다. 배포 주소와 접근 권한을 확인해 주세요.', 'BAD_RESPONSE', String(text).slice(0, 200)); }
    data = JSON.parse(text);
    if (!data || data.ok !== true) {
      const code = (data && data.error) || 'API_ERROR';
      const err = new ApiError((data && data.message) || '요청을 처리하지 못했습니다', code, data);
      if (err.authRequired) this.onAuthRequired(err);
      throw err;
    }
    return data.data;
  }
}

/* ------------------------------------------------------------------ */
/* 인수인계 서버 adapter (drive.file) — 실제 계정 없이는 미검증        */
/* ------------------------------------------------------------------ */

/**
 * 서버(Code.gs)와 새 총무의 drive.file 토큰으로 인수인계를 수행한다.
 *  - 새 Sheet/폴더는 새 총무 계정이 소유한다.
 *  - GAS 계정에는 편집자로 공유한다(고정 인프라).
 */
export function createServerAdapter({ api, auth, gasAccountEmail }) {
  const drive = async (path, init = {}) => {
    const token = await auth.getDriveToken();
    const res = await fetch(`https://www.googleapis.com/${path}`, {
      ...init,
      headers: Object.assign({ Authorization: `Bearer ${token}` }, init.headers || {}),
    });
    if (!res.ok) throw new ApiError(`Drive/Sheets 오류 ${res.status}`, 'DRIVE_API', await res.text().catch(() => ''));
    return res.status === 204 ? null : res.json();
  };

  let target = null;
  let lock = null;
  let expected = null;
  let counts = null;

  return {
    async begin(args) {
      lock = await api.post('handover.begin', args);
      return lock;
    },
    async createTarget({ toMember }) {
      const folder = await drive('drive/v3/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `블루포켓_영수증_${new Date().toISOString().slice(0, 10)}`, mimeType: 'application/vnd.google-apps.folder' }),
      });
      const sheet = await drive('sheets/v4/spreadsheets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ properties: { title: `블루포켓 장부 (${toMember.name})`, locale: 'ko_KR', timeZone: 'Asia/Seoul' } }),
      });
      const share = (fileId) => drive(`drive/v3/files/${fileId}/permissions?sendNotificationEmail=false&supportsAllDrives=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'writer', type: 'user', emailAddress: gasAccountEmail }),
      });
      await share(folder.id);
      await share(sheet.spreadsheetId);
      target = { folderId: folder.id, sheetId: sheet.spreadsheetId, ownerEmail: toMember.email };
      return { id: sheet.spreadsheetId, sheetId: sheet.spreadsheetId, receiptFolderId: folder.id, ownerEmail: toMember.email, label: `${toMember.name} 드라이브` };
    },
    async copy({ target: t, snapshot, receipts }) {
      expected = {
        members: (snapshot.members || []).length,
        events: (snapshot.events || []).length,
        payments: (snapshot.payments || []).length,
        expenses: (snapshot.expenses || []).length,
        notices: (snapshot.notices || []).length,
        rejections: (snapshot.rejections || []).length,
        income: (snapshot.totals && snapshot.totals.income) || 0,
        expense: (snapshot.totals && snapshot.totals.expense) || 0,
      };
      counts = { receipts: (snapshot.expenses || []).filter((e) => e.receipt).length };
      const tabs = buildTabs(snapshot);
      await drive(`sheets/v4/spreadsheets/${t.sheetId}/values:batchUpdate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: tabs.map((tab) => ({ range: `${tab.name}!A1`, values: tab.values })),
        }),
      });
      let count = 0;
      for (const r of receipts) {
        const got = await api.post('receipts.get', { expenseId: r.expenseId });
        const base64 = String(got.dataUrl || '').split(',')[1] || '';
        if (!base64) continue;
        const meta = { name: `${r.expenseId}.jpg`, parents: [t.receiptFolderId] };
        const form = new FormData();
        form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
        form.append('file', new Blob([base64ToBytes(base64)], { type: 'image/jpeg' }), `${r.expenseId}.jpg`);
        const token = await auth.getDriveToken();
        const up = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true', {
          method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
        });
        if (!up.ok) throw new ApiError('영수증 업로드 실패', 'DRIVE_UPLOAD', await up.text().catch(() => ''));
        count += 1;
      }
      const totals = tabs.find((x) => x.name === '요약')?.values || [];
      return {
        payments: (snapshot.payments || []).length,
        expenses: (snapshot.expenses || []).length,
        receipts: count,
        totalsRows: totals.length,
      };
    },
    async verify({ target: t, snapshot, expected }) {
      const res = await api.post('handover.verify', {
        sheetId: t.sheetId, receiptFolderId: t.receiptFolderId, expected,
        counts: {
          payments: (snapshot.payments || []).length,
          expenses: (snapshot.expenses || []).length,
          receipts: (snapshot.expenses || []).filter((e) => e.receipt).length,
        },
      });
      return { ok: !!res.ok, problems: res.problems || [], receipts: res.receipts || 0 };
    },
    async commit(args) {
      const res = await api.post('handover.commit', {
        handoverId: args.handoverId, sheetId: args.target.sheetId,
        receiptFolderId: args.target.receiptFolderId, toMemberId: args.toMemberId,
        versionToken: args.versionToken, expected, counts,
      });
      return { sheetId: res.sheetId, receiptFolderId: res.receiptFolderId, ownerEmail: args.target.ownerEmail };
    },
    async revoke({ handoverId }) {
      const res = await api.post('handover.revoke', { handoverId });
      return { revoked: !!res.revoked, message: res.message || '' };
    },
    async abort({ handoverId, reason, stage }) {
      try { await api.post('handover.abort', { handoverId, reason, stage }); } catch (e) { /* 기록 실패는 무시 */ }
    },
  };
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 스냅샷을 시트 탭으로 바꾼다(복사 검증용). */
export function buildTabs(snapshot) {
  const table = (name, rows, headers) => ({ name, values: [headers].concat(rows) });
  return [
    table('요약', [['총수입', (snapshot.totals && snapshot.totals.income) || 0], ['총지출', (snapshot.totals && snapshot.totals.expense) || 0], ['잔액', (snapshot.totals && snapshot.totals.balance) || 0]], ['항목', '값']),
    table('멤버', (snapshot.members || []).map((m) => [m.id, m.name, m.email || '', m.role || '', m.status, m.joined || '', m.left || '', m.treasurer ? '총무' : '', m.exemptRegular ? '면제' : '']), ['ID', '이름', '이메일', '직책', '상태', '가입일', '탈퇴일', '역할', '정기회비']),
    table('모임', (snapshot.events || []).map((e) => [e.id, e.name, e.date, e.amount, (e.attendees || []).join(','), e.memo || '']), ['ID', '이름', '날짜', '1인당', '참석자', '메모']),
    table('입금', (snapshot.payments || []).map((p) => [p.id, p.memberId, p.kind, p.eventId || '', p.paidAt, p.amount, JSON.stringify(p.allocations || []), p.memo || '']), ['ID', '멤버ID', '구분', '모임ID', '입금일', '금액', '배분', '메모']),
    table('지출', (snapshot.expenses || []).map((e) => [e.id, e.date, e.vendor || '', e.memo || '', JSON.stringify(e.menus || []), e.deliveryFee || 0, e.discount || 0, e.receipt ? 'Y' : '']), ['ID', '날짜', '집행처', '메모', '메뉴', '배달비', '할인', '영수증']),
    table('공지', (snapshot.notices || []).map((n) => [n.id, n.title, n.body, n.pinned ? 'Y' : '', n.createdAt]), ['ID', '제목', '내용', '고정', '작성시각']),
    table('거절이력', (snapshot.rejections || []).map((r) => [r.id, r.memberId, r.name, r.email, r.rejectedAt, r.reason]), ['ID', '멤버ID', '이름', '이메일', '거절일', '사유']),
    table('설정', Object.keys(snapshot.settings || {}).map((k) => [k, JSON.stringify(snapshot.settings[k])]), ['키', '값']),
  ];
}

/* ------------------------------------------------------------------ */
/* FCM (앱 종료 상태 공지 푸시)                                         */
/* ------------------------------------------------------------------ */

export function firebaseConfigured(cfg = bootConfig()) {
  const f = cfg.firebase || {};
  return !!(f.apiKey && f.projectId && f.messagingSenderId && cfg.vapidKey);
}

export function pushSupport() {
  if (typeof window === 'undefined') return { supported: false, reason: '브라우저 아님' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return { supported: false, reason: '이 브라우저는 푸시를 지원하지 않습니다' };
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (ios && !standalone) return { supported: false, reason: 'iOS는 홈 화면에 추가한 앱에서만 알림을 받을 수 있습니다(iOS 16.4+)' };
  return { supported: true, reason: '' };
}
