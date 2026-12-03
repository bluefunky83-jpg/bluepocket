/**
 * 1차 검수용 샘플 데이터.
 *
 * 이 파일의 이름·금액·집행처는 전부 가상이다(멤버A~G, 샘플수산 등).
 * 실제 장부(downloads/2026_청바지밴드_회비내역02_v2.xlsx)의 값은 공개 저장소와
 * 공개 미리보기에 넣지 않는다. 실제 데이터는 배포 후 Apps Script 백엔드로만 연결한다.
 *
 * 스키마는 실제 워크북과 1:1로 맞춰 두었다.
 *  - 회비입금내역: 날짜(행) x 멤버(열) x 상태(금액 / '-' / '불참' / 공란)
 *  - 사용내역: 날짜, 내역('ㄴ' 하위 항목), 단가, 수량, 최종금액(=단가x수량), 집행처
 */

export const YEAR = 2026;

export const SAMPLE_DATA = {
  meta: {
    appName: '블루포켓',
    band: '청바지밴드',
    year: YEAR,
    dataMode: 'sample',
    buildVersion: 'v0.1.0',
    buildDate: '2026-12-03',
  },

  /** 멤버. status: active | left | pending | blocked */
  members: [
    { id: 'M01', name: '멤버A', status: 'active', joined: '2026-08-01', left: null, role: 'member', email: 'member.a@example.com' },
    { id: 'M02', name: '멤버B', status: 'active', joined: '2026-08-01', left: null, role: 'member', email: 'member.b@example.com' },
    { id: 'M03', name: '멤버C', status: 'active', joined: '2026-08-01', left: null, role: 'member', email: 'member.c@example.com' },
    { id: 'M04', name: '멤버D', status: 'active', joined: '2026-08-01', left: null, role: 'member', email: 'member.d@example.com' },
    { id: 'M05', name: '멤버E', status: 'active', joined: '2026-08-01', left: null, role: 'member', email: 'member.e@example.com' },
    { id: 'M06', name: '멤버F', status: 'left', joined: '2026-08-01', left: '2026-10-31', role: 'member', email: 'member.f@example.com', note: '탈퇴 · 이력 유지' },
    { id: 'M07', name: '멤버G', status: 'active', joined: '2026-08-01', left: null, role: 'member', email: 'member.g@example.com' },
    { id: 'M08', name: '멤버H', status: 'pending', joined: '2026-12-02', left: null, role: 'member', email: 'member.h@example.com', note: '가입 신청 · 승인 대기' },
    { id: 'M09', name: '멤버I', status: 'blocked', joined: '2026-09-01', left: '2026-10-20', role: 'member', email: 'member.i@example.com', note: '차단' },
  ],

  /**
   * 회비 입금. 귀속월(period)과 실제 입금일(paidAt)을 분리 저장한다.
   * state: paid | exempt('-') | absent('불참') | blank(미기록)
   */
  payments: [
    { id: 'P0101', memberId: 'M01', period: '2026-08', paidAt: '2026-08-24', amount: 50000, state: 'paid', memo: '' },
    { id: 'P0102', memberId: 'M02', period: '2026-08', paidAt: '2026-08-24', amount: 50000, state: 'paid', memo: '' },
    { id: 'P0103', memberId: 'M03', period: '2026-08', paidAt: '2026-08-24', amount: 0, state: 'exempt', memo: '이번 달 해당 없음' },
    { id: 'P0104', memberId: 'M04', period: '2026-08', paidAt: '2026-08-24', amount: 50000, state: 'paid', memo: '' },
    { id: 'P0105', memberId: 'M05', period: '2026-08', paidAt: '2026-08-24', amount: 50000, state: 'paid', memo: '' },
    { id: 'P0106', memberId: 'M06', period: '2026-08', paidAt: '2026-08-24', amount: 50000, state: 'paid', memo: '' },
    { id: 'P0107', memberId: 'M07', period: '2026-08', paidAt: '2026-08-24', amount: 0, state: 'absent', memo: '불참' },

    { id: 'P0201', memberId: 'M01', period: '2026-09', paidAt: '2026-09-06', amount: 0, state: 'exempt', memo: '이번 달 해당 없음' },
    { id: 'P0202', memberId: 'M02', period: '2026-09', paidAt: '2026-09-06', amount: 0, state: 'exempt', memo: '이번 달 해당 없음' },
    { id: 'P0203', memberId: 'M03', period: '2026-09', paidAt: '2026-09-06', amount: 6000, state: 'paid', memo: '' },
    { id: 'P0204', memberId: 'M04', period: '2026-09', paidAt: '2026-09-06', amount: 0, state: 'absent', memo: '불참' },
    { id: 'P0205', memberId: 'M05', period: '2026-09', paidAt: '2026-09-06', amount: 6000, state: 'paid', memo: '' },
    { id: 'P0206', memberId: 'M06', period: '2026-09', paidAt: '2026-09-06', amount: 6000, state: 'paid', memo: '' },
    { id: 'P0207', memberId: 'M07', period: '2026-09', paidAt: '2026-09-06', amount: 6000, state: 'paid', memo: '' },

    { id: 'P0301', memberId: 'M01', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0302', memberId: 'M02', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0303', memberId: 'M03', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0304', memberId: 'M04', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0305', memberId: 'M05', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0306', memberId: 'M06', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '탈퇴 전 마지막 납부' },
    { id: 'P0307', memberId: 'M07', period: '2026-10', paidAt: '2026-10-06', amount: 18000, state: 'paid', memo: '' },

    { id: 'P0401', memberId: 'M01', period: '2026-11', paidAt: '2026-11-05', amount: 50000, state: 'paid', memo: '11월 회비' },
    { id: 'P0402', memberId: 'M02', period: '2026-11', paidAt: '2026-11-02', amount: 0, state: 'exempt', memo: '이번 달 해당 없음' },
    { id: 'P0403', memberId: 'M03', period: '2026-11', paidAt: '2026-11-02', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0404', memberId: 'M04', period: '2026-11', paidAt: '2026-11-02', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0405', memberId: 'M05', period: '2026-11', paidAt: '2026-11-02', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0406', memberId: 'M07', period: '2026-11', paidAt: '2026-11-02', amount: 18000, state: 'paid', memo: '' },

    { id: 'P0501', memberId: 'M04', period: '2026-12', paidAt: '2026-12-01', amount: 18000, state: 'paid', memo: '' },
    { id: 'P0502', memberId: 'M05', period: '2026-12', paidAt: '2026-12-03', amount: 18000, state: 'paid', memo: '' },
  ],

  /**
   * 사용 내역. items의 unitPrice x qty 가 최종금액이고, 할인은 음수 단가로 기록한다.
   * 이름이 'ㄴ'으로 시작하면 상위 항목의 하위 옵션으로 표시한다.
   */
  expenses: [
    {
      id: 'E01', date: '2026-08-24', vendor: '샘플수산', memo: '8월 정기 합주 뒤풀이',
      items: [
        { name: '민어회', qty: 1, unitPrice: 95000 },
        { name: 'ㄴ 배송비', qty: 1, unitPrice: 6000 },
        { name: '기본김밥', qty: 5, unitPrice: 3500 },
        { name: '반반치킨', qty: 1, unitPrice: 19000 },
        { name: '술값(소주/맥주 각 2,500원)', qty: 22, unitPrice: 2500 },
      ],
      receipt: null,
    },
    {
      id: 'E02', date: '2026-09-06', vendor: '샘플치킨 완도점', memo: '9월 합주',
      items: [
        { name: '멕시윙(치킨)', qty: 1, unitPrice: 21000 },
        { name: '멕시듀오(치킨)', qty: 1, unitPrice: 21000 },
        { name: 'ㄴ 고추화삭', qty: 1, unitPrice: 3000 },
        { name: '소주(참이슬)', qty: 1, unitPrice: 4500 },
        { name: '500cc', qty: 3, unitPrice: 4500 },
      ],
      receipt: null,
    },
    {
      id: 'E03', date: '2026-10-18', vendor: '샘플치킨 완도점', memo: '10월 합주',
      items: [
        { name: '고추화삭(전화주문)', qty: 1, unitPrice: 22000 },
        { name: 'ㄴ 순살', qty: 1, unitPrice: 2000 },
        { name: 'ㄴ 배달비', qty: 1, unitPrice: 3000 },
      ],
      receipt: null,
    },
    {
      id: 'E04', date: '2026-11-04', vendor: '샘플치킨 완도점', memo: '11월 첫째 주',
      items: [
        { name: '순살세트', qty: 1, unitPrice: 27000 },
        { name: 'ㄴ 땡초치킨', qty: 1, unitPrice: 3000 },
        { name: 'ㄴ 마늘간장치킨', qty: 1, unitPrice: 2000 },
        { name: '멕시감자', qty: 1, unitPrice: 3500 },
        { name: 'ㄴ 프차할인', qty: 1, unitPrice: -3500 },
      ],
      receipt: { id: 'R-E04', width: 500, bytes: 48210, capturedAt: '2026-11-04T20:12:00+09:00', readable: true, sample: true },
    },
    {
      id: 'E05', date: '2026-11-08', vendor: '샘플수협중매인', memo: '',
      items: [{ name: '삼치(7.4kg)', qty: 1, unitPrice: 70000 }],
      receipt: null,
    },
  ],

  /**
   * 악보함 샘플 트리. 실제 폴더(악보 > 청바지밴드)는 링크 공유 폴더이며,
   * 설정에서 Drive API 키 또는 Apps Script 주소를 넣으면 실시간 목록으로 바뀐다.
   * (공개 미리보기에는 실제 곡명을 넣지 않는다.)
   */
  driveTree: {
    id: 'sample-root',
    name: '악보 > 청바지밴드 (샘플)',
    type: 'folder',
    children: [
      { id: 'sample-f1', name: '샘플곡 하나_A_샘플가수', type: 'folder', modified: '2026-11-12', children: [
        { id: 'sample-f1a', name: '샘플곡 하나_악보_A4.pdf', type: 'file', mime: 'application/pdf', size: 284000, modified: '2026-11-12' },
        { id: 'sample-f1b', name: '샘플곡 하나_가사.txt', type: 'file', mime: 'text/plain', size: 2100, modified: '2026-11-12' },
      ] },
      { id: 'sample-f2', name: '샘플곡 둘_Db_샘플가수', type: 'folder', modified: '2026-11-12', children: [
        { id: 'sample-f2a', name: '샘플곡 둘_건반.pdf', type: 'file', mime: 'application/pdf', size: 310000, modified: '2026-11-12' },
      ] },
      { id: 'sample-f3', name: '샘플곡 셋_Em_샘플가수', type: 'folder', modified: '2026-11-03', children: [
        { id: 'sample-f3a', name: '샘플곡 셋_악보.pdf', type: 'file', mime: 'application/pdf', size: 198000, modified: '2026-11-03' },
      ] },
      { id: 'sample-f4', name: '샘플곡 넷_C_샘플가수', type: 'folder', modified: '2026-09-08', children: [
        { id: 'sample-f4a', name: '샘플곡 넷_악보.pdf', type: 'file', mime: 'application/pdf', size: 240000, modified: '2026-09-08' },
      ] },
      { id: 'sample-f5', name: '샘플곡 다섯_G_샘플가수', type: 'folder', modified: '2026-09-08', children: [
        { id: 'sample-f5a', name: '샘플곡 다섯_악보.pdf', type: 'file', mime: 'application/pdf', size: 260000, modified: '2026-09-08' },
      ] },
      { id: 'sample-f6', name: '샘플곡 여섯_Am_샘플가수', type: 'folder', modified: '2026-09-20', children: [
        { id: 'sample-f6a', name: '샘플곡 여섯_악보.pdf', type: 'file', mime: 'application/pdf', size: 220000, modified: '2026-09-20' },
      ] },
      { id: 'sample-f7', name: '샘플곡 일곱_F_샘플가수', type: 'folder', modified: '2026-09-20', children: [
        { id: 'sample-f7a', name: '샘플곡 일곱_악보.pdf', type: 'file', mime: 'application/pdf', size: 233000, modified: '2026-09-20' },
      ] },
      { id: 'sample-f8', name: '샘플곡 여덟_A_샘플가수', type: 'folder', modified: '2026-10-31', children: [
        { id: 'sample-f8a', name: '샘플곡 여덟_악보.pdf', type: 'file', mime: 'application/pdf', size: 205000, modified: '2026-10-31' },
      ] },
      { id: 'sample-x1', name: '코드표_샘플.pdf', type: 'file', mime: 'application/pdf', size: 1271095, modified: '2026-09-07' },
      { id: 'sample-x2', name: '합주용어_가이드_샘플.png', type: 'file', mime: 'image/png', size: 197116, modified: '2026-09-08' },
    ],
  },
};
