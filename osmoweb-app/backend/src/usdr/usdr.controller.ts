import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { UsdrService } from './usdr.service';
import type { UpdateUsdrConfigInput, UsdrStateResponse } from './usdr.types';

@Controller('api/v1/usdr')
@UseGuards(JwtAuthGuard)
export class UsdrController {
    constructor(private readonly usdrService: UsdrService) {}

    @Get('state')
    getState(): UsdrStateResponse {
        return this.usdrService.getState();
    }

    @Post('discover')
    async discover(): Promise<UsdrStateResponse> {
        return this.usdrService.discoverHardware();
    }

    @Put('config')
    async updateConfig(@Body() body: UpdateUsdrConfigInput): Promise<UsdrStateResponse> {
        return this.usdrService.updateConfig(body ?? {});
    }

    @Post('rx/start')
    async startRx(): Promise<UsdrStateResponse> {
        return this.usdrService.startRx();
    }

    @Post('rx/stop')
    async stopRx(): Promise<UsdrStateResponse> {
        return this.usdrService.stopRx();
    }
}
