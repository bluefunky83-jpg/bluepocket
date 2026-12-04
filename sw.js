/* 블루포켓 서비스 워커 — 앱 셸 캐시. 새 버전은 CACHE 이름을 올리면 갱신된다. */
const CACHE = 'bluepocket-v0.3.0-c2';
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/store.js',
  './js/xlsx.js',
  './js/drive.js',
  './js/data.sample.js',
  './js/zip.js',
  './js/backup.js',
  './js/handover.js',
  './js/api.js',
  './js/sync.js',
  './js/push.js',
  './js/view-model.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './assets/sample-receipt.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // 외부(드라이브·API) 요청은 캐시하지 않는다.
  if (url.origin !== location.origin) return;

  if (req.mode === 'navigate' || url.pathname.endsWith('/index.html')) {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('./index.html', copy));
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 앱 파일은 네트워크 우선(배포 직후에도 새 버전이 바로 보이도록), 실패하면 캐시.
  // cache: 'reload' 로 브라우저 HTTP 캐시도 건너뛴다(GitHub Pages의 max-age 때문).
  const fresh = new Request(req.url, { cache: 'reload', credentials: 'same-origin', mode: 'same-origin' });
  event.respondWith(
    fetch(fresh).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
  );
});
