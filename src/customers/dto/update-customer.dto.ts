import { IsString, IsOptional, IsEmail, IsBoolean, IsNumber, Min, IsEnum } from 'class-validator';
import { Gender, CustomerStatus } from '@prisma/client';

export class UpdateCustomerDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  address?: string;

  @IsString()
  @IsOptional()
  district?: string;

  @IsString()
  @IsOptional()
  city?: string;

  @IsEnum(Gender)
  @IsOptional()
  gender?: Gender;

  @IsString()
  @IsOptional()
  birthday?: string;

  @IsBoolean()
  @IsOptional()
  hasWhatsapp?: boolean;

  @IsString()
  @IsOptional()
  whatsappNumber?: string;

  @IsBoolean()
  @IsOptional()
  whatsappConsent?: boolean;

  @IsBoolean()
  @IsOptional()
  medicineReminderConsent?: boolean;

  @IsString()
  @IsOptional()
  familyMemberName?: string;

  @IsString()
  @IsOptional()
  familyMemberPhone?: string;

  @IsEnum(CustomerStatus)
  @IsOptional()
  status?: CustomerStatus;

  @IsNumber()
  @Min(0)
  @IsOptional()
  creditLimit?: number;

  @IsString()
  @IsOptional()
  allergies?: string;

  @IsString()
  @IsOptional()
  chronicConditions?: string;
}
