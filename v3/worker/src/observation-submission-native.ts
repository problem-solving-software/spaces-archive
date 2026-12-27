import { dirname, join } from "node:path";
import { encodeObservationSubmission, type ObservationSubmissionReceipt } from "./observation-submission-protocol.ts";

export type ObservationSubmissionOutcome = "committed" | "refused" | "unavailable";
interface ObservationAddon { submitObservation(body: Uint8Array): number; }

/** One-shot helper only: the native call is bounded to six seconds. */
export function submitNativeObservation(
  token: Uint8Array,
  receipt: ObservationSubmissionReceipt,
): ObservationSubmissionOutcome {
  let body: Uint8Array;
  try { body = encodeObservationSubmission(token, receipt); }
  catch { return "refused"; }
  try {
    const module: { exports: unknown } = { exports: {} };
    process.dlopen(module, join(dirname(process.execPath), "SpacesWorkerObservation.node"));
    const addon = module.exports as Partial<ObservationAddon>;
    if (Object.keys(addon).length !== 1 || typeof addon.submitObservation !== "function") return "unavailable";
    const status = addon.submitObservation(body);
    return status === 0 ? "committed" : status === 1 ? "refused" : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    // The caller owns the original token's lifetime. Drop this transient copy.
    body.fill(0);
  }
}
