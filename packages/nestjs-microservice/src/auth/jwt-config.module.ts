import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { JwtModuleOptions } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import type { Algorithm } from 'jsonwebtoken';
import type ms from 'ms';

export const JWT_CONFIG = 'JWT_CONFIG';

const LEGACY_DEMO_SECRET = 'just_a_demo_secret_key_you_should_change_me';
const jwtConfigLogger = new Logger('JwtConfig');
let ephemeralDevSecret: string | undefined;

const SUPPORTED_JWT_ALGORITHMS = new Set<Algorithm>([
    'HS256', 'HS384', 'HS512',
    'RS256', 'RS384', 'RS512',
    'ES256', 'ES384', 'ES512',
    'PS256', 'PS384', 'PS512',
]);

export interface JwtConfig extends JwtModuleOptions {
    secret: string;
    signOptions: {
        algorithm: Algorithm;
        expiresIn: ms.StringValue | number;
    };
    verifyOptions: {
        algorithms: Algorithm[];
    };
}

export function createJwtConfig(config: ConfigService): JwtConfig {
    const nodeEnv = config.get<string>('NODE_ENV') ?? process.env.NODE_ENV;
    const isProduction = nodeEnv === 'production';
    const configuredSecret = config.get<string>('JWT_SECRET')?.trim();

    let secret: string;
    if (isProduction) {
        if (!configuredSecret || configuredSecret === LEGACY_DEMO_SECRET) {
            throw new Error(
                'JWT_SECRET must be set to a strong, non-default value when NODE_ENV=production'
            );
        }
        secret = configuredSecret;
    } else if (!configuredSecret) {
        if (!ephemeralDevSecret) {
            ephemeralDevSecret = randomBytes(32).toString('hex');
        }
        jwtConfigLogger.warn(
            'JWT_SECRET is not set. Generating an ephemeral per-process random secret for non-production; set JWT_SECRET explicitly for persistent sessions.'
        );
        secret = ephemeralDevSecret;
    } else {
        if (configuredSecret === LEGACY_DEMO_SECRET) {
            jwtConfigLogger.warn(
                'JWT_SECRET is set to the insecure legacy demo secret. Replace it with a strong random value.'
            );
        }
        secret = configuredSecret;
    }

    const algorithm = config.get<string>('JWT_ALGORITHM') || 'HS256';

    if (!SUPPORTED_JWT_ALGORITHMS.has(algorithm as Algorithm)) {
        throw new Error(`Unsupported JWT_ALGORITHM: ${algorithm}`);
    }

    const jwtAlgorithm = algorithm as Algorithm;
    return {
        secret,
        signOptions: {
            algorithm: jwtAlgorithm,
            expiresIn: (config.get<string>('JWT_EXPIRES_IN') || '1h') as ms.StringValue,
        },
        verifyOptions: {
            algorithms: [jwtAlgorithm],
        },
    };
}

@Module({
    imports: [ConfigModule],
    providers: [
        {
            provide: JWT_CONFIG,
            inject: [ConfigService],
            useFactory: createJwtConfig,
        },
    ],
    exports: [JWT_CONFIG],
})
export class JwtConfigModule { }
