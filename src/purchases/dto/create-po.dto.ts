import { Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
  ArrayMinSize
} from 'class-validator';

export class PoItemInputDto {
  @IsNotEmpty()
  @IsString()
  medicineId: string;

  @IsOptional()
  @IsNumber()
  @Min(0.001)
  orderedQuantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.001)
  quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  estimatedUnitCost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  unitCost?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class CreatePurchaseOrderDto {
  @IsOptional()
  @IsString()
  draftId?: string;

  @IsNotEmpty()
  @IsString()
  supplierId: string;

  @IsOptional()
  @IsDateString()
  expectedDeliveryDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsNotEmpty()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PoItemInputDto)
  items: PoItemInputDto[];
}

export { SavePurchaseOrderDraftDto } from './save-draft.dto';

