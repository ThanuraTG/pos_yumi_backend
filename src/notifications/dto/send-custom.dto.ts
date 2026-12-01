import { IsString, IsNotEmpty, IsOptional, IsBoolean } from 'class-validator';

export class SendCustomNotificationDto {
  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsOptional()
  templateName?: string;

  @IsString()
  @IsOptional()
  customerId?: string;

  @IsString()
  @IsOptional()
  customText?: string;

  @IsOptional()
  params?: any;

  @IsBoolean()
  @IsOptional()
  isTransactional?: boolean;
}
