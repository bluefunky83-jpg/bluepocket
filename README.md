# 블루포켓 (BluePocket)

청바지밴드 회비 장부와 악보함을 모바일에서 보는 웹앱(PWA)입니다. 다크 모드가 기본입니다.

- 1차 수정 검수 빌드: **v0.2.0** (2026-12-04) — 가상 데이터만 사용
- 출시 목표: **2027년 1월**
- 미리보기: `https://bluefunky83-jpg.github.io/bluepocket/`
- 역할 전환: 주소에 `?role=treasurer` · `?role=member` · `?role=pending` · `?role=blocked`를 붙이면 게이트를 건너뜁니다.

## 이 빌드에 들어 있는 것

| 화면 | 내용 |
| --- | --- |
| 홈 | 현재 잔액·연간 수입/지출, 이번 달 수입·지출·활동 멤버, 월 회비 현황(멤버: 본인 상태/미납 월 · 총무: 멤버별), 월별 수입·지출과 누적 잔액, 최근 지출 3건(해당 지출로 이동) |
| 회비 | 정기회비 월 20,000원 자동 배분(미리보기·수동 조정), 완납/부분납부/미납, 멤버별 면제, 특별모임 참석자 청구, 연간 요약, 개인 납부 이력 팝업 |
| 지출 | 날짜별 아코디언(기본 접힘), 주문별 카드, 메뉴·옵션·배달비·할인, 영수증 촬영/첨부·확대 |
| 공지 | 총무 작성·수정·삭제·고정, 계좌번호 복사, 악보 관련 공지 → 악보함 배너 |
| 악보함 | 드라이브 폴더 트리, 파일 바로 다운로드, 폴더 안 고정 뒤로가기, 새 악보 안내 배너 |
| 관리 | 멤버 추가/수정(직책·생일·정기면제), 승인·탈퇴(이력 유지), XLSX·JSON 백업, 인수인계 절차, 악보함 연결, 화면 배율·테마 |

공통
- 화면 배율: 자동 / 100% / 110% / 120% / 130% (`localStorage`에 기기별 저장)
- 역할 4종 미리보기: 총무 · 멤버 · 승인 대기 · 이용 제한
- 컬러 이모지 없음. 모든 아이콘은 단색 SVG 라인 아이콘.

## 폴더

```
index.html            앱 셸 (헤더·탭바·모달 루트)
css/style.css         디자인 토큰과 레이아웃
js/store.js           상태·계산·권한 가드·저장
js/app.js             화면 렌더·이벤트·영수증 리사이즈·내보내기
js/xlsx.js            의존성 없는 XLSX 작성기
js/drive.js           악보함 목록 어댑터(샘플/Drive API 키/Apps Script)
js/data.sample.js     가상 데이터(멤버A~G)
backend/Code.gs       Google Apps Script 백엔드 템플릿(미배포)
backend/appsscript.json
docs/                 설계·보안·엑셀·드라이브·인수인계·검수 문서
tools/                자체 점검·QA 스크립트
```

## 실행

정적 파일이라 서버가 필요 없습니다. 로컬에서 모듈을 쓰려면 간단한 HTTP 서버로 열어 주세요.

```bash
python3 -m http.server 8000
# http://localhost:8000
```

자체 점검(계산·권한·XLSX):

```bash
python3 tools/run-selftest.py     # playwright chromium 필요
python3 tools/qa-local.py         # 화면 캡처 + 가로 넘침 측정
```

## 데이터·보안 원칙

- **공개 미리보기에는 가상 데이터만** 넣습니다(멤버A~G, 샘플수산). 실제 이름·금액은 저장소에 없습니다.
- 실제 장부는 비공개 Google Sheets, 영수증은 비공개 Drive 폴더에 두고 Apps Script만 접근합니다(`docs/ARCHITECTURE.md`).
- 영수증은 올리기 전에 브라우저에서 가로 500px·JPEG로 줄입니다. 공개 링크를 만들지 않습니다.
- 개인 누계는 총무 화면에만 있습니다. 멤버 화면 payload에서 서버가 아예 빼는 설계입니다.
- 화면에서 버튼을 숨기는 것과 별개로, `store.js`와 `Code.gs`가 쓰기 권한을 각각 검사합니다.

## 다음 단계

1. GitHub Pages 켜기(저장소 Settings > Pages > main / root)
2. Apps Script 배포 + 시트/폴더 ID 연결 → 실데이터 연결
3. 악보함 실시간 목록(Drive API 키 또는 Apps Script)
4. 2차 검수 반영 → 2027년 1월 출시

## 배포 확인

Pages가 켜진 뒤 한 번:

```bash
python3 tools/verify-live.py            # https://bluefunky83-jpg.github.io/bluepocket/ 확인
python3 tools/verify-live.py <base-url>
```
