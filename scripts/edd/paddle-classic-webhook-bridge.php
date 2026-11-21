<?php
/**
 * Plugin Name: Ownkey Paddle Classic Webhook Bridge
 */

if (!defined('ABSPATH')) {
    return;
}

if (defined('OWNKEY_CLOSE_PADDLE_CLASSIC_CHECKOUT') && OWNKEY_CLOSE_PADDLE_CLASSIC_CHECKOUT === true) {
    $rejectClassicCheckout = static function (): void {
        nocache_headers();
        wp_send_json_error('This checkout is closed.', 410);
    };
    foreach (['nk_edd_paddle_buy_now', 'nk_edd_paddle_reserve_payment'] as $action) {
        add_action('wp_ajax_' . $action, $rejectClassicCheckout, 0, 0);
        add_action('wp_ajax_nopriv_' . $action, $rejectClassicCheckout, 0, 0);
    }
}

$ownkeyPaddleClassicHold = defined('OWNKEY_HOLD_PADDLE_CLASSIC_WEBHOOK') && OWNKEY_HOLD_PADDLE_CLASSIC_WEBHOOK === true;
$ownkeyPaddleClassicForward = defined('OWNKEY_FORWARD_PADDLE_CLASSIC_WEBHOOK') && OWNKEY_FORWARD_PADDLE_CLASSIC_WEBHOOK === true;
if (!$ownkeyPaddleClassicHold && !$ownkeyPaddleClassicForward) {
    return;
}

function ownkey_forward_paddle_classic_webhook(): bool
{
    $endpoint = defined('OWNKEY_PADDLE_CLASSIC_WEBHOOK_URL') ? OWNKEY_PADDLE_CLASSIC_WEBHOOK_URL : null;
    $maxBodyBytes = 1000000;
    $mediaType = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '', 2)[0]));
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST'
        || $mediaType !== 'application/x-www-form-urlencoded'
        || (int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > $maxBodyBytes
        || !is_string($endpoint)
        || preg_match('~\Ahttps://api\.ownkey\.dev/webhooks/paddle-classic/con_[0-9a-z]{1,40}\z~', $endpoint) !== 1
        || !function_exists('curl_init')
    ) {
        return false;
    }

    $body = file_get_contents('php://input', false, null, 0, $maxBodyBytes + 1);
    if ($body === false || $body === '' || strlen($body) > $maxBodyBytes) {
        return false;
    }

    parse_str($body, $fields);
    if (($fields['alert_name'] ?? null) === 'payment_succeeded') {
        return false;
    }

    $curl = curl_init($endpoint);
    if ($curl === false) {
        return false;
    }

    $reply = '';
    $configured = curl_setopt_array($curl, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded'],
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_PROXY => '',
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_CONNECTTIMEOUT => 2,
        CURLOPT_TIMEOUT => 5,
        CURLOPT_WRITEFUNCTION => static function ($handle, string $chunk) use (&$reply): int {
            if (strlen($reply) + strlen($chunk) > 64) {
                return 0;
            }
            $reply .= $chunk;
            return strlen($chunk);
        },
    ]);

    return $configured && curl_exec($curl) === true && curl_getinfo($curl, CURLINFO_HTTP_CODE) === 200
        && in_array($reply, ['{"received":true}', '{"received":true,"duplicate":true}', '{"ok":true}'], true);
}

add_action('init', static function () use ($ownkeyPaddleClassicHold): void {
    if (($_GET['edd-listener'] ?? null) !== 'owp-paddle') {
        return;
    }

    $accepted = !$ownkeyPaddleClassicHold && ownkey_forward_paddle_classic_webhook();
    nocache_headers();
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    status_header($accepted ? 200 : 503);
    exit;
}, 0, 0);
