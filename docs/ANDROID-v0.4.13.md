# 안드로이드 래퍼 v0.4.13 변경 안내 (참고용)

웹 화면(v0.4.13)은 GitHub Pages로 먼저 반영된다. 아래 두 가지는 안드로이드 APK를 다시 빌드해야 동작한다.
참고 소스는 `work/bluepocket-8719/bluepocket-android` (작업 공간) 또는 드라이브 `토리 > 블루포켓`의 `bluepocket-android-v0.4.13-ref.zip`.

## 1. 체크카드·통장 알림 리스너 필터 완화 (`BankNotificationListenerService.java`)

기존에는 `입출금통장(8719)` 문자열을 하드코딩해 걸렀다. 설정에서 번호를 바꿔도 APK 재빌드 없이 동작하도록,
번호를 하드코딩하지 않고 **형태**로 넓게 전달하고 최종 판별은 웹 파서에 맡긴다.

- `입출금통장\s*\(\s*\d{4}\s*\)` → 전달
- `(?:체크|신용|직불|선불)?카드\s*\(\s*\d{4}\s*\)` 이면서 `결제` 또는 `승인`이 있는 알림 → 전달
- `(광고)`, `[광고]`, `신용정보 변동`, `결제 리워드`, `리워드가 생겼`, `캐시백을 확인해` 가 있으면 제외
- `EXTRA_TEXT`/`EXTRA_BIG_TEXT` 중복 줄은 한 번만 남긴다.

웹 파서가 설정값(`계좌 식별번호`, `체크카드 번호 뒤 4자리 목록`)으로 다시 걸러 내므로, 등록하지 않은 카드나
다른 통장 알림은 장부에 반영되지 않는다.

## 2. 영수증 `사진촬영` = 카메라 바로 열기 + 갤러리 저장 없음 (`MainActivity.java`)

- `WebChromeClient.onShowFileChooser`에서 `params.isCaptureEnabled()`이면 `MediaStore.ACTION_IMAGE_CAPTURE`를 실행한다.
- 촬영본 저장 위치는 앱 전용 `getCacheDir()/capture/receipt_<시각>.jpg` 뿐이다(`MediaStore`/`Pictures`/`DCIM` 미사용 → 갤러리에 남지 않음).
- `EXTRA_OUTPUT`에는 새 `CaptureFileProvider`의 `content://<applicationId>.captureprovider/<파일명>` URI를 넘기고,
  해결된 카메라 앱 패키지에만 `FLAG_GRANT_WRITE_URI_PERMISSION | FLAG_GRANT_READ_URI_PERMISSION`을 임시 허용한다.
- `onActivityResult(REQ_CAPTURE_IMAGE)`에서 `Uri[]{ captureUri }`를 WebView `ValueCallback`에 넘긴다.
- 정리 시점: 새 촬영 시작 직전(`clearDir`), 웹이 사진을 읽어 들인 직후 `Bridge.clearCaptureCache()` 호출,
  결과 후 2분 뒤 예약 삭제, `onDestroy()`.
- `AndroidManifest.xml`에 프로바이더 등록:
  ```xml
  <provider
      android:name=".CaptureFileProvider"
      android:authorities="${applicationId}.captureprovider"
      android:exported="false"
      android:grantUriPermissions="true" />
  ```
- 외부 라이브러리(androidx FileProvider) 없이 `CaptureFileProvider.java`(ContentProvider)로 구현했다.
- HTML의 `촬영` input은 기존처럼 `accept="image/*" capture="environment"`, `갤러리` input은 `capture` 없음.

## 3. 웹에서 네이티브로 부르는 새 브리지 메서드

- `BluepocketNative.clearCaptureCache()` — 영수증 이미지를 메모리로 읽은 직후 호출(임시 촬영본 즉시 삭제).
  이 메서드가 없는 구버전 APK에서는 웹이 조용히 건너뛴다.
