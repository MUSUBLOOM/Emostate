# Emostate 1.0.0

Emostate keeps a chat character's state across conversations. The core appraises interactions, updates the state, and selects what the model sees on a later turn. For example, when current load exceeds the character's own historical median, the state description can include one recent memory note and one solitary thought instead of two of each. Version 1.0.0 is a source-only release for reading the code, running the public tests locally, and giving feedback.

**Discovery is an optional state-observation layer, off by default.** The bot can still appraise messages, update state, and recall memories with Discovery off. When enabled, the core saves an eligible appraisal and its pending observation together. A separate receiver writes the observation to SQLite before acknowledging it. [Core](emostate/index.mjs) · [Context selection](emostate/lib/emotion.mjs) · [Outbox](emostate/lib/observation-outbox.mjs) · [Ledger](emostate/discovery/ledger.mjs)

**Why we withdrew the standalone candidate.** The core assembled private state, but the standalone chat agent omitted it from the actual model request. Changing only the load history could select different memories and thoughts while sending identical requests. Version 1.0.0 includes the fix. The regression test captures requests at a local HTTP model endpoint, checks that only the older note and thought differ, and checks that group messages receive neither. The test uses synthetic inputs. [Standalone agent](standalone/agent.mjs) · [HTTP regression test](tests/standalone-model-context.test.mjs)

The standalone path works independently of Aurabot and DSH. The repository also contains [Aurabot](emostate/host/aurabot.mjs) and [DSH](emostate/dsh-plugin.mjs) integrations. The public tests run from this directory with Node.js 22.x (22.13 or later) or 24.x.

```sh
node --test tests/*.test.mjs
```

Feedback is welcome in [GitHub Issues](https://github.com/MUSUBLOOM/Emostate/issues). The [source release permission](LICENSE) covers reading the code, running the tests locally, and submitting feedback.
