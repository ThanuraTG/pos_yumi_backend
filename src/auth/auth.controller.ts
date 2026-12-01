import { Controller, Post, Body, Get, UseGuards, Req, Res, HttpCode, HttpStatus } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { VerifyPinDto } from './dto/verify-pin.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Response } from 'express';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.login(dto);

    // Set HttpOnly refresh token cookie
    const cookieMaxAgeMs = (Number(process.env.JWT_REFRESH_COOKIE_DAYS) || 7) * 24 * 60 * 60 * 1000;
    const cookieSameSite = (process.env.COOKIE_SAME_SITE as 'strict' | 'lax' | 'none') || 'strict';

    res.cookie('refreshToken', result.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: cookieSameSite,
      maxAge: cookieMaxAgeMs,
      path: '/'
    });

    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: result.user
    };
  }

  @Post('refresh')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: any,
    @Body('refreshToken') bodyToken: string,
    @Res({ passthrough: true }) res: Response
  ) {
    const rawToken = req.cookies?.refreshToken || bodyToken;
    const result = await this.authService.refreshTokens(rawToken);

    const cookieMaxAgeMs = (Number(process.env.JWT_REFRESH_COOKIE_DAYS) || 7) * 24 * 60 * 60 * 1000;
    const cookieSameSite = (process.env.COOKIE_SAME_SITE as 'strict' | 'lax' | 'none') || 'strict';

    res.cookie('refreshToken', result.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: cookieSameSite,
      maxAge: cookieMaxAgeMs,
      path: '/'
    });

    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: result.user
    };
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async getProfile(@CurrentUser('sub') userId: string) {
    return await this.authService.getProfile(userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @CurrentUser('sub') userId: string,
    @Body() dto: ChangePasswordDto
  ) {
    return await this.authService.changePassword(userId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('verify-manager-pin')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async verifyManagerPin(
    @CurrentUser('sub') userId: string,
    @Body() dto: VerifyPinDto
  ) {
    return await this.authService.verifyManagerPin(userId, dto.pin);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Req() req: any,
    @Body('refreshToken') bodyToken: string,
    @Res({ passthrough: true }) res: Response
  ) {
    const rawToken = req.cookies?.refreshToken || bodyToken;
    if (rawToken) {
      await this.authService.revokeToken(rawToken);
    }

    const cookieSameSite = (process.env.COOKIE_SAME_SITE as 'strict' | 'lax' | 'none') || 'strict';
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: cookieSameSite,
      path: '/'
    });
    return { message: 'Logged out successfully' };
  }
}

