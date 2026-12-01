import { IsString, IsNotEmpty, IsOptional, IsBoolean, IsArray, ArrayMinSize } from 'class-validator';

export class CreateGenericDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsOptional()
  therapeuticClass?: string;

  @IsString()
  @IsOptional()
  notes?: string;
}

export class UpdateGenericDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  therapeuticClass?: string;

  @IsString()
  @IsOptional()
  notes?: string;
}

export class CreateManufacturerDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsOptional()
  country?: string;

  @IsString()
  @IsOptional()
  contactPhone?: string;
}

export class UpdateManufacturerDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  country?: string;

  @IsString()
  @IsOptional()
  contactPhone?: string;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}

export class BulkImportDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Items array must contain at least one item' })
  items: any[];
}
