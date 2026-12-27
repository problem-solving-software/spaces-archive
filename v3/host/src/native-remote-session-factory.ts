import {
  ProtoJsonHostSession,
  type HostTextSocket,
} from "./proto-json-transport.ts";
import type { DurableHostRouter } from "./host-router.ts";

export type NativeRemoteSession = Pick<ProtoJsonHostSession, "receiveText" | "socketClosed">;

export interface NativeRemoteSessionFactory {
  bind(router: DurableHostRouter, frameUid: () => string): void;
  create(socket: HostTextSocket): NativeRemoteSession;
  close(): void;
}

type Entry = {
  readonly socket: HostTextSocket;
  readonly session: ProtoJsonHostSession;
  closed: boolean;
};

export function createNativeRemoteSessionFactory(): NativeRemoteSessionFactory {
  let router: DurableHostRouter | undefined;
  let frameUid: (() => string) | undefined;
  const entries = new Set<Entry>();

  const remove = (entry: Entry): void => {
    entry.closed = true;
    entries.delete(entry);
  };

  return {
    bind(nextRouter, nextFrameUid) {
      if (router !== undefined || frameUid !== undefined) {
        throw new TypeError("native remote session factory is already bound");
      }
      router = nextRouter;
      frameUid = nextFrameUid;
    },
    create(socket) {
      if (router === undefined || frameUid === undefined) {
        throw new TypeError("native remote session factory is not bound");
      }
      const connection = router.openConnection("non-loopback", 65_519);
      const entry = { socket, session: undefined as unknown as ProtoJsonHostSession, closed: false };
      const wrappedSocket: HostTextSocket = {
        sendText: (text) => socket.sendText(text),
        sendBinary: (bytes) => socket.sendBinary(bytes),
        getBufferedAmount: () => socket.getBufferedAmount(),
        close: (code, reason) => {
          if (entry.closed) return;
          remove(entry);
          socket.close(code, reason);
        },
      };
      entries.add(entry);
      try {
        entry.session = new ProtoJsonHostSession({
          router,
          origin: "non-loopback",
          connection,
          socket: wrappedSocket,
          frameUid,
        });
        if (entry.closed || entry.session.state === "closed") {
          entry.session.socketClosed();
          throw new Error("remote carrier closed during session creation");
        }
      } catch (error) {
        remove(entry);
        connection.close();
        throw error;
      }
      return {
        receiveText: (text: string) => entry.session.receiveText(text),
        socketClosed: () => {
          if (entry.closed) return;
          entry.session.socketClosed();
          remove(entry);
        },
      };
    },
    close() {
      const active = [...entries];
      entries.clear();
      router = undefined;
      frameUid = undefined;
      for (const entry of active) {
        entry.closed = true;
        entry.session.socketClosed();
        entry.socket.close(1001, "native remote sessions closed");
      }
    },
  };
}
