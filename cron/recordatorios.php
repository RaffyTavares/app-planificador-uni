<?php
/**
 * Envía los recordatorios push (clases, exámenes, entregas, repaso).
 * Prográmalo cada minuto.
 *
 *   Hostinger (hPanel → Cron Jobs, tipo PHP): domains/<dominio>/public_html/<carpeta>/cron/recordatorios.php
 *   Windows (Programador de tareas), una sola vez:
 *     schtasks /create /sc minute /mo 1 /tn "EduGestor recordatorios" ^
 *       /tr "C:\xampp\php\php.exe C:\xampp\htdocs\app-planificador-uni\cron\recordatorios.php"
 *
 * Para ver qué revisa de cada usuario: php cron/recordatorios.php --diagnostico
 */
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit('Solo desde la línea de comandos.');
}

require __DIR__ . '/../api/bootstrap.php';
require __DIR__ . '/../api/lib/webpush.php';

$diagnostico = in_array('--diagnostico', $argv ?? [], true);

try {
    $r = procesar_recordatorios($diagnostico);
    echo date('Y-m-d H:i:s T') . " · usuarios con avisos activos: {$r['suscritos']} · dispositivos: {$r['dispositivos']}"
        . " · notificaciones nuevas: {$r['notificaciones']} · avisos entregados: {$r['avisos']}\n";
    foreach ($r['fallos'] as $f) echo "  fallo: $f\n";
    foreach ($r['detalle'] as $d) echo "$d\n";
    if ($diagnostico && !$r['dispositivos']) echo "  Nadie ha activado las notificaciones en Ajustes con este dominio.\n";
} catch (Throwable $e) {
    fwrite(STDERR, date('Y-m-d H:i:s') . ' · error: ' . $e->getMessage() . "\n");
    exit(1);
}
