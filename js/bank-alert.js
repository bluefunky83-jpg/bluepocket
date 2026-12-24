/**
 * 통장·체크카드 알림 파서 (v0.4.13).
 *
 * - 입출금통장(8719) 알림: 화살표 왼쪽이 통장이면 출금, 오른쪽이 통장이면 입금이다.
 * - 체크카드 알림: `카드 결제 16,780원` + `체크카드(5371) | 사용처 잔액 111,913원` 형태를 출금(지출)으로 읽는다.
 * - 계좌 식별번호(뒤 4자리)와 체크카드 번호 뒤 4자리 목록은 설정에서 바꿀 수 있다(기본 8719 / 5371).
 * - 금액·날짜·잔액·상대방을 뽑고, 중복 확인용 키(해시)를 만든다.
 * - 실제 계좌번호·이름·금액은 코드에 넣지 않는다.
 */

/** 기본 계좌 식별번호(뒤 4자리) */
export const BANK_ACCOUNT_LAST4 = '8719';
/** 기본 체크카드 번호 뒤 4자리 목록 */
export const DEFAULT_CARD_LAST4 = ['5371'];
/** 호환용 기본 라벨 */
export const BANK_ACCOUNT_LABEL = `입출금통장(${BANK_ACCOUNT_LAST4})`;

/** 입금자 이름 대신 설명으로 오는 기타수입(이자·결제 당첨금·캐시백 등) 키워드 */
export const OTHER_INCOME_KEYWORDS = ['이자', '당첨금', '캐시백', '리워드', '포인트 적립', '포인트적립'];

/** 계좌 뒤 4자리 정규화: 숫자 4자리만 인정, 비면 기본 8719 */
export function normalizeAccountLast4(v) {
  const d = String(v == null ? '' : v).replace(/[^0-9]/g, '');
  if (d.length === 4) return d;
  if (d.length > 4) return d.slice(-4);
  return BANK_ACCOUNT_LAST4;
}

/** 표시용 통장 라벨 */
export function accountLabel(last4) {
  return `입출금통장(${normalizeAccountLast4(last4)})`;
}

/**
 * 체크카드 번호 입력 문자열을 뒤 4자리 목록으로 정규화한다.
 * 쉼표·공백·줄바꿈·세미콜론·슬래시·파이프로 구분, 중복 제거, 순서 유지.
 * 4자리 미만 조각은 invalid로 돌려준다.
 * @param {string|string[]} raw
 * @returns {{list: string[], invalid: string[]}}
 */
export function parseCardLast4Input(raw) {
  const src = Array.isArray(raw) ? raw.join(',') : String(raw == null ? '' : raw);
  const tokens = src.split(/[\s,;/|·]+/).map((s) => s.trim()).filter(Boolean);
  const list = [];
  const invalid = [];
  tokens.forEach((t) => {
    const d = t.replace(/[^0-9]/g, '');
    if (d.length < 4) { invalid.push(t); return; }
    const last4 = d.slice(-4);
    if (!list.includes(last4)) list.push(last4);
  });
  return { list, invalid };
}

/** 배열·문자열을 카드 뒤 4자리 목록으로 정규화. undefined/null이면 기본 목록. */
export function normalizeCardLast4List(v) {
  if (v == null) return DEFAULT_CARD_LAST4.slice();
  return parseCardLast4Input(v).list;
}

/** 저장·표시용 문자열 */
export function formatCardLast4List(v) {
  return normalizeCardLast4List(v).join(', ');
}

const ARROW_RE = /(?:→|->|⇒|➔|➡)/;
const ARROW_GLOBAL = /(?:→|->|⇒|➔|➡)/;
const CARD_TAG_RE = /((?:체크|신용|직불|선불)?카드)\s*\(\s*(\d{4})\s*\)/;
/** 거래가 아닌 카드/은행 안내 알림 표지 */
const NON_TX_RE = /(?:^|\n)\s*(?:\(광고\)|\[광고\]|광고\s*[-:])|신용정보\s*변동\s*안내|결제\s*리워드|리워드\s*\d*\s*건이\s*생겼|리워드가\s*생겼|캐시백을\s*확인해\s*보세요/;

function inputToText(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  const parts = [
    input.title, input.text, input.body, input.message, input.content,
    input.bigText, input.subText,
  ].filter((v) => v != null && String(v).trim()).map((v) => String(v));
  return Array.from(new Set(parts)).join('\n');
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(ARROW_GLOBAL, '→')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function toInt(s) {
  return Number(String(s || '').replace(/[^0-9]/g, '')) || 0;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function validYmd(y, m, d) {
  y = Number(y); m = Number(m); d = Number(d);
  if (!(y >= 2000 && y <= 2099 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return '';
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

function defaultKstDate(now) {
  const d = now instanceof Date ? now : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function extractAlertDate(text, opts = {}) {
  const s = String(text || '');
  let m = s.match(/(20\d{2})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/);
  if (m) { const v = validYmd(m[1], m[2], m[3]); if (v) return v; }
  m = s.match(/(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
  if (m) { const v = validYmd(m[1], m[2], m[3]); if (v) return v; }
  // 26. 12. 20. / 26.12.20
  m = s.match(/(?<!\d)(\d{2})\s*\.\s*(\d{1,2})\s*\.\s*(\d{1,2})\s*\.?/);
  if (m) { const v = validYmd(2000 + Number(m[1]), m[2], m[3]); if (v) return v; }
  m = s.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
  if (m) {
    const base = opts.fallbackDate || defaultKstDate(opts.now);
    const v = validYmd(Number(base.slice(0, 4)), m[1], m[2]);
    if (v) return v;
  }
  return opts.fallbackDate || defaultKstDate(opts.now);
}

/** 알림 원문에 기타수입 키워드가 들어 있는지 */
export function isOtherIncomeText(text) {
  const s = normalizeText(text);
  if (!s) return false;
  return OTHER_INCOME_KEYWORDS.some((k) => s.includes(k));
}

/** 알림 원문에 거래가 아닌 광고·안내 문구가 들어 있는지 */
export function isNonTransactionText(text) {
  const s = normalizeText(text);
  return !!s && NON_TX_RE.test(s);
}

function cleanCounterparty(raw, label) {
  let s = String(raw || '').trim();
  s = s.replace(label, ' ');
  // 한 줄 알림에서 화살표 뒤에 금액·잔액·날짜가 이어 붙은 경우를 잘라 낸다.
  s = s.split(/\s*(?:입금|출금|잔액|거래\s*금액|잔여\s*잔액)\b/)[0];
  s = s.split(/\s+(?:20\d{2}[-./]\d{1,2}|\d{2}\.\s*\d{1,2}\.)/)[0];
  s = s.replace(/^[\s:：·•|,-]+|[\s:：·•|,]+$/g, '');
  s = s.replace(/^\[[^\]]{1,12}\]\s*/, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** 카드 알림에서 사용처(가맹점) 추출 */
function extractCardMerchant(text, cm) {
  const after = text.slice(cm.index + cm[0].length);
  let seg = after.split('\n')[0] || '';
  seg = seg.replace(/^[\s|·:：,/=\-–—]+/, '');
  seg = seg.split(/\s*(?:잔액|잔여\s*잔액|결제\s*일시|승인\s*번호|승인\s*일시|거래\s*금액|결제\s*금액|금액)\s*[:：]?/)[0];
  seg = seg.replace(/\s+[0-9][0-9,]*\s*원.*$/, '');
  seg = seg.replace(/\s+(?:20\d{2}\s*[-./]\s*\d{1,2}\s*[-./]\s*\d{1,2}|\d{2}\.\s*\d{1,2}\.\s*\d{1,2}\.?|\d{1,2}:\d{2}).*$/, '');
  seg = seg.replace(/^[\s:：·•|,=\-]+|[\s:：·•|,=\-]+$/g, '').trim();
  if (seg) return seg;
  // 카드 줄에 사용처가 없으면 카드 줄 앞의 제목 줄에서 '카드 결제 금액'을 떼고 쓴다.
  const before = text.slice(0, cm.index).split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = before.length - 1; i >= 0; i--) {
    let l = before[i]
      .replace(/카드\s*(?:결제|승인)\s*[:：]?\s*[0-9][0-9,]*\s*원/g, '')
      .replace(/[0-9][0-9,]*\s*원/g, '')
      .trim();
    l = l.replace(/^[\s:：·•|,=\-]+|[\s:：·•|,=\-]+$/g, '').trim();
    if (l && !/^결제\s*(?:완료|승인)?$/.test(l)) return l;
  }
  return '';
}

/** 서로 다른 두 32비트 해시를 이어 붙인 짧은 중복 확인 키 */
export function alertHash(text) {
  const s = String(text || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return 'BA-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function parseAccountAlertText(text, acctLabel, opts) {
  // 화살표가 있는 줄에서만 입출금 방향을 판단한다.
  const lines = text.split('\n');
  let line = lines.find((l) => ARROW_RE.test(l)) || '';
  if (!line) {
    // 줄바꿈 없이 한 덩어리로 온 경우 화살표 앞뒤를 기준으로 자른다.
    const idx = text.search(ARROW_RE);
    if (idx < 0) return null;
    line = text;
  }
  const mArrow = line.match(/([\s\S]*?)\s*→\s*([\s\S]*?)(?:\n|$)/);
  if (!mArrow) return null;
  const left = mArrow[1].trim();
  const right = mArrow[2].trim();
  const leftHas = left.includes(acctLabel);
  const rightHas = right.includes(acctLabel);
  if (leftHas === rightHas) return null;
  const type = leftHas ? 'withdraw' : 'deposit';
  const counterparty = cleanCounterparty(leftHas ? right : left, acctLabel);
  if (!counterparty) return null;

  const withoutBalance = text.replace(/잔액\s*[:：]?\s*[0-9][0-9,]*\s*원/g, '');
  const amountMatch = text.match(/(?:입금|출금)\s*[:：]?\s*([0-9][0-9,]*)\s*원/)
    || withoutBalance.match(/([0-9][0-9,]*)\s*원/);
  const amount = amountMatch ? toInt(amountMatch[1]) : 0;
  if (!(amount > 0)) return null;

  const balMatch = text.match(/잔액\s*[:：]?\s*([0-9][0-9,]*)\s*원/);
  const balance = balMatch ? toInt(balMatch[1]) : null;
  const date = extractAlertDate(text, opts);

  const otherIncome = type === 'deposit' && isOtherIncomeText(text);
  const signature = `${date}|${type}|${acctLabel}|${counterparty.replace(/\s+/g, '')}|${amount}|${balance == null ? '' : balance}`;
  return {
    key: alertHash(signature),
    type,
    date,
    amount,
    balance,
    counterparty,
    text,
    account: acctLabel,
    otherIncome,
    cardLast4: '',
    cardLabel: '',
    source: 'account',
  };
}

function parseCardAlertText(text, cards, opts) {
  if (!cards.length) return null;
  const cm = text.match(CARD_TAG_RE);
  if (!cm) return null;
  const cardLast4 = cm[2];
  if (!cards.includes(cardLast4)) return null;
  const cardLabel = `${cm[1]}(${cardLast4})`;

  const withoutBalance = text.replace(/잔액\s*[:：]?\s*[0-9][0-9,]*\s*원/g, '');
  let amountMatch = text.match(/카드\s*결제\s*[:：]?\s*([0-9][0-9,]*)\s*원/)
    || text.match(/(?:결제|승인)\s*금액\s*[:：]?\s*([0-9][0-9,]*)\s*원/);
  if (!amountMatch) amountMatch = withoutBalance.match(/([0-9][0-9,]*)\s*원/);
  const amount = amountMatch ? toInt(amountMatch[1]) : 0;
  if (!(amount > 0)) return null;
  if (!/결제|승인|사용/.test(text)) return null;

  const balMatch = text.match(/잔액\s*[:：]?\s*([0-9][0-9,]*)\s*원/);
  const balance = balMatch ? toInt(balMatch[1]) : null;
  const counterparty = extractCardMerchant(text, cm);
  if (!counterparty) return null;
  const date = extractAlertDate(text, opts);

  const signature = `${date}|card-withdraw|${cardLast4}|${counterparty.replace(/\s+/g, '')}|${amount}|${balance == null ? '' : balance}`;
  return {
    key: alertHash(signature),
    type: 'withdraw',
    date,
    amount,
    balance,
    counterparty,
    text,
    account: cardLabel,
    otherIncome: false,
    cardLast4,
    cardLabel,
    source: 'card',
  };
}

/**
 * @param {string|object} input 알림 원문 또는 알림 객체
 * @param {{now?: Date, fallbackDate?: string, accountLast4?: string, cardLast4?: string|string[]}} opts
 * @returns {null | {key,type,date,amount,balance,counterparty,text,account,otherIncome,cardLast4,cardLabel,source}}
 */
export function parseBankAlert(input, opts = {}) {
  const text = normalizeText(inputToText(input));
  if (!text) return null;
  if (isNonTransactionText(text)) return null;

  const acctLast4 = normalizeAccountLast4(opts.accountLast4);
  const acctLabel = accountLabel(acctLast4);
  if (text.includes(acctLabel)) {
    return parseAccountAlertText(text, acctLabel, opts);
  }
  return parseCardAlertText(text, normalizeCardLast4List(opts.cardLast4), opts);
}

function normName(s) {
  return String(s || '').replace(/\s+/g, '').replace(/[()[\]{}·•_\-.,]/g, '').toLowerCase();
}

/** 상대방 이름과 멤버 목록을 맞춘다. 정확히 같은 이름을 먼저 보고, 포함 관계는 가장 긴 이름 하나만 고른다. */
export function matchMember(counterparty, members) {
  const target = normName(counterparty);
  if (!target) return null;
  const list = (members || []).filter((m) => m && m.name && m.status !== 'rejected' && m.status !== 'pending');
  const exact = list.find((m) => normName(m.name) === target);
  if (exact) return exact;
  const hits = list.filter((m) => {
    const n = normName(m.name);
    return n && (target.includes(n) || n.includes(target));
  }).sort((a, b) => normName(b.name).length - normName(a.name).length);
  if (!hits.length) return null;
  if (hits.length > 1 && normName(hits[0].name).length === normName(hits[1].name).length) return null;
  return hits[0];
}

/** 화면 표시용 한 줄 요약 */
export function describeBankAlert(alert) {
  if (!alert) return '';
  const kind = alert.type === 'deposit' ? (alert.otherIncome ? '기타수입' : '입금') : (alert.cardLast4 ? '카드지출' : '출금');
  return `${alert.date} ${kind} ${Number(alert.amount || 0).toLocaleString('ko-KR')}원 · ${alert.counterparty}`;
}
