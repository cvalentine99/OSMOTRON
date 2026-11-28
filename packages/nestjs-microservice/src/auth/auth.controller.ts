import {
    Controller, Post, Body, Req, Res, UseGuards, Get, HttpException,
    HttpStatus, UnauthorizedException, Logger
} from '@nestjs/common';
import type { Response, CookieOptions } from 'express';
import { AuthService } from '@/auth/auth.service';
import { UsersService } from '@/users/users.service';
import { LoginDto } from '@/auth/dto/login.dto';
import { JwtAuthGuard } from '@/auth/jwt-auth.guard';
import { extractJwtFromRequest } from '@/auth/jwt-extract';
import type { AuthRequest } from '@/auth/interfaces/auth-request.interface';

function isGuestAuthAllowed(): boolean {
    const raw = process.env.AUTH_ALLOW_GUEST?.trim().toLowerCase();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return process.env.NODE_ENV !== 'production';
}

@Controller('api/auth')
export class AuthController {
    protected readonly logger = new Logger(AuthController.name);
    constructor(private readonly authService: AuthService, private readonly usersService: UsersService) { }

    @Post('login')
    async login(@Body() dto: LoginDto, @Res() res: Response) {
        this.logger?.debug('Login request received', dto.username);
        const user = await this.authService.validateUser(dto.username, dto.password);
        if (!user) throw new HttpException('Invalid credentials', HttpStatus.UNAUTHORIZED);
        const token = await this.authService.createAccessToken({
            sub: user.id,
            username: user.username,
            name: user.name,
            roles: user.roles ?? ['user'],
        });
        if (!token) throw new HttpException('Auth service error', HttpStatus.INTERNAL_SERVER_ERROR);
        await this._setCookie(res, token);
        this.logger?.debug('User logged in', user);
        return res.json({ ok: true, message: 'User authenticated', user_id: user.id });
    }

    @UseGuards(JwtAuthGuard)
    @Post('logout')
    async logout(@Req() req: AuthRequest, @Res() res: Response) {
        this.logger?.debug('Logout request received', req.user);
        if (!req.user) throw new UnauthorizedException('Unauthorized');
        const token = extractJwtFromRequest(req);
        await this.authService.revokeToken(token);
        await this._setCookie(res, undefined);
        return res.json({ ok: true, message: 'Logged out successfully' });
    }

    @Post('guest')
    async guestLogin(@Req() req: AuthRequest, @Res() res: Response) {
        this.logger?.debug('Guest login request received');
        if (!isGuestAuthAllowed()) {
            throw new HttpException('Guest authentication is disabled', HttpStatus.FORBIDDEN);
        }

        let newToken: string | undefined, userId: string | number | undefined;
        const token = extractJwtFromRequest(req);
        let needNewToken = true;
        if (token) {
            // Never refresh or re-issue claims from a revoked token
            if (await this.authService.isRevoked(token)) {
                throw new UnauthorizedException('Token revoked');
            }
            const payload = await this.authService.getTokenPayload(token);
            if (payload?.sub !== undefined) {
                userId = payload.sub;
                newToken = await this.authService.refreshToken(token);
                if (newToken) {
                    if (newToken !== token) {
                        await this.authService.revokeToken(token);
                    }
                    needNewToken = false;
                }
            }
        }
        if (needNewToken) {
            // Create a new non-privileged guest user
            userId = this.usersService.generateUserId();
            newToken = await this.authService.createAccessToken({
                sub: userId,
                username: 'guest',
                name: 'Guest User',
                roles: ['guest'],
            }, '1h');
        }

        if (!newToken) throw new HttpException('Auth service error', HttpStatus.INTERNAL_SERVER_ERROR);
        await this._setCookie(res, newToken);
        this.logger?.debug('Guest user logged in', userId);
        return res.json({ ok: true, message: 'Guest authenticated', user_id: userId });
    }

    @UseGuards(JwtAuthGuard)
    @Get('profile')
    async getProfile(@Req() req: AuthRequest) {
        this.logger?.debug('Profile request received', req.user);
        if (!req.user) throw new UnauthorizedException('Unauthorized');
        return { ok: true, message: '', user: req.user };
    }

    @UseGuards(JwtAuthGuard)
    @Post('refresh')
    async refresh(@Req() req: AuthRequest, @Res() res: Response) {
        this.logger?.debug('Refresh request received', req.user);
        const token = extractJwtFromRequest(req);
        if (!token) throw new HttpException('No token', HttpStatus.BAD_REQUEST);
        if (await this.authService.isRevoked(token)) {
            throw new HttpException('Token revoked', HttpStatus.UNAUTHORIZED);
        }
        const newToken = await this.authService.refreshToken(token);
        if (!newToken) throw new HttpException('Invalid token', HttpStatus.UNAUTHORIZED);

        if (newToken !== token) {
            await this.authService.revokeToken(token);
        }
        await this._setCookie(res, newToken);
        this.logger?.debug('Token refreshed for user', req.user);
        return res.json({ ok: true, message: 'Token refreshed' });
    }

    private async _setCookie(res: Response, token: string | undefined): Promise<void> {
        let maxAge = 60 * 60 * 1000;
        let needClear = true;

        if (token) {
            needClear = false;
            // Determine cookie maxAge from token expiry (exp). Fallback to 1h if not available.
            const payload = await this.authService.getTokenPayload(token);
            if (typeof payload?.exp === 'number') {
                maxAge = payload.exp * 1000 - Date.now();
                needClear = maxAge <= 0;
            }
        }

        const secureCookie =
            process.env.AUTH_COOKIE_SECURE !== undefined
                ? process.env.AUTH_COOKIE_SECURE !== 'false'
                : process.env.NODE_ENV === 'production';
        const cookieOptions: CookieOptions = {
            httpOnly: true,                                 // JS cannot read it
            secure: secureCookie,                           // true in production HTTPS; set AUTH_COOKIE_SECURE=false only for air-gapped LAN HTTP
            sameSite: 'strict',                             // CSRF protection
            path: '/',                                      // ensure matches original cookie
        };
        if (needClear) {
            // Clear cookie reliably
            res.clearCookie('jwt', cookieOptions);
        } else {
            // Set cookie
            res.cookie('jwt', token, {
                ...cookieOptions,
                maxAge,                                         // derived from token expiry
            });
        }
    }
}
