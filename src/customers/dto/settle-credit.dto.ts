import { IsNumber, Min, IsString, IsOptional } from 'class-validator';

export class SettleCreditDto {
  @IsNumber()
  @Min(0.01, { message: 'Settlement amount must be greater than zero' })
  amount: number;

  @IsString()
  @IsOptional()
  paymentMethod?: string;

  @IsString()
  @IsOptional()
  notes?: string;
}
