<?php

if (PHP_SAPI !== 'cli' || !defined('WP_CLI') || !WP_CLI) {
    exit(1);
}

final class Ownkey_Edd_Export_Error extends RuntimeException {}

function ownkey_edd_rows($sql) {
    global $wpdb;
    $rows = $wpdb->get_results($sql, ARRAY_A);
    if ($wpdb->last_error !== '' || !is_array($rows)) {
        throw new Ownkey_Edd_Export_Error('Could not read the EDD export tables. Check that the database upgrades are complete.');
    }
    return array_map(function ($row) {
        return array_map(function ($value) {
            return $value === null ? null : (string) $value;
        }, $row);
    }, $rows);
}

function ownkey_edd_query($sql) {
    global $wpdb;
    if ($wpdb->query($sql) === false) {
        throw new Ownkey_Edd_Export_Error('Could not open or close a read-only database snapshot.');
    }
}

function ownkey_edd_limits($id, $licenses, $overrides, $products, &$limits, &$visiting) {
    if (array_key_exists($id, $limits)) {
        return $limits[$id];
    }
    if (isset($visiting[$id])) {
        throw new Ownkey_Edd_Export_Error('A bundle has a circular license parent reference.');
    }
    $visiting[$id] = true;
    $license = $licenses[$id];
    $parent = $license['parent'];
    $product = $products[$license['download_id']] ?? null;
    $price = $license['price_id'];

    if (array_key_exists($id, $overrides)) {
        $limit = (string) (int) $overrides[$id];
    } elseif (isset($licenses[$parent])) {
        $inherited = ownkey_edd_limits($parent, $licenses, $overrides, $products, $limits, $visiting);
        $limit = $inherited === null ? null : (string) abs((int) $inherited);
    } elseif ($product === null) {
        $limit = null;
    } elseif ($price === null || $price === '' || empty($product['_variable_pricing'])) {
        $limit = (string) abs((int) ($product['_edd_sl_limit'] ?? 0));
    } else {
        $value = $product['edd_variable_prices'][$price]['license_limit'] ?? 0;
        $limit = (string) (is_numeric($value) ? abs((int) $value) : 0);
    }

    unset($visiting[$id]);
    return $limits[$id] = $limit;
}

function ownkey_edd_snapshot($prefix) {
    global $wpdb;
    $license_table = "`{$prefix}edd_licenses`";
    $meta_table = "`{$prefix}edd_licensemeta`";
    $order_table = "`{$prefix}edd_orders`";
    $item_table = "`{$prefix}edd_order_items`";
    $posts = "`{$prefix}posts`";
    $upgrades = (array) get_option('edd_completed_upgrades', []);
    $legacy_licenses = ownkey_edd_rows("SELECT ID FROM $posts WHERE post_type = 'edd_license' LIMIT 1");
    if (get_option('edd_sl_is_migrating_licenses') ||
        ($legacy_licenses && (!in_array('migrate_licenses', $upgrades, true) ||
                              !in_array('migrate_license_parent_child', $upgrades, true)))) {
        throw new Ownkey_Edd_Export_Error('Complete the Software Licensing license and bundle migrations before exporting.');
    }
    if (!in_array('migrate_orders', $upgrades, true) &&
        ownkey_edd_rows("SELECT ID FROM $posts WHERE post_type = 'edd_payment' LIMIT 1")) {
        throw new Ownkey_Edd_Export_Error('Complete the EDD 3.x order migration before exporting.');
    }

    $licenses = ownkey_edd_rows("SELECT id, license_key, status, download_id, price_id, payment_id, cart_index,
        date_created, expiration, parent, customer_id, user_id FROM $license_table ORDER BY id");
    $meta_columns = array_map('strtolower', array_column(ownkey_edd_rows("SHOW COLUMNS FROM $meta_table"), 'Field'));
    $meta_license_fields = array_values(array_intersect(['license_id', 'edd_license_id'], $meta_columns));
    if (count($meta_license_fields) !== 1) {
        throw new Ownkey_Edd_Export_Error('An unambiguous EDD license metadata reference could not be found.');
    }
    $meta_license_id = $meta_license_fields[0];
    $license_meta = ownkey_edd_rows("SELECT m.meta_id AS id, m.$meta_license_id AS license_id, m.meta_key, m.meta_value
        FROM $meta_table m JOIN $license_table l ON l.id = m.$meta_license_id ORDER BY m.meta_id");
    $activation_table = "`{$prefix}edd_license_activations`";
    $activation_columns = array_map('strtolower', array_column(ownkey_edd_rows("SHOW COLUMNS FROM $activation_table"), 'Field'));
    $activation_id_fields = array_values(array_intersect(['site_id', 'id'], $activation_columns));
    if (count($activation_id_fields) !== 1) {
        throw new Ownkey_Edd_Export_Error('An unambiguous EDD activation identifier could not be found.');
    }
    $activation_id = $activation_id_fields[0];
    $activations = ownkey_edd_rows("SELECT a.$activation_id AS id, a.license_id, a.site_name, a.activated, a.is_local
        FROM $activation_table a JOIN $license_table l ON l.id = a.license_id ORDER BY a.$activation_id");

    $products = [];
    foreach (ownkey_edd_rows("SELECT p.ID AS download_id, m.meta_key, m.meta_value
        FROM $posts p LEFT JOIN `{$prefix}postmeta` m
        ON m.post_id = p.ID AND m.meta_key IN ('_edd_sl_limit', '_variable_pricing', 'edd_variable_prices')
        WHERE p.post_type = 'download' AND p.ID IN (SELECT download_id FROM $license_table)
        ORDER BY p.ID, m.meta_id") as $row) {
        $product_id = $row['download_id'];
        $products[$product_id] = $products[$product_id] ?? [];
        $key = $row['meta_key'];
        if ($key !== null && !array_key_exists($key, $products[$product_id])) {
            $value = $row['meta_value'];
            if ($key === 'edd_variable_prices' && is_serialized($value)) {
                $value = @unserialize(trim($value), ['allowed_classes' => false]);
                if (!is_array($value)) {
                    throw new Ownkey_Edd_Export_Error('An EDD variable price record could not be read.');
                }
            }
            $products[$product_id][$key] = $value;
        }
    }

    $overrides = [];
    foreach ($license_meta as $row) {
        if ($row['meta_key'] === '_edd_sl_limit' && !array_key_exists($row['license_id'], $overrides)) {
            $overrides[$row['license_id']] = $row['meta_value'];
        }
    }
    $by_id = array_column($licenses, null, 'id');
    $limits = [];
    $visiting = [];
    foreach ($licenses as &$license) {
        if (!preg_match('/\A[0-9a-fA-F]{32}\z/', $license['license_key'])) {
            throw new Ownkey_Edd_Export_Error('A license key does not have the supported 32-hex format.');
        }
        $license['activation_limit'] = ownkey_edd_limits($license['id'], $by_id, $overrides, $products, $limits, $visiting);
    }
    unset($license);

    $linked_payments = "SELECT payment_id FROM $license_table WHERE payment_id > 0
        UNION SELECT CAST(m.meta_value AS UNSIGNED) FROM $meta_table m JOIN $license_table l ON l.id = m.$meta_license_id
        WHERE m.meta_key = '_edd_sl_payment_id' AND m.meta_value REGEXP '^[1-9][0-9]*$'";
    $linked_orders = "SELECT id FROM $order_table WHERE id IN ($linked_payments) OR parent IN ($linked_payments)";
    $orders = ownkey_edd_rows("SELECT id, parent, order_number, type, status, customer_id, email, gateway, mode, currency,
        subtotal, discount, tax, total, date_created, date_completed
        FROM $order_table WHERE id IN ($linked_orders) ORDER BY id");
    $order_items = ownkey_edd_rows("SELECT id, order_id, product_id, product_name, price_id, cart_index, type, status,
        quantity, subtotal, discount, tax, total FROM $item_table WHERE order_id IN ($linked_orders) ORDER BY id");
    $order_meta = ownkey_edd_rows("SELECT meta_id AS id, edd_order_id AS order_id, meta_key, meta_value
        FROM `{$prefix}edd_ordermeta` WHERE edd_order_id IN ($linked_orders)
        AND meta_key IN ('_edd_sl_upgraded_payment_id', '_edd_sl_upgraded_to_payment_id', '_edd_payment_transaction_id')
        ORDER BY meta_id");
    $order_item_meta = ownkey_edd_rows("SELECT meta_id AS id, edd_order_item_id AS order_item_id, meta_key, meta_value
        FROM `{$prefix}edd_order_itemmeta` WHERE edd_order_item_id IN (SELECT id FROM $item_table WHERE order_id IN ($linked_orders))
        AND meta_key IN ('_option_is_renewal', '_option_is_upgrade', '_option_license_id') ORDER BY meta_id");
    $transactions = ownkey_edd_rows("SELECT id, object_id AS order_id, transaction_id, gateway, status, total, date_created
        FROM `{$prefix}edd_order_transactions` WHERE object_type = 'order' AND object_id IN ($linked_orders) ORDER BY id");

    $subscription_name = $prefix . 'edd_subscriptions';
    $subscription_table = "`$subscription_name`";
    $subscriptions = null;
    $subscription_customers = '';
    if (ownkey_edd_rows($wpdb->prepare('SHOW TABLES LIKE %s', $wpdb->esc_like($subscription_name)))) {
        $columns = array_column(ownkey_edd_rows("SHOW COLUMNS FROM $subscription_table"), 'Field');
        $optional = [];
        foreach (['price_id', 'currency', 'transaction_id', 'recurring_tax_amount'] as $column) {
            $optional[] = in_array($column, $columns, true) ? $column : "NULL AS $column";
        }
        $extra_columns = implode(', ', $optional);
        $subscription_scope = "FROM $subscription_table WHERE parent_payment_id IN ($linked_payments)";
        $subscriptions = ownkey_edd_rows("SELECT id, customer_id, product_id, parent_payment_id, profile_id, gateway,
            status, period, bill_times, initial_amount, recurring_amount, created, expiration, $extra_columns
            $subscription_scope ORDER BY id");
        $subscription_customers = " UNION SELECT customer_id $subscription_scope";
    }

    $customers = ownkey_edd_rows("SELECT id, user_id, email, name,
        NULLIF(LEFT(date_created, 10), '0000-00-00') AS created_on FROM `{$prefix}edd_customers`
        WHERE id IN (SELECT customer_id FROM $license_table
            UNION SELECT customer_id FROM $order_table WHERE id IN ($linked_orders)$subscription_customers)
        ORDER BY id");

    return [
        'format' => 'ownkey.edd',
        'version' => 1,
        'source' => [
            'home' => (string) get_option('home'),
            'timezone' => wp_timezone_string(),
            'edd_version' => get_option('edd_version') ?: null,
            'software_licensing_version' => get_option('edd_sl_version') ?: null,
        ],
        'licenses' => $licenses,
        'license_meta' => $license_meta,
        'activations' => $activations,
        'customers' => $customers,
        'orders' => $orders,
        'order_items' => $order_items,
        'order_meta' => $order_meta,
        'order_item_meta' => $order_item_meta,
        'transactions' => $transactions,
        'subscriptions' => $subscriptions,
    ];
}

global $wpdb;
if (!isset($wpdb)) {
    fwrite(STDERR, "Load WordPress before exporting EDD data.\n");
    exit(1);
}
$wpdb->suppress_errors(true);
try {
    $prefix = $wpdb->prefix;
    if (!preg_match('/\A[A-Za-z0-9_]+\z/', $prefix)) {
        throw new Ownkey_Edd_Export_Error('The WordPress table prefix is unsupported.');
    }
    $connection = ownkey_edd_rows('SELECT CONNECTION_ID() AS id');
    ownkey_edd_query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    ownkey_edd_query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    $snapshot = ownkey_edd_snapshot($prefix);
    if ($connection !== ownkey_edd_rows('SELECT CONNECTION_ID() AS id')) {
        throw new Ownkey_Edd_Export_Error('The database connection changed during export. Run the export again.');
    }
    ownkey_edd_query('COMMIT');
    $json = json_encode($snapshot, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    if ($json === false) {
        throw new Ownkey_Edd_Export_Error('The EDD export contains text that cannot be encoded as UTF-8 JSON.');
    }
} catch (Throwable $error) {
    $wpdb->query('ROLLBACK');
    $message = $error instanceof Ownkey_Edd_Export_Error ? $error->getMessage() : 'Could not export EDD data.';
    fwrite(STDERR, $message . "\n");
    exit(1);
}

$json .= "\n";
if (@fwrite(STDOUT, $json) !== strlen($json)) {
    fwrite(STDERR, "Could not write the complete EDD export.\n");
    exit(1);
}
