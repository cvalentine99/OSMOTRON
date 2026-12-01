import { BadRequestException, Body, Controller, Get, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { assertOperatorRole } from '../common/operator-role.guard';
import type { AuthenticatedUserLike } from '../common/operator-role.guard';
import { LteService } from './lte.service';
import type { LteStateResponse, StartLteInput, UpdateLteConfigInput } from './lte.types';

@Controller('api/v1/lte')
@UseGuards(JwtAuthGuard)
export class LteController {
    constructor(private readonly lteService: LteService) {}

    @Get('state')
    getState(): LteStateResponse {
        return this.lteService.getState();
    }

    @Post('discover')
    async discover(): Promise<LteStateResponse> {
        return this.lteService.discoverHardware();
    }

    @Put('config')
    updateConfig(@Body() body: UpdateLteConfigInput): LteStateResponse {
        return this.lteService.updateConfig(body ?? {});
    }

    @Post('start')
    async start(
        @Req() req: { user?: AuthenticatedUserLike },
        @Body() body?: StartLteInput,
    ): Promise<LteStateResponse> {
        if (this.lteService.getState().config.backend === 'soapy-usdr') {
            assertOperatorRole(req?.user, 'start physical 4G LTE RF transmission (soapy-usdr)');
        }
        return this.lteService.start(body);
    }

    @Post('stop')
    async stop(): Promise<LteStateResponse> {
        return this.lteService.stop();
    }

    @Get('pcap/:kind')
    downloadPcap(@Param('kind') kind: string, @Res() res: Response): void {
        if (kind !== 'mac' && kind !== 's1ap') {
            throw new BadRequestException('PCAP kind must be "mac" or "s1ap"');
        }
        const { buffer, filename } = this.lteService.readPcap(kind);
        res.setHeader('Content-Type', 'application/vnd.tcpdump.pcap');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(buffer);
    }
}
