/* Suscripción a notificaciones push (Web Push + service worker). */
import { api } from './api.js';
import { app } from './estado.js';
import { toast } from './ui.js';

const soportado = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Navegador y si la app está instalada: sirve para dar las instrucciones exactas. */
export function entorno() {
    const ua = navigator.userAgent;
    const navegador = /Edg\//.test(ua) ? 'edge' : /Firefox\//.test(ua) ? 'firefox' : /OPR\//.test(ua) ? 'opera'
        : /Chrome\//.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'otro';
    const instalada = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    const movil = /Android|iPhone|iPad|iPod/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua));
    return { navegador, instalada, movil };
}

/** Nombre legible del dispositivo, p. ej. «Chrome · Windows · app instalada». */
function nombreDispositivo() {
    const ua = navigator.userAgent;
    const { navegador, instalada } = entorno();
    const so = /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android' : 'Tableta Android') : /iPad/.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua)) ? 'iPad'
        : /iPhone|iPod/.test(ua) ? 'iPhone' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'Otro';
    const nav = { edge: 'Edge', firefox: 'Firefox', opera: 'Opera', chrome: 'Chrome', safari: 'Safari' }[navegador] || 'Navegador';
    return `${nav} · ${so}${instalada ? ' · app instalada' : ''}`.slice(0, 80);
}

async function huellaDe(endpoint) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/** ¿La suscripción se creó con la clave VAPID actual del servidor? */
function mismaClave(sub) {
    const actual = sub.options?.applicationServerKey;
    if (!actual) return true; // el navegador no la expone: se da por buena
    const a = new Uint8Array(actual), b = claveAUint8(app.pushKey);
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

const esperar = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Registro del service worker con su versión ya ACTIVADA. Justo después de pulsar
 * «Actualizar», `ready` devuelve una versión que aún se está activando y Chrome
 * rechaza la suscripción («no active Service Worker»): aquí se espera a que termine.
 */
async function registroActivo() {
    let reg = await navigator.serviceWorker.getRegistration();
    if (!reg) reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    reg = await Promise.race([navigator.serviceWorker.ready, esperar(15000).then(() => reg)]);
    const sw = reg.active || reg.waiting || reg.installing;
    if (!sw) throw new Error('La app aún no terminó de instalarse en este navegador. Recarga la página y vuelve a intentarlo.');
    if (sw.state !== 'activated') {
        await new Promise((listo) => {
            const fin = setTimeout(listo, 10000);
            sw.addEventListener('statechange', () => { if (sw.state === 'activated' || sw.state === 'redundant') { clearTimeout(fin); listo(); } });
        });
    }
    return (await navigator.serviceWorker.getRegistration()) || reg;
}

/** pushManager.subscribe con un reintento si el service worker estaba cambiando de versión. */
async function crearSuscripcion() {
    for (let intento = 1; ; intento++) {
        const reg = await registroActivo();
        try {
            return await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: claveAUint8(app.pushKey) });
        } catch (e) {
            if (intento >= 3 || !/service worker/i.test(e.message || '')) throw e;
            await esperar(1500 * intento);
        }
    }
}

/** Crea (o reutiliza) la suscripción de este dispositivo y la registra en el servidor. */
async function suscribirYRegistrar() {
    const reg = await registroActivo();
    let sub = await reg.pushManager.getSubscription();
    let anterior = null;
    if (sub && !mismaClave(sub)) { anterior = sub.endpoint; await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await crearSuscripcion();
    await api.post('push/suscribir', { ...sub.toJSON(), dispositivo: nombreDispositivo(), anterior });
    return sub;
}

/**
 * Al abrir la app: si este dispositivo ya tenía avisos activos, vuelve a registrarlo
 * en el servidor (por si se perdió, cambió de cuenta o cambió la clave VAPID).
 */
export async function sincronizarPush() {
    try {
        if (!soportado() || !app.pushKey || Notification.permission !== 'granted') return;
        const reg = await registroActivo();
        if (!(await reg.pushManager.getSubscription())) return; // nunca las activó aquí o las desactivó
        await suscribirYRegistrar();
    } catch (e) { console.warn('[push] no se pudo registrar este dispositivo:', e); /* se reintenta al volver a abrir la app */ }
}

/** Registra este dispositivo en el servidor ahora mismo; si falla, lanza el error real. */
export async function registrarEste() {
    if (!soportado() || !app.pushKey) throw new Error('Este navegador no admite notificaciones push.');
    if (Notification.permission !== 'granted') throw new Error('Este navegador no tiene permiso para mostrar notificaciones.');
    await suscribirYRegistrar();
}

/** Dispositivos con avisos de la cuenta; marca cuál es este. */
export async function listarDispositivos() {
    const { dispositivos } = await api.get('push/dispositivos');
    const reg = soportado() ? await navigator.serviceWorker.getRegistration() : null;
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    const mia = sub ? await huellaDe(sub.endpoint) : null;
    return dispositivos.map(d => ({ ...d, actual: d.huella === mia }));
}

export const quitarDispositivo = (id) => api.post('push/quitar', { id });

/** Al abrir o volver a la app: borra el número del ícono y marca los avisos como vistos. */
export function marcarVistas() {
    try { navigator.clearAppBadge?.().catch(() => {}); } catch { /* sin soporte */ }
    api.post('notificaciones/vistas').catch(() => { /* sin conexión: se reintenta al volver */ });
}

/**
 * Muestra una notificación generada en el propio dispositivo, sin servidor.
 * Si esta no aparece, el bloqueo está en el sistema (Windows, No molestar) o en el navegador.
 */
export async function probarLocal() {
    if (!soportado()) throw new Error('Este navegador no admite notificaciones.');
    if (Notification.permission !== 'granted') throw new Error('Este navegador no tiene permiso para mostrar notificaciones.');
    const reg = await registroActivo();
    const sw = reg.active || navigator.serviceWorker.controller;
    if (!sw) throw new Error('La app aún no terminó de instalarse en este navegador. Recarga la página y vuelve a intentarlo.');
    sw.postMessage({ tipo: 'prueba-local' });
}

function claveAUint8(base64) {
    const relleno = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + relleno).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

export async function estadoPush() {
    if (!soportado()) return { soportado: false, permiso: 'default', suscrito: false };
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    return { soportado: true, permiso: Notification.permission, suscrito: !!sub };
}

/** Llama a cb cada vez que cambia el permiso (p. ej. lo desbloqueas desde el candado). */
export function vigilarPermiso(cb) {
    navigator.permissions?.query({ name: 'notifications' })
        .then(st => { st.onchange = cb; })
        .catch(() => { /* navegador sin Permissions API */ });
}

/** Error con un código para que la vista muestre la ayuda adecuada. */
class ErrorPermiso extends Error {
    constructor(codigo, msg) { super(msg); this.codigo = codigo; }
}

export async function activarPush() {
    if (!soportado()) throw new Error('Este navegador no admite notificaciones push.');
    if (!app.pushKey) throw new Error('El servidor no tiene configuradas las notificaciones.');

    // requestPermission va primero, sin ningún await antes: el navegador solo muestra
    // su pregunta si se pide justo al pulsar el botón.
    const previo = Notification.permission;
    const permiso = previo === 'granted' ? 'granted' : await Notification.requestPermission();
    if (permiso === 'denied') {
        throw new ErrorPermiso('bloqueado', previo === 'denied'
            ? 'El navegador tiene bloqueadas las notificaciones de este sitio y ya no vuelve a preguntar. Sigue los pasos de abajo para permitirlas.'
            : 'Elegiste «Bloquear». Para cambiarlo, sigue los pasos de abajo.');
    }
    if (permiso !== 'granted') {
        throw new ErrorPermiso('sin-respuesta', 'El navegador no mostró la pregunta o la cerraste sin responder. Busca el icono de campana en la barra de direcciones, o vuelve a pulsar «Activar notificaciones».');
    }

    await suscribirYRegistrar();
    try { await api.post('push/prueba'); } catch { /* sin internet en el servidor: la suscripción igual queda guardada */ }
    toast({
        type: 'success', title: 'Notificaciones activadas',
        msg: previo === 'granted' ? 'Este navegador ya tenía permiso, así que no volvió a preguntar. Te llegará un aviso de prueba en unos segundos.' : 'Te llegará un aviso de prueba en unos segundos.',
    });
}

export async function desactivarPush() {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (!sub) return;
    await api.post('push/desuscribir', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
}
