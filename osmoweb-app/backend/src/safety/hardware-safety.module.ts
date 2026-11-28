import { Global, Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { HardwareSafetyController } from './hardware-safety.controller';
import { HardwareSafetyService, sharedHardwareSafetyService } from './hardware-safety.service';

@Global()
@Module({
    imports: [AuthModule],
    controllers: [HardwareSafetyController],
    providers: [
        {
            provide: HardwareSafetyService,
            useValue: sharedHardwareSafetyService,
        },
    ],
    exports: [HardwareSafetyService],
})
export class HardwareSafetyModule {}
