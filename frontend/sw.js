// QUANT AI PORTFOLIO Service Worker (PWA Realtime Network-First Version)
const CACHE_NAME = 'quant-ai-pwa-v1.0.14_mobile_auto_update';

// 1. 설치 단계: 최초 설치는 자동 활성화, 기존 버전이 활성 중인 업데이트는 사용자 승인(SKIP_WAITING) 대기
self.addEventListener('install', (event) => {
    // 무조건 skipWaiting() 호출 제거 — 사용자 '새로고침 적용' 승인과 충돌 방지
});

// 1-1. 클라이언트(app.js)의 명시적 SKIP_WAITING 메시지 수신 시 즉시 활성화 전환
self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

// 2. 활성화 시 이전 구버전 캐시만 정리 (현재 CACHE_NAME 유지) 후 클라이언트 제어권 인계
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames
                    .filter((cacheName) => cacheName !== CACHE_NAME)
                    .map((cacheName) => {
                        console.log('[ServiceWorker] Deleting outdated cache:', cacheName);
                        return caches.delete(cacheName);
                    })
            );
        }).then(() => self.clients.claim())
    );
});

// 3. fetch 요청 시 API 요청(/api/)은 항상 네트워크 최신 응답(Network-First/Bypass), 정적 자원도 최신 우선
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // API 요청(주가, 수급, 환율, AI 분석, Forward Test 등)은 절대 캐시에서 읽지 않고 네트워크 직송
    if (url.pathname.startsWith('/api/')) {
        event.respondWith(fetch(event.request));
        return;
    }

    // 일반 정적 자원은 네트워크 응답 우선, 오프라인일 때만 캐시 사용
    event.respondWith(
        fetch(event.request).catch(() => {
            return caches.match(event.request);
        })
    );
});
