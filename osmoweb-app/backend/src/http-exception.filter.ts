import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

interface HttpExceptionLike {
    getStatus: () => number;
    getResponse: () => unknown;
}

function isForeignHttpException(exception: unknown): exception is HttpExceptionLike {
    if (typeof exception !== 'object' || exception === null) {
        return false;
    }
    const candidate = exception as Partial<HttpExceptionLike>;
    if (typeof candidate.getStatus !== 'function' || typeof candidate.getResponse !== 'function') {
        return false;
    }
    const status = candidate.getStatus();
    return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600;
}

/**
 * Handles NestJS HttpException instances thrown by symlinked local workspace packages
 * (e.g. @websdr/nestjs-microservice, @osmoweb/nestjs-microservice) that resolve a
 * separate @nestjs/common instance and therefore fail `instanceof HttpException`.
 */
@Catch()
export class CrossPackageHttpExceptionFilter extends BaseExceptionFilter {
    override catch(exception: unknown, host: ArgumentsHost): void {
        if (host.getType() === 'http' && !(exception instanceof HttpException) && isForeignHttpException(exception)) {
            const status = exception.getStatus();
            const rawResponse = exception.getResponse();
            const body = typeof rawResponse === 'object' && rawResponse !== null
                ? rawResponse
                : { statusCode: status, message: rawResponse };
            const adapter = this.applicationRef ?? this.httpAdapterHost?.httpAdapter;
            if (adapter) {
                const response = host.switchToHttp().getResponse();
                if (!adapter.isHeadersSent(response)) {
                    adapter.reply(response, body, status);
                } else {
                    adapter.end(response);
                }
                return;
            }
        }
        super.catch(exception, host);
    }
}
