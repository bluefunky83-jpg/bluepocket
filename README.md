# 블루포켓 (BluePocket)

청바지밴드 회비 장부와 악보함을 모바일에서 보는 웹앱(PWA)입니다. 다크 모드가 기본입니다.

- 2차 수정 검수 빌드: **v0.3.0** (2026-12-04) — 가상 데이터만 사용
- 출시 목표: **2027년 1월**
- 미리보기: `https://bluefunky83-jpg.github.io/bluepocket/`
- 검수 모드 역할 전환: `?role=treasurer` · `?role=member` · `?role=pending` · `?role=blocked` (연결 설정이 있으면 무시됨)

## 이 빌드에 들어 있는 것

| 화면 | 내용 |
| --- | --- |
| 홈 | 현재 잔액·연간 수입/지출(각 1줄), 이번 달 수입·지출·활동 멤버, 월 회비 현황, 월별 수입·지출과 누적 잔액, 최근 지출 |
| 회비 | 정기회비 자동 배분, 선택한 귀속 월 기준 멤버별 아코디언(정기+특별만), 특별모임 아코디언(전체 참석자·개별 납부), 연간 요약, 개인 누계 |
| 지출 | 날짜별 아코디언, 메뉴·옵션·배달비·할인, 영수증 촬영/첨부·확대(가로 500px JPEG) |
| 공지 | 총무 작성·수정·삭제·고정, 인라인 아코디언 상세, 계좌번호 복사, 악보 공지 → 악보함 바로가기 |
| 악보함 | 드라이브 폴더 트리, 파일 다운로드, 폴더 안 뒤로가기, 새 악보 배너(새로고침 성공 시 해제) |
| 관리 | 멤버 추가/수정, 승인/거절(거절 이력 내부 보존)·탈퇴, 백업(엑셀·전체 JSON·영수증 ZIP·복원 검증), 인수인계, 서버 연결 상태, 화면 배율·테마 |

공통
- 화면 배율: 자동 / 100% / 110% / 120% / 130% (`localStorage`에 기기별 저장)
- 역할 4종 미리보기(검수 모드만): 총무 · 멤버 · 승인 대기 · 이용 제한
- 컬러 이모지 없음. 모든 아이콘은 단색 SVG 라인 아이콘.

## 연결 모드와 검수 모드

- **검수 모드(기본)**: 서버 설정이 없으면 가상 데이터로 화면·계산·권한을 보여 줍니다. `?role=` 미리보기를 쓸 수 있습니다.
- **연결 모드**: `index.html`의 `BLUEPOCKET_CONFIG` 또는 관리 > 서버 연결 설정에 웹 앱 URL·OAuth Client ID를 넣으면 Google 로그인·서버 저장·푸시가 켜집니다. `?role=` 미리보기는 차단됩니다.
- 실제 계정·배포 설정은 `docs/SETUP-GUIDE.md`를 따르며, 디렉터 승인 전에는 아무 것도 바꾸지 않습니다.

## 폴더

```
index.html                앱 셸 (헤더·탭바·시트 루트, 배포 설정 주입)
firebase-messaging-sw.js  FCM 백그라운드 알림 서비스 워커
css/style.css             디자인 토큰과 레이아웃
js/store.js               상태·계산·권한 가드·저장·인수인계 전환
js/app.js                 화면 렌더·이벤트·영수증 리사이즈·백업/복원·인수인계 UI
js/view-model.js          승인/차단 문구 등 화면 상태 순수 함수
js/xlsx.js                의존성 없는 XLSX 작성기
js/zip.js                 ZIP 작성·읽기(무압축)
js/backup.js              전체 JSON·영수증 ZIP 백업/검증/복원
js/handover.js            인수인계 절차(모의 adapter 포함)
js/api.js                 연결 설정·GIS 로그인·Apps Script 호출·서버 인수인계 adapter
js/sync.js                연결 모드 동기화
js/push.js                FCM 등록/해제
js/drive.js               악보함 목록 어댑터(샘플/Drive API 키/Apps Script)
js/data.sample.js         가상 데이터(멤버A~I)
backend/Code.gs           Google Apps Script 백엔드(2차, 미배포)
backend/appsscript.json
docs/                     설계·설정·복원·엑셀·드라이브·인수인계·검수 문서
tools/                    자체 점검·QA 스크립트
```

## 실행

정적 파일이라 서버가 필요 없습니다. 로컬에서 모듈을 쓰려면 간단한 HTTP 서버로 열어 주세요.

```bash
python3 -m http.server 8000
# http://localhost:8000
```

자체 점검:

```bash
LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/run-selftest.py   # 98개
LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-local.py        # 화면·흐름·넘침
```

## 데이터·보안 원칙

- 공개 미리보기에는 가상 데이터만 넣습니다(멤버A~I, 샘플수산). 실제 이름·금액은 저장소에 없습니다.
- 실제 장부는 비공개 Google Sheets, 영수증은 비공개 Drive 폴더에 두고 Apps Script만 접근합니다(`docs/ARCHITECTURE.md`).
- 로그인은 GIS ID 토큰이며, 서버가 매 요청 서명·iss·aud·exp·sub를 확인하고 멤버십·역할을 다시 읽습니다.
- 영수증은 올리기 전에 브라우저에서 가로 500px·JPEG로 줄입니다. 공개 링크를 만들지 않습니다.
- 개인 누계는 총무 화면에만 있습니다. 멤버 payload에서 서버가 아예 뺍니다.
- 화면에서 버튼을 숨기는 것과 별개로 `store.js`와 `Code.gs`가 쓰기 권한을 각각 검사합니다.

## 다음 단계

1. 디렉터 1회성 설정(`docs/SETUP-GUIDE.md`) — 승인 후
2. 실제 Google 로그인·시트 CRUD·영수증·FCM 실기기 확인
3. 두 번 연속 인수인계 실계정 검증
4. 2027년 1월 출시(운영 배포는 별도 승인)
