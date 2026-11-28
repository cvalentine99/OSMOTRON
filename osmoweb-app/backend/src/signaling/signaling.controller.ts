import { Controller, Get, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { SignalingService } from './signaling.service';
import type { SignalingEventsResponse, SignalingStatusResponse } from './signaling.types';

@Controller('api/v1/signaling')
@UseGuards(JwtAuthGuard)
export class SignalingController {
    constructor(private readonly signalingService: SignalingService) {}

    @Get('status')
    getStatus(): SignalingStatusResponse {
        return this.signalingService.getStatus();
    }

    @Get('events')
    getEvents(
        @Query('category') category?: string,
        @Query('search') search?: string,
        @Query('limit') limit?: string,
    ): SignalingEventsResponse {
        const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
        return this.signalingService.queryEvents({
            ...(category ? { category } : {}),
            ...(search ? { search } : {}),
            ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
        });
    }

    @Post('clear')
    clearEvents(): SignalingStatusResponse {
        return this.signalingService.clear();
    }

    @Get('pcap')
    downloadPcap(
        @Res() res: Response,
        @Query('category') category?: string,
        @Query('search') search?: string,
    ): void {
        const pcap = this.signalingService.exportPcap({
            ...(category ? { category } : {}),
            ...(search ? { search } : {}),
        });
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        res.setHeader('Content-Type', 'application/vnd.tcpdump.pcap');
        res.setHeader('Content-Disposition', `attachment; filename="osmoweb-gsmtap-${ts}.pcap"`);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(pcap);
    }
}
