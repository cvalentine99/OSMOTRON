import { Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { CoreOpsController } from './core-ops.controller';
import { CoreOpsService } from './core-ops.service';

@Module({
    imports: [AuthModule],
    controllers: [CoreOpsController],
    providers: [CoreOpsService],
    exports: [CoreOpsService],
})
export class CoreOpsModule {}
