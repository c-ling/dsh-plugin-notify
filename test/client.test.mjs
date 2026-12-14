// Client bundle smoke test for the DSH 0.3 contract: the hand-written
// factory-CJS bundle must register the two slot contributions against the
// 0.3 Client services (uiSession.sessionStatus, sessions, uiWorkspace), and
// the notification engine must follow running/pending transitions from the
// 0.3 Session status service. It runs the bundle in a VM with a fake
// window.__ModuleLoader__, document, and require('react'/'react-dom').
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const CLIENT_SOURCE = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const NS = "dsh-plugin-notify";

const EXPECTED_INJECT = [
  "slots",
  "locale",
  "sessions",
  "uiSession",
  "uiSession.sessionStatus",
];

const ReactComponentStub = class {
  constructor(props) { this.props = props; this.state = {}; }
  setState(next) { this.state = Object.assign({}, this.state, next); }
};

const BASE_CONFIG = {
  triggers: { turnEnd: true, turnEndKinds: ["completed", "max-tokens"], approval: true },
  browser: { enabled: true, toast: true, native: false },
  system: { enabled: false, sound: true },
  webhooks: {
    feishu: { enabled: false, url: "", secret: "", bodyTemplate: "" },
    dingtalk: { enabled: false, url: "", secret: "", bodyTemplate: "" },
    wecom: { enabled: false, url: "", bodyTemplate: "" },
    generic: [],
  },
};

function createHarness(options = {}) {
  const withSessionStatus = options.withSessionStatus !== false;
  const withSessionsList = options.withSessionsList !== false;
  const withUiWorkspace = options.withUiWorkspace !== false;

  const registrations = [];
  const openedSessions = [];
  const styles = [];
  const dictionary = { zh: null, en: null };
  let activeLocale = "zh";

  function translate(key, params) {
    const dict = dictionary[activeLocale] ?? dictionary.zh ?? {};
    let text = dict[key] ?? key;
    if (params && typeof text === "string") {
      text = text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
    }
    return text;
  }

  function makeStyle() {
    return {
      attributes: {},
      textContent: "",
      parentNode: null,
      setAttribute(name, value) { this.attributes[name] = value; },
      remove() {
        const index = styles.indexOf(this);
        if (index >= 0) styles.splice(index, 1);
        this.parentNode = null;
      },
    };
  }

  const documentStub = {
    documentElement: { dataset: {} },
    visibilityState: "visible",
    querySelector(selector) {
      const match = /^style\[data-plugin="(.+)"\]$/.exec(selector);
      if (match === null) return null;
      return styles.find((entry) => entry.attributes["data-plugin"] === match[1]) ?? null;
    },
    createElement() { return makeStyle(); },
    head: {
      appendChild(style) {
        style.parentNode = documentStub.head;
        styles.push(style);
      },
    },
    body: {},
    addEventListener() {},
    removeEventListener() {},
  };

  const windowStub = {
    __ModuleLoader__: { load(config) { windowStub.registered = config; } },
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    focus() {},
  };

  const listListeners = new Set();
  const listState = {
    ids: ["s1"],
    byId: {
      s1: { id: "s1", displayTitle: "Session 1", running: false },
    },
    phase: "ready",
    projectionsBySession: {},
  };
  const sessions = withSessionsList
    ? {
      list: {
        getSnapshot: () => listState,
        subscribe(listener) {
          listListeners.add(listener);
          return () => listListeners.delete(listener);
        },
      },
    }
    : {};

  const statusListeners = new Set();
  const statusMap = new Map();
  const sessionStatus = withSessionStatus
    ? {
      getSnapshot: () => statusMap,
      subscribe(listener) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    }
    : undefined;

  const uiSession = {};
  const uiWorkspace = withUiWorkspace
    ? { openSession(sessionId) { openedSessions.push(sessionId); } }
    : undefined;

  const slots = {
    inject(name, fn) { fn(); },
    register(options, Component) {
      registrations.push({ name: options.name, id: options.id, options, Component });
      return () => {};
    },
  };

  const locale = {
    register(namespace, dicts) {
      dictionary.zh = dicts.zh;
      dictionary.en = dicts.en;
      return () => {};
    },
    bind() { return translate; },
    resolveText(text) {
      if (typeof text !== "object" || text === null) return String(text ?? "");
      return text[activeLocale] ?? text.en ?? "";
    },
  };

  const effects = [];
  const fetchCalls = [];
  const ctx = {
    locale,
    get(name) {
      if (name === "slots") return slots;
      if (name === "locale") return locale;
      if (name === "sessions") return sessions;
      if (name === "uiSession") return uiSession;
      if (name === "uiSession.sessionStatus") return sessionStatus;
      if (name === "uiWorkspace") return uiWorkspace;
      return undefined;
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") effects.push(disposer);
    },
  };

  const React = {
    createElement(type, props) {
      return { type, props: props ?? {}, children: Array.prototype.slice.call(arguments, 2) };
    },
    useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
    useEffect() {},
    useRef(value) { return { current: value }; },
    useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); },
    Component: ReactComponentStub,
  };
  const ReactDOM = { createPortal(node) { return node; } };

  const fetchImpl = async (path, init) => {
    fetchCalls.push({ path: String(path), init });
    const url = String(path);
    if (url.includes("/api/dsh-plugin-notify/last")) {
      return new Response(JSON.stringify({ ok: true, journalId: "journal-1", seq: 0, message: null, dispatched: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/dsh-plugin-notify/config")) {
      return new Response(JSON.stringify({
        ok: true,
        config: BASE_CONFIG,
        secretSet: {},
        revision: 0,
        meta: { platform: "darwin", desktop: true },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const context = {
    window: windowStub,
    document: documentStub,
    location: { protocol: "http:", hostname: "127.0.0.1" },
    Notification: undefined,
    console,
    setTimeout,
    clearTimeout,
    AbortSignal,
    Response,
    Request,
    URL,
    fetch: fetchImpl,
    encodeURIComponent,
    Promise,
    Map,
    Set,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Error,
    RegExp,
  };
  vm.createContext(context);
  vm.runInContext(CLIENT_SOURCE, context, { filename: "dsh-plugin-notify/client.js" });

  function emitStatus() {
    for (const listener of [...statusListeners]) listener();
  }

  function emitList() {
    for (const listener of [...listListeners]) listener();
  }

  return {
    registration: windowStub.registered,
    registrations,
    dictionary,
    ctx,
    translate,
    fetchCalls,
    effects,
    documentStub,
    statusMap,
    emitStatus,
    emitList,
    openedSessions,
    get cssInjections() { return styles.length; },
    get styleText() { return styles.map((entry) => entry.textContent).join("\n"); },
    disposeEffects() {
      while (effects.length > 0) {
        const disposer = effects.pop();
        disposer();
      }
    },
  };
}

function makeExports(harness) {
  return harness.registration.factory((id) => {
    if (id === "react") {
      return {
        createElement: (type, props) => ({ type, props }),
        useState: (initial) => [initial, () => {}],
        useEffect() {},
        useRef: (value) => ({ current: value }),
        useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); },
        Component: ReactComponentStub,
      };
    }
    if (id === "react-dom") return { createPortal: (node) => node };
    throw new Error("unexpected require: " + id);
  });
}

function loadExports() {
  const harness = createHarness();
  return { harness, exports: makeExports(harness) };
}

function slotInject(harness, name) {
  const registration = harness.registrations.find((entry) => entry.name === name);
  assert.ok(registration, name + " was registered");
  return registration;
}

async function tick(ms = 25) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("client bundle registers the 0.3 factory, inject list, locale, and both slots", async () => {
  const { harness, exports } = loadExports();
  assert.ok(harness.registration, "window.__ModuleLoader__.load was called");
  assert.equal(harness.registration.id, NS);
  assert.equal(typeof harness.registration.factory, "function");
  assert.equal(exports.name, NS);
  assert.equal(typeof exports.apply, "function");

  assert.deepEqual(Array.from(exports.inject), EXPECTED_INJECT);
  assert.ok(exports.inject.includes("uiSession.sessionStatus"), "0.3 status service is a declared dependency");
  assert.ok(!exports.inject.includes("uiWorkspace"), "navigation is an optional read, not a hard dependency");

  exports.apply(harness.ctx);
  await tick();

  // Materializing the factory installs no styles; apply owns the stylesheet.
  assert.equal(harness.cssInjections, 1, "CSS injected exactly once by apply");
  assert.match(harness.styleText, /dsh-plugin-notify-toast-stack/);

  const overlay = slotInject(harness, "shell.overlay");
  assert.equal(overlay.id, "dsh-plugin-notify-toast");
  assert.equal(overlay.options.locale, NS);
  const overlayInject = overlay.options.inject();
  assert.equal(typeof overlayInject.toastStore.push, "function");
  assert.equal(typeof overlayInject.fallbackT, "function");

  const settings = slotInject(harness, "settings.section");
  assert.equal(settings.id, NS);
  assert.equal(settings.options.locale, NS);
  assert.equal(settings.options.label(), "消息提醒");
  const settingsInject = settings.options.inject();
  assert.equal(typeof settingsInject.store.load, "function");
  assert.equal(typeof settingsInject.toastStore.push, "function");
});

test("client dictionary zh/en keys are identical and every value is a string", async () => {
  const { harness, exports } = loadExports();
  exports.apply(harness.ctx);
  const zh = harness.dictionary.zh;
  const en = harness.dictionary.en;
  assert.ok(zh && en, "both dictionaries registered");
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], "string", "zh " + key);
    assert.equal(typeof en[key], "string", "en " + key);
  }
  assert.equal(zh["kind_maxTokens"], "输出达到上限");
  assert.equal(zh["errors.stale-config"], "配置已在其他窗口更新");
});

test("apply twice does not duplicate styles and disposal removes them", async () => {
  const { harness, exports } = loadExports();
  assert.doesNotThrow(() => exports.apply(harness.ctx));
  assert.doesNotThrow(() => exports.apply(harness.ctx));
  await tick();
  assert.equal(harness.cssInjections, 1, "second apply reuses the installed stylesheet");
  assert.ok(harness.documentStub.querySelector('style[data-plugin="dsh-plugin-notify"]'));

  harness.disposeEffects();
  assert.equal(harness.cssInjections, 0, "plugin unload removes its stylesheet");
  assert.equal(harness.documentStub.querySelector('style[data-plugin="dsh-plugin-notify"]'), null);
});

test("apply still registers both slots when the 0.3 status/session/workspace services are absent", async () => {
  const harness = createHarness({ withSessionStatus: false, withSessionsList: false, withUiWorkspace: false });
  const exports = makeExports(harness);
  assert.doesNotThrow(() => exports.apply(harness.ctx));
  await tick();
  assert.ok(harness.registrations.some((entry) => entry.name === "shell.overlay"));
  assert.ok(harness.registrations.some((entry) => entry.name === "settings.section"));
  assert.equal(harness.cssInjections, 1);
});

test("engine follows running true→false from uiSession.sessionStatus and opens via uiWorkspace", async () => {
  const { harness, exports } = loadExports();
  harness.statusMap.set("s1", {
    running: true,
    pendingInteraction: undefined,
    completionUnread: false,
    completionFailed: false,
  });
  exports.apply(harness.ctx);
  await tick(80);

  const toastStore = slotInject(harness, "shell.overlay").options.inject().toastStore;
  assert.equal(toastStore.getSnapshot().length, 0, "initial reconcile does not notify");

  harness.statusMap.set("s1", {
    running: false,
    pendingInteraction: undefined,
    completionUnread: true,
    completionFailed: false,
  });
  harness.emitStatus();
  await tick(80);

  const items = toastStore.getSnapshot();
  assert.equal(items.length, 1, "turn end produced one banner");
  assert.equal(items[0].kind, "turnEnd");
  assert.equal(items[0].sessionId, "s1");
  assert.match(items[0].body, /Session 1/);

  items[0].onOpen();
  assert.deepEqual(harness.openedSessions, ["s1"], "banner click opens the session through uiWorkspace");
  harness.disposeEffects();
});

test("banner click is a safe no-op when the optional uiWorkspace service is absent", async () => {
  const harness = createHarness({ withUiWorkspace: false });
  const exports = makeExports(harness);
  harness.statusMap.set("s1", {
    running: true,
    pendingInteraction: undefined,
    completionUnread: false,
    completionFailed: false,
  });
  exports.apply(harness.ctx);
  await tick(80);

  const toastStore = slotInject(harness, "shell.overlay").options.inject().toastStore;
  harness.statusMap.set("s1", {
    running: false,
    pendingInteraction: undefined,
    completionUnread: true,
    completionFailed: false,
  });
  harness.emitStatus();
  await tick(80);

  const items = toastStore.getSnapshot();
  assert.equal(items.length, 1, "reminders still work without the navigation service");
  assert.doesNotThrow(() => items[0].onOpen());
  assert.deepEqual(harness.openedSessions, []);
  harness.disposeEffects();
});

test("engine localizes the 0.3 approval displayReason object into the banner", async () => {
  const { harness, exports } = loadExports();
  harness.statusMap.set("s1", {
    running: false,
    pendingInteraction: undefined,
    completionUnread: false,
    completionFailed: false,
  });
  exports.apply(harness.ctx);
  await tick(80);

  const toastStore = slotInject(harness, "shell.overlay").options.inject().toastStore;
  harness.statusMap.set("s1", {
    running: false,
    pendingInteraction: {
      key: "approval:1",
      kind: "approval",
      toolName: "bash",
      displayReason: { en: "Sandbox escalation", zh: "沙箱升级" },
    },
    completionUnread: false,
    completionFailed: false,
  });
  harness.emitStatus();
  await tick(80);

  const items = toastStore.getSnapshot();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "approval");
  assert.match(items[0].body, /bash/);
  assert.match(items[0].body, /沙箱升级/);
  harness.disposeEffects();
});
