const PRE_EFFECT_FAILURE = Symbol("spaces.worker.pre-effect-harness-failure");

export type PreEffectHarnessFailureCode =
  | "HARNESS_NOT_INSTALLED"
  | "HARNESS_VERSION_UNSUPPORTED"
  | "HARNESS_CAPABILITY_MISSING";

/**
 * Adapter-owned proof that a closed, public failure may complete the current
 * Turn without hiding provider, tool, billing, or foreign-session effects.
 *
 * Callers must create this only before writing any thread method and, if a
 * child existed, only after its cleanup has positively completed.
 */
export class PreEffectHarnessFailure extends Error {
  readonly [PRE_EFFECT_FAILURE] = true;

  private constructor(readonly code: PreEffectHarnessFailureCode) {
    super(code);
    this.name = "PreEffectHarnessFailure";
  }

  static proven(code: PreEffectHarnessFailureCode): PreEffectHarnessFailure {
    return new PreEffectHarnessFailure(code);
  }
}

export function isPreEffectHarnessFailure(
  value: unknown,
): value is PreEffectHarnessFailure {
  return value instanceof PreEffectHarnessFailure &&
    value[PRE_EFFECT_FAILURE] === true;
}
