import { IsString, IsNotEmpty, IsOptional, IsEmail, IsBoolean, IsNumber, Min, IsEnum } from 'class-validator';
import { Gender } from '@prisma/client';

export class CreateCustomerDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  address?: string;

  @IsBoolean()
  @IsOptional()
  whatsappConsent?: boolean;

  @IsString()
  @IsOptional()
  allergies?: string;

  @IsString()
  @IsOptional()
  chronicConditions?: string;

  @IsNumber()
  @Min(0)
  @IsOptional()
  creditLimit?: number;

  @IsNumber()
  @Min(0)
  @IsOptional()
  age?: number;

  @IsEnum(Gender)
  @IsOptional()
  gender?: Gender;

  @IsString()
  @IsOptional()
  birthday?: string;

  @IsString()
  @IsOptional()
  dob?: string;

  @IsNumber()
  @IsOptional()
  discountTier?: number;

  @IsBoolean()
  @IsOptional()
  hasWhatsapp?: boolean;

  @IsString()
  @IsOptional()
  whatsappNumber?: string;

  @IsString()
  @IsOptional()
  district?: string;

  @IsString()
  @IsOptional()
  city?: string;

  @IsString()
  @IsOptional()
  familyMemberName?: string;

  @IsString()
  @IsOptional()
  familyMemberPhone?: string;

  @IsBoolean()
  @IsOptional()
  medicineReminderConsent?: boolean;
}
