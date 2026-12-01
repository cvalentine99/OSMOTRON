import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { OperatorRoleGuard } from '../common/operator-role.guard';
import { HardwareSafetyService } from './hardware-safety.service';
import type { HardwareSafetyStatus } from './hardware-safety.types';

@Controller('api/v1/safety')
@UseGuards(JwtAuthGuard)
export class HardwareSafetyController {
    constructor(private readonly safetyService: HardwareSafetyService) {}

    @Get('status')
    getStatus(): HardwareSafetyStatus {
        return this.safetyService.getStatus();
    }

    @Post('estop')
    async triggerEstop(@Body() body?: { reason?: string }): Promise<HardwareSafetyStatus> {
        const reason =
            typeof body?.reason === 'string' && body.reason.trim()
                ? body.reason.trim().slice(0, 200)
                : 'Operator triggered Hardware E-STOP';
        return this.safetyService.triggerEmergencyStop(reason);
    }

    @Post('clear')
    @UseGuards(JwtAuthGuard, OperatorRoleGuard)
    clearLatch(): HardwareSafetyStatus {
        return this.safetyService.clearSafetyLatch();
    }
}
