import { BadRequestException, PipeTransform, Injectable, ArgumentMetadata } from '@nestjs/common';

/**
 * Safely parse any string or number into a BigInt.
 * Throws a clean BadRequestException (400) if non-numeric or invalid.
 */
export function parseBigInt(val: any, fieldName = 'id'): bigint {
  if (val === null || val === undefined || val === '') {
    throw new BadRequestException(`${fieldName} is required`);
  }
  if (typeof val === 'bigint') return val;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) {
    throw new BadRequestException(`Invalid ${fieldName}: '${str}' must be a numeric integer`);
  }
  try {
    return BigInt(str);
  } catch {
    throw new BadRequestException(`Invalid ${fieldName}: '${str}' cannot be converted to BigInt`);
  }
}

@Injectable()
export class ParseBigIntPipe implements PipeTransform<string, bigint> {
  transform(value: string, metadata: ArgumentMetadata): bigint {
    return parseBigInt(value, metadata.data || 'id');
  }
}

export function parseValidDate(val: any, fieldName = 'date'): Date {
  if (val === null || val === undefined || val === '') {
    throw new BadRequestException(`${fieldName} is required`);
  }
  const d = val instanceof Date ? val : new Date(val);
  if (isNaN(d.getTime())) {
    throw new BadRequestException(`Invalid ${fieldName}: '${val}' is not a valid date`);
  }
  return d;
}

export function normalizePagination(
  rawPage: any,
  rawLimit: any,
  defaultLimit = 20,
  maxLimit = 1000
): { page: number; limit: number; skip: number } {
  const parsedPage = parseInt(String(rawPage ?? '1'), 10);
  const parsedLimit = parseInt(String(rawLimit ?? defaultLimit), 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, maxLimit)
      : defaultLimit;
  return { page, limit, skip: (page - 1) * limit };
}
