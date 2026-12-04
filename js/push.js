/**
 * 앱이 닫힌 상태의 공지 푸시 (Firebase Cloud Messaging, Spark 무료).
 *
 *  - 서버(Code.gs)만 발신 자격증명(Service Account)을 갖는다. 클라이언트에는 공개 VAPID 키만 둔다.
 *  - 설정이 없으면(demo) 아무 것도 등록하지 않고, 화면에는 이유를 보여 준다.
 *  - iOS는 홈 화면에 추가한 PWA(iOS 16.4+)에서만 동작한다.
 *  - 알림을 누르면 공지 탭으로 이동한다.
 */
import { bootConfig, firebaseConfigured, pushSupport } from './api.js';

let messaging = null;

export function pushState() {
  const cfg = bootConfig();
  const support = pushSupport();
  const configured = firebaseConfigured(cfg);
  const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  return {
    configured,
    supported: support.supported,
    reason: support.reason || (configured ? '' : 'Firebase 설정이 없어 검수 모드입니다'),
    permission: perm,
  };
}

async function loadFirebase(cfg) {
  const base = 'https://www.gstatic.com/firebasejs/10.12.2';
  const appMod = await import(`${base}/firebase-app.js`);
  const msgMod = await import(`${base}/firebase-messaging.js`);
  const app = appMod.getApps().length ? appMod.getApps()[0] : appMod.initializeApp(cfg.firebase);
  return { app, msgMod };
}

/**
 * 알림 권한을 요청하고 기기 토큰을 서버에 등록한다.
 * @param {object} api ApiClient (연결 모드)
 * @returns {Promise<{ok:boolean, token?:string, reason?:string}>}
 */
export async function enablePush(api) {
  const cfg = bootConfig();
  if (!firebaseConfigured(cfg)) return { ok: false, reason: 'Firebase 설정이 없어 검수 모드에서는 푸시를 켤 수 없습니다' };
  const support = pushSupport();
  if (!support.supported) return { ok: false, reason: support.reason };
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return { ok: false, reason: '알림이 허용되지 않았습니다' };
  try {
    const reg = await navigator.serviceWorker.register('firebase-messaging-sw.js?config=' + encodeURIComponent(btoa(JSON.stringify(cfg.firebase))), { scope: './' });
    await navigator.serviceWorker.ready;
    const { app, msgMod } = await loadFirebase(cfg);
    messaging = msgMod.getMessaging(app);
    const token = await msgMod.getToken(messaging, { vapidKey: cfg.vapidKey, serviceWorkerRegistration: reg });
    if (!token) return { ok: false, reason: '기기 토큰을 받지 못했습니다' };
    await api.post('devices.register', { token, platform: navigator.platform || 'web', ua: navigator.userAgent.slice(0, 180) });
    msgMod.onMessage(messaging, (payload) => {
      const n = payload.notification || {};
      const noticeId = payload.data?.noticeId || '';
      if (n.title) {
        const note = new Notification(n.title, { body: n.body || '', tag: noticeId || 'bluepocket-notice', data: { noticeId } });
        note.onclick = () => { window.focus(); location.search = `?tab=notices${noticeId ? '&notice=' + encodeURIComponent(noticeId) : ''}`; };
      }
    });
    return { ok: true, token };
  } catch (e) {
    return { ok: false, reason: e.message || '푸시 등록에 실패했습니다' };
  }
}

export async function disablePush(api) {
  if (!messaging) return { ok: true };
  try {
    const base = 'https://www.gstatic.com/firebasejs/10.12.2';
    const msgMod = await import(`${base}/firebase-messaging.js`);
    const token = await msgMod.getToken(messaging, { vapidKey: bootConfig().vapidKey }).catch(() => '');
    if (token) await api.post('devices.unregister', { token });
    await msgMod.deleteToken(messaging);
    messaging = null;
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
