---
title: "Agent evaluation benchmarks"
description: "Nanocoder agent evaluation history and reproduction instructions"
---

# Agent evaluation benchmarks

The agent harness measures correctness, model steps, and tokens over repeated coding tasks. Each comparison uses matching model settings, fixtures, and execution environment. Each pass rate divides successful attempts by total attempts. Measured regressions stay in history and are excluded from baseline selection.

<!-- benchmark results start -->

No benchmark results have been published yet.

<!-- benchmark results end -->

The complete results and reproduction metadata are stored in [benchmark history](https://github.com/Nano-Collective/nanocoder/blob/main/benchmarks/agent/history.json).

## Reproduce a run

Check out the recorded commit, build Nanocoder, and start the recorded version of Ollama with the model matching the recorded digest. Set the recorded context length when starting Ollama, then pass the model, digest, version, seed, temperature, and repetition count from the history. The runner verifies the active context length from Ollama and uses it when selecting a baseline. See the [agent evaluation harness](https://github.com/Nano-Collective/nanocoder/tree/main/benchmarks/agent) for the command options.

The vendored tasks measure specific agent behaviors. They do not represent performance across all repositories. Fixed request settings reduce variance, and host and inference differences can still affect results.
