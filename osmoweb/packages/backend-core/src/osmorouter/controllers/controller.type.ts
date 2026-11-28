import type WebSocket from "ws";
import type { IncomingMessage } from "http";
import type { LoggerInterface } from '@websdr/core/utils';

export interface OsmoAuthContext {
  userId: string;
  username?: string;
  roles?: string[];
}

export interface OsmoRequestContext {
  user?: OsmoAuthContext;
}

export function isOsmoAdmin(user?: OsmoAuthContext): boolean {
  return Boolean(user?.roles?.some((role) => role.toLowerCase() === 'admin'));
}

export interface OsmoController {
  handle(client: WebSocket, request: IncomingMessage, context?: OsmoRequestContext): Promise<void>;
}

export interface OsmoControllerClass {
  new(...args: any[]): OsmoController;
}

export type LoggerFactory = (context: string) => LoggerInterface;
