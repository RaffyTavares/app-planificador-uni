<?php
/**
 * Web Push con VAPID (RFC 8292) usando solo las extensiones openssl y curl.
 *
 * Mismo esquema que el chat de gestion-rse:
 *  1. El servidor manda a cada dispositivo un aviso VACÍO (sin cifrado: nunca
 *     puede llegar uno que el navegador no sepa abrir y descarte en silencio).
 *     Los envíos van en paralelo (curl_multi).
 *  2. El service worker pide sus avisos a GET notificaciones/dispositivo?h=…
 *     con la huella de su propia suscripción, SIN depender de la sesión
 *     (en hosting compartido las sesiones pueden caducar antes de tiempo).
 *  3. Cada dispositivo lleva su propio puntero (push_suscripciones.ultimo_id):
 *     el móvil no le «quita» los avisos al PC ni al revés.
 */
declare(strict_types=1);

function b64url(string $bin): string
{
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

function openssl_config(): array
{
    foreach ([getenv('OPENSSL_CONF') ?: '', 'C:/xampp/php/extras/ssl/openssl.cnf', 'C:/xampp/apache/conf/openssl.cnf'] as $c) {
        if ($c && is_file($c)) return ['config' => $c];
    }
    return [];
}

/**
 * Crea las columnas nuevas si la base aún no las tiene (por si la migración
 * automática no llegó a ejecutarse en el servidor). Nunca borra nada.
 */
function asegurar_columnas_push(): void
{
    static $hecho = false;
    if ($hecho) return;
    $hecho = true;
    $pdo = db();
    $sqlite = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite';
    $nuevas = [
        'push_suscripciones' => ['dispositivo' => 'VARCHAR(80) NULL', 'ultimo_envio' => 'DATETIME NULL', 'ultimo_codigo' => 'SMALLINT NULL', 'ultimo_id' => 'INTEGER NOT NULL DEFAULT 0'],
        'notificaciones' => ['vista' => 'TINYINT NOT NULL DEFAULT 0'],
    ];
    foreach ($nuevas as $tabla => $cols) {
        $existentes = $sqlite
            ? array_column($pdo->query("PRAGMA table_info($tabla)")->fetchAll(PDO::FETCH_ASSOC), 'name')
            : $pdo->query("SHOW COLUMNS FROM $tabla")->fetchAll(PDO::FETCH_COLUMN);
        foreach ($cols as $col => $def) {
            if (!in_array($col, $existentes, true)) $pdo->exec("ALTER TABLE $tabla ADD COLUMN $col $def");
        }
    }
}

/** Avisos que el usuario aún no ha visto (el número sobre el ícono de la app). */
function avisos_sin_ver(int $usuario): int
{
    asegurar_columnas_push();
    return (int) valor('SELECT COUNT(*) FROM notificaciones WHERE usuario_id = ? AND vista = 0 AND creada_en >= ?', [$usuario, date('Y-m-d H:i:s', strtotime('-2 days'))]);
}

/** Id de la última notificación del usuario (punto de partida de un dispositivo nuevo). */
function ultima_notificacion(int $usuario): int
{
    return (int) (valor('SELECT MAX(id) FROM notificaciones WHERE usuario_id = ?', [$usuario]) ?: 0);
}

/** Genera un par de claves VAPID (P-256). */
function vapid_generar(): array
{
    $clave = openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC] + openssl_config());
    if (!$clave) throw new RuntimeException('No se pudo generar la clave: ' . openssl_error_string());
    openssl_pkey_export($clave, $pem, null, openssl_config());
    $det = openssl_pkey_get_details($clave);
    $pub = "\x04" . str_pad($det['ec']['x'], 32, "\0", STR_PAD_LEFT) . str_pad($det['ec']['y'], 32, "\0", STR_PAD_LEFT);
    return ['public_key' => b64url($pub), 'private_key_pem' => $pem];
}

/** Convierte una firma ECDSA DER en el formato JOSE (R||S, 64 bytes). */
function der_a_jose(string $der): string
{
    $pos = 2;
    if (ord($der[1]) & 0x80) $pos += ord($der[1]) & 0x7F;
    $partes = [];
    for ($i = 0; $i < 2; $i++) {
        $len = ord($der[$pos + 1]);
        $v = substr($der, $pos + 2, $len);
        $pos += 2 + $len;
        $partes[] = str_pad(ltrim($v, "\0"), 32, "\0", STR_PAD_LEFT);
    }
    return $partes[0] . $partes[1];
}

/** JWT ES256 de VAPID para un servicio de push (uno por servicio y ejecución). */
function vapid_jwt(string $audiencia): string
{
    static $cache = [];
    if (isset($cache[$audiencia])) return $cache[$audiencia];
    $priv = openssl_pkey_get_private((string) config('push.private_key_pem'));
    if (!$priv) throw new RuntimeException('La clave privada VAPID no es válida.');
    $cab = b64url(json_encode(['typ' => 'JWT', 'alg' => 'ES256']));
    $cuerpo = b64url(json_encode(['aud' => $audiencia, 'exp' => time() + 12 * 3600, 'sub' => (string) config('push.subject')]));
    $datos = "$cab.$cuerpo";
    if (!openssl_sign($datos, $firma, $priv, OPENSSL_ALGO_SHA256)) throw new RuntimeException('No se pudo firmar el JWT.');
    return $cache[$audiencia] = $datos . '.' . b64url(der_a_jose($firma));
}

/**
 * Manda un aviso vacío a varias suscripciones a la vez (curl_multi).
 * Recibe [id => endpoint] y devuelve [id => código HTTP] (0 = sin conexión, -1 = error local).
 */
function webpush_enviar_lote(array $endpoints): array
{
    $codigos = [];
    $mh = curl_multi_init();
    $handles = [];
    foreach ($endpoints as $id => $endpoint) {
        $p = parse_url($endpoint);
        if (($p['scheme'] ?? '') !== 'https' || empty($p['host'])) { $codigos[$id] = 400; continue; }
        try {
            $jwt = vapid_jwt('https://' . $p['host'] . (isset($p['port']) ? ':' . $p['port'] : ''));
        } catch (Throwable $e) {
            error_log('[EduGestor] push: ' . $e->getMessage());
            $codigos[$id] = -1;
            continue;
        }
        $ch = curl_init($endpoint);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => '',
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT => 10,
            CURLOPT_HTTPHEADER => [
                'TTL: 3600',          // un recordatorio de clase no sirve horas después
                'Urgency: high',
                'Content-Length: 0',
                'Authorization: vapid t=' . $jwt . ', k=' . config('push.public_key'),
            ],
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[$id] = $ch;
    }
    do {
        $estado = curl_multi_exec($mh, $activos);
        if ($activos) curl_multi_select($mh, 1.0);
    } while ($activos && $estado === CURLM_OK);

    foreach ($handles as $id => $ch) {
        $codigos[$id] = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if ($codigos[$id] >= 400 || $codigos[$id] === 0) {
            error_log("[EduGestor] push {$codigos[$id]} " . parse_url($endpoints[$id], PHP_URL_HOST) . ': ' . mb_substr((string) curl_multi_getcontent($ch), 0, 200) . (curl_error($ch) ? ' · ' . curl_error($ch) : ''));
        }
        curl_multi_remove_handle($mh, $ch);
    }
    curl_multi_close($mh);
    return $codigos;
}

/**
 * Avisa a TODOS los dispositivos del usuario y limpia las suscripciones caducadas.
 * Devuelve ['enviados' => n, 'fallos' => [texto, …]].
 */
function webpush_usuario(int $usuario): array
{
    $res = ['enviados' => 0, 'fallos' => []];
    if (!config('push.public_key') || !config('push.private_key_pem')) {
        $res['fallos'][] = 'faltan las claves VAPID en la configuración';
        return $res;
    }
    asegurar_columnas_push();
    $subs = filas('SELECT id, endpoint FROM push_suscripciones WHERE usuario_id = ?', [$usuario]);
    if (!$subs) return $res;

    $codigos = webpush_enviar_lote(array_column($subs, 'endpoint', 'id'));
    foreach ($subs as $s) {
        $c = $codigos[$s['id']] ?? -1;
        $host = parse_url($s['endpoint'], PHP_URL_HOST) ?: '?';
        if ($c === 404 || $c === 410) {
            q('DELETE FROM push_suscripciones WHERE id = ?', [$s['id']]);
            $res['fallos'][] = "$host: $c (suscripción caducada, eliminada)";
            continue;
        }
        q('UPDATE push_suscripciones SET ultimo_envio = ?, ultimo_codigo = ? WHERE id = ?', [ahora(), $c, $s['id']]);
        if ($c >= 200 && $c < 300) $res['enviados']++;
        else $res['fallos'][] = "$host: " . match (true) { $c === 0 => 'sin conexión', $c === -1 => 'error al firmar', default => (string) $c };
    }
    return $res;
}

/**
 * Lo que pide el service worker al recibir un aviso: las notificaciones nuevas
 * PARA ESE DISPOSITIVO (las posteriores a su puntero) y el total sin ver.
 * Se identifica con el SHA-256 de su endpoint, que solo conocen él y el servidor.
 */
function avisos_de_dispositivo(string $huella): ?array
{
    asegurar_columnas_push();
    $s = fila('SELECT id, usuario_id, ultimo_id FROM push_suscripciones WHERE endpoint_hash = ?', [$huella]);
    if (!$s) return null;
    $u = (int) $s['usuario_id'];
    $lista = filas('SELECT id, titulo, cuerpo, url FROM notificaciones WHERE usuario_id = ? AND id > ? AND creada_en >= ? ORDER BY id LIMIT 5',
        [$u, (int) $s['ultimo_id'], date('Y-m-d H:i:s', strtotime('-1 day'))]);
    if ($lista) q('UPDATE push_suscripciones SET ultimo_id = ? WHERE id = ?', [max(array_map(fn($n) => (int) $n['id'], $lista)), $s['id']]);
    return [
        'total' => avisos_sin_ver($u),
        'notificaciones' => array_map(fn($n) => ['id' => (int) $n['id'], 'titulo' => $n['titulo'], 'cuerpo' => $n['cuerpo'], 'url' => $n['url']], $lista),
    ];
}

/** Crea una notificación (una sola vez por clave). Devuelve la fila nueva, o null si ya existía. */
function notificar(int $usuario, string $clave, string $titulo, string $cuerpo, ?string $url = null): ?array
{
    $clave = mb_substr($clave, 0, 120);
    if (valor('SELECT 1 FROM notificaciones WHERE usuario_id = ? AND clave = ?', [$usuario, $clave])) return null;
    $fila = [
        'usuario_id' => $usuario, 'clave' => $clave, 'titulo' => mb_substr($titulo, 0, 160),
        'cuerpo' => mb_substr($cuerpo, 0, 255), 'url' => $url, 'entregada' => 0, 'creada_en' => ahora(),
    ];
    $fila['id'] = insertar('notificaciones', $fila);
    return $fila;
}

/**
 * Genera los recordatorios que tocan ahora para todos los usuarios con
 * notificaciones activadas y les envía el aviso push. Lo ejecuta el cron.
 * Con $diagnostico, 'detalle' explica qué revisó de cada usuario.
 */
function procesar_recordatorios(bool $diagnostico = false): array
{
    asegurar_columnas_push();
    $ahora = time();
    $hoy = date('Y-m-d', $ahora);
    $hora = (int) date('G', $ahora);
    $minAhora = $hora * 60 + (int) date('i', $ahora);
    $dia = (int) date('w', $ahora);
    $usuarios = array_map('intval', array_column(filas('SELECT DISTINCT usuario_id FROM push_suscripciones'), 'usuario_id'));
    $resumen = [
        'suscritos' => count($usuarios), 'dispositivos' => (int) valor('SELECT COUNT(*) FROM push_suscripciones'),
        'notificaciones' => 0, 'avisos' => 0, 'fallos' => [], 'detalle' => [],
    ];

    foreach ($usuarios as $u) {
        $nuevas = [];
        $sem = (int) (valor('SELECT id FROM semestres WHERE usuario_id = ? AND activo = 1', [$u]) ?: 0);
        $det = ["usuario $u · semestre activo: " . ($sem ?: 'NINGUNO (no se revisa nada)')];

        // Clases que empiezan en los próximos 15 minutos. La hora forma parte de la
        // clave: si cambias el horario de la clase, vuelve a avisar ese mismo día.
        foreach (filas('SELECT c.*, m.nombre FROM clases c JOIN materias m ON m.id = c.materia_id WHERE c.usuario_id = ? AND m.semestre_id = ? AND c.dia = ?', [$u, $sem, $dia]) as $c) {
            [$h, $mi] = array_map('intval', explode(':', $c['hora']));
            $falta = $h * 60 + $mi - $minAhora;
            $det[] = "  clase de hoy: {$c['nombre']} {$c['hora']} (faltan $falta min" . ($falta > 0 && $falta <= 15 ? ', toca avisar' : '') . ')';
            if ($falta > 0 && $falta <= 15) {
                $nuevas[] = notificar($u, "clase-{$c['id']}-$hoy-" . str_replace(':', '', $c['hora']), 'Tu clase empieza pronto', "{$c['nombre']} en $falta min" . ($c['aula'] ? " · {$c['aula']}" : ''), '#/inicio');
            }
        }

        // Exámenes en 3 días y mañana (la fecha va en la clave: si lo mueves, vuelve a avisar)
        foreach ([3 => 'en 3 días', 1 => 'mañana'] as $n => $texto) {
            $f = date('Y-m-d', strtotime("+$n day", $ahora));
            foreach (filas("SELECT id, descripcion FROM tareas WHERE usuario_id = ? AND semestre_id = ? AND tipo = 'examen' AND completada = 0 AND fecha = ?", [$u, $sem, $f]) as $t) {
                $nuevas[] = notificar($u, "examen-{$t['id']}-$f-$n", "Examen $texto", $t['descripcion'], '#/tareas');
            }
        }

        // Resumen de entregas de mañana (a partir de las 7 p. m.)
        if ($hora >= 19) {
            $manana = date('Y-m-d', strtotime('+1 day', $ahora));
            $n = (int) valor("SELECT COUNT(*) FROM tareas WHERE usuario_id = ? AND semestre_id = ? AND completada = 0 AND tipo = 'tarea' AND fecha = ?", [$u, $sem, $manana]);
            if ($n) $nuevas[] = notificar($u, "entregas-$manana", 'Entregas para mañana', $n === 1 ? 'Tienes 1 tarea para mañana.' : "Tienes $n tareas para mañana.", '#/tareas');
        }

        // Tarjetas de repaso pendientes (a partir de las 8 a. m.)
        if ($hora >= 8) {
            $n = (int) valor('SELECT COUNT(*) FROM flashcards WHERE usuario_id = ? AND semestre_id = ? AND proxima <= ?', [$u, $sem, $hoy]);
            if ($n >= 5) $nuevas[] = notificar($u, "repaso-$hoy", 'Hora de repasar', "Tienes $n tarjetas pendientes hoy.", '#/repaso');
        }

        $nuevas = array_values(array_filter($nuevas));
        if ($nuevas) {
            $resumen['notificaciones'] += count($nuevas);
            $r = webpush_usuario($u);
            $resumen['avisos'] += $r['enviados'];
            foreach ($r['fallos'] as $f) $resumen['fallos'][] = "usuario $u → $f";
        }
        if ($diagnostico) array_push($resumen['detalle'], ...$det);
    }

    // Limpieza: notificaciones de más de 30 días
    q('DELETE FROM notificaciones WHERE creada_en < ?', [date('Y-m-d H:i:s', strtotime('-30 days', $ahora))]);
    return $resumen;
}
