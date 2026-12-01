import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export const CurrentUser = createParamDecorator(
  (data: string | undefined, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    if (!request.user) return null;
    if (data === 'id') return request.user.id ?? request.user.sub;
    if (data === 'sub') return request.user.sub ?? request.user.id;
    return data ? request.user[data] : request.user;
  }
);

