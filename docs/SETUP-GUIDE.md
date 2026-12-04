# 디렉터 1회성 설정 가이드 (2차 · 실제 연결)

이 문서는 **아직 실행하지 않은** 실제 연결 설정 절차입니다. 계정·권한·배포는 디렉터가 직접 확인하고 승인한 뒤에만 진행합니다.
검수 빌드는 이 설정이 없어도 가상 데이터로 모두 동작합니다.

준비물(모두 무료 한도):
- 디렉터의 Google 계정 1개(고정 인프라: Apps Script 실행·시트/드라이브 소유)
- Google Cloud 프로젝트 1개(OAuth Client ID)
- Firebase 프로젝트 1개(Spark 무료, FCM)
- 밴드 멤버 각자의 Google 계정(앱 로그인용)

---

## 1. 장부 스프레드시트 만들기

1. 디렉터 계정으로 Google Sheets에서 빈 스프레드시트를 만듭니다. 이름 예: `블루포켓 장부 (검수)`.
2. 이 시트는 **장부 원본**입니다. 링크 공유는 하지 않습니다(비공개).
3. 주소에서 스프레드시트 ID를 복사해 둡니다: `/spreadsheets/d/`**`<ID>`**`/edit`.

## 2. 영수증 폴더 만들기

1. Google Drive에서 폴더를 만듭니다. 이름 예: `블루포켓 영수증`.
2. 공유는 하지 않습니다. 폴더 주소의 `/folders/`**`<ID>`**를 복사해 둡니다.
3. 악보함은 **기존 검수용 가상 폴더**(`1yWdSBtbzhBEOx7MIdiwNtbceC_wYL2Ry`)를 그대로 둡니다. 실제 밴드 악보 폴더는 연결하지 않습니다.

## 3. Apps Script 프로젝트 만들기

1. https://script.google.com → 새 프로젝트.
2. `backend/Code.gs` 전체를 `Code.gs`에 붙여 넣습니다.
3. `backend/appsscript.json` 내용을 프로젝트 설정의 **"앱스 스크립트 매니페스트 표시"**를 켠 뒤 `appsscript.json`에 붙여 넣습니다.
   - 실행 계정: **나(디렉터)**
   - 액세스: **모든 사용자(익명 포함)** — 앱이 ID 토큰을 직접 검증하므로 익명 액세스가 필요합니다.
4. 프로젝트 설정 > **스크립트 속성**에 아래를 넣습니다.

| 키 | 값 | 비고 |
| --- | --- | --- |
| `CLIENT_ID` | 4단계에서 만든 OAuth Client ID | 필수 |
| `ALLOWED_ORIGIN` | `https://bluefunky83-jpg.github.io` | 배포 도메인 |
| `GAS_ACCOUNT_EMAIL` | 이 스크립트를 실행하는 디렉터 계정 이메일 | 인수인계 시 새 시트/폴더를 이 계정에 편집자로 공유 |
| `FCM_PROJECT_ID` | 6단계 Firebase 프로젝트 ID | 푸시 사용 시 |
| `FCM_SA_JSON` | 6단계 Service Account JSON **전체 문자열** | 푸시 사용 시. 저장소·화면·로그에 절대 넣지 않음 |
| `MUSIC_FOLDER_ID` | 검수용 가상 악보 폴더 ID(선택) | 실제 밴드 폴더 넣지 않음 |

5. `setup()`을 한 번 실행합니다. 권한 승인 창이 뜨면 허용합니다.
   - 시트 11개(멤버·모임·입금·지출·지출항목·공지·거절이력·설정·감사로그·기기·인수인계)가 만들어집니다.
   - 실행 계정이 첫 총무(멤버 M01)로 등록됩니다.
6. **배포 > 새 배포 > 웹 앱**
   - 설명: `bluepocket 2차 검수`
   - 다음 사용자로 실행: **나**
   - 액세스 권한: **모든 사용자**
   - 배포 후 `/exec` 주소를 복사합니다. (테스트용 `/dev` 아님)

## 4. Google Cloud OAuth Client ID

1. https://console.cloud.google.com → 새 프로젝트(또는 기존 프로젝트).
2. **API 및 서비스 > OAuth 동의 화면**
   - User type: **외부**
   - 앱 이름: `블루포켓`, 지원 이메일: 디렉터 이메일
   - 범위: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/drive.file`
   - 테스트 사용자: 검수 중에는 디렉터·멤버 계정을 추가
   - **게시 상태: 프로덕션**으로 전환(테스트 모드는 100명 제한·7일 리프레시 토큰 제한이 있음)
3. **API 및 서비스 > 사용자 인증 정보 > 사용자 인증 정보 만들기 > OAuth 클라이언트 ID**
   - 유형: **웹 애플리케이션**
   - 승인된 JavaScript 원본: `https://bluefunky83-jpg.github.io`
   - 승인된 리디렉션 URI: 필요 없음(GIS ID 토큰/토큰 모델)
   - 생성 후 **클라이언트 ID**를 복사 → 3단계 `CLIENT_ID`에 넣습니다.
4. 범위 최소화 원칙:
   - 로그인: `openid email profile` (ID 토큰)
   - 인수인계 때만: `drive.file` — 앱이 만든 파일만 접근합니다. 새 총무 브라우저가 자기 드라이브에 새 Sheet/폴더를 만들고, GAS 계정에 편집자로 공유합니다.
   - 넓은 `drive`/`spreadsheets` 범위는 쓰지 않습니다(프로덕션에서 미검증 앱 경고가 뜨고 과도한 권한).

> 참고: `drive.file`은 **비민감 범위**라 프로덕션에서도 미검증 앱 경고가 나오지 않습니다. ID 토큰 수명은 약 1시간이며, 앱은 만료 시 재로그인을 요구합니다(무음 갱신을 가정하지 않음).

## 5. 시트 ID 연결

3단계 `setup()`이 활성 시트를 자기 자신으로 기록합니다. 다른 시트를 쓰려면 `설정` 시트에 아래 키를 넣습니다.

| 키 | 값 |
| --- | --- |
| `ACTIVE_SHEET_ID` | 1단계 스프레드시트 ID |
| `ACTIVE_RECEIPT_FOLDER_ID` | 2단계 영수증 폴더 ID |
| `ACTIVE_OWNER_EMAIL` | 현재 총무 이메일 |
| `YEAR` | `2026` |

## 6. Firebase (FCM, 앱 종료 상태 공지 푸시)

1. https://console.firebase.google.com → **프로젝트 추가** → 이름 예: `bluepocket-band`.
2. **Spark(무료)** 플랜으로 시작합니다. 카드 등록이 필요 없습니다.
3. 프로젝트 설정 > **일반** > 내 앱 > **웹 앱 추가**.
   - Firebase SDK 설정 값(apiKey, authDomain, projectId, messagingSenderId, appId)을 복사합니다.
   - 이 값은 **공개 구성**입니다(비밀값 아님). 저장소에 넣어도 되지만, 이 빌드는 `index.html`의 `BLUEPOCKET_CONFIG` 또는 앱 관리 > 서버 연결 설정에 넣습니다.
4. **Cloud Messaging** 탭 > **웹 푸시 인증서**에서 **VAPID 키 쌍**을 생성하고 **공개 키**를 복사합니다.
5. **프로젝트 설정 > 서비스 계정 > 새 비공개 키 생성(JSON)** → 다운로드한 JSON **전체**를 3단계 `FCM_SA_JSON`에 넣습니다.
   - 이 JSON은 서버 전용입니다. 저장소·클라이언트·로그·백업에 넣지 않습니다.
6. 앱 관리 > 서버 연결 설정에 Firebase 값과 VAPID 공개 키를 넣으면 공지 탭에 "알림 받기"가 나타납니다.

### 플랫폼 제한(정확히)
- Android Chrome: 홈 화면 추가 없이도 동작.
- iOS Safari: **iOS 16.4 이상 + 홈 화면에 추가한 PWA**에서만 Web Push 동작. 일반 탭에서는 불가.
- 알림 권한을 거부하면 앱 안 배너만 동작합니다.
- FCM Spark는 무료이지만 **무제한 보장은 아닙니다**(할당량·정책은 Google 문서 기준). 대량 발송은 하지 않습니다.

## 7. 앱 설정 주입

`index.html`의 아래 줄을 배포 값으로 바꾸거나, 앱 관리 > 서버 연결 설정에서 입력합니다(이 기기 저장).

```js
window.BLUEPOCKET_CONFIG = {
  appsScriptUrl: 'https://script.google.com/macros/s/..../exec',
  clientId: '....apps.googleusercontent.com',
  gasAccountEmail: 'director@example.com',
  firebase: { apiKey: '...', authDomain: '....firebaseapp.com', projectId: '...', appId: '...', messagingSenderId: '...' },
  vapidKey: '...'
};
```

값이 비어 있으면 **검수 모드**(가상 데이터·역할 미리보기)로 동작합니다. 값이 채워지면 **연결 모드**가 되고 `?role=` 미리보기는 무시됩니다.

## 8. 확인 순서 (승인 후)

1. 앱을 열면 Google 로그인 버튼이 보이는지.
2. 로그인 후 총무는 전체 화면, 일반 멤버는 개인 화면, 대기/차단은 각각의 안내 화면이 나오는지.
3. 입금 1건을 추가해 시트 `입금` 행이 늘고, 새로고침 후에도 남는지.
4. 영수증 1장을 첨부해 비공개 폴더에 JPEG가 생기고 공개 링크가 없는지.
5. 공지를 쓰면 다른 멤버 기기(앱 종료 상태)에 알림이 오고, 누르면 공지 탭이 열리는지.
6. 인수인계를 검수용 멤버 2명으로 두 번(A→B→C) 실행하고, 전임자 기기에서 쓰기가 거부되는지.

## 9. 무료 한도·제약(요약)

| 항목 | 무료 한도/제약 |
| --- | --- |
| Apps Script | 실행 6분/회, UrlFetch 20,000회/일, 동시 실행 30 |
| Google Sheets | 1,000만 셀/파일, 버전 200개 |
| Drive | 15GB(계정 공유) |
| Firebase FCM | Spark 무료, 별도 보장 없음(정책 기준) |
| GIS 로그인 | 프로덕션 전환 시 누구나 로그인 가능. 테스트 모드는 100명·7일 제한 |
| iOS Web Push | iOS 16.4+, 홈 화면 PWA만 |

## 10. 절대 하지 않는 것

- 실제 회비 장부(`2026 청바지밴드 회비내역02_v2.xlsx`) 임포트
- 실제 밴드 악보 폴더(`1KpLorvLLL8Fot901JD7uTEuhFxxCmebB`) 연결
- 비밀값(서비스 계정 JSON, 클라이언트 시크릿)을 저장소·화면·로그·백업에 넣기
- 검증 없이 기존 시트/폴더 덮어쓰기
- 디렉터 승인 없는 운영 배포
