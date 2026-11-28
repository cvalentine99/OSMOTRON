import { Module, DynamicModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HealthController } from './health.controller';
import { AiCopilotModule } from './ai/ai-copilot.module';
import { CoreOpsModule } from './core-ops/core-ops.module';
import { LteModule } from './lte/lte.module';
import { HardwareSafetyModule } from './safety/hardware-safety.module';
import { SignalingModule } from './signaling/signaling.module';
import { UsdrModule } from './usdr/usdr.module';
import { XmassModule } from './xmass/xmass.module';
import { AuthModule, LoggingModule, LoggerLevelService } from '@websdr/nestjs-microservice';
import { OsmoModule } from '@osmoweb/nestjs-microservice';

function getEnvFilePaths(): string[] {
    if (process.env.ENV_FILE) {
        return [process.env.ENV_FILE];
    }
    const envFilename = process.env.NODE_ENV === 'production' ? '.env.production' : '.env';
    return [
        envFilename,
        join(__dirname, '..', envFilename),
        join(__dirname, '..', '..', envFilename),
    ];
}

@Module({
    imports: [
        // Load .env into process.env and make ConfigService available globally
        ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: process.env.IGNORE_ENV_FILE === 'true',
            envFilePath: getEnvFilePaths(),
        }),
        ServeStaticModule.forRoot({
            rootPath: join(__dirname, '..', '..', 'frontend', 'dist'),
            exclude: ['/api/*path', '/wsdr/*path'],
        }),
        // Modules provided by the shared websdr/osmoweb packages
        AuthModule,
        HardwareSafetyModule,
        OsmoModule,
        AiCopilotModule,
        CoreOpsModule,
        LteModule,
        SignalingModule,
        UsdrModule,
        XmassModule,
    ],
    controllers: [AppController, HealthController],
    providers: [
        AppService,
        LoggerLevelService,
    ],
})
export class AppModule {
    static withLogging(loggerInstance: unknown): DynamicModule {
        return {
            module: AppModule,
            imports: [
                LoggingModule.forRoot(loggerInstance),
            ],
            exports: [LoggingModule],
        };
    }
}
