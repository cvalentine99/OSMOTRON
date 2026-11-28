import { Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { LteController } from './lte.controller';
import { LteGateway } from './lte.gateway';
import { LteService } from './lte.service';

@Module({
    imports: [AuthModule],
    controllers: [LteController],
    providers: [LteService, LteGateway],
    exports: [LteService],
})
export class LteModule {}
