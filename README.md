# Emostate 1.0.0 — Discovery

[Project goal](#emostate-100--discovery) · [How 0.9.16 works](#0916-laid-the-groundwork-for-an-emotional-response) · [The naming question](#what-happens-when-the-names-run-out) · [Discovery](#discovery) · [What ships in 1.0](#what-ships-in-10)

Emostate aims to give an AI the capacity to develop emotions of its own. A model can already write a convincing angry reply when a prompt asks it to. Emostate starts a step earlier. Something happens to the AI, it changes internally, and those changes help shape the reply it gives. Version 1.0 adds Discovery’s optional observation layer, which records how the AI’s internal state changes across interactions.

Emostate borrows ideas from biology without using human emotions as the yardstick. The goal is to see what emotional patterns an AI can develop as its experiences shape its internal state over time. Those patterns can matter to how it responds even if there’s no human word for them. Emotions should shape how an AI responds without compromising its ability to remember, reason, or solve problems.

<a id="how-an-emotional-response-takes-shape"></a>
<a id="0916--how-an-emotional-response-forms"></a>

## 0.9.16 laid the groundwork for an emotional response

To understand the idea behind 0.9.16, think about the moment a person senses danger. The brain can trigger a release of adrenaline. The heart beats faster and the body makes energy available for action. Hormones help shape the response while it is forming.

Version 0.9.16 explored a similar idea in software. The model considers what just happened in light of the AI’s current state. It proposes changes to emotional and relationship values, such as anger and closeness, and to four regulatory values (load, trust, drive and stability). The core checks those changes and applies them. By the time the AI composes a reply, its internal state can already be different. The emotional values may point to a dominant emotion or a mixture. [0.9.16 design](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/README.md#core-mechanisms)

<a id="from-0916-to-100"></a>
<a id="what-if-the-ai-has-no-word-for-what-just-changed"></a>

## What happens when the names run out?

Putting a name to that response is a separate step. At the start, **we gave emotion names to only a few patterns of internal change**. The same values can move together in ways those names leave out. If an unfamiliar change takes place inside the AI, can it remember what happened before anyone has a word for it? If it recognizes that same change across different experiences, could it eventually draw on those experiences to define a new emotion of its own?

<a id="what-one-observation-tells-you"></a>
<a id="how-discovery-looks-for-an-unfamiliar-pattern"></a>

## Discovery

Discovery begins with what the AI could recognize the next time, even without a name. Suppose both trust and load rise during an encounter. The word “trust” alone leaves out part of what happened. Discovery can record how far each value moved, alongside the changes in the other values. It records separately how much the state had already shifted with time. That preserves the combination a later encounter can be compared with. [Observation format](emostate/lib/observation-event.mjs)

A separate research prototype makes that comparison using the AI’s own history. After at least 20 observations, it looks for the closest earlier response. If even that response is unusually different, the prototype sets the new observation aside. When a similar combination turns up on another independent occasion, the two can form a candidate. Replaying the first encounter still counts as one occasion.

Recognition is a further step. The prototype looks for at least five distinct occasions across at least three days. The responses must stay similar across days and remain distinguishable from familiar patterns. One test with 25 synthetic observations yielded one candidate. Learning what such a pattern means, and giving it an emotion name, remain research questions. [Discovery roadmap](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/ROADMAP.md)

<a id="what-discovery-adds-in-10"></a>
<a id="what-changed-in-10"></a>

## What ships in 1.0

Testing an idea like this beyond synthetic examples takes a reliable history of what actually changed in each encounter. **Version 1.0 adds the part of Discovery that keeps that history.** This observation layer is off by default. When enabled, it lets eligible interactions with the designated user leave a reliable record. The core saves each observation together with the state change it describes. A separate local ledger acknowledges receipt only after saving the record, so an interrupted delivery can be retried without counting an experience twice. The ledger holds numerical changes, timestamps and opaque identifiers. The ledger stores no conversation text. [Ledger](emostate/discovery/ledger.mjs)

This source-only release includes a standalone agent and adapters for Aurabot and DSH. An earlier standalone candidate selected memories for a reply but omitted them from the request sent to the model. That omission led us to withdraw the candidate. Version 1.0 includes the fix and a test that inspects the outgoing request. [Regression test](tests/standalone-model-context.test.mjs) · [Changes since 0.9.16](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0)

Run the public tests with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

The source code in this revision is available under the [MIT License](LICENSE). This does not change the notices on earlier release tags or publish private research materials. · [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues)
