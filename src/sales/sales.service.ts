import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { CreateSaleDto } from './dto/create-sale.dto';
import { CreateSalesReturnDto } from './dto/sales-return.dto';
import { SyncOfflineSalesDto } from './dto/sync-offline.dto';
import {
  SaleStatus,
  MovementType,
  RestockStatus,
  BatchStatus,
  PrescriptionStatus,
  PaymentStatus,
  PaymentMethod,
  RefundMethod,
  Prisma
} from '@prisma/client';
import { generateRefCode, generateInvoiceCode } from '../common/utils/code-generator.util';
import { AuthService } from '../auth/auth.service';
import { parseBigInt, parseValidDate, normalizePagination } from '../common/utils/parse-id.util';
import { randomBytes } from 'crypto';

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService
  ) {}

  async checkout(userId: string, dto: CreateSaleDto, fromOfflineSync = false) {
    const userBigInt = parseBigInt(userId, 'User ID');
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Sale must contain at least one item.');
    }
    if (!dto.payments || dto.payments.length === 0) {
      throw new BadRequestException('Sale must contain at least one payment method.');
    }

    const isOfflineSync = Boolean(fromOfflineSync);
    const customerBigInt = dto.customerId ? parseBigInt(dto.customerId, 'Customer ID') : null;
    const prescriptionBigInt = dto.prescriptionId ? parseBigInt(dto.prescriptionId, 'Prescription ID') : null;

    return await this.prisma.$transaction(
      async (tx) => {
        // 1. Idempotency Check (Prevents double charging on network disconnects)
        const existingSale = await tx.sale.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
          include: { items: true, payments: true }
        });
        if (existingSale) {
          return existingSale;
        }

        // Verify optional customer exists
        if (customerBigInt) {
          const customer = await tx.customer.findUnique({
            where: { id: customerBigInt }
          });
          if (!customer) {
            throw new NotFoundException(`Customer ID ${dto.customerId} not found.`);
          }
        }

        // Generate or check unique invoice number BEFORE mutating stock
        let invoiceNumber = dto.invoiceNumber;
        if (invoiceNumber) {
          const existingInv = await tx.sale.findUnique({
            where: { invoiceNumber },
            include: { items: true, payments: true }
          });
          if (existingInv) {
            if (existingInv.idempotencyKey === dto.idempotencyKey) {
              return existingInv;
            }
            invoiceNumber = `${invoiceNumber}-${randomBytes(2).toString('hex').toUpperCase()}`;
          }
        } else {
          const invoicePrefix = process.env.INVOICE_PREFIX || 'INV';
          invoiceNumber = generateInvoiceCode(invoicePrefix);
        }

        // 2. Validate prescription status and allowable refills upfront
        if (prescriptionBigInt) {
          const rx = await tx.prescription.findUnique({
            where: { id: prescriptionBigInt }
          });
          if (!rx) {
            throw new NotFoundException(`Prescription ID ${dto.prescriptionId} not found.`);
          }
          if (rx.status === PrescriptionStatus.CANCELLED || rx.status === PrescriptionStatus.DISPENSED) {
            throw new BadRequestException(
              `Prescription ${rx.prescriptionCode} has status ${rx.status} and cannot be dispensed.`
            );
          }
          if (rx.dispensedRefills >= rx.totalRefills) {
            throw new BadRequestException(
              `Prescription ${rx.prescriptionCode} has already exhausted all allowable refills (${rx.dispensedRefills}/${rx.totalRefills}).`
            );
          }
        }

        // 3. Assert Cashier has an active open cash drawer session for today (or auto-open for offline sync)
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        let activeSession = await tx.cashSession.findFirst({
          where: { userId: userBigInt, status: 'OPEN', openedAt: { gte: todayStart } }
        });
        if (!activeSession) {
          activeSession = await tx.cashSession.create({
            data: {
              userId: userBigInt,
              openingFloat: isOfflineSync ? new Prisma.Decimal(0) : new Prisma.Decimal(5000),
              status: 'OPEN',
              notes: isOfflineSync
                ? 'Auto-created session for offline POS sync'
                : 'Daily Cash Register Session',
              openedAt: new Date()
            }
          });
        }

        let computedSubtotal = 0;
        let computedGrossSubtotal = 0;
        let computedLineDiscounts = 0;
        const saleItemsToInsert: any[] = [];
        const stockMovementsToInsert: any[] = [];

        // 4. Process each line item with atomic stock validation
        for (const item of dto.items) {
          const batchBigInt = parseBigInt(item.batchId, 'Batch ID');
          const batch = await tx.medicineBatch.findUnique({
            where: { id: batchBigInt },
            include: { medicine: true }
          });

          if (!batch) {
            throw new NotFoundException(`Batch ID ${item.batchId} not found.`);
          }

          if (!isOfflineSync && (!batch.medicine.isActive || batch.medicine.deletedAt !== null)) {
            throw new BadRequestException(
              `Medicine ${batch.medicine.name} is inactive or deleted. Dispensing blocked.`
            );
          }

          if (!isOfflineSync && batch.medicine.isNarcotic && !prescriptionBigInt) {
            throw new BadRequestException(
              `Controlled/Narcotic medicine ${batch.medicine.name} requires a valid linked prescription.`
            );
          }

          // Active / Near-Expiry Batch Check (Blocks QUARANTINED, RECALLED, EXPIRED, DEPLETED)
          if (
            !isOfflineSync &&
            batch.status !== BatchStatus.ACTIVE &&
            batch.status !== BatchStatus.NEAR_EXPIRY
          ) {
            throw new BadRequestException(
              `Batch ${batch.batchNumber} for ${batch.medicine.name} is ${batch.status}. Dispensing blocked.`
            );
          }

          // Strict Expiry Lockout (Skip during offline sync if already physically dispensed)
          if (!isOfflineSync && new Date(batch.expiryDate) <= new Date()) {
            throw new BadRequestException(
              `Batch ${batch.batchNumber} for ${batch.medicine.name} has EXPIRED. Dispensing blocked.`
            );
          }

          // Calculate actual base units to deduct based on unit factor & verify unit belongs to medicine
          let baseUnitMultiplier = 1;
          const unitBigInt = item.unitId ? parseBigInt(item.unitId, 'Unit ID') : null;
          if (unitBigInt) {
            const medUnit = await tx.medicineUnit.findUnique({
              where: { id: unitBigInt }
            });
            if (!medUnit) {
              throw new NotFoundException(`Medicine Unit ID ${item.unitId} not found.`);
            }
            if (medUnit.medicineId !== batch.medicineId) {
              throw new BadRequestException(
                `Unit ID ${item.unitId} does not belong to medicine ${batch.medicine.name}.`
              );
            }
            if (!isOfflineSync && !medUnit.isSellable) {
              throw new BadRequestException(`Unit ${medUnit.unitName} is not marked as sellable.`);
            }
            baseUnitMultiplier = Number(medUnit.baseUnitFactor || 1);
          }
          const stockDeductionQty = item.quantity * baseUnitMultiplier;

          // Atomic conditional decrement to prevent negative stock race conditions under concurrency
          let balanceAfter: Prisma.Decimal;
          if (!isOfflineSync) {
            const dec = await tx.medicineBatch.updateMany({
              where: {
                id: batch.id,
                quantityOnHand: { gte: stockDeductionQty }
              },
              data: {
                quantityOnHand: { decrement: stockDeductionQty }
              }
            });
            if (dec.count === 0) {
              throw new ConflictException(
                `Insufficient stock in Batch ${batch.batchNumber}. Available: ${batch.quantityOnHand}, Requested: ${stockDeductionQty} base units`
              );
            }
            const refreshedBatch = await tx.medicineBatch.findUnique({
              where: { id: batch.id },
              select: { quantityOnHand: true }
            });
            balanceAfter = refreshedBatch ? refreshedBatch.quantityOnHand : new Prisma.Decimal(0);
          } else {
            const updatedBatch = await tx.medicineBatch.update({
              where: { id: batch.id },
              data: {
                quantityOnHand: { decrement: stockDeductionQty }
              }
            });
            balanceAfter = updatedBatch.quantityOnHand;
          }

          const effectiveUnitPrice = isOfflineSync
            ? Number(item.unitPrice)
            : Number(batch.sellingPrice) * baseUnitMultiplier;
          const itemGross = item.quantity * effectiveUnitPrice;
          const rawLineDiscount = Number(item.discountAmount || 0);
          const lineDiscount = Math.min(itemGross, Math.max(0, rawLineDiscount));
          const lineTotal = Math.max(0, Number((itemGross - lineDiscount).toFixed(2)));

          computedGrossSubtotal += itemGross;
          computedLineDiscounts += lineDiscount;
          computedSubtotal += lineTotal;

          saleItemsToInsert.push({
            medicineId: batch.medicineId,
            batchId: batch.id,
            unitId: unitBigInt,
            quantity: item.quantity,
            unitPrice: effectiveUnitPrice,
            unitCostSnapshot: new Prisma.Decimal(Number(batch.costPrice) * baseUnitMultiplier),
            discountAmount: lineDiscount,
            lineTotal
          });

          // Queue stock movement record (to attach actual sale.id after sale creation)
          stockMovementsToInsert.push({
            batchId: batch.id,
            movementType: MovementType.SALE,
            quantityDelta: -stockDeductionQty,
            balanceAfter,
            referenceType: 'SALE_INVOICE',
            userId: userBigInt,
            note: isOfflineSync
              ? `POS Dispensed (Offline Sync): ${stockDeductionQty} base units (${item.quantity} items) (Conducted at ${dto.offlineCreatedAt || 'offline'})`
              : `POS Dispensed: ${stockDeductionQty} base units (${item.quantity} items)`
          });
        }

        // Validate high discount authorization
        const invoiceDiscount = Math.min(computedSubtotal, Math.max(0, Number(dto.discountAmount || 0)));
        const totalDiscount = computedLineDiscounts + invoiceDiscount;
        const discountPercentage = computedGrossSubtotal > 0 ? (totalDiscount / computedGrossSubtotal) * 100 : 0;

        if (discountPercentage > 10 && !isOfflineSync) {
          if (!dto.managerPin) {
            throw new BadRequestException('Discounts exceeding 10% require a valid Manager Override PIN');
          }
          await this.authService.verifyManagerPin(userId, dto.managerPin);
        }

        // Prevent negative grandTotal
        const netAfterDiscount = Math.max(0, computedSubtotal - invoiceDiscount);
        const taxAmount = Math.max(0, Number(dto.taxAmount || 0));
        const grandTotal = Number((netAfterDiscount + taxAmount).toFixed(2));

        // Validate Store Credit customer requirement
        const storeCreditAmount = dto.payments
          .filter((p) => p.method === PaymentMethod.STORE_CREDIT)
          .reduce((sum, p) => sum + Number(p.amount), 0);
        if (storeCreditAmount > 0 && !customerBigInt) {
          throw new BadRequestException('STORE_CREDIT payment requires a registered customer linked to the sale.');
        }

        // Validate tender
        const totalPayments = dto.payments.reduce((sum, p) => sum + Number(p.amount), 0);
        const totalTendered = Math.max(Number(dto.amountPaid !== undefined ? dto.amountPaid : 0), totalPayments);
        const currency = process.env.DEFAULT_CURRENCY || 'LKR';
        if (totalPayments + 0.01 < grandTotal && totalTendered + 0.01 < grandTotal) {
          throw new BadRequestException(
            `Total payments (${currency} ${totalTendered.toFixed(2)}) cannot be less than Grand Total (${currency} ${grandTotal.toFixed(2)})`
          );
        }

        const changeAmount = Math.max(0, Number((totalTendered - grandTotal).toFixed(2)));
        const cashPaymentsTotal = dto.payments
          .filter((p) => p.method === PaymentMethod.CASH)
          .reduce((sum, p) => sum + Number(p.amount), 0);
        const paymentsExcess = Math.max(0, Number((totalPayments - grandTotal).toFixed(2)));

        // Adjust CASH Payment.amount only for actual excess present inside dto.payments
        let remainingChangeToDeduct = Math.min(changeAmount, paymentsExcess, cashPaymentsTotal);
        const paymentsData = dto.payments.map((p) => {
          let paymentAmt = Number(p.amount);
          if (p.method === PaymentMethod.CASH && remainingChangeToDeduct > 0) {
            const deduction = Math.min(paymentAmt, remainingChangeToDeduct);
            paymentAmt = Number((paymentAmt - deduction).toFixed(2));
            remainingChangeToDeduct = Number((remainingChangeToDeduct - deduction).toFixed(2));
          }
          return {
            paymentMethod: p.method,
            amount: new Prisma.Decimal(paymentAmt),
            referenceCode: p.referenceCode || null,
            status: PaymentStatus.SUCCESS
          };
        });

        const parsedOfflineDate = isOfflineSync && dto.offlineCreatedAt ? new Date(dto.offlineCreatedAt) : null;
        const saleDate =
          parsedOfflineDate && !isNaN(parsedOfflineDate.getTime()) ? parsedOfflineDate : new Date();

        // Create Sale Record
        const sale = await tx.sale.create({
          data: {
            invoiceNumber,
            idempotencyKey: dto.idempotencyKey,
            cashSessionId: activeSession.id,
            customerId: customerBigInt,
            prescriptionId: prescriptionBigInt,
            cashierId: userBigInt,
            status: SaleStatus.COMPLETED,
            subtotal: computedSubtotal,
            discountAmount: invoiceDiscount,
            taxAmount,
            grandTotal,
            amountPaid: totalTendered,
            changeAmount,
            createdAt: saleDate,
            items: {
              create: saleItemsToInsert
            },
            payments: {
              create: paymentsData
            }
          },
          include: {
            items: {
              include: { medicine: true, batch: true }
            },
            payments: true,
            customer: true,
            cashier: {
              select: { id: true, fullName: true, username: true }
            }
          }
        });

        if (storeCreditAmount > 0 && customerBigInt) {
          await tx.customer.update({
            where: { id: customerBigInt },
            data: {
              outstandingBalance: { increment: new Prisma.Decimal(storeCreditAmount) }
            }
          });
        }

        // Append to Immutable Stock Movement Ledger with the actual sale.id
        for (const sm of stockMovementsToInsert) {
          await tx.stockMovement.create({
            data: {
              ...sm,
              referenceId: sale.id
            }
          });
        }

        // Update prescription dispensed refills if linked
        if (prescriptionBigInt) {
          const rx = await tx.prescription.findUnique({
            where: { id: prescriptionBigInt }
          });
          if (rx) {
            const newDispensed = rx.dispensedRefills + 1;
            const newStatus =
              newDispensed >= rx.totalRefills
                ? PrescriptionStatus.DISPENSED
                : PrescriptionStatus.PARTIALLY_DISPENSED;

            await tx.prescription.update({
              where: { id: rx.id },
              data: {
                dispensedRefills: newDispensed,
                status: newStatus
              }
            });
          }
        }

        return sale;
      },
      {
        isolationLevel: 'ReadCommitted',
        maxWait: 5000,
        timeout: 10000
      }
    );
  }

  /**
   * Synchronize batch of offline sales conducted without network connection
   */
  async syncOfflineSales(userId: string, dto: SyncOfflineSalesDto) {
    const results: any[] = [];
    let syncedCount = 0;
    let failedCount = 0;

    for (const saleDto of dto.sales) {
      try {
        saleDto.isOfflineSync = true;
        const sale = await this.checkout(userId, saleDto, true);
        results.push({
          idempotencyKey: saleDto.idempotencyKey,
          invoiceNumber: sale.invoiceNumber,
          success: true,
          sale
        });
        syncedCount++;
      } catch (err: any) {
        results.push({
          idempotencyKey: saleDto.idempotencyKey,
          invoiceNumber: saleDto.invoiceNumber || 'UNKNOWN',
          success: false,
          error: err.message || 'Offline sync failed'
        });
        failedCount++;
      }
    }

    return {
      total: dto.sales.length,
      synced: syncedCount,
      failed: failedCount,
      results
    };
  }

  async processReturn(userId: string, dto: CreateSalesReturnDto) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const saleBigInt = parseBigInt(dto.saleId, 'Sale ID');
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Return must include at least one item.');
    }

    return await this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findUnique({
        where: { id: saleBigInt },
        include: { items: true }
      });
      if (!sale) throw new NotFoundException('Sale invoice not found');
      if (sale.status === SaleStatus.VOIDED) {
        throw new BadRequestException('Cannot return a VOIDED sale invoice');
      }

      if (dto.refundMethod === RefundMethod.STORE_CREDIT && !sale.customerId) {
        throw new BadRequestException('Store credit refunds require a registered customer linked to the invoice.');
      }

      let refundTotal = 0;
      const returnItemsData: any[] = [];
      const queuedReturnQtyMap = new Map<bigint, number>();

      for (const item of dto.items) {
        const saleItemBigInt = parseBigInt(item.saleItemId, 'Sale Item ID');
        const saleItem = sale.items.find((si) => si.id === saleItemBigInt);
        if (!saleItem) throw new BadRequestException(`Item ${item.saleItemId} not found on invoice`);

        // Check already returned quantities across prior returns AND earlier rows in this same request
        const previousReturns = await tx.salesReturnItem.findMany({
          where: { saleItemId: saleItem.id },
          select: { returnQuantity: true }
        });
        const alreadyReturnedQty = previousReturns.reduce(
          (sum, r) => sum + Number(r.returnQuantity),
          0
        );
        const queuedQty = queuedReturnQtyMap.get(saleItem.id) || 0;
        const remainingReturnableQty = Number(saleItem.quantity) - alreadyReturnedQty - queuedQty;

        if (item.returnQuantity > remainingReturnableQty) {
          throw new BadRequestException(
            `Return quantity (${item.returnQuantity}) exceeds remaining returnable quantity (${Math.max(0, remainingReturnableQty)}) for item ${saleItem.id}`
          );
        }
        queuedReturnQtyMap.set(saleItem.id, queuedQty + item.returnQuantity);

        // Calculate actual net unit price paid by customer (accounting for line and invoice discounts and tax)
        const netInvoiceRatio =
          Number(sale.subtotal) > 0 ? Number(sale.grandTotal) / Number(sale.subtotal) : 1;
        const effectiveUnitPaid =
          (Number(saleItem.lineTotal) / Number(saleItem.quantity)) * netInvoiceRatio;
        const refundLine = Number((item.returnQuantity * effectiveUnitPaid).toFixed(2));
        refundTotal += refundLine;

        returnItemsData.push({
          saleItemId: saleItem.id,
          batchId: saleItem.batchId,
          returnQuantity: item.returnQuantity,
          refundAmount: refundLine,
          restockStatus: item.restockStatus
        });

        // If condition is RESTOCKED, verify batch is sellable (not expired/quarantined/recalled) before restocking
        if (item.restockStatus === RestockStatus.RESTOCKED) {
          const targetBatch = await tx.medicineBatch.findUnique({
            where: { id: saleItem.batchId }
          });
          if (!targetBatch) {
            throw new NotFoundException(`Batch ID ${saleItem.batchId} not found`);
          }
          if (
            targetBatch.status === BatchStatus.QUARANTINED ||
            targetBatch.status === BatchStatus.EXPIRED ||
            new Date(targetBatch.expiryDate) <= new Date()
          ) {
            throw new BadRequestException(
              `Batch ${targetBatch.batchNumber} is ${targetBatch.status} or expired and cannot be RESTOCKED. Select QUARANTINED or DISCARDED instead.`
            );
          }

          let multiplier = 1;
          if (saleItem.unitId) {
            const medUnit = await tx.medicineUnit.findUnique({
              where: { id: saleItem.unitId }
            });
            if (medUnit) {
              multiplier = Number(medUnit.baseUnitFactor || 1);
            }
          }
          const baseUnitsToRestock = item.returnQuantity * multiplier;

          const updatedBatch = await tx.medicineBatch.update({
            where: { id: saleItem.batchId },
            data: { quantityOnHand: { increment: baseUnitsToRestock } }
          });

          await tx.stockMovement.create({
            data: {
              batchId: saleItem.batchId,
              movementType: MovementType.SALE_RETURN,
              quantityDelta: baseUnitsToRestock,
              balanceAfter: updatedBatch.quantityOnHand,
              referenceType: 'SALE_RETURN',
              referenceId: sale.id,
              userId: userBigInt,
              note: `Restocked customer return (${baseUnitsToRestock} base units)`
            }
          });
        }
      }

      if (refundTotal > 1000) {
        if (!dto.managerPin) {
          throw new BadRequestException('Refunds exceeding LKR 1,000 require a valid Manager Override PIN');
        }
        await this.authService.verifyManagerPin(userId, dto.managerPin);
      }

      const returnPrefix = process.env.SALES_RETURN_PREFIX || 'RET';
      const returnNumber = generateRefCode(returnPrefix);
      const salesReturn = await tx.salesReturn.create({
        data: {
          returnNumber,
          saleId: sale.id,
          reason: dto.reason,
          refundTotal,
          refundMethod: dto.refundMethod,
          processedBy: userBigInt,
          approvedBy: userBigInt,
          returnItems: {
            create: returnItemsData
          }
        },
        include: { returnItems: true }
      });

      // Update customer store credit if applicable (clamp at 0 so balance never turns negative)
      if (dto.refundMethod === RefundMethod.STORE_CREDIT && sale.customerId) {
        const cust = await tx.customer.findUnique({ where: { id: sale.customerId } });
        if (cust) {
          const nextBalance = Math.max(0, Number((Number(cust.outstandingBalance || 0) - refundTotal).toFixed(2)));
          await tx.customer.update({
            where: { id: sale.customerId },
            data: {
              outstandingBalance: nextBalance
            }
          });
        }
      }

      // Determine if the invoice is fully refunded or partially refunded
      const allPriorReturnItems = await tx.salesReturnItem.findMany({
        where: {
          salesReturn: { saleId: sale.id }
        },
        select: { returnQuantity: true }
      });
      const totalReturnedQty = allPriorReturnItems.reduce(
        (sum, r) => sum + Number(r.returnQuantity),
        0
      );
      const totalSoldQty = sale.items.reduce((sum, si) => sum + Number(si.quantity), 0);

      const targetStatus =
        totalReturnedQty >= totalSoldQty ? SaleStatus.REFUNDED : SaleStatus.PARTIALLY_REFUNDED;

      await tx.sale.update({
        where: { id: sale.id },
        data: { status: targetStatus }
      });

      return salesReturn;
    });
  }

  async findAll(
    rawPage = 1,
    rawLimit = 50,
    cashierId?: string,
    status?: SaleStatus,
    search?: string,
    cashSessionId?: string,
    date?: string,
    startDate?: string,
    endDate?: string
  ) {
    const { page, limit, skip } = normalizePagination(rawPage, rawLimit, 50, 500);
    const where: any = {};

    if (cashierId) where.cashierId = parseBigInt(cashierId, 'Cashier ID');
    if (status) where.status = status;
    if (cashSessionId) where.cashSessionId = parseBigInt(cashSessionId, 'Cash Session ID');

    if (date) {
      let startOfDay: Date;
      let endOfDay: Date;

      if (date === 'today') {
        startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);
      } else if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        const parts = date.trim().split('-').map(Number);
        startOfDay = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
        endOfDay = new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
      } else {
        const d = parseValidDate(date, 'Date');
        startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
        endOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
      }

      where.createdAt = {
        gte: startOfDay,
        lte: endOfDay
      };
    } else if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = parseValidDate(startDate, 'Start date');
      if (endDate) where.createdAt.lte = parseValidDate(endDate, 'End date');
    }

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { invoiceNumber: { contains: q } },
        { customer: { name: { contains: q } } },
        { customer: { phone: { contains: q } } }
      ];
    }

    const [items, total, allSalesForSummary] = await Promise.all([
      this.prisma.sale.findMany({
        where,
        skip,
        take: limit,
        include: {
          cashier: { select: { fullName: true, username: true } },
          customer: { select: { name: true, phone: true } },
          items: {
            include: { medicine: true, batch: true, unit: true }
          },
          payments: true,
          salesReturns: {
            include: { returnItems: true }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      this.prisma.sale.count({ where }),
      this.prisma.sale.findMany({
        where: {
          ...where,
          status: { not: SaleStatus.VOIDED }
        },
        select: {
          grandTotal: true,
          payments: {
            where: { status: 'SUCCESS' },
            select: { paymentMethod: true, amount: true }
          }
        }
      })
    ]);

    let totalSales = 0;
    let cashSales = 0;
    let creditSales = 0;
    let bankSales = 0;
    let storeCreditSales = 0;

    for (const sale of allSalesForSummary) {
      totalSales += Number(sale.grandTotal || 0);
      for (const p of sale.payments) {
        const amt = Number(p.amount || 0);
        if (p.paymentMethod === 'CASH') {
          cashSales += amt;
        } else if (p.paymentMethod === 'CREDIT_CARD' || p.paymentMethod === 'DEBIT_CARD') {
          creditSales += amt;
        } else if (p.paymentMethod === 'BANK_TRANSFER' || p.paymentMethod === 'LANKAPAY_QR') {
          bankSales += amt;
        } else if (p.paymentMethod === 'STORE_CREDIT') {
          storeCreditSales += amt;
        }
      }
    }

    return {
      items,
      summary: {
        totalSales,
        cashSales,
        creditSales,
        bankSales,
        storeCreditSales,
        totalInvoices: total,
        activeInvoices: allSalesForSummary.length
      },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
    };
  }

  async findOne(id: string) {
    const saleId = parseBigInt(id, 'Sale ID');
    const sale = await this.prisma.sale.findUnique({
      where: { id: saleId },
      include: {
        cashier: { select: { fullName: true, username: true } },
        customer: true,
        items: {
          include: { medicine: true, batch: true, unit: true }
        },
        payments: true,
        salesReturns: {
          include: { returnItems: true }
        }
      }
    });
    if (!sale) throw new NotFoundException('Sale invoice not found');
    return sale;
  }

  async logReprint(id: string) {
    const saleId = parseBigInt(id, 'Sale ID');
    const existing = await this.prisma.sale.findUnique({ where: { id: saleId }, select: { id: true } });
    if (!existing) throw new NotFoundException(`Sale ${id} not found`);
    return await this.prisma.sale.update({
      where: { id: saleId },
      data: { reprintCount: { increment: 1 } }
    });
  }

  async voidSale(saleId: string, userId: string, reason?: string) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const saleBigInt = parseBigInt(saleId, 'Sale ID');

    return await this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findUnique({
        where: { id: saleBigInt },
        include: { items: true, payments: true }
      });

      if (!sale) throw new NotFoundException(`Sale ${saleId} not found`);
      if (sale.status === SaleStatus.VOIDED) {
        throw new BadRequestException('This sale invoice is already voided');
      }
      if (sale.status === SaleStatus.REFUNDED || sale.status === SaleStatus.PARTIALLY_REFUNDED) {
        throw new BadRequestException(
          `Cannot void a sale invoice with status ${sale.status}. Process remaining returns instead.`
        );
      }

      // Check which items were already returned/restocked via sales returns to prevent double restocking
      const returnedItems = await tx.salesReturnItem.findMany({
        where: {
          salesReturn: { saleId: sale.id },
          restockStatus: RestockStatus.RESTOCKED
        },
        select: { saleItemId: true, returnQuantity: true }
      });
      const restockedMap = new Map<bigint, number>();
      for (const ri of returnedItems) {
        restockedMap.set(
          ri.saleItemId,
          (restockedMap.get(ri.saleItemId) || 0) + Number(ri.returnQuantity)
        );
      }

      // Restock only unreturned quantities
      for (const item of sale.items) {
        const alreadyRestocked = restockedMap.get(item.id) || 0;
        const qtyToRestock = Math.max(0, Number(item.quantity) - alreadyRestocked);

        if (qtyToRestock > 0) {
          let multiplier = 1;
          if (item.unitId) {
            const medUnit = await tx.medicineUnit.findUnique({
              where: { id: item.unitId }
            });
            if (medUnit) {
              multiplier = Number(medUnit.baseUnitFactor || 1);
            }
          }
          const baseUnitsToReturn = qtyToRestock * multiplier;

          const updatedBatch = await tx.medicineBatch.update({
            where: { id: item.batchId },
            data: {
              quantityOnHand: { increment: baseUnitsToReturn }
            }
          });

          await tx.stockMovement.create({
            data: {
              batchId: item.batchId,
              movementType: MovementType.SALE_RETURN,
              quantityDelta: baseUnitsToReturn,
              balanceAfter: updatedBatch.quantityOnHand,
              referenceType: 'SALE_VOID',
              referenceId: sale.id,
              userId: userBigInt,
              note: `Sale #${sale.invoiceNumber} VOIDED: ${reason || 'Cashier cancellation'}`
            }
          });
        }
      }

      // Mark all payments for this voided sale as REVERSED
      await tx.payment.updateMany({
        where: { saleId: sale.id },
        data: { status: PaymentStatus.REVERSED }
      });

      // Reverse customer store-credit debt if the voided sale used STORE_CREDIT
      if (sale.customerId) {
        const creditUsed = (sale.payments || [])
          .filter((p) => p.paymentMethod === PaymentMethod.STORE_CREDIT && p.status === PaymentStatus.SUCCESS)
          .reduce((sum, p) => sum + Number(p.amount), 0);
        if (creditUsed > 0) {
          const customer = await tx.customer.findUnique({ where: { id: sale.customerId } });
          if (customer) {
            const nextBal = Math.max(0, Number(customer.outstandingBalance) - creditUsed);
            await tx.customer.update({
              where: { id: sale.customerId },
              data: { outstandingBalance: nextBal }
            });
          }
        }
      }

      return await tx.sale.update({
        where: { id: sale.id },
        data: {
          status: SaleStatus.VOIDED
        },
        include: { items: true, payments: true }
      });
    });
  }

  async getPayments(saleId: string) {
    const saleBigInt = parseBigInt(saleId, 'Sale ID');
    return await this.prisma.payment.findMany({
      where: { saleId: saleBigInt },
      orderBy: { createdAt: 'desc' }
    });
  }

  async recordPayment(saleId: string, method: PaymentMethod, amount: number, referenceCode?: string) {
    if (!amount || amount <= 0) {
      throw new BadRequestException('Payment amount must be greater than zero');
    }
    const saleBigInt = parseBigInt(saleId, 'Sale ID');

    return await this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findUnique({
        where: { id: saleBigInt },
        include: { customer: true }
      });

      if (!sale) {
        throw new NotFoundException(`Sale invoice ${saleId} not found`);
      }
      if (sale.status === SaleStatus.VOIDED) {
        throw new BadRequestException('Cannot record payment for a VOIDED sale invoice');
      }

      const payment = await tx.payment.create({
        data: {
          saleId: sale.id,
          paymentMethod: method,
          amount: new Prisma.Decimal(amount),
          referenceCode: referenceCode || null,
          status: PaymentStatus.SUCCESS
        }
      });

      const updatedAmountPaid = Number(sale.amountPaid) + amount;
      await tx.sale.update({
        where: { id: sale.id },
        data: {
          amountPaid: new Prisma.Decimal(updatedAmountPaid)
        }
      });

      if (sale.customerId && method !== PaymentMethod.STORE_CREDIT && sale.customer) {
        const nextBalance = Math.max(0, Number((Number(sale.customer.outstandingBalance || 0) - amount).toFixed(2)));
        await tx.customer.update({
          where: { id: sale.customerId },
          data: {
            outstandingBalance: nextBalance
          }
        });
      }

      return payment;
    });
  }

  async getReturns() {
    return await this.prisma.salesReturn.findMany({
      include: {
        sale: { select: { id: true, invoiceNumber: true, createdAt: true } },
        processor: { select: { id: true, fullName: true, username: true } },
        approver: { select: { id: true, fullName: true, username: true } },
        returnItems: {
          include: {
            batch: { include: { medicine: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
  }
}

