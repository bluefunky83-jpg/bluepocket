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

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function utf8(str) { return new TextEncoder().encode(str); }

function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  files.forEach((file) => {
    const nameBytes = utf8(file.name);
    const data = typeof file.data === 'string' ? utf8(file.data) : file.data;
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 파일명
    lv.setUint16(8, 0, true); // store
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    chunks.push(local, data);

    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cen.set(nameBytes, 46);
    central.push(cen);

    offset += local.length + data.length;
  });

  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + end.length;
  const out = new Uint8Array(total);
  let pos = 0;
  chunks.forEach((c) => { out.set(c, pos); pos += c.length; });
  central.forEach((c) => { out.set(c, pos); pos += c.length; });
  out.set(end, pos);
  return out;
}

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
    return `<c r="${ref}"${s}><f>${esc(cell.f)}</f></c>`;
  }
  const v = typeof cell === 'object' ? cell.v : cell;
  const style = typeof cell === 'object' && cell.s ? ` s="${cell.s}"` : '';
  if (v == null || v === '') return '';
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${style}><v>${v}</v></c>`;
  return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
}

function sheetXml(rows, opts = {}) {
  let xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  xml += '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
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
    xml += `<row r="${r}">${inner}</row>`;
  });
  xml += '</sheetData>';
  xml += '</worksheet>';
  return xml;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="#,##0"/></numFmts>
<fonts count="4">
<font><sz val="11"/><name val="맑은 고딕"/></font>
<font><b/><sz val="11"/><name val="맑은 고딕"/></font>
<font><b/><sz val="13"/><name val="맑은 고딕"/></font>
<font><sz val="9"/><color rgb="FF6B7280"/><name val="맑은 고딕"/></font>
</fonts>
<fills count="3">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE9EEF8"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFD8DFEC"/></left><right style="thin"><color rgb="FFD8DFEC"/></right><top style="thin"><color rgb="FFD8DFEC"/></top><bottom style="thin"><color rgb="FFD8DFEC"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="10">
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
</cellXfs>
<cellStyles count="1"><cellStyle name="보통" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const S = { DEF: 0, BOLD: 1, HEAD: 2, MONEY: 3, DATE: 4, MONEY_BOLD: 5, TITLE: 6, TINY: 7, HEAD_MONEY: 8, BOX: 9 };

function dateSerial(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const epoch = Date.UTC(1899, 11, 30);
  return Math.round((t - epoch) / 86400000);
}

/* ---------------- workbook builders ---------------- */

/**
 * @param {object} param0 { members, payments, expenses, meta }
 * @returns {Uint8Array}
 */
export function buildLedgerWorkbook({ members, payments, expenses, meta, computed }) {
  const year = (meta && meta.year) || new Date().getFullYear();
  const bookMembers = members
    .filter((m) => m.status === 'active' || m.status === 'left')
    .sort((a, b) => a.id.localeCompare(b.id));

  /* ---- 시트 1: 회비입금내역(전체) ---- */
  const s1 = {};
  const totalCol = 3 + bookMembers.length; // C부터 멤버, 그 다음이 총금액
  const set = (rows, r, c, cell) => { (rows[r] = rows[r] || {})[c] = cell; };

  set(s1, 1, 2, { v: '총 누계 액', s: S.BOLD });
  set(s1, 1, totalCol - 1, { f: `SUM(C5:${colName(totalCol - 1)}3000)`, s: S.MONEY_BOLD });
  set(s1, 3, 2, { v: '날짜', s: S.HEAD });
  bookMembers.forEach((m, i) => set(s1, 3, 3 + i, { v: m.name + (m.status === 'left' ? ' (탈퇴)' : ''), s: S.HEAD }));
  set(s1, 3, totalCol, { v: '총금액', s: S.HEAD });

  set(s1, 4, 2, { v: '개별 총 누계', s: S.BOLD });
  bookMembers.forEach((m, i) => {
    const c = colName(3 + i);
    set(s1, 4, 3 + i, { f: `SUM(${c}5:${c}2999)`, s: S.MONEY_BOLD });
  });
  set(s1, 4, totalCol, { f: `SUM(${colName(3)}5:${colName(totalCol - 1)}2999)`, s: S.MONEY_BOLD });

  // 날짜별로 묶는다(원본과 같은 행 구조: 같은 날 입금은 한 줄).
  const byDate = new Map();
  payments.forEach((p) => {
    if (!byDate.has(p.paidAt)) byDate.set(p.paidAt, []);
    byDate.get(p.paidAt).push(p);
  });
  Array.from(byDate.keys()).sort().forEach((dateStr, idx) => {
    const r = 5 + idx;
    set(s1, r, 2, { v: dateSerial(dateStr), s: S.DATE });
    const list = byDate.get(dateStr);
    bookMembers.forEach((m, i) => {
      const mine = list.filter((p) => p.memberId === m.id);
      if (!mine.length) return;
      if (mine.some((p) => p.state === 'paid')) {
        const sum = mine.filter((p) => p.state === 'paid').reduce((s, p) => s + Math.round(p.amount), 0);
        set(s1, r, 3 + i, { v: sum, s: S.MONEY });
      } else if (mine.some((p) => p.state === 'absent')) {
        set(s1, r, 3 + i, { v: '불참' });
      } else if (mine.some((p) => p.state === 'exempt')) {
        set(s1, r, 3 + i, { v: '-' });
      }
    });
    set(s1, r, totalCol, { f: `SUM(${colName(3)}${r}:${colName(totalCol - 1)}${r})`, s: S.MONEY });
  });

  /* ---- 시트 2: 사용내역 ---- */
  const s2 = {};
  set(s2, 2, 2, { v: year, s: S.BOLD });
  for (let m = 1; m <= 12; m++) set(s2, 2, 2 + m, { v: `${m}월`, s: S.HEAD });

  set(s2, 3, 2, { v: '당월 적립', s: S.BOLD });
  set(s2, 4, 2, { v: '당월 사용', s: S.BOLD });
  set(s2, 5, 2, { v: '누적 잔액', s: S.BOLD });

  const months = computed.months;
  for (let m = 1; m <= 12; m++) {
    const col = 2 + m;
    const info = months[m - 1];
    set(s2, 3, col, { v: info.accrued, s: S.MONEY });
    set(s2, 4, col, { v: info.used, s: S.MONEY });
    const ref = colName(col);
    set(s2, 5, col, { f: m === 1 ? `${ref}3-${ref}4` : `${colName(col - 1)}5+${ref}3-${ref}4`, s: S.MONEY_BOLD });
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
    e.items.forEach((it, i) => {
      if (i === 0) {
        set(s2, r, 2, { v: dateSerial(e.date), s: S.DATE });
        set(s2, r, 12, { v: e.vendor, s: S.BOX });
      }
      set(s2, r, 3, { v: it.name, s: S.BOX });
      set(s2, r, 6, { v: Math.round(it.unitPrice), s: S.MONEY });
      set(s2, r, 8, { v: Number(it.qty), s: S.MONEY });
      set(s2, r, 10, { f: `F${r}*H${r}`, s: S.MONEY });
      r++;
    });
    // 소계 행: 원본의 L열 소계를 J열 수식 + '소계' 표기로 남긴다.
    set(s2, r, 3, { v: '소계', s: S.BOLD });
    set(s2, r, 10, { f: `SUM(J${start}:J${r - 1})`, s: S.MONEY_BOLD });
    set(s2, r, 12, { v: e.vendor, s: S.BOX });
    r++;
  });

  // 안내 줄
  r += 1;
  set(s2, r, 2, { v: '※ 3~5행은 블루포켓 계산값(귀속 월 기준)입니다. 상세의 최종금액·소계는 수식입니다.', s: S.TINY });

  /* ---- 시트 3: 멤버 ---- */
  const s3 = {};
  const head3 = ['멤버ID', '이름', '상태', '가입일', '탈퇴일', '개인 누계(총무 전용)', '메모'];
  head3.forEach((h, i) => set(s3, 1, 1 + i, { v: h, s: S.HEAD }));
  members.forEach((m, i) => {
    const rr = 2 + i;
    const tot = payments.filter((p) => p.memberId === m.id && p.state === 'paid').reduce((s, p) => s + Math.round(p.amount), 0);
    set(s3, rr, 1, { v: m.id });
    set(s3, rr, 2, { v: m.name });
    set(s3, rr, 3, { v: ({ active: '활동', left: '탈퇴(이력 유지)', pending: '승인 대기', blocked: '차단' })[m.status] || m.status });
    set(s3, rr, 4, m.joined ? { v: dateSerial(m.joined), s: S.DATE } : null);
    set(s3, rr, 5, m.left ? { v: dateSerial(m.left), s: S.DATE } : null);
    set(s3, rr, 6, { v: tot, s: S.MONEY });
    set(s3, rr, 7, { v: m.note || '' });
  });

  /* ---- 시트 4: 백업정보 ---- */
  const s4 = {};
  set(s4, 1, 2, { v: '블루포켓 장부 백업', s: S.TITLE });
  const info = [
    ['앱 버전', (meta && meta.buildVersion) || ''],
    ['데이터 구분', (meta && meta.dataMode) === 'sample' ? '샘플 데이터(검수용)' : '실데이터'],
    ['내보낸 시각', new Date().toLocaleString('ko-KR')],
    ['총 수입', computed.incomeTotal],
    ['총 지출', computed.expenseTotal],
    ['현재 잔액', computed.balance],
    ['안내', '3~5행 요약은 앱 계산값입니다. 원본 워크북과 대조할 때 개별 소계(할인 포함)를 확인하세요.'],
  ];
  info.forEach(([k, v], i) => {
    const rr = 3 + i;
    set(s4, rr, 2, { v: k, s: S.BOLD });
    set(s4, rr, 3, typeof v === 'number' ? { v, s: S.MONEY } : { v: String(v) });
  });

  const sheetFiles = [
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml(s1, { cols: [3, 12, 12, 12, 12, 11, 11, 11, 11, 12] }) },
    { name: 'xl/worksheets/sheet2.xml', data: sheetXml(s2, { cols: [3, 11, 26, 9, 6, 11, 7, 7, 7, 12, 3, 18] }) },
    { name: 'xl/worksheets/sheet3.xml', data: sheetXml(s3, { cols: [10, 12, 16, 12, 12, 18, 22] }) },
    { name: 'xl/worksheets/sheet4.xml', data: sheetXml(s4, { cols: [3, 14, 40] }) },
  ];

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>
<sheet name="회비입금내역(전체)" sheetId="1" r:id="rId1"/>
<sheet name="사용내역" sheetId="2" r:id="rId2"/>
<sheet name="멤버" sheetId="3" r:id="rId3"/>
<sheet name="백업정보" sheetId="4" r:id="rId4"/>
</sheets>
<calcPr calcId="171027" fullCalcOnLoad="1"/>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>
<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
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

/** JSON 백업 (인수인계·복원용) */
export function buildJsonBackup(state, computed) {
  return JSON.stringify({
    app: 'bluepocket',
    version: state.meta && state.meta.buildVersion,
    exportedAt: new Date().toISOString(),
    totals: { income: computed.incomeTotal, expense: computed.expenseTotal, balance: computed.balance },
    state,
  }, null, 2);
}
