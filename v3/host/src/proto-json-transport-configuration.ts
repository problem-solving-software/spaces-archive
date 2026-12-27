import type { DurableHostConnection, DurableHostRouter, ConnectionOrigin } from "./host-router.ts";
import type { RequestDispatcher } from "./x-proto-json-transport-group1.ts";

export interface HostTextSocket {
  sendText(text: string): number;
  sendBinary(bytes: Uint8Array): number;
  getBufferedAmount(): number;
  close(code: number, reason: string): void;
}

export interface TransportTimers {
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface ProtoJsonHostSessionConfiguration {
  readonly router: DurableHostRouter;
  readonly connection?: DurableHostConnection;
  readonly origin: ConnectionOrigin;
  readonly socket: HostTextSocket;
  readonly frameUid: () => string;
  readonly clock?: () => Date;
  readonly timers?: TransportTimers;
  readonly dispatch?: RequestDispatcher;
  readonly aggregateQueueBytes?: number;
  readonly reconciliationIntervalMilliseconds?: number;
}
