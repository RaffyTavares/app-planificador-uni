<?php
/** Suscripciones push y entrega de notificaciones al service worker. */
declare(strict_types=1);

require_once __DIR__ . '/../lib/webpush.php';

function ruta_push(string $m, string $recurso, ?string $id, ?string $accion): void
{
    // El service worker, al recibir un aviso: se identifica con la huella de su
    // suscripción, así que funciona aunque la sesión de ese dispositivo haya caducado.
    if ($recurso === 'notificaciones' && $m === 'GET' && $id === 'dispositivo') {
        header('Cache-Control: no-store');
        $h = strtolower((string) ($_GET['h'] ?? ''));
        if (!preg_match('/^[0-9a-f]{64}$/', $h)) fallar('Dispositivo no válido.', 422);
        $r = avisos_de_dispositivo($h);
        if ($r === null) fallar('Este dispositivo no está registrado.', 404);
        responder($r);
    }

    $u = uid();
    asegurar_columnas_push();

    if ($recurso === 'notificaciones' && $m === 'GET') {
        // Respaldo para service workers de versiones anteriores (usan la sesión)
        $desde = date('Y-m-d H:i:s', strtotime('-1 day'));
        $lista = filas('SELECT id, titulo, cuerpo, url FROM notificaciones WHERE usuario_id = ? AND entregada = 0 AND creada_en >= ? ORDER BY id LIMIT 10', [$u, $desde]);
        if ($lista) {
            $ids = implode(',', array_map(fn($n) => (int) $n['id'], $lista));
            q("UPDATE notificaciones SET entregada = 1 WHERE id IN ($ids)");
        }
        responder([
            'total' => avisos_sin_ver($u),
            'notificaciones' => array_map(fn($n) => ['id' => (int) $n['id'], 'titulo' => $n['titulo'], 'cuerpo' => $n['cuerpo'], 'url' => $n['url']], $lista),
        ]);
    }

    if ($recurso === 'notificaciones' && $m === 'POST' && $id === 'vistas') {
        // Se abrió la app: el número sobre el ícono vuelve a cero
        asegurar_columnas_push();
        q('UPDATE notificaciones SET vista = 1 WHERE usuario_id = ? AND vista = 0', [$u]);
        responder(['ok' => true, 'total' => 0]);
    }

    if ($recurso === 'push' && $m === 'GET' && $id === 'dispositivos') {
        // Dispositivos con avisos activos de este usuario y cómo fue el último envío
        $lista = filas('SELECT id, endpoint_hash, endpoint, dispositivo, ultimo_envio, ultimo_codigo, creado_en FROM push_suscripciones WHERE usuario_id = ? ORDER BY id', [$u]);
        responder(['dispositivos' => array_map(fn($s) => [
            'id' => (int) $s['id'],
            'huella' => substr($s['endpoint_hash'], 0, 16),
            'nombre' => $s['dispositivo'] ?: servicio_push((string) $s['endpoint']),
            'servicio' => servicio_push((string) $s['endpoint']),
            'ultimoEnvio' => $s['ultimo_envio'],
            'ultimoCodigo' => $s['ultimo_codigo'] === null ? null : (int) $s['ultimo_codigo'],
            'creado' => $s['creado_en'],
        ], $lista)]);
    }

    if ($recurso !== 'push' || $m !== 'POST') fallar('Ruta no encontrada.', 404);

    if ($id === 'suscribir') {
        if (!config('push.public_key')) fallar('Las notificaciones push no están configuradas en el servidor.', 503);
        $d = entrada();
        $endpoint = (string) ($d['endpoint'] ?? '');
        $keys = (array) ($d['keys'] ?? []);
        if (!preg_match('#^https://#', $endpoint) || strlen($endpoint) > 1000) fallar('Suscripción no válida.', 422);
        $p256 = texto($keys, 'p256dh', 255, true);
        $auth = texto($keys, 'auth', 255, true);
        $nombre = texto($d, 'dispositivo', 80, false) ?: null;
        $hash = hash('sha256', $endpoint);
        // Al cambiar de suscripción, el navegador avisa la anterior para borrarla
        $anterior = (string) ($d['anterior'] ?? '');
        if ($anterior !== '' && $anterior !== $endpoint) q('DELETE FROM push_suscripciones WHERE endpoint_hash = ?', [hash('sha256', $anterior)]);
        $existente = valor('SELECT id FROM push_suscripciones WHERE endpoint_hash = ?', [$hash]);
        $existente = $existente ? fila('SELECT id, usuario_id FROM push_suscripciones WHERE id = ?', [$existente]) : null;
        if ($existente) {
            // Si el dispositivo cambió de cuenta, su puntero arranca en los avisos de la nueva
            $puntero = (int) $existente['usuario_id'] === $u ? null : ultima_notificacion($u);
            q('UPDATE push_suscripciones SET usuario_id = ?, p256dh = ?, auth = ?, dispositivo = COALESCE(?, dispositivo), ultimo_id = COALESCE(?, ultimo_id) WHERE id = ?',
                [$u, $p256, $auth, $nombre, $puntero, $existente['id']]);
        } else {
            // Un dispositivo nuevo no recibe avisos viejos: empieza en la última notificación
            insertar('push_suscripciones', ['usuario_id' => $u, 'endpoint_hash' => $hash, 'endpoint' => $endpoint, 'p256dh' => $p256, 'auth' => $auth,
                'dispositivo' => $nombre, 'ultimo_id' => ultima_notificacion($u), 'creado_en' => ahora()]);
        }
        responder(['ok' => true, 'huella' => substr($hash, 0, 16)]);
    }

    if ($id === 'quitar') {
        q('DELETE FROM push_suscripciones WHERE id = ? AND usuario_id = ?', [(int) (entrada()['id'] ?? 0), $u]);
        responder(['ok' => true]);
    }

    if ($id === 'desuscribir') {
        $endpoint = (string) (entrada()['endpoint'] ?? '');
        q('DELETE FROM push_suscripciones WHERE endpoint_hash = ? AND usuario_id = ?', [hash('sha256', $endpoint), $u]);
        responder(['ok' => true]);
    }

    if ($id === 'prueba') {
        $n = notificar($u, 'prueba-' . bin2hex(random_bytes(4)), '¡Notificaciones activadas!', 'Así te avisaremos de tus clases, entregas y exámenes.', '#/inicio');
        $total = (int) valor('SELECT COUNT(*) FROM push_suscripciones WHERE usuario_id = ?', [$u]);
        $r = webpush_usuario($u);
        if (!$r['enviados']) fallar('No se pudo entregar el aviso a ningún dispositivo. Revisa que el navegador tenga permiso y conexión a internet.', 502);
        responder(['ok' => true, 'enviados' => $r['enviados'], 'dispositivos' => $total, 'fallos' => $r['fallos']]);
    }

    fallar('Ruta no encontrada.', 404);
}

/** Servicio de push según el endpoint: dice qué navegador es aunque no tenga nombre. */
function servicio_push(string $endpoint): string
{
    $host = (string) parse_url($endpoint, PHP_URL_HOST);
    return match (true) {
        str_contains($host, 'googleapis.com') => 'Chrome / Android',
        str_contains($host, 'notify.windows.com') => 'Edge (Windows)',
        str_contains($host, 'mozilla') => 'Firefox',
        str_contains($host, 'push.apple.com') => 'Safari / iPhone / iPad',
        default => $host ?: 'Desconocido',
    };
}
