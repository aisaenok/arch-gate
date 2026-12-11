# Pilot review (local only)

Record tool revision, PL / contracts / BH commits, Node, Java, Maven, indexer versions and generation commands. Attach local run.json and keep raw evidence in the approved workspace.

| Measure | Value |
| --- | --- |
| TypeScript index generation, elapsed | |
| Java index generation, elapsed | |
| check elapsed / exit | |
| snapshot elapsed / exit | |
| contract-operation count | |
| generated http-call count / unknown operation count | |
| backend-endpoint count | |
| http-reach count | |
| api-boundary-type count | |

| Rule | Confirmed violation | False positive / scope mismatch | Coverage gap | Owner / next action |
| --- | --- | --- | --- | --- |
| API001 | | | | |
| API002 | | | | |
| API003 | | | | |
| API004 | | | | |
| API005 | | | | |
| API006 | | | | |
| API007 | | | | |

For each finding record a local reference to the fact, assertion, observed code and explanation. Check at least one known positive and one intentional negative on a disposable checkout. Separate unsupported source semantics from defects in policy and actual application defects.

## Decision

- [ ] Revisions and toolchain confirmed
- [ ] Relevant generated artifacts present before indexing
- [ ] Known operations and boundaries manually cross-checked
- [ ] Missing/unknown evidence understood
- [ ] Negative control detected
- [ ] False positives reviewed
- [ ] Runtime acceptable
- [ ] Freshness inputs and trusted CI rollout agreed (before blocking)

Decision: continue advisory / revise policy / fix analyzer / proceed to trusted CI. No baseline until findings have been reviewed.
