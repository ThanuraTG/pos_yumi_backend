import { IsNumber, Min, IsString, IsOptional } from 'class-validator';

export class CashDropDto {
  @IsNumber()
  @Min(0.01, { message: 'Cash drop amount must be greater than zero' })
  amount: number;

  @IsString()
  @IsOptional()
  notes?: string;
}
