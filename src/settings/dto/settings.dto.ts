import { IsObject, IsNotEmpty, IsString, IsOptional } from 'class-validator';

export class UpdateSettingsDto {
  @IsObject()
  @IsNotEmpty()
  settings: Record<string, string>;
}

export class CreateBackupDto {
  @IsString()
  @IsOptional()
  type?: string;
}
