import type {
  DurableSpaceLedgerRepository,
  DurableWorkActor,
} from "./durable-space-ledger.ts";
import type { AutonomySessionPageQuery } from "./dltypes-group1.ts";
import type {
  DurableAutonomyListRead,
  DurableAutonomyPointRead,
} from "./durable-autonomy-read.ts";

export class DurableAutonomyAuthorizationCoordinator {
  readonly #ledger: DurableSpaceLedgerRepository;
  readonly #withGate: <T>(operation: () => T) => T;
  readonly #synchronize: () => void;

  constructor(
    ledger: DurableSpaceLedgerRepository,
    withGate: <T>(operation: () => T) => T,
    synchronize: () => void,
  ) {
    this.#ledger = ledger;
    this.#withGate = withGate;
    this.#synchronize = synchronize;
  }

  getAutonomySessionEnforced(
    autonomySessionUid: string,
    actor: DurableWorkActor,
  ): DurableAutonomyPointRead {
    return this.#withGate(() => {
      this.#synchronize();
      return this.#ledger.getAutonomySessionEnforced(autonomySessionUid, actor);
    });
  }

  listAutonomySessionsEnforced(
    query: AutonomySessionPageQuery,
    actor: DurableWorkActor,
  ): DurableAutonomyListRead {
    return this.#withGate(() => {
      this.#synchronize();
      return this.#ledger.listAutonomySessionsEnforced(query, actor);
    });
  }
}
