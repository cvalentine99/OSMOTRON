import 'reflect-metadata';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WsAdapter } from '@nestjs/platform-ws';
import cookieParser from 'cookie-parser';
import { json, urlencoded } from 'express';
import dotenv from 'dotenv';
import { existsSync } from 'fs';
import { join } from 'path';
import type { Request, Response, NextFunction } from 'express';
import { AppModule } from './app.module';
import { CrossPackageHttpExceptionFilter } from './http-exception.filter';
import { LoggerLevelService, parseLogLevels } from '@websdr/nestjs-microservice';
/* Imports below for debugging */
// import { RequestLoggerMiddleware } from '@/common/request-logger.middleware';
// import { AllExceptionsFilter } from '@/common/all-exceptions.filter';

function loadEnvFiles(): void {
    if (process.env.IGNORE_ENV_FILE === 'true') return;
    const envFilename = process.env.NODE_ENV === 'production' ? '.env.production' : '.env';
    const candidates = process.env.ENV_FILE
        ? [process.env.ENV_FILE]
        : [
            envFilename,
            join(__dirname, '..', envFilename),
            join(__dirname, '..', '..', envFilename),
        ];

    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            dotenv.config({ path: candidate, override: false });
        }
    }
}

function isLocalhostOrigin(origin: string): boolean {
    try {
        const parsed = new URL(origin);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
    } catch {
        return false;
    }
}

async function bootstrap() {
    loadEnvFiles();

    const globalLogger = new Logger();
    // First, apply any logger config from process.env so that loggers created during module init
    const rawEnvLog = process.env.LOG_LEVELS ?? process.env.LOG_LEVEL;
    const parsedFromEnv = parseLogLevels(rawEnvLog);
    if (parsedFromEnv !== undefined)
        Logger.overrideLogger(parsedFromEnv);

    // Import AppModule after logger setup so module-level loggers are created with correct global settings
    const app = await NestFactory.create(AppModule.withLogging(globalLogger), { bodyParser: false });
    app.enableShutdownHooks();

    const logger = new Logger('Bootstrap');

    // Then read ConfigService (loads .env via ConfigModule.forRoot()) and, if present,
    // apply/override logger config from ConfigService so .env values win when used.
    const configService = app.get(ConfigService);

    // Register LoggerLevelService and apply levels from ConfigService (or fallback to process.env)
    try {
        const rawConfigLog = configService.get<string>('LOG_LEVELS') ?? configService.get<string>('LOG_LEVEL');
        const parsedFromConfig = parseLogLevels(rawConfigLog);
        const loggerLevelService = app.get(LoggerLevelService);
        loggerLevelService.setLevels(parsedFromConfig as any);
    } catch { /* ignore */ }

    app.use(cookieParser());
    app.use(json({ limit: '6mb' }));
    app.use(urlencoded({ extended: true, limit: '1mb' }));
    app.use((_req: Request, res: Response, next: NextFunction) => {
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Referrer-Policy', 'no-referrer');
        next();
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    const { httpAdapter } = app.get(HttpAdapterHost);
    app.useGlobalFilters(new CrossPackageHttpExceptionFilter(httpAdapter));
    app.useWebSocketAdapter(new WsAdapter(app));
    /* Usages below for debugging */
    /* Global request logger (captures all incoming requests regardless of module) */
    // app.use(RequestLoggerMiddleware.prototype.use.bind(new RequestLoggerMiddleware()));
    /* Global exception filter to log stack traces for 500s */
    // app.useGlobalFilters(new AllExceptionsFilter());

    // CORS handling:
    // - Never reflect arbitrary origins with credentials: true.
    // - If CORS_ORIGINS (or legacy CORS_ORIGIN) is explicitly configured, allow only those origins.
    // - Otherwise, in non-production allow only localhost/loopback origins; in production keep same-origin only.
    const nodeEnv = configService.get<string>('NODE_ENV') || process.env.NODE_ENV || 'development';
    const corsOriginsEnv = configService.get<string>('CORS_ORIGINS') ?? configService.get<string>('CORS_ORIGIN');

    if (corsOriginsEnv) {
        const origins = corsOriginsEnv
            .split(',')
            .map((s) => s.trim())
            .filter((s) => Boolean(s) && s !== '*');
        if (origins.length > 0) {
            app.enableCors({ origin: origins, credentials: true });
            logger.log(`CORS enabled for configured origins: ${origins.join(', ')}`);
        } else {
            logger.warn('CORS_ORIGINS contained no valid explicit origins (wildcard "*" is disallowed with credentials); CORS disabled');
        }
    } else if (nodeEnv !== 'production') {
        app.enableCors({
            origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
                if (!origin || isLocalhostOrigin(origin)) {
                    callback(null, true);
                } else {
                    callback(null, false);
                }
            },
            credentials: true,
        });
        logger.log('CORS enabled for localhost origins (development default)');
    } else {
        logger.log('CORS not enabled (same-origin only; set CORS_ORIGINS to allow explicit origins)');
    }

    const port = Number(configService.get<number>('PORT') ?? 4000);
    const host = (configService.get<string>('HOST') ?? process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';
    if (host === '0.0.0.0' || host === '::') {
        logger.warn(`Server configured to bind all interfaces (${host}:${port}) — ensure host firewalling and non-guest operator credentials are enforced.`);
    }

    await app.listen(port, host, () => {
        const displayHost = host === '0.0.0.0' ? 'localhost' : host;
        logger.log(`Server running at http://${displayHost}:${port} (bound ${host}:${port})`);
    });
}

bootstrap();
