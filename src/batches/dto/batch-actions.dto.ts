import { IsString, IsNotEmpty, IsNumber, Min, IsOptional, IsEnum } from 'class-validator';
import { BatchStatus } from '@prisma/client';

export class ReturnToSupplierDto {
  @IsString()
  @IsNotEmpty()
  batchId: string;

  @IsNumber()
  @Min(0.001, { message: 'Return quantity must be greater than zero' })
  quantity: number;

  @IsString()
  @IsNotEmpty({ message: 'Return reason is required' })
  reason: string;
}

export class UpdateBatchDto {
  @IsNumber()
  @Min(0)
  @IsOptional()
  sellingPrice?: number;

  @IsNumber()
  @Min(0)
  @IsOptional()
  costPrice?: number;

  @IsNumber()
  @Min(0)
  @IsOptional()
  wholesalePrice?: number;

  @IsNumber()
  @Min(0)
  @IsOptional()
  quantityOnHand?: number;

  @IsEnum(BatchStatus)
  @IsOptional()
  status?: BatchStatus;

  @IsString()
  @IsOptional()
  rackLocation?: string;

  @IsString()
  @IsOptional()
  warehouseLocation?: string;

  @IsString()
  @IsOptional()
  storageCondition?: string;

  @IsNumber()
  @Min(0)
  @IsOptional()
  reorderLevel?: number;

  @IsString()
  @IsOptional()
  batchNumber?: string;

  @IsOptional()
  mfgDate?: string | Date;

  @IsOptional()
  expiryDate?: string | Date;

  @IsString()
  @IsOptional()
  reason?: string;
}
