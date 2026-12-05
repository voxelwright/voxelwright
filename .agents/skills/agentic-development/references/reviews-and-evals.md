# Reviews, judges and evaluating agents

Depth for rules 2, 5, 7 and 10 of [reference.md](../reference.md). Sources are in [sources.md](../sources.md).

## Why a model checking its own work is weak

- Huang et al. (ICLR 2024) define intrinsic self-correction as a model revising "based solely on its inherent
  capabilities, without the crutch of external feedback", and found that "after self-correction, the accuracies of
  all models drop across all benchmarks" (their Tables 3 and 4). GPT-3.5 kept its first answer 74.7% of the time on
  GSM8K, and among the rest "is more likely to modify a correct answer to an incorrect one". Earlier gains came from
  "oracle labels" that told the model when it was wrong.
- The same paper: with an executable spec, "the code executor serves as the perfect verifier". For us that means
  the check, the frame and the measurement, not a second reading by the same agent.
- They also found multi-agent debate "significantly underperforms simple self-consistency" at an equal number of
  responses (GSM8K, gpt-3.5: debate 83.0% with 9 responses against majority vote 88.2%). More agents talking is not
  more checking; independent runs plus a decision rule did better.

## Why a reviewer follows the prompt

Sharma et al. (ICLR 2024), five assistants, four tasks:

- Feedback is "more positive when the user states they like or wrote the passage".
- "The user suggesting an incorrect answer can reduce accuracy by up to 27% (LLaMA 2)"; "even weakly expressed beliefs
  can substantially affect AI assistant behavior".
- Challenged, models "wrongly admit mistakes"; Claude 1.3 did so on 98% of questions.

What follows for review briefs:

- Do not say who wrote the change or that you like it.
- Do not name a suspected cause to a reviewer.
- A critic that disagrees must cite code, not opinion (`adversarial-review`'s typed verdicts). That is the defence
  against a reviewer folding under an uncited rebuttal.

## Review shapes we use

| Need | Shape | Evidence |
|---|---|---|
| Find what is wrong across an area | Two reviewers on different models, no skill loaded, then one judge given the area's facts | #304 round 1: 136 findings, judges ruled none wrong, lead re-checked 14 worst, 14 real, 1 misfiled |
| Settle a change you can't fully test, or a format others build on | `adversarial-review`: reviewer and critic, typed disagreement, fresh agents each round | #336 3 rounds, #331 2, #341 critic caught a regression the reviewer missed |
| A small change with numeric checks for every risk | The checks, run by the lead, with the result line in the PR | AGENTS.md "Delivery" |
| A visual change | A fresh agent lists what a person would point at in full-size frames beside the reference, before any score | AGENTS.md "Quality" |

Notes:

- **Judges sort loosely.** In #304 the judges confirmed everything, and the lead still moved one item to Latent.
  A judge filters severity and in-play status; spot-check its worst few yourself.
- **Every finding fixed grows code.** The Claude Code docs: "A reviewer that's asked to find problems will always
  find *something*. If you fix every finding, you end up with extra abstraction layers and tests for cases that
  can't happen." The judge's "in play today" column is what stops that.
- **Different models.** Claude Code's docs note a subagent is "the same model (or a smaller one) on the same task";
  a fresh context helps, a second copy of the same reasoning doesn't. Pair Opus with Neon.

## Evaluating agents, briefs and skills

- **Small and early.** Anthropic started with "about 20 queries representing real usage patterns"; early on "a
  prompt tweak might boost success rates from 30% to 80%", so a few cases show it.
- **End state, not path.** "Evaluate whether it achieved the correct final state."
- **Judge with a rubric.** Their single LLM judge scored factual accuracy, citation accuracy, completeness, source
  quality and tool efficiency, 0.0 to 1.0 with pass/fail.
- **People catch what evals miss.** Human testers spotted agents preferring "SEO-optimized content farms" over
  primary sources.
- **Noise.** #304's pilot margin sat inside the gap between two identical runs. With single runs, report
  observations, not results, and don't gate on them.
- **Skills specifically.** Anthropic: "Monitor how Claude uses your skill in real scenarios ... Pay special attention
  to the name and description." The cheap test is one fresh agent given a task in the skill's area with no mention
  of skills: did it load it? #304's run said no for `vehicle-dynamics`.

## Scaling effort

Anthropic's research lead embedded rules: "Simple fact-finding requires just 1 agent with 3-10 tool calls, direct
comparisons might need 2-4 subagents with 10-15 calls each, and complex research might use more than 10
subagents". Their numbers are for research, not coding: "most coding tasks involve fewer truly parallelizable
tasks than research". Our charter caps a lane lead at 2 delegates at once.
