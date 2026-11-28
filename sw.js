/*
 * Service worker de EduGestor Pro.
 * - Guarda la interfaz de cada versión en su propia caché (abre sin conexión y nunca
 *   mezcla archivos de dos versiones).
 * - Versión nueva: se instala y se activa sola (skipWaiting). La página en segundo plano
 *   se recarga sola; la que está a la vista muestra «Hay una versión nueva» (js/actualizacion.js).
 *
 *   ►► PARA PUBLICAR UNA VERSIÓN NUEVA: cambia VERSION (p. ej. v7 → v8) y sube sw.js
 *      junto con los archivos modificados. Sin ese cambio nadie recibe la actualización.
 * - API: red primero; si no hay conexión, la última respuesta GET guardada
 *   (la app queda en modo solo lectura).
 * - Push: el aviso llega vacío; pide los textos con la huella de este dispositivo y los muestra.
 */
const VERSION = 'edugestor-v21';
const SHELL = [
    './', 'index.html', 'styles.css', 'manifest.webmanifest', 'logo.jpeg', 'icons/icon-192.png', 'icons/apple-touch-icon.png', 'icons/icon-512.png',
    'js/main.js', 'js/util.js', 'js/iconos.js', 'js/api.js', 'js/estado.js', 'js/ui.js', 'js/acciones.js', 'js/datos.js',
    'js/componentes.js', 'js/formularios.js', 'js/rutas.js', 'js/acceso.js', 'js/paleta.js', 'js/pomodoro.js', 'js/push.js', 'js/datos-ejemplo.js', 'js/markdown.js',
    'js/vistas/inicio.js', 'js/vistas/calendario.js', 'js/vistas/horario.js', 'js/vistas/tareas.js', 'js/vistas/materias.js',
    'js/vistas/calificaciones.js', 'js/vistas/notas.js', 'js/vistas/enfoque.js', 'js/vistas/repaso.js', 'js/vistas/asistente.js',
    'js/vistas/grupos.js', 'js/vistas/historial.js', 'js/vistas/ajustes.js', 'js/actualizacion.js',
];

const API_CACHE = 'edugestor-api';
// Marca de las versiones que saben mostrar el botón «Actualizar»
const MARCA = 'edugestor-generacion-2';

self.addEventListener('install', (e) => {
    e.waitUntil((async () => {
        const c = await caches.open(VERSION);
        // cache: 'reload' → descarga del servidor, nunca de la caché HTTP del navegador.
        // Uno a uno: si falta un archivo, la versión se instala igual (ese archivo irá a la red).
        await Promise.all(SHELL.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
        // La versión nueva se activa sola, sin esperar a ningún botón (como gestion-rse y
        // las guías): así ningún dispositivo se queda con un service worker viejo que
        // reciba los avisos a medias. La página decide cuándo recargar (js/actualizacion.js).
        self.skipWaiting();
    })());
});

self.addEventListener('message', (e) => {
    if (e.data?.tipo === 'actualizar') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
    e.waitUntil(caches.keys()
        .then(ks => Promise.all(ks.filter(k => ![VERSION, API_CACHE, MARCA].includes(k)).map(k => caches.delete(k))))
        .then(() => caches.open(MARCA))
        .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
    const req = e.request;
    const url = new URL(req.url);
    if (url.origin !== location.origin) return;

    if (url.pathname.includes('/api/')) {
        // Solo se guardan en caché las lecturas de estado y sesión (no archivos ni escrituras)
        if (req.method !== 'GET' || /\/archivos\/|\/publicaciones\//.test(url.pathname)) return;
        e.respondWith(
            fetch(req).then(r => {
                if (r.ok) { const copia = r.clone(); caches.open(API_CACHE).then(c => c.put(req, copia)); }
                return r;
            }).catch(() => caches.match(req).then(r => r || new Response(JSON.stringify({ error: 'Sin conexión.' }), { status: 503, headers: { 'Content-Type': 'application/json' } })))
        );
        return;
    }

    if (req.method !== 'GET') return;

    // Abrir la app: siempre el index.html de esta versión (otras páginas, como install.php, van a la red)
    if (req.mode === 'navigate') {
        if (!/\/(index\.html)?$/.test(url.pathname)) return;
        e.respondWith(caches.open(VERSION).then(c => c.match('index.html')).then(r => r || fetch(req)));
        return;
    }

    // Interfaz: la copia de esta versión; lo que no esté en ella (fotos, etc.), de la red
    e.respondWith(
        caches.open(VERSION).then(c => c.match(req, { ignoreSearch: true })).then(enCache => enCache || fetch(req).catch(() => Response.error()))
    );
});

/* ---------- Notificaciones push ---------- */
// En el PC la notificación se queda en pantalla hasta cerrarla (si no, Windows la
// esconde en el centro de notificaciones a los pocos segundos).
const ESCRITORIO = !/Android|iPhone|iPad|iPod|Mobile/i.test(self.navigator.userAgent);

/** Número sobre el ícono de la app instalada (barra de tareas, dock, pantalla de inicio). */
async function ponerInsignia(n) {
    try {
        if (!self.navigator.setAppBadge) return;
        n > 0 ? await self.navigator.setAppBadge(n) : await self.navigator.clearAppBadge();
    } catch { /* sin soporte */ }
}

function mostrar(titulo, opciones, sonar = true) {
    const base = self.registration.scope;
    return self.registration.showNotification(titulo, {
        icon: base + 'icons/icon-192.png',
        badge: base + 'icons/badge-96.png',
        vibrate: [80, 40, 80],
        renotify: sonar,
        silent: !sonar,
        requireInteraction: ESCRITORIO,
        timestamp: Date.now(),
        ...opciones,
    });
}

/** Huella de la suscripción de ESTE dispositivo (SHA-256 del endpoint, en hex). */
async function huellaPropia() {
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return null;
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint)));
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Pide al servidor los avisos nuevos de este dispositivo (no depende de la sesión). */
async function avisosNuevos() {
    const api = (ruta) => new URL('api/index.php/' + ruta, self.registration.scope).href;
    try {
        const h = await huellaPropia();
        if (h) {
            const r = await fetch(api('notificaciones/dispositivo?h=' + h), { cache: 'no-store', credentials: 'omit' });
            if (r.ok) return await r.json();
        }
    } catch { /* sin conexión: se intenta con la sesión */ }
    try {
        const r = await fetch(api('notificaciones'), { cache: 'no-store', credentials: 'include' });
        if (r.ok) return await r.json();
    } catch { /* sin conexión */ }
    return null;
}

// El servidor manda el aviso vacío (como el chat de gestion-rse): aquí se piden
// los textos y se muestra una notificación por aviso, con el número sobre el ícono.
self.addEventListener('push', (e) => {
    e.waitUntil((async () => {
        let datos = null;
        try { datos = e.data?.json() || null; } catch { /* aviso vacío: lo normal */ }
        if (!datos?.notificaciones?.length) datos = await avisosNuevos();

        if (!datos) {
            // Sin conexión con el servidor: al menos que se note que hay algo
            await ponerInsignia(1);
            return mostrar('EduGestor Pro', { body: 'Tienes novedades en tu planificador.', tag: 'edugestor', data: { url: '#/inicio' } });
        }
        const lista = datos.notificaciones || [];
        await ponerInsignia(datos.total ?? lista.length);
        if (!lista.length) return; // ya mostradas en este dispositivo
        // Solo suena la primera; las demás aparecen en silencio
        await Promise.all(lista.map((n, i) => mostrar(n.titulo, { body: n.cuerpo, tag: `n-${n.id}`, data: { url: n.url || '#/inicio' } }, i === 0)));
    })());
});

// La página pide una notificación de prueba local (sin pasar por el servidor)
self.addEventListener('message', (e) => {
    if (e.data?.tipo !== 'prueba-local') return;
    e.waitUntil(Promise.all([
        ponerInsignia(1),
        mostrar('Prueba en este dispositivo', { body: 'Si ves esto, Windows y el navegador permiten los avisos de EduGestor.', tag: 'prueba-local', data: { url: '#/ajustes' } }),
    ]));
});

self.addEventListener('notificationclick', (e) => {
    e.notification.close();
    const destino = new URL(e.notification.data?.url || '#/inicio', self.registration.scope).href;
    e.waitUntil((async () => {
        const ventanas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const abierta = ventanas.find(w => w.url.startsWith(self.registration.scope));
        if (abierta) { await abierta.focus(); abierta.postMessage({ tipo: 'navegar', url: destino }); }
        else await self.clients.openWindow(destino);
    })());
});
