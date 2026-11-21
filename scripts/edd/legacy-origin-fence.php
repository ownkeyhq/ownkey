<?php
/**
 * Plugin Name: Ownkey EDD Origin Fence
 */

if (!defined('ABSPATH') || !defined('OWNKEY_DISABLE_EDD_LICENSE_API') || OWNKEY_DISABLE_EDD_LICENSE_API !== true) {
    return;
}

$ownkeyRejectEddLicenseRequest = static function (): void {
    wp_send_json(['success' => false, 'license' => 'failed'], 410);
};

foreach (['activate_license', 'deactivate_license', 'check_license', 'get_version'] as $ownkeyEddAction) {
    add_action('edd_' . $ownkeyEddAction, $ownkeyRejectEddLicenseRequest, 0, 0);
}
