import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { parseBigInt, normalizePagination } from '../common/utils/parse-id.util';

@Injectable()
export class AuditLogsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(rawPage = 1, rawLimit = 50, entityType?: string, action?: string) {
    const { page, limit, skip } = normalizePagination(rawPage, rawLimit, 50, 200);
    const where: any = {};
    if (entityType) where.entityType = entityType;
    if (action) where.action = action;

    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        skip,
        take: limit,
        include: {
          user: {
            select: { id: true, fullName: true, username: true }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      this.prisma.auditLog.count({ where })
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async log(data: {
    userId?: string;
    action: string;
    entityType: string;
    entityId?: string;
    ipAddress?: string;
    userAgent?: string;
    beforeData?: any;
    afterData?: any;
  }) {
    return await this.prisma.auditLog.create({
      data: {
        userId: data.userId ? parseBigInt(data.userId, 'User ID') : null,
        action: data.action,
        entityType: data.entityType,
        entityId: data.entityId ? parseBigInt(data.entityId, 'Entity ID') : null,
        ipAddress: data.ipAddress || null,
        userAgent: data.userAgent || null,
        beforeData: data.beforeData || null,
        afterData: data.afterData || null
      }
    });
  }
}

