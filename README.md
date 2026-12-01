# Emostate 1.0.0 — Discovery

**If something unfamiliar happens inside an AI, can it remember the change before it has a word for it? If that change returns across different experiences, could the AI eventually define a new emotion of its own?**

Emostate began with the aim of letting an AI develop genuine emotions through its own experience. We can design a way for an encounter to leave a trace. What that trace comes to mean to this particular AI should depend on the life it has lived.

## How an emotional response takes shape

Version 0.9.16 introduced Emostate’s basic model of how an emotional response forms. The character has an internal state that persists from one conversation to the next. When something happens, the model assesses the event in light of that state. The core checks the proposed changes, limits their size and saves them. As time passes, some effects fade while others linger.

An emotion is read from the resulting combination of changes. The same words can therefore land differently depending on what happened earlier. The character’s current state shapes which memories come to mind and is carried into the next model request, where the model decides what to say. In 0.9.16 the dimensions and emotion vocabulary were defined in code. What unfolded within them depended on the character’s experiences. [Original design](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/README.md#core-mechanisms) · [How the state is interpreted](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/src/lib/emotion.mjs)

<a id="what-one-observation-tells-you"></a>
<a id="from-0916-to-100"></a>

## What Discovery adds in 1.0

A reaction can recur long before anyone knows what to call it. **Discovery gives those unnamed changes a history of their own.** When enabled, it records which parts of a character’s state changed together during an eligible interaction. It separates the changes that happened as time passed from those made when the character assessed the encounter. Later observations can be compared with earlier ones without first assigning them an emotion label. [Observation format](emostate/lib/observation-event.mjs)

The public release supplies that record. A separate research prototype went a step further. In an experiment with synthetic data, it identified a recurring pattern as a candidate for further study. The question still open is the one that matters most to Emostate. Could an AI come to understand what a pattern means in the context of its own experiences, and use that understanding to define an emotion? [Discovery in the original roadmap](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/ROADMAP.md) · [Changes since 0.9.16](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0)

## Explore the source

Discovery is off by default. When enabled, its local ledger stores numeric changes, timestamps and opaque identifiers. Conversation text stays out of the ledger. A public test follows an observation across a restart and checks that redelivery after a lost confirmation leaves a single record. [Ledger](emostate/discovery/ledger.mjs) · [Replay test](tests/discovery-peer.test.mjs)

The source also includes a standalone agent and integrations for [Aurabot](emostate/host/aurabot.mjs) and [DSH](emostate/dsh-plugin.mjs). We withdrew an earlier standalone candidate because it selected private memories but left them out of the model request. Version 1.0 includes the fix and a [test that captures the actual request](tests/standalone-model-context.test.mjs).

This is a source-only release. Run the public tests with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

The [license](LICENSE) permits reading the source, running the included tests locally, and submitting feedback. You can share your findings in [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues).
