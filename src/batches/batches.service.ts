import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { CreateBatchDto } from './dto/create-batch.dto';
import { BatchStatus, MovementType } from '@prisma/client';
import { randomBytes } from 'crypto';
import { parseBigInt, parseValidDate } from '../common/utils/parse-id.util';

@Injectable()
export class BatchesService {
  private readonly logger = new Logger(BatchesService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findAll(medicineId?: string, status?: BatchStatus, expiringDays?: number) {
    const where: any = {};

    if (medicineId) {
      where.medicineId = parseBigInt(medicineId, 'Medicine ID');
    }

    if (status) {
      where.status = status;
    }

    if (expiringDays) {
      const targetDate = new Date();
      targetDate.setDate(targetDate.getDate() + Number(expiringDays));
      where.expiryDate = {
        gte: new Date(),
        lte: targetDate
      };
      where.quantityOnHand = { gt: 0 };
    }

    return await this.prisma.medicineBatch.findMany({
      where,
      include: {
        medicine: {
          select: {
            id: true,
            name: true,
            brandName: true,
            strength: true,
            skuCode: true,
            barcode: true,
            dosageForm: true,
            wholesalePrice: true,
            purchasePrice: true,
            sellingPrice: true,
            reorderLevel: true,
            maxStockLevel: true,
            rackLocation: true,
            warehouseLocation: true,
            storageCondition: true,
            lowStockAlert: true,
            expiryAlert: true
          }
        }
      },
      orderBy: { expiryDate: 'asc' } // FEFO ordering
    });
  }

  async getFefoBatches(medicineId: string) {
    return await this.prisma.medicineBatch.findMany({
      where: {
        medicineId: parseBigInt(medicineId, 'Medicine ID'),
        status: { in: [BatchStatus.ACTIVE, BatchStatus.NEAR_EXPIRY] },
        quantityOnHand: { gt: 0 },
        expiryDate: { gt: new Date() } // Lock out expired batches
      },
      orderBy: { expiryDate: 'asc' } // Earliest expiry first
    });
  }

  async allocateFefo(medicineId: string, requestedQty: number) {
    if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
      throw new BadRequestException('Requested allocation quantity must be greater than 0');
    }
    const batches = await this.getFefoBatches(medicineId);

    const allocations: Array<{
      batchId: string;
      batchNumber: string;
      expiryDate: string;
      unitPrice: number;
      allocatedQty: number;
    }> = [];

    let remainingToAllocate = requestedQty;

    for (const b of batches) {
      if (remainingToAllocate <= 0) break;

      const available = Number(b.quantityOnHand);
      const toTake = Math.min(available, remainingToAllocate);

      allocations.push({
        batchId: b.id.toString(),
        batchNumber: b.batchNumber,
        expiryDate: b.expiryDate.toISOString(),
        unitPrice: Number(b.sellingPrice),
        allocatedQty: toTake
      });

      remainingToAllocate -= toTake;
    }

    return {
      medicineId,
      requestedQty,
      isFullyAllocated: remainingToAllocate <= 0,
      shortfall: remainingToAllocate > 0 ? remainingToAllocate : 0,
      allocations
    };
  }

  async quarantineBatch(id: string, reason?: string, userId?: string) {
    const batchId = parseBigInt(id, 'Batch ID');
    const batch = await this.prisma.medicineBatch.findUnique({
      where: { id: batchId }
    });
    if (!batch) throw new NotFoundException('Batch not found');

    const resolvedUserId = userId ? parseBigInt(userId, 'User ID') : null;

    return await this.prisma.$transaction(async (tx) => {
      const updated = await tx.medicineBatch.update({
        where: { id: batch.id },
        data: { status: BatchStatus.QUARANTINED }
      });

      if (resolvedUserId) {
        await tx.stockMovement.create({
          data: {
            batchId: batch.id,
            movementType: MovementType.PHYSICAL_COUNT_VARIANCE,
            quantityDelta: 0,
            balanceAfter: batch.quantityOnHand,
            referenceType: 'BATCH_QUARANTINED',
            referenceId: batch.id,
            userId: resolvedUserId,
            note: `Batch Quarantined: ${reason || 'Quality / Safety Review'}`
          }
        });
      }

      return updated;
    });
  }

  async create(dto: CreateBatchDto, userId?: string) {
    const medicineId = parseBigInt(dto.medicineId, 'Medicine ID');
    const expiry = parseValidDate(dto.expiryDate, 'Expiry date');
    if (expiry <= new Date()) {
      throw new BadRequestException('Cannot create a batch that is already expired');
    }

    const mfg = dto.mfgDate ? parseValidDate(dto.mfgDate, 'Manufacturing date') : null;
    const resolvedUserId = userId ? parseBigInt(userId, 'User ID') : null;
    if (dto.quantityOnHand > 0 && !resolvedUserId) {
      throw new BadRequestException('Authenticated user ID is required to record initial batch stock');
    }

    return await this.prisma.$transaction(async (tx) => {
      const batch = await tx.medicineBatch.create({
        data: {
          medicineId,
          batchNumber: dto.batchNumber,
          mfgDate: mfg,
          expiryDate: expiry,
          costPrice: dto.costPrice,
          sellingPrice: dto.sellingPrice,
          quantityOnHand: dto.quantityOnHand,
          rackLocation: dto.rackLocation || null,
          status: BatchStatus.ACTIVE
        }
      });

      if (dto.quantityOnHand > 0 && resolvedUserId) {
        await tx.stockMovement.create({
          data: {
            batchId: batch.id,
            movementType: MovementType.PURCHASE,
            quantityDelta: dto.quantityOnHand,
            balanceAfter: dto.quantityOnHand,
            referenceType: 'INITIAL_STOCK',
            referenceId: batch.id,
            userId: resolvedUserId,
            note: 'Initial batch opening stock'
          }
        });
      }

      return batch;
    });
  }

  async update(
    id: string,
    data: {
      sellingPrice?: number;
      costPrice?: number;
      wholesalePrice?: number;
      quantityOnHand?: number;
      status?: BatchStatus;
      rackLocation?: string;
      warehouseLocation?: string;
      storageCondition?: string;
      reorderLevel?: number;
      batchNumber?: string;
      mfgDate?: string | Date;
      expiryDate?: string | Date;
      reason?: string;
    },
    userId?: string
  ) {
    const batchId = parseBigInt(id, 'Batch ID');
    const batch = await this.prisma.medicineBatch.findUnique({
      where: { id: batchId },
      include: { medicine: true }
    });
    if (!batch) throw new NotFoundException('Batch not found');

    const batchUpdates: any = {};
    if (data.sellingPrice !== undefined) batchUpdates.sellingPrice = data.sellingPrice;
    if (data.costPrice !== undefined) batchUpdates.costPrice = data.costPrice;
    if (data.status) batchUpdates.status = data.status;
    if (data.rackLocation !== undefined) batchUpdates.rackLocation = data.rackLocation;
    if (data.batchNumber !== undefined && data.batchNumber.trim() !== '') {
      batchUpdates.batchNumber = data.batchNumber.trim().toUpperCase();
    }
    if (data.mfgDate !== undefined) {
      batchUpdates.mfgDate = data.mfgDate ? parseValidDate(data.mfgDate, 'Manufacturing date') : null;
    }
    if (data.expiryDate !== undefined && data.expiryDate) {
      batchUpdates.expiryDate = parseValidDate(data.expiryDate, 'Expiry date');
    }

    const effectiveExpiry = batchUpdates.expiryDate ? new Date(batchUpdates.expiryDate) : new Date(batch.expiryDate);
    if ((data.status === BatchStatus.ACTIVE || data.status === BatchStatus.NEAR_EXPIRY) && effectiveExpiry <= new Date()) {
      throw new BadRequestException('Cannot set an expired batch to ACTIVE or NEAR_EXPIRY');
    }

    let qtyDelta = 0;
    if (data.quantityOnHand !== undefined) {
      const oldQty = Number(batch.quantityOnHand);
      const newQty = Number(data.quantityOnHand);
      if (newQty < 0) {
        throw new BadRequestException('Quantity on hand cannot be negative');
      }
      qtyDelta = newQty - oldQty;
      batchUpdates.quantityOnHand = newQty;
    }

    const resolvedUserId = userId ? parseBigInt(userId, 'User ID') : null;
    if (qtyDelta !== 0 && !resolvedUserId) {
      throw new BadRequestException('A valid user ID is required to record stock adjustments');
    }

    return await this.prisma.$transaction(async (tx) => {
      const updatedBatch = await tx.medicineBatch.update({
        where: { id: batch.id },
        data: batchUpdates,
        include: {
          medicine: {
            select: {
              id: true,
              name: true,
              brandName: true,
              strength: true,
              skuCode: true,
              barcode: true,
              dosageForm: true,
              wholesalePrice: true,
              purchasePrice: true,
              sellingPrice: true,
              reorderLevel: true,
              maxStockLevel: true,
              rackLocation: true,
              warehouseLocation: true,
              storageCondition: true
            }
          }
        }
      });

      // Update medicine storage/commercial details if provided
      const medUpdates: any = {};
      if (data.warehouseLocation !== undefined) medUpdates.warehouseLocation = data.warehouseLocation;
      if (data.storageCondition !== undefined) medUpdates.storageCondition = data.storageCondition;
      if (data.wholesalePrice !== undefined) medUpdates.wholesalePrice = data.wholesalePrice;
      if (data.reorderLevel !== undefined) medUpdates.reorderLevel = data.reorderLevel;
      if (data.rackLocation !== undefined && !batch.medicine.rackLocation) {
        medUpdates.rackLocation = data.rackLocation;
      }

      if (Object.keys(medUpdates).length > 0) {
        await tx.medicine.update({
          where: { id: batch.medicineId },
          data: medUpdates
        });
      }

      // Record Stock Movement if quantity changed
      if (qtyDelta !== 0 && resolvedUserId) {
        const movementType = qtyDelta > 0 ? MovementType.PURCHASE : MovementType.PHYSICAL_COUNT_VARIANCE;
        await tx.stockMovement.create({
          data: {
            batchId: batch.id,
            movementType,
            quantityDelta: qtyDelta,
            balanceAfter: Number(data.quantityOnHand),
            referenceType: 'MANUAL_STOCK_UPDATE',
            referenceId: batch.id,
            userId: resolvedUserId,
            note: data.reason || `Direct stock update (${qtyDelta > 0 ? '+' : ''}${qtyDelta} units)`
          }
        });
      }

      return updatedBatch;
    });
  }

  async transferLocation(id: string, newLocation: string, userId?: string) {
    const batchId = parseBigInt(id, 'Batch ID');
    const batch = await this.prisma.medicineBatch.findUnique({
      where: { id: batchId }
    });
    if (!batch) throw new NotFoundException('Batch not found');

    const previousLocation = batch.rackLocation || 'Unassigned';
    const resolvedUserId = userId ? parseBigInt(userId, 'User ID') : null;

    const updated = await this.prisma.medicineBatch.update({
      where: { id: batch.id },
      data: { rackLocation: newLocation }
    });

    if (resolvedUserId) {
      try {
        await this.prisma.stockMovement.create({
          data: {
            batchId: batch.id,
            movementType: MovementType.PHYSICAL_COUNT_VARIANCE,
            quantityDelta: 0,
            balanceAfter: batch.quantityOnHand,
            referenceType: 'LOCATION_TRANSFER',
            referenceId: batch.id,
            userId: resolvedUserId,
            note: `Location relocated from "${previousLocation}" to "${newLocation}"`
          }
        });
      } catch (e: any) {
        this.logger.error(`Failed to record location transfer movement: ${e.message}`);
      }
    }

    return updated;
  }

  async returnToSupplier(batchId: string, quantity: number, reason: string, userId?: string) {
    const parsedBatchId = parseBigInt(batchId, 'Batch ID');
    const batch = await this.prisma.medicineBatch.findUnique({
      where: { id: parsedBatchId },
      include: {
        medicine: true,
        purchaseItems: {
          include: { purchase: true },
          orderBy: { id: 'desc' },
          take: 1
        }
      }
    });
    if (!batch) throw new NotFoundException('Batch not found');

    const currentQty = Number(batch.quantityOnHand);
    if (quantity <= 0 || quantity > currentQty) {
      throw new BadRequestException(`Invalid return quantity. Maximum returnable: ${currentQty}`);
    }

    const resolvedUserId = userId ? parseBigInt(userId, 'User ID') : null;
    if (!resolvedUserId) {
      throw new BadRequestException('Valid user ID is required to process supplier return');
    }

    const supplierId = batch.purchaseItems?.[0]?.purchase?.supplierId || batch.medicine?.supplierId;
    const newQty = currentQty - quantity;
    const unitCost = Number(batch.costPrice);
    const returnTotal = unitCost * quantity;

    return await this.prisma.$transaction(async (tx) => {
      const updatedBatch = await tx.medicineBatch.update({
        where: { id: batch.id },
        data: { quantityOnHand: newQty }
      });

      await tx.stockMovement.create({
        data: {
          batchId: batch.id,
          movementType: MovementType.PURCHASE_RETURN,
          quantityDelta: -quantity,
          balanceAfter: newQty,
          referenceType: 'SUPPLIER_RETURN',
          referenceId: batch.id,
          userId: resolvedUserId!,
          note: `Supplier Return: ${reason || 'Damaged / Expired / Recalled'}`
        }
      });

      if (supplierId) {
        const prPrefix = process.env.PURCHASE_RETURN_PREFIX || 'PR';
        const returnNumber = `${prPrefix}-${Date.now()}-${randomBytes(2).toString('hex').toUpperCase()}`;
        await tx.purchaseReturn.create({
          data: {
            returnNumber,
            supplierId,
            totalAmount: returnTotal,
            notes: `Batch ${batch.batchNumber} return: ${reason || 'Defective / Expired'}`,
            items: {
              create: [
                {
                  batchId: batch.id,
                  returnQuantity: quantity,
                  unitCost,
                  lineTotal: returnTotal
                }
              ]
            }
          }
        });

        await tx.supplier.update({
          where: { id: supplierId },
          data: {
            currentBalance: { decrement: returnTotal }
          }
        });
      }

      return updatedBatch;
    });
  }
}
