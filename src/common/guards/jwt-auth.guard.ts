import { Injectable, CanActivate, ExecutionContext, UnauthorizedException, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { PrismaService } from '../../database/prisma.service';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly reflector: Reflector,
    @Optional() private readonly prisma?: PrismaService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Authentication token missing or malformed');
    }

    const token = authHeader.split(' ')[1];
    try {
      const secret = this.configService.get<string>('JWT_ACCESS_SECRET');
      if (!secret) {
        throw new UnauthorizedException('Server configuration error: JWT secret missing');
      }
      const payload = await this.jwtService.verifyAsync(token, {
        secret
      });
      if (payload && payload.sub && !payload.id) {
        payload.id = payload.sub;
      }

      if (this.prisma && payload?.sub) {
        let userBigInt: bigint;
        try {
          userBigInt = BigInt(String(payload.sub));
        } catch {
          throw new UnauthorizedException('Invalid user identifier in token');
        }
        const dbUser = await this.prisma.user.findUnique({
          where: { id: userBigInt },
          select: { id: true, isActive: true, deletedAt: true }
        });
        if (!dbUser || !dbUser.isActive || dbUser.deletedAt !== null) {
          throw new UnauthorizedException('User account is inactive or deleted');
        }
      }

      request.user = payload;
      return true;
    } catch (err) {
      if (err instanceof UnauthorizedException) {
        throw err;
      }
      throw new UnauthorizedException('Authentication token invalid or expired');
    }
  }
}

