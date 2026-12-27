/**
 * Deterministic transitive-closure extraction over a generated Codex
 * app-server JSON-Schema directory.
 *
 * The projection module next door answers "did a field we read change shape?"
 * in human-readable terms. It is deliberately lossy: it compacts each property
 * to a `required <Type>` token, which cannot see an enum losing a member, a
 * pattern tightening, a numeric range narrowing, or a `const` discriminator
 * being renamed. Those are all wire-visible breaks.
 *
 * This module is the authoritative half. It walks `$ref` edges outward from a
 * fixed set of roots — every request the restricted adapter constructs, every
 * response and notification it consumes, plus the v1 initialize handshake —
 * and emits the reached definitions **verbatim**, byte for byte as the
 * generator wrote them, with object keys canonically sorted. Nothing is
 * summarised, so no syntactic change inside the closure can hide.
 *
 * Two properties make the result usable as a checked-in fixture:
 *
 *  - **Complete.** An unresolved `$ref` throws. A closure with dangling edges
 *    proves nothing, because the missing node is exactly where a break would
 *    sit unobserved.
 *  - **Deterministic.** Key order is canonical and root order does not affect
 *    output, so re-extracting the same release reproduces the same bytes and
 *    the fixture's own digest is a stable identity.
 *
 * Pure: no process spawn, no network, no clock, no filesystem. The caller
 * supplies already-parsed JSON.
 */

import { createHash } from "node:crypto";

/** Generated documents a closure is extracted from. */
export const CODEX_SCHEMA_CLOSURE_FILES = Object.freeze({
  v2: "codex_app_server_protocol.v2.schemas.json",
  clientRequest: "ClientRequest.json",
  clientNotification: "ClientNotification.json",
  serverNotification: "ServerNotification.json",
  v1InitializeResponse: "v1/InitializeResponse.json",
} as const);

export type CodexSchemaDocumentName = keyof typeof CODEX_SCHEMA_CLOSURE_FILES;

export class CodexSchemaClosureError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = "CodexSchemaClosureError";
  }
}

/** The parsed generated documents, keyed by document name. */
export type CodexSchemaSources = Readonly<
  Record<CodexSchemaDocumentName, unknown>
>;

export interface CodexSchemaClosureRoot {
  readonly document: CodexSchemaDocumentName;
  /**
   * A definition inside the document's `definitions` map, or `null` to root at
   * the document's own top-level schema.
   *
   * `v1/InitializeResponse.json` is emitted by the generator as a standalone
   * top-level schema rather than as a member of any definitions map. Envelope
   * method bindings are selected separately because no `$ref` points at their
   * top-level `oneOf` variants.
   */
  readonly definition: string | null;
  /** Why this root is in the closure — carried into the fixture for review. */
  readonly reason: "constructed" | "consumed";
}

/**
 * Every root of the authoritative closure.
 *
 * A root is either a message the adapter constructs or one it parses. Both
 * directions break differently, and both are covered:
 *
 * - **constructed**: a newly required field anywhere in the closure is a field
 *   we do not send, so the message we build becomes invalid even though every
 *   field we already send is unchanged. A tightened `pattern` or narrowed
 *   `enum` rejects a value we still emit.
 * - **consumed**: the runtime parses these. For the exact-key-parsed shapes an
 *   added key is a hard rejection, and a widened union is a variant the
 *   adapter refuses.
 */
export const CODEX_SCHEMA_CLOSURE_ROOTS: readonly CodexSchemaClosureRoot[] =
  Object.freeze([
    // Constructed: the exact requests the harness and adapter put on the wire.
    { document: "clientRequest", definition: "InitializeParams", reason: "constructed" },
    { document: "clientRequest", definition: "ThreadStartParams", reason: "constructed" },
    { document: "clientRequest", definition: "ThreadResumeParams", reason: "constructed" },
    { document: "clientRequest", definition: "ThreadReadParams", reason: "constructed" },
    { document: "clientRequest", definition: "TurnStartParams", reason: "constructed" },
    { document: "clientRequest", definition: "TurnInterruptParams", reason: "constructed" },
    // Consumed: the responses and notifications the adapter reads.
    { document: "v2", definition: "ThreadStartResponse", reason: "consumed" },
    { document: "v2", definition: "ThreadResumeResponse", reason: "consumed" },
    { document: "v2", definition: "ThreadReadResponse", reason: "consumed" },
    { document: "v2", definition: "TurnStartResponse", reason: "consumed" },
    { document: "v2", definition: "TurnInterruptResponse", reason: "consumed" },
    { document: "v2", definition: "TurnCompletedNotification", reason: "consumed" },
    { document: "v2", definition: "ItemCompletedNotification", reason: "consumed" },
    {
      document: "v2",
      definition: "ThreadTokenUsageUpdatedNotification",
      reason: "consumed",
    },
    // The v1 initialize handshake result, read through `requiredString()`.
    { document: "v1InitializeResponse", definition: null, reason: "consumed" },
  ] as const);

/**
 * The method-to-params bindings that must stay stable, per envelope document.
 *
 * The envelope documents (`ClientRequest`, `ServerNotification`) declare every
 * method the provider knows in one top-level `oneOf`. Rooting the closure at
 * the whole envelope would drag in the params of every request we never send —
 * hundreds of definitions whose churn is genuinely none of our business.
 *
 * So the binding is sliced instead: for each method we actually speak, the
 * matching envelope variant is emitted verbatim. That keeps the `method` const
 * and its `params` `$ref` under byte comparison — a rename, or a rebinding to a
 * different params definition, is a delta — without importing foreign surface.
 */
const BOUND_ENVELOPE_METHODS = Object.freeze({
  clientRequest: Object.freeze([
    "initialize",
    "thread/start",
    "thread/resume",
    "thread/read",
    "turn/start",
    "turn/interrupt",
  ] as const),
  clientNotification: Object.freeze(["initialized"] as const),
  serverNotification: Object.freeze([
    "turn/completed",
    "item/completed",
    "thread/tokenUsage/updated",
  ] as const),
} as const);

/**
 * One extracted closure: the verbatim reached definitions plus the provenance
 * binding it to the generated source it came from.
 */
export interface CodexSchemaClosure {
  /** Release tag this closure was extracted for, e.g. `alpha.15`. */
  readonly release: string;
  /**
   * Canonical sha256 digests of the *full* generated documents used to
   * regenerate the closure. These are review-time provenance metadata, not
   * cryptographic proof that the stored excerpt came from those bytes;
   * independent regeneration from each release's full schema directory is
   * recorded in the compatibility evidence.
   */
  readonly source: CodexSchemaSourceDigests;
  /** Roots, in canonical order, each with the reason it is a root. */
  readonly roots: readonly string[];
  /**
   * The reached definitions, keyed `<document>.<Name>` (or `<document>` for a
   * document-rooted schema), each holding the generator's node verbatim with
   * canonically sorted keys.
   */
  readonly definitions: Readonly<Record<string, unknown>>;
}

export interface CodexSchemaSourceDigests {
  /** Canonical digest of `codex_app_server_protocol.schemas.json`. */
  readonly aggregateSha256: string;
  /** Canonical digest of `codex_app_server_protocol.v2.schemas.json`. */
  readonly v2Sha256: string;
}

/**
 * Canonical JSON: object keys sorted, no insignificant whitespace.
 *
 * This is the same normalisation the discovery profile's pinned schema digests
 * are computed under, so a digest taken here is comparable to the one recorded
 * in `installed-codex-profile.ts`.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** Canonical sha256 (hex) of a parsed JSON value. */
export function canonicalSha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definitionsOf(
  document: unknown,
  name: CodexSchemaDocumentName,
): Readonly<Record<string, unknown>> {
  if (!isRecord(document)) {
    throw new CodexSchemaClosureError("CLOSURE_DOCUMENT_INVALID", name);
  }
  const definitions = document.definitions;
  if (definitions === undefined) return {};
  if (!isRecord(definitions)) {
    throw new CodexSchemaClosureError("CLOSURE_DEFINITIONS_INVALID", name);
  }
  return definitions;
}

const REFERENCE_PREFIX = "#/definitions/";

/**
 * Collects every `$ref` target named anywhere inside a node, at any depth.
 *
 * Only the local `#/definitions/<Name>` form is admissible. The generator emits
 * nothing else, so an unrecognised ref form is a schema the extractor does not
 * understand and must not silently walk past.
 */
function collectReferences(node: unknown, origin: string): readonly string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref") {
        if (typeof child !== "string" || !child.startsWith(REFERENCE_PREFIX)) {
          throw new CodexSchemaClosureError(
            "CLOSURE_REFERENCE_FORM_UNSUPPORTED",
            `${origin} -> ${JSON.stringify(child)}`,
          );
        }
        found.push(child.slice(REFERENCE_PREFIX.length));
        continue;
      }
      visit(child);
    }
  };
  visit(node);
  return found;
}

/**
 * Finds one envelope variant by its exact `method` value.
 *
 * Selecting by value rather than by index means a reordered envelope does not
 * churn the fixture, while a method that disappears throws instead of silently
 * resolving to a neighbouring variant.
 */
function findEnvelopeVariant(
  document: unknown,
  name: CodexSchemaDocumentName,
  method: string,
): Record<string, unknown> {
  if (!isRecord(document)) {
    throw new CodexSchemaClosureError("CLOSURE_DOCUMENT_INVALID", name);
  }
  const variants = document.oneOf;
  if (!Array.isArray(variants)) {
    throw new CodexSchemaClosureError("CLOSURE_ENVELOPE_INVALID", name);
  }
  for (const variant of variants) {
    if (!isRecord(variant)) continue;
    const properties = variant.properties;
    if (!isRecord(properties)) continue;
    const marker = properties.method;
    if (!isRecord(marker)) continue;
    // The generator renders the discriminator as a single-member `enum`.
    const values = Array.isArray(marker.enum) ? marker.enum : [marker.const];
    if (values.length === 1 && values[0] === method) return variant;
  }
  throw new CodexSchemaClosureError(
    "CLOSURE_METHOD_BINDING_MISSING",
    `${name}#${method}`,
  );
}

/**
 * Extracts the complete transitive closure for one release.
 *
 * Every `$ref` reached from a root must resolve inside the document that
 * emitted it. An unresolved ref throws `CLOSURE_REFERENCE_UNRESOLVED` — there
 * is no tolerated-dangling set, because a recorded "known unresolved" entry is
 * precisely a place where a break would be invisible.
 */
export function extractCodexSchemaClosure(
  release: string,
  sources: CodexSchemaSources,
  source: CodexSchemaSourceDigests,
): CodexSchemaClosure {
  const documents = new Map<CodexSchemaDocumentName, Readonly<Record<string, unknown>>>();
  for (const name of Object.keys(CODEX_SCHEMA_CLOSURE_FILES) as CodexSchemaDocumentName[]) {
    documents.set(name, definitionsOf(sources[name], name));
  }

  const collected = new Map<string, unknown>();
  // Method-binding variants, sliced out of the envelope documents. Emitted
  // under `<document>#<method>` so they sort alongside the definitions they
  // bind to and diff as ordinary closure members.
  const bindings = new Map<string, unknown>();
  // A stack keyed by document keeps ref resolution scoped to the document that
  // emitted the ref, which is what makes "unresolved" a meaningful error rather
  // than an accident of cross-document lookup order.
  const pending: Array<{ document: CodexSchemaDocumentName; definition: string | null }> = [];

  for (const root of CODEX_SCHEMA_CLOSURE_ROOTS) {
    pending.push({ document: root.document, definition: root.definition });
  }

  // Slice each bound method's envelope variant, and queue the params it binds
  // to so the binding and the shape it names are always extracted together.
  for (const [document, methods] of Object.entries(BOUND_ENVELOPE_METHODS)) {
    const name = document as CodexSchemaDocumentName;
    for (const method of methods) {
      const variant = findEnvelopeVariant(sources[name], name, method);
      bindings.set(`${name}#${method}`, canonicalize(variant));
      for (const reference of collectReferences(variant, `${name}#${method}`)) {
        pending.push({ document: name, definition: reference });
      }
    }
  }

  while (pending.length > 0) {
    const { document, definition } = pending.pop()!;
    const key = definition === null ? document : `${document}.${definition}`;
    if (collected.has(key)) continue;

    let node: unknown;
    if (definition === null) {
      node = sources[document];
      if (!isRecord(node)) {
        throw new CodexSchemaClosureError("CLOSURE_DOCUMENT_INVALID", document);
      }
      // A document-rooted schema carries its whole `definitions` map inline.
      // Emitting it verbatim would drag in the entire document and defeat the
      // point of a slice, so the map is stripped here and each referenced
      // member is walked and emitted individually as its own closure entry.
      const { definitions: _ignored, ...schema } = node;
      node = schema;
    } else {
      const definitions = documents.get(document)!;
      if (!Object.hasOwn(definitions, definition)) {
        throw new CodexSchemaClosureError(
          "CLOSURE_REFERENCE_UNRESOLVED",
          `${document}.${definition}`,
        );
      }
      node = definitions[definition];
    }

    collected.set(key, canonicalize(node));
    for (const reference of collectReferences(node, key)) {
      pending.push({ document, definition: reference });
    }
  }

  return {
    release,
    source,
    roots: CODEX_SCHEMA_CLOSURE_ROOTS.map(
      (root) =>
        `${root.reason} ${root.document}${root.definition === null ? "" : `.${root.definition}`}`,
    )
      .slice()
      .sort(),
    definitions: Object.fromEntries(
      [...collected, ...bindings].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}

/** Serialises a closure to the exact bytes stored as a fixture. */
export function serializeCodexSchemaClosure(closure: CodexSchemaClosure): string {
  return `${JSON.stringify(canonicalize(closure), null, 2)}\n`;
}

/** One structural difference between two release closures. */
export interface CodexSchemaClosureDelta {
  /** Definitions present only in the later release. */
  readonly added: readonly string[];
  /** Definitions present only in the earlier release. */
  readonly removed: readonly string[];
  /** Definitions present in both whose canonical bytes differ. */
  readonly changed: readonly string[];
}

/**
 * Compares two closures node by node under canonical bytes.
 *
 * Byte comparison is the point: any syntactic difference at all — a reordered
 * `enum`, a new `oneOf` member, a tightened `pattern`, an altered `description`
 * — lands in `changed`. That is stricter than a semantic diff on purpose, so
 * the reviewed delta is the *complete* delta.
 */
export function diffCodexSchemaClosures(
  earlier: CodexSchemaClosure,
  later: CodexSchemaClosure,
): CodexSchemaClosureDelta {
  const earlierKeys = new Set(Object.keys(earlier.definitions));
  const laterKeys = new Set(Object.keys(later.definitions));
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const key of laterKeys) {
    if (!earlierKeys.has(key)) added.push(key);
  }
  for (const key of earlierKeys) {
    if (!laterKeys.has(key)) {
      removed.push(key);
      continue;
    }
    if (canonicalJson(earlier.definitions[key]) !== canonicalJson(later.definitions[key])) {
      changed.push(key);
    }
  }

  return {
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
  };
}
