# Emostate 1.0.0

Emostate keeps a chat character's state across conversations. The core appraises interactions, updates the state, and selects what the model sees on a later turn. Version 1.0.0 is a source-only release for reading the code, running the public tests locally, and giving feedback.

## From 0.9.16 to 1.0.0

[Version 0.9.16](https://github.com/MUSUBLOOM/Emostate/releases/tag/v0.9.16) introduced the core as an Aurabot module. It already kept state between conversations, let that state change over time, and used the character's own load history to decide how many memories to recall. The [original design notes](https://github.com/MUSUBLOOM/Emostate/blob/v0.9.16/README.md#4-state-aware-recall) explain that rule.

In 1.0.0 you can follow the same rule all the way to the model without Aurabot or DSH. The [standalone test](tests/standalone-model-context.test.mjs) sends the same private message with the same current load and varies only the load history. With a historical median above the current load, the model receives two memory notes and two solitary thoughts. With a median below it, only the newest of each reaches the model. A group message carries none of those private entries. The test captures the actual HTTP requests at a local endpoint. [Compare the two releases](https://github.com/MUSUBLOOM/Emostate/compare/v0.9.16...v1.0.0).

**Discovery is an optional state-observation layer, off by default.** In 0.9.16, Discovery was a separate research project. Version 1.0.0 includes the observation receiver. The bot can still appraise messages, update state, and recall memories with Discovery off. When enabled, the core saves an eligible appraisal and its pending observation together. A separate receiver writes the observation to SQLite before acknowledging it. [Core](emostate/index.mjs) · [Context selection](emostate/lib/emotion.mjs) · [Outbox](emostate/lib/observation-outbox.mjs) · [Ledger](emostate/discovery/ledger.mjs)

**Why we withdrew the standalone candidate.** The core assembled private state, but the standalone chat agent omitted it from the actual model request. Changing only the load history could select different memories and thoughts while sending identical requests. Version 1.0.0 includes the fix. The regression test captures requests at a local HTTP model endpoint, checks that only the older note and thought differ, and checks that group messages receive neither. The test uses synthetic inputs. [Standalone agent](standalone/agent.mjs) · [HTTP regression test](tests/standalone-model-context.test.mjs)

The standalone path works independently of Aurabot and DSH. The repository also contains [Aurabot](emostate/host/aurabot.mjs) and [DSH](emostate/dsh-plugin.mjs) integrations. The public tests run from this directory with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

Feedback is welcome in [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues). The [source release permission](LICENSE) covers reading the code, running the tests locally, and submitting feedback.
