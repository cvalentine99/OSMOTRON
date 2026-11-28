import { ExceptionFilter, Catch, ArgumentsHost, HttpException, Logger } from '@nestjs/common';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
    private readonly logger = new Logger('AllExceptions');
    catch(exception: unknown, host: ArgumentsHost) {
        const ctx = host.switchToHttp();
        const response = ctx.getResponse();

        const status =
            exception instanceof HttpException
                ? exception.getStatus()
                : 500;

        const name = exception instanceof Error ? exception.constructor.name : typeof exception;
        const message = exception instanceof Error ? exception.message : String(exception);
        this.logger.error(`Exception caught (${name}, HTTP ${status}): ${message}`);

        response.status(status).json(
            exception instanceof HttpException
                ? exception.getResponse()
                : { statusCode: 500, message: 'Internal server error' },
        );
    }
}
