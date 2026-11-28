import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@websdr/nestjs-microservice';
import { AiCopilotService } from './ai-copilot.service';
import type { AiAnalysisResult, AiAnalyzeInput, AiStatusResult } from './ai-copilot.service';

@Controller('api/v1/ai')
@UseGuards(JwtAuthGuard)
export class AiCopilotController {
    constructor(private readonly aiCopilotService: AiCopilotService) {}

    @Get('status')
    async getStatus(
        @Query('apiUrl') apiUrl?: string,
        @Query('model') model?: string,
    ): Promise<AiStatusResult> {
        return this.aiCopilotService.getStatus(apiUrl, model);
    }

    @Post('analyze')
    async analyze(@Body() body: AiAnalyzeInput): Promise<AiAnalysisResult> {
        return this.aiCopilotService.analyze(body ?? {});
    }
}
