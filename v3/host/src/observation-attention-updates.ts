import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { HostObservationReader } from "./host-observation-reader.ts";
import { observedSessionFreshness } from "./observed-session-projection.ts";

/** Invalidates the existing attention sequence; never creates an observation sequence. */
export function startObservationAttentionUpdates(reader: HostObservationReader, options: {
  readonly clock: () => Date;
  readonly changed: () => void;
  readonly failed: (error: unknown) => void;
}): () => void {
  let stopped = false;
  let detach = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;
  let rows = reader.readRows();
  let sources = new Set(reader.authenticatedSourceUids());
  const fingerprint = (): string => {
    const now = timestampFromDate(options.clock());
    return JSON.stringify(rows.map(row => {
      try { return [row.observedSessionUid, observedSessionFreshness(row, now, sources)]; }
      catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return [row.observedSessionUid, "invalid"];
      }
    }).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  };
  let previous = fingerprint();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
    detach();
  };
  const fail = (error: unknown) => { stop(); options.failed(error); };
  try {
    detach = reader.observeChanges?.(() => {
      if (stopped) return;
      try {
        rows = reader.readRows();
        sources = new Set(reader.authenticatedSourceUids());
        previous = fingerprint();
        options.changed();
      } catch (error) { fail(error); }
    }) ?? (() => {});
    if (stopped) { detach(); return stop; }
    timer = setInterval(() => {
      if (stopped || sources.size === 0) return;
      try {
        const next = fingerprint();
        if (next !== previous) { previous = next; options.changed(); }
      } catch (error) { fail(error); }
    }, 1000);
    timer.unref();
    return stop;
  } catch (error) { stop(); throw error; }
}
