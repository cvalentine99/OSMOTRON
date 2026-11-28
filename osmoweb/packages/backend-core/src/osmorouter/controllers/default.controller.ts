import { WebSocket } from 'ws';
import { IncomingMessage } from 'http';
import type { OsmoController } from '@/osmorouter/controllers/controller.type';
import type { LoggerInterface } from '@websdr/core/utils';
import { SimpleLogger } from '@websdr/core/utils';

export class DefaultController implements OsmoController {
  protected readonly logger: LoggerInterface;

  constructor(logger?: LoggerInterface) {
    this.logger = logger ?? new SimpleLogger(DefaultController.name);
  }

  handle = async (client: WebSocket, req: IncomingMessage) => {
    this.logger.error(`${req.url} not found`);
    if (client.readyState === client.OPEN) {
      client.close(1008, 'Unknown endpoint');
    }
  }
}