/**
 * The exact generated-schema surface the restricted Codex adapter depends on.
 *
 * Discovery already pins two aggregate schema digests, but a digest is opaque:
 * it proves *something* changed, never *what*, and it changes on additions that
 * cannot affect us. Method-name presence is the opposite failure — it proves a
 * method exists while saying nothing about the fields we read off it.
 *
 * This module closes that gap. It projects a real generated schema directory
 * down to exactly the requests we send, the responses and notifications we
 * read, and the field-level requiredness and types we rely on. The projection
 * is checked in as `worker/fixtures/codex-app-server-alpha15-contract.json`,
 * so a provider bump that reshapes any consumed field fails a focused test
 * naming the field, while a purely additive bump elsewhere stays green.
 *
 * Scope, stated honestly. This projection is the *human-readable* view: it is
 * lossy by construction, compacting each property to a `required <Type>` token,
 * so it cannot see an enum losing a member, a `pattern` tightening, a numeric
 * bound narrowing, or a `const` discriminator being renamed. The authoritative
 * no-hidden-break proof is the byte-level closure comparison in
 * `codex-schema-closure.ts`; this module explains, that one guarantees.
 *
 * Both read the same checked-in closure slices, so the readable view and the
 * proof cannot drift apart.
 *
 * Nothing here spawns a process or reaches the network: it is a pure function
 * from already-generated schema JSON to a canonical projection.
 */

export class CodexContractProjectionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "CodexContractProjectionError";
  }
}

export interface CodexContractSchemaSources {
  readonly v2: unknown;
  readonly clientRequest: unknown;
  readonly serverNotification: unknown;
  /**
   * The generated `InitializeResponse` document. The generator emits it as a
   * standalone top-level schema rather than a member of any definitions map,
   * so it is carried as its own source.
   */
  readonly initializeResponse: unknown;
}

/** A projected shape: field name to `"required <type>" | "optional <type>"`. */
export type ProjectedShape = Readonly<Record<string, string>>;
export type CodexContractProjection = Readonly<Record<string, ProjectedShape>>;

/** Marker recorded when a consumed field is absent from the generated schema. */
export const ABSENT_FIELD = "<<ABSENT>>";

type Definitions = Readonly<Record<string, Record<string, unknown>>>;

/**
 * The consumed request params, keyed by the method the adapter sends. Each
 * field list is exactly what `codex-app-server-harness.ts` and
 * `codex-app-server-adapter.ts` place on the wire — nothing aspirational.
 */
const CONSUMED_REQUEST_PARAMS = Object.freeze({
  "thread/start": {
    definition: "ThreadStartParams",
    fields: ["cwd", "ephemeral", "approvalPolicy", "sandbox", "model", "modelProvider"],
  },
  "thread/resume": {
    definition: "ThreadResumeParams",
    fields: ["threadId", "cwd", "approvalPolicy", "sandbox", "model", "modelProvider"],
  },
  "thread/read": {
    definition: "ThreadReadParams",
    fields: ["threadId", "includeTurns"],
  },
  "turn/start": {
    definition: "TurnStartParams",
    fields: ["threadId", "input", "cwd", "approvalPolicy", "sandboxPolicy"],
  },
  "turn/interrupt": {
    definition: "TurnInterruptParams",
    fields: ["threadId", "turnId"],
  },
} as const);

/** The consumed response fields, keyed by the method whose result they carry. */
const CONSUMED_RESPONSES = Object.freeze({
  "thread/start": {
    definition: "ThreadStartResponse",
    fields: ["thread", "cwd", "approvalPolicy", "model", "modelProvider", "sandbox"],
  },
  "thread/resume": {
    definition: "ThreadResumeResponse",
    fields: ["thread", "cwd", "approvalPolicy", "model", "modelProvider", "sandbox"],
  },
  "thread/read": { definition: "ThreadReadResponse", fields: ["thread"] },
  "turn/start": { definition: "TurnStartResponse", fields: ["turn"] },
  "turn/interrupt": { definition: "TurnInterruptResponse", fields: [] },
} as const);

/** The consumed notification params, keyed by notification method. */
const CONSUMED_NOTIFICATIONS = Object.freeze({
  "turn/completed": {
    definition: "TurnCompletedNotification",
    fields: ["threadId", "turn"],
  },
  "item/completed": {
    definition: "ItemCompletedNotification",
    fields: ["threadId", "turnId", "item"],
  },
} as const);

/**
 * Roots of the canonical selected-schema closure.
 *
 * Rather than hand-listing every nested shape we happen to touch — a list that
 * silently rots the moment the provider nests a new field — the projection
 * walks `$ref` edges outward from each root and projects every definition it
 * reaches *completely*: all declared properties, plus the complete required
 * set, plus every `oneOf` variant. That closure is what makes newly required
 * nested fields and union drift visible without anyone remembering to add them.
 *
 * A root is either a request we construct or a response/notification we parse.
 * Both directions matter, for different reasons:
 *
 * - **Constructed** roots: a field newly added as *required* anywhere in the
 *   closure is a field we do not send, so the message we build is now invalid
 *   even though every field we already send is unchanged.
 * - **Consumed** roots: the runtime reads these, and for the exact-key-parsed
 *   shapes any *added* key — even an optional one — is a hard rejection.
 *
 * Closure membership is itself projected (`closure:*`), so a definition
 * entering or leaving the reachable set is a reviewable diff rather than a
 * silent change in what this file even looks at.
 */
const CLOSURE_ROOTS = Object.freeze({
  constructed: Object.freeze([
    { document: "clientRequest", definition: "InitializeParams" },
    { document: "clientRequest", definition: "ThreadStartParams" },
    { document: "clientRequest", definition: "ThreadResumeParams" },
    { document: "clientRequest", definition: "ThreadReadParams" },
    { document: "clientRequest", definition: "TurnStartParams" },
    { document: "clientRequest", definition: "TurnInterruptParams" },
  ] as const),
  consumed: Object.freeze([
    { document: "v2", definition: "ThreadStartResponse" },
    { document: "v2", definition: "ThreadResumeResponse" },
    { document: "v2", definition: "ThreadReadResponse" },
    { document: "v2", definition: "TurnStartResponse" },
    { document: "v2", definition: "TurnInterruptResponse" },
    { document: "v2", definition: "TurnCompletedNotification" },
    { document: "v2", definition: "ItemCompletedNotification" },
    { document: "v2", definition: "ThreadTokenUsageUpdatedNotification" },
  ] as const),
} as const);

/**
 * The correlation fields the adapter reads off Thread and Turn, kept as a named
 * view for focused assertions. The closure projects both completely regardless.
 */
const CORRELATION_SHAPES = Object.freeze({
  Thread: Object.freeze(["id", "cwd", "ephemeral", "turns"] as const),
  Turn: Object.freeze(["id", "status", "items", "completedAt"] as const),
});

/** The initialize handshake params the adapter and harness both send. */
const INITIALIZE_PARAMS_FIELDS = Object.freeze(["clientInfo", "capabilities"] as const);

/**
 * The initialize result fields the handshake reads through `requiredString()`.
 * A demotion to optional would let a thread start against an unverified build.
 */
const INITIALIZE_RESPONSE_FIELDS = Object.freeze([
  "userAgent",
  "codexHome",
  "platformFamily",
  "platformOs",
] as const);

/** Request methods whose method-to-params binding must stay stable. */
const BOUND_REQUEST_METHODS = Object.freeze([
  "initialize",
  "thread/start",
  "thread/resume",
  "thread/read",
  "turn/start",
  "turn/interrupt",
] as const);

const BOUND_NOTIFICATION_METHODS = Object.freeze([
  "turn/completed",
  "item/completed",
  "thread/tokenUsage/updated",
] as const);

/**
 * Projects a generated schema directory's parsed JSON onto the consumed
 * surface. The result is deterministic and key-sorted, so it compares byte for
 * byte against the checked-in fixture.
 */
export function projectCodexContract(
  sources: CodexContractSchemaSources,
): CodexContractProjection {
  const v2 = definitionsOf(sources.v2);
  const clientRequest = definitionsOf(sources.clientRequest);
  const projection: Record<string, ProjectedShape> = {};

  // The initialize params live in the ClientRequest document alongside every
  // other request's params; the response is its own generated document.
  projection["request:initialize params"] = projectFields(
    clientRequest,
    "InitializeParams",
    INITIALIZE_PARAMS_FIELDS,
  );
  projection["request:initialize params required"] = requiredKeySet(
    clientRequest,
    "InitializeParams",
  );
  projection["response:initialize"] = shapeOf(
    documentOf(sources.initializeResponse),
    INITIALIZE_RESPONSE_FIELDS,
  );

  for (const [method, spec] of Object.entries(CONSUMED_REQUEST_PARAMS)) {
    projection[`request:${method} params`] = projectFields(
      clientRequest,
      spec.definition,
      spec.fields,
    );
  }
  for (const [method, spec] of Object.entries(CONSUMED_RESPONSES)) {
    projection[`response:${method}`] = projectFields(v2, spec.definition, spec.fields);
  }
  for (const [method, spec] of Object.entries(CONSUMED_NOTIFICATIONS)) {
    projection[`notification:${method}`] = projectFields(v2, spec.definition, spec.fields);
  }

  // The canonical selected-schema closure. Every definition reachable by `$ref`
  // from a constructed request or a parsed response is projected *completely* —
  // all declared properties, the complete required set, and every `oneOf`
  // variant with its own complete property and required set. This is what makes
  // a newly required nested field or a new union member visible without anyone
  // remembering to extend a hand-maintained list.
  emitClosure(projection, { v2, clientRequest });

  // Named correlation shapes, kept as an explicitly reviewed subset: these are
  // the fields the adapter correlates turns and threads on, and naming them
  // keeps a focused test able to assert them directly. The closure above still
  // projects both definitions completely, so this is a readable view, not the
  // safety net.
  projection["shape:Thread"] = projectFields(v2, "Thread", CORRELATION_SHAPES.Thread);
  projection["shape:Turn"] = projectFields(v2, "Turn", CORRELATION_SHAPES.Turn);

  // Discriminated variants the adapter names by exact discriminator value.
  // Each is projected with its *complete* property and required set, not just
  // the fields we read: `TextUserInput` and `ReadOnlySandboxPolicy` are values
  // we construct, so a newly required sibling is a field we fail to send, and
  // `AgentMessageThreadItem` is parsed, so an added key changes what we accept.
  projection["shape:AgentMessageThreadItem"] = projectVariant(v2, "ThreadItem", "agentMessage");
  projection["shape:ReadOnlySandboxPolicy"] = projectVariant(v2, "SandboxPolicy", "readOnly");
  projection["shape:TextUserInput"] = projectVariant(v2, "UserInput", "text");

  // Closed value sets the adapter compares against by exact string.
  projection["shape:TurnStatus values"] = { enum: enumValues(v2, "TurnStatus").join("|") };
  projection["shape:MessagePhase values"] = {
    enum: unionEnumValues(v2, "MessagePhase").join("|"),
  };

  projection["binding:ClientRequest"] = methodBindings(
    sources.clientRequest,
    BOUND_REQUEST_METHODS,
  );
  projection["binding:ServerNotification"] = methodBindings(
    sources.serverNotification,
    BOUND_NOTIFICATION_METHODS,
  );

  return sortKeys(projection);
}

function projectFields(
  definitions: Definitions,
  name: string,
  fields: readonly string[],
): ProjectedShape {
  const definition = definitions[name];
  if (definition === undefined) {
    throw new CodexContractProjectionError("CONTRACT_DEFINITION_MISSING");
  }
  return shapeOf(definition, fields);
}

/**
 * Projects one `oneOf` variant, selected by its discriminator value, with its
 * complete property and required set.
 *
 * Selecting by value rather than by index means a reordered union still
 * resolves to the same variant, while a *renamed or removed* discriminator
 * value fails loudly instead of silently projecting a neighbour.
 */
function projectVariant(
  definitions: Definitions,
  name: string,
  value: string,
  discriminator = "type",
): ProjectedShape {
  const variant = findVariant(definitions, name, value, discriminator);
  const properties = isRecord(variant.properties) ? variant.properties : {};
  return shapeOf(variant, Object.keys(properties));
}

function findVariant(
  definitions: Definitions,
  name: string,
  value: string,
  discriminator: string,
): Record<string, unknown> {
  const definition = definitions[name];
  if (definition === undefined) {
    throw new CodexContractProjectionError("CONTRACT_DEFINITION_MISSING");
  }
  const variants = definition.oneOf;
  if (!Array.isArray(variants)) {
    throw new CodexContractProjectionError("CONTRACT_VARIANT_MISSING");
  }
  for (const variant of variants) {
    if (!isRecord(variant)) continue;
    const properties = variant.properties;
    if (!isRecord(properties)) continue;
    const marker = properties[discriminator];
    if (!isRecord(marker)) continue;
    if (constantOf(marker) === value) return variant;
  }
  throw new CodexContractProjectionError("CONTRACT_VARIANT_MISSING");
}

function shapeOf(
  definition: Record<string, unknown>,
  fields: readonly string[],
): ProjectedShape {
  const properties = isRecord(definition.properties) ? definition.properties : {};
  const required = new Set(
    Array.isArray(definition.required)
      ? definition.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const shape: Record<string, string> = {};
  for (const field of fields) {
    const node = properties[field];
    const presence = required.has(field) ? "required" : "optional";
    if (isRecord(node)) {
      shape[field] = `${presence} ${typeToken(node)}`;
      continue;
    }
    // JSON Schema allows a property to be the bare boolean `true` ("any value
    // admitted") or `false` ("no value admitted"). The provider uses `true` for
    // genuinely unconstrained payloads such as `McpToolCallResult._meta` and
    // the `arguments` of a tool-call item.
    //
    // Those are *present* properties with no constraints, which is not the same
    // thing as a property the schema does not declare at all — and conflating
    // the two would report a real field as missing while hiding the day it
    // gains a constraint. They are projected as their own tokens instead, so a
    // narrowing from `any` to a real type is a visible diff.
    if (typeof node === "boolean") {
      shape[field] = `${presence} ${node ? "any" : "never"}`;
      continue;
    }
    shape[field] = ABSENT_FIELD;
  }
  return sortKeys(shape) as ProjectedShape;
}

/**
 * Compacts a property node into a stable type token. Refs keep their target
 * name so a retarget is visible; unions join their members in declared order.
 */
function typeToken(node: Record<string, unknown>): string {
  const reference = node.$ref;
  if (typeof reference === "string") return referenceName(reference);
  for (const key of ["anyOf", "allOf", "oneOf"] as const) {
    const members = node[key];
    if (Array.isArray(members)) {
      const tokens = members.map((member) =>
        isRecord(member) ? typeToken(member) : "any"
      );
      return [...new Set(tokens)].join("|");
    }
  }
  const type = node.type;
  const isArrayType = type === "array" ||
    (Array.isArray(type) && type.includes("array"));
  // An array's element type is the part we actually consume, and it is invisible
  // in a bare "array" token: a retargeted `items.$ref` would otherwise project
  // identically. Render it as `array<Element>`.
  if (isArrayType && isRecord(node.items)) {
    const element = typeToken(node.items);
    const token = `array<${element}>`;
    if (Array.isArray(type)) {
      return type
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => (entry === "array" ? token : entry))
        .join("|");
    }
    return token;
  }
  if (Array.isArray(type)) {
    return type.filter((entry): entry is string => typeof entry === "string").join("|");
  }
  if (typeof type === "string") return type;
  if (Array.isArray(node.enum)) return node.enum.map((entry) => String(entry)).join("|");
  return "any";
}

/**
 * Walks `$ref` edges outward from each closure root and projects every
 * definition it reaches, completely.
 *
 * Two documents are in scope: requests resolve against the ClientRequest
 * document and responses/notifications against the v2 document. A `$ref` is
 * resolved within the document that emitted it; a ref naming a definition that
 * document does not carry is a schema error, not something to skip quietly.
 *
 * For every reached definition the projection records:
 *  - `closure:<Doc>.<Name>` — its complete property set with requiredness/type,
 *  - `closure:<Doc>.<Name> required` — its complete required-key set, so a
 *    newly required field is a diff even when it is one we never send,
 *  - `closure:<Doc>.<Name>#<value>` — each `oneOf` variant, complete, keyed by
 *    its discriminator value, plus a `variants` roll-up of union membership so
 *    a *new* member is visible. The runtime rejects any thread item that is not
 *    exactly `agentMessage`/`final_answer`, so a widened ThreadItem union is a
 *    live behavioural change, not a cosmetic one.
 */
function emitClosure(
  projection: Record<string, ProjectedShape>,
  documents: Readonly<Record<string, Definitions>>,
): void {
  const roots = [...CLOSURE_ROOTS.constructed, ...CLOSURE_ROOTS.consumed];
  const pending: Array<{ document: string; definition: string }> = [...roots];
  const seen = new Set<string>();

  // Roots are the surface we provably send and parse, so a missing root is a
  // hard error even though a missing nested leaf is merely recorded.
  for (const root of roots) {
    const definitions = documents[root.document];
    if (definitions?.[root.definition] === undefined) {
      throw new CodexContractProjectionError("CONTRACT_DEFINITION_MISSING");
    }
  }

  while (pending.length > 0) {
    const { document, definition: name } = pending.pop()!;
    const key = `${document}.${name}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const definitions = documents[document];
    if (definitions === undefined) {
      throw new CodexContractProjectionError("CONTRACT_DOCUMENT_INVALID");
    }
    // The generator splits one protocol across documents: ClientRequest carries
    // the request params, while the shared value types they reference (UserInput,
    // SandboxPolicy, ...) live in the v2 document. Resolving a ref against v2
    // when its own document lacks it is what keeps the *constructed* side
    // covered — otherwise `turn/start`'s UserInput, a value we build on every
    // turn, would sit permanently unresolved and its required set unchecked.
    const definition = definitions[name] ?? documents.v2?.[name];
    if (definition === undefined) {
      // A `$ref` whose target neither the emitting document nor v2 carries.
      //
      // This used to be tolerated: the dangling edge was added to a pinned
      // "unresolved" set and projection continued. That acceptance is what let
      // trimmed excerpts pass as a contract — every leaf sitting in that set,
      // AskForApproval and SandboxMode among them, was uncovered by
      // construction while the fixture still read as complete.
      //
      // The checked-in slices are now complete transitive closures, so this is
      // unreachable for real input and fatal when it is not.
      throw new CodexContractProjectionError("CONTRACT_REFERENCE_UNRESOLVED");
    }

    const properties = isRecord(definition.properties) ? definition.properties : {};
    if (Object.keys(properties).length > 0) {
      projection[`closure:${key}`] = shapeOf(definition, Object.keys(properties));
    }
    projection[`closure:${key} required`] = requiredKeysOf(definition);

    const variants = Array.isArray(definition.oneOf) ? definition.oneOf : [];
    const labels: string[] = [];
    for (const [index, variant] of variants.entries()) {
      if (!isRecord(variant)) continue;
      const variantProperties = isRecord(variant.properties) ? variant.properties : {};
      // Prefer the discriminator value as the label so a reordered union does
      // not churn the projection; fall back to the declared title, then index.
      const marker = variantProperties.type;
      const label = (isRecord(marker) ? constantOf(marker) : undefined) ??
        (typeof variant.title === "string" ? variant.title : `#${index}`);
      labels.push(label);
      if (Object.keys(variantProperties).length > 0) {
        projection[`closure:${key}#${label}`] = shapeOf(
          variant,
          Object.keys(variantProperties),
        );
      }
      projection[`closure:${key}#${label} required`] = requiredKeysOf(variant);
    }
    if (labels.length > 0) {
      // Union membership itself, so a *new* variant the runtime would refuse is
      // a reviewable diff rather than an invisible addition.
      projection[`closure:${key} variants`] = { variants: [...labels].sort().join("|") };
    }
    if (Array.isArray(definition.enum)) {
      projection[`closure:${key} enum`] = {
        enum: definition.enum.map((entry) => String(entry)).join("|"),
      };
    }
    // Validation strictness the projection would otherwise miss entirely.
    // `additionalProperties: false` turns every value we construct that carries
    // an extra key into a rejected message, and a `default` is the value the
    // provider substitutes for a field we omit — both change runtime behaviour
    // while leaving every property type and requiredness byte-identical.
    const strictness = strictnessOf(definition);
    if (strictness !== undefined) projection[`closure:${key} strictness`] = strictness;
    for (const [index, variant] of variants.entries()) {
      if (!isRecord(variant)) continue;
      const variantStrictness = strictnessOf(variant);
      if (variantStrictness === undefined) continue;
      const label = labels[index] ?? `#${index}`;
      projection[`closure:${key}#${label} strictness`] = variantStrictness;
    }

    for (const reference of collectReferences(definition)) {
      pending.push({ document, definition: reference });
    }
  }

  // The reachable set is itself pinned: a definition entering or leaving the
  // closure means the shape of what we send or parse changed structurally.
  projection["closure:membership"] = {
    definitions: [...seen].sort().join("|"),
    // Retained and pinned empty rather than dropped: an explicit "nothing is
    // unresolved" is the assertion that the closure is complete, and it is
    // what a future trimmed fixture would have to falsify to pass.
    unresolved: "",
  };
}

/**
 * Records the validation strictness of a definition or variant: whether it
 * refuses unknown keys, and the defaults it substitutes for omitted fields.
 *
 * Returns undefined when there is nothing to say, so unaffected definitions do
 * not carry an empty entry in the projection.
 */
function strictnessOf(
  definition: Record<string, unknown>,
): ProjectedShape | undefined {
  const entries: Record<string, string> = {};
  if (definition.additionalProperties === false) {
    entries.additionalProperties = "false";
  }
  const properties = isRecord(definition.properties) ? definition.properties : {};
  const defaults: string[] = [];
  for (const [field, node] of Object.entries(properties)) {
    if (isRecord(node) && node.default !== undefined) {
      defaults.push(`${field}=${JSON.stringify(node.default)}`);
    }
  }
  if (defaults.length > 0) entries.defaults = defaults.sort().join("|");
  return Object.keys(entries).length > 0 ? sortKeys(entries) as ProjectedShape : undefined;
}

/** Collects every `#/definitions/...` target named anywhere inside a node. */
function collectReferences(node: unknown): readonly string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") {
        found.push(referenceName(child));
        continue;
      }
      visit(child);
    }
  };
  visit(node);
  return found;
}


/**
 * Projects a definition's complete required-key set as a single sorted token,
 * so a newly required field appears as a diff even when we never send it.
 */
function requiredKeySet(definitions: Definitions, name: string): ProjectedShape {
  const definition = definitions[name];
  if (definition === undefined) {
    throw new CodexContractProjectionError("CONTRACT_DEFINITION_MISSING");
  }
  return requiredKeysOf(definition);
}

/** The complete required-key set of an already-resolved definition or variant. */
function requiredKeysOf(definition: Record<string, unknown>): ProjectedShape {
  const required = Array.isArray(definition.required)
    ? definition.required.filter((entry): entry is string => typeof entry === "string")
    : [];
  return { required: [...required].sort().join("|") };
}

/** Reads a standalone generated schema document (one that is not a definition). */
function documentOf(document: unknown): Record<string, unknown> {
  if (!isRecord(document) || !isRecord(document.properties)) {
    throw new CodexContractProjectionError("CONTRACT_DOCUMENT_INVALID");
  }
  return document;
}

function enumValues(definitions: Definitions, name: string): readonly string[] {
  const definition = definitions[name];
  if (definition === undefined || !Array.isArray(definition.enum)) {
    throw new CodexContractProjectionError("CONTRACT_ENUM_MISSING");
  }
  return definition.enum.map((entry) => String(entry));
}

/** Reads a `oneOf`-of-single-value-enums union, as generated for MessagePhase. */
function unionEnumValues(definitions: Definitions, name: string): readonly string[] {
  const definition = definitions[name];
  if (definition === undefined || !Array.isArray(definition.oneOf)) {
    throw new CodexContractProjectionError("CONTRACT_ENUM_MISSING");
  }
  return definition.oneOf.map((member) => {
    if (!isRecord(member) || !Array.isArray(member.enum) || member.enum.length !== 1) {
      throw new CodexContractProjectionError("CONTRACT_ENUM_MISSING");
    }
    return String(member.enum[0]);
  });
}

/** Maps each wanted method name to the exact params definition it binds to. */
function methodBindings(
  document: unknown,
  wanted: readonly string[],
): ProjectedShape {
  if (!isRecord(document) || !Array.isArray(document.oneOf)) {
    throw new CodexContractProjectionError("CONTRACT_DOCUMENT_INVALID");
  }
  const wantedSet = new Set(wanted);
  const bindings: Record<string, string> = {};
  for (const variant of document.oneOf) {
    if (!isRecord(variant) || !isRecord(variant.properties)) continue;
    const marker = variant.properties.method;
    if (!isRecord(marker)) continue;
    const method = constantOf(marker);
    if (method === undefined || !wantedSet.has(method)) continue;
    const params = variant.properties.params;
    if (!isRecord(params) || typeof params.$ref !== "string") {
      throw new CodexContractProjectionError("CONTRACT_BINDING_INVALID");
    }
    bindings[method] = referenceName(params.$ref);
  }
  if (Object.keys(bindings).length !== wantedSet.size) {
    throw new CodexContractProjectionError("CONTRACT_BINDING_MISSING");
  }
  return sortKeys(bindings) as ProjectedShape;
}

/** Reads a discriminator's single admissible value from `const` or `enum`. */
function constantOf(node: Record<string, unknown>): string | undefined {
  if (typeof node.const === "string") return node.const;
  if (Array.isArray(node.enum) && node.enum.length === 1 && typeof node.enum[0] === "string") {
    return node.enum[0];
  }
  return undefined;
}

function referenceName(reference: string): string {
  const prefix = "#/definitions/";
  if (!reference.startsWith(prefix)) {
    throw new CodexContractProjectionError("CONTRACT_REFERENCE_INVALID");
  }
  return reference.slice(prefix.length);
}

function definitionsOf(document: unknown): Definitions {
  if (!isRecord(document) || !isRecord(document.definitions)) {
    throw new CodexContractProjectionError("CONTRACT_DOCUMENT_INVALID");
  }
  const definitions: Record<string, Record<string, unknown>> = {};
  for (const [name, value] of Object.entries(document.definitions)) {
    if (isRecord(value)) definitions[name] = value;
  }
  return definitions;
}

function sortKeys<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, value[key]]),
  ) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks one concrete protocol message against a projected shape.
 *
 * The projection records requiredness and a type token per consumed field; this
 * verifies an actual wire object satisfies them. It deliberately ignores fields
 * outside the projection, because the provider is free to add data we do not
 * read — the contract is about what the adapter depends on, not exhaustive
 * validation of provider output.
 *
 * Returns the field names that failed, so a caller can assert on an empty list
 * and print exactly what diverged.
 */
export function contractViolations(
  shape: ProjectedShape,
  value: unknown,
): readonly string[] {
  if (!isRecord(value)) return ["<not-an-object>"];
  const violations: string[] = [];
  for (const [field, token] of Object.entries(shape)) {
    if (token === ABSENT_FIELD) {
      violations.push(`${field}: not present in the pinned schema`);
      continue;
    }
    const [requiredness, ...typeParts] = token.split(" ");
    const type = typeParts.join(" ");
    const present = Object.hasOwn(value, field) && value[field] !== undefined;
    if (!present) {
      if (requiredness === "required") violations.push(`${field}: missing required field`);
      continue;
    }
    if (!satisfiesTypeToken(value[field], type)) {
      violations.push(`${field}: ${describe(value[field])} does not satisfy ${type}`);
    }
  }
  return violations;
}

/**
 * Loose structural check against a projected type token. Named refs are opaque
 * here — the referenced shape is asserted separately by its own projection —
 * so a ref only requires a non-null object.
 */
function satisfiesTypeToken(value: unknown, type: string): boolean {
  return type.split("|").some((member) => {
    switch (member) {
      case "null":
        return value === null;
      case "string":
        return typeof value === "string";
      case "boolean":
        return typeof value === "boolean";
      case "integer":
      case "number":
        return typeof value === "number" && Number.isFinite(value);
      case "array":
        return Array.isArray(value);
      case "object":
        return isRecord(value);
      case "any":
        return true;
      default:
        // A named definition, an inline enum value, or a union of both.
        return value === member || isRecord(value) || Array.isArray(value) ||
          typeof value === "string";
    }
  });
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
