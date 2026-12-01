import { Injectable, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { parseBigInt } from '../common/utils/parse-id.util';

function constantTimeMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService
  ) {}

  private getRefreshTokenExpiryDate(): Date {
    const expirationStr = this.configService.get<string>('JWT_REFRESH_EXPIRATION') || '7d';
    const match = expirationStr.match(/^(\d+)([dhm])$/);
    const expiresAt = new Date();
    if (match) {
      const value = parseInt(match[1], 10);
      const unit = match[2];
      if (unit === 'd') expiresAt.setDate(expiresAt.getDate() + value);
      else if (unit === 'h') expiresAt.setHours(expiresAt.getHours() + value);
      else if (unit === 'm') expiresAt.setMinutes(expiresAt.getMinutes() + value);
      else expiresAt.setDate(expiresAt.getDate() + 7);
    } else {
      expiresAt.setDate(expiresAt.getDate() + 7);
    }
    return expiresAt;
  }

  private getJwtAccessSecret(): string {
    const secret = this.configService.get<string>('JWT_ACCESS_SECRET');
    if (!secret) {
      throw new Error('FATAL SECURITY ERROR: JWT_ACCESS_SECRET environment variable is missing');
    }
    return secret;
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [{ username: dto.username }, { email: dto.username }],
        deletedAt: null
      },
      include: {
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true
                  }
                }
              }
            }
          }
        }
      }
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid credentials or account deactivated');
    }

    const isMatch = await argon2.verify(user.passwordHash, dto.password);
    if (!isMatch) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Extract unique roles and permissions
    const roles = user.roles.map((r) => r.role.name);
    const permissionsSet = new Set<string>();
    user.roles.forEach((r) => {
      r.role.permissions.forEach((rp) => {
        permissionsSet.add(rp.permission.code);
      });
    });
    const permissions = Array.from(permissionsSet);

    // Update last login
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() }
    });

    // Generate JWT access token
    const payload = {
      sub: user.id.toString(),
      id: user.id.toString(),
      username: user.username,
      fullName: user.fullName,
      roles,
      permissions
    };

    const accessToken = await this.jwtService.signAsync(payload, {
      secret: this.getJwtAccessSecret(),
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRATION') || '12h'
    });

    // Generate refresh token and save hash (SHA-256 for O(1) indexed lookup)
    const rawRefreshToken = uuidv4();
    const tokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const expiresAt = this.getRefreshTokenExpiryDate();

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt
      }
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      user: {
        id: user.id.toString(),
        username: user.username,
        fullName: user.fullName,
        email: user.email,
        roles,
        permissions
      }
    };
  }

  async getProfile(userId: string) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const user = await this.prisma.user.findUnique({
      where: { id: userBigInt, deletedAt: null },
      include: {
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true
                  }
                }
              }
            }
          }
        }
      }
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User account not found or deactivated');
    }

    const roles = user.roles.map((r) => r.role.name);
    const permissionsSet = new Set<string>();
    user.roles.forEach((r) => {
      r.role.permissions.forEach((rp) => {
        permissionsSet.add(rp.permission.code);
      });
    });

    return {
      id: user.id.toString(),
      username: user.username,
      fullName: user.fullName,
      email: user.email,
      roles,
      permissions: Array.from(permissionsSet)
    };
  }

  async refreshTokens(rawRefreshToken: string) {
    if (!rawRefreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }

    const sha256Hash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const userInclude = {
      user: {
        include: {
          roles: {
            include: {
              role: {
                include: {
                  permissions: {
                    include: {
                      permission: true
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    // 1. Fast O(1) indexed lookup via SHA-256
    let matchedToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256Hash },
      include: userInclude
    });

    if (matchedToken && (matchedToken.isRevoked || matchedToken.expiresAt < new Date())) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // 2. Fallback for legacy argon2-hashed tokens (migrating them smoothly)
    if (!matchedToken) {
      const activeArgonTokens = await this.prisma.refreshToken.findMany({
        where: {
          isRevoked: false,
          expiresAt: { gt: new Date() },
          tokenHash: { startsWith: '$argon2' }
        },
        include: userInclude
      });

      for (const t of activeArgonTokens) {
        const isMatch = await argon2.verify(t.tokenHash, rawRefreshToken).catch(() => false);
        if (isMatch) {
          matchedToken = t;
          break;
        }
      }
    }

    if (!matchedToken || !matchedToken.user || !matchedToken.user.isActive || matchedToken.user.deletedAt !== null) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const user = matchedToken.user;
    const roles = user.roles.map((r: any) => r.role.name);
    const permissionsSet = new Set<string>();
    user.roles.forEach((r: any) => {
      r.role.permissions.forEach((rp: any) => {
        permissionsSet.add(rp.permission.code);
      });
    });
    const permissions = Array.from(permissionsSet);

    // Generate new access token
    const payload = {
      sub: user.id.toString(),
      id: user.id.toString(),
      username: user.username,
      fullName: user.fullName,
      roles,
      permissions
    };

    const accessToken = await this.jwtService.signAsync(payload, {
      secret: this.getJwtAccessSecret(),
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRATION') || '12h'
    });

    // Atomically revoke old token and issue rotated refresh token (SHA-256 indexed)
    const newRawRefreshToken = uuidv4();
    const tokenHash = crypto.createHash('sha256').update(newRawRefreshToken).digest('hex');
    const expiresAt = this.getRefreshTokenExpiryDate();

    await this.prisma.$transaction(async (tx) => {
      const revoked = await tx.refreshToken.updateMany({
        where: { id: matchedToken.id, isRevoked: false },
        data: { isRevoked: true }
      });
      if (revoked.count === 0) {
        throw new UnauthorizedException('Refresh token has already been used or revoked');
      }
      await tx.refreshToken.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt
        }
      });
    });

    return {
      accessToken,
      refreshToken: newRawRefreshToken,
      user: {
        id: user.id.toString(),
        username: user.username,
        fullName: user.fullName,
        email: user.email,
        roles,
        permissions
      }
    };
  }

  async revokeToken(rawRefreshToken?: string) {
    if (!rawRefreshToken) return;
    try {
      const sha256Hash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
      const token = await this.prisma.refreshToken.findUnique({
        where: { tokenHash: sha256Hash }
      });
      if (token) {
        await this.prisma.refreshToken.update({
          where: { id: token.id },
          data: { isRevoked: true }
        });
        return;
      }

      // Legacy fallback
      const activeArgonTokens = await this.prisma.refreshToken.findMany({
        where: {
          isRevoked: false,
          tokenHash: { startsWith: '$argon2' }
        }
      });
      for (const t of activeArgonTokens) {
        const match = await argon2.verify(t.tokenHash, rawRefreshToken).catch(() => false);
        if (match) {
          await this.prisma.refreshToken.update({
            where: { id: t.id },
            data: { isRevoked: true }
          });
          break;
        }
      }
    } catch (err) {
      // Do not fail logout if token cleanup encounters an issue
    }
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const userBigInt = parseBigInt(userId, 'User ID');
    const user = await this.prisma.user.findUnique({
      where: { id: userBigInt, deletedAt: null }
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found or account deactivated');
    }

    const isMatch = await argon2.verify(user.passwordHash, dto.currentPassword);
    if (!isMatch) {
      throw new BadRequestException('Current password does not match');
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const newPasswordHash = await argon2.hash(dto.newPassword);

    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: newPasswordHash }
    });

    // Revoke all existing active refresh tokens on password change
    await this.prisma.refreshToken.updateMany({
      where: { userId: user.id, isRevoked: false },
      data: { isRevoked: true }
    });

    return {
      success: true,
      message: 'Password changed successfully'
    };
  }

  async verifyManagerPin(_userId: string, pin: string) {
    if (!pin || typeof pin !== 'string' || !pin.trim()) {
      throw new BadRequestException('Manager override PIN is required');
    }

    const trimmedPin = pin.trim();

    const recordPinAudit = async (success: boolean, note: string) => {
      try {
        const actorId = BigInt(_userId);
        await this.prisma.auditLog.create({
          data: {
            userId: actorId,
            action: success ? 'MANAGER_PIN_VERIFIED' : 'MANAGER_PIN_FAILED',
            entityType: 'Auth',
            afterData: { success, note }
          }
        });
      } catch {
        // non-blocking audit
      }
    };

    // 1. Check if configured in PharmacySetting
    const pinSetting = await this.prisma.pharmacySetting.findUnique({
      where: { settingKey: 'MANAGER_OVERRIDE_PIN' }
    });

    const dbPinConfigured = Boolean(pinSetting?.settingValue?.trim());
    if (dbPinConfigured && pinSetting?.settingValue) {
      const val = pinSetting.settingValue.trim();
      let match = false;
      if (val.startsWith('$argon2')) {
        try {
          match = await argon2.verify(val, trimmedPin);
        } catch {
          match = false;
        }
      } else {
        match = constantTimeMatch(val, trimmedPin);
      }
      if (match) {
        await recordPinAudit(true, 'Matched DB MANAGER_OVERRIDE_PIN');
        return { success: true, message: 'Manager PIN verified successfully' };
      }
    }

    // 2. Check environment variable override (explicitly configured only — no hardcoded fallback)
    const envPin = process.env.MANAGER_OVERRIDE_PIN?.trim();
    if (envPin && constantTimeMatch(envPin, trimmedPin)) {
      await recordPinAudit(true, 'Matched env MANAGER_OVERRIDE_PIN');
      return { success: true, message: 'Manager PIN verified successfully' };
    }

    if (!dbPinConfigured && !envPin) {
      await recordPinAudit(false, 'Manager PIN not configured');
      throw new BadRequestException('Manager override PIN is not configured on the server');
    }

    await recordPinAudit(false, 'Invalid manager PIN attempt');
    throw new BadRequestException('Invalid manager override PIN');
  }
}

