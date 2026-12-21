/**
 * v0.4.0 부트: 총무 1인 전용 화면과 기존 전체 메뉴(로그인) 화면 중 하나만 불러온다.
 *  - 기본(설정 treasurerOnly !== false): 총무 전용 대시보드
 *  - 설정에서 전체 메뉴를 켜거나 주소에 ?legacy=1: 기존 v0.3 화면
 *  - 주소에 ?treasurer=1: 설정과 상관없이 총무 전용 화면으로 돌아오기
 */
import { createStore } from './store.js';

const params = new URLSearchParams(location.search);
let treasurerOnly = true;
try { treasurerOnly = createStore().settings.get().treasurerOnly !== false; } catch (e) {}

const forceLegacy = params.get('legacy') === '1';
const forceTreasurer = params.get('treasurer') === '1';

if (forceTreasurer || (!forceLegacy && treasurerOnly)) {
  import('./treasurer-app.js');
} else {
  import('./app.js');
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
