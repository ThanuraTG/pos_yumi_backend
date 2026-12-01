import { Controller, Get, Patch, Post, Body, Param, UseGuards, BadRequestException } from '@nestjs/common';
import { SettingsService } from './settings.service';
import { CreateBackupDto } from './dto/settings.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { Public } from '../common/decorators/public.decorator';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('settings')
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get('public')
  @Public()
  async getPublicSettings() {
    return await this.settingsService.getPublicSettings();
  }

  @Get()
  @RequirePermissions('settings.manage')
  async getSettings() {
    return await this.settingsService.getAllSettings();
  }

  @Patch()
  @RequirePermissions('settings.manage')
  async updateSettings(@Body() body: Record<string, any>) {
    const data = body?.settings && typeof body.settings === 'object' ? body.settings : body;
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
      throw new BadRequestException('Invalid settings payload: expected a non-empty key-value object');
    }
    const forbiddenKeys = Object.keys(data).filter(
      (k) => k === 'SYSTEM_BACKUP_CATALOG' || k.startsWith('PO_DRAFT_META_') || k.startsWith('GRN_DRAFT_META_')
    );
    if (forbiddenKeys.length > 0) {
      throw new BadRequestException(`Cannot directly overwrite internal system keys: ${forbiddenKeys.join(', ')}`);
    }
    return await this.settingsService.updateBulk(data);
  }

  @Get('security/status')
  @RequirePermissions('settings.manage')
  async getSecurityStatus() {
    return await this.settingsService.getSecurityStatus();
  }

  @Get('backups')
  @RequirePermissions('settings.manage')
  async getBackups() {
    return await this.settingsService.getBackups();
  }

  @Post('backups')
  @RequirePermissions('settings.manage')
  async createBackup(@Body() body: CreateBackupDto) {
    return await this.settingsService.createBackup(body?.type || 'MANUAL');
  }

  @Post('backups/:id/verify')
  @RequirePermissions('settings.manage')
  async verifyBackup(@Param('id') id: string) {
    return await this.settingsService.verifyBackup(id);
  }

  @Post('backups/:id/restore')
  @RequirePermissions('settings.manage')
  async restoreBackup(@Param('id') id: string) {
    return await this.settingsService.restoreBackup(id);
  }
}
