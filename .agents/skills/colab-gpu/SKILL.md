---
name: colab-gpu
description: How Voxelwright's asset bench runs open 3D generative models on Google Colab GPUs with Google's own Colab command-line tool, on the compute units of the owner's Google AI Ultra plan (#262). What the plan gives, what Colab's terms allow an agent to do, how the tool signs in and runs a job, what was measured, and what is still unverified. Load before running anything on Colab, changing which model the bench runs there, or moving a job to the owner's own GPU.
---

# Colab GPUs for the asset bench

Read November 28 and 29, 2026 from Google's own pages and the tool's repository; probes run the same days. This
is for the bench that makes assets (#262), never for the game's servers or anything a player reaches.

## What the owner's plan gives

- Google AI Ultra at $199.99 a month includes **2,000 Colab compute units a month**
  (`one.google.com/about/google-ai-plans`, `developers.googleblog.com/colab-is-now-part-of-your-google-ai-plan`,
  September 22, 2026). The balance was 2,556.57 on November 28 (`colab usage`). Whether units expire is not said.
- The account is eligible for H100, G4 (96 GB), A100, L4 (24 GB) and T4 (16 GB) (`colab usage`'s own answer).
  Eligible is not available: that evening a T4 started at once, and L4 and A100 answered `503 Service
  Unavailable` and the tool retried every 40 s without end. Wrap `colab new` and `colab run` in a `timeout`.
- Burn rates are **unverified** (a third party's, March 2026: about 1.7 units an hour for an L4, 7.5 for an A100
  80 GB, 8.7 for a G4). Read `colab usage` before and after a job instead.
- The plan's $100 a month of Google Cloud credit is **not** used: Google's pages disagree on whether it pays for
  GPUs. Antigravity and Jules have no GPU.

## What the terms allow

- The tool is Google's (`github.com/googlecolab/google-colab-cli`, Apache-2.0), "designed to support … headless
  automation, and AI agent integrations". Colab's terms and FAQ apply to it.
- Never, on any runtime (Colab FAQ): file hosting, media serving or other web services; remote proxies or tunnels
  (ngrok, cloudflared); several accounts to get round limits; containers to get round its checks. The community
  notebooks for TRELLIS.2 open a tunnel to a web UI: take their install commands, never their UI.
- Remote control (`colab ssh`, `colab exec`) is allowed only while the compute-unit balance is positive.
- Do not buy units (`colab pay`) or change the plan: spending is the owner's.
- A gated model download (a Hugging Face login or a licence to accept) is the owner's to accept. Never use a
  mirror or a re-upload to get round a gate.

## The tool on the owner's Mac

- Installed in its own environment, outside the repository: `~/.village/engine/colab/venv/bin/colab`
  (`uv pip install google-colab-cli`, version 0.8.0).
- Signed in by the owner with the tool's own sign-in (it prints a link, he approves and pastes back the code Google
  shows; the token is kept in the login Keychain as `google-colab-cli`). `colab logout` removes it. The consent
  covers Colab, his profile and email, Drive files the tool makes, and Google Cloud for that account.
- **Do not use `--auth adc`** and do not touch `gcloud`: the gcloud login on the Mac may be another account, and
  re-scoping its default credentials would replace ones other work uses.
- **`~/.config/colab-cli/colab.log` holds bearer tokens.** Never print it unfiltered
  (`grep -v -i "authorization\|token\|Request Headers"`).

## Running a job

```
colab run --gpu T4 script.py                 # a fresh machine, the script, then the machine released
colab new -s NAME --gpu T4                   # or a named machine kept between steps
colab exec -s NAME -f step.py
colab upload -s NAME local remote ; colab download -s NAME remote local
colab stop -s NAME ; colab sessions          # always, and check that none is left
```

A T4 runtime on November 28: Python 3.13, torch 2.14.1 for CUDA 13.0, 253 GB of disk; `colab run` of a three-line
script took about a minute from the command to the machine released.

Write a model's install as a plain CUDA script with nothing of Colab in it, so that it runs unchanged on the
owner's RTX 4090 (24 GB) when that arrives.

## Measured on November 28 (Hunyuan3D shapes, issue #262)

- **Only the T4 came.** Requests for an A100, H100 or G4 each timed out after 90-120 s with no card, and the L4
  answered 503 with endless retries. Wrap every command that can retry in `timeout`.
- **The standard T4 machine has 12 GB of RAM and 16 GB on the card.** Loading the Hunyuan3D 2.1 checkpoint was killed
  for lack of RAM until it was memory-mapped and the networks built in half precision.
- **A T4 costs about 1.24 units an hour.** Four meshes with their installs took 49 minutes and about one unit.
- **Times:** pip install 14 s; weights at 30-55 MB/s (7.4 GB in 247 s, 4.9 GB in 90 s); loading a pipeline about
  90 s in each process; a shape from one photo 122 s with FlashVDM decoding (275 s without); a shape from four views
  196 s. Peak card memory 5.5-7.8 GB.
- **Pin `transformers<5`** for Hunyuan3D: version 5 renamed DINOv2's weights and the checkpoint will not load.
- **Name the background-removal model.** rembg's default is BRIA RMBG-2.0, which is gated on Hugging Face and which
  rembg fetches from its own re-upload: a way round a gate, so not ours to take. Pass `u2net` (Apache-2.0) or
  another open model by name.
- **A failed `colab upload` can print the runtime's proxy token.** Do not repeat the output; stop that runtime.
- **A builder that waits on a monitor must not end its turn**, or its half-finished state is handed back as the
  result. Brief it to run each long command in the background and wait on it.

## Refresh when

The plan's units or price change, Colab's FAQ on disallowed uses changes, the tool's sign-in or commands change,
or a probe contradicts a line above. Add each model's measured install and generation times here when a bench run
has them.
