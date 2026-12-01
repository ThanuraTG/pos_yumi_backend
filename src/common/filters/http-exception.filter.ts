import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const isHttp = exception instanceof HttpException;
    const status = isHttp
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const resBody = isHttp ? exception.getResponse() : null;
    const errorMessage =
      resBody && typeof resBody === 'object' && 'message' in resBody
        ? (resBody as any).message
        : resBody || (exception instanceof Error ? exception.message : 'Internal server error');

    const safeStringify = (val: unknown): string => {
      try {
        return JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      } catch {
        return String(val);
      }
    };

    if (status >= 500) {
      const stack = exception instanceof Error ? exception.stack : undefined;
      const rawError = exception instanceof Error ? exception.message : safeStringify(exception);
      this.logger.error(
        `[${request.method}] ${request.url} - Status: ${status} - Error: ${rawError}`,
        stack
      );
    } else {
      this.logger.warn(
        `[${request.method}] ${request.url} - Status: ${status} - Message: ${safeStringify(errorMessage)}`
      );
    }

    const clientMessage = status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Internal server error'
      : errorMessage;

    response.status(status).json({
      success: false,
      statusCode: status,
      message: clientMessage,
      timestamp: new Date().toISOString(),
      path: request.url
    });
  }
}

