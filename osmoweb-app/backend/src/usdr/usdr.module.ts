import { Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { LteModule } from '../lte/lte.module';
import { UsdrController } from './usdr.controller';
import { UsdrGateway } from './usdr.gateway';
import { UsdrService } from './usdr.service';

@Module({
    imports: [AuthModule, LteModule],
    controllers: [UsdrController],
    providers: [UsdrService, UsdrGateway],
    exports: [UsdrService],
})
export class UsdrModule {}
