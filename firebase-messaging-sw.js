/* 블루포켓 FCM 서비스 워커 (앱이 닫힌 상태의 공지 푸시).
   Firebase 웹 설정은 비밀값이 아니다(공개 구성). 등록 시 페이지가 쿼리로 넘겨 준다. */
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');

let config = null;
try {
  const raw = new URL(location.href).searchParams.get('config');
  if (raw) config = JSON.parse(atob(raw));
} catch (e) { config = null; }

if (config && config.apiKey) {
  firebase.initializeApp(config);
  const messaging = firebase.messaging();
  messaging.onBackgroundMessage((payload) => {
    const n = payload.notification || {};
    const data = payload.data || {};
    self.registration.showNotification(n.title || '블루포켓 새 공지', {
      body: n.body || '새 공지가 올라왔습니다.',
      tag: data.noticeId || 'bluepocket-notice',
      data: { noticeId: data.noticeId || '' },
      icon: './icons/icon-192.png',
    });
  });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const noticeId = event.notification.data && event.notification.data.noticeId;
  const url = new URL('./index.html', self.registration.scope);
  url.searchParams.set('tab', 'notices');
  if (noticeId) url.searchParams.set('notice', noticeId);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { c.navigate(url.toString()); return c.focus(); }
      }
      return self.clients.openWindow(url.toString());
    })
  );
});
