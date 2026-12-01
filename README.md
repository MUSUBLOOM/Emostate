# Emostate 1.0.0 — Discovery

**If an AI changes in a way it has never experienced before, can it remember what happened? If it encounters that change again, could it eventually define a new emotion of its own?**

**Emostate’s goal is for emotions to arise from changes inside the AI itself.** Human hormone regulation offers an analogy. After a stressful event has passed, hormone levels can take time to settle. The body’s response to the next event depends in part on the state the previous one left behind.

Emostate borrows this principle in software. It tracks four values across conversations (load, trust, drive and stability). An interaction can shift them, and the shifts can persist and gradually fade. These values have consequences for the next turn. For example, when load is high relative to the character’s own history, fewer recent memory notes are passed to the reply model. [Regulation in code](emostate/lib/hormones.mjs) · [How load affects recall](emostate/lib/emotion.mjs)

<a id="how-an-emotional-response-takes-shape"></a>

## 0.9.16 gave experience somewhere to accumulate

An encounter lands in a character that already has a history. In 0.9.16, the model assesses an event in light of the character’s current state. The core checks the proposed changes and saves them within defined limits. Time matters too. Some effects ease before the next conversation. Others are still there when the next message arrives.

This was the basic mechanism for an emotional response. Qualities such as closeness, trust and strain could move together or pull in different directions. The system could read an emotion from that combination. The state also shaped which memories came to mind and what context the model had when choosing its next words. We wrote the dimensions and the initial emotion vocabulary into the code. The sequence of states each character passed through depended on its encounters. [The 0.9.16 design](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/README.md#core-mechanisms)

<a id="what-one-observation-tells-you"></a>
<a id="from-0916-to-100"></a>
<a id="what-discovery-adds-in-10"></a>

## 1.0 asks what the vocabulary might have missed

What if a character keeps reacting in a particular way, across quite different experiences, and none of the emotion words we gave it quite fits? To investigate that possibility, we need to be able to find the changes again, including the first time they happened.

**Discovery is the main addition in 1.0.** When enabled, it preserves a record of which parts of the character’s state changed together during an eligible interaction. Each record distinguishes the effects of elapsed time from the changes applied when the character assessed the interaction. That makes it possible to compare reactions across occasions before anyone has decided what to call them. [Observation format](emostate/lib/observation-event.mjs)

The public release provides those records. In a separate experiment using synthetic data, a research prototype identified a recurring pattern for further study. Finding a recurrence leaves a harder question open. What would that pattern have to mean to the AI, in light of its own history, for it to become an emotion the AI could define for itself? [Discovery in the 0.9.16 roadmap](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/ROADMAP.md) · [Compare the releases](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0)

## Explore the source

Discovery is off by default. Its local ledger stores numeric changes, timestamps and opaque identifiers. Conversation text stays out of the ledger. [Ledger](emostate/discovery/ledger.mjs) · [Recovery test](tests/discovery-peer.test.mjs)

The release includes a standalone agent and adapters for [Aurabot](emostate/host/aurabot.mjs) and [DSH](emostate/dsh-plugin.mjs). An earlier standalone candidate was withdrawn because selected private memories never reached the reply model. Version 1.0 includes the fix and a [test that inspects the model request](tests/standalone-model-context.test.mjs).

This is a source-only release. Run the public tests with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

The [license](LICENSE) permits reading the source, running the included tests locally and submitting feedback. We welcome questions and findings in [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues).
