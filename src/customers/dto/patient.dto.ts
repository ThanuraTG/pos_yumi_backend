import { IsString, IsNotEmpty, IsOptional, IsNumber, Min, IsEnum } from 'class-validator';
import { Gender } from '@prisma/client';

export class CreatePatientDto {
  @IsString()
  @IsNotEmpty()
  fullName: string;

  @IsNumber()
  @Min(0)
  @IsOptional()
  age?: number;

  @IsString()
  @IsOptional()
  dob?: string;

  @IsString()
  @IsOptional()
  birthday?: string;

  @IsEnum(Gender)
  @IsOptional()
  gender?: Gender;

  @IsString()
  @IsOptional()
  knownAllergies?: string;

  @IsString()
  @IsOptional()
  chronicConditions?: string;
}

export class UpdatePatientDto {
  @IsString()
  @IsOptional()
  fullName?: string;

  @IsNumber()
  @Min(0)
  @IsOptional()
  age?: number;

  @IsString()
  @IsOptional()
  dob?: string;

  @IsString()
  @IsOptional()
  birthday?: string;

  @IsEnum(Gender)
  @IsOptional()
  gender?: Gender;

  @IsString()
  @IsOptional()
  knownAllergies?: string;

  @IsString()
  @IsOptional()
  chronicConditions?: string;
}
