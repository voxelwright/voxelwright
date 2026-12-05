# Baseline skill claim ledger for #695

The inventory covers the Git tree at `04a9952eaf61969ec4b035770af61f057b82b4ce`. Each ledger row selects the original text by path and exact span. This keeps the ledger searchable without copying the full skills into an agent's context.

```sh
python3 audit/skills/read.py --verify
python3 audit/skills/read.py --path code-craft/SKILL.md --line 144
python3 audit/skills/read.py --class enforceable --path developer-experience
```

The reader emits JSON Lines, including the path, original text, class, basis and mapping method. It reads Git blobs directly, including when a later checkout has removed the source. The verification command checks the complete tracked file set, blob identities, line counts, coordinate ranges, monotonic spans, coverage of every non-whitespace character and class totals.

| File | Contents |
| --- | --- |
| `inventory.json` | Baseline SHA, per-file path and blob, physical line count, span counts and class totals |
| `ledger.tsv` | One row per span. Join `file_id` to the inventory and `basis_id` to the basis dictionary. Line and Unicode character columns are one-based and inclusive |
| `basis.tsv` | Evidence locator, proposed observation or judgment rationale |
| `review.jsonl` | Cases inspected more closely, including stale facts, mixed claims, existing partial checks and possible future checks |

## Interpreting the classes

- **Restatement** identifies a rule or implementation description with a corresponding source, policy or guide. The mapping method records how the correspondence was established. Restatement alone does not establish that a skill is redundant for a particular reader.
- **Enforceable** identifies a requirement with observable pass/fail behavior. Read the selected clause and its basis together to obtain the target. Proposed checks need implementation and a failing control before they can replace instructions.
- **Judgment** identifies a choice about design, meaning, scope, evidence quality or applicability. The basis describes who must judge what, or which trade-off matters.
- **Reference** covers measurements, algorithms, external API facts, provenance, historical reports, examples and probe fixtures. A disputed historical observation carries its conflicting baseline evidence.
- **Metadata** covers headings, labels, table schema, navigation and frontmatter. Explicit task-selection clauses in a description receive their own routing classification. Exposure analysis should still count the *entire* startup description.

## Review and uncertainty

The first pass segmented headings, numbered rules, prose sentences and selected independent clauses, with whole records for table entries, code examples and executable fixtures. Numbered rule leads in the discipline skills received individually selected mappings. A second pass sampled the wider corpus, checked disputed facts against source and refined the mixed cases. A single span may still contain a list of related assertions, a quotation with its attribution or a condition with its consequence.

| Mapping method | What it establishes |
| --- | --- |
| `reviewed`, `mixed`, `disputed` | Individually selected mapping, identified compound requirement or observed conflict. A reviewed proposed test is still a proposal |
| `overlap` | Substantial wording shared with the named guide or root instructions |
| `symbol` | A specific quoted identifier occurs in the mapped file. Check its semantics before relying on it |
| `context`, `section` | Mapping inherited from a rule, nearby implementation citation, record type or section purpose |
| `candidate`, `inferred` | Provisional language-based classification. These include implementation descriptions without independent corroboration and references that may carry implicit guidance |
| `routing`, `structural` | Trigger clause, structural element or reference record identified by form |

Exact coverage is mechanically verified. Semantic review was sampled within the time box. No per-claim trial, external source re-verification or run of all proposed checks took place. In particular, the controlled deploy experiment can measure the effect of the exposed bundle on its release task. It cannot rank the individual claims here or establish their value for other work.
