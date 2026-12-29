// ============================================================
// Service Worker（靜態資源快取；資料來源為內建示範資料或 Cloudflare Workers API）
// ============================================================

const CACHE_NAME = 'timetable-demo-v5.90.5';

const PRECACHE = [
    './',
    './index.html',
    './manifest.json',
    './data/demo-data.js',
    './styles/main.css',
    './styles/icons.css',
    './styles/themes/dark.css',
    './styles/themes/light.css',
    './styles/components/cards.css',
    './styles/components/buttons.css',
    './styles/components/animations.css',
    './styles/pages/menu.css',
    './styles/pages/schedule.css',
    './styles/pages/realtime.css',
    './styles/pages/settings.css',
    './scripts/utils/storage.js',
    './scripts/utils/icons.js',
    './scripts/utils/dropdown.js',
    './scripts/utils/db.js',
    './scripts/config/app-config.js',
    './scripts/utils/api.js',
    './scripts/modules/theme/theme.js',
    './scripts/modules/theme/theme.css',
    './scripts/modules/weekly/weekly.js',
    './scripts/modules/weekly/weekly.css',
    './scripts/modules/holidays/holidays.js',
    './scripts/modules/holidays/holidays.css',
    './scripts/modules/animations/animations.js',
    './scripts/modules/expand/expand.js',
    './scripts/modules/expand/expand.css',
    './scripts/modules/calendar/calendar.js',
    './scripts/modules/calendar/calendar.css',
    './scripts/modules/weather/weather.js',
    './scripts/modules/weather/weather.css',
    './scripts/modules/search/search.css',
    './scripts/modules/profile/profile-content.js',
    './scripts/modules/profile/profile.js',
    './scripts/modules/profile/profile.css',
    './scripts/modules/auth/auth-mock.js',
    './scripts/modules/auth/auth.css',
    './scripts/modules/admin/admin.js',
    './scripts/modules/admin/admin.css',
    './scripts/modules/userclass/userclass.js',
    './scripts/modules/userclass/userclass.css',
    './scripts/modules/guestclass/guestclass.js',
    './scripts/modules/guestclass/guestclass.css',
    './scripts/modules/feedback/feedback.js',
    './scripts/modules/feedback/feedback.css',
    './scripts/modules/liquidglass/liquidglass.js',
    './scripts/modules/liquidglass/liquidglass.css',
    './scripts/main.js',
    './assets/images/book-logo.svg',
    './assets/images/ai/codex-transparent.webp',
    './assets/icons/book-logo-16.png',
    './assets/icons/book-logo-32.png',
    './assets/icons/book-logo-48.png',
    './assets/icons/book-logo-180.png',
    './assets/icons/book-logo-192.png',
    './assets/icons/book-logo-512.png',
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(PRECACHE))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== location.origin) return;

    if (request.mode === 'navigate') {
        event.respondWith(
            fetch(request)
                .then(response => {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
                    return response;
                })
                .catch(() => caches.match('./index.html', { ignoreSearch: true }))
        );
        return;
    }

    event.respondWith(
        caches.match(request, { ignoreSearch: true }).then(cached => cached || fetch(request).then(response => {
            if (response && response.ok) {
                const copy = response.clone();
                caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
            }
            return response;
        }))
    );
});
