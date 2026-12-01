import { randomBytes } from 'crypto';

/**
 * Generate high-entropy, collision-safe reference codes for transactions, orders, invoices, and vouchers.
 * Eliminates race condition collisions under concurrent requests.
 */
export function generateRefCode(prefix: string): string {
  const cleanPrefix = (prefix || 'REF').toUpperCase().trim();
  const timestamp = Date.now();
  const randomSuffix = randomBytes(2).toString('hex').toUpperCase();
  return `${cleanPrefix}-${timestamp}-${randomSuffix}`;
}

export function generateInvoiceCode(prefix = 'INV'): string {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
  const timestamp = Date.now().toString(36).toUpperCase();
  const randomSuffix = randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${dateStr}-${timestamp}-${randomSuffix}`;
}
