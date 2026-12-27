import {
  CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS,
  CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS,
  CodexAppServerError,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_MAXIMUM_SCHEMA_BYTES,
  positiveBound,
  requireMethods,
  topLevelMethodEnums,
  type CodexAppServerDiscoveryResult,
  type CodexTransportDiscoveryOptions,
} from "./x-codex-app-server-adapter-misc.ts";
import {
} from "./codex-schema-canonicalization.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  requireTransportBudget,
} from "./x-codex-app-server-adapter-group1.ts";
import {
  CodexCompatibilityObservationError,
  observeCodexAppServerThroughTransport,
  analyzedObservationForProduction,
} from "./codex-compatibility-observation.ts";

export interface ValidatedCodexAppServerObservation {
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
  readonly requestMethods: ReadonlySet<string>;
  readonly notificationMethods: ReadonlySet<string>;
}

/**
 * Private admission seam for evidence whose four bodies were already observed
 * and validated. It owns the exact production tuple comparison.
 */
function admitValidatedCodexAppServerObservation(
  observation: ValidatedCodexAppServerObservation,
): CodexAppServerDiscoveryResult {
  const pinMismatch = codexCompatibilityPinMismatch(observation);
  if (pinMismatch !== undefined) {
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", {
      cause: new CodexCompatibilityObservationError(pinMismatch),
    });
  }
  requireMethods(observation.requestMethods, CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS);
  requireMethods(observation.notificationMethods, CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS);
  return {
    version: observation.version,
    schemaSha256: observation.schemaSha256,
    v2SchemaSha256: observation.v2SchemaSha256,
    requestMethods: new Set(observation.requestMethods),
    notificationMethods: new Set(observation.notificationMethods),
  };
}

export function codexCompatibilityPinMismatch(
  observation: Pick<ValidatedCodexAppServerObservation, "version" | "schemaSha256" | "v2SchemaSha256">,
): "VERSION_PIN_MISMATCH" | "SCHEMA_PIN_MISMATCH" | "V2_SCHEMA_PIN_MISMATCH" | undefined {
  if (observation.version !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.version) return "VERSION_PIN_MISMATCH";
  if (observation.schemaSha256 !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256) return "SCHEMA_PIN_MISMATCH";
  if (observation.v2SchemaSha256 !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256) return "V2_SCHEMA_PIN_MISMATCH";
  return undefined;
}

/** Production admission wrapper around the unpinned compatibility observation. */
export async function discoverCodexAppServerThroughTransport(
  options: CodexTransportDiscoveryOptions,
): Promise<CodexAppServerDiscoveryResult> {
  const commandTimeoutMs = positiveBound(
    options.commandTimeoutMs,
    DEFAULT_DISCOVERY_TIMEOUT_MS,
  );
  const maximumSchemaBytes = positiveBound(
    options.maximumSchemaBytes,
    DEFAULT_MAXIMUM_SCHEMA_BYTES,
  );
  const deadline = performance.now() + commandTimeoutMs;
  try {
    const observation = await observeCodexAppServerThroughTransport({
      maximumSchemaBytes,
      transport: {
        async runVersion() {
          requireTransportBudget(deadline);
          const result = await options.transport.runVersion();
          requireTransportBudget(deadline);
          return result;
        },
        async generateSchemas() {
          requireTransportBudget(deadline);
          const result = await options.transport.generateSchemas();
          requireTransportBudget(deadline);
          return result;
        },
      },
    });
    if (observation.version !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.version) {
      throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", {
        cause: new CodexCompatibilityObservationError("VERSION_PIN_MISMATCH"),
      });
    }
    const analyzed = analyzedObservationForProduction(observation).analyzed;
    const requestMethods = topLevelMethodEnums(analyzed[2].value);
    const notificationMethods = topLevelMethodEnums(analyzed[3].value);
    requireMethods(requestMethods, CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS);
    requireMethods(notificationMethods, CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS);
    return admitValidatedCodexAppServerObservation({
      version: observation.version,
      schemaSha256: observation.digests[0],
      v2SchemaSha256: observation.digests[1],
      requestMethods,
      notificationMethods,
    });
  } catch (error) {
    if (error instanceof CodexAppServerError) throw error;
    if (error instanceof CodexCompatibilityObservationError) {
      throw new CodexAppServerError(error.code, { cause: error });
    }
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", { cause: error });
  }
}
