/**
 * 1차 수정 검수용 샘플 데이터.
 *
 * 이 파일의 이름·금액·집행처는 전부 가상이다(멤버A~H, 샘플수산 등).
 * 실제 장부 값은 공개 저장소와 공개 미리보기에 넣지 않는다.
 *
 * 2차 데이터 모델(2026-12-04)
 *  - 정기회비: 월 20,000원. 입금 1건이 여러 달에 배분(allocation)된다.
 *      payments[kind='regular'].allocations = [{period:'2026-08', amount:20000}, ...]
 *      → 현금 수입은 실제 입금일(paidAt)에 한 번만 잡히고, 회비 충족은 배분 월로 판단한다.
 *  - 특별회비: 모임(events)별로 참석자에게만 amount를 청구한다.
 *      payments[kind='special'].eventId
 *  - 지출: 메뉴(menus)와 메뉴별 옵션(options), 주문 단위 배달비·할인.
 */

export const YEAR = 2026;
export const REGULAR_DUES = 20000;

export const SAMPLE_DATA = {
  meta: {
    appName: '블루포켓',
    band: '청바지밴드',
    year: YEAR,
    dataMode: 'sample',
    schemaVersion: 2,
    buildVersion: 'v0.4.13',
    buildDate: '2026-12-23',
    /** 총무 인수인계로 바뀌는 저장 위치 포인터(검수 빌드는 가상 값) */
    version: '1',
    storage: {
      sheetId: 'DEMO-SHEET-01',
      receiptFolderId: 'DEMO-RECEIPT-FOLDER-01',
      ownerEmail: 'member.a@example.com',
      switchedAt: '2026-01-05T09:00:00+09:00',
    },
    /** 연결 모드에서만 서버가 내려 주는 값(검수 빌드는 demo) */
    backend: { mode: 'demo', appsScriptUrl: '', clientId: '', gasAccountEmail: '' },
  },

  settings: {
    regularDues: REGULAR_DUES,
    /** 고정 계좌 공지에 쓰는 계좌 (가상) */
    account: { bank: '신한은행', number: '110-123-456789', holder: '청바지밴드' },
  },

  /** 멤버. status: active | left | pending */
  members: [
    {
      id: 'M01', name: '멤버A', status: 'active', joined: '2026-01-05', left: null,
      role: '보컬', email: 'member.a@example.com', treasurer: true,
      exemptRegular: false,
    },
    {
      id: 'M02', name: '멤버B', status: 'active', joined: '2026-01-05', left: null,
      role: '건반', email: 'member.b@example.com', treasurer: false,
      exemptRegular: false,
    },
    {
      id: 'M03', name: '멤버C', status: 'active', joined: '2026-03-10', left: null,
      role: '드럼', email: 'member.c@example.com', treasurer: false,
      exemptRegular: false,
    },
    {
      id: 'M04', name: '멤버D', status: 'active', joined: '2026-01-05', left: null,
      role: '베이스', email: 'member.d@example.com', treasurer: false,
      exemptRegular: false,
    },
    {
      id: 'M05', name: '멤버E', status: 'active', joined: '2026-01-05', left: null,
      role: '일렉', email: 'member.e@example.com', treasurer: false,
      exemptRegular: false,
    },
    {
      id: 'M06', name: '멤버F', status: 'left', joined: '2026-01-05', left: '2026-10-31',
      role: '단장', email: 'member.f@example.com', treasurer: false,
      exemptRegular: false,
    },
    {
      id: 'M07', name: '멤버G', status: 'active', joined: '2026-05-01', left: null,
      role: '고문', email: 'member.g@example.com', treasurer: false,
      exemptRegular: true,
    },
    {
      id: 'M08', name: '멤버H', status: 'pending', joined: '2026-12-02', left: null,
      role: '보컬', email: 'member.h@example.com', treasurer: false,
      exemptRegular: false,
    },
    {
      id: 'M09', name: '멤버I', status: 'rejected', joined: '2026-11-28', left: null,
      role: '보컬', email: 'member.i@example.com', treasurer: false,
      exemptRegular: false, rejectedAt: '2026-11-29', rejectReason: '밴드 활동 이력 확인 필요',
    },
  ],

  /** 가입 거절 이력(내부 보존) */
  rejections: [
    {
      id: 'RJ001', memberId: 'M09', name: '멤버I', email: 'member.i@example.com',
      rejectedAt: '2026-11-29', reason: '밴드 활동 이력 확인 필요', by: 'M01', source: 'manual',
    },
  ],

  /** 총무 인수인계 이력 */
  handovers: [],

  /** 특별회비(비정기 모임). 참석자만 청구한다. */
  events: [
    { id: 'EV01', name: '8월 비정기 모임', date: '2026-08-22', amount: 15000, attendees: ['M01', 'M02', 'M03', 'M05', 'M07'], memo: '여름 합주 뒤 식사' },
    { id: 'EV02', name: '12월 송년회', date: '2026-12-20', amount: 25000, attendees: ['M01', 'M02', 'M03', 'M04', 'M05', 'M07'], memo: '장소 미정' },
  ],

  /**
   * 회비 입금.
   *  - kind 'regular' → allocations 배열(월별 배분)
   *  - kind 'special' → eventId
   */
  payments: [
    /* ── 멤버A: 1~12월 정기회비 완납 ── */
    ...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].map((mm) => ({
      id: `PA-${mm}`, memberId: 'M01', kind: 'regular',
      paidAt: `2026-${mm}-05`, amount: 20000,
      allocations: [{ period: `2026-${mm}`, amount: 20000 }], memo: '',
    })),

    /* ── 멤버B: 1~5월 완납, 6월 10,000원 부분납부 ── */
    ...['01', '02', '03', '04', '05'].map((mm) => ({
      id: `PB-${mm}`, memberId: 'M02', kind: 'regular',
      paidAt: `2026-${mm}-06`, amount: 20000,
      allocations: [{ period: `2026-${mm}`, amount: 20000 }], memo: '',
    })),
    { id: 'PB-06', memberId: 'M02', kind: 'regular', paidAt: '2026-06-14', amount: 10000, allocations: [{ period: '2026-06', amount: 10000 }], memo: '6월 일부' },

    /* ── 멤버C: 3월 가입, 3~9월 완납, 10월 5,000원 부분납부 ── */
    ...['03', '04', '05', '06', '07', '08', '09'].map((mm) => ({
      id: `PC-${mm}`, memberId: 'M03', kind: 'regular',
      paidAt: `2026-${mm}-10`, amount: 20000,
      allocations: [{ period: `2026-${mm}`, amount: 20000 }], memo: '',
    })),
    { id: 'PC-10', memberId: 'M03', kind: 'regular', paidAt: '2026-10-11', amount: 5000, allocations: [{ period: '2026-10', amount: 5000 }], memo: '10월 일부' },

    /* ── 멤버D: 1~12월 완납 ── */
    ...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].map((mm) => ({
      id: `PD-${mm}`, memberId: 'M04', kind: 'regular',
      paidAt: `2026-${mm}-03`, amount: 20000,
      allocations: [{ period: `2026-${mm}`, amount: 20000 }], memo: '',
    })),

    /* ── 멤버E: 1~11월 완납 ── */
    ...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11'].map((mm) => ({
      id: `PE-${mm}`, memberId: 'M05', kind: 'regular',
      paidAt: `2026-${mm}-04`, amount: 20000,
      allocations: [{ period: `2026-${mm}`, amount: 20000 }], memo: '',
    })),

    /* ── 멤버F(탈퇴): 1~8월 완납, 9월 미납, 10월 완납 ── */
    ...['01', '02', '03', '04', '05', '06', '07', '08', '10'].map((mm) => ({
      id: `PF-${mm}`, memberId: 'M06', kind: 'regular',
      paidAt: `2026-${mm}-07`, amount: 20000,
      allocations: [{ period: `2026-${mm}`, amount: 20000 }], memo: '',
    })),

    /* ── 멤버G(정기회비 면제): 정기 납부 없음 ── */

    /* ── 특별회비: 8월 비정기 모임 (참석자 중 넷 납부, 멤버G 미납) ── */
    { id: 'PS01', memberId: 'M01', kind: 'special', eventId: 'EV01', paidAt: '2026-08-22', amount: 15000, memo: '' },
    { id: 'PS02', memberId: 'M02', kind: 'special', eventId: 'EV01', paidAt: '2026-08-23', amount: 15000, memo: '' },
    { id: 'PS03', memberId: 'M03', kind: 'special', eventId: 'EV01', paidAt: '2026-08-24', amount: 15000, memo: '' },
    { id: 'PS04', memberId: 'M05', kind: 'special', eventId: 'EV01', paidAt: '2026-08-25', amount: 15000, memo: '' },
  ],

  /**
   * 지출. 메뉴(menus) + 메뉴별 옵션(options), 주문 단위 배달비·할인.
   * 합계 = Σ(메뉴 단가×수량) + Σ(옵션 단가×수량) + 배달비 − 할인
   */
  expenses: [
    {
      id: 'E01', date: '2026-08-24', vendor: '샘플수산', memo: '8월 정기 합주 뒤풀이',
      menus: [
        { id: 'M1', name: '민어회', qty: 1, unitPrice: 95000, options: [{ id: 'O1', name: '배송비', qty: 1, unitPrice: 6000 }] },
        { id: 'M2', name: '기본김밥', qty: 5, unitPrice: 3500, options: [] },
        { id: 'M3', name: '반반치킨', qty: 1, unitPrice: 19000, options: [] },
        { id: 'M4', name: '술값(소주/맥주 각 2,500원)', qty: 22, unitPrice: 2500, options: [] },
      ],
      deliveryFee: 0, discount: 0,
      receipt: null,
    },
    {
      id: 'E02', date: '2026-09-06', vendor: '샘플치킨 완도점', memo: '9월 합주',
      menus: [
        { id: 'M1', name: '멕시윙(치킨)', qty: 1, unitPrice: 21000, options: [] },
        { id: 'M2', name: '멕시듀오(치킨)', qty: 1, unitPrice: 21000, options: [{ id: 'O1', name: '고추화삭', qty: 1, unitPrice: 3000 }] },
        { id: 'M3', name: '소주(참이슬)', qty: 1, unitPrice: 4500, options: [] },
        { id: 'M4', name: '500cc', qty: 3, unitPrice: 4500, options: [] },
      ],
      deliveryFee: 0, discount: 0,
      receipt: null,
    },
    {
      id: 'E03', date: '2026-10-18', vendor: '샘플치킨 완도점', memo: '10월 합주',
      menus: [
        { id: 'M1', name: '고추화삭(전화주문)', qty: 1, unitPrice: 22000, options: [{ id: 'O1', name: '순살', qty: 1, unitPrice: 2000 }] },
      ],
      deliveryFee: 3000, discount: 0,
      receipt: null,
    },
    {
      id: 'E04', date: '2026-11-04', vendor: '샘플치킨 완도점', memo: '11월 첫째 주',
      menus: [
        { id: 'M1', name: '순살세트', qty: 1, unitPrice: 27000, options: [{ id: 'O1', name: '땡초치킨', qty: 1, unitPrice: 3000 }, { id: 'O2', name: '마늘간장치킨', qty: 1, unitPrice: 2000 }] },
        { id: 'M2', name: '멕시감자', qty: 1, unitPrice: 3500, options: [] },
      ],
      deliveryFee: 2000, discount: 3500,
      receipt: { id: 'R-E04', width: 500, height: 620, bytes: 48210, capturedAt: '2026-11-04T20:12:00+09:00', readable: true, sample: true },
    },
    {
      id: 'E05', date: '2026-11-08', vendor: '샘플수협중매인', memo: '',
      menus: [{ id: 'M1', name: '삼치(7.4kg)', qty: 1, unitPrice: 70000, options: [] }],
      deliveryFee: 0, discount: 0,
      receipt: null,
    },
    {
      id: 'E06', date: '2026-12-02', vendor: '샘플마트', memo: '송년회 준비',
      menus: [
        { id: 'M1', name: '생수', qty: 2, unitPrice: 6000, options: [] },
        { id: 'M2', name: '종이컵', qty: 1, unitPrice: 4000, options: [] },
      ],
      deliveryFee: 3000, discount: 0,
      receipt: null,
    },
    {
      id: 'E07', date: '2026-12-03', vendor: '샘플치킨 완도점', memo: '12월 첫 합주',
      menus: [
        { id: 'M1', name: '후라이드', qty: 1, unitPrice: 20000, options: [{ id: 'O1', name: '양념반', qty: 1, unitPrice: 3000 }] },
      ],
      deliveryFee: 2500, discount: 2000,
      receipt: null,
    },
  ],

  /** 공지. pinned는 상단 고정, music은 악보 관련 공지(악보함 배너). */
  notices: [
    {
      id: 'N01', title: '회비 입금 계좌', body: '회비는 아래 계좌로 보내 주세요. 입금자명에 본인 이름을 적어 주세요.',
      pinned: true, account: true, music: false,
      createdAt: '2026-11-20T09:00:00+09:00', updatedAt: '2026-11-20T09:00:00+09:00',
    },
    {
      id: 'N02', title: '12월 송년회 일정', body: '12월 20일 저녁 7시, 장소는 다음 공지에서 알려 드립니다. 참석 여부는 총무에게 알려 주세요.',
      pinned: false, account: false, music: false,
      createdAt: '2026-12-01T10:20:00+09:00', updatedAt: '2026-12-01T10:20:00+09:00',
    },
    {
      id: 'N03', title: '겨울 합주 악보 추가', body: '새 악보 3곡이 악보함에 올라왔습니다. 악보함에서 새로고침해 확인해 주세요.',
      pinned: false, account: false, music: true,
      createdAt: '2026-12-02T09:00:00+09:00', updatedAt: '2026-12-02T09:00:00+09:00',
    },
  ],

  /**
   * 악보함 검수용 더미 트리. 실제 곡명은 넣지 않는다.
   * 폴더 ID는 총무가 만든 공개 폴더이며 파일을 누르면 실제로 내려받는다.
   */
  driveTree: {
    id: '1yWdSBtbzhBEOx7MIdiwNtbceC_wYL2Ry',
    name: '블루포켓_검수용_악보_더미',
    type: 'folder',
    real: true,
    modified: '2026-12-03',
    children: [
      { id: '1jyBR3P_0CwJMW4eCJIzIsgYF46cD6YQi', name: '샘플곡1_C_밴드', type: 'folder', real: true, modified: '2026-12-03', children: [
        { id: '1N2KHd3wch_rzu25StCMhZbyLX1MTOZu0', name: '샘플곡1_악보.pdf', type: 'file', real: true, mime: 'application/pdf', size: 165866, modified: '2026-12-03' },
      ] },
      { id: '180LQAXMoX6bNFcHbUsAuCyxAB0kY1lUi', name: '샘플곡2_Am_밴드', type: 'folder', real: true, modified: '2026-12-03', children: [
        { id: '15KLKeYTyAm5rr_3M1Gkb_BUKPTYI71vw', name: '샘플곡2_악보.pdf', type: 'file', real: true, mime: 'application/pdf', size: 166226, modified: '2026-12-03' },
      ] },
      { id: '1qQlh4giViIxnegVb9cPF49XIHNdDXZoi', name: '샘플곡3_G_밴드', type: 'folder', real: true, modified: '2026-12-03', children: [
        { id: '1boIBUFzW9FLPmFoN-42pw3HvlciuyzWs', name: '샘플곡3_악보.pdf', type: 'file', real: true, mime: 'application/pdf', size: 165830, modified: '2026-12-03' },
      ] },
    ],
  },
};
