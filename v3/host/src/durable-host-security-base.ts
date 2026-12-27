import { Database } from "bun:sqlite";
import type { HostTrustInvalidation } from "./host-router.ts";
import type { ApprovedTrustMutation } from "./durable-host-security-types.ts";
import type { TrustMutationAction } from "./durable-host-security-types.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import type {
  DurableHostSecurityConfiguration,
} from "./durable-host-security-types.ts";
import type { IdentityRow } from "./durable-host-security-utils.ts";

export abstract class DurableHostSecurityBase {
  protected readonly _database: Database;
  protected readonly _configuration: DurableHostSecurityConfiguration;
  protected readonly _clock: () => Date;
  protected readonly _listeners = new Set<(invalidation: HostTrustInvalidation) => void>();
  protected _principalReadFrameAdmission:
    | {
      readonly maximumFrameBytes: number;
      readonly maximumCursorToken: string;
    }
    | undefined;
  protected _closed = false;
  private readonly closureListeners = new Set<() => void>();

  protected abstract _identityRow(): IdentityRow | null;
  protected abstract _requireNoPendingHostKeys(): void;

  constructor(configuration: DurableHostSecurityConfiguration) {
    if (configuration.path.length === 0) {
      throw new TypeError("Host security database path must not be empty");
    }
    configuration.assertExclusiveHostOwnership();
    this._configuration = configuration;
    this._clock = configuration.clock ?? (() => new Date());
    this._database = new Database(configuration.path, { create: true, strict: true });
    this._database.exec("PRAGMA foreign_keys = ON");
    this._database.exec("PRAGMA journal_mode = WAL");
    this._database.exec("PRAGMA synchronous = FULL");
    this._database.exec("PRAGMA busy_timeout = 5000");
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._listeners.clear();
    try { this._database.close(false); }
    finally {
      const listeners = [...this.closureListeners];
      this.closureListeners.clear();
      for (const listener of listeners) {
        try { listener(); } catch { /* One observer cannot suppress authority withdrawal. */ }
      }
    }
  }

  /** Process-local lifetime notification; closure never restores authority or reopens storage. */
  observeClosure(listener: () => void): () => void {
    if (this._closed) {
      listener();
      return () => {};
    }
    this.closureListeners.add(listener);
    return () => { this.closureListeners.delete(listener); };
  }

  integrityCheck(): string {
    this._requireOpen();
    const row = this._database.query("PRAGMA integrity_check").get() as
      | Record<string, unknown>
      | null;
    return String(row === null ? "" : Object.values(row)[0]);
  }


  observeInvalidations(
    listener: (invalidation: HostTrustInvalidation) => void,
  ): () => void {
    this._requireOpen();
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }


  protected _authorize(
    action: TrustMutationAction,
    authorization: ApprovedTrustMutation,
  ): void {
    this._requireOpen();
    if (
      authorization.authorizationReference.trim().length === 0 ||
      !this._configuration.authorizeTrustMutation(action, authorization)
    ) {
      throw new HostSecurityInvariantError(`trust mutation was not authorized: ${action}`);
    }
  }

  protected _publish(invalidation: HostTrustInvalidation): void {
    for (const listener of this._listeners) {
      try {
        listener(invalidation);
      } catch {
        // The durable mutation already committed. One faulty session observer must not make the
        // security operation appear to have rolled back or suppress other session invalidations.
      }
    }
  }

  protected _requireOpen(): void {
    if (this._closed) throw new HostSecurityInvariantError("Host security store is closed");
    this._requireNoPendingHostKeys();
  }

}
