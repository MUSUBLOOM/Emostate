# Emostate 1.0.0 — Discovery

**If something unfamiliar happens inside an AI, can it record the change before it has a name? If the same change keeps recurring, could the AI draw on those experiences to define a new emotion of its own?**

Emostate aims to give AI the capacity for genuine emotions of its own. A prompt can tell a model to sound angry before the conversation even begins. We want the encounter itself to change the AI internally, and for its response to grow out of that change.

<a id="how-an-emotional-response-takes-shape"></a>

## 0.9.16 — How an emotional response forms

In humans, hormones help shape a response as it forms. When the brain detects a threat, for example, it can trigger the release of adrenaline. Adrenaline helps mobilize energy and raise the heart rate. Together, the brain’s assessment and the body’s regulatory changes help produce the immediate response to the threat.

Version 0.9.16 explored a similar principle in software. When an event arrives, the model assesses what it means in the character’s current state. That assessment proposes changes in both emotional state and regulation. These include shifts in emotional and relational dimensions such as anger and closeness, and shifts in four regulatory values (load, trust, drive and stability). The core checks and applies those changes. The updated emotional dimensions can yield a dominant emotion or a mixture. The regulatory values are part of the internal state available to the model when it responds. This is the sense in which an emotional response takes shape *inside* the system before there are words for the reply. [Original design](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/README.md#core-mechanisms) · [Appraisal](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/src/lib/appraise.mjs) · [Emotion model](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/src/lib/emotion.mjs)

<a id="what-one-observation-tells-you"></a>
<a id="from-0916-to-100"></a>
<a id="what-discovery-adds-in-10"></a>

## 1.0 — Discovery

In 0.9.16 we defined the state dimensions and gave the system an initial vocabulary for interpreting them. That left a question open. Several dimensions might change together in a way that recurs across different encounters. How would we find that pattern if none of our emotion words captured it?

**Discovery is the main addition in 1.0.** When enabled, it records which quantities changed together during an eligible interaction. It keeps the change due to elapsed time separate from the change applied when the core assessed the interaction. This preserves a history that can be examined even if no one knew what to look for at the time. Discovery is off by default. Its local ledger stores numeric changes, timestamps and opaque identifiers, and leaves out the words exchanged. [Observation format](emostate/lib/observation-event.mjs) · [Ledger](emostate/discovery/ledger.mjs)

The public release provides this observation layer. A separate research prototype has already picked out a recurring pattern in synthetic data as a candidate for further study. A recurrence gives us something to investigate. Whether the AI could learn what that pattern means in its own history and define an emotion from it remains the research question. [Discovery roadmap](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/ROADMAP.md) · [Version comparison](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0)

## Explore the source

This source-only release includes a standalone agent and adapters for [Aurabot](emostate/host/aurabot.mjs) and [DSH](emostate/dsh-plugin.mjs). We withdrew an earlier standalone candidate because it selected private memories but omitted them from the model request. Version 1.0 includes the fix and a [test that captures the request](tests/standalone-model-context.test.mjs).

Run the public tests with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

The [license](LICENSE) permits reading the source, running the included tests locally and submitting feedback. We welcome questions and findings in [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues).
