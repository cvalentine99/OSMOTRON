import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { CoreOpsService } from './core-ops.service';
import type {
    CoreOverviewResponse,
    CoreSubscriberRecord,
    CoreSubscribersListResponse,
    UpsertSubscriberInput,
} from './core-ops.types';

@Controller('api/v1/core')
@UseGuards(JwtAuthGuard)
export class CoreOpsController {
    constructor(private readonly coreOpsService: CoreOpsService) {}

    @Get('overview')
    async getOverview(): Promise<CoreOverviewResponse> {
        return this.coreOpsService.getOverview();
    }

    @Get('subscribers')
    async listSubscribers(): Promise<CoreSubscribersListResponse> {
        return this.coreOpsService.listSubscribers();
    }

    @Post('subscribers')
    async createSubscriber(@Body() body: UpsertSubscriberInput): Promise<CoreSubscriberRecord> {
        return this.coreOpsService.createSubscriber(body ?? {});
    }

    @Put('subscribers/:imsi')
    async updateSubscriber(
        @Param('imsi') imsi: string,
        @Body() body: UpsertSubscriberInput,
    ): Promise<CoreSubscriberRecord> {
        return this.coreOpsService.updateSubscriber(imsi, body ?? {});
    }

    @Delete('subscribers/:imsi')
    async deleteSubscriber(@Param('imsi') imsi: string): Promise<{ deleted: true; imsi: string }> {
        return this.coreOpsService.deleteSubscriber(imsi);
    }
}
