/**
 * The credentialed execution transport.
 *
 * Two production paths need to run the real installed Codex against the user's
 * own credentials: a persistent execution turn, and the provider-terminal read
 * that cleans one up. Both used to reach `Bun.spawn` with an argv and an
 * environment. That is the shape of API this module exists to remove from
 * those paths — not because the argv was wrong, but because a credentialed
 * child should not be describable by its caller at all.
 *
 * What remains is a transport that takes the Codex-owned provider home and the
 * seal the Host admitted, and produces a child the addon verified and launched.
 * The seal is carried down from operation 17 rather than measured here: a
 * Worker that re-derived it from disk would prove only that the file is
 * self-consistent, and would seal a replacement as readily as the real image.
 * The addon still has to agree that the *running* process matches it.
 *
 * Generation accounting lives here too. A Worker generation may have exactly
 * one live provider: a second live child would mean two processes holding the
 * same credentials and the same durable Codex state, and nothing downstream
 * could tell their frames apart.
 */

import { isAbsolute } from "node:path";
import {
  spawnVerifiedInstalledCodex,
  VerifiedCodexSpawnError,
  type VerifiedCodexSpawnOptions,
  type VerifiedCodexChild,
  type VerifiedCodexSpawnAddon,
} from "./verified-codex-spawn.ts";
import type { InstalledCodexSealedIdentity } from "./installed-codex-seal.ts";

/**
 * The live-provider ledger for one Worker generation.
 *
 * Deliberately a count of *live* children rather than a boolean: `drain` has to
 * be able to wait for the outstanding one before the Worker exits, and a
 * boolean would not carry the handle needed to reap it.
 */
export class VerifiedProviderGeneration {
  readonly #live = new Set<VerifiedCodexChild>();

  /** How many providers are currently unreaped. */
  liveCount(): number {
    return this.#live.size;
  }

  /**
   * Admits one provider, refusing a second.
   *
   * The refusal happens before the spawn rather than after, so a rejected
   * second turn never creates a process that would then need reaping.
   */
  admit(): void {
    if (this.#live.size > 0) {
      throw new VerifiedCodexSpawnError("VERIFIED_SPAWN_PROVIDER_ALREADY_LIVE");
    }
  }

  register(child: VerifiedCodexChild): void {
    this.#live.add(child);
  }

  release(child: VerifiedCodexChild): void {
    this.#live.delete(child);
  }

  /**
   * Waits for every live provider to be reaped.
   *
   * Called before a respawn or before the Worker exits: leaving without this
   * would orphan a credentialed child that still holds the provider home.
   */
  async drain(): Promise<void> {
    for (const child of [...this.#live]) {
      await child.dispose();
      this.#live.delete(child);
    }
  }
}

export interface VerifiedCodexTransportOptions {
  /** The untrusted fixed-path hint; never authority. */
  readonly executablePath: string;
  /**
   * The seal the Host admitted, carried down rather than measured.
   *
   * Execution and cleanup receive the same six fields, so both launch against byte-identical
   * identity.
   */
  readonly identity: InstalledCodexSealedIdentity;
  /** The Codex-owned state directory. */
  readonly providerHome: string;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly generation?: VerifiedProviderGeneration;
  /** Test seams, forwarded verbatim to the wrapper. */
  readonly addon?: VerifiedCodexSpawnAddon;
  readonly loadAddon?: (path: string) => unknown;
  /** Test-only stream adaptation seam; forwarded verbatim to the wrapper. */
  readonly adaptStreams?: VerifiedCodexSpawnOptions["adaptStreams"];
}

export interface VerifiedCodexTransport {
  /** Starts the one verified provider this generation may run. */
  spawn(): VerifiedCodexChild;
}

/**
 * The transport for a persistent installed-Codex execution turn.
 */
export function createInstalledCodexTransport(
  options: VerifiedCodexTransportOptions,
): VerifiedCodexTransport {
  return createVerifiedTransport(options);
}

/**
 * The transport for the provider-terminal read that settles a turn.
 *
 * Same verified path as execution by construction rather than by convention:
 * cleanup runs against the same credentials and the same durable state, so a
 * second, weaker way in would be the weakest link in the pair.
 */
export function createVerifiedProviderTerminalTransport(
  options: VerifiedCodexTransportOptions,
): VerifiedCodexTransport {
  return createVerifiedTransport(options);
}

async function exitsWithin(exited: Promise<number>, milliseconds: number): Promise<boolean> {
  return await Promise.race([
    exited.then(() => true),
    Bun.sleep(milliseconds).then(() => false),
  ]);
}

/**
 * A transport that drives a credential-free fixture behind the verified shape.
 *
 * The cleanup fixtures prove protocol behaviour — what the reader does with a
 * duplicate turn, a missing `completedAt`, an EOF — none of which involves the
 * user's credentials or the installed binary. Requiring the real addon for
 * those would make them unrunnable off a signed host without testing anything
 * more. This keeps them on the same `VerifiedCodexChild` surface production
 * uses, including addon-owned terminate/wait, so the reader code under test is
 * identical either way.
 *
 * Exported from the production module deliberately rather than duplicated in
 * each suite: there is exactly one definition of what a verified child looks
 * like, and a fixture that drifted from it would stop proving anything.
 */
export function createFixtureCodexTransport(
  spawnFixture: () => Bun.Subprocess<"pipe", "pipe", "pipe">,
  /**
   * How long a fixture may take to leave on its own before it is killed.
   *
   * Callers that bound cleanup tightly pass their own grace so this transport
   * cannot outlive the deadline the test is asserting; the default suits
   * fixtures that flush a transcript as they exit.
   */
  exitGraceMs = 500,
): VerifiedCodexTransport {
  return {
    spawn(): VerifiedCodexChild {
      const child = spawnFixture();
      let disposed: Promise<void> | undefined;
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        get exited() {
          return child.exited;
        },
        interrupt() {},
        // Termination is deferred to `dispose` so a fixture that exits on its
        // own after finishing the exchange — and flushes a transcript as it
        // goes — is not signalled mid-write. Escalation still happens there.
        terminate() {},
        dispose() {
          return disposed ??= (async () => {
            // A short settle first: a fixture that has already finished its
            // exchange is usually a moment from exiting, and killing it there
            // would truncate a transcript the test is about to read.
            if (await exitsWithin(child.exited, exitGraceMs)) return;
            child.kill("SIGTERM");
            if (await exitsWithin(child.exited, exitGraceMs)) return;
            child.kill("SIGKILL");
            await child.exited;
          })();
        },
      };
    },
  };
}

function createVerifiedTransport(
  options: VerifiedCodexTransportOptions,
): VerifiedCodexTransport {
  const providerHome = options.providerHome;
  if (
    typeof providerHome !== "string" || providerHome.length === 0 ||
    !isAbsolute(providerHome) || providerHome.includes("\0")
  ) {
    throw new VerifiedCodexSpawnError("VERIFIED_SPAWN_PROVIDER_HOME_INVALID");
  }
  const generation = options.generation;

  return {
    spawn(): VerifiedCodexChild {
      generation?.admit();
      const child = spawnVerifiedInstalledCodex({
        providerHome,
        executablePath: options.executablePath,
        identity: options.identity,
        ...(options.addon === undefined ? {} : { addon: options.addon }),
        ...(options.loadAddon === undefined ? {} : { loadAddon: options.loadAddon }),
        ...(options.adaptStreams === undefined
          ? {}
          : { adaptStreams: options.adaptStreams }),
        ...(options.maximumStdoutBytes === undefined
          ? {}
          : { maximumStdoutBytes: options.maximumStdoutBytes }),
        ...(options.maximumStderrBytes === undefined
          ? {}
          : { maximumStderrBytes: options.maximumStderrBytes }),
      });
      if (generation === undefined) return child;
      generation.register(child);
      // Releasing on dispose rather than on exit keeps "live" meaning
      // "not yet reaped", which is the condition a respawn actually cares about.
      const tracked: VerifiedCodexChild = {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        get exited() {
          return child.exited;
        },
        interrupt(): void {
          child.interrupt();
        },
        terminate(): void {
          child.terminate();
        },
        /**
         * Releases the generation slot only on a proven reap.
         *
         * Deliberately not a `finally`. A dispose whose reap failed has left a credentialed
         * child this Worker cannot account for; releasing there would let the next turn start a
         * second provider against the same credentials and the same durable state. An unknown
         * reap keeps the generation non-reusable, which is the safe direction.
         */
        async dispose(): Promise<void> {
          await child.dispose();
          generation.release(tracked);
        },
      };
      generation.release(child);
      generation.register(tracked);
      return tracked;
    },
  };
}
