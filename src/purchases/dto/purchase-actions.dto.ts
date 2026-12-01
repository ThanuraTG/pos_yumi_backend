import { IsString, IsNotEmpty, IsOptional, IsNumber, Min, IsEnum, IsArray, ArrayMinSize, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { SupplierPayMethod } from '@prisma/client';

export class RecordPurchasePaymentDto {
  @IsNumber()
  @Min(0.01, { message: 'Payment amount must be greater than zero' })
  amount: number;

  @IsEnum(SupplierPayMethod)
  paymentMethod: SupplierPayMethod;

  @IsString()
  @IsOptional()
  paymentReference?: string;
}

export class PurchaseReturnItemInputDto {
  @IsString()
  @IsNotEmpty()
  batchId: string;

  @IsNumber()
  @Min(0.001, { message: 'Return quantity must be greater than zero' })
  quantity: number;

  @IsNumber()
  @Min(0)
  unitCost: number;

  @IsString()
  @IsOptional()
  reason?: string;
}

export class CreatePurchaseReturnDto {
  @IsString()
  @IsNotEmpty()
  supplierId: string;

  @IsString()
  @IsOptional()
  purchaseId?: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Items array must have at least one return item' })
  @ValidateNested({ each: true })
  @Type(() => PurchaseReturnItemInputDto)
  items: PurchaseReturnItemInputDto[];

  @IsString()
  @IsOptional()
  notes?: string;
}
