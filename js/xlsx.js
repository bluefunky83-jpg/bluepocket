/**
 * 최소 XLSX 작성기 (외부 라이브러리 없음).
 *
 * - ZIP은 무압축(store) 방식으로 직접 씁니다. Excel/한셀/구글시트 모두 엽니다.
 * - 문자열은 inlineStr, 숫자/수식/날짜를 그대로 씁니다.
 * - 시트 구성은 기존 워크북(downloads/2026_청바지밴드_회비내역02_v2.xlsx)을 따른다:
 *     회비입금내역(전체): B1 총 누계 액 / 3행 날짜·멤버 열·총금액 / 4행 개별 총 누계 / 5행부터 날짜별 기록
 *     사용내역: 2행 연도·월, 3~5행 적립·사용·누적 잔액, 7행 상세 헤더, 8행부터 상세
 *   차이(문서화): 요약 3행은 앱 계산값을 숫자로 기록하고(귀속 월 기준), 상세의 최종금액과
 *   소계는 수식으로 남긴다. 수식은 열리면 다시 계산된다.
 */

import { zipStore } from './zip.js';

/* ---------------- XML helpers ---------------- */

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function colName(n) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function cellXml(ref, cell) {
  if (cell == null) return '';
  const s = cell.s ? ` s="${cell.s}"` : '';
  if (typeof cell === 'object' && cell.f) {
    /* v0.4.9: 수식과 함께 계산된 캐시값을 반드시 같이 기록한다. 뷰어가 재계산하지 않아도 보이게. */
    if (cell.v == null || cell.v === '') return `<c r="${ref}"${s}><f>${esc(cell.f)}</f></c>`;
    if (typeof cell.v === 'number' && Number.isFinite(cell.v)) {
      return `<c r="${ref}"${s}><f>${esc(cell.f)}</f><v>${cell.v}</v></c>`;
    }
    return `<c r="${ref}"${s} t="str"><f>${esc(cell.f)}</f><v>${esc(cell.v)}</v></c>`;
  }
  const v = typeof cell === 'object' ? cell.v : cell;
  const style = typeof cell === 'object' && cell.s ? ` s="${cell.s}"` : '';
  if (v == null || v === '') return style ? `<c r="${ref}"${style}/>` : '';
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${style}><v>${v}</v></c>`;
  return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
}

function sheetXml(rows, opts = {}) {
  let xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  xml += '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
  if (opts.views) xml += opts.views;
  if (opts.cols && opts.cols.length) {
    xml += '<cols>';
    opts.cols.forEach((w, i) => {
      xml += `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`;
    });
    xml += '</cols>';
  }
  xml += '<sheetData>';
  // rows: Map<rowNumber, {col: cell}>
  const rowNums = Object.keys(rows).map(Number).sort((a, b) => a - b);
  rowNums.forEach((r) => {
    const cells = rows[r];
    const cols = Object.keys(cells).map(Number).sort((a, b) => a - b);
    const inner = cols.map((c) => cellXml(colName(c) + r, cells[c])).join('');
    const ht = opts.rowHeights && opts.rowHeights[r];
    const rowAttrs = ht ? ` ht="${ht}" customHeight="1"` : '';
    xml += `<row r="${r}"${rowAttrs}>${inner}</row>`;
  });
  xml += '</sheetData>';
  if (opts.merges && opts.merges.length) {
    xml += `<mergeCells count="${opts.merges.length}">${opts.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`;
  }
  xml += '</worksheet>';
  return xml;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="5">
<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
<numFmt numFmtId="165" formatCode="#,##0"/>
<numFmt numFmtId="166" formatCode="m&quot;월&quot;\ d&quot;일&quot;;@"/>
<numFmt numFmtId="167" formatCode="_-&quot;₩&quot;* #,##0_-;\-&quot;₩&quot;* #,##0_-;_-&quot;₩&quot;* &quot;-&quot;_-;_-@_-"/>
<numFmt numFmtId="168" formatCode="#,##0_ "/>
</numFmts>
<fonts count="10">
<font><sz val="11"/><name val="맑은 고딕"/></font>
<font><b/><sz val="11"/><name val="맑은 고딕"/></font>
<font><b/><sz val="13"/><name val="맑은 고딕"/></font>
<font><sz val="9"/><color rgb="FF6B7280"/><name val="맑은 고딕"/></font>
<font><sz val="10"/><name val="맑은 고딕"/></font>
<font><b/><sz val="10"/><name val="맑은 고딕"/></font>
<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="맑은 고딕"/></font>
<font><sz val="10"/><color rgb="FF595959"/><name val="맑은 고딕"/></font>
<font><b/><sz val="10"/><color rgb="FF595959"/><name val="맑은 고딕"/></font>
<font><b/><sz val="11"/><name val="맑은 고딕"/></font>
</fonts>
<fills count="9">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE9EEF8"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF223962"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFD0CECE"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFD9D9D9"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFE699"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFBDD7EE"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="3">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFD8DFEC"/></left><right style="thin"><color rgb="FFD8DFEC"/></right><top style="thin"><color rgb="FFD8DFEC"/></top><bottom style="thin"><color rgb="FFD8DFEC"/></bottom><diagonal/></border>
<border><left style="thin"><color rgb="FF000000"/></left><right style="thin"><color rgb="FF000000"/></right><top style="thin"><color rgb="FF000000"/></top><bottom style="thin"><color rgb="FF000000"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="43">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="165" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
<xf numFmtId="0" fontId="6" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="167" fontId="6" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="0" fontId="6" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="7" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="8" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="5" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="5" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="166" fontId="4" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
<xf numFmtId="167" fontId="4" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="167" fontId="5" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="9" fillId="7" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="168" fontId="9" fillId="7" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="5" fillId="6" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="5" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="9" fillId="8" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="166" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="167" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="168" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="6" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="5" fillId="6" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="5" fillId="6" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="5" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="5" fillId="7" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="166" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="167" fontId="4" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="6" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="보통" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const S = { DEF: 0, BOLD: 1, HEAD: 2, MONEY: 3, DATE: 4, MONEY_BOLD: 5, TITLE: 6, TINY: 7, HEAD_MONEY: 8, BOX: 9 };
/* v0.4.9 원본 양식 스타일 인덱스(위 cellXfs 10번부터) */
const OS = {
  TITLE_L: 10, TITLE_R: 11, TITLE_FILL: 12,
  HEAD: 13, HEAD_B: 14, SUB_LABEL: 15, SUB_MONEY: 16,
  DATE: 17, MONEY: 18, TEXT: 19, MARK: 20, ROW_TOTAL: 21,
  MONTH: 22, MONTH_YEAR: 23, SUM_LABEL: 24, SUM_DATA: 25, SUM_BOLD: 26,
  DETAIL_HEAD: 27, DETAIL_DATE: 28, DETAIL_TEXT: 29, DETAIL_NUM: 30, DETAIL_QTY: 31,
  DETAIL_MONEY: 32, DETAIL_VENDOR: 33, SUB_ROW_BLANK: 34, SUB_ROW_MONEY: 35,
  SUB_ROW_LABEL: 36, DETAIL_MONEY_B: 37, MONTH_B: 38, CENTER: 39, DATE_B: 40, MONEY_B: 41, TITLE_C: 42,
};

function dateSerial(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const epoch = Date.UTC(1899, 11, 30);
  return Math.round((t - epoch) / 86400000);
}

/* ---------------- workbook builders ---------------- */

/**
 * @param {object} param0 { members, payments, expenses, meta, computed, events, notices, settings }
 * @returns {Uint8Array}
 */
export function buildLedgerWorkbook({ members, payments, expenses, meta, computed, events = [], settings = {} }) {
  const year = (meta && meta.year) || new Date().getFullYear();
  const bookMembers = members
    .filter((m) => m.status === 'active' || m.status === 'left')
    .sort((a, b) => a.id.localeCompare(b.id));
  const dues = Math.round((settings && settings.regularDues) || 20000);
  const set = (rows, r, c, cell) => { (rows[r] = rows[r] || {})[c] = cell; };

  /* ---- 시트 1: 회비입금내역(전체) — 입금일 기준 현금 ---- */
  const s1 = {};
  const totalCol = 4 + bookMembers.length;
  set(s1, 1, 3, { v: '총 누계 액', s: S.BOLD });
  set(s1, 1, totalCol, { f: `SUM(${colName(3)}5:${colName(totalCol - 1)}3000)`, s: S.MONEY_BOLD });
  set(s1, 3, 3, { v: '날짜', s: S.HEAD });
  bookMembers.forEach((m, i) => set(s1, 3, 4 + i, { v: m.name + (m.status === 'left' ? ' (탈퇴)' : ''), s: S.HEAD }));
  set(s1, 3, totalCol, { v: '총금액', s: S.HEAD });

  set(s1, 4, 3, { v: '개별 총 누계', s: S.BOLD });
  bookMembers.forEach((m, i) => {
    const c = colName(4 + i);
    set(s1, 4, 4 + i, { f: `SUM(${c}5:${c}2999)`, s: S.MONEY_BOLD });
  });
  set(s1, 4, totalCol, { f: `SUM(${colName(4)}5:${colName(totalCol - 1)}2999)`, s: S.MONEY_BOLD });

  const byDate = new Map();
  payments.filter((p) => p.paidAt).forEach((p) => {
    if (!byDate.has(p.paidAt)) byDate.set(p.paidAt, []);
    byDate.get(p.paidAt).push(p);
  });
  Array.from(byDate.keys()).sort().forEach((dateStr, idx) => {
    const r = 5 + idx;
    set(s1, r, 3, { v: dateSerial(dateStr), s: S.DATE });
    const list = byDate.get(dateStr);
    bookMembers.forEach((m, i) => {
      const sum = list.filter((p) => p.memberId === m.id).reduce((s, p) => s + Math.round(p.amount), 0);
      if (sum) set(s1, r, 4 + i, { v: sum, s: S.MONEY });
    });
    set(s1, r, totalCol, { f: `SUM(${colName(4)}${r}:${colName(totalCol - 1)}${r})`, s: S.MONEY });
  });

  /* ---- 시트 2: 사용내역 ---- */
  const s2 = {};
  set(s2, 2, 2, { v: year, s: S.BOLD });
  for (let m = 1; m <= 12; m++) set(s2, 2, 2 + m, { v: `${m}월`, s: S.HEAD });
  set(s2, 3, 2, { v: '당월 수입', s: S.BOLD });
  set(s2, 4, 2, { v: '당월 지출', s: S.BOLD });
  set(s2, 5, 2, { v: '누적 잔액', s: S.BOLD });
  set(s2, 6, 2, { v: '이월금', s: S.BOLD });
  set(s2, 6, 3, { v: computed.carryover || 0, s: S.MONEY });

  const months = computed.months;
  for (let m = 1; m <= 12; m++) {
    const col = 2 + m;
    const info = months[m - 1];
    set(s2, 3, col, { v: info.income, s: S.MONEY });
    set(s2, 4, col, { v: info.expense, s: S.MONEY });
    const ref = colName(col);
    set(s2, 5, col, { f: m === 1 ? `${ref}3-${ref}4+$C$6` : `${colName(col - 1)}5+${ref}3-${ref}4`, s: S.MONEY_BOLD });
  }

  set(s2, 7, 2, { v: '날짜', s: S.HEAD });
  set(s2, 7, 3, { v: '내역', s: S.HEAD });
  set(s2, 7, 6, { v: '단가', s: S.HEAD });
  set(s2, 7, 8, { v: '수량', s: S.HEAD });
  set(s2, 7, 10, { v: '최종금액', s: S.HEAD });
  set(s2, 7, 12, { v: '집행처', s: S.HEAD });

  const sortedExpenses = expenses.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  let r = 8;
  sortedExpenses.forEach((e) => {
    const start = r;
    const rows = [];
    (e.menus || []).forEach((menu) => {
      rows.push({ name: menu.name, unitPrice: Math.round(menu.unitPrice), qty: Number(menu.qty) });
      (menu.options || []).forEach((o) => rows.push({ name: '  ' + o.name, unitPrice: Math.round(o.unitPrice), qty: Number(o.qty) }));
      if (Object.prototype.hasOwnProperty.call(menu, 'discount') && Math.round(Number(menu.discount) || 0) > 0) {
        rows.push({ name: '  ' + menu.name + ' 할인', unitPrice: -Math.round(menu.discount), qty: 1 });
      }
    });
    if (e.deliveryFee) rows.push({ name: '배달비', unitPrice: Math.round(e.deliveryFee), qty: 1 });
    if (e.discount && !(e.menus || []).some((m) => Object.prototype.hasOwnProperty.call(m, 'discount'))) {
      rows.push({ name: '할인', unitPrice: -Math.round(e.discount), qty: 1 });
    }
    rows.forEach((row, i) => {
      if (i === 0) {
        set(s2, r, 2, { v: dateSerial(e.date), s: S.DATE });
        set(s2, r, 12, { v: e.vendor, s: S.BOX });
      }
      set(s2, r, 3, { v: row.name, s: S.BOX });
      set(s2, r, 6, { v: row.unitPrice, s: S.MONEY });
      set(s2, r, 8, { v: row.qty, s: S.MONEY });
      set(s2, r, 10, { f: `F${r}*H${r}`, s: S.MONEY });
      r++;
    });
    set(s2, r, 3, { v: '소계', s: S.BOLD });
    set(s2, r, 10, { f: `SUM(J${start}:J${r - 1})`, s: S.MONEY_BOLD });
    set(s2, r, 12, { v: e.vendor, s: S.BOX });
    r++;
  });

  r += 1;
  set(s2, r, 2, { v: '※ 3~5행은 실제 거래일 기준 현금 흐름입니다. 상세의 최종금액·소계는 수식입니다.', s: S.TINY });

  /* ---- 시트 3: 회비배분 (귀속 월 기준) ---- */
  const s3 = {};
  const head3 = ['멤버ID', '이름', '구분', '모임/월', '귀속 월', '입금일', '금액'];
  head3.forEach((h, i) => set(s3, 1, 1 + i, { v: h, s: S.HEAD }));
  let r3 = 2;
  payments.forEach((p) => {
    const m = members.find((x) => x.id === p.memberId);
    if (!m) return;
    if (p.kind === 'special') {
      const ev = events.find((x) => x.id === p.eventId);
      set(s3, r3, 1, { v: m.id });
      set(s3, r3, 2, { v: m.name });
      set(s3, r3, 3, { v: '특별회비' });
      set(s3, r3, 4, { v: ev ? ev.name : p.eventId });
      set(s3, r3, 5, { v: ev ? String(ev.date).slice(0, 7) : '' });
      set(s3, r3, 6, { v: p.paidAt ? dateSerial(p.paidAt) : null, s: S.DATE });
      set(s3, r3, 7, { v: Math.round(p.amount), s: S.MONEY });
      r3++;
      return;
    }
    (p.allocations || []).forEach((a) => {
      set(s3, r3, 1, { v: m.id });
      set(s3, r3, 2, { v: m.name });
      set(s3, r3, 3, { v: '정기회비' });
      set(s3, r3, 4, { v: `${Number(String(a.period).slice(5, 7))}월` });
      set(s3, r3, 5, { v: a.period });
      set(s3, r3, 6, { v: p.paidAt ? dateSerial(p.paidAt) : null, s: S.DATE });
      set(s3, r3, 7, { v: Math.round(a.amount), s: S.MONEY });
      r3++;
    });
  });

  /* ---- 시트 4: 멤버 ---- */
  const s4 = {};
  const head4 = ['멤버ID', '이름', '직책·파트', '상태', '가입일', '탈퇴일', '정기회비 면제', '개인 누계(총무 전용)'];
  head4.forEach((h, i) => set(s4, 1, 1 + i, { v: h, s: S.HEAD }));
  members.forEach((m, i) => {
    const rr = 2 + i;
    const regular = payments.filter((p) => p.kind === 'regular' && p.memberId === m.id)
      .reduce((s, p) => s + (p.allocations || []).filter((a) => a.period.slice(0, 4) === String(year)).reduce((x, a) => x + Math.round(a.amount), 0), 0);
    const special = payments.filter((p) => p.kind === 'special' && p.memberId === m.id)
      .filter((p) => String((events.find((ev) => ev.id === p.eventId) || {}).date || '').slice(0, 4) === String(year))
      .reduce((s, p) => s + Math.round(p.amount), 0);
    set(s4, rr, 1, { v: m.id });
    set(s4, rr, 2, { v: m.name });
    set(s4, rr, 3, { v: m.role || '' });
    set(s4, rr, 4, { v: ({ active: '활동', left: '탈퇴(이력 유지)', pending: '승인 대기' })[m.status] || m.status });
    set(s4, rr, 5, m.joined ? { v: dateSerial(m.joined), s: S.DATE } : null);
    set(s4, rr, 6, m.left ? { v: dateSerial(m.left), s: S.DATE } : null);
    set(s4, rr, 7, { v: m.exemptRegular ? '면제' : '' });
    set(s4, rr, 8, { v: regular + special, s: S.MONEY });
  });

  /* ---- 시트 5: 백업정보 ---- */
  const s5 = {};
  set(s5, 1, 2, { v: '블루포켓 장부 백업', s: S.TITLE });
  const info = [
    ['앱 버전', (meta && meta.buildVersion) || ''],
    ['데이터 구분', (meta && meta.dataMode) === 'sample' ? '샘플 데이터(검수용)' : '실데이터'],
    ['정기회비', dues],
    ['내보낸 시각', new Date().toLocaleString('ko-KR')],
    ['연간 총수입', computed.incomeTotal],
    ['연간 총지출', computed.expenseTotal],
    ['현재 잔액', computed.balance],
    ['안내', '회비입금내역은 입금일 기준 현금, 회비배분 시트는 귀속 월 기준입니다. 사용내역 소계는 할인·배달비를 포함합니다.'],
  ];
  info.forEach(([k, v], i) => {
    const rr = 3 + i;
    set(s5, rr, 2, { v: k, s: S.BOLD });
    set(s5, rr, 3, typeof v === 'number' ? { v, s: S.MONEY } : { v: String(v) });
  });

  const sheetFiles = [
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml(s1, { cols: [12, 3, 12, 12, 12, 12, 12, 12, 12, 12] }) },
    { name: 'xl/worksheets/sheet2.xml', data: sheetXml(s2, { cols: [12, 3, 11, 26, 9, 6, 11, 7, 7, 7, 12, 3, 18] }) },
    { name: 'xl/worksheets/sheet3.xml', data: sheetXml(s3, { cols: [10, 12, 10, 20, 10, 12, 12] }) },
    { name: 'xl/worksheets/sheet4.xml', data: sheetXml(s4, { cols: [10, 12, 12, 16, 12, 12, 14, 18] }) },
    { name: 'xl/worksheets/sheet5.xml', data: sheetXml(s5, { cols: [3, 14, 60] }) },
  ];

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>
<sheet name="회비입금내역(전체)" sheetId="1" r:id="rId1"/>
<sheet name="사용내역" sheetId="2" r:id="rId2"/>
<sheet name="회비배분" sheetId="3" r:id="rId3"/>
<sheet name="멤버" sheetId="4" r:id="rId4"/>
<sheet name="백업정보" sheetId="5" r:id="rId5"/>
</sheets>
<calcPr calcId="171027" fullCalcOnLoad="1"/>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>
<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet5.xml"/>
<Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet5.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  return zipStore([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: STYLES },
    ...sheetFiles,
  ]);
}

/**
 * 원본 2시트 양식 그대로의 장부 백업(v0.4.8~).
 * 원본 파일(`2026 청바지밴드 회비내역02.xlsx`)의 시트 이름·열 위치·수식 구조를 따른다.
 *   회비입금내역(전체): B1 총 누계 액 / B3 날짜·C~ 멤버·마지막 열 총금액 / B4 개별 총 누계 / 5행부터 날짜별 기록
 *   사용내역: B2 연도·C~N 1~12월 / 3행 당월 적립·4행 당월 사용·5행 누적 잔액 /
 *            7행 상세 헤더(B 날짜·C 내역·F 단가·H 수량·J 최종금액·L 집행처) / 8행부터 상세·건별 소계(L열 SUM)
 * 추가 시트(회비배분·멤버·백업정보) 없이 원본과 같은 2개 시트만 만든다.
 */
export function buildOriginalWorkbook(params) {
  const { members, payments, expenses, meta, computed, events = [], settings = {}, indicators = {}, helpers = {} } = params || {};
  const year = (meta && meta.year) || new Date().getFullYear();
  const isSystemMember = (m) => !!m && (m.status === 'system' || String(m.id) === 'M00' || String(m.name || '') === '기타수입');
  const bookMembers = (members || [])
    .filter((m) => (m.status === 'active' || m.status === 'left') && !isSystemMember(m))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const memberById = new Map((members || []).map((m) => [String(m.id), m]));
  const isExempt = typeof helpers.isExemptForPeriod === 'function'
    ? helpers.isExemptForPeriod
    : (m, period) => {
      if (!m) return false;
      if (m.exemptRegular) return true;
      if (m.exemptFrom) {
        const from = String(m.exemptFrom).slice(0, 7);
        const to = m.exemptTo ? String(m.exemptTo).slice(0, 7) : '';
        return to ? (period >= from && period <= to) : period >= from;
      }
      return false;
    };
  const isTarget = typeof helpers.isRegularTarget === 'function'
    ? helpers.isRegularTarget
    : (m, period) => {
      if (!m || isSystemMember(m)) return false;
      if (isExempt(m, period)) return false;
      if (m.status !== 'active' && m.status !== 'left') return false;
      if (m.joined && String(m.joined).slice(0, 7) > period) return false;
      if (m.status === 'left' && (!m.left || String(m.left).slice(0, 7) < period)) return false;
      if (m.exemptFrom && String(m.exemptFrom).slice(0, 7) <= period) return false;
      return true;
    };
  const set = (rows, r, c, cell) => { (rows[r] = rows[r] || {})[c] = cell; };
  const payList = (payments || []).filter((p) => p && p.paidAt).map((p) => ({
    ...p,
    paidAt: String(p.paidAt).slice(0, 10),
    amount: Math.round(Number(p.amount) || 0),
  }));
  const isOtherIncomePayment = (p) => isSystemMember(memberById.get(String(p.memberId)));
  const sumOf = (list) => list.reduce((s, p) => s + (Number.isFinite(p.amount) ? p.amount : 0), 0);

  /* ---- 시트 1: 회비입금내역(전체) — 입금일 기준 현금 ---- */
  const s1 = {};
  const firstMemberCol = 3; /* C */
  const m00Col = firstMemberCol + bookMembers.length; /* 기타수입 (M00) — 총금액 바로 앞 */
  const totalCol = m00Col + 1;
  const lastDataCol = m00Col;
  const colOf = (i) => firstMemberCol + i;
  const m00Letter = colName(m00Col);
  const totalLetter = colName(totalCol);

  let m00Total = 0;
  const memberTotals = new Map(bookMembers.map((m) => [String(m.id), 0]));
  payList.forEach((p) => {
    if (isOtherIncomePayment(p)) m00Total += p.amount;
    else if (memberTotals.has(String(p.memberId))) memberTotals.set(String(p.memberId), memberTotals.get(String(p.memberId)) + p.amount);
  });
  const grandTotal = Array.from(memberTotals.values()).reduce((s, v) => s + v, 0) + m00Total;

  /* 1행 제목 띠(진한 파랑) — B1 라벨, 총금액 열에 총 누계 수식+캐시값 */
  set(s1, 1, 2, { v: '총 누계 액', s: OS.TITLE_L });
  for (let c = firstMemberCol; c <= lastDataCol; c++) set(s1, 1, c, { s: OS.TITLE_FILL });
  set(s1, 1, totalCol, { f: `SUM(${colName(firstMemberCol)}5:${colName(lastDataCol)}3001)`, v: grandTotal, s: OS.TITLE_R });

  /* 3행 머리글 */
  set(s1, 3, 2, { v: '날짜', s: OS.HEAD });
  bookMembers.forEach((m, i) => set(s1, 3, colOf(i), { v: String(m.name || ''), s: OS.HEAD }));
  set(s1, 3, m00Col, { v: '기타수입 (M00)', s: OS.HEAD_B });
  set(s1, 3, totalCol, { v: '총금액', s: OS.HEAD_B });

  /* 4행 개별 총 누계(회원 회비 합계에는 기타수입을 넣지 않는다) */
  set(s1, 4, 2, { v: '개별 총 누계', s: OS.SUB_LABEL });
  bookMembers.forEach((m, i) => {
    const c = colName(colOf(i));
    set(s1, 4, colOf(i), { f: `SUM(${c}5:${c}3000)`, v: memberTotals.get(String(m.id)) || 0, s: OS.SUB_MONEY });
  });
  set(s1, 4, m00Col, { f: `SUM(${m00Letter}5:${m00Letter}3000)`, v: m00Total, s: OS.SUB_MONEY });
  set(s1, 4, totalCol, { f: `SUM(${colName(firstMemberCol)}4:${m00Letter}4)`, v: grandTotal, s: OS.SUB_MONEY });

  /* 날짜별 행 */
  const byDate = new Map();
  payList.forEach((p) => {
    if (!byDate.has(p.paidAt)) byDate.set(p.paidAt, []);
    byDate.get(p.paidAt).push(p);
  });
  const dates = Array.from(byDate.keys()).sort();
  const monthPaid = new Map();
  payList.forEach((p) => {
    if (!memberTotals.has(String(p.memberId))) return;
    const mk = `${p.memberId}|${p.paidAt.slice(0, 7)}`;
    monthPaid.set(mk, (monthPaid.get(mk) || 0) + p.amount);
  });
  const markerPlaced = new Set();
  let r1 = 5;
  dates.forEach((dateStr) => {
    const month = dateStr.slice(0, 7);
    const list = byDate.get(dateStr);
    set(s1, r1, 2, { v: dateSerial(dateStr), s: OS.DATE });
    let rowTotal = 0;
    bookMembers.forEach((m, i) => {
      const own = list.filter((p) => String(p.memberId) === String(m.id));
      const sum = sumOf(own);
      if (sum > 0) {
        set(s1, r1, colOf(i), { v: sum, s: OS.MONEY });
        if (own.some(isOtherIncomePayment)) { /* 시스템 멤버는 bookMembers에 없다 */ }
        rowTotal += sum;
        return;
      }
      const explicit = indicators && indicators[dateStr] && indicators[dateStr][m.id];
      if (explicit) {
        /* 불참·면제 같은 표시는 글자로 보존하고 합계에는 숫자만 더한다. */
        set(s1, r1, colOf(i), { v: String(explicit), s: OS.MARK });
        return;
      }
      if (isExempt(m, month)) {
        const mk = `${m.id}|${month}|면제`;
        if (!markerPlaced.has(mk) && !own.length && !monthPaid.get(`${m.id}|${month}`)) {
          set(s1, r1, colOf(i), { v: '면제', s: OS.MARK });
          markerPlaced.add(mk);
        }
        return;
      }
      if (isTarget(m, month) && !monthPaid.get(`${m.id}|${month}`) && !own.length) {
        const mk = `${m.id}|${month}|-`;
        if (!markerPlaced.has(mk)) {
          set(s1, r1, colOf(i), { v: '-', s: OS.MARK });
          markerPlaced.add(mk);
        }
      }
    });
    const m00sum = sumOf(list.filter(isOtherIncomePayment));
    if (m00sum > 0) {
      set(s1, r1, m00Col, { v: m00sum, s: OS.MONEY });
      rowTotal += m00sum;
    }
    set(s1, r1, totalCol, { f: `SUM(${colName(firstMemberCol)}${r1}:${m00Letter}${r1})`, v: rowTotal, s: OS.ROW_TOTAL });
    r1++;
  });

  /* ---- 시트 2: 사용내역 ---- */
  const s2 = {};
  set(s2, 2, 2, { v: String(year), s: OS.MONTH_B });
  for (let m = 1; m <= 12; m++) set(s2, 2, 2 + m, { v: `${m}월`, s: OS.MONTH });
  set(s2, 3, 2, { v: '당월 적립', s: OS.SUM_LABEL });
  set(s2, 4, 2, { v: '당월 사용', s: OS.SUM_LABEL });
  set(s2, 5, 2, { v: '누적 잔액', s: OS.SUM_LABEL });

  /* 7행 상세 머리글 */
  for (let c = 2; c <= 14; c++) set(s2, 7, c, { s: OS.DETAIL_HEAD });
  set(s2, 7, 2, { v: '날짜', s: OS.DETAIL_HEAD });
  set(s2, 7, 3, { v: '내역', s: OS.DETAIL_HEAD });
  set(s2, 7, 6, { v: '단가', s: OS.DETAIL_HEAD });
  set(s2, 7, 8, { v: '수량', s: OS.DETAIL_HEAD });
  set(s2, 7, 10, { v: '최종금액', s: OS.DETAIL_HEAD });
  set(s2, 7, 12, { v: '집행처', s: OS.DETAIL_HEAD });

  const sortedExpenses = (expenses || []).slice().sort((a, b) => (String(a.date) + String(a.id || '')).localeCompare(String(b.date) + String(b.id || '')));
  let r2 = 8;
  const subtotalRefsByMonth = new Map();
  const expenseByMonth = new Map();
  const expenseBeforeYear = (expenses || []).filter((e) => String(e.date).slice(0, 4) < String(year)).reduce((s, e) => s + expenseTotalSafe(e), 0);

  sortedExpenses.forEach((e) => {
    const start = r2;
    const vendor = String(e.vendor || '');
    const menus = e.menus || [];
    const itemModel = menus.some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount'));
    const rows = [];
    menus.forEach((menu) => {
      rows.push({ name: menu.name, unitPrice: Math.round(Number(menu.unitPrice) || 0), qty: Number(menu.qty) || 0 });
      (menu.options || []).forEach((o) => rows.push({ name: 'ㄴ ' + o.name, unitPrice: Math.round(Number(o.unitPrice) || 0), qty: Number(o.qty) || 0 }));
      const md = itemModel ? Math.round(Number(menu.discount) || 0) : 0;
      if (md > 0) rows.push({ name: 'ㄴ ' + menu.name + ' 할인', unitPrice: -md, qty: 1 });
    });
    if (!menus.length) {
      const totalOnly = Math.round(Number(e.totalOnly != null ? e.totalOnly : e.total) || 0);
      if (totalOnly > 0) rows.push({ name: String(e.memo || vendor || '지출'), unitPrice: totalOnly, qty: 1 });
    }
    const legacy = !itemModel ? Math.round(Number(e.discount) || 0) : 0;
    if (legacy > 0) rows.push({ name: 'ㄴ 할인', unitPrice: -legacy, qty: 1 });
    if (Number(e.deliveryFee) > 0) rows.push({ name: 'ㄴ 배달비', unitPrice: Math.round(Number(e.deliveryFee)), qty: 1 });
    let subtotal = 0;
    rows.forEach((row, i) => {
      if (i === 0) set(s2, r2, 2, { v: dateSerial(e.date), s: OS.DETAIL_DATE });
      set(s2, r2, 3, { v: row.name, s: OS.DETAIL_TEXT });
      set(s2, r2, 6, { v: row.unitPrice, s: OS.DETAIL_NUM });
      set(s2, r2, 8, { v: row.qty, s: OS.DETAIL_QTY });
      const lineAmount = Math.round(row.unitPrice * row.qty);
      set(s2, r2, 10, { f: `F${r2}*H${r2}`, v: lineAmount, s: OS.DETAIL_MONEY });
      set(s2, r2, 12, { v: vendor, s: OS.DETAIL_VENDOR });
      subtotal += lineAmount;
      r2++;
    });
    if (r2 > start) {
      /* 원본 양식처럼 건별 소계는 집행처 열(L)의 SUM 수식+캐시값으로 둔다. */
      set(s2, r2, 12, { f: `SUM(J${start}:J${r2 - 1})`, v: subtotal, s: OS.SUB_ROW_MONEY });
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14].forEach((c) => set(s2, r2, c, { s: OS.SUB_ROW_BLANK }));
      const month = String(e.date).slice(0, 7);
      if (!subtotalRefsByMonth.has(month)) subtotalRefsByMonth.set(month, []);
      subtotalRefsByMonth.get(month).push(`L${r2}`);
      expenseByMonth.set(month, (expenseByMonth.get(month) || 0) + subtotal);
      r2++;
    }
  });

  /* 월별 요약(3~5행) — 수식 + 캐시값 */
  const incomeByMonth = new Map();
  payList.forEach((p) => {
    const month = p.paidAt.slice(0, 7);
    if (month.slice(0, 4) === String(year)) incomeByMonth.set(month, (incomeByMonth.get(month) || 0) + p.amount);
  });
  const payBeforeYear = payList.filter((p) => p.paidAt.slice(0, 4) < String(year)).reduce((s, p) => s + p.amount, 0);
  const carryover = (computed && Number.isFinite(Number(computed.carryover)))
    ? Math.round(Number(computed.carryover))
    : (payBeforeYear - expenseBeforeYear);
  let running = carryover;
  for (let m = 1; m <= 12; m++) {
    const col = 2 + m;
    const ref = colName(col);
    const month = `${year}-${String(m).padStart(2, '0')}`;
    const income = incomeByMonth.get(month) || 0;
    const expense = expenseByMonth.get(month) || 0;
    running += income - expense;
    const dateKey = `DATE($B$2,VALUE(SUBSTITUTE(${ref}$2,"월","")),1)`;
    const incomeFormula = `SUMIFS('회비입금내역(전체)'!$${totalLetter}$5:$${totalLetter}$3001,'회비입금내역(전체)'!$B$5:$B$3001,">="&${dateKey},'회비입금내역(전체)'!$B$5:$B$3001,"<"&EDATE(${dateKey},1))`;
    set(s2, 3, col, { f: incomeFormula, v: income, s: OS.SUM_DATA });
    const refs = subtotalRefsByMonth.get(month) || [];
    const expenseFormula = refs.length ? `SUM(${refs.join(',')})` : '0';
    set(s2, 4, col, { f: expenseFormula, v: expense, s: OS.SUM_DATA });
    const prev = m === 1 ? (carryover ? `${carryover}+` : '') : `${colName(col - 1)}5+`;
    set(s2, 5, col, { f: `${prev}${ref}3-${ref}4`, v: running, s: OS.SUM_BOLD });
  }

  /* ---- 패키지 ---- */
  if (!s1[2]) s1[2] = {}; /* 원본처럼 2행은 빈 줄(높이 5.1) */
  const rowHeights1 = { 1: 36.75, 2: 5.1, 3: 20.1, 4: 20.1 };
  for (let rr = 5; rr < r1; rr++) rowHeights1[rr] = 20.1;
  const sheetFiles = [
    {
      name: 'xl/worksheets/sheet1.xml',
      data: sheetXml(s1, {
        cols: [3.625, 12.125, ...bookMembers.map(() => 10.625), 10.625, 10.625],
        rowHeights: rowHeights1,
      }),
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: sheetXml(s2, {
        cols: [2.625, 9.875, 9, 9, 9, 9.75, 9, 9.25, 9, 11.125, 10, 11.125, 10.875, 10.875, 9],
        views: '<sheetViews><sheetView workbookViewId="0"><pane ySplit="7" topLeftCell="A8" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A8" sqref="A8"/></sheetView></sheetViews>',
        merges: ['C7:E7'],
      }),
    },
  ];
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>
<sheet name="회비입금내역(전체)" sheetId="1" r:id="rId1"/>
<sheet name="사용내역" sheetId="2" r:id="rId2"/>
</sheets>
<calcPr calcId="171027" fullCalcOnLoad="1"/>
</workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;
  return zipStore([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: STYLES },
    ...sheetFiles,
  ]);
}

function expenseTotalSafe(e) {
  const menus = (e && e.menus) || [];
  if (!menus.length) return Math.round(Number(e && (e.totalOnly != null ? e.totalOnly : e.total)) || 0);
  const itemModel = menus.some((m) => m && Object.prototype.hasOwnProperty.call(m, 'discount'));
  let total = 0;
  menus.forEach((m) => {
    total += Math.round(Number(m.unitPrice) || 0) * (Number(m.qty) || 0);
    total += (m.options || []).reduce((os, o) => os + Math.round(Number(o.unitPrice) || 0) * (Number(o.qty) || 0), 0);
    if (itemModel) total -= Math.max(0, Math.round(Number(m.discount) || 0));
  });
  if (!itemModel) total -= Math.max(0, Math.round(Number(e.discount) || 0));
  total += Math.round(Number(e.deliveryFee) || 0);
  return total;
}

/** JSON 백업 (인수인계·복원용) */
export function buildJsonBackup(state, computed) {
  return JSON.stringify({
    app: 'bluepocket',
    version: state.meta && state.meta.buildVersion,
    exportedAt: new Date().toISOString(),
    totals: { income: computed.incomeTotal, expense: computed.expenseTotal, balance: computed.balance, carryover: computed.carryover },
    state,
  }, null, 2);
}
