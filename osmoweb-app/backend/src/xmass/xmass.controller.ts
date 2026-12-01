import { Body, Controller, Get, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { assertOperatorRole } from '../common/operator-role.guard';
import type { AuthenticatedUserLike } from '../common/operator-role.guard';
import { XmassService } from './xmass.service';
import type {
    UpdateXmassBoardInput,
    UpdateXmassSlotInput,
    XmassBoardState,
    XmassProfileSpec,
    XmassSlotId,
} from './xmass.types';

@Controller('api/v1/xmass')
@UseGuards(JwtAuthGuard)
export class XmassController {
    constructor(private readonly xmassService: XmassService) {}

    @Get('state')
    getState(): XmassBoardState {
        return this.xmassService.getState();
    }

    @Get('profiles')
    getProfiles(): { profiles: XmassProfileSpec[]; activeProfileId: string } {
        const state = this.xmassService.getState();
        return {
            profiles: state.profiles,
            activeProfileId: state.activeProfileId,
        };
    }

    @Post('profile/:profileId')
    async applyProfile(@Param('profileId') profileId: string): Promise<XmassBoardState> {
        return this.xmassService.applyProfile(profileId);
    }

    @Post('discover')
    async discover(): Promise<XmassBoardState> {
        return this.xmassService.discoverHardware();
    }

    @Put('board')
    async updateBoard(
        @Req() req: { user?: AuthenticatedUserLike },
        @Body() body: UpdateXmassBoardInput,
    ): Promise<XmassBoardState> {
        if (body?.p1?.rfEn === true) {
            assertOperatorRole(req?.user, 'arm xMASS Power Amplifiers (P1.RF_EN)');
        }
        return this.xmassService.updateBoard(body ?? {});
    }

    @Put('slot/:slot')
    updateSlot(
        @Param('slot') slot: string,
        @Body() body: UpdateXmassSlotInput,
    ): XmassBoardState {
        return this.xmassService.updateSlot(slot, body ?? {});
    }

    @Post('calibrate')
    async calibrate(
        @Body() body?: { calSource?: 'LO' | 'NOISE' | 'LOOPBACK' },
    ): Promise<XmassBoardState> {
        const src = body?.calSource === 'NOISE' || body?.calSource === 'LOOPBACK' ? body.calSource : 'LO';
        return this.xmassService.runZeroRfCalibration(src);
    }

    @Post('spectrum/start')
    startSpectrum(
        @Body() body?: { slot?: XmassSlotId; channel?: 'rx' | 'tx' },
    ): XmassBoardState {
        const slot = (body?.slot ?? 'B') as XmassSlotId;
        const channel = body?.channel === 'tx' ? 'tx' : 'rx';
        return this.xmassService.startSpectrumStream(slot, channel);
    }

    @Post('spectrum/stop')
    stopSpectrum(): XmassBoardState {
        return this.xmassService.stopSpectrumStream();
    }
}
