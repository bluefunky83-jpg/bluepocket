/**
 * 영수증 사진에서 가게명·품목/옵션·배송비·할인·총액·결제일을 읽는 Gemini REST 호출.
 * 인식 결과는 편집 화면 필드에만 채우고, 저장은 사용자가 확인한 뒤에만 한다.
 * API 키는 앱 설정(localStorage)에만 있고, 요청은 사용자의 브라우저에서 Google로 바로 나간다.
 * 이 파일은 키·실제 영수증 내용을 담지 않는다.
 */

/* v0.4.13: 2026-12 기준 사용 가능한 Gemini 모델. 자세한 기준은 설정 > 영수증 OCR. */
export const DEFAULT_OCR_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
];
export const DEFAULT_OCR_MODEL = DEFAULT_OCR_MODELS[0];
/** 모델이 종료(404)되거나 일시적으로 바쁠 때 다음 모델을 시도하는 상태 코드 */
const FALLBACK_STATUSES = [400, 404, 429, 500, 502, 503, 504];

const PROMPT = [
  '이미지에 있는 한국 영수증을 읽고 아래 JSON만 출력하세요. 설명 문장이나 코드 블록은 쓰지 마세요.',
  '{"vendor":"가게명(없으면 빈 문자열)","itemsSummary":"주요 품목을 짧게 쉼표로 요약(3~6개, 없으면 빈 문자열)",'
    + '"items":[{"name":"품목명","unitPrice":단가 숫자,"qty":수량 숫자,"discount":그 품목의 할인액 숫자(없으면 0),'
    + '"options":[{"name":"옵션명","unitPrice":단가 숫자,"qty":수량 숫자}]}],'
    + '"deliveryFee":배송비/배달비 숫자(없으면 0),"discount":품목에 붙지 않은 주문 전체 할인액 숫자(없으면 0),'
    + '"total":숫자만(원 단위 정수, 없으면 0),"date":"YYYY-MM-DD(없으면 빈 문자열)"}',
  '품목 단가는 행 합계가 아니라 1개 가격으로 적고, 옵션은 그 품목 아래에 넣으세요. 배송비는 주문 전체에 한 번만 적으세요.',
  '할인이 특정 품목에 붙어 있으면 그 품목의 items[].discount에 적고, 주문 전체에 걸린 할인만 최상위 discount에 적으세요. 같은 금액을 두 곳에 중복으로 넣지 마세요.',
  '금액은 합계/결제금액/받을금액을 우선하고, 할인·부가세를 합계에 중복 반영하지 마세요. 읽을 수 없는 품목은 만들지 마세요.',
].join('\n');

function num(v) {
  const n = Math.round(Number(String(v == null ? 0 : v).replace(/[^0-9.-]/g, '')) || 0);
  return n > 0 ? n : 0;
}
function qty(v) {
  const n = Number(String(v == null ? 1 : v).replace(/[^0-9.]/g, ''));
  return n > 0 ? n : 1;
}
function normalizeItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m) => ({
      name: String((m && m.name) || '').trim(),
      unitPrice: num(m && (m.unitPrice != null ? m.unitPrice : m.price)),
      qty: qty(m && m.qty),
      discount: num(m && m.discount),
      options: (Array.isArray(m && m.options) ? m.options : [])
        .map((o) => ({
          name: String((o && o.name) || '').trim(),
          unitPrice: num(o && (o.unitPrice != null ? o.unitPrice : o.price)),
          qty: qty(o && o.qty),
        }))
        .filter((o) => o.name),
    }))
    .filter((m) => m.name);
}

function stripFences(raw) {
  return String(raw || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function normalizeDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/(20\d{2})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/);
  if (!m) m = s.match(/(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
  if (!m) {
    m = s.match(/(?<!\d)(\d{2})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/);
    if (m) return `${2000 + Number(m[1])}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
    return '';
  }
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseReceiptJson(raw) {
  const s = stripFences(raw);
  let obj = null;
  try { obj = JSON.parse(s); } catch (e) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { obj = JSON.parse(s.slice(start, end + 1)); } catch (e2) { obj = null; }
    }
  }
  if (!obj || typeof obj !== 'object') throw new Error('영수증 응답을 해석하지 못했습니다');
  const totalRaw = obj.total;
  const total = Math.round(Number(String(totalRaw == null ? 0 : totalRaw).replace(/[^0-9.-]/g, '')) || 0);
  const items = normalizeItems(obj.items);
  return {
    vendor: String(obj.vendor || '').trim(),
    itemsSummary: String(obj.itemsSummary || (Array.isArray(obj.items) ? '' : obj.items) || '').trim(),
    items,
    deliveryFee: num(obj.deliveryFee != null ? obj.deliveryFee : obj.delivery),
    discount: num(obj.discount),
    total: total > 0 ? total : 0,
    date: normalizeDate(obj.date),
  };
}

function dataUrlParts(dataUrl) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('영수증 이미지 형식이 올바르지 않습니다');
  return { mime: m[1], base64: m[2] };
}

function friendlyError(status, body) {
  if (status === 401 || status === 403) return 'Gemini API 키를 확인해 주세요';
  if (status === 400) {
    const detail = String(body || '').trim();
    if (/API_KEY|API key/i.test(detail)) return 'Gemini API 키를 확인해 주세요';
    return 'Gemini 요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요';
  }
  if (status === 429) return 'Gemini API 사용 한도에 걸렸습니다. 잠시 뒤 다시 시도해 주세요';
  if (status === 404) return '선택한 Gemini 모델을 사용할 수 없습니다';
  if (status >= 500) return 'Gemini 서버가 잠시 바쁩니다. 잠시 뒤 다시 시도해 주세요';
  return `Gemini 호출에 실패했습니다 (${status})`;
}

/**
 * @param {{apiKey:string, dataUrl:string, model?:string, models?:string[], fetchImpl?:Function}} opts
 */
export async function extractReceiptWithGemini(opts = {}) {
  const apiKey = String(opts.apiKey || '').trim();
  if (!apiKey) throw new Error('설정에서 Gemini API 키를 먼저 입력해 주세요');
  const { mime, base64 } = dataUrlParts(opts.dataUrl);
  const fetchImpl = opts.fetchImpl || fetch;
  const models = opts.models || (opts.model ? [opts.model] : DEFAULT_OCR_MODELS);
  const unique = Array.from(new Set(models.map((m) => String(m || '').trim()).filter(Boolean)));
  let lastErr = null;

  for (let i = 0; i < unique.length; i++) {
    const model = unique[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [{
        role: 'user',
        parts: [{ text: PROMPT }, { inline_data: { mime_type: mime, data: base64 } }],
      }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
    };
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new Error('Gemini 서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요');
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      lastErr = new Error(friendlyError(res.status, text));
      lastErr.status = res.status;
      lastErr.model = model;
      // 모델이 없거나(404) 한도(429)·일시 장애(5xx)면 다음 모델을 시도한다.
      if (FALLBACK_STATUSES.includes(res.status) && i < unique.length - 1) continue;
      throw lastErr;
    }
    let payload;
    try { payload = JSON.parse(text); } catch (e) { throw new Error('Gemini 응답을 읽지 못했습니다'); }
    const answer = (payload.candidates && payload.candidates[0] && payload.candidates[0].content
      && payload.candidates[0].content.parts || [])
      .filter((p) => p && p.thought !== true)
      .map((p) => p.text || '').join('\n');
    if (!answer.trim()) throw new Error('영수증에서 글자를 찾지 못했습니다. 사진을 다시 찍어 주세요');
    const parsed = parseReceiptJson(answer);
    return Object.assign(parsed, { model, raw: answer });
  }
  throw lastErr || new Error('Gemini 호출에 실패했습니다');
}
