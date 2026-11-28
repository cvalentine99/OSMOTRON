import { Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { AiCopilotController } from './ai-copilot.controller';
import { AiCopilotService } from './ai-copilot.service';

@Module({
    imports: [AuthModule],
    controllers: [AiCopilotController],
    providers: [AiCopilotService],
    exports: [AiCopilotService],
})
export class AiCopilotModule {}
