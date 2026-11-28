import { Injectable, Inject, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, ExtractJwt } from 'passport-jwt';
import { AuthService } from '@/auth/auth.service';
import { JWT_CONFIG } from '@/auth/jwt-config.module';
import type { JwtConfig } from '@/auth/jwt-config.module';
import { extractJwtFromRequest } from '@/auth/jwt-extract';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
    constructor(
        @Inject(JWT_CONFIG) private readonly jwtConfig: JwtConfig,
        private readonly authService: AuthService,
    ) {
        super({
            jwtFromRequest: ExtractJwt.fromExtractors([
                (req: any) => extractJwtFromRequest(req),
            ]),
            ignoreExpiration: false,
            secretOrKey: jwtConfig.secret,
            algorithms: jwtConfig.verifyOptions.algorithms,
        });
    }

    async validate(payload: any) {
        if (!payload) {
            throw new UnauthorizedException();
        }
        // optional load user from UsersService:
        // const user = await this.usersService.findSafeUserById(payload.sub);
        // if (!user) throw new UnauthorizedException();
        // return user;
        return { sub: payload.sub, username: payload.username, ...payload };
    }
}
