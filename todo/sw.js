// Outline Todo は /outline-todo/ に移転した。
// 古い場所に残っている Service Worker を片付けるためだけのファイル。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await caches.delete('outline-todo-v1');
    await caches.delete('outline-todo-v2');
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((c) => c.navigate('/outline-todo/'));
  })());
});
