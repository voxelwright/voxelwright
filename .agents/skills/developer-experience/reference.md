# Developer experience

Design a check around the artifact its consumer actually uses. Exercise a known failure before treating a pass as evidence. When a check is expensive, keep a fast path that still observes the failure.

Report errors with the input, its location, the expected form and a concrete recovery. For a model-facing API, validate at the boundary and generate its description from the same declarations.

[Checks and flakes](references/checks-and-flakes.md) · [Errors and APIs](references/errors-and-apis.md) · [Sources](sources.md)
