ALTER TABLE `products` ADD `install_instructions` text;
--> statement-breakpoint
UPDATE products
SET install_instructions = CASE kind
  WHEN 'plugin' THEN 'In WordPress, go to Plugins → Add New Plugin → Upload Plugin. Upload the ZIP and activate the plugin.'
  WHEN 'theme' THEN 'Open your site''s theme settings, upload the ZIP, and activate the theme.'
  ELSE 'Unzip the download and follow the product’s installation instructions.'
END
WHERE install_instructions IS NULL;
