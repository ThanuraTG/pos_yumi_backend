import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { CreateExpenseDto, CreateExpenseCategoryDto } from './dto/create-expense.dto';
import { Prisma } from '@prisma/client';
import { parseBigInt } from '../common/utils/parse-id.util';

@Injectable()
export class ExpensesService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(dateFrom?: string, dateTo?: string, categoryId?: string) {
    const where: Prisma.ExpenseWhereInput = {
      ...(categoryId ? { categoryId: parseBigInt(categoryId, 'Category ID') } : {}),
      ...(dateFrom || dateTo
        ? {
            expenseDate: {
              ...(dateFrom && !isNaN(new Date(dateFrom).getTime()) ? { gte: new Date(dateFrom) } : {}),
              ...(dateTo && !isNaN(new Date(dateTo).getTime()) ? { lte: new Date(dateTo) } : {})
            }
          }
        : {})
    };

    const expenses = await this.prisma.expense.findMany({
      where,
      orderBy: { expenseDate: 'desc' },
      include: {
        category: true,
        creator: {
          select: { id: true, fullName: true, username: true }
        }
      }
    });

    return expenses.map((e) => ({
      ...e,
      amount: Number(e.amount)
    }));
  }

  async getCategories() {
    return await this.prisma.expenseCategory.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: { select: { expenses: true } }
      }
    });
  }

  async createCategory(dto: CreateExpenseCategoryDto) {
    return await this.prisma.expenseCategory.upsert({
      where: { name: dto.name },
      update: {},
      create: { name: dto.name }
    });
  }

  async create(userId: string, dto: CreateExpenseDto) {
    const catId = parseBigInt(dto.categoryId, 'Category ID');
    const uId = parseBigInt(userId, 'User ID');

    const category = await this.prisma.expenseCategory.findUnique({
      where: { id: catId }
    });
    if (!category) throw new NotFoundException(`Expense Category ${dto.categoryId} not found`);

    const parsedDate = new Date(dto.expenseDate);
    if (isNaN(parsedDate.getTime())) {
      throw new BadRequestException(`Invalid expenseDate: '${dto.expenseDate}' is not a valid date string`);
    }

    let parsedCashSessionId: bigint | null = null;
    if (dto.cashSessionId) {
      parsedCashSessionId = parseBigInt(dto.cashSessionId, 'Cash Session ID');
      const session = await this.prisma.cashSession.findUnique({ where: { id: parsedCashSessionId } });
      if (!session) {
        throw new NotFoundException(`Cash session ${dto.cashSessionId} not found`);
      }
    }

    const expense = await this.prisma.expense.create({
      data: {
        categoryId: catId,
        amount: new Prisma.Decimal(dto.amount),
        description: dto.description,
        expenseDate: parsedDate,
        voucherAttachmentUrl: dto.voucherAttachmentUrl,
        cashSessionId: parsedCashSessionId,
        createdBy: uId
      },
      include: {
        category: true
      }
    });

    return {
      ...expense,
      amount: Number(expense.amount)
    };
  }

  async delete(id: string) {
    const expenseId = parseBigInt(id, 'Expense ID');
    const existing = await this.prisma.expense.findUnique({
      where: { id: expenseId },
      include: {
        category: true,
        cashSession: { select: { status: true } }
      }
    });
    if (!existing) {
      throw new NotFoundException(`Expense with ID ${id} not found`);
    }
    if (existing.category?.name === 'CASH_DROP') {
      throw new BadRequestException('Cannot delete an automated safe cash drop record');
    }
    if (existing.cashSession?.status === 'CLOSED') {
      throw new BadRequestException('Cannot delete an expense tied to a closed cash session');
    }
    return await this.prisma.expense.delete({
      where: { id: expenseId }
    });
  }
}

