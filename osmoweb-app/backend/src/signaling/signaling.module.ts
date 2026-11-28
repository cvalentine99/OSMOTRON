import { Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { SignalingController } from './signaling.controller';
import { SignalingGateway } from './signaling.gateway';
import { SignalingService } from './signaling.service';

@Module({
    imports: [AuthModule],
    controllers: [SignalingController],
    providers: [SignalingService, SignalingGateway],
    exports: [SignalingService],
})
export class SignalingModule {}
