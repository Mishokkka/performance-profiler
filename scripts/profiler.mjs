const MODULE_ID = "foundry-performance-profiler";
const MODULE_VERSION = "0.1.2";
const SNAPSHOT_INTERVAL_MS = 5000;
const MAX_DEEP_EVENTS = 12000;
const MAX_ERROR_EVENTS = 250;

const native = {
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  setInterval: window.setInterval.bind(window),
  clearInterval: window.clearInterval.bind(window),
  setTimeout: window.setTimeout.bind(window),
  clearTimeout: window.clearTimeout.bind(window),
  addEventListener: EventTarget.prototype.addEventListener,
  removeEventListener: EventTarget.prototype.removeEventListener,
  MutationObserver: window.MutationObserver,
  PerformanceObserver: window.PerformanceObserver
};

const now = () => performance.now();
const wallClock = () => new Date().toISOString();

function safeNumber(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "0:00";
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function truncate(value, length = 180) {
  const text = String(value ?? "");
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

function changedFields(data) {
  if (!data || typeof data !== "object") return [];
  return Object.keys(data).slice(0, 80);
}

function hookStats() {
  try {
    const events = Hooks.events ?? {};
    let handlers = 0;
    let types = 0;
    for (const value of Object.values(events)) {
      if (!Array.isArray(value)) continue;
      types += 1;
      handlers += value.length;
    }
    return { handlers, types };
  } catch (_err) {
    return { handlers: null, types: null };
  }
}

function appNodeCount() {
  try {
    const nodes = document.querySelectorAll(".application, [data-appid]");
    const unique = new Set();
    for (const node of nodes) {
      if (!(node instanceof HTMLElement)) continue;
      if (!node.isConnected) continue;
      unique.add(node);
    }
    return unique.size;
  } catch (_err) {
    return null;
  }
}

function heapStats() {
  const memory = performance.memory;
  if (!memory) return null;
  return {
    used: safeNumber(memory.usedJSHeapSize, null),
    total: safeNumber(memory.totalJSHeapSize, null),
    limit: safeNumber(memory.jsHeapSizeLimit, null)
  };
}

function plainObjectFromMap(map, limit = 100) {
  return Object.fromEntries(
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
  );
}

function stackTrace() {
  const stack = new Error().stack;
  if (!stack) return [];
  return stack
    .split("\n")
    .slice(2, 12)
    .map((line) => line.trim());
}

function sourceFromStack(stack) {
  const lines = Array.isArray(stack) ? stack : [];
  for (const line of lines) {
    if (line.includes(`/modules/${MODULE_ID}/`)) continue;
    const moduleMatch = line.match(/\/modules\/([^/]+)\/([^\s)]+?)(?::\d+:\d+)?(?:\)|$)/);
    if (moduleMatch) return `module:${moduleMatch[1]}:${moduleMatch[2]}`;
    const systemMatch = line.match(/\/systems\/([^/]+)\/([^\s)]+?)(?::\d+:\d+)?(?:\)|$)/);
    if (systemMatch) return `system:${systemMatch[1]}:${systemMatch[2]}`;
  }
  for (const line of lines) {
    if (/foundry|client\.mjs|foundry\.mjs/i.test(line)) return "foundry-core";
  }
  return "unknown";
}

class FoundryPerformanceProfiler {
  constructor() {
    this.recording = false;
    this.deep = false;
    this.collapsed = true;
    this.session = null;
    this.hud = null;
    this.rafId = null;
    this.snapshotTimer = null;
    this.longTaskObserver = null;
    this.mutationObserver = null;
    this.deepRestore = [];
    this.listenerRegistry = new WeakMap();
    this.listenerActiveCount = 0;
    this.intervalRegistry = new Map();
    this.timeoutRegistry = new Map();
    this.socketListenerRegistry = new Map();
    this.lastSnapshot = null;
    this.frameDeltas = [];
    this.lastFrameTime = null;
    this.lastHudUpdate = 0;
    this.passiveHookIds = [];
    this.boundWindowError = this.onWindowError.bind(this);
    this.boundUnhandledRejection = this.onUnhandledRejection.bind(this);
  }

  init() {
    this.createHud();
    this.updateHud();
    console.info(`[${MODULE_ID}] Ready. Passive recording is opt-in; Deep Trace monkey-patching is disabled until requested.`);
  }

  createHud() {
    if (document.getElementById("fpp-hud")) return;
    const hud = document.createElement("aside");
    hud.id = "fpp-hud";
    hud.className = "fpp-hud collapsed";
    hud.innerHTML = `
      <div class="fpp-head">
        <button type="button" class="fpp-title" data-action="toggle" title="Развернуть/свернуть профайлер">PERF</button>
        <span class="fpp-head-fps" data-role="head-fps">--</span>
        <span class="fpp-status" data-role="status">IDLE</span>
      </div>
      <div class="fpp-body">
        <div class="fpp-metrics">
          <span>FPS</span><strong data-role="fps">--</strong>
          <span>FRAME p95</span><strong data-role="frame">--</strong>
          <span>DOM</span><strong data-role="dom">--</strong>
          <span>HOOKS</span><strong data-role="hooks">--</strong>
          <span>APPS</span><strong data-role="apps">--</strong>
          <span>HEAP</span><strong data-role="heap">n/a</strong>
          <span>RENDER/s</span><strong data-role="renders">0</strong>
          <span>UPDATE/s</span><strong data-role="updates">0</strong>
          <span>LONG</span><strong data-role="longframes">0</strong>
          <span>DEEP Δ</span><strong data-role="deepdelta">-</strong>
        </div>
        <div class="fpp-diff" data-role="diff">Запись не запущена.</div>
        <div class="fpp-actions">
          <button type="button" data-action="record">REC</button>
          <button type="button" data-action="deep">DEEP</button>
          <button type="button" data-action="snapshot">SNAP</button>
          <button type="button" data-action="lag">LAG NOW</button>
          <button type="button" data-action="export">EXPORT</button>
          <button type="button" data-action="stop">STOP</button>
          <button type="button" data-action="reset">RESET</button>
        </div>
      </div>`;

    hud.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      if (action === "toggle") this.toggleHud();
      else if (action === "record") this.startRecording();
      else if (action === "deep") this.toggleDeepTrace();
      else if (action === "snapshot") this.manualSnapshot();
      else if (action === "lag") this.markLag();
      else if (action === "export") this.exportReport();
      else if (action === "stop") this.stopRecording();
      else if (action === "reset") this.resetSession();
    });

    document.body.appendChild(hud);
    this.hud = hud;
  }

  toggleHud() {
    this.collapsed = !this.collapsed;
    this.hud?.classList.toggle("collapsed", this.collapsed);
  }

  makeSession() {
    return {
      schemaVersion: 2,
      module: { id: MODULE_ID, version: MODULE_VERSION },
      startedAt: wallClock(),
      startedPerfMs: now(),
      stoppedAt: null,
      deepPeriods: [],
      deepStartedPerfMs: null,
      baseline: null,
      snapshots: [],
      lagMarkers: [],
      manualSnapshots: [],
      deepEvents: [],
      droppedDeepEvents: 0,
      errors: [],
      counters: {
        renders: 0,
        documentUpdates: 0,
        longFrames: 0,
        longTasks: 0,
        hookCallsDeep: 0,
        hookRegistrationsDeep: 0,
        hookRemovalsDeep: 0,
        eventListenerAddsDeep: 0,
        eventListenerRemovalsDeep: 0,
        intervalAddsDeep: 0,
        intervalClearsDeep: 0,
        timeoutAddsDeep: 0,
        timeoutClearsDeep: 0,
        socketEmitsDeep: 0,
        socketListenerAddsDeep: 0,
        socketListenerRemovalsDeep: 0,
        mutationAddedNodesDeep: 0,
        mutationRemovedNodesDeep: 0,
        mutationAttributeChangesDeep: 0,
        runtimeErrors: 0
      },
      aggregate: {
        renderClasses: new Map(),
        updateDocumentTypes: new Map(),
        updateFields: new Map(),
        hookCalls: new Map(),
        hookRegistrations: new Map(),
        eventTypes: new Map(),
        deepSources: new Map(),
        socketEvents: new Map()
      },
      lastRate: {
        t: now(),
        renders: 0,
        documentUpdates: 0,
        renderPerSecond: 0,
        updatePerSecond: 0
      }
    };
  }

  startRecording() {
    if (this.recording) return;
    this.session = this.makeSession();
    this.recording = true;
    this.deep = false;
    this.frameDeltas = [];
    this.lastFrameTime = null;

    this.installPassiveHooks();
    native.addEventListener.call(window, "error", this.boundWindowError);
    native.addEventListener.call(window, "unhandledrejection", this.boundUnhandledRejection);
    this.startLongTaskObserver();
    this.startFrameLoop();
    this.snapshotTimer = native.setInterval(() => this.takeSnapshot("interval"), SNAPSHOT_INTERVAL_MS);

    this.session.baseline = this.takeSnapshot("baseline", { store: false });
    this.session.snapshots.push(this.session.baseline);
    this.notify("info", "Performance Profiler: пассивная запись начата.");
    this.updateHud(true);
  }

  stopRecording() {
    if (!this.recording) return;
    if (this.deep) this.disableDeepTrace();
    this.takeSnapshot("stop");

    if (this.rafId !== null) native.cancelAnimationFrame(this.rafId);
    if (this.snapshotTimer !== null) native.clearInterval(this.snapshotTimer);
    this.rafId = null;
    this.snapshotTimer = null;
    this.stopLongTaskObserver();
    this.removePassiveHooks();
    native.removeEventListener.call(window, "error", this.boundWindowError);
    native.removeEventListener.call(window, "unhandledrejection", this.boundUnhandledRejection);

    this.recording = false;
    this.session.stoppedAt = wallClock();
    this.notify("info", "Performance Profiler: запись остановлена. Отчёт можно экспортировать.");
    this.updateHud(true);
  }

  resetSession() {
    if (this.recording) {
      this.notify("warn", "Сначала остановите запись.");
      return;
    }
    this.session = null;
    this.lastSnapshot = null;
    this.frameDeltas = [];
    this.updateHud(true);
  }

  installPassiveHooks() {
    const registrations = [];
    const renderV1 = Hooks.on("renderApplicationV1", (app) => this.onPassiveRender(app, "ApplicationV1"));
    const renderV2 = Hooks.on("renderApplicationV2", (app) => this.onPassiveRender(app, "ApplicationV2"));
    registrations.push(["renderApplicationV1", renderV1], ["renderApplicationV2", renderV2]);

    const documentTypes = globalThis.CONST?.ALL_DOCUMENT_TYPES ?? [];
    for (const documentName of new Set(documentTypes)) {
      if (typeof documentName !== "string" || !documentName) continue;
      const hook = `update${documentName}`;
      const id = Hooks.on(hook, (document, change) => this.onPassiveUpdate(document, change));
      registrations.push([hook, id]);
    }

    this.passiveHookIds = registrations;
  }

  removePassiveHooks() {
    for (const [hook, id] of this.passiveHookIds) {
      try { Hooks.off(hook, id); } catch (_err) { /* noop */ }
    }
    this.passiveHookIds = [];
  }

  onPassiveRender(app, family) {
    if (!this.recording || !this.session) return;
    this.session.counters.renders += 1;
    const name = app?.constructor?.name || family;
    this.bump(this.session.aggregate.renderClasses, name);
  }

  onPassiveUpdate(document, change) {
    if (!this.recording || !this.session) return;
    this.session.counters.documentUpdates += 1;
    const type = document?.documentName || document?.constructor?.name || "Document";
    this.bump(this.session.aggregate.updateDocumentTypes, type);
    for (const field of changedFields(change)) this.bump(this.session.aggregate.updateFields, `${type}.${field}`);
  }

  startFrameLoop() {
    const loop = (timestamp) => {
      if (!this.recording) return;
      if (this.lastFrameTime !== null) {
        const delta = timestamp - this.lastFrameTime;
        if (delta > 0 && delta < 5000) {
          this.frameDeltas.push(delta);
          if (this.frameDeltas.length > 240) this.frameDeltas.shift();
          if (delta >= 50 && this.session) this.session.counters.longFrames += 1;
        }
      }
      this.lastFrameTime = timestamp;
      if (timestamp - this.lastHudUpdate >= 500) {
        this.lastHudUpdate = timestamp;
        this.updateHud();
      }
      this.rafId = native.requestAnimationFrame(loop);
    };
    this.rafId = native.requestAnimationFrame(loop);
  }

  startLongTaskObserver() {
    if (!native.PerformanceObserver) return;
    try {
      const supported = native.PerformanceObserver.supportedEntryTypes || [];
      if (!supported.includes("longtask")) return;
      this.longTaskObserver = new native.PerformanceObserver((list) => {
        if (!this.recording || !this.session) return;
        for (const entry of list.getEntries()) {
          this.session.counters.longTasks += 1;
          this.pushDeepEvent({
            kind: "longtask",
            label: "main-thread-long-task",
            durationMs: Math.round(entry.duration * 100) / 100,
            stack: [],
            source: "browser"
          }, false);
        }
      });
      this.longTaskObserver.observe({ entryTypes: ["longtask"] });
    } catch (_err) {
      this.longTaskObserver = null;
    }
  }

  stopLongTaskObserver() {
    try { this.longTaskObserver?.disconnect(); } catch (_err) { /* noop */ }
    this.longTaskObserver = null;
  }

  currentFrameStats() {
    if (!this.frameDeltas.length) return { fps: null, meanMs: null, p95Ms: null, p99Ms: null };
    const mean = this.frameDeltas.reduce((sum, value) => sum + value, 0) / this.frameDeltas.length;
    return {
      fps: mean > 0 ? Math.min(240, 1000 / mean) : null,
      meanMs: mean,
      p95Ms: percentile(this.frameDeltas, 95),
      p99Ms: percentile(this.frameDeltas, 99)
    };
  }

  deepDeltas() {
    if (!this.deep || !this.session) {
      return {
        eventListenersApproxActive: 0,
        intervalsActive: 0,
        timeoutsActive: 0,
        socketListenersApproxActive: 0
      };
    }
    return {
      eventListenersApproxActive: this.countDeepListeners(),
      intervalsActive: this.intervalRegistry.size,
      timeoutsActive: this.timeoutRegistry.size,
      socketListenersApproxActive: this.countSocketListeners()
    };
  }

  takeSnapshot(reason = "interval", { store = true } = {}) {
    if (!this.session) return null;
    const t = now();
    const frame = this.currentFrameStats();
    const hooks = hookStats();
    const counters = this.session.counters;
    const elapsedSinceRate = Math.max(0.001, (t - this.session.lastRate.t) / 1000);
    const renderRate = (counters.renders - this.session.lastRate.renders) / elapsedSinceRate;
    const updateRate = (counters.documentUpdates - this.session.lastRate.documentUpdates) / elapsedSinceRate;

    this.session.lastRate = {
      t,
      renders: counters.renders,
      documentUpdates: counters.documentUpdates,
      renderPerSecond: renderRate,
      updatePerSecond: updateRate
    };

    const snapshot = {
      reason,
      at: wallClock(),
      elapsedMs: Math.round(t - this.session.startedPerfMs),
      deep: this.deep,
      fps: frame.fps === null ? null : Math.round(frame.fps * 10) / 10,
      frameMeanMs: frame.meanMs === null ? null : Math.round(frame.meanMs * 100) / 100,
      frameP95Ms: frame.p95Ms === null ? null : Math.round(frame.p95Ms * 100) / 100,
      frameP99Ms: frame.p99Ms === null ? null : Math.round(frame.p99Ms * 100) / 100,
      domNodes: document.getElementsByTagName("*").length,
      hookHandlers: hooks.handlers,
      hookTypes: hooks.types,
      applicationNodes: appNodeCount(),
      heap: heapStats(),
      rates: {
        rendersPerSecond: Math.round(renderRate * 100) / 100,
        updatesPerSecond: Math.round(updateRate * 100) / 100
      },
      counters: { ...counters },
      deepDeltas: this.deepDeltas()
    };

    if (store) this.session.snapshots.push(snapshot);
    this.lastSnapshot = snapshot;
    this.updateHud(true, snapshot);
    return snapshot;
  }

  manualSnapshot() {
    if (!this.recording || !this.session) {
      this.notify("warn", "Сначала запустите REC.");
      return;
    }
    const snapshot = this.takeSnapshot("manual");
    this.session.manualSnapshots.push(snapshot.elapsedMs);
    this.notify("info", `Snapshot сохранён: ${formatDuration(snapshot.elapsedMs)}.`);
  }

  markLag() {
    if (!this.recording || !this.session) {
      this.notify("warn", "Сначала запустите REC.");
      return;
    }
    const snapshot = this.takeSnapshot("lag-marker");
    const baseline = this.session.baseline;
    const diff = this.diffSnapshots(baseline, snapshot);
    const marker = {
      at: snapshot.at,
      elapsedMs: snapshot.elapsedMs,
      snapshotIndex: this.session.snapshots.length - 1,
      diff
    };
    this.session.lagMarkers.push(marker);
    this.renderDiff(diff);
    this.notify("warn", `Маркер лагов сохранён на ${formatDuration(snapshot.elapsedMs)}.`);
  }

  diffSnapshots(base, current) {
    const mb = (bytes) => bytes === null || bytes === undefined ? null : bytes / (1024 * 1024);
    return {
      domNodes: this.delta(base?.domNodes, current?.domNodes),
      hookHandlers: this.delta(base?.hookHandlers, current?.hookHandlers),
      hookTypes: this.delta(base?.hookTypes, current?.hookTypes),
      applicationNodes: this.delta(base?.applicationNodes, current?.applicationNodes),
      heapUsedMB: base?.heap?.used && current?.heap?.used
        ? Math.round((mb(current.heap.used) - mb(base.heap.used)) * 10) / 10
        : null,
      fps: this.delta(base?.fps, current?.fps, 1),
      frameP95Ms: this.delta(base?.frameP95Ms, current?.frameP95Ms, 2),
      rendersPerSecond: current?.rates?.rendersPerSecond ?? null,
      updatesPerSecond: current?.rates?.updatesPerSecond ?? null,
      eventListenersApproxActive: current?.deepDeltas?.eventListenersApproxActive ?? 0,
      intervalsActive: current?.deepDeltas?.intervalsActive ?? 0,
      timeoutsActive: current?.deepDeltas?.timeoutsActive ?? 0,
      socketListenersApproxActive: current?.deepDeltas?.socketListenersApproxActive ?? 0
    };
  }

  delta(a, b, digits = 0) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const factor = 10 ** digits;
    return Math.round((b - a) * factor) / factor;
  }

  renderDiff(diff) {
    const target = this.hud?.querySelector('[data-role="diff"]');
    if (!target) return;
    const signed = (value, suffix = "") => {
      if (value === null || value === undefined) return "n/a";
      const prefix = value > 0 ? "+" : "";
      return `${prefix}${value}${suffix}`;
    };
    target.textContent = `Δ DOM ${signed(diff.domNodes)} | Hooks ${signed(diff.hookHandlers)} | Heap ${signed(diff.heapUsedMB, " MB")} | FPS ${signed(diff.fps)} | R ${diff.rendersPerSecond ?? "n/a"}/s | U ${diff.updatesPerSecond ?? "n/a"}/s`;
  }

  toggleDeepTrace() {
    if (!this.recording) this.startRecording();
    if (!this.recording) return;
    if (this.deep) this.disableDeepTrace();
    else this.enableDeepTrace();
  }

  enableDeepTrace() {
    if (this.deep || !this.recording || !this.session) return;
    this.deep = true;
    this.session.deepStartedPerfMs = now();
    this.deepRestore = [];
    this.listenerRegistry = new WeakMap();
    this.listenerActiveCount = 0;
    this.intervalRegistry = new Map();
    this.timeoutRegistry = new Map();
    this.socketListenerRegistry = new Map();

    this.notify("warn", "Deep Trace включён. Используйте его короткими отрезками во время уже появившихся лагов.");

    this.patchFoundryRenders();
    this.patchDocumentUpdates();
    this.patchHooks();
    this.patchEventListeners();
    this.patchTimers();
    this.patchSocket();
    this.startMutationObserver();
    this.updateHud(true);
  }

  disableDeepTrace() {
    if (!this.deep) return;
    const ended = now();
    const finalDeltas = this.deepDeltas();
    if (this.session) {
      const started = this.session.deepStartedPerfMs ?? ended;
      this.session.deepPeriods.push({
        startedElapsedMs: Math.round(started - this.session.startedPerfMs),
        endedElapsedMs: Math.round(ended - this.session.startedPerfMs),
        finalDeltas
      });
      this.session.deepStartedPerfMs = null;
    }

    this.stopMutationObserver();
    for (let i = this.deepRestore.length - 1; i >= 0; i--) {
      try { this.deepRestore[i](); } catch (err) { console.warn(`[${MODULE_ID}] Failed to restore patch`, err); }
    }
    this.deepRestore = [];
    this.deep = false;
    this.listenerRegistry = new WeakMap();
    this.listenerActiveCount = 0;
    this.intervalRegistry.clear();
    this.timeoutRegistry.clear();
    this.socketListenerRegistry.clear();
    this.notify("info", "Deep Trace выключён; пассивная запись продолжается.");
    this.updateHud(true);
  }

  patchMethod(target, key, factory, label) {
    if (!target) return;
    const original = target[key];
    if (typeof original !== "function") return;
    try {
      const wrapped = factory(original);
      target[key] = wrapped;
      this.deepRestore.push(() => {
        if (target[key] === wrapped) target[key] = original;
      });
    } catch (err) {
      this.recordRuntimeError(`patch:${label}`, err);
    }
  }

  patchFoundryRenders() {
    const v2Proto = foundry?.applications?.api?.ApplicationV2?.prototype;
    const v1Proto = foundry?.appv1?.api?.Application?.prototype;

    this.patchMethod(v2Proto, "render", (original) => {
      const profiler = this;
      return function (...args) {
        profiler.recordDeepCall("render", this?.constructor?.name || "ApplicationV2.render", {
          appId: this?.id ?? this?.appId ?? null
        });
        return original.apply(this, args);
      };
    }, "ApplicationV2.render");

    this.patchMethod(v1Proto, "render", (original) => {
      const profiler = this;
      return function (...args) {
        profiler.recordDeepCall("render", this?.constructor?.name || "ApplicationV1.render", {
          appId: this?.id ?? this?.appId ?? null
        });
        return original.apply(this, args);
      };
    }, "ApplicationV1.render");
  }

  patchDocumentUpdates() {
    const proto = foundry?.abstract?.Document?.prototype;
    this.patchMethod(proto, "update", (original) => {
      const profiler = this;
      return function (data = {}, operation = {}) {
        if (!profiler.deep || !profiler.session) return original.call(this, data, operation);
        const started = now();
        const stack = stackTrace();
        const source = sourceFromStack(stack);
        const label = this?.documentName || this?.constructor?.name || "Document";
        const event = {
          kind: "document.update",
          label,
          documentName: this?.documentName ?? null,
          uuid: this?.uuid ?? null,
          fields: changedFields(data),
          source,
          stack
        };
        profiler.bump(profiler.session.aggregate.deepSources, source);
        const storedEvent = profiler.pushDeepEvent(event);
        try {
          const result = original.call(this, data, operation);
          if (result && typeof result.then === "function") {
            return result.then(
              (value) => {
                if (storedEvent) storedEvent.durationMs = Math.round((now() - started) * 100) / 100;
                return value;
              },
              (err) => {
                if (storedEvent) {
                  storedEvent.durationMs = Math.round((now() - started) * 100) / 100;
                  storedEvent.rejected = truncate(err?.message || err);
                }
                throw err;
              }
            );
          }
          if (storedEvent) storedEvent.durationMs = Math.round((now() - started) * 100) / 100;
          return result;
        } catch (err) {
          if (storedEvent) {
            storedEvent.durationMs = Math.round((now() - started) * 100) / 100;
            storedEvent.rejected = truncate(err?.message || err);
          }
          throw err;
        }
      };
    }, "Document.update");
  }

  patchHooks() {
    this.patchMethod(Hooks, "on", (original) => {
      const profiler = this;
      return function (hook, fn, options = {}) {
        if (profiler.deep && profiler.session) {
          profiler.session.counters.hookRegistrationsDeep += 1;
          profiler.bump(profiler.session.aggregate.hookRegistrations, hook);
          profiler.recordDeepCall("hook.on", hook, { once: Boolean(options?.once) });
        }
        return original.call(this, hook, fn, options);
      };
    }, "Hooks.on");

    this.patchMethod(Hooks, "off", (original) => {
      const profiler = this;
      return function (hook, fn) {
        if (profiler.deep && profiler.session) {
          profiler.session.counters.hookRemovalsDeep += 1;
          profiler.recordDeepCall("hook.off", hook, {});
        }
        return original.call(this, hook, fn);
      };
    }, "Hooks.off");

    for (const method of ["call", "callAll"]) {
      this.patchMethod(Hooks, method, (original) => {
        const profiler = this;
        return function (hook, ...args) {
          const started = now();
          if (profiler.deep && profiler.session) {
            profiler.session.counters.hookCallsDeep += 1;
            profiler.bump(profiler.session.aggregate.hookCalls, hook);
          }
          const result = original.call(this, hook, ...args);
          const duration = now() - started;
          if (profiler.deep && profiler.session && duration >= 2) {
            profiler.recordDeepCall(`hook.${method}`, hook, {
              durationMs: Math.round(duration * 100) / 100
            });
          }
          return result;
        };
      }, `Hooks.${method}`);
    }
  }

  patchEventListeners() {
    const profiler = this;
    const proto = EventTarget.prototype;
    const originalAdd = proto.addEventListener;
    const originalRemove = proto.removeEventListener;

    function wrappedAdd(type, listener, options) {
      if (profiler.deep && profiler.session && listener) {
        profiler.session.counters.eventListenerAddsDeep += 1;
        profiler.bump(profiler.session.aggregate.eventTypes, String(type));
        profiler.registerListener(this, type, listener, options);
        profiler.recordDeepCall("event.add", String(type), {
          target: profiler.describeTarget(this)
        });
      }
      return originalAdd.call(this, type, listener, options);
    }

    function wrappedRemove(type, listener, options) {
      if (profiler.deep && profiler.session && listener) {
        profiler.session.counters.eventListenerRemovalsDeep += 1;
        profiler.unregisterListener(this, type, listener, options);
      }
      return originalRemove.call(this, type, listener, options);
    }

    try {
      proto.addEventListener = wrappedAdd;
      proto.removeEventListener = wrappedRemove;
      this.deepRestore.push(() => {
        if (proto.addEventListener === wrappedAdd) proto.addEventListener = originalAdd;
        if (proto.removeEventListener === wrappedRemove) proto.removeEventListener = originalRemove;
      });
    } catch (err) {
      this.recordRuntimeError("patch:EventTarget", err);
    }
  }

  listenerKey(type, options) {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    return `${String(type)}|${capture ? 1 : 0}`;
  }

  registerListener(target, type, listener, options) {
    let byType = this.listenerRegistry.get(target);
    if (!byType) {
      byType = new Map();
      this.listenerRegistry.set(target, byType);
    }
    const key = this.listenerKey(type, options);
    let listeners = byType.get(key);
    if (!listeners) {
      listeners = new Set();
      byType.set(key, listeners);
    }
    if (listeners.has(listener)) return false;
    listeners.add(listener);
    this.listenerActiveCount += 1;
    return true;
  }

  unregisterListener(target, type, listener, options) {
    const byType = this.listenerRegistry.get(target);
    if (!byType) return false;
    const key = this.listenerKey(type, options);
    const listeners = byType.get(key);
    if (!listeners?.delete(listener)) return false;
    this.listenerActiveCount = Math.max(0, this.listenerActiveCount - 1);
    if (!listeners.size) byType.delete(key);
    return true;
  }

  countDeepListeners() {
    return this.deep && this.session ? this.listenerActiveCount : 0;
  }

  patchTimers() {
    const profiler = this;
    const originalSetInterval = window.setInterval;
    const originalClearInterval = window.clearInterval;
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;

    function wrappedSetInterval(handler, delay = 0, ...args) {
      if (!profiler.deep || !profiler.session) return originalSetInterval(handler, delay, ...args);
      const stack = stackTrace();
      const handle = originalSetInterval(handler, delay, ...args);
      if (profiler.deep && profiler.session) {
        profiler.intervalRegistry.set(handle, { delay: safeNumber(Number(delay)), source: sourceFromStack(stack) });
        profiler.session.counters.intervalAddsDeep += 1;
        profiler.pushDeepEvent({
          kind: "timer.interval.add",
          label: `${safeNumber(Number(delay))}ms`,
          source: sourceFromStack(stack),
          stack
        });
      }
      return handle;
    }

    function wrappedClearInterval(handle) {
      if (profiler.deep && profiler.session && profiler.intervalRegistry.has(handle)) {
        profiler.intervalRegistry.delete(handle);
        profiler.session.counters.intervalClearsDeep += 1;
      }
      return originalClearInterval(handle);
    }

    function wrappedSetTimeout(handler, delay = 0, ...args) {
      if (!profiler.deep || !profiler.session) return originalSetTimeout(handler, delay, ...args);
      const stack = stackTrace();
      let handle;
      let wrapped = handler;
      if (typeof handler === "function") {
        wrapped = function (...callbackArgs) {
          profiler.timeoutRegistry.delete(handle);
          return handler.apply(this, callbackArgs);
        };
      }
      handle = originalSetTimeout(wrapped, delay, ...args);
      if (profiler.deep && profiler.session) {
        profiler.timeoutRegistry.set(handle, { delay: safeNumber(Number(delay)), source: sourceFromStack(stack) });
        profiler.session.counters.timeoutAddsDeep += 1;
        profiler.pushDeepEvent({
          kind: "timer.timeout.add",
          label: `${safeNumber(Number(delay))}ms`,
          source: sourceFromStack(stack),
          stack
        });
        if (typeof handler !== "function") {
          native.setTimeout(() => profiler.timeoutRegistry.delete(handle), Math.max(0, Number(delay) || 0) + 1000);
        }
      }
      return handle;
    }

    function wrappedClearTimeout(handle) {
      if (profiler.deep && profiler.session && profiler.timeoutRegistry.has(handle)) {
        profiler.timeoutRegistry.delete(handle);
        profiler.session.counters.timeoutClearsDeep += 1;
      }
      return originalClearTimeout(handle);
    }

    try {
      window.setInterval = wrappedSetInterval;
      window.clearInterval = wrappedClearInterval;
      window.setTimeout = wrappedSetTimeout;
      window.clearTimeout = wrappedClearTimeout;
      this.deepRestore.push(() => {
        if (window.setInterval === wrappedSetInterval) window.setInterval = originalSetInterval;
        if (window.clearInterval === wrappedClearInterval) window.clearInterval = originalClearInterval;
        if (window.setTimeout === wrappedSetTimeout) window.setTimeout = originalSetTimeout;
        if (window.clearTimeout === wrappedClearTimeout) window.clearTimeout = originalClearTimeout;
      });
    } catch (err) {
      this.recordRuntimeError("patch:timers", err);
    }
  }

  patchSocket() {
    const socket = game?.socket;
    if (!socket) return;
    const profiler = this;

    this.patchMethod(socket, "emit", (original) => function (event, ...args) {
      if (profiler.deep && profiler.session) {
        profiler.session.counters.socketEmitsDeep += 1;
        profiler.bump(profiler.session.aggregate.socketEvents, `emit:${String(event)}`);
        profiler.recordDeepCall("socket.emit", String(event), {});
      }
      return original.call(this, event, ...args);
    }, "socket.emit");

    this.patchMethod(socket, "on", (original) => function (event, fn, ...args) {
      if (profiler.deep && profiler.session) {
        profiler.session.counters.socketListenerAddsDeep += 1;
        profiler.bump(profiler.session.aggregate.socketEvents, `on:${String(event)}`);
        profiler.registerSocketListener(event, fn);
        profiler.recordDeepCall("socket.on", String(event), {});
      }
      return original.call(this, event, fn, ...args);
    }, "socket.on");

    this.patchMethod(socket, "off", (original) => function (event, fn, ...args) {
      if (profiler.deep && profiler.session) {
        profiler.session.counters.socketListenerRemovalsDeep += 1;
        profiler.unregisterSocketListener(event, fn);
      }
      return original.call(this, event, fn, ...args);
    }, "socket.off");
  }

  registerSocketListener(event, fn) {
    if (!fn) return;
    const key = String(event);
    let listeners = this.socketListenerRegistry.get(key);
    if (!listeners) {
      listeners = new Set();
      this.socketListenerRegistry.set(key, listeners);
    }
    listeners.add(fn);
  }

  unregisterSocketListener(event, fn) {
    const key = String(event);
    const listeners = this.socketListenerRegistry.get(key);
    if (!listeners) return;
    if (fn) listeners.delete(fn);
    else listeners.clear();
    if (!listeners.size) this.socketListenerRegistry.delete(key);
  }

  countSocketListeners() {
    let count = 0;
    for (const listeners of this.socketListenerRegistry.values()) count += listeners.size;
    return count;
  }

  startMutationObserver() {
    if (!native.MutationObserver || !document.body) return;
    try {
      this.mutationObserver = new native.MutationObserver((records) => {
        if (!this.deep || !this.session) return;
        for (const record of records) {
          if (record.target === this.hud || this.hud?.contains?.(record.target)) continue;
          if (record.type === "childList") {
            this.session.counters.mutationAddedNodesDeep += record.addedNodes.length;
            this.session.counters.mutationRemovedNodesDeep += record.removedNodes.length;
          } else if (record.type === "attributes") {
            this.session.counters.mutationAttributeChangesDeep += 1;
          }
        }
      });
      this.mutationObserver.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true
      });
    } catch (err) {
      this.recordRuntimeError("MutationObserver", err);
    }
  }

  stopMutationObserver() {
    try { this.mutationObserver?.disconnect(); } catch (_err) { /* noop */ }
    this.mutationObserver = null;
  }

  recordDeepCall(kind, label, extra = {}) {
    if (!this.deep || !this.session) return;
    const stack = stackTrace();
    const source = sourceFromStack(stack);
    this.bump(this.session.aggregate.deepSources, source);
    this.pushDeepEvent({ kind, label, source, stack, ...extra });
  }

  pushDeepEvent(event, requireDeep = true) {
    if (!this.session) return null;
    if (requireDeep && !this.deep) return null;
    if (this.session.deepEvents.length >= MAX_DEEP_EVENTS) {
      this.session.droppedDeepEvents += 1;
      return null;
    }
    const storedEvent = {
      at: wallClock(),
      elapsedMs: Math.round(now() - this.session.startedPerfMs),
      ...event
    };
    this.session.deepEvents.push(storedEvent);
    return storedEvent;
  }

  onWindowError(event) {
    const error = event?.error;
    this.recordRuntimeError("window.error", error || event?.message, {
      filename: event?.filename ? truncate(event.filename, 240) : null,
      line: event?.lineno ?? null,
      column: event?.colno ?? null
    });
  }

  onUnhandledRejection(event) {
    const reason = event?.reason;
    this.recordRuntimeError("unhandledrejection", reason);
  }

  recordRuntimeError(kind, error, extra = {}) {
    if (!this.session) return;
    this.session.counters.runtimeErrors += 1;
    if (this.session.errors.length >= MAX_ERROR_EVENTS) return;
    const stack = Array.isArray(error?.stack)
      ? error.stack
      : String(error?.stack || "").split("\n").slice(0, 12).map((line) => line.trim()).filter(Boolean);
    this.session.errors.push({
      at: wallClock(),
      elapsedMs: Math.round(now() - this.session.startedPerfMs),
      kind,
      message: truncate(error?.message || error || "Unknown error", 500),
      stack,
      ...extra
    });
  }

  describeTarget(target) {
    if (target === window) return "window";
    if (target === document) return "document";
    if (target instanceof HTMLElement) {
      const id = target.id ? `#${target.id}` : "";
      const classes = [...target.classList].slice(0, 3).map((c) => `.${c}`).join("");
      return `${target.tagName.toLowerCase()}${id}${classes}`;
    }
    return target?.constructor?.name || typeof target;
  }

  bump(map, key, amount = 1) {
    map.set(key, (map.get(key) || 0) + amount);
  }

  buildReport() {
    if (!this.session) return null;
    const s = this.session;
    const current = this.recording ? this.takeSnapshot("export") : s.snapshots[s.snapshots.length - 1];
    const activeModules = [];
    try {
      for (const module of game.modules ?? []) {
        if (!module?.active) continue;
        activeModules.push({ id: module.id, title: module.title, version: module.version });
      }
    } catch (_err) { /* noop */ }

    return {
      reportType: "Foundry Performance Profiler",
      schemaVersion: s.schemaVersion,
      generatedAt: wallClock(),
      environment: {
        foundryVersion: game?.version ?? null,
        foundryBuild: game?.release?.build ?? null,
        system: {
          id: game?.system?.id ?? null,
          title: game?.system?.title ?? null,
          version: game?.system?.version ?? null
        },
        activeModules,
        browser: {
          userAgent: navigator.userAgent,
          platform: navigator.platform,
          hardwareConcurrency: navigator.hardwareConcurrency ?? null,
          deviceMemoryGB: navigator.deviceMemory ?? null,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          devicePixelRatio: window.devicePixelRatio
        }
      },
      privacy: {
        documentContentsIncluded: false,
        chatContentsIncluded: false,
        userAuthoredDocumentNamesIncluded: false,
        documentTypeNamesIncluded: true,
        documentUUIDsIncludedInDeepTrace: true,
        changedFieldNamesIncluded: true
      },
      session: {
        startedAt: s.startedAt,
        stoppedAt: s.stoppedAt,
        elapsedMs: current?.elapsedMs ?? null,
        deepPeriods: s.deepPeriods,
        baseline: s.baseline,
        lagMarkers: s.lagMarkers,
        manualSnapshots: s.manualSnapshots,
        snapshots: s.snapshots,
        counters: { ...s.counters },
        aggregates: {
          renderClasses: plainObjectFromMap(s.aggregate.renderClasses),
          updateDocumentTypes: plainObjectFromMap(s.aggregate.updateDocumentTypes),
          updateFields: plainObjectFromMap(s.aggregate.updateFields),
          hookCallsDeep: plainObjectFromMap(s.aggregate.hookCalls),
          hookRegistrationsDeep: plainObjectFromMap(s.aggregate.hookRegistrations),
          eventTypesDeep: plainObjectFromMap(s.aggregate.eventTypes),
          deepSources: plainObjectFromMap(s.aggregate.deepSources),
          socketEventsDeep: plainObjectFromMap(s.aggregate.socketEvents)
        },
        deepEvents: s.deepEvents,
        droppedDeepEvents: s.droppedDeepEvents,
        runtimeErrors: s.errors
      }
    };
  }

  exportReport() {
    if (!this.session) {
      this.notify("warn", "Нет записанной сессии для экспорта.");
      return;
    }
    const report = this.buildReport();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `foundry-performance-${stamp}.json`;
    try {
      foundry.utils.saveDataToFile(JSON.stringify(report, null, 2), "application/json", filename);
      this.notify("info", `Отчёт сохранён: ${filename}`);
    } catch (err) {
      console.error(`[${MODULE_ID}] Export failed`, err);
      this.notify("error", "Не удалось экспортировать отчёт. См. консоль.");
    }
  }

  updateHud(force = false, providedSnapshot = null) {
    if (!this.hud) return;
    if (!force && !this.recording) return;
    const snapshot = providedSnapshot || this.quickView();
    const set = (role, value) => {
      const el = this.hud.querySelector(`[data-role="${role}"]`);
      if (el) el.textContent = value;
    };

    const fps = snapshot?.fps;
    set("head-fps", Number.isFinite(fps) ? `${Math.round(fps)}` : "--");
    set("status", this.deep ? "DEEP" : this.recording ? "REC" : "IDLE");
    set("fps", Number.isFinite(fps) ? fps.toFixed(1) : "--");
    set("frame", Number.isFinite(snapshot?.frameP95Ms) ? `${snapshot.frameP95Ms.toFixed(1)} ms` : "--");
    set("dom", Number.isFinite(snapshot?.domNodes) ? snapshot.domNodes.toLocaleString() : "--");
    set("hooks", Number.isFinite(snapshot?.hookHandlers) ? snapshot.hookHandlers.toLocaleString() : "--");
    set("apps", Number.isFinite(snapshot?.applicationNodes) ? String(snapshot.applicationNodes) : "--");
    set("heap", snapshot?.heap?.used ? `${(snapshot.heap.used / (1024 * 1024)).toFixed(0)} MB` : "n/a");
    set("renders", Number.isFinite(snapshot?.rates?.rendersPerSecond) ? snapshot.rates.rendersPerSecond.toFixed(2) : "0");
    set("updates", Number.isFinite(snapshot?.rates?.updatesPerSecond) ? snapshot.rates.updatesPerSecond.toFixed(2) : "0");
    set("longframes", this.session ? String(this.session.counters.longFrames) : "0");
    const deep = snapshot?.deepDeltas;
    set("deepdelta", deep ? `L${deep.eventListenersApproxActive} I${deep.intervalsActive} T${deep.timeoutsActive}` : "-");

    this.hud.classList.toggle("recording", this.recording);
    this.hud.classList.toggle("deep", this.deep);
    for (const action of ["snapshot", "lag", "stop"]) {
      const btn = this.hud.querySelector(`button[data-action="${action}"]`);
      if (btn) btn.disabled = !this.recording;
    }
    const recordButton = this.hud.querySelector('button[data-action="record"]');
    if (recordButton) recordButton.disabled = this.recording;
    const exportButton = this.hud.querySelector('button[data-action="export"]');
    if (exportButton) exportButton.disabled = !this.session;
    const resetButton = this.hud.querySelector('button[data-action="reset"]');
    if (resetButton) resetButton.disabled = this.recording || !this.session;
  }

  quickView() {
    const frame = this.currentFrameStats();
    const cached = this.lastSnapshot;
    return {
      fps: frame.fps,
      frameP95Ms: frame.p95Ms,
      domNodes: cached?.domNodes ?? null,
      hookHandlers: cached?.hookHandlers ?? null,
      applicationNodes: cached?.applicationNodes ?? null,
      heap: cached?.heap ?? null,
      rates: this.session ? {
        rendersPerSecond: this.session.lastRate.renderPerSecond,
        updatesPerSecond: this.session.lastRate.updatePerSecond
      } : { rendersPerSecond: 0, updatesPerSecond: 0 },
      deepDeltas: this.deepDeltas()
    };
  }

  notify(level, message) {
    try {
      const fn = ui?.notifications?.[level];
      if (typeof fn === "function") fn.call(ui.notifications, message);
      else console.info(`[${MODULE_ID}] ${message}`);
    } catch (_err) {
      console.info(`[${MODULE_ID}] ${message}`);
    }
  }
}

Hooks.once("ready", () => {
  if (!game.user?.isGM) {
    console.info(`[${MODULE_ID}] Disabled on non-GM client.`);
    return;
  }

  const profiler = new FoundryPerformanceProfiler();
  profiler.init();
  const module = game.modules.get(MODULE_ID);
  if (!module) {
    console.error(`[${MODULE_ID}] Module entry not found; console API was not registered.`);
    return;
  }
  module.api = {
    start: () => profiler.startRecording(),
    stop: () => profiler.stopRecording(),
    deepOn: () => { if (!profiler.deep) profiler.toggleDeepTrace(); },
    deepOff: () => profiler.deep && profiler.disableDeepTrace(),
    snapshot: () => profiler.manualSnapshot(),
    markLag: () => profiler.markLag(),
    export: () => profiler.exportReport(),
    getReport: () => profiler.buildReport(),
    get profiler() { return profiler; }
  };
});
