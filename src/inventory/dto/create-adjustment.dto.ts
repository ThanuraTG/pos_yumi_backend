import { IsEnum, IsString, IsOptional, IsArray, ArrayMinSize, ValidateNested, IsNotEmpty, IsNumber, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { AdjustmentReason } from '@prisma/client';

export class AdjustmentItemDto {
  @IsString()
  @IsNotEmpty()
  batchId: string;

  @IsNumber()
  @Min(0, { message: 'Physical quantity must be 0 or greater' })
  physicalQuantity: number;
}

export class CreateAdjustmentDto {
  @IsEnum(AdjustmentReason)
  reason: AdjustmentReason;

  @IsString()
  @IsOptional()
  notes?: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Adjustment must contain at least one item' })
  @ValidateNested({ each: true })
  @Type(() => AdjustmentItemDto)
  items: AdjustmentItemDto[];
}
