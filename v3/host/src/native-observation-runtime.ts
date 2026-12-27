import { deliverObservationConfiguration, synchronizeNativeObservationSources } from "./native-observation-configuration.ts";
import type { ObservationConfigurationCommand } from "./native-observation-configuration-protocol.ts";
import { join } from "node:path";
import { DurableObservationStore } from "./durable-observation-store.ts";
import { DurableUidAllocator } from "./durable-uid-allocator.ts";
import type { HostObservationReader } from "./host-observation-reader.ts";
import { deliverNextObservation, type ObservationControlBridge } from "./native-observation-pump.ts";

/** Owns protected observation storage and bridge delivery for the native Host lifetime.
 * No source is registered implicitly; enrollment remains a separate controller. */
export class NativeObservationRuntime {
  readonly reader: HostObservationReader;
  readonly #store: DurableObservationStore;
  readonly #uids: DurableUidAllocator;
  #closed = false;
  #started = false;
  #configurationAuthority = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #authenticated = new Set<string>();
  readonly #socketHealth = new Map<string, "attached_daemon" | "spaces_owned" | "unavailable" | "unknown">();
  readonly #listeners = new Set<() => void>();

  constructor(options: {
    readonly runtimeDirectory: string;
    readonly ownerPrincipalUid: string;
    readonly assertExclusiveHostOwnership: () => void;
    readonly clock?: () => Date;
  }) {
    options.assertExclusiveHostOwnership();
    const now = options.clock ?? (() => new Date());
    this.#uids = new DurableUidAllocator(join(options.runtimeDirectory, "host-uid-state.sqlite3"), {
      nowMilliseconds: () => now().getTime(),
    });
    try {
      this.#store = new DurableObservationStore({
        path: join(options.runtimeDirectory, "host-observations.sqlite3"),
        assertExclusiveHostOwnership: options.assertExclusiveHostOwnership,
        clock: now,
        uid: prefix => this.#uids.mint(prefix),
        authorizeSourceMutation: () => this.#configurationAuthority,
      });
    } catch (error) {
      this.#uids.close();
      throw error;
    }
    this.#store.observeChanges(() => {
      for (const sourceUid of this.#authenticated) {
        if (this.#store.activeSource(sourceUid, options.ownerPrincipalUid) === undefined) this.#authenticated.delete(sourceUid);
      }
      for (const listener of this.#listeners) listener();
    });
    this.reader = {
      ownerPrincipalUid: options.ownerPrincipalUid,
      readRows: () => this.#store.listActiveRows(options.ownerPrincipalUid),
      // Persisted evidence is UNKNOWN until authenticated in this lifetime.
      authenticatedSourceUids: () => new Set(this.#authenticated),
      socketSourceHealth: () => new Map(this.#socketHealth),
      observeChanges: listener => {
        this.#listeners.add(listener);
        return () => { this.#listeners.delete(listener); };
      },
    };
  }

  start(bridge: ObservationControlBridge, failed: () => void): void {
    if (this.#closed || this.#started) throw new Error("observation runtime unavailable");
    this.#started = true;
    let synchronized = false;
    const poll = async () => {
      if (this.#closed) return;
      try {
        if (!synchronized) {
          await synchronizeNativeObservationSources(bridge, this.#withConfigurationAuthority(() =>
            this.#store.activeSources(this.reader.ownerPrincipalUid)));
          synchronized = true;
          if (this.#closed) return;
        }
        const configured = await deliverObservationConfiguration(bridge, {
          stopped: () => this.#closed,
          apply: command => this.#applyConfiguration(command),
        });
        if (this.#closed) return;
        const delivered = await deliverNextObservation(bridge, {
          stopped: () => this.#closed,
          commit: receipt => {
            const source = this.#store.activeSource(receipt.observationSourceUid, this.reader.ownerPrincipalUid);
            if (source === undefined || source.providerRef !== receipt.providerRef) throw new Error("observation source unavailable");
            this.#store.acceptReceipt(receipt);
            let healthChanged = false;
            if (receipt.socketSourceHealth !== undefined) {
              healthChanged = this.#socketHealth.get(source.observationSourceUid) !== receipt.socketSourceHealth;
              this.#socketHealth.set(source.observationSourceUid, receipt.socketSourceHealth);
            }
            const authenticationChanged = !this.#authenticated.has(source.observationSourceUid);
            if (authenticationChanged) {
              this.#authenticated.add(source.observationSourceUid);
            }
            if (authenticationChanged || healthChanged) {
              for (const listener of this.#listeners) listener();
            }
          },
        });
        if (!this.#closed) {
          this.#timer = setTimeout(() => { void poll(); }, delivered || configured ? 0 : 1000);
          this.#timer.unref();
        }
      } catch {
        if (this.#closed) return;
        this.#authenticated.clear();
        for (const sourceUid of this.#socketHealth.keys()) this.#socketHealth.set(sourceUid, "unavailable");
        for (const listener of this.#listeners) listener();
        failed();
      }
    };
    void poll();
  }

  #withConfigurationAuthority<T>(operation: () => T): T {
    if (this.#closed || this.#configurationAuthority) throw new Error("observation configuration unavailable");
    this.#configurationAuthority = true;
    try { return operation(); } finally { this.#configurationAuthority = false; }
  }

  #applyConfiguration(command: ObservationConfigurationCommand) {
    return this.#withConfigurationAuthority(() => {
      const owner = this.reader.ownerPrincipalUid;
      const supported = command.providerRef === "claude" || command.providerRef === "codex";
      let status: 0 | 1 = supported ? 0 : 1;
      try {
        if (supported && command.action === 1) this.#store.ensureSource(owner, command.providerRef);
        if (supported && command.action === 2) this.#store.setSourceDisabled(owner, command.providerRef);
      } catch (error) {
        // Validation, capacity and ambiguity are controller-visible refusals. Other
        // failures (for example a closed/corrupt database) must withdraw runtime use.
        if (!(error instanceof TypeError)) throw error;
        status = 1;
      }
      return { status, sources: this.#store.activeSources(owner) };
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#authenticated.clear();
    this.#socketHealth.clear();
    this.#listeners.clear();
    try { this.#store.close(); } finally { this.#uids.close(); }
  }
}
