import { Module } from '@nestjs/common';
import { AuthModule } from '@websdr/nestjs-microservice';
import { XmassController } from './xmass.controller';
import { XmassService } from './xmass.service';
import { XmassSpectrumGateway } from './xmass-spectrum.gateway';

@Module({
    imports: [AuthModule],
    controllers: [XmassController],
    providers: [XmassService, XmassSpectrumGateway],
    exports: [XmassService],
})
export class XmassModule {}
