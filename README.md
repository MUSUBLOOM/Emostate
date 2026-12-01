# Emostate 1.0.0 — Discovery

If something changes inside an AI in a way it has never seen before, can it keep a record of what happened? If that change keeps showing up in different experiences, could the AI use those experiences to define a new emotion of its own?

**Discovery is the main addition in Emostate 1.0.** The public release takes the first step. It records how a character's state changes across interactions, even when there's no name for the reaction. In a separate experiment with synthetic data, a research prototype picked out a recurring pattern as a candidate for further study. Whether an AI could decide what such a pattern means and define a new emotion from it remains an open question.

## What one observation tells you

Here's a small example using a made-up trust score. The numbers are inputs to a demonstration. A particular phrase has no fixed score.

| Moment | Trust |
| --- | ---: |
| Before accounting for the time that passed | 4 |
| After accounting for that time | 3 |
| After the character assessed the interaction | 5 |

Looking only at the start and end, you'd see a gain of one. Discovery preserves the **drop of one during the pause** and the **rise of two during the interaction**. You can look for that sequence on another day. If the same saved observation gets delivered twice after a restart, it still counts as one occasion. [Observation format](emostate/lib/observation-event.mjs) · [Replay test](tests/discovery-peer.test.mjs)

**Discovery is off by default.** When enabled, the core saves an eligible observation together with the state change from its designated user's interaction. A separate receiver acknowledges it after writing it to a local ledger. The ledger stores numeric changes, timestamps and opaque identifiers. The message text stays out of it. [Host tests](tests/discovery-host.test.mjs) · [Ledger](emostate/discovery/ledger.mjs)

## From 0.9.16 to 1.0.0

[0.9.16](https://github.com/MUSUBLOOM/Emostate/releases/tag/v0.9.16) already had persistent state, time-based decay and state-aware memory recall. Its [roadmap](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/ROADMAP.md) described Discovery as a separate research project. In 1.0 the running core can supply that research with observations of changes it actually committed. [Compare the releases](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0)

The release also includes a standalone agent that works independently of [Aurabot](emostate/host/aurabot.mjs) and [DSH](emostate/dsh-plugin.mjs). We withdrew an earlier standalone candidate because it selected private memories but omitted them from the model request. The fix is covered by a [local HTTP test](tests/standalone-model-context.test.mjs) that captures which memories reach the model in private and group conversations.

## Explore the source

This is a source-only release. To see Discovery handle a committed observation and recover from a lost confirmation, run the two public tests below with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/discovery-host.test.mjs tests/discovery-peer.test.mjs
```

The full suite runs with `node --test tests/*.test.mjs`. The [license](LICENSE) covers reading the code, running the included tests locally, and submitting feedback. You're welcome to share what you find in [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues).
