# arch-gate

Architecture gate with project policy in YAML and semantic facts extracted from source code.

The project is intentionally split into four layers:

```text
source / contracts / intent
          |
       analyzers
          |
 semantic facts + evidence
          |
 declarative rule engine
          |
 PASS / FAIL / PARTIAL
```

## Real-project pilot

See [pilot/README.md](pilot/README.md) for the advisory PL / api-contracts / BH rollout, a scoped policy template, a portable evidence collector, and the review checklist. Do not begin with blocking CI or baseline acceptance.

## Why evidence matters

A green result is meaningful only when the tool had enough evidence to judge the rule.

Assertions that depend on another fact set are evidence-aware. For positive
`memberOf`, a found match is sufficient proof, but an absent match is a FAIL only
when the target evidence is complete; otherwise the result is PARTIAL. Negated
`memberOf` behaves symmetrically: a found prohibited match is an immediate FAIL,
while proving absence requires complete target evidence.

`arch-gate` therefore distinguishes:

- `PASS` — the required fact kinds were covered and no assertion failed;
- `FAIL` — one or more assertions failed;
- `PARTIAL` — the policy could not be fully evaluated because an analyzer is missing or resolution is incomplete.

CLI exit codes are:

- `0` PASS
- `1` FAIL
- `2` configuration/internal error
- `3` PARTIAL

Unknown fact kinds and unknown fields in YAML are configuration errors rather than vacuous passes.

## Current fact model

TypeScript currently produces:

- `http-call` — an actual call to `fetch` or a configured HTTP module, not merely an import;
- `module-dependency` — resolved source-module dependency facts;
- `http-reach` — transitive call reachability from a source file to an HTTP call, including whether the call path crosses generated runtime;
- `type-declaration` — type declarations with basic declaration provenance;
- `api-boundary-type` — argument types that cross into generated runtime, with contract/generated provenance.

OpenAPI produces:

- `contract-operation`
- `contract-schema`

Intent produces:

- `intent-api-call`
- `intent-wire-type`

Java repositories configured with `frameworks: [jax-rs]` produce `backend-endpoint` facts from parsed Java syntax trees. The analyzer combines class/method `@Path` values with `@GET/@POST/@PUT/@PATCH/@DELETE/@HEAD/@OPTIONS` and normalizes them to the same `METHOD + path` key used by OpenAPI.

Annotated interfaces are treated as endpoint metadata declarations, not implementations. A `backend-endpoint` is emitted only for a concrete implementation method. The fact source, repository and `className` point to that concrete backend method, while HTTP/path/operation metadata can be inherited from an annotated interface in the same repository or another configured Java repository.

JAX-RS interface implementation matching is SCIP-backed. Repository-local and cross-repository endpoint inheritance follow SCIP implementation relationships and exact symbol definitions rather than method-name/arity guessing. Cross-repository lookup uses the shared `ScipWorkspace`; missing or ambiguous semantic ownership degrades endpoint evidence to `PARTIAL`. Redeclared interface methods without JAX-RS routing annotations can inherit metadata along multiple SCIP implementation edges. Equivalent inherited routes are deduplicated; unresolved definitions, cycles and conflicting inherited endpoint metadata yield `PARTIAL` rather than a guessed route. A directly annotated concrete method takes precedence. This is bounded to method relationships and is not a full JAX-RS annotation inheritance model.

If Java syntax cannot be parsed, or a configured Java `sourceDir` is unavailable, endpoint evidence becomes `PARTIAL` rather than producing a false confident result. Available source roots are still analyzed, so partial evidence can coexist with valid endpoint facts.

## SCIP document coverage

A configured SCIP index must contain a document for every source file actually discovered by the Java or TypeScript analyzer. Missing documents degrade SCIP-dependent evidence to `PARTIAL`, while independently established syntax facts may remain. Java also requires an unambiguous method definition occurrence before resolving an unannotated concrete method. A present empty document is not automatically a coverage gap: source files can legitimately have no semantic occurrences. Document coverage does not prove index freshness or completeness of all individual symbol relationships. For supported TypeScript transport expressions, missing or ambiguous required SCIP occurrences degrade `http-call` and `http-reach` evidence to `PARTIAL`. Repeated identical symbols at one range are harmless. In value expressions only, a unique term can be selected when other occurrences represent its merged type declarations (including TypeScript standard-library augmentations across lib files); unrelated identities remain ambiguous. Generic type and module lookup does not use this exception. A static property selection on a known transport base can still be resolved without a separate property occurrence. The checker follows local value flow only after the identifier has a unique SCIP identity. Computed callable access without a provable static member identity is treated as unsupported and degrades HTTP evidence to PARTIAL. This may conservatively flag non-transport computed calls. Other dynamic value-flow forms and freshness validation remain separate limitations.

Exact single-line TypeScript occurrence lookup builds a document-local range map on first access, then reuses it for subsequent queries. Unique ranges store a single symbol; only collisions allocate a symbol array. Missing and ambiguous results retain the same meaning as before. The cache belongs to the immutable index snapshot, not to the path on disk; reloading the index creates fresh documents. Unqueried documents are not range-indexed.

## SCIP index freshness (opt-in)

Configure a manifest and the complete set of indexer inputs for each source repository:

```yaml
scipIndex: index.scip
scipFreshness:
  manifest: index.scip.manifest.json
  inputs:
    - src
    - tsconfig.json
    - package.json
    - package-lock.json
```

All paths are relative to the repository root. Inputs may be files or directories; directories are traversed recursively, without silently skipping files. Keep output files outside input roots. For Java, declare the Java source and generated-source directories, Maven/Gradle configuration, and applicable resolved dependency fingerprints instead. Include every build input affecting the index, including external repository inputs where applicable. The gate does not resolve or lock dependencies itself.

Run the indexer through the producer command (the indexer runs from the configured repository root):

```bash
arch-gate scip-index --config arch-gate.yml --repository frontend -- scip-typescript index
```

The command snapshots input paths/content with SHA-256 before and after generation, invalidates the old manifest/index, and writes a new manifest only when the indexer succeeds and the inputs remain unchanged. Every indexed source document must be included among the declared inputs. The manifest binds the exact index bytes, declared roots and file hashes. It is not a cryptographic signature or proof that the indexer is correct.

A configured missing, invalid or stale manifest excludes the index from the SCIP workspace. The gate reports `SCIP_FRESHNESS` and returns `PARTIAL` (unless a confirmed violation already requires `FAIL`). Syntax-derived Java endpoint and TypeScript declaration facts remain available. Legacy configs without `scipFreshness` keep their previous behavior: freshness is not guaranteed. This checks declared input snapshots, not concurrent edits during analysis or undeclared dependencies.

## TypeScript semantics

The TypeScript analyzer deliberately combines SCIP with a TypeScript `Program` and `TypeChecker`.

Semantic ownership is explicit:

- SCIP is authoritative for module resolution, stable symbol identity, transport identity, and explicit type-definition provenance, including cross-repository definitions through `ScipWorkspace`;
- when configured SCIP evidence cannot resolve one of those identities, the analyzer reports `PARTIAL` rather than falling back to compiler declaration resolution;
- the TypeChecker remains responsible for TypeScript type-system and execution questions: resolved call signatures, expected and inferred types, structural assignability, callback/callable analysis, and local value-flow/executable-scope reasoning.

In short: the checker may answer "what type/call behavior does TypeScript infer here?", but it must not rescue missing SCIP identity/definition evidence.

This enables:

- SCIP-backed source-module resolution and separate `module-dependency` facts;
- resolving execution targets with TypeChecker type/signature semantics while keeping symbol/declaration identity under the boundary above;
- transitive call reachability through local functions, wrappers and generated runtime;
- resolving local aliases back to `fetch` or configured HTTP modules before emitting `http-call`;
- checking actual argument type provenance at the generated boundary;
- distinguishing symbol availability from execution.

`http-reach` is deliberately not built from the module dependency graph anymore. An
unused imported wrapper does not imply HTTP reachability, and calling one safe
function from a module does not make unrelated HTTP functions in that module
reachable.

Imports still contribute one execution edge into the imported module's top-level
scope, because ES module initialization can have side effects. Therefore a top-level
`fetch()` in an imported module remains reachable even when no imported function is
called.

Known standard higher-order APIs such as Array `map/forEach/filter/some/every/find`,
`reduce`, `flatMap`, `sort`, and Promise `then/catch/finally` contribute
callback call edges. Repository-local callback values passed to calls whose execution
semantics are not known do not create guessed call edges; instead `http-reach`
evidence becomes `PARTIAL`.

For interface dispatch, a statically visible concrete receiver such as
`const client: HttpClient = new FetchClient()` is resolved to the concrete method.
If the receiver binding is unknown (for example a DI/function parameter), arch-gate
does not pretend that every compatible class is definitely invoked. Instead it checks
repository-local compatible implementations; if any of them can reach HTTP,
`http-reach` evidence becomes `PARTIAL`. Interface dispatch with only local
implementations that cannot reach HTTP does not degrade evidence.

HTTP transport aliases preserve transport semantics. For example, `const request = fetch`,
`const client = axios`, `const get = axios.get`, and simple transitive variable alias
chains are resolved back to the configured transport before method/path extraction.

Axios factory instances are also recognized: `axios.create()` preserves axios transport
provenance, including subsequent method aliases such as `const get = client.get`.
This is explicit known-factory semantics for axios; arch-gate does not infer arbitrary
`.create()` calls or custom objects as HTTP clients merely because they expose methods
named `get` or `post`.

The tool deliberately does not flag arbitrary local types just because their shape resembles an OpenAPI schema. A local DTO becomes relevant when it actually crosses a contract/generated boundary.

## Repository topology

Roles classify repositories; relations describe which repositories belong together.

```yaml
relations:
  - type: implemented-by
    from: contracts-orders
    to: backend-orders

  - type: generated-for
    from: contracts-orders
    to: frontend-orders
```

Relation names are project-defined. The engine only understands directed edges.

A `memberOf` assertion can scope candidate facts through a relation:

```yaml
repositoryRelation:
  type: implemented-by
  currentField: repositoryId
  candidateField: repositoryId
  direction: outgoing
  quantifier: all
```

This prevents a contract operation from being accepted merely because some unrelated
repository with role `api-provider` implements the same endpoint.

The quantifier controls multi-repository semantics:

- `any` — at least one related repository must contain the matching fact;
- `all` — every related repository must contain the matching fact.

The default is `any` for backward compatibility.

Evidence is evaluated against the quantifier rather than blindly against every related
repository. For example, `any` becomes PASS as soon as one related repository proves
the match, even if another alternative is unavailable. Conversely, `all` is FAIL
when a completely analyzed related repository is known to miss the fact, and PARTIAL
when the only missing repositories have incomplete evidence.

If a relation-scoped rule has no matching topology edge, the result is `PARTIAL`
rather than a guessed PASS/FAIL.

For topologies where the fact-bearing repository is not directly adjacent to the
current repository, use an explicit bounded path:

```yaml
repositoryRelation:
  currentField: providerRepositoryId
  candidateField: repositoryId
  path:
    - type: forwards-to
      direction: outgoing
    - type: implemented-by
      direction: incoming
  quantifier: any
```

This example traverses:

```text
bff --forwards-to--> backend <--implemented-by-- contract
```

The path is exact and finite. `arch-gate` does not perform unrestricted graph
reachability, wildcard relation matching, or depth-based searches. This keeps the
topology language deterministic and reviewable.

## Project policy

See `arch-gate.example.yml`.

A typical policy can now express:

- consumer HTTP must be reachable only through generated runtime;
- request types crossing the generated client boundary need contract provenance;
- generated frontend operations must exist in OpenAPI;
- backend JAX-RS endpoints must exist in OpenAPI;
- every OpenAPI operation must also be implemented by the backend;
- every OpenAPI operation must also be present in the generated frontend runtime;
- planned API operations and wire types must be contract-backed.

That lets a project enforce bidirectional contract completeness instead of only checking that implementation code does not drift outside the contract:

```text
generated frontend runtime  <->  OpenAPI  <->  backend endpoints
```

The reverse checks do not need engine-specific rule code. They are expressed with the same generic `memberOf` primitive used by the forward checks.

## Commands

```bash
npm install
npm test

npm run arch-gate -- check --config ./arch-gate.yml
npm run arch-gate -- plan ./architecture-intent.json --config ./arch-gate.yml
npm run arch-gate -- check --config ./arch-gate.yml --format json
```

## Violation baseline

For brownfield adoption, explicitly capture existing confirmed violations once:

```bash
arch-gate baseline create --config arch-gate.yml --output arch-baseline.json
arch-gate check --config arch-gate.yml --baseline arch-baseline.json
```

Commit the versioned JSON baseline and review changes as policy changes. Baseline creation refuses an existing output file or incomplete evidence. Normal check never changes the file. A matched violation consumes one recorded count and remains visible as accepted; additional occurrences still fail. Unused counts are reported. Remove only resolved entries/counts via:

```bash
arch-gate baseline prune --config arch-gate.yml --output arch-baseline.json
```

Prune never adds new violations and refuses incomplete evidence. Remove unused entries promptly: a violation with the same fingerprint can otherwise reconsume an unused allowance. Protect baseline changes through code review.

Fingerprints bind scope, rule ID, semantic selector and condition, the full emitted fact (including repository-relative source positions where present), logical repository topology and relation evaluation details. They do not depend on diagnostic message wording or JSON object key order. This is intentionally conservative: moves or line changes, topology changes and analyzer fact-schema changes can require a reviewed new baseline. It cannot distinguish violations that the fact model itself represents identically; multiplicity is preserved. Baseline applies only to check, not plan. Evidence gaps are never accepted; a check with only accepted violations and gaps is PARTIAL, not PASS. Invalid baseline files and other execution errors remain configuration/analysis errors.

## Architecture snapshots and diff

Capture two states from their respective checkouts, each with its own current SCIP indexes:

```bash
arch-gate snapshot --config arch-gate.yml --output before.json
# Change checkout and regenerate indexes.
arch-gate snapshot --config arch-gate.yml --output after.json
arch-gate diff --before before.json --after after.json --format json
```

A snapshot contains versioned, deterministic facts, analyzer evidence, raw (pre-baseline) violations, gaps, logical repository configuration, relations and rules. Snapshot capture does not overwrite existing files. Source paths and repository IDs are compared, not checkout roots. Snapshots may contain internal API paths, names and diagnostic messages; store them as project artifacts rather than publishing them.

Diff compares exact multisets, preserving multiplicity and reporting additions/removals, including for module dependencies, HTTP reachability and contract operations. A changed fact is an old value removed and a new value added; no heuristic rename or move matching is performed. Evidence is compared by repository/producer/fact kind, with explicit before/after changes. Missing expected evidence is detected even if no rule currently uses that fact kind.

If either snapshot has incomplete evidence or rule gaps, diff reports PARTIAL (exit 3) and only observed deltas; disappearance of a violation is not proof of resolution. Policy or logical topology changes mark violation comparisons incomparable even if coverage is complete. The CLI reports those changes instead of asserting that violations were fixed. Violation fingerprints preserve multiplicity and ignore diagnostic message wording, but rule definition changes conservatively invalidate comparability.

Snapshot and diff return 0 for a complete capture/comparison (even with violations or observed changes), 3 for partial evidence, 2 for execution or format errors. Use check for enforcement. Snapshot version 1 is not a cross-analyzer-version compatibility guarantee; generate both snapshots using the same arch-gate version and review topology/policy changes. Freshness is only verified where configured.

## Architecture impact analysis

```bash
arch-gate impact --before before.json --after after.json --format json
```

Impact analysis uses changed facts as seeds and traces potential dependents through the observed snapshot graph:

- resolved internal module imports: imported file to importer;
- HTTP reachability: terminal file to source file;
- API boundary type facts: local target file to consumer;
- configured check/both-scope memberOf conditions: matching candidate to selected fact, with the original field equality, selector filters, roles and repository relation/match constraints. These are policy dependencies, not proof of runtime calls. Negated membership is also a policy dependency.

Nodes are repository-qualified files, contract operations and contract schemas. The report lists direct added/removed fact counts, affected repositories, and a shortest witness from a changed node for each reachable dependent. Each witness contains the preceding node and the actual fact or rule match. The before/after graphs are traversed independently, so paths never combine edges that did not coexist. Cycles are safe; one deterministic shortest witness per node is retained, not all possible paths.

This is potential architectural impact, not a Git source diff or prediction of runtime behavior. Multiple operations in one file can conservatively affect the same dependents. Unchanged facts with changed implementation bodies are not detected. Schema field changes are represented by independent contract-schema-shape facts; named schema reference edges propagate their potential impact. External dependencies, unmodeled Java call paths and arbitrary dependency semantics are not inferred. Repository configuration, topology or rule changes are flagged for separate review rather than guessed. Incomplete evidence or unmappable changed facts produce PARTIAL (exit 3); complete analysis of the supported graph returns 0. Check remains the enforcement command.

## Explain rule evaluation

```bash
arch-gate explain --config arch-gate.yml --rule API003 --format json
```

Explain runs the same check evaluator against current sources/indexes and collects a trace only for the selected check/both-scope rule. The full raw gate result and its normal exit status are retained; other rules can still fail, and global freshness gaps are included. Baseline acceptance is deliberately not applied.

The trace contains the rule and selector, count of selected facts, selector evidence and gaps, each selected fact, assertion index and definition, actual field value, pass/fail/partial decision, proof and associated violation fingerprint. Membership proof records scoped candidate counts and actual matching facts, related/matching/missing/unknown repositories for relation quantifiers, and relevant evidence. Repository-role and existence assertions record the observed repository and roles. An absent value is distinguishable from JSON null. A rule selecting zero facts is explicit, rather than inventing a passing condition evaluation.

Proof collection is opt-in and does not change policy semantics or violation fingerprints. One selected rule per invocation bounds output; large rules can still produce substantial traces. This is rule-level evidence, not an automatic code fix or reconstruction of every compiler/SCIP decision. Only check scope is supported by this command.

## Fail-closed configuration and evidence

Configuration loading rejects unknown fields at every supported DSL level, malformed objects/arrays/scalars, invalid rule scope, duplicate rule IDs, reserved repository IDs, invalid fact equality types and non-repository fields used as repository selectors. Empty rule arrays remain valid for analysis-only commands; an enforcing pipeline must explicitly require its intended check rules. Roles and relation types are project-defined, not a built-in vocabulary.

For registered repository facts, source selector coverage requires evidence from every configured repository of the expected producer type matching repository-role constraints. A missing record or evidence from the wrong producer cannot establish completeness. Global intent evidence remains scoped to @intent. Generic membership without a positive match also requires complete evidence from all expected candidates; a proven existential match can still establish membership despite unrelated partial target evidence. Explicit repositoryMatch/repositoryRelation quantifiers retain their existing semantics. Unknown custom in-memory fact kinds retain their evidence-driven behavior.

A known violation remains FAIL even with gaps; applying a baseline never turns incomplete coverage into PASS. Explain includes the same selector gaps. This does not guarantee that analyzers discover all valid facts; unsupported source constructs and contract input semantics remain separate hardening work.

## HTTP operation uncertainty

Recognized HTTP calls retain their facts even when their method or path is unknown. An explicitly supplied dynamic method or options object does not default to GET. Object-literal options are read in reverse assignment order: a later explicit literal can override an earlier spread, while unresolved spreads/computed keys after a method assignment invalidate certainty. GET is assumed for supported fetch/Axios object-literal forms with no explicit method; Axios defaults/interceptors, Request objects, and runtime configuration are not fully modeled. A known transport with an unknown operation is reported with operationKeyKnown=false, so the generated-runtime operation-identification rule can reject it.

Unresolved computed callable access is PARTIAL rather than proof of a non-transport call. Static bracket access on known transports retains the existing provenance rule; otherwise a unique SCIP member identity is required. This is intentionally conservative and is not a general JavaScript alias/value-flow analysis.

## Contract and endpoint evidence hardening

OpenAPI extraction checks the supported 3.0/3.1 document profile: version, info, paths, operation objects/responses, operation IDs and schema containers. Malformed inputs fail with an error; this is not full OpenAPI schema validation. Local JSON Pointer Path Item references are followed, using the consuming path for the operation key. Unresolved, external, cyclic and ambiguous references degrade contract-operation evidence to PARTIAL; no external file or network resolution is attempted. Independent known operations remain available. Identity evidence covers names and operation identities; independent shape evidence is described below.

Java @Path extraction accepts complete simple string literals, including the named value form. Constants, concatenations, escaped literals and other unsupported expressions produce PARTIAL endpoint evidence and omit the affected route rather than guessing it. Directly annotated methods with unknown paths cannot fall back to inherited routes. Recursive source directory read errors are propagated to source discovery evidence. Existing SCIP interface inheritance remains supported. Full annotation identity, Java constant evaluation, nested resource/subresource routing, and arbitrary framework semantics remain outside this bounded implementation.

## Contract shape coverage

The OpenAPI analyzer emits independent facts in addition to the existing identity facts:

| Fact | Meaning |
| --- | --- |
| contract-schema-shape | Named schema and versioned SHA-256 structural fingerprint |
| contract-operation-shape | Operation key and versioned fingerprint of the operation object and Path Item parameters |
| contract-schema-reference | Named schema dependency of a schema or operation in the same contract repository |

The fingerprint algorithm sha256-v1 sorts object keys, preserves array order, and includes OpenAPI version and JSON Schema dialect metadata. It hashes the full extracted structure, including descriptions/examples; this is conservative structural change detection, not semantic equivalence or breaking-change classification. Named schema references are kept as edges rather than transitively expanded into every operation hash. Other supported local named component references (e.g. a response or parameter) contribute their content to the owner's fingerprint and are traversed to discover named schema dependencies. Recursive named schemas are supported without expansion.

Unresolved/external references, nested JSON pointers, resource/dynamic reference semantics, non-JSON or cyclic YAML values and traversal limits yield partial shape/reference evidence. The scanner conservatively recognizes reference keywords in traversed objects; arbitrary example/extension data can therefore trigger partial evidence. No remote fetching occurs. Known identity facts remain independent; check rules based only on operation/schema identities preserve existing semantics and fingerprints. Snapshot/Diff/Impact require the new evidence, so pre-feature snapshots compare as PARTIAL; regenerate both snapshots with the same version. Shape changes propagate along schema reference edges and existing scoped policy matches into frontend/backend dependents. No automatic proof of DTO compatibility between TypeScript, OpenAPI and Java is claimed. Global security/server settings, implicit discriminator mappings, runtime behavior and arbitrary schema equivalence are not modeled by this fingerprint.

## Strict CI integration

Use `arch-gate ci-check --config <trusted-config> --manifest <trusted-manifest> [--baseline <trusted-baseline>]` for an enforcing pipeline. A version-1 JSON manifest contains:

- configSha256: SHA-256 of exact policy bytes.
- baselineSha256: SHA-256 of exact approved baseline bytes, or null when no baseline is allowed.
- repositories: exact logical repository ID → full Git commit SHA map. Logical repositories in a monorepo may share a commit.
- requiredCheckRules: nonempty array of mandatory check/both-scope rule IDs.

The manifest must come from the trusted pipeline, not the change under review. Gate validates policy and baseline hashes, exact repository ID set, required rule IDs, clean tracked worktrees and exact HEAD commits before and after analysis. Configured source/index/output paths must remain inside their logical repository; OpenAPI input must be tracked. Explicit freshness dependencies outside a repository (hoisted modules, Maven artifacts) are permitted with canonical paths; pin their resolution in the trusted build process. Every Java/TypeScript repository requires configured SCIP freshness. Full snapshot evidence is required, not just evidence queried by check rules. Existing baseline allowances never suppress gaps.

The JSON output contains the checked manifest, evaluation result and global coverage issues. Exit 0 = pass, 1 = violation, 2 = invalid inputs/tool error, 3 = incomplete evidence. In enforcing Jenkins/GitHub CI, all nonzero exits block. Advisory mode may publish outcomes without blocking, but must retain the actual exit status.

### Trust and reproducibility boundary

The direct gate CI uses the checked-in npm lockfile, Node 22.16.0 and npm ci. It tests and builds a runtime archive containing compiled code and installed production dependencies, labelled by package version and exact build revision, with SHA256SUMS. Promote only artifacts from a protected reviewed revision; pin archive digest and runtime Node version in deployment. Do not fetch a mutable main branch in enforcing CI. No public package publishing is performed.

In a dedicated isolated workspace, checkout exact approved commits, install dependencies and generate SCIP indexes with trusted pinned indexer/build commands, then run ci-check with the trusted manifest, policy and baseline mounted outside candidate control. Archive JSON evidence with restricted access. Do not let an untrusted PR supply the Jenkinsfile, runner, tool bundle, policy, baseline or expected hashes. Indexing and builds can execute candidate code; isolate them from credentials and protected artifacts. Separate privileges and use a read-only analysis workspace where possible.

These checks are consistency checks, not cryptographic attestation of an untrusted runner. Git HEAD does not bind untracked/generated outputs or dependency caches, and the gate cannot prove declared freshness inputs are exhaustive, detect every concurrent edit, or guarantee absence of symlink tricks in descendants. Build tooling and checkout identity must be trusted by CI. The archive is a Linux CI build artifact, not a universal platform installer. See the lab for the end-to-end profile example.

## Deliberate limits

This is still a PoC.

- TypeScript semantic resolution is intentionally split: SCIP owns module/symbol/explicit-definition identity, while the TypeChecker owns type-system and execution semantics. Missing SCIP identity produces `PARTIAL` rather than a compiler fallback.
- Call reachability follows statically resolved call targets, a bounded set of known standard callback APIs, and exact concrete bindings for interface-typed receivers. Unknown higher-order function execution and unresolved HTTP-capable interface dispatch are reported as partial evidence; arbitrary interprocedural value flow and runtime DI container resolution are intentionally not inferred.
- Java endpoint extraction supports explicitly configured JAX-RS repositories, including SCIP-backed interface metadata inheritance across configured repositories. General Java type resolution beyond endpoint implementation relationships and Spring MVC are not implemented yet.
- Repository relations support direct edges and explicit bounded paths; unrestricted graph reachability and wildcard graph queries are intentionally not implemented.
- Explain exposes check rule decisions and observed evidence, not full analyzer internals.
- The YAML DSL stays intentionally small; semantic complexity belongs in analyzers/facts, not in increasingly programmable YAML.
