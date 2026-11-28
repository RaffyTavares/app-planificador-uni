/*
 * Actualizaciones de la app (service worker). Mismo esquema que las guías
 * (Guia-Estudio-Programacion) y gestion-rse:
 * - Hay versión nueva cuando cambia VERSION en sw.js. Se busca al abrir la app, al
 *   volver a ella, al recuperar conexión, cada 15 minutos y con «Buscar actualizaciones».
 * - La versión nueva se instala y se ACTIVA SOLA (skipWaiting en sw.js). Cuando toma
 *   el control:
 *     · app en segundo plano → se recarga sola;
 *     · app a la vista → barra «Hay una versión nueva» con «Actualizar»; si se ignora,
 *       se recarga en cuanto la app pase a segundo plano.
 */
import { $ } from './util.js';
import { icon } from './iconos.js';

const CADA = 15 * 60 * 1000;
const GRACIA_MS = 10000; // un cambio en los primeros segundos no avisa: la página ya llegó con la versión nueva
let reg = null;
let pendiente = false;
let recargando = false;

export async function iniciarActualizaciones() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    let habiaControlador = !!navigator.serviceWorker.controller;
    try {
        // updateViaCache: 'none' → el navegador nunca usa una copia vieja de sw.js
        reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    } catch { return; /* la app funciona igual sin service worker */ }

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!habiaControlador) { habiaControlador = true; return; } // primera instalación: nada que actualizar
        if (performance.now() < GRACIA_MS) return;
        if (document.visibilityState === 'hidden') recargar();
        else { pendiente = true; mostrarBarra(); }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && pendiente) recargar();
        if (document.visibilityState === 'visible') buscar();
    });

    // Una versión de antes de este cambio puede estar esperando el botón: se activa ya
    if (reg.waiting) reg.waiting.postMessage({ tipo: 'actualizar' });
    reg.addEventListener('updatefound', () => vigilar(reg.installing));

    window.addEventListener('online', buscar);
    setInterval(buscar, CADA);
    buscar();
}

function recargar() {
    if (recargando) return;
    recargando = true;
    location.reload();
}

/** Si una versión nueva se queda esperando (no debería: sw.js hace skipWaiting), se la activa. */
function vigilar(w) {
    if (!w) return;
    w.addEventListener('statechange', () => { if (w.state === 'installed' && reg.waiting === w) w.postMessage({ tipo: 'actualizar' }); });
}

function buscar() {
    if (reg && navigator.onLine) reg.update().catch(() => {});
}

/** Botón de Ajustes: busca ya y responde 'nueva' | 'descargando' | 'al-dia' | 'sin-soporte'. */
export async function buscarAhora() {
    if (!reg) return 'sin-soporte';
    try { await reg.update(); } catch { /* sin conexión */ }
    if (reg.installing) {
        await new Promise(r => {
            const w = reg.installing;
            const fin = () => { if (w.state !== 'installing') r(); };
            w.addEventListener('statechange', fin);
            setTimeout(r, 15000);
        });
    }
    if (reg.waiting) { reg.waiting.postMessage({ tipo: 'actualizar' }); return 'nueva'; }
    if (pendiente) return 'nueva';
    return reg.installing ? 'descargando' : 'al-dia';
}

/** Versión en uso (nombre de la caché de la interfaz). */
export async function versionActual() {
    try {
        const ks = await caches.keys();
        return ks.find(k => /^edugestor-/.test(k) && !['edugestor-api', 'edugestor-generacion-2'].includes(k)) || '—';
    } catch { return '—'; }
}

function mostrarBarra() {
    if ($('#actualizacion')) return;
    const barra = document.createElement('div');
    barra.id = 'actualizacion';
    barra.className = 'update-bar';
    barra.setAttribute('role', 'status');
    barra.innerHTML = `
        <span class="update-ic">${icon('sparkles')}</span>
        <div class="update-text"><strong>Hay una versión nueva</strong><small>Se aplicará sola al salir de la app, o ahora con «Actualizar».</small></div>
        <button class="btn btn-primary btn-sm" type="button" data-actualizar>Actualizar</button>
        <button class="icon-btn sm" type="button" data-despues aria-label="Más tarde">${icon('x')}</button>`;
    document.body.appendChild(barra);
    requestAnimationFrame(() => barra.classList.add('is-visible'));

    $('[data-actualizar]', barra).addEventListener('click', (e) => {
        e.currentTarget.classList.add('is-loading');
        e.currentTarget.disabled = true;
        recargar();
    });
    // «Más tarde»: se oculta; sigue pendiente y se recarga al pasar a segundo plano
    $('[data-despues]', barra).addEventListener('click', () => {
        barra.classList.remove('is-visible');
        setTimeout(() => barra.remove(), 250);
    });
}
