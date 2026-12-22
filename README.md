# 블루포켓 (BluePocket)

청바지밴드 회비 장부를 총무가 폰에서 바로 쓰는 PWA입니다. 다크 모드가 기본이고, 컬러 이모지 없이 단색 SVG 아이콘만 씁니다.

- 실사용 빌드: **v0.4.9** (2026-12-22) — 총무 1인 전용
- 미리보기: `https://bluefunky83-jpg.github.io/bluepocket/`
- 총무 전용 기본 화면: 홈 · 회원명단 · 회비 · 지출 · 설정 (로그인 없이 진입)
- 기존 로그인·전체 메뉴 화면: `?legacy=1` 또는 설정의 모드 전환
- v0.4.9(2026-12-22): XLSX `기타수입 (M00)` 열(총금액 앞)과 모든 수식 캐시값, 입금 폼 구분·멤버 칩과 다중 선택(인원수·1인당·총액 미리보기), 면제 기간 중 정기 입금의 과거 미납 배분+잔액 비정기 분할, 영수증 IndexedDB 캐시(파일ID·계정 컨텍스트 분리), 설정의 미전송 기록 목록·개별/전체 재시도(100건 밀어내기 제거·저장공간 부족 시 신규 쓰기 차단·실패 영수증 보관/중복 방지). 백엔드 `v0.4.9`는 영수증 업로드 멱등 처리(재배포는 별도 승인 후).
- v0.4.8(2026-12-22): 회원명단 탭(회원 추가·비활성화·가입일·기간 면제·납부 총액/로그), 회비 탭 정기회비 규칙(적용 시작월별 금액)·변경 로그·특별 행사 관리, 지출 추가/수정 폼 한 줄 컴팩트 배치(더미 예시 문구 제거·옵션 수량 제거), 설정 기본 접힘 아코디언, 원본 2시트 XLSX 백업. 새 백엔드 `v0.4.8`은 일시 면제(`면제:YYYY-MM~YYYY-MM`)·회비 규칙(`DUES_HISTORY`/`DUES_LOG`)을 시트에 저장합니다.
- v0.4.1(2026-12-21 저녁): 8719 입금 알림에 `이자`·`당첨금`·`캐시백`·`리워드` 등이 있으면 미확인 입금이 아니라 **기타수입(`M00`)**으로 자동 분류. `M00 기타수입`은 월별 정기회비 대상에서 빠집니다.

## v0.4.x에 들어 있는 것

| 기능 | 내용 |
| --- | --- |
| 총무 1인 전용 | 로그인·승인 대기 없이 총무 대시보드로 진입. 악보함·멤버 승인·공지/알림 메뉴는 기본 숨김. 설정에서 기존 모드로 전환 가능 |
| 구글 시트 동기화 | 앱 설정에 Apps Script 주소와 총무 전용 토큰을 넣으면 실제 시트와 양방향 동기화. 오프라인 쓰기는 대기열에 쌓았다가 다시 보냄 |
| 입출금통장(8719) 알림 | 안드로이드 네이티브 브리지(`window.BluepocketNative`)와 수동 붙여넣기 모두 지원. 8719 알림만 처리, 화살표 방향으로 입금/출금 판별, 이름 매칭·미확인 입금·출금 자동 지출·중복 해시 차단. `이자`·`결제 당첨금`·`캐시백`·`리워드` 등은 `기타수입(M00)`으로 자동 분류(정기회비 대상 제외) |
| 영수증 OCR | 지출 화면에서 영수증 사진을 고르면 Gemini REST(`gemini-2.5-flash` → `gemini-2.0-flash` 차례)로 가게명·품목 요약·총액·결제일을 읽어 입력. 사진은 Apps Script를 통해 비공개 드라이브 폴더에 업로드 |
| 백업 | JSON 내보내기/가져오기, CSV ZIP, 원본 2시트 양식 XLSX 내보내기(기타수입 M00 열·수식 캐시값·원본 스타일). 가져오기는 확인 후 이 기기와 구글 시트에 복원 |
| 미전송 기록 | 설정에서 미전송 건수·목록(구분·일시·금액·실패 사유)을 보고 개별/전체 재시도. 실패한 영수증 업로드는 이미지와 연결 정보를 기기에 보관해 재시도 |
| 회원명단·회비 규칙 | 홈 옆 회원명단(가입일·기간 면제·납부 총액과 로그), 회비 탭의 정기회비 금액 변경(적용 시작월)·변경 로그·특별 행사 |
| 화면 기준 | 다크모드 기본, 글자 배율 100~130%, 360px 모바일부터 데스크톱까지 가로 넘침 없음 |

## 데이터·보안 원칙

- 공개 저장소에는 가상 데이터만 둡니다. 이름·금액·시트 ID·영수증 폴더 ID·웹 앱 주소·총무 토큰·Gemini API 키를 커밋하지 않습니다.
- 앱 설정 값은 브라우저 `localStorage`에만 저장합니다. 백업 JSON/CSV에도 비밀값을 넣지 않습니다.
- 실제 장부는 비공개 구글 시트, 영수증은 비공개 드라이브 폴더에 두고 Apps Script가 중계합니다. 공개 링크는 만들지 않습니다.
- Apps Script는 `token`(총무 전용) 또는 기존 Google ID 토큰(`idToken`)으로 인증합니다.

## 폴더

```
index.html                앱 셸
js/boot.js                총무 전용 / 기존 전체 메뉴 화면 선택
js/treasurer-app.js       총무 1인 전용 UI (대시보드·회원명단·회비·지출·설정·8719 알림·OCR)
js/bank-alert.js          8719 알림 파서·이름 매칭·중복 해시
js/receipt-ocr.js         Gemini 영수증 OCR 호출·응답 해석
js/treasurer-backup.js    JSON·CSV ZIP 백업
js/store.js               상태·계산·권한 가드·8719 반영
js/api.js / sync.js       Apps Script 연결 계층
js/app.js                 기존 v0.3 전체 메뉴 화면(로그인·멤버 승인·악보함·공지)
backend/Code.gs           Google Apps Script (토큰/OAuth 인증, 시트 CRUD, 영수증 업로드, 백업 복원)
backend/appsscript.json
docs/TREASURER-GUIDE.md   총무 1인 전용 설정·사용 안내
tools/                    자체 점검·QA·Android 내장 번들 빌드
```

## 실행·점검

```bash
python3 -m http.server 8000
# http://localhost:8000

# 총무 전용 자체 점검 (파서·스토어·백업·OCR mock)
LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/run-treasurer-selftest.py

# 총무 전용 UI QA (모바일/데스크톱 배율, 8719 알림, mock GAS, Gemini OCR, 백업)
LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/qa-treasurer.py

# Android WebView 내장용 단일 index.html 다시 만들기
python3 tools/build-android-assets.py --out ../bluepocket-android/app/src/main/assets/index.html

# 기존 v0.3 데이터 계층 회귀 점검
LD_LIBRARY_PATH=/workspace/.libs/usr/lib/x86_64-linux-gnu python3 tools/run-selftest.py
```

## 실제 연결 순서

자세한 내용은 `docs/TREASURER-GUIDE.md`를 봅니다. 한 번만 하면 되는 일은 Apps Script 배포, 앱 설정에 주소·토큰·Gemini 키 입력, Android APK 설치·알림 접근 허용입니다.
