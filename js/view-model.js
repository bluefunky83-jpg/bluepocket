/**
 * 화면 문구·상태의 단일 출처(순수 함수).
 * 브라우저 DOM 없이도 검수할 수 있게 app.js와 selftest가 함께 쓴다.
 */

/** 승인 대기/차단 화면 문구 — 확정 원문 그대로 */
export function blockedCopy(role) {
  if (role === 'pending') {
    return { title: '가입 승인 대기 중입니다', lines: ['가입 승인 후 앱을 이용하실 수 있습니다.'] };
  }
  return { title: '접근이 제한되었습니다', lines: ['이용 권한이 없는 계정입니다.', '단장님께 문의해 주세요.'] };
}

/** 홈 잔액 카드 우측: 정확히 2줄, 라벨과 금액 같은 줄 */
export function annualRows(computed) {
  return [
    { label: '연간 총수입', amount: computed.incomeTotal, tone: 'pos' },
    { label: '연간 총지출', amount: computed.expenseTotal, tone: 'neg' },
  ];
}

/** 면제 멤버 홈 문구: 중복 설명 없이 "정기회비 면제"만 */
export function exemptLabel() { return '정기회비 면제'; }

/** 특별모임 아코디언 기본 상태 */
export function specialAccordionDefault() { return 'closed'; }

/** 현재 총무 본인 탈퇴 버튼을 보여 줄지 */
export function showWithdrawButton({ isTreasurer, isSelf }) {
  return !(isTreasurer && isSelf);
}

/** 멤버 화면의 특별모임 표시 범위: 본인 참석·납부만 */
export function memberEventScope(status) {
  return { attendee: !!status?.attendee, paid: Number(status?.paid) || 0, others: [] };
}
