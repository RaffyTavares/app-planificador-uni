/* Vista: Ajustes — perfil, perfil académico, escala, Pomodoro, notificaciones, datos y sesión. */
import { $, $$, esc, fmtBytes } from '../util.js';
import { icon } from '../iconos.js';
import { db, app, escala, ESCALA_DEFECTO, pomodoroConfig, perfil, P, TIPOS_PERIODO, aplicarPerfil } from '../estado.js';
import { pageHead, render, toast, toastError, field, mostrarErrorForm, confirmDialog } from '../ui.js';
import { accion } from '../acciones.js';
import { api } from '../api.js';
import { exportarRespaldo, cargarDemo, borrarSemestre } from '../datos.js';
import { estadoPush, activarPush, desactivarPush, entorno, vigilarPermiso, listarDispositivos, quitarDispositivo, registrarEste, probarLocal } from '../push.js';
import { buscarAhora, versionActual } from '../actualizacion.js';

let push = { soportado: false, permiso: 'default', suscrito: false };
let version = '…';
let pushAviso = '';   // explicación del último intento de activar (bloqueado, sin respuesta…)
let vigilando = false;
let dispositivos = null; // dispositivos con avisos de la cuenta (null = cargando)

export default {
    titulo: 'Ajustes',
    render: renderAjustes,
    async alEntrar() {
        [push, version] = await Promise.all([estadoPush(), versionActual()]);
        if (!vigilando) {
            vigilando = true;
            // Si desbloqueas el permiso desde el candado, la tarjeta se actualiza sola
            vigilarPermiso(async () => {
                push = await estadoPush();
                if (push.permiso !== 'denied') pushAviso = '';
                if (location.hash.startsWith('#/ajustes')) render();
            });
        }
        render();
        if (push.soportado && app.pushKey) cargarDispositivos();
    },
};

/** Qué significa el resultado del último envío a un dispositivo. */
function estadoEnvio(d) {
    const c = d.ultimoCodigo;
    if (c === null) return { tono: 'tone-muted', texto: 'Aún no se le ha enviado ningún aviso' };
    const cuando = d.ultimoEnvio ? ` · ${d.ultimoEnvio.slice(0, 16).replace('T', ' ')}` : '';
    if (c >= 200 && c < 300) return { tono: 'tone-live', texto: `Último aviso entregado${cuando}` };
    const motivo = c === 403 || c === 401 ? 'la suscripción se creó con otras claves; ábrela en ese dispositivo para renovarla'
        : c === 0 ? 'el servidor no pudo conectar con el servicio de avisos' : c === -1 ? 'error al preparar el aviso' : `código ${c}`;
    return { tono: 'tone-accent', texto: `Falló el último envío (${motivo})${cuando}` };
}

/** El navegador tiene suscripción pero el servidor no la conoce. */
const noRegistrado = () => push.suscrito && Array.isArray(dispositivos) && !dispositivos.some(d => d.actual);

function listaDispositivos() {
    if (dispositivos === null) return '<p class="muted small">Cargando dispositivos…</p>';
    if (!dispositivos.length) return '<p class="muted small">Ningún dispositivo tiene los avisos activados en esta cuenta. Actívalos en cada uno (móvil, tableta y PC) desde esta misma pantalla.</p>';
    return `<h3 class="small" style="margin-top:var(--s-4)">Dispositivos que reciben avisos (${dispositivos.length})</h3>
        <ul class="push-dispositivos">
            ${dispositivos.map(d => {
                const e = estadoEnvio(d);
                return `<li>
                    <span class="push-disp-info">
                        <strong class="small">${esc(d.nombre)}${d.actual ? ' <span class="pill tone-accent">Este dispositivo</span>' : ''}</strong>
                        <span class="pill pill-texto ${e.tono}">${esc(e.texto)}</span>
                    </span>
                    <button class="btn btn-ghost btn-sm" type="button" data-action="push-quitar" data-id="${d.id}">Quitar</button>
                </li>`;
            }).join('')}
        </ul>
        <p class="muted small" style="margin-top:var(--s-2)">¿Falta alguno? Ábrelo, entra en Ajustes y pulsa «Activar notificaciones». Cada dispositivo y cada navegador se activa por separado.</p>`;
}

async function cargarDispositivos() {
    try { dispositivos = await listarDispositivos(); } catch { dispositivos = []; }
    if (location.hash.startsWith('#/ajustes')) render();
}

/** Pasos para desbloquear el permiso según el navegador y si la app está instalada. */
function pasosDesbloqueo() {
    const { navegador, instalada, movil } = entorno();
    let pasos;
    if (movil && /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent)) {
        pasos = ['Abre <strong>Ajustes</strong> del iPhone → <strong>Notificaciones</strong>.', 'Busca <strong>EduGestor</strong> y activa <strong>Permitir notificaciones</strong>.', 'Vuelve a la app.'];
    } else if (movil) {
        pasos = ['Mantén pulsado el icono de la app (o de Chrome) → <strong>Información de la app</strong>.', 'Entra en <strong>Notificaciones</strong> y actívalas.', 'Vuelve a la app y pulsa «Ya lo permití, revisar».'];
    } else if (navegador === 'firefox') {
        pasos = ['Pulsa el icono que está a la izquierda de la dirección de la página.', 'Junto a <strong>Enviar notificaciones · Bloqueado</strong>, pulsa la <strong>✕</strong>.', 'Recarga la página y pulsa «Activar notificaciones»: Firefox volverá a preguntar.'];
    } else if (navegador === 'safari') {
        pasos = ['Menú <strong>Safari → Configuración → Sitios web → Notificaciones</strong>.', `Busca <strong>${esc(location.hostname)}</strong> y elige <strong>Permitir</strong>.`, 'Recarga la página.'];
    } else if (instalada) {
        const menu = navegador === 'edge' ? '<strong>⋯</strong> (arriba a la derecha) → <strong>Permisos de la aplicación</strong>' : '<strong>⋮</strong> (arriba a la derecha) → <strong>Información de la app</strong> → <strong>Configuración</strong>';
        pasos = [`En la ventana de la app, pulsa ${menu}.`, 'En <strong>Notificaciones</strong>, elige <strong>Permitir</strong>.', 'Cierra la app, ábrela de nuevo y pulsa «Activar notificaciones».'];
    } else {
        const candado = navegador === 'edge' ? 'el <strong>candado</strong> a la izquierda de la dirección → <strong>Permisos para este sitio</strong>' : 'el icono a la izquierda de la dirección (<strong>candado</strong> o <strong>ajustes</strong>)';
        pasos = [`Pulsa ${candado}.`, 'En <strong>Notificaciones</strong>, elige <strong>Permitir</strong> (o actívalas).', 'Recarga la página y pulsa «Activar notificaciones».'];
    }
    return `<ol class="muted small" style="padding-left:1.2em;display:grid;gap:4px">${pasos.map(p => `<li>${p}</li>`).join('')}</ol>`;
}

/* Plantillas de escala habituales (notas sobre 100) */
const PLANTILLAS_ESCALA = {
    'af-4': { nombre: 'A–F, índice sobre 4 (aprueba con 60)', escala: ESCALA_DEFECTO },
    'af-70': {
        nombre: 'A–F, índice sobre 4 (aprueba con 70)', escala: [
            { letra: 'A', min: 90, puntos: 4 }, { letra: 'B', min: 80, puntos: 3 }, { letra: 'C', min: 70, puntos: 2 }, { letra: 'F', min: 0, puntos: 0 }]
    },
    'af-mas': {
        nombre: 'A–F con B+ y C+ (sobre 4)', escala: [
            { letra: 'A', min: 90, puntos: 4 }, { letra: 'B+', min: 85, puntos: 3.5 }, { letra: 'B', min: 80, puntos: 3 }, { letra: 'C+', min: 75, puntos: 2.5 },
            { letra: 'C', min: 70, puntos: 2 }, { letra: 'D', min: 60, puntos: 1 }, { letra: 'F', min: 0, puntos: 0 }]
    },
    'af-5': {
        nombre: 'A–F, índice sobre 5', escala: [
            { letra: 'A', min: 90, puntos: 5 }, { letra: 'B', min: 80, puntos: 4 }, { letra: 'C', min: 70, puntos: 3 }, { letra: 'D', min: 60, puntos: 2 }, { letra: 'F', min: 0, puntos: 0 }]
    },
    'ar': { nombre: 'Aprobado / Reprobado (aprueba con 70)', escala: [{ letra: 'AP', min: 70, puntos: 4 }, { letra: 'RP', min: 0, puntos: 0 }] },
};

function renderAjustes() {
    const u = db.usuario || {};
    const pf = perfil();
    const p = pomodoroConfig();
    const pct = db.cuotaAlmacenamiento ? Math.min(100, (db.usoAlmacenamiento / db.cuotaAlmacenamiento) * 100) : 0;
    return pageHead({ eyebrow: 'Ajustes', title: 'Tu cuenta, <em>a tu manera</em>' }) + `
    <div class="settings">
        <div class="settings-col">
            <form class="panel settings-card rise" style="--i:1;--orden:1" data-form="perfil">
                <div class="settings-id">
                    <span class="settings-avatar" aria-hidden="true">${esc((u.nombre || '?').trim().charAt(0).toUpperCase())}</span>
                    <div><strong>${esc(u.nombre)}</strong><span>${icon('mail')}${esc(u.email)}</span></div>
                </div>
                <h2>${icon('user')}Perfil</h2>
                <div class="form-row">
                    ${field({ label: 'Nombre', control: `<input class="input" name="nombre" required maxlength="80" value="${esc(u.nombre)}">` })}
                    ${field({ label: 'Carrera', optional: true, control: `<input class="input" name="carrera" maxlength="120" value="${esc(u.carrera)}" placeholder="Ej. Ingeniería de Sistemas">` })}
                </div>
                <div class="form-actions">
                    <button class="btn btn-ghost" type="button" data-action="logout">${icon('logout')}Cerrar sesión</button>
                    <button class="btn btn-primary" type="submit">Guardar perfil</button>
                </div>
            </form>

            <form class="panel settings-card rise" style="--i:2;--orden:3" data-form="password">
                <h2>${icon('lock')}Contraseña</h2>
                <div class="form-row">
                    ${field({ label: 'Contraseña actual', control: '<input class="input" type="password" name="actual" required autocomplete="current-password">' })}
                    ${field({ label: 'Nueva contraseña', hint: 'Mínimo 8 caracteres.', control: '<input class="input" type="password" name="nueva" required minlength="8" autocomplete="new-password">' })}
                </div>
                <div class="form-actions"><button class="btn btn-ghost" type="submit">Cambiar contraseña</button></div>
            </form>

            <form class="panel settings-card rise" style="--i:3;--orden:5" data-form="pomodoro">
                <h2>${icon('timer')}Pomodoro y meta diaria</h2>
                <div class="form-row four">
                    ${field({ label: 'Enfoque (min)', control: `<input class="input" type="number" name="trabajo" min="5" max="120" value="${p.trabajo}">` })}
                    ${field({ label: 'Descanso', control: `<input class="input" type="number" name="descanso" min="1" max="60" value="${p.descanso}">` })}
                    ${field({ label: 'Descanso largo', control: `<input class="input" type="number" name="descansoLargo" min="5" max="90" value="${p.descansoLargo}">` })}
                    ${field({ label: 'Bloques por ciclo', control: `<input class="input" type="number" name="ciclos" min="2" max="8" value="${p.ciclos}">` })}
                </div>
                ${field({ label: 'Meta de estudio diaria (min)', control: `<input class="input" type="number" name="metaDiaria" min="15" max="720" step="15" value="${p.metaDiaria}">` })}
                <div class="form-actions"><button class="btn btn-primary" type="submit">Guardar</button></div>
            </form>

            <section class="panel settings-card rise" style="--i:4;--orden:6">
                <h2>${icon('bell')}Notificaciones</h2>
                ${!push.soportado ? '<p class="muted">Este navegador no admite notificaciones push. Prueba con Chrome, Edge o Firefox, o instala la app.</p>'
            : !app.pushKey ? '<p class="muted">El servidor aún no tiene configuradas las notificaciones push (ejecuta <code>php db/instalar.php --vapid</code>).</p>'
                : push.permiso === 'denied' ? `<p class="form-alert">${esc(pushAviso || 'El navegador tiene bloqueadas las notificaciones de este sitio y ya no vuelve a preguntar.')}</p>
                       ${pasosDesbloqueo()}
                       <div class="form-actions"><button class="btn btn-ghost btn-sm" type="button" data-action="push-revisar">Ya lo permití, revisar</button></div>`
                    : `<p class="muted small">Te avisamos 15 minutos antes de cada clase, la noche anterior a tus entregas, 3 días y 1 día antes de cada examen, y cuando tengas tarjetas para repasar, aunque la app esté cerrada.</p>
                       ${pushAviso ? `<p class="form-alert">${esc(pushAviso)}</p>` : ''}
                       ${!push.suscrito ? `<p class="muted small">${push.permiso === 'granted'
                        ? 'Este navegador ya te dio permiso antes, así que no volverá a preguntar: al pulsar el botón se activan directamente.'
                        : 'Al pulsar el botón, el navegador te preguntará si permites las notificaciones. Elige <strong>Permitir</strong>.'}</p>` : ''}
                       <div class="form-actions push-acciones">${push.suscrito
                        ? `${noRegistrado() ? '<p class="form-alert push-estado">Este navegador cree que los avisos están activos, pero el servidor no tiene registrado este dispositivo. Pulsa «Enviar prueba» para registrarlo de nuevo.</p>' : '<div class="push-estado"><span class="pill tone-live">Activadas en este dispositivo</span></div>'}<button class="btn btn-ghost btn-sm" type="button" data-action="push-prueba">Enviar prueba</button><button class="btn btn-ghost btn-sm" type="button" data-action="push-local" title="Muestra un aviso generado aquí mismo, sin pasar por el servidor">Probar solo aquí</button><button class="btn btn-ghost btn-sm" type="button" data-action="push-off">Desactivar</button>`
                        : `<button class="btn btn-primary" type="button" data-action="push-on">${icon('bell')}Activar notificaciones</button>`}</div>
                       ${push.suscrito && !entorno().movil ? '<p class="muted small">¿No ves los avisos en el PC? Revisa en Windows <em>Configuración → Sistema → Notificaciones</em> que tu navegador tenga permiso y que <em>No molestar</em> esté apagado.</p>' : ''}`}
                ${push.soportado && app.pushKey ? listaDispositivos() : ''}
            </section>
        </div>
        <div class="settings-col">
            <form class="panel settings-card rise" style="--i:2;--orden:2" data-form="academico">
                <h2>${icon('cap')}Perfil académico</h2>
                <p class="muted small">Adapta la app a tu universidad: cómo se llaman tus períodos, cuántos créditos tiene tu carrera y cómo ves las horas.</p>
                <div class="form-row">
                    ${field({ label: 'Universidad', optional: true, control: `<input class="input" name="universidad" maxlength="120" value="${esc(pf.universidad)}" placeholder="Ej. Universidad Adventista Dominicana">` })}
                    ${field({
                            label: 'Tu universidad trabaja por', hint: 'Cambia los textos de toda la app y los períodos del récord.', control: `<select class="select" name="periodo">${Object.entries(TIPOS_PERIODO).map(([k, t]) =>
                                `<option value="${k}" ${k === pf.periodo ? 'selected' : ''}>${t.varios.charAt(0).toUpperCase() + t.varios.slice(1)} (${t.desc})</option>`).join('')}</select>`
                        })}
                </div>
                <div class="form-row">
                    ${field({ label: 'Créditos de la carrera', optional: true, hint: 'Para ver tu avance en Historial.', control: `<input class="input" type="number" name="creditosCarrera" min="1" max="1000" value="${pf.creditosCarrera ?? ''}" placeholder="Ej. 180">` })}
                    <div class="field"><span class="field-label">Formato de hora</span>
                        <div class="segmented">
                            <label><input type="radio" name="formatoHora" value="12" ${pf.formatoHora !== '24' ? 'checked' : ''}><span>2:30 PM</span></label>
                            <label><input type="radio" name="formatoHora" value="24" ${pf.formatoHora === '24' ? 'checked' : ''}><span>14:30</span></label>
                        </div></div>
                </div>
                <div class="form-actions"><button class="btn btn-primary" type="submit">Guardar perfil académico</button></div>
            </form>

            <form class="panel settings-card rise" style="--i:3;--orden:4" data-form="escala">
                <h2>${icon('award')}Escala de calificaciones</h2>
                <p class="muted small">Nota mínima (de 100) para cada letra y los puntos que vale en el índice. Ajústala a la de tu universidad o parte de una plantilla.</p>
                ${field({ label: 'Plantilla', optional: true, control: `<select class="select" data-action-change="escala-plantilla"><option value="">Elegir una plantilla…</option>${Object.entries(PLANTILLAS_ESCALA).map(([k, t]) => `<option value="${k}">${t.nombre}</option>`).join('')}</select>` })}
                <table class="scale-table"><thead><tr><th>Letra</th><th>Desde</th><th>Puntos</th><th></th></tr></thead>
                    <tbody id="escalaFilas">${escala().map(filaEscala).join('')}</tbody></table>
                <div class="form-actions">
                    <button class="btn btn-ghost btn-sm" type="button" data-action="escala-fila">${icon('plus')}Nivel</button>
                    <button class="btn btn-ghost btn-sm" type="button" data-action="escala-defecto">Restablecer</button>
                    <button class="btn btn-primary" type="submit">Guardar escala</button>
                </div>
            </form>

            <section class="panel settings-card rise" style="--i:4;--orden:7">
                <h2>${icon('database')}Datos</h2>
                <p class="muted small">Tus datos se guardan en el servidor y se sincronizan entre tus dispositivos.</p>
                <p class="storage-line">${icon('paperclip')}<span>Archivos: ${fmtBytes(db.usoAlmacenamiento)} de ${fmtBytes(db.cuotaAlmacenamiento)}</span><span class="bar storage-bar"><span style="width:${pct}%"></span></span></p>
                <div class="form-actions wrap">
                    <button class="btn btn-ghost btn-sm" type="button" data-action="export">${icon('download')}Exportar respaldo</button>
                    <button class="btn btn-ghost btn-sm" type="button" data-action="import">${icon('upload')}Importar respaldo</button>
                    <button class="btn btn-ghost btn-sm" type="button" data-action="demo">${icon('sparkles')}Datos de ejemplo</button>
                    <button class="btn btn-ghost btn-sm danger-text" type="button" data-action="vaciar-semestre">${icon('trash')}Vaciar ${P().uno}</button>
                </div>
                <p class="storage-line">${icon('sparkles')}<span>Versión de la app: <code>${esc(version)}</code></span>
                    <button class="btn btn-ghost btn-sm" type="button" data-action="buscar-actualizacion">${icon('download')}Buscar actualizaciones</button></p>
            </section>
        </div>
    </div>`;
}

const filaEscala = (n) => `<tr>
    <td><input class="input sm" name="letra" required maxlength="4" value="${esc(n.letra)}" aria-label="Letra"></td>
    <td><input class="input sm" type="number" name="min" required min="0" max="100" step="0.5" value="${n.min}" aria-label="Nota mínima"></td>
    <td><input class="input sm" type="number" name="puntos" required min="0" max="5" step="0.1" value="${n.puntos}" aria-label="Puntos"></td>
    <td><button class="icon-btn sm" type="button" data-quitar-fila aria-label="Quitar nivel">${icon('x')}</button></td>
</tr>`;

/** Envía los formularios de ajustes (delegado desde main.js). */
export async function enviarAjustes(form) {
    const tipo = form.dataset.form;
    const btn = $('[type="submit"]', form);
    btn.classList.add('is-loading'); btn.disabled = true;
    try {
        const d = Object.fromEntries(new FormData(form).entries());
        if (tipo === 'perfil') {
            db.usuario = (await api.patch('perfil', { nombre: d.nombre, carrera: d.carrera })).usuario;
            toast({ type: 'success', title: 'Perfil guardado' });
        } else if (tipo === 'academico') {
            const antes = perfil().periodo;
            db.usuario = (await api.patch('perfil', {
                perfil: {
                    universidad: d.universidad, periodo: d.periodo, formatoHora: d.formatoHora,
                    creditosCarrera: d.creditosCarrera === '' ? null : Number(d.creditosCarrera),
                }
            })).usuario;
            aplicarPerfil();
            $('#semChip').parentElement.title = `Cambiar de ${P().uno}`;
            toast({ type: 'success', title: 'Perfil académico guardado', msg: antes !== d.periodo ? `Ahora la app habla de ${P().varios}. Puedes renombrar tus períodos en Historial.` : '' });
        } else if (tipo === 'password') {
            await api.post('perfil/password', { actual: d.actual, nueva: d.nueva });
            form.reset();
            toast({ type: 'success', title: 'Contraseña actualizada' });
        } else if (tipo === 'escala') {
            const filas = $$('#escalaFilas tr', form).map(tr => ({ letra: $('[name="letra"]', tr).value.trim(), min: Number($('[name="min"]', tr).value), puntos: Number($('[name="puntos"]', tr).value) }));
            db.usuario = (await api.patch('perfil', { escala: filas })).usuario;
            toast({ type: 'success', title: 'Escala guardada', msg: 'Tus índices se recalcularon.' });
        } else if (tipo === 'pomodoro') {
            const p = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Number(v)]));
            db.usuario = (await api.patch('perfil', { pomodoro: p })).usuario;
            toast({ type: 'success', title: 'Tiempos guardados' });
        }
        render();
    } catch (e) {
        mostrarErrorForm(form, e);
        if (!e.campo) toastError(e);
    } finally { btn.classList.remove('is-loading'); btn.disabled = false; }
}

accion({
    'escala-fila': () => $('#escalaFilas').insertAdjacentHTML('beforeend', filaEscala({ letra: '', min: 0, puntos: 0 })),
    'escala-defecto': () => { $('#escalaFilas').innerHTML = ESCALA_DEFECTO.map(filaEscala).join(''); },
    'escala-plantilla': (el) => {
        const t = PLANTILLAS_ESCALA[el.value];
        if (t) { $('#escalaFilas').innerHTML = t.escala.map(filaEscala).join(''); toast({ type: 'info', title: 'Plantilla aplicada', msg: 'Revísala y pulsa «Guardar escala».' }); }
    },
    'vaciar-semestre': borrarSemestre,
    'buscar-actualizacion': async (el) => {
        el.classList.add('is-loading'); el.disabled = true;
        try {
            const r = await buscarAhora();
            if (r === 'al-dia') toast({ type: 'success', title: 'Ya tienes la última versión', msg: version });
            else if (r === 'nueva') toast({ type: 'info', title: 'Versión nueva lista', msg: 'Pulsa «Actualizar» en la barra de abajo, o se aplicará sola al salir de la app.' });
            else if (r === 'descargando') toast({ type: 'info', title: 'Descargando la versión nueva', msg: 'En unos segundos aparecerá el botón «Actualizar».' });
            else if (r === 'sin-soporte') toast({ type: 'info', title: 'Este navegador no admite actualizaciones automáticas', msg: 'Recarga la página para obtener la última versión.' });
        } finally { el.classList.remove('is-loading'); el.disabled = false; }
    },
    'push-on': async (el) => {
        el.classList.add('is-loading');
        try { await activarPush(); pushAviso = ''; push = await estadoPush(); render(); cargarDispositivos(); }
        catch (e) {
            if (e.codigo) { pushAviso = e.message; push = await estadoPush(); render(); }
            else { toastError(e); el.classList.remove('is-loading'); }
        }
    },
    'push-revisar': async () => {
        push = await estadoPush();
        if (push.permiso === 'denied') toast({ type: 'info', title: 'Sigue bloqueado', msg: 'Después de cambiar el permiso, recarga la página (o cierra y abre la app).' });
        else { pushAviso = ''; render(); }
    },
    'push-off': async () => { try { await desactivarPush(); push = await estadoPush(); render(); cargarDispositivos(); toast({ type: 'info', title: 'Notificaciones desactivadas en este dispositivo' }); } catch (e) { toastError(e); } },
    'push-prueba': async (el) => {
        el.classList.add('is-loading');
        try {
            await registrarEste(); // por si el servidor no tenía este dispositivo
            const r = await api.post('push/prueba');
            const todos = r.enviados === r.dispositivos;
            toast({
                type: todos ? 'success' : 'info',
                title: `Aviso enviado a ${r.enviados} de ${r.dispositivos} dispositivo${r.dispositivos === 1 ? '' : 's'}`,
                msg: todos ? 'Debería aparecer en unos segundos en cada uno.' : 'Mira abajo cuál falló.',
            });
        } catch (e) { toastError(e); }
        finally { el.classList.remove('is-loading'); cargarDispositivos(); }
    },
    'push-local': async () => {
        try {
            await probarLocal();
            toast({ type: 'info', title: 'Prueba local enviada', msg: 'Si no aparece ningún aviso del sistema, el bloqueo está en Windows (Notificaciones, No molestar) o en el permiso del navegador, no en el servidor.', duration: 9000 });
        } catch (e) { toastError(e); }
    },
    'push-quitar': async (el) => {
        try { await quitarDispositivo(Number(el.dataset.id)); toast({ type: 'info', title: 'Dispositivo quitado', msg: 'Ya no recibirá avisos hasta que los actives de nuevo en él.' }); }
        catch (e) { toastError(e); }
        cargarDispositivos();
    },
});

document.addEventListener('click', (e) => { if (e.target.closest('[data-quitar-fila]')) e.target.closest('tr').remove(); });

