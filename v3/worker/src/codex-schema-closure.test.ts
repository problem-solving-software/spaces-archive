import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CODEX_SCHEMA_CLOSURE_ROOTS,
  CodexSchemaClosureError,
  canonicalSha256,
  diffCodexSchemaClosures,
  extractCodexSchemaClosure,
  serializeCodexSchemaClosure,
  type CodexSchemaClosure,
  type CodexSchemaSources,
} from "./codex-schema-closure.ts";

/**
 * The authoritative no-hidden-break proof for the restricted Codex adapter.
 *
 * The projection test next door is the human-readable view: it names fields and
 * explains what each one is for. It is also lossy by construction — it compacts
 * a property to a `required <Type>` token, which cannot see an enum losing a
 * member, a `pattern` tightening, a numeric bound narrowing, or a `const`
 * discriminator being renamed.
 *
 * This suite closes that hole. Each checked-in fixture is the *complete
 * transitive closure* of the schema reachable from every request the adapter
 * constructs and every response and notification it consumes, stored verbatim
 * with canonically sorted keys. Nothing is summarised, so within the closure no
 * syntactic schema change can be invisible: two releases agree here only if
 * their consumed subschemas are byte-for-byte equal.
 *
 * Each fixture carries review-time provenance metadata: canonical sha256 values
 * for the full generated aggregate and v2 documents used during independent
 * regeneration. Those values identify the reviewed sources but are not
 * cryptographic proof of excerpt origin. The tests additionally enforce
 * deterministic self-consistency and complete reference closure.
 */

const ALPHA9 = loadClosure("alpha9");
const ALPHA15 = loadClosure("alpha15");

function loadClosure(release: "alpha9" | "alpha15"): CodexSchemaClosure {
  return JSON.parse(
    readFileSync(
      new URL(`../fixtures/codex-schema-closure-${release}.json`, import.meta.url),
      "utf8",
    ),
  ) as CodexSchemaClosure;
}

/**
 * Rebuilds the four generated documents from a stored closure slice.
 *
 * Storing 150KB of closure instead of 1.4MB of full generated output is only
 * honest if the slice is self-sufficient — every `$ref` inside it resolves
 * inside it. Re-running the extractor against these reconstructed documents is
 * what proves structural self-consistency: it is the same walk over a strictly
 * smaller input, so it can only succeed if nothing was trimmed away. It does
 * not establish provenance on its own; independent regeneration from the full
 * alpha.9 and alpha.15 directories was performed during review and recorded
 * with their source digests.
 */
function documentsFrom(closure: CodexSchemaClosure): CodexSchemaSources {
  const documents: Record<string, Record<string, unknown>> = {
    v2: { definitions: {} },
    clientRequest: { definitions: {}, oneOf: [] },
    clientNotification: { definitions: {}, oneOf: [] },
    serverNotification: { definitions: {}, oneOf: [] },
    v1InitializeResponse: { definitions: {} },
  };
  // Deep-cloned, so a mutation test can edit the rebuilt documents without
  // also editing the loaded fixture the diff is taken against — shared node
  // references would make every mutation compare equal to itself.
  for (const [key, node] of Object.entries(structuredClone(closure.definitions))) {
    // `<doc>#<method>` is a sliced envelope variant, `<doc>.<Name>` a
    // definition, and a bare `<doc>` the document's own top-level schema.
    if (key.includes("#")) {
      const [document, method] = key.split("#");
      (documents[document!]!.oneOf as unknown[]).push(node);
      expect(method).toBeTruthy();
      continue;
    }
    const dot = key.indexOf(".");
    if (dot < 0) {
      Object.assign(documents[key]!, node);
      continue;
    }
    const document = key.slice(0, dot);
    (documents[document]!.definitions as Record<string, unknown>)[key.slice(dot + 1)] = node;
  }
  return documents as unknown as CodexSchemaSources;
}

describe("Codex consumed-surface schema closure", () => {
  test("records each release slice's reviewed full-schema provenance", () => {
    // These are the canonical digests of the *full* generated documents each
    // slice was regenerated from — the alpha.9 and alpha.15 tuples recorded in
    // spec/specs/REVIEW-LOG.md. Pinning them records the reviewed source
    // identity and catches tuple drift; independent regeneration is the
    // provenance evidence, while these assertions alone cannot prove origin.
    expect(ALPHA9.release).toBe("alpha.9");
    expect(ALPHA9.source).toEqual({
      aggregateSha256: "c9086dc1de0ee2a0c051719f9ed213264432d6fba51e6fb7404fbcf9eed74a5a",
      v2Sha256: "6788b04107cb0d54e8b98044798ff0414ad2d0a802cf5cecdaac066b08f7b053",
    });
    expect(ALPHA15.release).toBe("alpha.15");
    expect(ALPHA15.source).toEqual({
      aggregateSha256: "e78623d9bfb581ac453c8e3d531bcd9fad9437acc8e4abba48cf9efb06d2494a",
      v2Sha256: "ad229a099acee95735460ba474ca672aa1025135604fa6f7c80a69ba3e30e9ba",
    });
  });

  test("stores slices, not full generated output", () => {
    // The generated alpha.15 directory is ~1.4MB across the four documents the
    // closure reads. Keeping the slice well under that is the whole point of
    // extracting a closure rather than vendoring the schema.
    for (const closure of [ALPHA9, ALPHA15]) {
      expect(serializeCodexSchemaClosure(closure).length).toBeLessThan(250_000);
    }
  });

  test("resolves every reference inside the closure, with none dangling", () => {
    // The completeness invariant. A closure with a dangling edge proves nothing,
    // because the unreachable node is exactly where a break would sit unseen —
    // which is why there is no tolerated-unresolved set anywhere in this module.
    for (const closure of [ALPHA9, ALPHA15]) {
      const keys = new Set(Object.keys(closure.definitions));
      const unresolved: string[] = [];
      for (const [key, node] of Object.entries(closure.definitions)) {
        const document = key.split(/[.#]/)[0]!;
        const visit = (value: unknown): void => {
          if (Array.isArray(value)) {
            value.forEach(visit);
            return;
          }
          if (value === null || typeof value !== "object") return;
          for (const [field, child] of Object.entries(value as Record<string, unknown>)) {
            if (field === "$ref" && typeof child === "string") {
              const target = `${document}.${child.slice("#/definitions/".length)}`;
              if (!keys.has(target)) unresolved.push(`${key} -> ${target}`);
              continue;
            }
            visit(child);
          }
        };
        visit(node);
      }
      expect(unresolved).toEqual([]);
    }
  });

  test("carries the full canonical schema node, not a reduced type summary", () => {
    // Guards against the failure mode this suite exists to fix: a projection
    // that keeps only types and requiredness silently drops the constraints a
    // provider actually breaks compatibility with. Spot-check that constraint
    // vocabulary survives verbatim somewhere in the closure.
    const text = JSON.stringify(ALPHA15.definitions);
    for (const keyword of ['"enum"', '"oneOf"', '"required"', '"properties"', '"items"']) {
      expect(text).toContain(keyword);
    }
    // A discriminator is stored as its literal single-member enum, so renaming
    // a variant tag is a byte difference rather than an unchanged type token.
    const threadItem = ALPHA15.definitions["v2.ThreadItem"] as {
      oneOf: Array<{ properties: { type?: { enum?: string[] } } }>;
    };
    const tags = threadItem.oneOf.flatMap((variant) => variant.properties.type?.enum ?? []);
    expect(tags).toContain("agentMessage");
  });

  test("covers every constructed request and consumed response root", () => {
    // Roots are the surface we provably send and parse. Losing one silently
    // would shrink the proof without shrinking any assertion.
    for (const closure of [ALPHA9, ALPHA15]) {
      for (const root of CODEX_SCHEMA_CLOSURE_ROOTS) {
        const key = root.definition === null
          ? root.document
          : `${root.document}.${root.definition}`;
        expect(closure.definitions[key]).toBeDefined();
      }
      // The method-to-params bindings for every method the adapter speaks.
      for (const method of ["thread/start", "thread/resume", "turn/start", "turn/interrupt"]) {
        expect(closure.definitions[`clientRequest#${method}`]).toBeDefined();
      }
      expect(closure.definitions["clientNotification#initialized"]).toBeDefined();
      for (const method of ["turn/completed", "item/completed", "thread/tokenUsage/updated"]) {
        expect(closure.definitions[`serverNotification#${method}`]).toBeDefined();
      }
    }
  });
});

describe("alpha.9 to alpha.15 consumed-surface delta", () => {
  test("asserts the exact reviewed delta: the consumed closure is unchanged", () => {
    // THE AUTHORITATIVE RESULT.
    //
    // alpha.9 and alpha.15 are genuinely different releases — different
    // aggregate and v2 digests, and 571 v2 definitions in alpha.15 against 564
    // in alpha.9. Every one of those seven additions
    // (GetAccountTokenUsageParams, NullableGetAccountTokenUsageParams,
    // QueuedSubmission, ThreadQueueChangedNotification,
    // ThreadRevertedNotification, ThreadUsage, ThreadUsageBreakdownGroup) lands
    // outside the surface this adapter constructs or consumes.
    //
    // So the delta over the consumed closure is exactly empty: not "no delta we
    // chose to look for", but no byte difference across all 140 reachable
    // definitions. That is the no-hidden-break proof for the bump.
    const delta = diffCodexSchemaClosures(ALPHA9, ALPHA15);
    expect(delta).toEqual({ added: [], removed: [], changed: [] });
  });

  test("proves the equality is byte-level over the whole closure", () => {
    // Equality asserted on the canonical bytes of the definitions map itself,
    // independent of the diff helper, so a bug that made the differ blind could
    // not also make this pass.
    expect(canonicalSha256(ALPHA9.definitions))
      .toBe(canonicalSha256(ALPHA15.definitions));
    expect(Object.keys(ALPHA15.definitions)).toHaveLength(140);
  });

  test("distinguishes the releases outside the closure, so equality is not a copy", () => {
    // The two slices are byte-identical in their definitions, which is exactly
    // what a falsified copy would also look like. The distinct full-schema
    // digests record that the reviewed source directories differed; the
    // independent regeneration run is the provenance evidence.
    expect(ALPHA9.source.aggregateSha256).not.toBe(ALPHA15.source.aggregateSha256);
    expect(ALPHA9.source.v2Sha256).not.toBe(ALPHA15.source.v2Sha256);
  });
});

describe("closure extractor determinism and failure modes", () => {
  test("reproduces each checked-in slice byte for byte from its own contents", () => {
    // Determinism, and simultaneously self-sufficiency: the extractor is re-run
    // over documents rebuilt from the slice alone. Byte equality with the file
    // on disk means the fixture is exactly what the extractor produces from
    // its stored contents; this checks self-consistency, not source origin.
    for (const closure of [ALPHA9, ALPHA15]) {
      const reextracted = extractCodexSchemaClosure(
        closure.release,
        documentsFrom(closure),
        closure.source,
      );
      expect(serializeCodexSchemaClosure(reextracted))
        .toBe(serializeCodexSchemaClosure(closure));
    }
  });

  test("is invariant to key order in the source documents", () => {
    // Canonical output must not depend on how the generator happened to order
    // keys, or an incidental reordering would read as a protocol change.
    const documents = documentsFrom(ALPHA15) as unknown as Record<string, Record<string, unknown>>;
    const shuffled = Object.fromEntries(
      Object.entries(documents).map(([name, document]) => [
        name,
        Object.fromEntries(Object.entries(document).reverse()),
      ]),
    ) as unknown as CodexSchemaSources;
    expect(
      serializeCodexSchemaClosure(
        extractCodexSchemaClosure(ALPHA15.release, shuffled, ALPHA15.source),
      ),
    ).toBe(serializeCodexSchemaClosure(ALPHA15));
  });

  test("throws on an unresolved reference instead of recording it", () => {
    // The removed acceptance. Previously a dangling `$ref` was added to a
    // tolerated "unresolved" set and the extraction still succeeded, which is
    // what let a trimmed fixture pass as a contract. It must now be fatal.
    const documents = documentsFrom(ALPHA15) as unknown as {
      v2: { definitions: Record<string, unknown> };
    };
    delete documents.v2.definitions.Turn;
    expect(() =>
      extractCodexSchemaClosure(
        ALPHA15.release,
        documents as unknown as CodexSchemaSources,
        ALPHA15.source,
      ),
    ).toThrow(CodexSchemaClosureError);
  });

  test("throws when a method loses its params binding", () => {
    const documents = documentsFrom(ALPHA15) as unknown as {
      clientRequest: { oneOf: Array<{ properties?: { method?: { enum?: string[] } } }> };
    };
    documents.clientRequest.oneOf = documents.clientRequest.oneOf.filter(
      (variant) => variant.properties?.method?.enum?.[0] !== "turn/start",
    );
    expect(() =>
      extractCodexSchemaClosure(
        ALPHA15.release,
        documents as unknown as CodexSchemaSources,
        ALPHA15.source,
      ),
    ).toThrow(CodexSchemaClosureError);
  });

  test("throws when the constructed initialized notification binding disappears", () => {
    const documents = documentsFrom(ALPHA15) as unknown as {
      clientNotification: { oneOf: Array<{ properties?: { method?: { enum?: string[] } } }> };
    };
    documents.clientNotification.oneOf = documents.clientNotification.oneOf.filter(
      (variant) => variant.properties?.method?.enum?.[0] !== "initialized",
    );
    expect(() =>
      extractCodexSchemaClosure(
        ALPHA15.release,
        documents as unknown as CodexSchemaSources,
        ALPHA15.source,
      ),
    ).toThrow(CodexSchemaClosureError);
  });
});

describe("closure sensitivity to changes a type summary cannot see", () => {
  // Each mutation below is a real wire-visible break that leaves every property
  // type and requiredness token identical — precisely the class of change the
  // lossy projection cannot detect. The closure must flag every one.

  function mutated(mutate: (documents: Record<string, never>) => void): CodexSchemaClosure {
    const documents = documentsFrom(ALPHA15);
    mutate(documents as unknown as Record<string, never>);
    return extractCodexSchemaClosure(ALPHA15.release, documents, ALPHA15.source);
  }

  function changedKeys(closure: CodexSchemaClosure): readonly string[] {
    return diffCodexSchemaClosures(ALPHA15, closure).changed;
  }

  test("detects an enum losing a member", () => {
    // A status the provider still sends but the schema no longer admits.
    const after = mutated((documents) => {
      const status = (documents as unknown as {
        v2: { definitions: { TurnStatus: { enum: string[] } } };
      }).v2.definitions.TurnStatus;
      status.enum = status.enum.filter((value) => value !== "completed");
    });
    expect(changedKeys(after)).toContain("v2.TurnStatus");
  });

  test("detects a renamed discriminator const", () => {
    // The adapter accepts a thread item only when its tag is exactly
    // `agentMessage`; a renamed tag silently drops every final answer.
    const after = mutated((documents) => {
      const item = (documents as unknown as {
        v2: {
          definitions: {
            ThreadItem: { oneOf: Array<{ properties: { type?: { enum?: string[] } } }> };
          };
        };
      }).v2.definitions.ThreadItem;
      for (const variant of item.oneOf) {
        if (variant.properties.type?.enum?.[0] === "agentMessage") {
          variant.properties.type.enum = ["agent_message"];
        }
      }
    });
    expect(changedKeys(after)).toContain("v2.ThreadItem");
  });

  test("detects a method rebound to different params", () => {
    const after = mutated((documents) => {
      const envelope = (documents as unknown as {
        clientRequest: {
          oneOf: Array<{
            properties?: { method?: { enum?: string[] }; params?: { $ref?: string } };
          }>;
        };
      }).clientRequest;
      for (const variant of envelope.oneOf) {
        if (variant.properties?.method?.enum?.[0] === "turn/start") {
          variant.properties.params!.$ref = "#/definitions/ThreadReadParams";
        }
      }
    });
    expect(changedKeys(after)).toContain("clientRequest#turn/start");
  });

  test("detects a tightened string pattern on a value we construct", () => {
    const after = mutated((documents) => {
      (documents as unknown as {
        v2: { definitions: { AbsolutePathBuf: Record<string, unknown> } };
      }).v2.definitions.AbsolutePathBuf.pattern = "^/strictly/scoped/.*$";
    });
    expect(changedKeys(after)).toContain("v2.AbsolutePathBuf");
  });

  test("detects a newly required field on a request we send", () => {
    const after = mutated((documents) => {
      const params = (documents as unknown as {
        clientRequest: { definitions: { TurnStartParams: { required?: string[] } } };
      }).clientRequest.definitions.TurnStartParams;
      params.required = [...(params.required ?? []), "idempotencyKey"];
    });
    expect(changedKeys(after)).toContain("clientRequest.TurnStartParams");
  });

  test("detects additionalProperties tightening to false", () => {
    const after = mutated((documents) => {
      (documents as unknown as {
        v2: { definitions: { Turn: Record<string, unknown> } };
      }).v2.definitions.Turn.additionalProperties = false;
    });
    expect(changedKeys(after)).toContain("v2.Turn");
  });
});
