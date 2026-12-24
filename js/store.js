/**
 * 블루포켓 store — 상태, 계산, 권한 가드, 저장. (2차: 정기/특별 회비 분리)
 *
 * 핵심 규칙
 *  - 정기회비는 규칙(duesHistory: 시작월·금액)으로 계산한다. v0.4.8 기본 규칙은 2026-10부터 20,000원,
 *    2027-01부터 40,000원이다. 입금 1건은 여러 달에 배분(allocation)된다.
 *  - 면제는 전체 면제(exemptRegular) 또는 기간 면제(exemptFrom~exemptTo, exemptTo 없으면 시작월부터 계속)다.
 *  - 현금 수입은 실제 입금일(paidAt)에 한 번만 잡고, 회비 충족은 배분 월로 판단한다.
 *  - 특별회비는 모임별 참석자에게만 청구하며, 정기회비를 대신하지 않는다.
 *  - 정기회비 면제는 멤버별 독립 설정이다(모수에서 제외, 특별회비 대상에는 포함).
 *  - 쓰기 함수는 모두 assertTreasurer()를 통과해야 한다.
 *  - 저장 실패는 조용히 넘기지 않고 PERSIST 오류로 올려 화면에 보이게 한다.
 */

import { SAMPLE_DATA, YEAR, REGULAR_DUES } from './data.sample.js';
import { matchMember, isOtherIncomeText } from './bank-alert.js';

/** 정기회비 규칙 기본값(v0.4.8~). 서버 설정(duesHistory)이 있으면 그 값이 우선한다.
 *  구버전 Apps Script가 아직 duesHistory를 내려주지 않을 때 쓰는 보정값이다. */
export const DEFAULT_DUES_HISTORY = [
  { from: '2026-10', amount: 20000, note: '정기회비 시작' },
  { from: '2027-01', amount: 40000, note: '2027년 1월부터 40,000원' },
];

/** 기타수입(이자·결제 당첨금·캐시백 등) 전용 시스템 멤버 */
export const OTHER_INCOME_MEMBER_ID = 'M00';
export const OTHER_INCOME_MEMBER_NAME = '기타수입';

/** 지출 구분(수입 구분과 별개). v0.4.10: 화면 명칭은 정기모임·비정기모임·일반지출.
 *  저장 값(key)과 예전 표시 문자열(정기·비정기·일반)은 하위 호환으로 그대로 읽는다. */
export const EXPENSE_CATEGORIES = [
  { key: 'regular', label: '정기모임', aliases: ['정기'] },
  { key: 'irregular', label: '비정기모임', aliases: ['비정기'] },
  { key: 'general', label: '일반지출', aliases: ['일반'] },
];
export function expenseCategoryLabel(key) {
  const hit = EXPENSE_CATEGORIES.find((c) => c.key === key || c.label === key || c.aliases.includes(key));
  return hit ? hit.label : '';
}
export function normalizeExpenseCategory(v) {
  const hit = EXPENSE_CATEGORIES.find((c) => c.key === v || c.label === v || c.aliases.includes(v));
  return hit ? hit.key : '';
}

/** 품목별 할인 모델(v0.4.7~)인지: 품목에 discount 필드가 있으면 품목별 할인.
 *  v0.4.6까지의 기록은 품목에 discount 필드가 없고 지출 전체 discount 필드를 쓴다. */
export function hasItemDiscountModel(e) {
  return !!e && (e.menus || []).some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount'));
}
/** 품목 한 줄 합계(단가×수량 + 옵션, 할인 전) */
export function menuSubtotal(menu) {
  const own = won(menu.unitPrice) * (Number(menu.qty) || 0);
  const opts = (menu.options || []).reduce((s, o) => s + won(o.unitPrice) * (Number(o.qty) || 0), 0);
  return own + opts;
}
/** 품목별 할인 금액(품목별 할인 모델일 때만) */
export function menuDiscount(menu) {
  if (!menu || !Object.prototype.hasOwnProperty.call(menu, 'discount')) return 0;
  return Math.max(0, won(menu.discount));
}
/** 품목 실합계(품목 할인 차감 후) */
export function menuTotal(menu) {
  return menuSubtotal(menu) - menuDiscount(menu);
}

const STORAGE_KEY = 'bluepocket.state.v2';
const SETTINGS_KEY = 'bluepocket.settings';

export const ROLES = {
  treasurer: { key: 'treasurer', label: '총무', memberId: 'M01' },
  member: { key: 'member', label: '멤버', memberId: 'M03' },
  pending: { key: 'pending', label: '승인 대기', memberId: 'M08' },
  blocked: { key: 'blocked', label: '이용 제한', memberId: 'M06' },
};

export const ROLE_OPTIONS = ['단장', '고문', '보컬', '드럼', '일렉', '건반', '베이스'];
/** 표시 순서: 항상 직책(총무 → 단장 → 고문) → 파트(보컬 → 드럼 → 일렉 → 건반 → 베이스 → 직접 입력) */
export const ROLE_POSITIONS = ['총무', '단장', '고문'];
export const ROLE_PARTS = ['보컬', '드럼', '일렉', '건반', '베이스'];
export function splitRoleTokens(v) {
  if (Array.isArray(v)) return v.map((s) => String(s || '').trim()).filter(Boolean);
  return String(v || '').split(/[,/·|]/).map((s) => s.trim()).filter(Boolean);
}
/** 멤버의 직책·파트 토큰(표시 순서 고정). 총무는 기존 treasurer 권한과 연동한다. */
export function memberRoleTokens(m) {
  const raw = splitRoleTokens(m && m.role).filter((t) => t !== '멤버' && t !== '시스템');
  const set = new Set();
  if (m && m.treasurer) set.add('총무');
  raw.forEach((t) => {
    if (t === '총무' && !(m && m.treasurer)) return;
    set.add(t);
  });
  const out = [];
  ROLE_POSITIONS.forEach((t) => { if (set.has(t)) out.push(t); });
  ROLE_PARTS.forEach((t) => { if (set.has(t)) out.push(t); });
  Array.from(set).forEach((t) => { if (!ROLE_POSITIONS.includes(t) && !ROLE_PARTS.includes(t)) out.push(t); });
  return out;
}
export function roleTokenKind(token) {
  return ROLE_POSITIONS.includes(token) ? 'position' : 'part';
}
/** 역할 문자열에서 직책(총무·단장·고문) 토큰만 고정 순서로 뽑는다. 변경 로그는 직책만 기록한다(v0.4.11). */
export function rolePositionTokens(v) {
  const set = new Set(splitRoleTokens(v));
  return ROLE_POSITIONS.filter((t) => set.has(t));
}
/**
 * v0.4.11 보완: 회원 변경 로그 필터(순수 함수). 로컬·동기화 수신·대기(payload) 로그에 같은 기준을 쓴다.
 *  - 악기 파트만 바뀐 항목('파트 변경', 또는 '직책·파트 변경: A → B'에서 직책 변화 없음)만 제거한다.
 *  - 혼합 직책+파트 항목은 직책(총무·단장·고문)이 바뀐 경우에만 '직책 변경' 한 번으로 보존한다.
 *  - 기존 이름·가입일 변경 이력, 비활성화·재활성화·면제 등 그 밖의 기록은 지우지 않고 보존한다.
 *  - 회원의 현재 직책·파트(member.role)는 건드리지 않는다.
 *  - 카테고리별 건수(stats)를 함께 돌려주어 마이그레이션 미리보기를 분리한다.
 */
export function sanitizeMemberChangeLogs(list) {
  const out = [];
  const stats = { partOnlyRemoved: 0, mixedConverted: 0, nameJoinPreserved: 0, otherPreserved: 0 };
  (Array.isArray(list) ? list : []).forEach((x) => {
    let e;
    if (typeof x === 'string') e = { at: '', type: 'log', text: x };
    else if (!x) return;
    else e = { at: String(x.at || ''), type: String(x.type || 'log'), text: String(x.text || '') };
    const t = e.text.trim();
    if (!t) return;
    const mixed = /^직책\s*[·,]?\s*파트\s*변경\s*:\s*(.*?)\s*→\s*(.*)$/.exec(t);
    if (mixed) {
      const before = rolePositionTokens(mixed[1]);
      const after = rolePositionTokens(mixed[2]);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        out.push({ at: e.at, type: 'role', text: `직책 변경: ${before.join(', ') || '없음'} → ${after.join(', ') || '없음'}` });
        stats.mixedConverted += 1;
      } else {
        stats.partOnlyRemoved += 1;
      }
      return;
    }
    if (e.type === 'role' || e.type === 'part') {
      if (/파트\s*변경/.test(t) && !/직책\s*변경/.test(t)) { stats.partOnlyRemoved += 1; return; }
    }
    if (/^(이름|가입일)\s*변경\s*:/.test(t)) { stats.nameJoinPreserved += 1; out.push(e); return; }
    stats.otherPreserved += 1;
    out.push(e);
  });
  return { entries: out, stats };
}
/** 마이그레이션 결과(배열). 내부적으로 동일한 필터를 적용한다. */
export function migrateMemberChangeLogs(list) {
  return sanitizeMemberChangeLogs(list).entries;
}
/** 선택한 토큰을 저장용 role 문자열로. 비어 있으면 '총무'/'멤버'로 보존한다. */
export function serializeMemberRole(tokens, treasurer = false) {
  const raw = splitRoleTokens(tokens).filter((t) => t && t !== '총무' && t !== '멤버' && t !== '시스템');
  const set = new Set(raw);
  const out = [];
  if (treasurer) out.push('총무');
  ROLE_POSITIONS.filter((t) => t !== '총무' && set.has(t)).forEach((t) => { if (!out.includes(t)) out.push(t); });
  ROLE_PARTS.filter((t) => set.has(t)).forEach((t) => { if (!out.includes(t)) out.push(t); });
  Array.from(set).filter((t) => !ROLE_POSITIONS.includes(t) && !ROLE_PARTS.includes(t))
    .forEach((t) => { if (!out.includes(t)) out.push(t); });
  return out.length ? out.join(', ') : (treasurer ? '총무' : '멤버');
}
export function memberRoleLabel(m) {
  const tokens = memberRoleTokens(m);
  return tokens.length ? tokens.join(' · ') : (String((m && m.role) || '').trim() || '멤버');
}

export function clone(v) { return JSON.parse(JSON.stringify(v)); }
export function won(n) { return Math.round(Number(n) || 0); }
export function fmtWon(n) { return won(n).toLocaleString('ko-KR'); }
export function ym(dateStr) { return String(dateStr || '').slice(0, 7); }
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
export function monthLabel(p) { return `${Number(String(p).slice(5, 7))}월`; }
export function pad2(n) { return String(n).padStart(2, '0'); }

/** 한국 시간 기준 오늘 */
export function kstToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { y: Number(get('year')), m: Number(get('month')), d: Number(get('day')) };
}
export function kstPeriod(now = new Date()) {
  const t = kstToday(now);
  return `${t.y}-${pad2(t.m)}`;
}
export function kstDateStr(now = new Date()) {
  const t = kstToday(now);
  return `${t.y}-${pad2(t.m)}-${pad2(t.d)}`;
}

function normalizeDuesHistory(list) {
  const byFrom = new Map();
  (Array.isArray(list) ? list : []).forEach((r) => {
    if (!r || !/^\d{4}-\d{2}$/.test(String(r.from || '')) || !(won(r.amount) > 0)) return;
    byFrom.set(String(r.from), { from: String(r.from), amount: won(r.amount), at: r.at || '', note: r.note || '' });
  });
  return Array.from(byFrom.values()).sort((a, b) => a.from.localeCompare(b.from));
}

function normalizeChangeLogs(list) {
  /* v0.4.11 보완: 기기에 남아 있는 옛 파트 로그도 로컬에서 같은 기준으로 걸러 낸다. */
  return sanitizeMemberChangeLogs(list).entries;
}
function normalizeExemptPeriods(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach((r) => {
    const from = String((r && r.from) || '').slice(0, 7);
    const toRaw = r && r.to ? String(r.to).slice(0, 7) : '';
    if (!/^\d{4}-\d{2}$/.test(from)) return;
    if (toRaw && !/^\d{4}-\d{2}$/.test(toRaw)) return;
    if (toRaw && toRaw < from) return;
    out.push({ from, to: toRaw || null });
  });
  out.sort((a, b) => a.from.localeCompare(b.from));
  const merged = [];
  out.forEach((r) => {
    const last = merged[merged.length - 1];
    if (!last) { merged.push({ from: r.from, to: r.to }); return; }
    if (last.to === null) return;
    const ly = Number(last.to.slice(0, 4));
    const lm = Number(last.to.slice(5, 7));
    const nextOfLast = lm >= 12 ? `${ly + 1}-01` : `${ly}-${String(lm + 1).padStart(2, '0')}`;
    if (r.from <= nextOfLast) {
      if (r.to === null || r.to > last.to) last.to = r.to;
    } else merged.push({ from: r.from, to: r.to });
  });
  return merged;
}

function withStateShape(s) {
  if (!Array.isArray(s.bankAlerts)) s.bankAlerts = [];
  (s.members || []).forEach((m) => {
    if (!m) return;
    if (m.changeLogs != null) m.changeLogs = normalizeChangeLogs(m.changeLogs);
    if (m.exemptPeriods != null) m.exemptPeriods = normalizeExemptPeriods(m.exemptPeriods);
  });
  if (!Array.isArray(s.events)) s.events = [];
  if (!Array.isArray(s.notices)) s.notices = [];
  if (!Array.isArray(s.rejections)) s.rejections = [];
  if (!Array.isArray(s.handovers)) s.handovers = [];
  if (!s.settings || typeof s.settings !== 'object') s.settings = {};
  if (typeof s.settings.duesHistory === 'string') {
    try { s.settings.duesHistory = JSON.parse(s.settings.duesHistory); } catch (e) { delete s.settings.duesHistory; }
  }
  if (s.settings.duesHistory != null) s.settings.duesHistory = normalizeDuesHistory(s.settings.duesHistory);
  if (typeof s.settings.duesChangeLog === 'string') {
    try { s.settings.duesChangeLog = JSON.parse(s.settings.duesChangeLog); } catch (e) { s.settings.duesChangeLog = []; }
  }
  if (!Array.isArray(s.settings.duesChangeLog)) s.settings.duesChangeLog = [];
  return s;
}

export function emptyState() { return withStateShape(clone(SAMPLE_DATA)); }

export function createStore(options = {}) {
  const storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : memoryStorage());
  const seed = options.seed || emptyState;
  let lastError = null;
  let state = loadState();

  function loadState() {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.members) && Array.isArray(parsed.payments) && Array.isArray(parsed.expenses)) return withStateShape(parsed);
      }
    } catch (e) { /* 손상된 저장값은 샘플로 되돌린다 */ }
    return withStateShape(seed());
  }

  /** 저장. 실패하면 PERSIST 오류를 던져 화면이 반드시 알 수 있게 한다. */
  function persist() {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(state));
      lastError = null;
      return true;
    } catch (e) {
      lastError = e;
      const err = new Error('기기에 저장하지 못했습니다. 저장 공간을 확인한 뒤 다시 시도해 주세요.');
      err.code = 'PERSIST';
      err.cause = e;
      throw err;
    }
  }

  function getLastError() { return lastError; }

  /* ---------------- settings (기기 저장) ---------------- */
  const DEFAULT_SETTINGS = () => ({
    theme: 'dark',
    scale: 'auto',
    driveFolderId: '1yWdSBtbzhBEOx7MIdiwNtbceC_wYL2Ry',
    /** 멤버별 악보함 마지막 새로고침 시각 (악보 공지 배너 닫기) */
    musicRefreshAt: {},
    /** 멤버별 알림 권한 안내를 본 시각 */
    pushAskedAt: {},
    /** 총무 1인 전용 모드(기본). 끄면 기존 로그인·전체 메뉴 모드로 돌아간다. */
    treasurerOnly: true,
    /** 숨긴 메뉴(악보함·멤버 승인·공지/알림)를 레거시 화면으로 다시 켤지 여부 */
    showHiddenMenus: false,
  });
  const settings = {
    get() {
      try {
        const raw = storage.getItem(SETTINGS_KEY);
        return Object.assign(DEFAULT_SETTINGS(), raw ? JSON.parse(raw) : {});
      } catch (e) {
        return DEFAULT_SETTINGS();
      }
    },
    set(patch) {
      const next = Object.assign(this.get(), patch);
      try {
        storage.setItem(SETTINGS_KEY, JSON.stringify(next));
      } catch (e) {
        const err = new Error('화면 설정을 저장하지 못했습니다.');
        err.code = 'PERSIST';
        throw err;
      }
      return next;
    },
  };

  /* ---------------- session ---------------- */
  function defaultTreasurerId() {
    const t = (state.members || []).find((m) => m && m.treasurer);
    return t ? t.id : ROLES.treasurer.memberId;
  }
  let session = { role: 'treasurer', memberId: defaultTreasurerId() };
  function setRole(role, memberId) {
    if (!ROLES[role]) role = 'member';
    const treasId = (state.members.find((m) => m.treasurer) || {}).id;
    const fallback = role === 'treasurer' ? (treasId || ROLES.treasurer.memberId) : ROLES[role].memberId;
    session = { role, memberId: memberId || fallback };
    return session;
  }
  function currentMember() {
    const m = state.members.find((x) => x.id === session.memberId);
    return m || { id: session.memberId, name: ROLES[session.role]?.label || '멤버', role: '' };
  }
  function isTreasurer() {
    const m = memberById(session.memberId);
    return session.role === 'treasurer' && !!m && m.treasurer === true;
  }
  function canAccess() { return session.role === 'treasurer' || session.role === 'member'; }

  function assertTreasurer(action) {
    if (!isTreasurer()) {
      const err = new Error('총무만 할 수 있는 작업입니다' + (action ? ` (${action})` : ''));
      err.code = 'FORBIDDEN';
      throw err;
    }
    return true;
  }

  /* ---------------- 기본값 ---------------- */
  /** 정기회비 규칙 목록(시작월 오름차순). 서버 값이 없으면 기본 규칙을 쓴다. */
  function duesRules() {
    const hist = normalizeDuesHistory(state.settings && state.settings.duesHistory);
    if (hist.length) return hist;
    return DEFAULT_DUES_HISTORY.map((r) => Object.assign({ at: '', note: '' }, r));
  }
  /** 해당 월에 적용되는 정기회비 */
  function duesForPeriod(period) {
    const p = String(period || '').slice(0, 7);
    const rules = duesRules();
    let hit = rules[0];
    rules.forEach((r) => { if (r.from <= p) hit = r; });
    return won(hit.amount);
  }
  /** 지금 달(이번 달)에 적용되는 정기회비 */
  function regularDues() {
    return duesForPeriod(kstPeriod());
  }
  /** 정기회비 변경 로그(최신순) */
  function duesChangeLog() {
    const log = state.settings && Array.isArray(state.settings.duesChangeLog) ? state.settings.duesChangeLog : [];
    return log.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }
  /** 정기회비 금액 변경: 적용 시작월과 새 금액을 받아 규칙·로그에 남긴다. 과거 월 계산은 그대로 둔다. */
  function changeDues(input) {
    assertTreasurer('정기회비 변경');
    const amount = won(input && input.amount);
    const from = String((input && input.from) || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(from)) throw new Error('적용 시작월을 선택하세요');
    if (!(amount > 0)) throw new Error('정기회비는 1원 이상이어야 합니다');
    const rules = duesRules().map((r) => ({ from: r.from, amount: r.amount, at: r.at || '', note: r.note || '' }));
    const last = rules[rules.length - 1];
    if (from < last.from) throw new Error(`이미 ${last.from}부터 적용 예정인 변경이 있습니다. 그 달 이후나 같은 달을 선택하세요.`);
    const prevAmount = duesForPeriod(from);
    if (from === last.from && prevAmount === amount) throw new Error('이미 같은 금액으로 적용되어 있습니다');
    const at = new Date().toISOString();
    const idx = rules.findIndex((r) => r.from === from);
    if (idx >= 0) rules[idx] = Object.assign({}, rules[idx], { amount, at });
    else rules.push({ from, amount, at, note: '' });
    rules.sort((a, b) => a.from.localeCompare(b.from));
    state.settings = state.settings || {};
    state.settings.duesHistory = rules;
    state.settings.duesChangeLog = (Array.isArray(state.settings.duesChangeLog) ? state.settings.duesChangeLog : [])
      .concat([{ at, from, prevAmount, newAmount: amount }]);
    persist();
    return { rules, log: duesChangeLog() };
  }
  function year() { return state.meta?.year || YEAR; }

  /* ---------------- members ---------------- */
  function members() { return state.members.slice(); }
  function memberById(id) { return state.members.find((m) => m.id === id) || null; }
  function events() { return (state.events || []).slice(); }
  function eventById(id) { return (state.events || []).find((e) => e.id === id) || null; }

  function joinedYm(m) { return m.joined ? ym(m.joined) : '0000-00'; }
  function leftYm(m) { return m.left ? ym(m.left) : null; }

  /** 시스템(기타수입) 멤버 여부: 정기회비·멤버 수 통계에서 제외한다. */
  function isSystemMember(m) {
    return !!m && (m.status === 'system' || m.id === OTHER_INCOME_MEMBER_ID || m.name === OTHER_INCOME_MEMBER_NAME);
  }

  /** 구버전 Apps Script(0.4.8 미만)로 연결되어 있는지(meta.buildVersion 기준). */
  function isLegacyBackendMeta() {
    const bv = String((state.meta && state.meta.buildVersion) || '');
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(bv);
    if (!m) return false;
    const v = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
    return v > 0 && v < 408;
  }
  /** 해당 월 면제 여부. exemptFrom(YYYY-MM)이 있으면 그 달부터 exemptTo(없으면 계속)까지, 없으면 exemptRegular(전체 면제). */
  function periodInRange(period, r) {
    if (!r || !r.from) return false;
    return period >= r.from && (!r.to || period <= r.to);
  }
  /** 멤버의 모든 면제 구간(기본 설정 + 휴면 기간 등 추가 구간, 정렬·병합) */
  function exemptionPeriods(m) {
    if (!m) return [];
    const out = [];
    const e = exemptionOf(m);
    if (e.type === 'from' || e.type === 'range') out.push({ from: e.from, to: e.type === 'range' ? e.to : null });
    normalizeExemptPeriods(m.exemptPeriods).forEach((r) => out.push(r));
    return normalizeExemptPeriods(out);
  }
  function isExemptForPeriod(m, period) {
    if (!m) return false;
    const e = exemptionOf(m);
    if (e.type === 'always') return true;
    if (exemptionPeriods(m).some((r) => periodInRange(period, r))) return true;
    return false;
  }
  /** 면제 배지 라벨 목록(기본 구간 + 추가 구간 순서) */
  function exemptionBadgeLabels(m) {
    if (!m) return [];
    const e = exemptionOf(m);
    const labels = [];
    if (e.type === 'always') labels.push('면제');
    const periods = exemptionPeriods(m);
    periods.forEach((r) => {
      const text = r.to ? `${r.from}~${r.to} 면제` : `${r.from}~ 면제`;
      if (!labels.includes(text)) labels.push(text);
    });
    return labels;
  }
  function exemptionLabel(m) {
    return exemptionBadgeLabels(m).join(' · ');
  }
  /** 추가 면제 구간(휴면 기간 등)을 병합해 저장 */
  function addExemptionPeriods(id, periods) {
    assertTreasurer('면제 기간 추가');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    const before = exemptionLabel(m);
    m.exemptPeriods = normalizeExemptPeriods((m.exemptPeriods || []).concat(periods || []));
    const after = exemptionLabel(m);
    if (after !== before) pushMemberLog(m, 'exemption', `정기회비 면제 변경: ${before || '없음'} → ${after || '없음'}`);
    persist();
    return m;
  }
  function pushMemberLog(m, type, text, at) {
    if (!m) return;
    m.changeLogs = normalizeChangeLogs(m.changeLogs);
    m.changeLogs.push({ at: at || new Date().toISOString(), type: String(type || 'log'), text: String(text || '') });
    if (m.changeLogs.length > 200) m.changeLogs = m.changeLogs.slice(-200);
  }
  /** 면제 설정 형태: {type:'none'} | {type:'always'} | {type:'from', from} | {type:'range', from, to}
   *  구버전 Apps Script가 아직 exemptFrom(면제:YYYY-MM)을 내려주지 않을 때는 총무의
   *  면제 시작월(2026-12, 시트에 면제:2026-12로 기록)을 앱에서 보정한다. */
  function exemptionOf(m) {
    if (!m) return { type: 'none' };
    if (m.exemptFrom) {
      const from = String(m.exemptFrom).slice(0, 7);
      const to = m.exemptTo ? String(m.exemptTo).slice(0, 7) : '';
      return to ? { type: 'range', from, to } : { type: 'from', from };
    }
    if (m.exemptRegular) return { type: 'always' };
    if (m.treasurer && isLegacyBackendMeta()) return { type: 'from', from: '2026-12' };
    return { type: 'none' };
  }
  /** 시트 '정기회비면제' 열 문자열. 기본 표기 그대로, 추가 구간은 세미콜론으로 이어 붙인다.
   *  예: 면제 / 면제:YYYY-MM(부터 계속) / 면제:YYYY-MM~YYYY-MM / 면제:2026-12~2027-01;면제:2027-03~2027-05 */
  function exemptionCell(m) {
    const e = exemptionOf(m);
    const tokens = [];
    if (e.type === 'always') tokens.push('면제');
    else if (e.type === 'from') tokens.push(`면제:${e.from}`);
    else if (e.type === 'range') tokens.push(`면제:${e.from}~${e.to}`);
    const base = e.type === 'range' ? `${e.from}~${e.to}` : (e.type === 'from' ? `${e.from}~` : '');
    const baseFrom = (e.type === 'from' || e.type === 'range') ? e.from : '';
    normalizeExemptPeriods(m && m.exemptPeriods).forEach((r) => {
      const t = r.to ? `${r.from}~${r.to}` : `${r.from}~`;
      if (baseFrom && t === base) return;
      tokens.push(`면제:${r.to ? r.from + '~' + r.to : r.from}`);
    });
    return tokens.join(';');
  }
  /** 시트 '정기회비면제' 문자열 해석(세미콜론 다중 구간 포함) */
  function parseExemptionCell(v) {
    const raw = String(v == null ? '' : v).trim();
    if (!raw) return { exemptRegular: false, exemptFrom: null, exemptTo: null };
    const parts = raw.split(';').map((x) => x.trim()).filter(Boolean);
    let exemptRegular = false;
    const ranges = [];
    parts.forEach((s) => {
      if (s === '면제') { exemptRegular = true; return; }
      const mm = /^면제\s*:\s*(\d{4}-\d{2})(?:\s*~\s*(\d{4}-\d{2})?)?$/.exec(s);
      if (mm) { ranges.push({ from: mm[1], to: mm[2] || null }); return; }
      if (s.indexOf('면제') === 0) exemptRegular = true;
    });
    if (!ranges.length) return { exemptRegular, exemptFrom: null, exemptTo: null };
    const first = ranges[0];
    const extra = ranges.slice(1);
    const out = { exemptRegular, exemptFrom: first.from, exemptTo: first.to || null };
    if (extra.length) out.exemptPeriods = normalizeExemptPeriods(extra);
    return out;
  }
  /** 멤버 면제 설정 저장 */
  function setMemberExemption(id, spec) {
    assertTreasurer('면제 설정');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    const before = exemptionLabel(m);
    const type = (spec && spec.type) || 'none';
    const from = String((spec && spec.from) || '').slice(0, 7);
    const to = String((spec && spec.to) || '').slice(0, 7);
    if (type === 'always') { m.exemptRegular = true; m.exemptFrom = null; m.exemptTo = null; }
    else if (type === 'from') {
      if (!/^\d{4}-\d{2}$/.test(from)) throw new Error('면제 시작월을 선택하세요');
      m.exemptRegular = false; m.exemptFrom = from; m.exemptTo = null;
    } else if (type === 'range') {
      if (!/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to)) throw new Error('면제 시작월과 종료월을 선택하세요');
      if (to < from) throw new Error('면제 종료월은 시작월보다 앞설 수 없습니다');
      m.exemptRegular = false; m.exemptFrom = from; m.exemptTo = to;
    } else { m.exemptRegular = false; m.exemptFrom = null; m.exemptTo = null; }
    const after = exemptionLabel(m);
    if (after !== before) pushMemberLog(m, 'exemption', `정기회비 면제 변경: ${before || '없음'} → ${after || '없음'}`);
    persist();
    return m;
  }

  /** 정기회비 대상 여부: 활동/탈퇴, 가입월 이후, 탈퇴월까지, 면제 아님 */
  function isRegularTarget(m, period) {
    if (!m || isExemptForPeriod(m, period) || isSystemMember(m)) return false;
    if (m.status !== 'active' && m.status !== 'left') return false;
    if (joinedYm(m) > period) return false;
    if (m.status === 'left') {
      const lm = leftYm(m);
      if (!lm || lm < period) return false; // 탈퇴 다음 달부터 제외
    }
    return true;
  }

  function membersForPeriod(period) {
    /* 면제 멤버도 목록에는 면제 표시로 남기고, 대상 수·합계에서만 뺀다. */
    return state.members
      .filter((m) => !isSystemMember(m)
        && (m.status === 'active' || m.status === 'left')
        && joinedYm(m) <= period
        && !(m.status === 'left' && (!leftYm(m) || leftYm(m) < period)))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /* ---------------- 특별모임(events) ---------------- */
  function normalizeEvent(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('모임 이름을 입력하세요');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) throw new Error('모임 날짜를 입력하세요');
    const amount = won(input.amount);
    if (amount <= 0) throw new Error('1인당 금액은 1원 이상이어야 합니다');
    const attendees = Array.from(new Set(input.attendees || [])).filter((id) => memberById(id));
    if (!attendees.length) throw new Error('참석자를 1명 이상 고르세요');
    return { name, date: input.date, amount, attendees, memo: String(input.memo || '') };
  }

  function addEvent(input) {
    assertTreasurer('특별모임 추가');
    const e = Object.assign({ id: nextId('EV', state.events || []) }, normalizeEvent(input));
    state.events = state.events || [];
    state.events.push(e);
    persist();
    return e;
  }

  function updateEvent(id, input) {
    assertTreasurer('특별모임 수정');
    const idx = (state.events || []).findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('모임을 찾을 수 없습니다');
    const next = normalizeEvent(input);
    const removedWithPayments = (state.events[idx].attendees || []).filter((mid) => !next.attendees.includes(mid)
      && state.payments.some((p) => p.kind === 'special' && p.eventId === id && p.memberId === mid));
    if (removedWithPayments.length) throw new Error('납부 기록이 있는 참석자는 제외할 수 없습니다. 먼저 납부 기록을 정리하세요.');
    state.events[idx] = Object.assign({ id }, next);
    persist();
    return state.events[idx];
  }

  function removeEvent(id) {
    assertTreasurer('특별모임 삭제');
    if (state.payments.some((p) => p.kind === 'special' && p.eventId === id)) throw new Error('납부 기록이 있는 모임은 삭제할 수 없습니다');
    const idx = (state.events || []).findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('모임을 찾을 수 없습니다');
    state.events.splice(idx, 1);
    persist();
  }

  function addMember({ name, email, status = 'active', joined, role = '', note = '', exemptRegular = false, exemptFrom = null, exemptTo = null }) {
    assertTreasurer('멤버 추가');
    if (!name || !String(name).trim()) throw new Error('이름을 입력하세요');
    if (joined && !/^\d{4}-\d{2}-\d{2}$/.test(String(joined))) throw new Error('가입일을 YYYY-MM-DD 형식으로 입력하세요');
    const id = 'M' + String(state.members.length + 1).padStart(2, '0') + '-' + Math.random().toString(36).slice(2, 5);
    const from = /^\d{4}-\d{2}$/.test(String(exemptFrom || '')) ? String(exemptFrom) : null;
    const to = from && /^\d{4}-\d{2}$/.test(String(exemptTo || '')) ? String(exemptTo) : null;
    const m = {
      id, name: String(name).trim(), email: String(email || '').trim(), status,
      joined: joined ? String(joined) : kstDateStr(), left: null,
      role: String(role || '').trim() || '멤버',
      treasurer: false, exemptRegular: from ? false : !!exemptRegular, exemptFrom: from, exemptTo: to, note,
    };
    state.members.push(m);
    persist();
    return m;
  }

  function updateMember(id, patch) {
    assertTreasurer('멤버 정보 변경');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    /* v0.4.11 보완: 편집 시에도 기기에 남은 옛 파트 로그를 같은 필터로 정리한다. */
    if (Array.isArray(m.changeLogs)) m.changeLogs = normalizeChangeLogs(m.changeLogs);
    const next = Object.assign({}, patch);
    delete next.id;
    delete next.treasurer; // 총무 권한은 인수인계로만 바뀐다
    if (next.changeLogs !== undefined) delete next.changeLogs; // 로그는 전용 함수로만 남긴다
    if (next.role != null && !String(next.role).trim()) throw new Error('직책·파트를 확인하세요');
    if (next.name != null && !String(next.name).trim()) throw new Error('이름을 입력하세요');
    if (next.joined != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(next.joined))) throw new Error('가입일을 YYYY-MM-DD 형식으로 입력하세요');
    const beforeRole = memberRoleLabel(m);
    const beforePositions = rolePositionTokens(m.role);
    /* 면제 필드는 같이 넘어올 때만 바꾼다(예전 앱의 exemptRegular 체크박스 호환). */
    if (Object.prototype.hasOwnProperty.call(next, 'exemptRegular') || Object.prototype.hasOwnProperty.call(next, 'exemptFrom') || Object.prototype.hasOwnProperty.call(next, 'exemptTo')) {
      const from = next.exemptFrom && /^\d{4}-\d{2}$/.test(String(next.exemptFrom)) ? String(next.exemptFrom) : null;
      const to = from && next.exemptTo && /^\d{4}-\d{2}$/.test(String(next.exemptTo)) ? String(next.exemptTo) : null;
      if (from && to && to < from) throw new Error('면제 종료월은 시작월보다 앞설 수 없습니다');
      m.exemptFrom = from;
      m.exemptTo = to;
      m.exemptRegular = from ? false : !!next.exemptRegular;
      delete next.exemptRegular; delete next.exemptFrom; delete next.exemptTo;
    }
    Object.assign(m, next);
    /* v0.4.11: 변경 로그는 직책(총무·단장·고문) 변경만 남긴다. 악기 파트·이름·가입일 변경은 기록하지 않는다. */
    if (next.role != null) {
      const afterPositions = rolePositionTokens(m.role);
      if (JSON.stringify(afterPositions) !== JSON.stringify(beforePositions)) {
        pushMemberLog(m, 'role', `직책 변경: ${beforePositions.join(', ') || '없음'} → ${afterPositions.join(', ') || '없음'}`);
      }
      if (memberRoleLabel(m) !== beforeRole) m.roleLocalAt = new Date().toISOString();
    }
    persist();
    return m;
  }

  /** 탈퇴: 접근 회수, 이력 보존, 다음 달부터 정기회비 대상 제외. 현 총무는 본인 탈퇴 불가. */
  function leaveMember(id, dateStr) {
    assertTreasurer('탈퇴 처리');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    if (isTreasurer() && m.id === currentMember().id) {
      const err = new Error('현재 총무는 탈퇴할 수 없습니다. 먼저 총무를 인수인계해 주세요.');
      err.code = 'FORBIDDEN_TREASURER_LEAVE';
      throw err;
    }
    m.status = 'left';
    m.left = dateStr || kstDateStr();
    pushMemberLog(m, 'deactivate', `비활성화 (${m.left} · 다음 달부터 정기회비 대상 제외)`);
    persist();
    return m;
  }

  function approveMember(id) {
    assertTreasurer('멤버 승인');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    m.status = 'active';
    m.left = null;
    m.rejectedAt = null;
    m.rejectReason = '';
    if (!m.joined) m.joined = kstDateStr();
    persist();
    return m;
  }

  /** 다시 활성화: status='active'로 복구하고 비활성 기간(탈퇴 다음 달~재활성화 전 달)을 자동 면제 처리 */
  function reactivateMember(id, dateStr) {
    assertTreasurer('다시 활성화');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    if (m.status !== 'left') throw new Error('비활성 회원만 다시 활성화할 수 있습니다');
    const today = dateStr || kstDateStr();
    const reactYm = ym(today);
    const leftMonth = m.left ? ym(m.left) : '';
    m.status = 'active';
    m.left = null;
    m.rejectedAt = null;
    m.rejectReason = '';
    if (!m.joined) m.joined = today;
    let dormant = null;
    if (leftMonth && reactYm && leftMonth < reactYm) {
      const from = nextMonth(leftMonth);
      const to = prevMonth(reactYm);
      if (from <= to) {
        dormant = { from, to };
        m.exemptPeriods = normalizeExemptPeriods((m.exemptPeriods || []).concat([dormant]));
      }
    }
    pushMemberLog(m, 'reactivate', `다시 활성화${dormant ? ` · 휴면 기간 ${dormant.from}~${dormant.to} 정기회비 면제 처리` : ''}`);
    persist();
    return { member: m, dormant };
  }

  function prevMonth(period) {
    const y = Number(String(period).slice(0, 4));
    const m = Number(String(period).slice(5, 7));
    return m <= 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`;
  }

  /** 가입 거절: 화면에서는 사라지고, 내부 거절 이력은 보존한다. 재가입은 새 승인 필요. */
  function rejectMember(id, reason = '', dateStr) {
    assertTreasurer('가입 거절');
    const m = memberById(id);
    if (!m) throw new Error('멤버를 찾을 수 없습니다');
    const at = dateStr || kstDateStr();
    m.status = 'rejected';
    m.left = null;
    m.rejectedAt = at;
    m.rejectReason = String(reason || '');
    state.rejections = state.rejections || [];
    state.rejections.push({
      id: nextId('RJ', state.rejections),
      memberId: m.id,
      name: m.name,
      email: m.email || '',
      rejectedAt: at,
      reason: String(reason || ''),
      by: currentMember().id,
      source: 'manual',
    });
    persist();
    return m;
  }

  /** 재가입 신청: 거절 이력은 남기고 새 승인 대기 행을 만든다. */
  function reapplyMember({ name, email, role = '보컬', note = '' }) {
    assertTreasurer('재가입 접수');
    if (!name || !String(name).trim()) throw new Error('이름을 입력하세요');
    const prev = state.members.find((m) => m.status === 'rejected' && email && String(m.email).toLowerCase() === String(email).toLowerCase());
    if (prev) {
      prev.status = 'pending';
      prev.joined = kstDateStr();
      prev.rejectedAt = null;
      prev.rejectReason = '';
      persist();
      return prev;
    }
    return addMember({ name, email, status: 'pending', joined: kstDateStr(), role, note });
  }

  /** 거절 이력(내부 보존) */
  function rejections() { return (state.rejections || []).slice(); }

  /* ---------------- payments ---------------- */
  function payments() { return state.payments.slice(); }

  function nextId(prefix, list) {
    let n = list.length + 1;
    let id;
    do { id = prefix + String(n).padStart(3, '0') + '-' + Math.random().toString(36).slice(2, 5); n++; } while (list.some((x) => x.id === id));
    return id;
  }

  function allocatedFor(memberId, period) {
    return state.payments
      .filter((p) => p.kind === 'regular' && p.memberId === memberId)
      .reduce((s, p) => s + (p.allocations || []).filter((a) => a.period === period).reduce((x, a) => x + won(a.amount), 0), 0);
  }

  function allocationDates(memberId, period) {
    return state.payments
      .filter((p) => p.kind === 'regular' && p.memberId === memberId && (p.allocations || []).some((a) => a.period === period))
      .map((p) => p.paidAt)
      .sort();
  }

  /**
   * 정기회비 자동 배분 미리보기: 가장 오래된 미납 월 → 미래 월.
   * 반환: [{period, amount}]
   */
  function previewAllocation(memberId, amount, paidAt) {
    const m = memberById(memberId);
    const total = won(amount);
    if (!m || total <= 0) return [];
    const start = joinedYm(m);
    const lastYm = m.status === 'left' && m.left ? ym(m.left) : null;
    const baseYear = paidAt ? Number(String(paidAt).slice(0, 4)) : year();
    const endYear = baseYear + 2;
    const out = [];
    let remaining = total;
    for (let y = Number(start.slice(0, 4)); y <= endYear && remaining > 0; y++) {
      for (let mm = 1; mm <= 12 && remaining > 0; mm++) {
        const period = `${y}-${pad2(mm)}`;
        if (period < start) continue;
        if (lastYm && period > lastYm) continue;
        if (isExemptForPeriod(m, period)) continue;
        const dues = duesForPeriod(period);
        const shortfall = Math.max(0, dues - allocatedFor(memberId, period));
        if (!shortfall) continue;
        const take = Math.min(shortfall, remaining);
        out.push({ period, amount: take });
        remaining -= take;
      }
    }
    // 모든 달이 채워졌는데 금액이 남으면 마지막 다음 달부터 새 달로 적립한다.
    let y = endYear;
    let mm = 12;
    while (remaining > 0 && y < endYear + 5) {
      mm += 1;
      if (mm > 12) { mm = 1; y += 1; }
      const period = `${y}-${pad2(mm)}`;
      const take = Math.min(duesForPeriod(period), remaining);
      out.push({ period, amount: take });
      remaining -= take;
    }
    return out;
  }

  function nextMonth(period) {
    const y = Number(String(period).slice(0, 4));
    const m = Number(String(period).slice(5, 7));
    return m >= 12 ? `${y + 1}-01` : `${y}-${pad2(m + 1)}`;
  }

  /**
   * 면제 기간 중 '정기' 입금 분할(v0.4.9).
   *  - 입금일이 면제 기간 안이면 미납 과거 월(오래된 순)에만 배분한다.
   *  - 면제 종료 뒤를 포함한 미래 월에는 절대 선납 배분하지 않는다.
   *  - 배분하고 남은 금액은 같은 실제 입금일의 별도 '비정기' 레코드로 돌린다.
   */
  function exemptionSplitAllocation(m, memberId, amount, paidAt) {
    let remaining = amount;
    const allocations = [];
    const payMonth = ym(paidAt);
    let period = joinedYm(m);
    let guard = 0;
    while (period < payMonth && remaining > 0 && guard < 600) {
      guard++;
      if (isRegularTarget(m, period)) {
        const dues = duesForPeriod(period);
        const shortfall = Math.max(0, dues - allocatedFor(memberId, period));
        if (shortfall > 0) {
          const take = Math.min(shortfall, remaining);
          allocations.push({ period, amount: take });
          remaining -= take;
        }
      }
      period = nextMonth(period);
    }
    return { allocations, regularAmount: amount - remaining, otherAmount: remaining };
  }

  /**
   * 입금 입력 하나를 실제 저장 레코드 목록으로 계획한다(저장 전 미리보기와 실제 저장이 같은 규칙).
   *  - 정기 + 입금일이 면제 기간 안: 과거 미납 월 배분 + 잔액 비정기 분할
   *  - 정기 + 면제 기간 밖: 기존 미납 우선 + 적격 미래 월 선납
   *  - 비정기/기타수입/특별회비: 배분 없는 레코드 1건
   */
  function planPayment(input) {
    const memberId = String((input && input.memberId) || '');
    const m = memberById(memberId);
    if (!m) throw new Error('멤버를 선택하세요');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String((input && input.paidAt) || ''))) throw new Error('실제 입금일을 입력하세요');
    const amount = won(input.amount);
    if (amount <= 0) throw new Error('금액은 1원 이상이어야 합니다');
    const kind = input.kind === 'special' ? 'special' : (input.kind === 'other' ? 'other' : 'regular');
    const memo = String(input.memo || '');
    const paidAt = input.paidAt;
    if (kind === 'regular') {
      const payMonth = ym(paidAt);
      const exempt = isExemptForPeriod(m, payMonth);
      if (exempt) {
        const split = exemptionSplitAllocation(m, memberId, amount, paidAt);
        const records = [];
        if (split.regularAmount > 0) {
          records.push({ memberId, kind: 'regular', paidAt, amount: split.regularAmount, allocations: split.allocations, memo });
        }
        if (split.otherAmount > 0) {
          records.push({ memberId, kind: 'other', paidAt, amount: split.otherAmount, allocations: [], memo });
        }
        return {
          memberId, member: m, kind, paidAt, amount, memo,
          effectiveKind: split.regularAmount > 0 ? 'regular' : 'other',
          split: {
            exempt: true, allocations: split.allocations,
            regularAmount: split.regularAmount, otherAmount: split.otherAmount,
            hasSplit: split.regularAmount > 0 && split.otherAmount > 0,
          },
          records,
        };
      }
      const allocations = previewAllocation(memberId, amount, paidAt);
      return {
        memberId, member: m, kind, paidAt, amount, memo, effectiveKind: 'regular',
        split: { exempt: false, allocations, regularAmount: amount, otherAmount: 0, hasSplit: false },
        records: [{ memberId, kind: 'regular', paidAt, amount, allocations, memo }],
      };
    }
    if (kind === 'special') {
      if (!input.eventId) throw new Error('특별 행사를 선택하세요');
      return {
        memberId, member: m, kind, paidAt, amount, memo, effectiveKind: 'special',
        split: { exempt: false, allocations: [], regularAmount: 0, otherAmount: 0, hasSplit: false },
        records: [{ memberId, kind: 'special', eventId: input.eventId, paidAt, amount, allocations: [], memo }],
      };
    }
    return {
      memberId, member: m, kind, paidAt, amount, memo, effectiveKind: 'other',
      split: { exempt: false, allocations: [], regularAmount: 0, otherAmount: 0, hasSplit: false },
      records: [{ memberId, kind: 'other', paidAt, amount, allocations: [], memo }],
    };
  }

  /** 계획된 입금 레코드 여러 건을 한 번에 저장한다(부분 반영 없음·중복 제출 방지). */
  function addPaymentPlan(records) {
    assertTreasurer('입금 추가');
    if (!Array.isArray(records) || !records.length) throw new Error('저장할 입금 기록이 없습니다');
    const normalized = records.map((r) => normalizePayment(r));
    const added = [];
    normalized.forEach((n) => {
      const id = nextId('P', state.payments.concat(added));
      added.push(Object.assign({ id }, n));
    });
    const backup = state.payments.slice();
    state.payments.push(...added);
    try { persist(); } catch (e) { state.payments = backup; throw e; }
    return added;
  }

  /** 수정 저장. 분할이 생기면 기존 레코드를 첫 레코드로 갱신하고 나머지는 새 레코드로 추가한다. */
  function updatePaymentPlan(existingId, records) {
    assertTreasurer('입금 수정');
    const idx = state.payments.findIndex((p) => p.id === existingId);
    if (idx < 0) throw new Error('입금 기록을 찾을 수 없습니다');
    if (!Array.isArray(records) || !records.length) throw new Error('저장할 입금 기록이 없습니다');
    const normalized = records.map((r) => normalizePayment(r));
    const backup = state.payments.slice();
    try {
      const primary = Object.assign({ id: existingId }, normalized[0]);
      const extras = [];
      for (let i = 1; i < normalized.length; i++) {
        const id = nextId('P', state.payments.concat(extras));
        extras.push(Object.assign({ id }, normalized[i]));
      }
      state.payments[idx] = primary;
      state.payments.push(...extras);
      persist();
      return [primary, ...extras];
    } catch (e) {
      state.payments = backup;
      throw e;
    }
  }

  function normalizeRegularAllocations(memberId, amount, paidAt, allocations) {
    const list = (allocations || []).map((a) => ({ period: String(a.period || ''), amount: won(a.amount) })).filter((a) => a.amount > 0);
    if (!list.length) throw new Error('배분할 월을 1개 이상 정하세요');
    let sum = 0;
    const seen = new Set();
    list.forEach((a) => {
      if (!/^\d{4}-\d{2}$/.test(a.period)) throw new Error('배분 월 형식이 올바르지 않습니다');
      if (seen.has(a.period)) throw new Error(`${a.period} 월이 두 번 들어 있습니다`);
      seen.add(a.period);
      sum += a.amount;
    });
    if (sum !== won(amount)) {
      throw new Error(`배분 합계(${fmtWon(sum)}원)가 입금액(${fmtWon(amount)}원)과 다릅니다`);
    }
    return list;
  }

  function normalizePayment(input) {
    const kind = input.kind === 'special' ? 'special' : (input.kind === 'other' ? 'other' : 'regular');
    if (!input.memberId || !memberById(input.memberId)) throw new Error('멤버를 선택하세요');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidAt || '')) throw new Error('실제 입금일을 입력하세요');
    const amount = won(input.amount);
    if (amount <= 0) throw new Error('금액은 1원 이상이어야 합니다');
    if (kind === 'other') {
      return {
        memberId: input.memberId, kind, paidAt: input.paidAt, amount,
        allocations: [], memo: String(input.memo || ''),
      };
    }
    if (kind === 'special') {
      const ev = eventById(input.eventId);
      if (!ev) throw new Error('특별회비 모임을 선택하세요');
      if (!(ev.attendees || []).includes(input.memberId)) throw new Error('참석자만 특별회비를 청구할 수 있습니다');
      return {
        memberId: input.memberId, kind, eventId: ev.id, paidAt: input.paidAt,
        amount, allocations: [], memo: String(input.memo || ''),
      };
    }
    return {
      memberId: input.memberId, kind, paidAt: input.paidAt, amount,
      allocations: normalizeRegularAllocations(input.memberId, amount, input.paidAt, input.allocations),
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

  /* ---------------- 회비 계산 ---------------- */
  function duesForMember(period, memberId) {
    const m = memberById(memberId);
    const dues = duesForPeriod(period);
    const allocated = allocatedFor(memberId, period);
    const dates = allocationDates(memberId, period);
    const eligible = isRegularTarget(m, period);
    let status;
    if (!m) status = 'none';
    else if (isExemptForPeriod(m, period)) status = 'exempt';
    else if (!eligible) status = period < joinedYm(m) ? 'before' : 'after';
    else if (allocated >= dues) status = 'full';
    else if (allocated > 0) status = 'partial';
    else status = 'unpaid';
    return { member: m, period, allocated, dates, eligible, status, dues, shortfall: Math.max(0, dues - allocated) };
  }

  function duesSummary(period) {
    const rows = membersForPeriod(period).map((m) => duesForMember(period, m.id));
    return {
      period,
      rows,
      target: rows.filter((r) => r.status !== 'exempt').length,
      paid: rows.filter((r) => r.status === 'full').length,
      partial: rows.filter((r) => r.status === 'partial').length,
      unpaid: rows.filter((r) => r.status === 'unpaid').length,
      amount: rows.filter((r) => r.status !== 'exempt').reduce((sum, r) => sum + r.allocated, 0),
      duesTotal: rows.filter((r) => r.status !== 'exempt').reduce((sum) => sum + duesForPeriod(period), 0),
    };
  }

  /** 1~12월 본인 정기회비 상태 */
  function memberDuesMonths(memberId) {
    const y = year();
    return Array.from({ length: 12 }, (_, i) => duesForMember(`${y}-${pad2(i + 1)}`, memberId));
  }

  /** 특별회비 상태 */
  function specialStatus(eventId, memberId) {
    const ev = eventById(eventId);
    if (!ev) return null;
    const paidList = state.payments.filter((p) => p.kind === 'special' && p.eventId === eventId && p.memberId === memberId);
    const paid = paidList.reduce((s, p) => s + won(p.amount), 0);
    const charge = won(ev.amount);
    return {
      event: ev,
      attendee: (ev.attendees || []).includes(memberId),
      charge,
      paid,
      status: paid >= charge ? 'full' : paid > 0 ? 'partial' : 'unpaid',
      dates: paidList.map((p) => p.paidAt).sort(),
    };
  }

  function memberSpecialStatuses(memberId) {
    return events()
      .filter((ev) => (ev.attendees || []).includes(memberId))
      .map((ev) => specialStatus(ev.id, memberId))
      .sort((a, b) => String(a.event.date).localeCompare(String(b.event.date)));
  }

  /** 본인 회비 요약: 올해 1월~이번 달 기준 납부 개월/대상 개월 + 미납 월 */
  function memberDuesSummary(memberId, asOf = kstPeriod()) {
    const y = year();
    const endMonth = asOf.slice(0, 4) === String(y) ? Number(asOf.slice(5, 7)) : 12;
    const months = memberDuesMonths(memberId);
    const upto = months.slice(0, endMonth);
    const targets = upto.filter((r) => r.eligible);
    const paidMonths = targets.filter((r) => r.status === 'full').length;
    const unpaidMonths = targets.filter((r) => r.status === 'unpaid' || r.status === 'partial');
    return {
      months,
      asOf,
      targetMonths: targets.length,
      paidMonths,
      unpaidMonths,
      specials: memberSpecialStatuses(memberId),
    };
  }

  /* ---------------- 지출 ---------------- */
  function expenses() { return state.expenses.slice(); }

  function expenseTotal(e) {
    const menus = e.menus || [];
    /* 품목 없이 총액만 있는 기존 기록은 총액을 그대로 보존한다(배송·할인 중복 반영 금지). */
    if (!menus.length) return won(e.totalOnly != null ? e.totalOnly : e.total);
    const itemModel = hasItemDiscountModel(e);
    /* 예전 기록(지출 전체 할인)은 그대로 차감하고, 품목별 할인 기록에서는 쓰지 않는다. */
    const legacyDiscount = itemModel ? 0 : (e.discountApplied === false ? 0 : won(e.discount));
    return menus.reduce((s, m) => s + menuTotal(m), 0) + won(e.deliveryFee) - legacyDiscount;
  }

  function normalizeExpense(input) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) throw new Error('날짜를 입력하세요');
    const rawMenus = Array.isArray(input.menus) ? input.menus : [];
    /* 품목 중 하나라도 discount 필드를 가지면 품목별 할인 모델로 저장한다. */
    const itemDiscountInput = rawMenus.some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount') && m.discount !== undefined);
    const menus = rawMenus
      .map((menu, i) => {
        const next = {
          id: menu.id || `M${i + 1}`,
          name: String(menu.name || '').trim(),
          qty: Number(menu.qty),
          unitPrice: won(menu.unitPrice),
          options: (menu.options || [])
            .map((o, j) => ({ id: o.id || `O${i + 1}-${j + 1}`, name: String(o.name || '').trim(), qty: Number(o.qty), unitPrice: won(o.unitPrice) }))
            .filter((o) => o.name),
        };
        if (itemDiscountInput) next.discount = won(menu.discount);
        return next;
      })
      .filter((menu) => menu.name);
    const totalOnly = menus.length ? 0 : won(input.totalOnly != null ? input.totalOnly : input.total);
    if (!menus.length && !(totalOnly > 0)) throw new Error('품목을 1개 이상 입력하거나 총액을 입력하세요');
    menus.forEach((menu) => {
      if (!(menu.qty > 0)) throw new Error(`'${menu.name}' 수량을 1 이상으로 입력하세요`);
      if (menu.unitPrice < 0) throw new Error(`'${menu.name}' 단가는 0원 이상이어야 합니다`);
      menu.options.forEach((o) => {
        if (!(o.qty > 0)) throw new Error(`'${o.name}' 옵션 수량을 1 이상으로 입력하세요`);
        if (o.unitPrice < 0) throw new Error(`'${o.name}' 옵션 단가는 0원 이상이어야 합니다`);
      });
    });
    /* 품목별 할인 모델: 품목마다 할인 금액을 검증한다. */
    if (itemDiscountInput) {
      menus.forEach((menu) => {
        if (!(menu.discount >= 0)) throw new Error(`'${menu.name}' 할인 금액은 0원 이상이어야 합니다`);
        const sub = menuSubtotal(menu);
        if (menu.discount > sub) throw new Error(`'${menu.name}' 할인은 품목 금액(${fmtWon(sub)}원) 이하로 입력하세요`);
      });
    }
    const deliveryFee = menus.length ? won(input.deliveryFee) : 0;
    /* 예전 전체 할인 필드는 품목별 할인 모델이 아닐 때만 보존한다. */
    const legacyModel = menus.length && !itemDiscountInput;
    const discountApplied = legacyModel
      ? (input.discountApplied === undefined ? won(input.discount) > 0 : !!input.discountApplied)
      : false;
    const discount = legacyModel && discountApplied ? won(input.discount) : 0;
    if (deliveryFee < 0) throw new Error('배송비는 0원 이상이어야 합니다');
    if (discount < 0) throw new Error('할인 금액은 0원 이상이어야 합니다');
    const total = menus.length
      ? menus.reduce((s, m) => s + menuTotal(m), 0) + deliveryFee - discount
      : totalOnly;
    if (total <= 0) throw new Error('합계가 0원 이하입니다. 금액을 확인하세요');
    return {
      date: input.date,
      vendor: String(input.vendor || '').trim() || '미기재',
      memo: String(input.memo || ''),
      category: normalizeExpenseCategory(input.category),
      menus, deliveryFee, discount, discountApplied,
      totalOnly: menus.length ? 0 : totalOnly,
      total,
      receipt: input.receipt || null,
      source: String(input.source || 'manual'),
      needsDetails: !!input.needsDetails,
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
    const merged = Object.assign({}, prev, input, {
      receipt: input.receipt === undefined ? prev.receipt : input.receipt,
      source: input.source === undefined ? (prev.source || 'manual') : input.source,
      needsDetails: input.needsDetails === undefined ? !!prev.needsDetails : !!input.needsDetails,
      category: input.category === undefined ? (prev.category || '') : input.category,
      discountApplied: input.discountApplied === undefined
        ? (input.discount === undefined ? prev.discountApplied : won(input.discount) > 0)
        : input.discountApplied,
      totalOnly: input.totalOnly === undefined && input.menus === undefined ? prev.totalOnly : input.totalOnly,
      total: input.total === undefined && input.menus === undefined ? prev.total : input.total,
    });
    state.expenses[idx] = Object.assign({ id }, normalizeExpense(merged));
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

  /* ---------------- 8719 은행 알림 ---------------- */
  function bankAlerts() { return (state.bankAlerts || []).slice(); }

  function normalizeBankAlert(input) {
    const a = input || {};
    const type = a.type === 'withdraw' ? 'withdraw' : (a.type === 'deposit' ? 'deposit' : '');
    if (!type) throw new Error('알림 유형을 읽지 못했습니다');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(a.date || ''))) throw new Error('알림 날짜를 읽지 못했습니다');
    const amount = won(a.amount);
    if (amount <= 0) throw new Error('알림 금액을 읽지 못했습니다');
    const key = String(a.key || '');
    if (!key) throw new Error('알림 중복 키가 없습니다');
    return {
      key, type, date: a.date, amount,
      balance: a.balance == null || a.balance === '' ? null : won(a.balance),
      counterparty: String(a.counterparty || '').trim() || '미기재',
      text: String(a.text || ''), status: String(a.status || 'new'),
      memberId: String(a.memberId || ''), recordId: String(a.recordId || ''),
      recordedAt: String(a.recordedAt || ''),
      otherIncome: !!a.otherIncome,
      /* v0.4.13: 카드 알림(출금)이면 카드 뒤 4자리와 라벨을 함께 보존한다. */
      cardLast4: String(a.cardLast4 || ''),
      cardLabel: String(a.cardLabel || ''),
      account: String(a.account || ''),
    };
  }

  /** 입금 알림이 기타수입(이자·결제 당첨금·캐시백 등)인지 */
  function isOtherIncomeDeposit(a) {
    if (!a || a.type !== 'deposit') return false;
    if (a.otherIncome === true) return true;
    return isOtherIncomeText(`${a.counterparty || ''}\n${a.text || ''}`);
  }

  /** 기타수입 시스템 멤버가 없으면 만든다. 정기회비 대상·활동 멤버 수에서 빠진다. */
  function ensureOtherIncomeMember() {
    let m = memberById(OTHER_INCOME_MEMBER_ID)
      || state.members.find((x) => x.name === OTHER_INCOME_MEMBER_NAME && isSystemMember(x));
    if (m) return m;
    m = {
      id: OTHER_INCOME_MEMBER_ID, name: OTHER_INCOME_MEMBER_NAME, email: '', status: 'system',
      joined: `${year()}-01-01`, left: null, role: '시스템', treasurer: false, exemptRegular: true,
      note: '이자·당첨금·캐시백 등 기타수입 자동 분류(정기회비 대상 아님)',
    };
    state.members.push(m);
    return m;
  }

  function upsertBankAlert(input) {
    assertTreasurer('은행 알림 저장');
    const a = normalizeBankAlert(input);
    if (!a.recordedAt) a.recordedAt = new Date().toISOString();
    const idx = state.bankAlerts.findIndex((x) => x.key === a.key);
    if (idx >= 0) state.bankAlerts[idx] = a; else state.bankAlerts.push(a);
    persist();
    return a;
  }

  /**
   * 파싱한 알림을 장부에 반영한다.
   *  - 같은 키가 이미 있으면 duplicate로 끝낸다(원장·잔액 다시 계산 안 함).
   *  - 입금 + 멤버 이름 일치 → 회비 입금 기록, 불일치 → 미확인 입금.
   *  - 출금 → 지출 기록(영수증/용도 미입력 표시).
   */
  function applyBankAlert(parsed) {
    assertTreasurer('은행 알림 반영');
    const a = normalizeBankAlert(parsed);
    const existing = state.bankAlerts.find((x) => x.key === a.key);
    if (existing) return { status: 'duplicate', alert: existing };

    let payment = null;
    let expense = null;
    let resPayments = [];
    if (a.type === 'deposit') {
      if (isOtherIncomeDeposit(a)) {
        /* 이자·결제 당첨금·캐시백 등은 미확인 입금이 아니라 기타수입으로 바로 반영한다. */
        const other = ensureOtherIncomeMember();
        const added = addPaymentPlan(planPayment({
          memberId: other.id, kind: 'other', paidAt: a.date, amount: a.amount,
          memo: `8719 알림 · ${a.counterparty}`,
        }).records);
        payment = added[0];
        a.status = 'matched'; a.memberId = other.id; a.recordId = payment.id;
        resPayments = added;
      } else {
        const memberId = a.memberId || (matchMember(a.counterparty, state.members) || {}).id || '';
        const member = memberId ? memberById(memberId) : null;
        if (member) {
          const added = addPaymentPlan(planPayment({
            memberId: member.id, kind: 'regular', paidAt: a.date, amount: a.amount,
            memo: `8719 알림 입금 · ${a.counterparty}`,
          }).records);
          payment = added[0];
          a.status = 'matched'; a.memberId = member.id; a.recordId = payment.id;
          resPayments = added;
        } else {
          a.status = 'unmatched';
        }
      }
    } else {
      const cardLabel = a.cardLast4 ? (a.cardLabel || `체크카드(${a.cardLast4})`) : '';
      expense = addExpense({
        date: a.date, vendor: a.counterparty,
        memo: cardLabel ? `${cardLabel} 자동 등록 · 용도 미입력` : '8719 자동 등록 · 용도 미입력',
        menus: [{ name: cardLabel ? '카드 결제' : '8719 출금', qty: 1, unitPrice: a.amount, options: [] }],
        deliveryFee: 0, discount: 0, source: 'bank-alert', needsDetails: true,
      });
      a.status = 'recorded'; a.recordId = expense.id;
    }
    a.recordedAt = new Date().toISOString();
    state.bankAlerts.push(a);
    persist();
    const depositStatus = a.status === 'matched'
      ? (payment && payment.kind === 'other' ? 'other-income' : 'matched-deposit')
      : 'unmatched-deposit';
    return {
      status: a.type === 'deposit' ? depositStatus : 'withdraw',
      alert: a, payment, expense, payments: resPayments,
    };
  }

  /** 미확인 입금에 총무가 멤버를 지정해 회비 입금으로 연결한다. */
  function linkBankAlert(key, memberId) {
    assertTreasurer('미확인 입금 연결');
    const a = state.bankAlerts.find((x) => x.key === key);
    if (!a) throw new Error('알림을 찾을 수 없습니다');
    if (a.type !== 'deposit' || a.status !== 'unmatched') throw new Error('미확인 입금만 연결할 수 있습니다');
    const member = memberById(memberId);
    if (!member) throw new Error('멤버를 선택하세요');
    const payments = addPaymentPlan(planPayment({
      memberId: member.id, kind: 'regular', paidAt: a.date, amount: a.amount,
      memo: `8719 알림 입금 · ${a.counterparty}`,
    }).records);
    const payment = payments[0];
    a.status = 'matched'; a.memberId = member.id; a.recordId = payment.id;
    a.recordedAt = new Date().toISOString();
    persist();
    return { alert: a, payment, payments };
  }

  function ignoreBankAlert(key) {
    assertTreasurer('알림 무시');
    const a = state.bankAlerts.find((x) => x.key === key);
    if (!a) throw new Error('알림을 찾을 수 없습니다');
    a.status = 'ignored';
    a.recordedAt = new Date().toISOString();
    persist();
    return a;
  }

  function removeBankAlert(key) {
    assertTreasurer('알림 삭제');
    const idx = state.bankAlerts.findIndex((x) => x.key === key);
    if (idx < 0) throw new Error('알림을 찾을 수 없습니다');
    state.bankAlerts.splice(idx, 1);
    persist();
  }

  function removeExpense(id) {
    assertTreasurer('지출 삭제');
    const idx = state.expenses.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('지출 기록을 찾을 수 없습니다');
    state.expenses.splice(idx, 1);
    persist();
  }

  /* ---------------- 공지 ---------------- */
  function notices() {
    return (state.notices || []).slice().sort((a, b) => {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });
  }
  function noticeById(id) { return (state.notices || []).find((n) => n.id === id) || null; }

  function addNotice({ title, body, pinned = false, music = false, account = false }) {
    assertTreasurer('공지 작성');
    if (!String(title || '').trim()) throw new Error('공지 제목을 입력하세요');
    const nowIso = new Date().toISOString();
    const n = {
      id: nextId('N', state.notices || []), title: String(title).trim(), body: String(body || '').trim(),
      pinned: !!pinned, music: !!music, account: !!account,
      createdAt: nowIso, updatedAt: nowIso,
    };
    state.notices = state.notices || [];
    state.notices.push(n);
    persist();
    return n;
  }

  function updateNotice(id, patch) {
    assertTreasurer('공지 수정');
    const n = noticeById(id);
    if (!n) throw new Error('공지를 찾을 수 없습니다');
    if (patch.title != null && !String(patch.title).trim()) throw new Error('공지 제목을 입력하세요');
    Object.assign(n, patch, { updatedAt: new Date().toISOString() });
    persist();
    return n;
  }

  function toggleNoticePin(id) {
    assertTreasurer('공지 고정');
    const n = noticeById(id);
    if (!n) throw new Error('공지를 찾을 수 없습니다');
    n.pinned = !n.pinned;
    n.updatedAt = new Date().toISOString();
    persist();
    return n;
  }

  function removeNotice(id) {
    assertTreasurer('공지 삭제');
    const idx = (state.notices || []).findIndex((n) => n.id === id);
    if (idx < 0) throw new Error('공지를 찾을 수 없습니다');
    state.notices.splice(idx, 1);
    persist();
  }

  /* ---------------- 계산 ---------------- */
  function expenseTotalOf(e) { return expenseTotal(e); }
  function incomeOn(dateStr) {
    return state.payments.filter((p) => p.paidAt === dateStr).reduce((s, p) => s + won(p.amount), 0);
  }
  /* v0.4.11: 실제 입금일(paidAt) 기준 수입 — 정기·비정기·특별(행사 연동)·기타수입(M00) 모두 포함, 배분 중복 없음 */
  function incomeForPeriod(period) {
    return state.payments.filter((p) => ym(p.paidAt) === String(period)).reduce((s, p) => s + won(p.amount), 0);
  }
  function incomeForYear(y = year()) {
    return state.payments.filter((p) => String(p.paidAt || '').slice(0, 4) === String(y)).reduce((s, p) => s + won(p.amount), 0);
  }

  function compute() {
    const y = year();
    const jan1 = `${y}-01-01`;
    const dec31 = `${y}-12-31`;
    const carryover = state.payments.filter((p) => p.paidAt < jan1).reduce((s, p) => s + won(p.amount), 0)
      - state.expenses.filter((e) => e.date < jan1).reduce((s, e) => s + expenseTotalOf(e), 0);

    const months = [];
    let running = carryover;
    for (let mm = 1; mm <= 12; mm++) {
      const period = `${y}-${pad2(mm)}`;
      const income = state.payments
        .filter((p) => ym(p.paidAt) === period)
        .reduce((s, p) => s + won(p.amount), 0);
      const expense = state.expenses
        .filter((e) => ym(e.date) === period)
        .reduce((s, e) => s + expenseTotalOf(e), 0);
      running += income - expense;
      months.push({ month: mm, period, income, expense, balance: running });
    }

    const yearIncome = state.payments.filter((p) => p.paidAt >= jan1 && p.paidAt <= dec31).reduce((s, p) => s + won(p.amount), 0);
    const yearExpense = state.expenses.filter((e) => e.date >= jan1 && e.date <= dec31).reduce((s, e) => s + expenseTotalOf(e), 0);

    const memberTotals = state.members
      .filter((m) => m.status === 'active' || m.status === 'left')
      .map((m) => {
        const regular = state.payments
          .filter((p) => p.kind === 'regular' && p.memberId === m.id)
          .reduce((s, p) => s + (p.allocations || []).filter((a) => a.period.slice(0, 4) === String(y)).reduce((x, a) => x + won(a.amount), 0), 0);
        const special = state.payments
          .filter((p) => p.kind === 'special' && p.memberId === m.id)
          .filter((p) => (eventById(p.eventId)?.date || '').slice(0, 4) === String(y))
          .reduce((s, p) => s + won(p.amount), 0);
        return { member: m, total: regular + special, regular, special };
      })
      .sort((a, b) => a.member.id.localeCompare(b.member.id));

    return {
      year: y,
      carryover,
      incomeTotal: yearIncome,
      expenseTotal: yearExpense,
      balance: carryover + yearIncome - yearExpense,
      months,
      memberTotals,
      activeCount: state.members.filter((m) => m.status === 'active').length,
      pendingCount: state.members.filter((m) => m.status === 'pending').length,
    };
  }

  /** 개인 납부 이력: 배분 월 기준 정기 + 모임별 특별 */
  function memberHistory(memberId, y = year()) {
    const rows = [];
    state.payments.filter((p) => p.kind === 'regular' && p.memberId === memberId).forEach((p) => {
      (p.allocations || []).forEach((a) => {
        if (a.period.slice(0, 4) !== String(y)) return;
        rows.push({
          kind: 'regular', period: a.period, date: p.paidAt, amount: won(a.amount), paymentId: p.id,
          label: `${monthLabel(a.period)} 정기 회비${won(a.amount) < duesForPeriod(a.period) ? ' (부분)' : ''}`,
        });
      });
    });
    state.payments.filter((p) => p.kind === 'special' && p.memberId === memberId).forEach((p) => {
      const ev = eventById(p.eventId);
      if (!ev || String(ev.date).slice(0, 4) !== String(y)) return;
      rows.push({
        kind: 'special', period: ym(ev.date), date: p.paidAt, amount: won(p.amount), paymentId: p.id,
        label: ev.name || `${monthLabel(ev.date)} 모임`,
      });
    });
    return rows.sort((a, b) => (b.date + b.label).localeCompare(a.date + a.label));
  }

  /** 멤버별 납부 요약(회원명단 상세): 정기/비정기 총액과 입금 로그 전체 */
  function memberPaymentSummary(memberId) {
    const pays = state.payments.filter((p) => p.memberId === memberId).slice()
      .sort((a, b) => (String(b.paidAt) + b.id).localeCompare(String(a.paidAt) + a.id));
    let regular = 0;
    let irregular = 0;
    pays.forEach((p) => { if (p.kind === 'regular') regular += won(p.amount); else irregular += won(p.amount); });
    return {
      total: regular + irregular, regular, irregular, count: pays.length,
      logs: pays.map((p) => {
        const ev = p.kind === 'special' ? eventById(p.eventId) : null;
        return {
          id: p.id, date: p.paidAt, amount: won(p.amount), kind: p.kind,
          kindLabel: p.kind === 'regular' ? '정기' : (p.kind === 'special' ? '특별회비' : '비정기'),
          memo: p.memo && p.memo !== '엑셀 이관' ? p.memo : '',
          eventName: ev ? (ev.name || '') : '',
        };
      }),
    };
  }

  /** v0.4.12: 회비 외 기타입금 — kind='other' 이면서 시스템 멤버(M00) 또는 연결된 멤버가 없는 기록.
   *  면제 기간 정기 입금의 잔액 분할처럼 일반 회원에게 붙은 kind='other'는 비정기로 남긴다. */
  function isOtherIncomePayment(p) {
    if (!p || p.kind !== 'other') return false;
    const m = memberById(p.memberId);
    return !m || isSystemMember(m);
  }

  /** v0.4.12: 기타입금 세부 분류 — 메모에 '공연'이 들어 있으면 공연비, 아니면 기타수입.
   *  새 공연비 입력은 메모 앞에 [공연비] 접두어를 붙여 저장하므로 시트 스키마 변경 없이 구분한다. */
  function otherIncomeCategoryOf(p) {
    const memo = String((p && p.memo) || '');
    return memo.includes('공연') ? '공연비' : '기타수입';
  }

  /** 기타입금 내역 표시용 메모: 8719 알림 접두어·[공연비] 표지를 뗸다. */
  function cleanOtherIncomeMemo(memo) {
    return String(memo || '').replace(/^8719\s*알림\s*·\s*/, '').replace(/^\[공연비\]\s*/, '').trim();
  }

  /** v0.4.12: 기타입금 전체 누적 총액·분류별 합계·건수·내역(최신 입금일 순). M00 멤버 행이 없어도 동작한다. */
  function otherIncomeSummary() {
    const pays = state.payments.filter(isOtherIncomePayment).slice()
      .sort((a, b) => (String(b.paidAt) + String(b.id || '')).localeCompare(String(a.paidAt) + String(a.id || '')));
    const total = pays.reduce((s, p) => s + won(p.amount), 0);
    const categoryTotals = { '공연비': 0, '기타수입': 0 };
    const logs = pays.map((p) => {
      const category = otherIncomeCategoryOf(p);
      const amount = won(p.amount);
      categoryTotals[category] += amount;
      return { id: p.id, date: p.paidAt, amount, category, memo: cleanOtherIncomeMemo(p.memo) };
    });
    return { total, count: pays.length, logs, categoryTotals };
  }

  /** 선택한 귀속 월의 정기회비 배분 + 같은 달 특별모임 납부 합계 (헤더 금액) */
  function duesMonthTotal(memberId, period) {
    const regular = allocatedFor(memberId, period);
    const special = state.payments.filter((p) => p.kind === 'special' && p.memberId === memberId)
      .filter((p) => { const ev = eventById(p.eventId); return ev && String(ev.date).slice(0, 7) === period; })
      .reduce((s, p) => s + won(p.amount), 0);
    return { regular, special, total: regular + special };
  }

  /** 선택한 귀속 월의 납부 상세(정기 배분·특별회비) — 화면 표시·수정용 */
  function memberPaymentsForMonth(memberId, period) {
    const out = [];
    state.payments.filter((p) => p.kind === 'regular' && p.memberId === memberId).forEach((p) => {
      const alloc = (p.allocations || []).find((a) => a.period === period);
      if (!alloc) return;
      out.push({
        paymentId: p.id, kind: 'regular', paidAt: p.paidAt, amount: won(alloc.amount),
        totalAmount: won(p.amount), label: `${monthLabel(period)} 정기 회비`, memo: p.memo || '',
      });
    });
    state.payments.filter((p) => p.kind === 'special' && p.memberId === memberId).forEach((p) => {
      const ev = eventById(p.eventId);
      if (!ev || String(ev.date).slice(0, 7) !== period) return;
      out.push({
        paymentId: p.id, kind: 'special', paidAt: p.paidAt, amount: won(p.amount), totalAmount: won(p.amount),
        label: ev.name || '특별회비', memo: p.memo || '',
      });
    });
    return out.sort((a, b) => String(a.paidAt).localeCompare(String(b.paidAt)));
  }

  /** 악보 공지 배너: 마지막 새로고침 이후 올라온 [악보 관련 공지]가 있으면 */
  function musicNoticeFor(memberId) {
    const list = (state.notices || []).filter((n) => n.music);
    if (!list.length) return null;
    const seen = settings.get().musicRefreshAt?.[memberId] || '';
    const latest = list.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    if (seen && String(latest.createdAt) <= seen) return null;
    return latest;
  }

  /** 저장 무결성 점검(화면 미표시, 테스트·내보내기용) */
  function checks() {
    const out = [];
    state.payments.forEach((p) => {
      if (p.kind === 'regular') {
        const sum = (p.allocations || []).reduce((s, a) => s + won(a.amount), 0);
        if (sum !== won(p.amount)) out.push({ level: 'danger', title: '배분 합계 불일치', body: `${p.id}: 배분 ${fmtWon(sum)} / 입금 ${fmtWon(p.amount)}` });
      }
      if (p.kind === 'special') {
        const ev = eventById(p.eventId);
        if (!ev || !(ev.attendees || []).includes(p.memberId)) out.push({ level: 'warn', title: '참석자 아닌 특별회비', body: p.id });
      }
    });
    return out;
  }

  /** v0.4.11 보완: 기기의 기존 회원 변경 로그를 타깃 마이그레이션한다. apply:true일 때만 저장소에 반영한다.
   *  승인 범위는 악기 파트 변경 이력 제거뿐이며 이름·가입일 이력은 보존한다. 카테고리별 건수를 함께 돌려준다. */
  function migrateMemberLogs(opts = {}) {
    assertTreasurer('회원 로그 마이그레이션');
    const apply = !!(opts && opts.apply === true);
    const changes = [];
    const categories = { partOnlyRemoved: 0, mixedConverted: 0, nameJoinPreserved: 0, otherPreserved: 0 };
    let removed = 0;
    state.members.forEach((m) => {
      if (!m || !Array.isArray(m.changeLogs) || !m.changeLogs.length) return;
      const res = sanitizeMemberChangeLogs(m.changeLogs);
      const after = res.entries;
      if (JSON.stringify(after) !== JSON.stringify(m.changeLogs)) {
        changes.push({ id: m.id, name: m.name, before: m.changeLogs.length, after: after.length, stats: res.stats });
        removed += Math.max(0, m.changeLogs.length - after.length);
        Object.keys(categories).forEach((k) => { categories[k] += res.stats[k] || 0; });
        if (apply) m.changeLogs = after;
      }
    });
    if (apply && changes.length) persist();
    return { applied: apply, changed: changes.length, removed, converted: categories.mixedConverted, categories, changes };
  }

  function snapshot() { return clone(state); }

  /** 인수인계 전용: 복사·검증을 마친 대상 저장소로 원자적으로 전환한다.
   *  상태(json)를 한 번에 교체하고 meta.version을 올려 동시 쓰기 충돌을 막는다. */
  function switchStorage({ sheetId, receiptFolderId, ownerEmail, fromMemberId, toMemberId, at, versionToken }) {
    assertTreasurer('인수인계 전환');
    const cur = String(state.meta?.version || 1);
    if (versionToken != null && String(versionToken) !== cur) {
      const err = new Error('다른 변경이 먼저 저장되었습니다. 새로고침 후 다시 시도해 주세요.');
      err.code = 'CONFLICT';
      throw err;
    }
    const next = clone(state);
    next.meta = next.meta || {};
    next.meta.version = cur + '1';
    next.meta.storage = Object.assign({}, next.meta.storage, {
      sheetId: sheetId || next.meta.storage?.sheetId || null,
      receiptFolderId: receiptFolderId || next.meta.storage?.receiptFolderId || null,
      ownerEmail: ownerEmail || null,
      switchedAt: at || new Date().toISOString(),
    });
    const prev = next.members.find((m) => m.id === fromMemberId);
    const target = next.members.find((m) => m.id === toMemberId);
    if (!target) throw new Error('새 총무를 찾을 수 없습니다');
    next.members.forEach((m) => { m.treasurer = false; });
    if (prev) prev.treasurer = false;
    target.treasurer = true;
    next.handovers = next.handovers || [];
    next.handovers.push({
      id: nextId('H', next.handovers),
      at: at || new Date().toISOString(),
      from: fromMemberId,
      to: toMemberId,
      sheetId: next.meta.storage.sheetId,
      receiptFolderId: next.meta.storage.receiptFolderId,
      status: 'done',
    });
    // 저장 실패 시 이전 상태로 되돌린다(원자적 전환).
    const backup = state;
    state = next;
    try {
      persist();
    } catch (e) {
      state = backup;
      throw e;
    }
    return next;
  }

  /** 독립 복원: 빈 저장소에 스냅샷 상태를 넣는다. 기존 Drive ID·백엔드에 의존하지 않는다. */
  function replaceState(nextState) {
    if (!nextState || !Array.isArray(nextState.members) || !Array.isArray(nextState.payments) || !Array.isArray(nextState.expenses)) {
      throw new Error('복원할 데이터 형식이 올바르지 않습니다');
    }
    const backup = state;
    state = withStateShape(clone(nextState));
    try {
      persist();
    } catch (e) {
      state = backup;
      throw e;
    }
    return state;
  }

  function reset() {
    state = withStateShape(seed());
    persist();
    return state;
  }

  return {
    get state() { return state; },
    settings,
    get session() { return session; },
    get lastError() { return lastError; },
    setRole, currentMember, isTreasurer, canAccess, assertTreasurer,
    regularDues, duesForPeriod, duesRules, duesChangeLog, changeDues, year,
    members, memberById, membersForPeriod, isSystemMember, isRegularTarget, isExemptForPeriod, addMember, updateMember, leaveMember, approveMember, reactivateMember,
    exemptionOf, exemptionLabel, exemptionBadgeLabels, exemptionPeriods, exemptionCell, parseExemptionCell, setMemberExemption, addExemptionPeriods, memberPaymentSummary, isOtherIncomePayment, otherIncomeSummary, otherIncomeCategoryOf, cleanOtherIncomeMemo,
    memberRoleTokens, memberRoleLabel, normalizeChangeLogs, sanitizeMemberChangeLogs,
    rejectMember, reapplyMember, rejections, duesMonthTotal, memberPaymentsForMonth,
    events, eventById, addEvent, updateEvent, removeEvent,
    payments, addPayment, updatePayment, removePayment, allocatedFor, allocationDates,
    previewAllocation, planPayment, addPaymentPlan, updatePaymentPlan,
    duesForMember, duesSummary, memberDuesMonths, memberDuesSummary,
    specialStatus, memberSpecialStatuses, memberHistory,
    expenses, addExpense, updateExpense, removeExpense, attachReceipt, expenseTotal: expenseTotalOf, menuTotal, menuSubtotal, menuDiscount, hasItemDiscountModel,
    ensureOtherIncomeMember, bankAlerts, upsertBankAlert, applyBankAlert, linkBankAlert, ignoreBankAlert, removeBankAlert,
    notices, noticeById, addNotice, updateNotice, toggleNoticePin, removeNotice,
    compute, incomeForPeriod, incomeForYear, musicNoticeFor, checks, snapshot, switchStorage, reset, persist, getLastError, replaceState,
    migrateMemberLogs,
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
