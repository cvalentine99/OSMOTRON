import { Controller, Get } from '@nestjs/common';

@Controller('api/health')
export class HealthController {
    @Get()
    getHealth() {
        return {
            status: 'ok',
            app: 'OSMOTRON',
            vendor: 'Valentine RF',
            repository: 'https://github.com/cvalentine99/OSMOTRON',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
        };
    }
}
