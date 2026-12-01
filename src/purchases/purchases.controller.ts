import { Controller, Post, Body, Get, Param, Patch, Query, Delete, UseGuards, BadRequestException } from '@nestjs/common';
import { PurchasesService } from './purchases.service';
import { CreatePurchaseOrderDto } from './dto/create-po.dto';
import { SavePurchaseOrderDraftDto } from './dto/save-draft.dto';
import { ReceiveGoodsDto } from './dto/receive-grn.dto';
import { SaveGrnDraftDto } from './dto/save-grn-draft.dto';
import { RecordPurchasePaymentDto, CreatePurchaseReturnDto } from './dto/purchase-actions.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PurchaseStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('purchases')
export class PurchasesController {
  constructor(private readonly purchasesService: PurchasesService) {}

  @Post()
  @RequirePermissions('purchases.receive_grn')
  async createPurchase(
    @CurrentUser('sub') userId: string,
    @Body() dto: Record<string, any>
  ) {
    const isGrn = Boolean(
      dto?.supplierInvoiceNo ||
        dto?.invoiceReference ||
        (dto?.items && Array.isArray(dto.items) && dto.items[0]?.batchNumber)
    );
    const targetCls = isGrn ? ReceiveGoodsDto : CreatePurchaseOrderDto;
    const instance = plainToInstance(targetCls as any, dto, { enableImplicitConversion: true });
    const errors = await validate(instance as object, {
      whitelist: true,
      forbidNonWhitelisted: true
    });
    if (errors.length > 0) {
      throw new BadRequestException(errors.flatMap((e) => Object.values(e.constraints || {})));
    }
    if (isGrn) {
      return await this.purchasesService.receiveGoods(userId, instance as ReceiveGoodsDto);
    }
    return await this.purchasesService.createPurchaseOrder(userId, instance as CreatePurchaseOrderDto);
  }

  @Post(':id/receive')
  @RequirePermissions('purchases.receive_grn')
  async receivePurchase(
    @Param('id') purchaseId: string,
    @CurrentUser('sub') userId: string,
    @Body() dto: ReceiveGoodsDto
  ) {
    dto.purchaseOrderId = purchaseId;
    return await this.purchasesService.receiveGoods(userId, dto);
  }

  @Post('orders')
  @RequirePermissions('purchases.order_create')
  async createPO(
    @CurrentUser('sub') userId: string,
    @Body() dto: CreatePurchaseOrderDto
  ) {
    return await this.purchasesService.createPurchaseOrder(userId, dto);
  }

  @Post('orders/draft')
  @RequirePermissions('purchases.order_create')
  async saveDraft(
    @CurrentUser('sub') userId: string,
    @Body() dto: SavePurchaseOrderDraftDto
  ) {
    return await this.purchasesService.saveDraft(userId, dto);
  }

  @Get('orders/drafts')
  @RequirePermissions('purchases.view')
  async getDrafts() {
    return await this.purchasesService.findAllDrafts();
  }

  @Get('orders/drafts/:id')
  @RequirePermissions('purchases.view')
  async getDraftById(@Param('id') id: string) {
    return await this.purchasesService.findDraftById(id);
  }

  @Delete('orders/drafts/:id')
  @RequirePermissions('purchases.order_create')
  async deleteDraft(@Param('id') id: string) {
    return await this.purchasesService.deleteDraft(id);
  }

  @Patch(':id/approve')
  @RequirePermissions('purchases.order_create')
  async approvePO(
    @Param('id') id: string,
    @CurrentUser('sub') userId: string
  ) {
    return await this.purchasesService.approvePO(id, userId);
  }

  @Patch(':id/cancel')
  @RequirePermissions('purchases.order_create')
  async cancelPO(
    @Param('id') id: string,
    @CurrentUser('sub') userId: string,
    @Body('reason') reason?: string
  ) {
    return await this.purchasesService.cancelPO(id, userId, reason);
  }

  @Post(':id/payments')
  @RequirePermissions('purchases.receive_grn')
  async recordPayment(
    @Param('id') purchaseId: string,
    @CurrentUser('sub') userId: string,
    @Body() body: RecordPurchasePaymentDto
  ) {
    return await this.purchasesService.recordPayment(purchaseId, userId, body);
  }

  @Post('returns')
  @RequirePermissions('purchases.receive_grn')
  async createReturn(
    @CurrentUser('sub') userId: string,
    @Body() body: CreatePurchaseReturnDto
  ) {
    return await this.purchasesService.createReturn(userId, body);
  }

  @Get('returns')
  @RequirePermissions('purchases.view')
  async findAllReturns() {
    return await this.purchasesService.findAllReturns();
  }

  @Post('grn')
  @RequirePermissions('purchases.receive_grn')
  async receiveGoods(
    @CurrentUser('sub') userId: string,
    @Body() dto: ReceiveGoodsDto
  ) {
    return await this.purchasesService.receiveGoods(userId, dto);
  }

  @Post('grn/draft')
  @RequirePermissions('purchases.receive_grn')
  async saveGrnDraft(
    @CurrentUser('sub') userId: string,
    @Body() dto: SaveGrnDraftDto
  ) {
    return await this.purchasesService.saveGrnDraft(userId, dto);
  }

  @Get('grn/drafts')
  @RequirePermissions('purchases.view')
  async getGrnDrafts() {
    return await this.purchasesService.findAllGrnDrafts();
  }

  @Get('grn/drafts/:id')
  @RequirePermissions('purchases.view')
  async getGrnDraftById(@Param('id') id: string) {
    return await this.purchasesService.findGrnDraftById(id);
  }

  @Delete('grn/drafts/:id')
  @RequirePermissions('purchases.receive_grn')
  async deleteGrnDraft(@Param('id') id: string) {
    return await this.purchasesService.deleteGrnDraft(id);
  }

  @Get()
  @RequirePermissions('purchases.view')
  async findAll(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('status') status?: PurchaseStatus
  ) {
    return await this.purchasesService.findAll(+page, +limit, status);
  }
}

