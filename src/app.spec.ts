import { parseBigInt } from './common/utils/parse-id.util';
import { generateRefCode } from './common/utils/code-generator.util';

describe('PharmaSys Core Utilities', () => {
  describe('parseBigInt', () => {
    it('should parse valid string numeric ids into BigInt', () => {
      expect(parseBigInt('123')).toBe(BigInt(123));
      expect(parseBigInt(456)).toBe(BigInt(456));
      expect(parseBigInt(BigInt(789))).toBe(BigInt(789));
    });

    it('should throw BadRequestException on non-numeric or invalid input', () => {
      expect(() => parseBigInt('abc')).toThrow();
      expect(() => parseBigInt('')).toThrow();
      expect(() => parseBigInt(null)).toThrow();
      expect(() => parseBigInt(undefined)).toThrow();
    });
  });

  describe('generateRefCode', () => {
    it('should generate formatted sequential or timestamped code with prefix', () => {
      const code = generateRefCode('PO');
      expect(code).toBeDefined();
      expect(code.startsWith('PO-')).toBe(true);
    });
  });
});
