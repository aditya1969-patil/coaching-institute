import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Response } from 'express';

/**
 * Global filter: HttpExceptions pass through; Prisma known-request errors map
 * to 400/404/409 instead of leaking as 500 (RBAC-22, INJ-10); malformed JSON /
 * oversized bodies map to 400/413. Internal details are logged, never sent.
 */
const PRISMA_STATUS: Record<string, number> = {
  P2002: 409, // unique constraint
  P2025: 404, // record not found
  P2003: 400, // foreign key constraint
  P2014: 400, // required relation violation
  P2000: 400, // value too long
  P2005: 400, // invalid value for field type
  P2006: 400, // invalid value (e.g. bad enum)
  P2007: 400, // data validation error
  P2011: 400, // null constraint
  P2012: 400, // missing required value
  P2019: 400, // input error
  P2020: 400, // value out of range
  P2023: 400, // inconsistent column data
};
const PRISMA_MESSAGE: Record<number, string> = {
  400: 'Invalid request data',
  404: 'Record not found',
  409: 'A record with these values already exists',
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private logger = new Logger('Exceptions');
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        res.status(status).json({ statusCode: status, message: body, error: HttpStatus[status] });
      } else {
        const b = body as Record<string, unknown>;
        res.status(status).json({
          statusCode: status,
          message: b.message ?? exception.message,
          error: b.error ?? HttpStatus[status],
          ...(b.code ? { code: b.code } : {}),
        });
      }
      return;
    }

    const e = exception as { code?: unknown; name?: string; type?: string; status?: number };
    // Prisma known request error (duck-typed: generated client classes vary).
    if (typeof e?.code === 'string' && /^P\d{4}$/.test(e.code)) {
      const status = PRISMA_STATUS[e.code] ?? 400;
      this.logger.warn(`Prisma ${e.code} -> ${status}`);
      res.status(status).json({
        statusCode: status,
        message: PRISMA_MESSAGE[status] ?? 'Invalid request data',
        error: HttpStatus[status],
      });
      return;
    }
    // Prisma client validation error (bad enum / wrong type in query args).
    if (e?.name === 'PrismaClientValidationError') {
      res.status(400).json({ statusCode: 400, message: 'Invalid request data', error: 'Bad Request' });
      return;
    }
    // Body-parser errors: oversized body / malformed JSON.
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      res.status(413).json({ statusCode: 413, message: 'Request body too large', error: 'Payload Too Large' });
      return;
    }
    if (exception instanceof SyntaxError || e?.type === 'entity.parse.failed') {
      res.status(400).json({ statusCode: 400, message: 'Malformed JSON body', error: 'Bad Request' });
      return;
    }

    this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    res.status(500).json({ statusCode: 500, message: 'Internal server error', error: 'Internal Server Error' });
  }
}
