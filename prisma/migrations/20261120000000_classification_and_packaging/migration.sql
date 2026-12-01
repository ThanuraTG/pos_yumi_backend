-- Migration: Add Classification Masters, Units, Medicine Packaging, and Missing Batch Relation

-- 1. Alter categories table
ALTER TABLE `categories` ADD COLUMN `image_url` VARCHAR(255) NULL;

-- 2. Create sub_categories table
CREATE TABLE `sub_categories` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `category_id` BIGINT UNSIGNED NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `code` VARCHAR(50) NOT NULL,
    `description` TEXT NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `sub_categories_category_id_code_key`(`category_id`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `sub_categories` ADD CONSTRAINT `sub_categories_category_id_fkey` FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. Create dosage_forms master table
CREATE TABLE `dosage_forms` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(100) NOT NULL,
    `category_group` VARCHAR(50) NOT NULL,
    `description` TEXT NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `dosage_forms_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 4. Create selling_units master table
CREATE TABLE `selling_units` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(50) NOT NULL,
    `abbreviation` VARCHAR(20) NOT NULL,
    `unit_type` VARCHAR(30) NOT NULL DEFAULT 'COUNT',
    `allow_decimals` BOOLEAN NOT NULL DEFAULT false,
    `description` TEXT NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `selling_units_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 5. Create purchase_units master table
CREATE TABLE `purchase_units` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(50) NOT NULL,
    `abbreviation` VARCHAR(20) NOT NULL,
    `description` TEXT NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `purchase_units_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 6. Create medicine_packaging table
CREATE TABLE `medicine_packaging` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `medicine_id` BIGINT UNSIGNED NOT NULL,
    `purchase_unit_id` BIGINT UNSIGNED NULL,
    `purchase_unit_name` VARCHAR(50) NOT NULL,
    `pack_size` VARCHAR(100) NOT NULL,
    `conversion_factor` DECIMAL(12, 3) NOT NULL,
    `base_unit_name` VARCHAR(50) NOT NULL,
    `selling_unit_id` BIGINT UNSIGNED NULL,
    `selling_unit_name` VARCHAR(50) NOT NULL,
    `is_default` BOOLEAN NOT NULL DEFAULT true,
    `notes` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    INDEX `medicine_packaging_medicine_id_idx`(`medicine_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `medicine_packaging` ADD CONSTRAINT `medicine_packaging_medicine_id_fkey` FOREIGN KEY (`medicine_id`) REFERENCES `medicines`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `medicine_packaging` ADD CONSTRAINT `medicine_packaging_purchase_unit_id_fkey` FOREIGN KEY (`purchase_unit_id`) REFERENCES `purchase_units`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `medicine_packaging` ADD CONSTRAINT `medicine_packaging_selling_unit_id_fkey` FOREIGN KEY (`selling_unit_id`) REFERENCES `selling_units`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- 7. Add columns & foreign keys to medicines
ALTER TABLE `medicines`
    ADD COLUMN `sub_category_id` BIGINT UNSIGNED NULL,
    ADD COLUMN `dosage_form_id` BIGINT UNSIGNED NULL,
    ADD COLUMN `generic_id` BIGINT UNSIGNED NULL,
    ADD COLUMN `purchase_unit` VARCHAR(50) NULL,
    ADD COLUMN `max_stock_level` DECIMAL(12, 3) NULL,
    ADD COLUMN `wholesale_price` DECIMAL(12, 2) NULL,
    ADD COLUMN `mrp` DECIMAL(12, 2) NULL;

ALTER TABLE `medicines` ADD CONSTRAINT `medicines_sub_category_id_fkey` FOREIGN KEY (`sub_category_id`) REFERENCES `sub_categories`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `medicines` ADD CONSTRAINT `medicines_dosage_form_id_fkey` FOREIGN KEY (`dosage_form_id`) REFERENCES `dosage_forms`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `medicines` ADD CONSTRAINT `medicines_generic_id_fkey` FOREIGN KEY (`generic_id`) REFERENCES `generic_molecules`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- 8. Add Foreign Key relation between purchase_return_items and medicine_batches
ALTER TABLE `purchase_return_items` ADD CONSTRAINT `purchase_return_items_batch_id_fkey` FOREIGN KEY (`batch_id`) REFERENCES `medicine_batches`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
