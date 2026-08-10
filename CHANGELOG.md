# Changelog

## 0.1.2

- Profiler now initializes only for GMs. Player clients get no HUD, recording hooks, Deep Trace patches, or Console API.
- Fixed Deep Trace `Document.update()` Promise instrumentation so rejected updates remain rejected and still reach `unhandledrejection` when ignored.
- Clarified report privacy metadata: user-authored document names are excluded, while document type names are explicitly declared as included.
- Removed the accidentally tracked `scripts/profiler.mjs.bak` backup and added `*.bak` to `.gitignore`.


## 0.1.1

- Fixed passive Document update tracking by subscribing to concrete `update<Type>` hooks instead of the non-dispatched generic name.
- Deep Trace now clears transient listener/timer/socket registries on exit while preserving final deltas per trace period.
- Hardened `Document.update` tracing so a stranded wrapper cannot break later document writes after profiling stops.
- Fixed asynchronous `Document.update` duration/rejection data so it is actually stored in exported deep events.
- Reduced profiler self-overhead by caching expensive HUD metrics between 5-second snapshots.
- Excluded profiler HUD mutations and its Deep Trace start notification from mutation/source noise.
- Hardened console API registration and made `deepOn()` match the HUD behavior.


## 0.1.0

- Initial profiler release for Foundry VTT 13.351.
- Passive timeline: FPS/frame-time, DOM, hooks, app nodes, heap, renders, document updates, long tasks and runtime errors.
- Opt-in Deep Trace for render/update/hook/listener/timer/socket sources and DOM mutations.
- Lag markers with baseline delta.
- JSON export with environment, active module versions, snapshots, aggregates and deep events.
