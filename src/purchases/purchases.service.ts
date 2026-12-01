import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { CreatePurchaseOrderDto } from './dto/create-po.dto';
import { SavePurchaseOrderDraftDto } from './dto/save-draft.dto';
import { ReceiveGoodsDto } from './dto/receive-grn.dto';
import { SaveGrnDraftDto } from './dto/save-grn-draft.dto';
import { PurchaseStatus, MovementType, BatchStatus, SupplierPayMethod } from '@prisma/client';
import { generateRefCode } from '../common/utils/code-generator.util';
import { parseBigInt, normalizePagination } from '../common/utils/parse-id.util';

@Injectable()
export class PurchasesService {
  constructor(private readonly prisma: PrismaService) {}

  async createPurchaseOrder(userId: string, dto: CreatePurchaseOrderDto) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const supplierBigInt = parseBigInt(dto.supplierId, 'Supplier ID');
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Purchase order must contain at least one item.');
    }

    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierBigInt }
    });
    if (!supplier) throw new NotFoundException('Supplier not found');

    let subtotal = 0;
    const poItems: any[] = [];

    for (const item of dto.items) {
      const qty = Number(item.orderedQuantity ?? item.quantity ?? 1);
      const unitCost = Number(item.estimatedUnitCost ?? item.unitCost ?? 0);
      const lineTotal = qty * unitCost;
      subtotal += lineTotal;
      poItems.push({
        medicineId: parseBigInt(item.medicineId, 'Medicine ID'),
        batchNumber: 'PENDING',
        expiryDate: new Date('2099-12-31'),
        orderedQuantity: qty,
        unitCost: unitCost,
        sellingPrice: 0,
        lineTotal
      });
    }

    const poPrefix = process.env.PO_PREFIX || 'PO';
    const poNumber = generateRefCode(poPrefix);

    // If upgrading an existing draft
    if (dto.draftId) {
      const draftBigInt = parseBigInt(dto.draftId, 'Draft ID');
      const existingDraft = await this.prisma.purchase.findUnique({
        where: { id: draftBigInt }
      });
      if (existingDraft) {
        if (existingDraft.status !== PurchaseStatus.DRAFT) {
          throw new BadRequestException(`Purchase ${dto.draftId} is not a DRAFT and cannot be overwritten.`);
        }
        const updatedPo = await this.prisma.$transaction(async (tx) => {
          await tx.purchaseItem.deleteMany({ where: { purchaseId: existingDraft.id } });

          return await tx.purchase.update({
            where: { id: existingDraft.id },
            data: {
              purchaseNumber: poNumber,
              supplierId: supplierBigInt,
              status: PurchaseStatus.ORDERED,
              subtotal,
              totalAmount: subtotal,
              createdBy: userBigInt,
              items: {
                create: poItems
              }
            },
            include: {
              items: {
                include: { medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true } } }
              },
              supplier: true
            }
          });
        });

        await this.deleteDraftMeta(existingDraft.id);
        return updatedPo;
      }
    }

    return await this.prisma.purchase.create({
      data: {
        purchaseNumber: poNumber,
        supplierId: supplierBigInt,
        status: PurchaseStatus.ORDERED,
        subtotal,
        totalAmount: subtotal,
        createdBy: userBigInt,
        items: {
          create: poItems
        }
      },
      include: {
        items: {
          include: { medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true } } }
        },
        supplier: true
      }
    });
  }

  async approvePO(id: string, userId: string) {
    const poBigInt = parseBigInt(id, 'Purchase Order ID');
    const po = await this.prisma.purchase.findUnique({ where: { id: poBigInt } });
    if (!po) throw new NotFoundException('Purchase Order not found');
    if (po.status !== PurchaseStatus.DRAFT && po.status !== PurchaseStatus.ORDERED) {
      throw new BadRequestException(`Cannot approve purchase order with status ${po.status}.`);
    }

    return await this.prisma.purchase.update({
      where: { id: po.id },
      data: { status: PurchaseStatus.ORDERED }
    });
  }

  async cancelPO(id: string, userId: string, reason?: string) {
    const poBigInt = parseBigInt(id, 'Purchase Order ID');
    const po = await this.prisma.purchase.findUnique({ where: { id: poBigInt } });
    if (!po) throw new NotFoundException('Purchase Order not found');
    if (
      po.status === PurchaseStatus.RECEIVED ||
      po.status === PurchaseStatus.PARTIALLY_RECEIVED ||
      po.status === PurchaseStatus.CANCELLED
    ) {
      throw new BadRequestException(`Cannot cancel purchase order with status ${po.status}.`);
    }

    const updated = await this.prisma.purchase.update({
      where: { id: po.id },
      data: { status: PurchaseStatus.CANCELLED }
    });

    try {
      await this.prisma.auditLog.create({
        data: {
          userId: parseBigInt(userId, 'User ID'),
          action: 'CANCEL_PURCHASE_ORDER',
          entityType: 'Purchase',
          entityId: po.id,
          afterData: { status: PurchaseStatus.CANCELLED, reason: reason || 'Cancelled by user' }
        }
      });
    } catch {
      // ignore audit log error
    }

    return updated;
  }

  async receiveGoods(userId: string, dto: ReceiveGoodsDto) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const supplierBigInt = parseBigInt(dto.supplierId, 'Supplier ID');
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('GRN must contain at least one item.');
    }

    return await this.prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUnique({
        where: { id: supplierBigInt }
      });
      if (!supplier) throw new NotFoundException('Supplier not found');

      let invoiceSubtotal = 0;
      const grnItems: any[] = [];
      const stockMovementsToCreate: any[] = [];

      for (const item of dto.items) {
        const medicineBigInt = parseBigInt(item.medicineId, 'Medicine ID');
        const med = await tx.medicine.findUnique({ where: { id: medicineBigInt } });
        if (!med || med.deletedAt !== null) {
          throw new NotFoundException(`Medicine ID ${item.medicineId} not found.`);
        }

        const expiry = new Date(item.expiryDate);
        if (isNaN(expiry.getTime()) || expiry <= new Date()) {
          throw new BadRequestException(
            `Cannot receive already expired or invalid-expiry stock: Batch ${item.batchNumber}`
          );
        }

        const billedQty = Number(item.receivedQuantity ?? item.quantity ?? 0);
        if (billedQty <= 0) {
          throw new BadRequestException(`Received quantity must be positive for Batch ${item.batchNumber}`);
        }
        const bonusQty = Math.max(0, Number(item.bonusQuantity || 0));
        const totalReceivedQty = billedQty + bonusQty;

        // Weighted Average Landed Cost Calculation for this delivery
        const effectiveUnitCost = totalReceivedQty > 0 ? (billedQty * item.unitCost) / totalReceivedQty : item.unitCost;
        const lineTotal = billedQty * item.unitCost;
        invoiceSubtotal += lineTotal;

        const existingBatch = await tx.medicineBatch.findUnique({
          where: {
            uk_medicine_batch: {
              medicineId: medicineBigInt,
              batchNumber: item.batchNumber
            }
          }
        });
        if (existingBatch && existingBatch.status === BatchStatus.QUARANTINED) {
          throw new BadRequestException(
            `Existing batch ${item.batchNumber} is ${existingBatch.status}. Cannot receive additional stock under a quarantined batch number.`
          );
        }

        // Create or update batch without overwriting quarantined status
        const batch = await tx.medicineBatch.upsert({
          where: {
            uk_medicine_batch: {
              medicineId: medicineBigInt,
              batchNumber: item.batchNumber
            }
          },
          update: {
            quantityOnHand: { increment: totalReceivedQty },
            costPrice: effectiveUnitCost,
            sellingPrice: item.sellingPrice,
            expiryDate: expiry,
            status: BatchStatus.ACTIVE
          },
          create: {
            medicineId: medicineBigInt,
            batchNumber: item.batchNumber,
            expiryDate: expiry,
            costPrice: effectiveUnitCost,
            sellingPrice: item.sellingPrice,
            quantityOnHand: totalReceivedQty,
            status: BatchStatus.ACTIVE
          }
        });

        // Keep master medicine cost and selling price in sync with the latest GRN delivery
        await tx.medicine.update({
          where: { id: medicineBigInt },
          data: {
            purchasePrice: effectiveUnitCost,
            sellingPrice: item.sellingPrice
          }
        });

        grnItems.push({
          medicineId: medicineBigInt,
          batchId: batch.id,
          batchNumber: item.batchNumber,
          expiryDate: expiry,
          orderedQuantity: billedQty,
          receivedQuantity: billedQty,
          bonusQuantity: bonusQty,
          unitCost: effectiveUnitCost,
          sellingPrice: item.sellingPrice,
          lineTotal
        });

        // Queue to Immutable Stock Movement Ledger
        stockMovementsToCreate.push({
          batchId: batch.id,
          movementType: MovementType.PURCHASE,
          quantityDelta: totalReceivedQty,
          balanceAfter: batch.quantityOnHand,
          referenceType: 'GRN_PURCHASE',
          userId: userBigInt,
          note: `GRN Received: ${billedQty} billed + ${bonusQty} bonus units`
        });
      }

      const discount = Math.max(0, Number(dto.discountAmount || 0));
      const tax = Math.max(0, Number(dto.taxAmount || 0));
      const totalAmount = Math.max(0, Number((invoiceSubtotal - discount + tax).toFixed(2)));
      const amountPaid = Math.max(0, Number(dto.amountPaid || 0));
      if (amountPaid > totalAmount + 0.01) {
        throw new BadRequestException(
          `Amount paid (${amountPaid.toFixed(2)}) cannot exceed GRN total (${totalAmount.toFixed(2)})`
        );
      }

      const grnPrefix = process.env.GRN_PREFIX || 'GRN';
      const invPrefix = process.env.INVOICE_PREFIX || 'INV';
      const purchaseNumber = generateRefCode(grnPrefix);
      const purchase = await tx.purchase.create({
        data: {
          purchaseNumber,
          supplierId: supplierBigInt,
          supplierInvoiceNo: dto.supplierInvoiceNo || dto.invoiceReference || generateRefCode(invPrefix),
          status: PurchaseStatus.RECEIVED,
          subtotal: invoiceSubtotal,
          discountAmount: discount,
          taxAmount: tax,
          totalAmount: totalAmount,
          amountPaid: amountPaid,
          createdBy: userBigInt,
          receivedAt: new Date(),
          items: {
            create: grnItems
          }
        },
        include: {
          items: {
            include: { medicine: true, batch: true }
          },
          supplier: true
        }
      });

      // Append to Immutable Stock Movement Ledger with the actual purchase.id
      for (const sm of stockMovementsToCreate) {
        await tx.stockMovement.create({
          data: {
            ...sm,
            referenceId: purchase.id
          }
        });
      }

      // If initial payment was made during intake
      if (amountPaid > 0) {
        const payMethod = (dto.paymentMethod as SupplierPayMethod) || SupplierPayMethod.BANK_TRANSFER;
        await tx.supplierPayment.create({
          data: {
            paymentNumber: generateRefCode('SP'),
            supplierId: supplierBigInt,
            purchaseId: purchase.id,
            amount: amountPaid,
            paymentMethod: payMethod,
            paymentReference: dto.paymentReference || 'GRN Initial Payment',
            createdBy: userBigInt
          }
        });
      }

      // If purchase linked to a prior Purchase Order, update PO tracking and status (PARTIALLY_RECEIVED vs RECEIVED)
      if (dto.purchaseOrderId) {
        const poBigInt = parseBigInt(dto.purchaseOrderId, 'Purchase Order ID');
        const po = await tx.purchase.findUnique({
          where: { id: poBigInt },
          include: { items: true }
        });
        if (!po) {
          throw new NotFoundException(`Linked Purchase Order ${dto.purchaseOrderId} not found.`);
        }

        let totalOrdered = 0;
        let totalReceived = 0;

        for (const poItem of po.items) {
          const ordered = Number(poItem.orderedQuantity || 0);
          totalOrdered += ordered;

          const matchingGrnItems = dto.items.filter(
            (gi) => gi.medicineId.toString() === poItem.medicineId.toString()
          );
          const newlyReceived = matchingGrnItems.reduce(
            (sum, gi) => sum + Number(gi.receivedQuantity ?? gi.quantity ?? 0),
            0
          );
          const prevReceived = Number(poItem.receivedQuantity || 0);
          const newReceived = prevReceived + newlyReceived;
          totalReceived += newReceived;

          if (newlyReceived > 0) {
            await tx.purchaseItem.update({
              where: { id: poItem.id },
              data: {
                receivedQuantity: newReceived
              }
            });
          }
        }

        const updatedPoStatus =
          totalReceived >= totalOrdered
            ? PurchaseStatus.RECEIVED
            : totalReceived > 0
            ? PurchaseStatus.PARTIALLY_RECEIVED
            : po.status;

        await tx.purchase.update({
          where: { id: po.id },
          data: { status: updatedPoStatus }
        });
      }

      // Update supplier outstanding balance (Net trade payable: totalAmount - amountPaid)
      const netPayable = totalAmount - amountPaid;
      if (netPayable !== 0) {
        await tx.supplier.update({
          where: { id: supplierBigInt },
          data: {
            currentBalance: { increment: netPayable }
          }
        });
      }

      // If linked to a prior GRN draft, delete ONLY if its status is still DRAFT
      if (dto.draftId) {
        const draftBigInt = parseBigInt(dto.draftId, 'Draft ID');
        const draftPurchase = await tx.purchase.findUnique({
          where: { id: draftBigInt },
          select: { id: true, status: true }
        });
        if (draftPurchase && draftPurchase.status === PurchaseStatus.DRAFT) {
          await tx.purchaseItem.deleteMany({ where: { purchaseId: draftBigInt } });
          await tx.purchase.delete({ where: { id: draftBigInt } });
          await tx.pharmacySetting.deleteMany({ where: { settingKey: `GRN_DRAFT_META_${dto.draftId}` } });
        }
      }

      return purchase;
    });
  }

  async recordPayment(
    purchaseId: string,
    userId: string,
    data: { amount: number; paymentMethod: SupplierPayMethod; paymentReference?: string }
  ) {
    const parsedPurchaseId = parseBigInt(purchaseId, 'Purchase ID');
    const parsedUserId = parseBigInt(userId, 'User ID');
    const purchase = await this.prisma.purchase.findUnique({
      where: { id: parsedPurchaseId },
      include: { supplier: true }
    });
    if (!purchase) throw new NotFoundException('Purchase record not found');

    if (purchase.status === PurchaseStatus.DRAFT || purchase.status === PurchaseStatus.CANCELLED) {
      throw new BadRequestException(`Cannot record payment against a purchase with status "${purchase.status}"`);
    }

    const paymentAmount = Number(data.amount);
    if (paymentAmount <= 0) throw new BadRequestException('Payment amount must be greater than 0');

    const totalAmount = Number(purchase.totalAmount);
    const amountPaid = Number(purchase.amountPaid);
    const balanceRemaining = Math.max(0, totalAmount - amountPaid);
    if (paymentAmount > balanceRemaining + 0.01) {
      throw new BadRequestException(
        `Payment amount (${paymentAmount.toFixed(2)}) cannot exceed outstanding balance (${balanceRemaining.toFixed(2)})`
      );
    }

    return await this.prisma.$transaction(async (tx) => {
      const paymentNumber = generateRefCode('SP');

      // Create SupplierPayment linked to purchase
      const payment = await tx.supplierPayment.create({
        data: {
          paymentNumber,
          supplierId: purchase.supplierId,
          purchaseId: purchase.id,
          amount: paymentAmount,
          paymentMethod: data.paymentMethod || SupplierPayMethod.BANK_TRANSFER,
          paymentReference: data.paymentReference || 'Purchase Invoice Settlement',
          createdBy: parsedUserId
        }
      });

      // Increment amountPaid on Purchase
      const updatedPurchase = await tx.purchase.update({
        where: { id: purchase.id },
        data: {
          amountPaid: { increment: paymentAmount }
        }
      });

      // Deduct from supplier currentBalance
      await tx.supplier.update({
        where: { id: purchase.supplierId },
        data: {
          currentBalance: { decrement: paymentAmount }
        }
      });

      return { payment, purchase: updatedPurchase };
    });
  }

  async createReturn(
    userId: string,
    data: {
      supplierId: string;
      purchaseId?: string;
      items: Array<{ batchId: string; quantity: number; unitCost: number; reason?: string }>;
      notes?: string;
    }
  ) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const supplierBigInt = parseBigInt(data.supplierId, 'Supplier ID');
    if (!data.items || data.items.length === 0) {
      throw new BadRequestException('Purchase return must include at least one item.');
    }

    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierBigInt } });
    if (!supplier) throw new NotFoundException('Supplier not found');

    return await this.prisma.$transaction(async (tx) => {
      let returnTotal = 0;
      const returnItemsToCreate: any[] = [];
      const stockMovementsToCreate: any[] = [];

      for (const item of data.items) {
        const batchBigInt = parseBigInt(item.batchId, 'Batch ID');
        const batch = await tx.medicineBatch.findUnique({
          where: { id: batchBigInt },
          include: {
            medicine: { select: { supplierId: true } },
            purchaseItems: {
              include: { purchase: { select: { supplierId: true } } }
            }
          }
        });
        if (!batch) throw new NotFoundException(`Batch ID ${item.batchId} not found`);

        const linkedSuppliers = (batch.purchaseItems || [])
          .map((pi) => pi.purchase?.supplierId)
          .filter(Boolean);
        const matchesSupplier =
          linkedSuppliers.some((sId) => sId === supplierBigInt) ||
          (linkedSuppliers.length === 0 &&
            (!batch.medicine?.supplierId || batch.medicine.supplierId === supplierBigInt));

        if (!matchesSupplier) {
          throw new BadRequestException(
            `Batch ${batch.batchNumber} belongs to a different supplier and cannot be returned under supplier ${supplier.name}.`
          );
        }

        if (item.quantity <= 0) {
          throw new BadRequestException(`Return quantity must be greater than zero for batch ${batch.batchNumber}`);
        }
        const currentQty = Number(batch.quantityOnHand);
        if (item.quantity > currentQty) {
          throw new BadRequestException(
            `Insufficient stock to return batch ${batch.batchNumber}. Available: ${currentQty}, requested: ${item.quantity}`
          );
        }

        const authoritativeUnitCost = Number(batch.costPrice);
        const lineTotal = Number((item.quantity * authoritativeUnitCost).toFixed(2));
        returnTotal += lineTotal;

        // Deduct from batch
        const updatedBatch = await tx.medicineBatch.update({
          where: { id: batch.id },
          data: {
            quantityOnHand: { decrement: item.quantity }
          }
        });

        returnItemsToCreate.push({
          batchId: batch.id,
          returnQuantity: item.quantity,
          unitCost: authoritativeUnitCost,
          lineTotal
        });

        // Queue stock movement ledger entry
        stockMovementsToCreate.push({
          batchId: batch.id,
          movementType: MovementType.PURCHASE_RETURN,
          quantityDelta: -item.quantity,
          balanceAfter: updatedBatch.quantityOnHand,
          referenceType: 'PURCHASE_RETURN',
          userId: userBigInt,
          note: `Supplier Return: ${item.reason || data.notes || 'Damaged/Defective lot'}`
        });
      }

      const prPrefix = process.env.PURCHASE_RETURN_PREFIX || 'PR';
      const returnNumber = generateRefCode(prPrefix);
      const pReturn = await tx.purchaseReturn.create({
        data: {
          returnNumber,
          supplierId: supplierBigInt,
          totalAmount: returnTotal,
          notes: data.notes || null,
          items: {
            create: returnItemsToCreate
          }
        },
        include: { items: true }
      });

      // Append to Immutable Stock Movement Ledger with the actual pReturn.id
      for (const sm of stockMovementsToCreate) {
        await tx.stockMovement.create({
          data: {
            ...sm,
            referenceId: pReturn.id
          }
        });
      }

      // Deduct from supplier trade balance
      await tx.supplier.update({
        where: { id: supplierBigInt },
        data: {
          currentBalance: { decrement: returnTotal }
        }
      });

      return pReturn;
    });
  }

  async findAllReturns() {
    return await this.prisma.purchaseReturn.findMany({
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        items: true
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  async findAll(rawPage = 1, rawLimit = 20, status?: PurchaseStatus) {
    const { page, limit, skip } = normalizePagination(rawPage, rawLimit, 20, 1000);
    const where: any = {};
    if (status) where.status = status;

    const [items, total] = await Promise.all([
      this.prisma.purchase.findMany({
        where,
        skip,
        take: limit,
        include: {
          supplier: { select: { id: true, name: true, phone: true, paymentTerms: true } },
          creator: { select: { fullName: true } },
          items: {
            include: {
              medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true } }
            }
          },
          payments: true
        },
        orderBy: { createdAt: 'desc' }
      }),
      this.prisma.purchase.count({ where })
    ]);

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
    };
  }

  private async getDraftMeta(purchaseId: string | bigint): Promise<any> {
    try {
      const setting = await this.prisma.pharmacySetting.findUnique({
        where: { settingKey: `PO_DRAFT_META_${purchaseId}` }
      });
      if (setting && setting.settingValue) {
        return JSON.parse(setting.settingValue);
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  private async saveDraftMeta(purchaseId: string | bigint, meta: any): Promise<void> {
    const key = `PO_DRAFT_META_${purchaseId}`;
    const value = JSON.stringify(meta);
    await this.prisma.pharmacySetting.upsert({
      where: { settingKey: key },
      update: { settingValue: value },
      create: {
        settingKey: key,
        settingValue: value,
        description: `Draft metadata for PO ${purchaseId}`
      }
    });
  }

  private async deleteDraftMeta(purchaseId: string | bigint): Promise<void> {
    try {
      await this.prisma.pharmacySetting.deleteMany({
        where: { settingKey: `PO_DRAFT_META_${purchaseId}` }
      });
    } catch (e) {
      // ignore
    }
  }

  async saveDraft(userId: string, dto: SavePurchaseOrderDraftDto) {
    const userBigInt = parseBigInt(userId, 'User ID');
    let supplierBigInt: bigint | null = null;
    let hasExplicitSupplier = false;

    if (dto.supplierId && dto.supplierId.trim() !== '') {
      supplierBigInt = parseBigInt(dto.supplierId, 'Supplier ID');
      const s = await this.prisma.supplier.findUnique({ where: { id: supplierBigInt } });
      if (!s) {
        throw new NotFoundException(`Supplier ID ${dto.supplierId} not found`);
      }
      hasExplicitSupplier = true;
    }

    if (!supplierBigInt) {
      const firstSupplier = await this.prisma.supplier.findFirst();
      if (!firstSupplier) {
        throw new BadRequestException('No supplier available in database to attach draft');
      }
      supplierBigInt = firstSupplier.id;
      hasExplicitSupplier = false;
    }

    let subtotal = 0;
    const poItems: any[] = [];
    const itemsMeta: any[] = [];

    if (dto.items && Array.isArray(dto.items)) {
      for (const item of dto.items) {
        if (!item.medicineId) continue;
        const qty = Number(item.orderedQuantity ?? item.quantity ?? 1);
        const unitCost = Number(item.estimatedUnitCost ?? item.unitCost ?? 0);
        const lineTotal = qty * unitCost;
        subtotal += lineTotal;
        poItems.push({
          medicineId: parseBigInt(item.medicineId, 'Medicine ID'),
          batchNumber: 'PENDING',
          expiryDate: new Date('2099-12-31'),
          orderedQuantity: qty,
          unitCost: unitCost,
          sellingPrice: 0,
          lineTotal
        });
        itemsMeta.push({
          medicineId: item.medicineId,
          notes: item.notes || ''
        });
      }
    }

    const meta = {
      hasExplicitSupplier,
      expectedDeliveryDate: dto.expectedDeliveryDate || null,
      notes: dto.notes || '',
      itemsMeta
    };

    if (dto.id) {
      const draftBigInt = parseBigInt(dto.id, 'Draft ID');
      const existingDraft = await this.prisma.purchase.findUnique({
        where: { id: draftBigInt }
      });

      if (existingDraft && existingDraft.status === PurchaseStatus.DRAFT) {
          const updated = await this.prisma.$transaction(async (tx) => {
            await tx.purchaseItem.deleteMany({
              where: { purchaseId: existingDraft.id }
            });

            return await tx.purchase.update({
              where: { id: existingDraft.id },
              data: {
                supplierId: supplierBigInt,
                subtotal,
                totalAmount: subtotal,
                updatedAt: new Date(),
                items: {
                  create: poItems
                }
              },
              include: {
                supplier: { select: { id: true, name: true, phone: true } },
                creator: { select: { fullName: true } },
                items: {
                  include: {
                    medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true } }
                  }
                }
              }
            });
          });

          await this.saveDraftMeta(updated.id, meta);

          return {
            ...updated,
            id: updated.id.toString(),
            meta,
            hasExplicitSupplier
          };
        }
        if (existingDraft && existingDraft.status !== PurchaseStatus.DRAFT) {
          throw new BadRequestException('Cannot overwrite a non-draft purchase order');
        }
    }

    // Create a new draft
    const draftNumber = generateRefCode('PO-DRAFT');
    const newDraft = await this.prisma.purchase.create({
      data: {
        purchaseNumber: draftNumber,
        supplierId: supplierBigInt,
        status: PurchaseStatus.DRAFT,
        subtotal,
        totalAmount: subtotal,
        createdBy: userBigInt,
        items: {
          create: poItems
        }
      },
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        creator: { select: { fullName: true } },
        items: {
          include: {
            medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true } }
          }
        }
      }
    });

    await this.saveDraftMeta(newDraft.id, meta);

    return {
      ...newDraft,
      id: newDraft.id.toString(),
      meta,
      hasExplicitSupplier
    };
  }

  async findAllDrafts() {
    const drafts = await this.prisma.purchase.findMany({
      where: {
        status: PurchaseStatus.DRAFT,
        NOT: { purchaseNumber: { startsWith: 'GRN-DRAFT-' } }
      },
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        creator: { select: { fullName: true } },
        items: {
          include: {
            medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true } }
          }
        }
      },
      orderBy: { updatedAt: 'desc' }
    });

    return await Promise.all(
      drafts.map(async (d) => {
        const meta = await this.getDraftMeta(d.id);
        const hasExplicitSupplier = meta?.hasExplicitSupplier !== false;
        return {
          ...d,
          id: d.id.toString(),
          supplierId: hasExplicitSupplier ? d.supplierId : null,
          supplier: hasExplicitSupplier ? d.supplier : null,
          hasExplicitSupplier,
          meta: meta || {
            hasExplicitSupplier,
            expectedDeliveryDate: null,
            notes: '',
            itemsMeta: []
          }
        };
      })
    );
  }

  async findDraftById(id: string) {
    const draft = await this.prisma.purchase.findFirst({
      where: { id: parseBigInt(id, 'Draft ID'), status: PurchaseStatus.DRAFT },
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        creator: { select: { fullName: true } },
        items: {
          include: {
            medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true } }
          }
        }
      }
    });

    if (!draft) throw new NotFoundException('Draft purchase order not found');

    const meta = await this.getDraftMeta(draft.id);
    const hasExplicitSupplier = meta?.hasExplicitSupplier !== false;
    return {
      ...draft,
      id: draft.id.toString(),
      supplierId: hasExplicitSupplier ? draft.supplierId : null,
      supplier: hasExplicitSupplier ? draft.supplier : null,
      hasExplicitSupplier,
      meta: meta || {
        hasExplicitSupplier,
        expectedDeliveryDate: null,
        notes: '',
        itemsMeta: []
      }
    };
  }

  async deleteDraft(id: string) {
    const draft = await this.prisma.purchase.findUnique({
      where: { id: parseBigInt(id, 'Draft ID') }
    });
    if (!draft) throw new NotFoundException('Draft not found');
    if (draft.status !== PurchaseStatus.DRAFT) {
      throw new BadRequestException('Cannot delete a non-draft purchase order');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.purchaseItem.deleteMany({ where: { purchaseId: draft.id } });
      await tx.purchase.delete({ where: { id: draft.id } });
    });

    await this.deleteDraftMeta(draft.id);

    return { message: 'Draft deleted successfully', id };
  }

  private async getGrnDraftMeta(purchaseId: string | bigint): Promise<any> {
    try {
      const setting = await this.prisma.pharmacySetting.findUnique({
        where: { settingKey: `GRN_DRAFT_META_${purchaseId}` }
      });
      if (setting && setting.settingValue) {
        return JSON.parse(setting.settingValue);
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  private async saveGrnDraftMeta(purchaseId: string | bigint, meta: any): Promise<void> {
    const key = `GRN_DRAFT_META_${purchaseId}`;
    const value = JSON.stringify(meta);
    await this.prisma.pharmacySetting.upsert({
      where: { settingKey: key },
      update: { settingValue: value },
      create: {
        settingKey: key,
        settingValue: value,
        description: `Draft metadata for GRN ${purchaseId}`
      }
    });
  }

  private async deleteGrnDraftMeta(purchaseId: string | bigint): Promise<void> {
    try {
      await this.prisma.pharmacySetting.deleteMany({
        where: { settingKey: `GRN_DRAFT_META_${purchaseId}` }
      });
    } catch (e) {
      // ignore
    }
  }

  async saveGrnDraft(userId: string, dto: SaveGrnDraftDto) {
    const userBigInt = parseBigInt(userId, 'User ID');
    let supplierBigInt: bigint | null = null;
    let hasExplicitSupplier = false;

    if (dto.supplierId && dto.supplierId.trim() !== '') {
      supplierBigInt = parseBigInt(dto.supplierId, 'Supplier ID');
      const s = await this.prisma.supplier.findUnique({ where: { id: supplierBigInt } });
      if (!s) {
        throw new NotFoundException(`Supplier ID ${dto.supplierId} not found`);
      }
      hasExplicitSupplier = true;
    }

    if (!supplierBigInt) {
      const firstSupplier = await this.prisma.supplier.findFirst();
      if (!firstSupplier) {
        throw new BadRequestException('No supplier available in database to attach draft');
      }
      supplierBigInt = firstSupplier.id;
      hasExplicitSupplier = false;
    }

    let subtotal = 0;
    const grnItems: any[] = [];
    const itemsMeta: any[] = [];

    if (dto.items && Array.isArray(dto.items)) {
      for (const item of dto.items) {
        if (!item.medicineId) continue;
        const qty = Number(item.quantity ?? item.receivedQuantity ?? 1);
        const unitCost = Number(item.unitCost ?? 0);
        const sellingPrice = Number(item.sellingPrice ?? 0);
        const bonusQty = Number(item.bonusQuantity ?? 0);
        const lineTotal = qty * unitCost;
        subtotal += lineTotal;

        let expiry = new Date('2099-12-31');
        if (item.expiryDate) {
          try {
            const parsed = new Date(item.expiryDate);
            if (!isNaN(parsed.getTime())) {
              expiry = parsed;
            }
          } catch (e) {
            // fallback
          }
        }

        grnItems.push({
          medicineId: parseBigInt(item.medicineId, 'Medicine ID'),
          batchNumber: item.batchNumber || 'PENDING',
          expiryDate: expiry,
          orderedQuantity: qty,
          receivedQuantity: qty,
          bonusQuantity: bonusQty,
          unitCost: unitCost,
          sellingPrice: sellingPrice,
          lineTotal
        });

        itemsMeta.push({
          medicineId: item.medicineId,
          batchNumber: item.batchNumber || '',
          expiryDate: item.expiryDate || '',
          quantity: qty,
          bonusQuantity: bonusQty,
          unitCost: unitCost,
          sellingPrice: sellingPrice
        });
      }
    }

    const discountAmount = Number(dto.discountAmount || 0);
    const taxAmount = Number(dto.taxAmount || 0);
    const totalAmount = Math.max(0, subtotal - discountAmount + taxAmount);
    const amountPaid = Number(dto.amountPaid || 0);

    const meta = {
      hasExplicitSupplier,
      supplierInvoiceNo: dto.supplierInvoiceNo || '',
      purchaseOrderId: dto.purchaseOrderId || null,
      discountAmount,
      taxAmount,
      amountPaid,
      paymentMethod: dto.paymentMethod || 'BANK_TRANSFER',
      paymentReference: dto.paymentReference || '',
      notes: dto.notes || '',
      itemsMeta
    };

    if (dto.id) {
      const draftBigInt = parseBigInt(dto.id, 'Draft ID');
      const existingDraft = await this.prisma.purchase.findUnique({
        where: { id: draftBigInt }
      });

      if (existingDraft && existingDraft.status === PurchaseStatus.DRAFT) {
          const updated = await this.prisma.$transaction(async (tx) => {
            await tx.purchaseItem.deleteMany({
              where: { purchaseId: existingDraft.id }
            });

            return await tx.purchase.update({
              where: { id: existingDraft.id },
              data: {
                supplierId: supplierBigInt,
                supplierInvoiceNo: dto.supplierInvoiceNo || existingDraft.supplierInvoiceNo,
                subtotal,
                discountAmount,
                taxAmount,
                totalAmount,
                amountPaid,
                updatedAt: new Date(),
                items: {
                  create: grnItems
                }
              },
              include: {
                supplier: { select: { id: true, name: true, phone: true } },
                creator: { select: { fullName: true } },
                items: {
                  include: {
                    medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true, sellingPrice: true } }
                  }
                }
              }
            });
          });

          await this.saveGrnDraftMeta(updated.id, meta);

          return {
            ...updated,
            id: updated.id.toString(),
            meta,
            hasExplicitSupplier
          };
        }
        if (existingDraft && existingDraft.status !== PurchaseStatus.DRAFT) {
          throw new BadRequestException('Cannot overwrite a non-draft purchase order');
        }
    }

    // Create a new GRN draft
    const draftNumber = generateRefCode('GRN-DRAFT');
    const newDraft = await this.prisma.purchase.create({
      data: {
        purchaseNumber: draftNumber,
        supplierId: supplierBigInt,
        supplierInvoiceNo: dto.supplierInvoiceNo || null,
        status: PurchaseStatus.DRAFT,
        subtotal,
        discountAmount,
        taxAmount,
        totalAmount,
        amountPaid,
        createdBy: userBigInt,
        items: {
          create: grnItems
        }
      },
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        creator: { select: { fullName: true } },
        items: {
          include: {
            medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true, sellingPrice: true } }
          }
        }
      }
    });

    await this.saveGrnDraftMeta(newDraft.id, meta);

    return {
      ...newDraft,
      id: newDraft.id.toString(),
      meta,
      hasExplicitSupplier
    };
  }

  async findAllGrnDrafts() {
    const drafts = await this.prisma.purchase.findMany({
      where: {
        status: PurchaseStatus.DRAFT,
        purchaseNumber: { startsWith: 'GRN-DRAFT-' }
      },
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        creator: { select: { fullName: true } },
        items: {
          include: {
            medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true, sellingPrice: true } }
          }
        }
      },
      orderBy: { updatedAt: 'desc' }
    });

    return await Promise.all(
      drafts.map(async (d) => {
        const meta = await this.getGrnDraftMeta(d.id);
        const hasExplicitSupplier = meta?.hasExplicitSupplier !== false;
        return {
          ...d,
          id: d.id.toString(),
          supplierId: hasExplicitSupplier ? d.supplierId : null,
          supplier: hasExplicitSupplier ? d.supplier : null,
          hasExplicitSupplier,
          meta: meta || {
            hasExplicitSupplier,
            supplierInvoiceNo: d.supplierInvoiceNo || '',
            purchaseOrderId: null,
            discountAmount: Number(d.discountAmount || 0),
            taxAmount: Number(d.taxAmount || 0),
            amountPaid: Number(d.amountPaid || 0),
            paymentMethod: 'BANK_TRANSFER',
            paymentReference: '',
            notes: '',
            itemsMeta: []
          }
        };
      })
    );
  }

  async findGrnDraftById(id: string) {
    const draft = await this.prisma.purchase.findFirst({
      where: {
        id: parseBigInt(id, 'GRN Draft ID'),
        status: PurchaseStatus.DRAFT
      },
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        creator: { select: { fullName: true } },
        items: {
          include: {
            medicine: { select: { id: true, name: true, brandName: true, strength: true, dosageForm: true, purchasePrice: true, sellingPrice: true } }
          }
        }
      }
    });

    if (!draft) throw new NotFoundException('GRN Draft not found');

    const meta = await this.getGrnDraftMeta(draft.id);
    const hasExplicitSupplier = meta?.hasExplicitSupplier !== false;
    return {
      ...draft,
      id: draft.id.toString(),
      supplierId: hasExplicitSupplier ? draft.supplierId : null,
      supplier: hasExplicitSupplier ? draft.supplier : null,
      hasExplicitSupplier,
      meta: meta || {
        hasExplicitSupplier,
        supplierInvoiceNo: draft.supplierInvoiceNo || '',
        purchaseOrderId: null,
        discountAmount: Number(draft.discountAmount || 0),
        taxAmount: Number(draft.taxAmount || 0),
        amountPaid: Number(draft.amountPaid || 0),
        paymentMethod: 'BANK_TRANSFER',
        paymentReference: '',
        notes: '',
        itemsMeta: []
      }
    };
  }

  async deleteGrnDraft(id: string) {
    const draft = await this.prisma.purchase.findUnique({
      where: { id: parseBigInt(id, 'GRN Draft ID') }
    });
    if (!draft) throw new NotFoundException('GRN Draft not found');
    if (draft.status !== PurchaseStatus.DRAFT) {
      throw new BadRequestException('Cannot delete a non-draft GRN');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.purchaseItem.deleteMany({ where: { purchaseId: draft.id } });
      await tx.purchase.delete({ where: { id: draft.id } });
    });

    await this.deleteGrnDraftMeta(draft.id);

    return { message: 'GRN Draft deleted successfully', id };
  }
}

