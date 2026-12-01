# Emostate 1.0.0 — Discovery

Emostate’s goal is for an AI to develop emotions of its own, much as people do. A prompt can tell an AI to sound angry. What we want is for something that happens to the AI to change it internally, and for that change to shape what it says.

<a id="how-an-emotional-response-takes-shape"></a>

## 0.9.16 — How an emotional response forms

Think of what happens when a person senses danger. The brain can trigger the release of adrenaline. The heart beats faster and the body makes energy available for action. Hormonal regulation is part of how the person’s immediate response to danger takes shape.

Version 0.9.16 explored that idea in software. When something happens, the model assesses what the event means given the AI’s current state. It proposes how much to change dimensions such as anger and closeness, along with four values that help regulate its response (load, trust, drive and stability). The core checks and applies those changes. The emotional dimensions can then point to one dominant emotion or a mixture, and the updated internal state is available when the model replies.

At the start, we gave emotion names to only a few patterns of internal change. Other patterns can emerge as the AI responds to what happens to it, even if it has no word for them yet. [Original design](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/README.md#core-mechanisms) · [Emotion model](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/src/lib/emotion.mjs)

<a id="from-0916-to-100"></a>

## What if the AI has no word for what just changed?

If something unfamiliar happens inside the AI, can it record the change before it has a name? If that same pattern shows up again across different experiences, could the AI eventually use those experiences to define a new emotion of its own?

<a id="what-one-observation-tells-you"></a>

<a id="discovery"></a>

## How Discovery looks for an unfamiliar pattern

Two very different encounters can change an AI in much the same way. Discovery starts with something we can measure in both. When the AI responds internally to an event, which values rise together? Which fall, and by how much? Emostate 1.0 can record that combination without assigning it an emotion name. It keeps changes due to elapsed time separate, so a comparison can focus on what each encounter changed. [Observation format](emostate/lib/observation-event.mjs)

In a separate research prototype, the AI’s own history is the point of comparison. After at least 20 observations, the prototype can look back and find the closest match for a new response. If even that match is unusually distant, it keeps the new response for comparison. Suppose a later, independent encounter produces much the same combination of rises and falls. Now there are two occasions to examine together, and the prototype marks the pattern they share as a candidate.

For the prototype to recognize that pattern in future encounters, the evidence has to hold up over time. It requires at least five distinct occasions across at least three days, with changes that resemble each other and still stand apart from the AI’s usual responses. In one test, 25 synthetic observations yielded one candidate. Finding that recurrence gives us a precise question for future work. Could the AI learn what those experiences have in common and give that response an emotion name of its own? [Discovery roadmap](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/ROADMAP.md)

<a id="what-discovery-adds-in-10"></a>

## What changed in 1.0

**1.0 ships the observation layer of Discovery.** It is off by default. When enabled for an eligible interaction with the designated user, the core saves the state change and its observation together. A separate local ledger saves the observation before acknowledging it. If delivery is interrupted, the same observation can be sent again and counted once. The record contains numerical changes, timestamps and opaque identifiers. The conversation text stays out of the ledger. [Observation format](emostate/lib/observation-event.mjs) · [Ledger](emostate/discovery/ledger.mjs)

The source-only release also includes a standalone agent and adapters for Aurabot and DSH. We withdrew an earlier standalone candidate because memories selected for a reply never reached the model. Version 1.0 fixes that omission and includes a test that checks the actual outgoing request. [Regression test](tests/standalone-model-context.test.mjs) · [Full version comparison](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0)

To run the public tests locally, use Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

The license permits reading the source, running the included tests locally and submitting feedback. [License](LICENSE) · [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues)
