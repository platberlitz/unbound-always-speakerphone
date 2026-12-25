import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(__dirname, 'manifest.json');
const bundlePath = path.join(__dirname, 'index.js');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const bundle = fs.readFileSync(bundlePath, 'utf8');

function createMockEnv({
  version = '0.5.3',
  initialAppState = 'background',
  inVoice = false,
  voiceChannelId = null,
  routeType = 'receiver',
  nativeRouteType = null,
  hasPicker = true,
  hasNativeEmitter = true,
  pickerAutoUpdatesRoute = true,
  hideVoiceStoresFromMetro = false,
  hideDispatcherFromCommon = false,
} = {}) {
  const state = {
    appState: initialAppState,
    inVoice,
    voiceChannelId,
    routeType,
    nativeRouteType,
    toggleSpeakerCalls: [],
    metroSearchesAtLoad: 0,
    appStateListeners: new Set(),
    fluxListeners: new Map(),
    audioRouteListeners: new Set(),
    storage: new Map(),
  };

  const AppState = {
    get currentState() {
      return state.appState;
    },
    addEventListener(event, fn) {
      assert.equal(event, 'change');
      state.appStateListeners.add(fn);
      return {
        remove() {
          state.appStateListeners.delete(fn);
        },
      };
    },
  };

  const NativeModules = {};
  if (hasPicker) {
    NativeModules.AudioRoutePicker = {
      toggleSpeaker(on) {
        state.toggleSpeakerCalls.push(on);
        if (pickerAutoUpdatesRoute && on) {
          state.routeType = 'speaker';
          if (state.nativeRouteType !== null) state.nativeRouteType = 'Speaker';
        }
      },
    };
  }

  const TurboModuleRegistry = {
    get(name) {
      if (name === 'NativeAudioRouteEmitterModule' && hasNativeEmitter) {
        return {
          async getCurrentRoute() {
            const raw = state.nativeRouteType !== null ? state.nativeRouteType : state.routeType;
            return { routeType: raw, multipleRoutesAvailable: true };
          },
        };
      }
      return null;
    },
  };

  const ReactNative = {
    AppState,
    NativeModules,
    TurboModuleRegistry,
    ScrollView: 'ScrollView',
    View: 'View',
    Text: 'Text',
    TouchableOpacity: 'TouchableOpacity',
  };

  const React = {
    createElement(type, props, ...children) {
      return { $$typeof: 'mock-element', type, props, children };
    },
    useState(init) {
      const val = typeof init === 'function' ? init() : init;
      return [val, () => {}];
    },
    useEffect() {},
  };

  const Dispatcher = {
    subscribe(event, fn) {
      if (!state.fluxListeners.has(event)) state.fluxListeners.set(event, new Set());
      state.fluxListeners.get(event).add(fn);
    },
    unsubscribe(event, fn) {
      state.fluxListeners.get(event)?.delete(fn);
    },
    dispatch(action) {
      const set = state.fluxListeners.get(action.type);
      if (!set) return;
      for (const fn of [...set]) fn(action);
    },
  };

  // Real Flux Store inheritance hierarchy (matching Discord's Store.getAll())
  const registeredStores = [];
  class FluxStore {
    constructor(name) {
      this._name = name;
      this._dispatcher = Dispatcher;
      registeredStores.push(this);
    }
    getName() {
      return this._name;
    }
    static getAll() {
      return registeredStores;
    }
  }

  class RTCConnectionStoreClass extends FluxStore {
    constructor() { super('RTCConnectionStore'); }
    isConnected() { return state.inVoice; }
    getChannelId() { return state.voiceChannelId; }
    getState() { return state.inVoice ? 'RTC_CONNECTED' : 'DISCONNECTED'; }
  }
  class SelectedChannelStoreClass extends FluxStore {
    constructor() { super('SelectedChannelStore'); }
    getVoiceChannelId() { return state.voiceChannelId; }
    getChannelId() { return 'text-1'; }
  }
  class VoiceStateStoreClass extends FluxStore {
    constructor() { super('VoiceStateStore'); }
    isCurrentClientInVoiceChannel() { return state.inVoice; }
    getCurrentClientVoiceChannelId() { return state.voiceChannelId; }
  }
  class AudioRouteStoreClass extends FluxStore {
    constructor() { super('AudioRouteStore'); }
    getCurrentRouteType() { return state.routeType; }
    getMultipleRoutesAvailable() { return false; }
    addChangeListener(fn) { state.audioRouteListeners.add(fn); }
    removeChangeListener(fn) { state.audioRouteListeners.delete(fn); }
  }
  class AppStateStoreClass extends FluxStore {
    constructor() { super('AppStateStore'); }
    getState() { return state.appState; }
  }

  const stores = {
    RTCConnectionStore: new RTCConnectionStoreClass(),
    SelectedChannelStore: new SelectedChannelStoreClass(),
    VoiceStateStore: new VoiceStateStoreClass(),
    AudioRouteStore: new AudioRouteStoreClass(),
    AppStateStore: new AppStateStoreClass(),
  };

  const unbound = {
    metro: {
      common: {
        React,
        ReactNative,
        ...(hideDispatcherFromCommon ? {} : { Dispatcher }),
      },
      findByProps(...props) {
        state.metroSearchesAtLoad += 1;
        if (props.includes('getCurrentRouteType')) return stores.AudioRouteStore;
        if (!hideVoiceStoresFromMetro) {
          if (props.includes('getVoiceChannelId')) return stores.SelectedChannelStore;
          if (props.includes('isCurrentClientInVoiceChannel')) return stores.VoiceStateStore;
        }
        return null;
      },
      findStore(name, opts) {
        state.metroSearchesAtLoad += 1;
        const resolved = opts && opts.short === false ? name : `${name}Store`;
        if (hideVoiceStoresFromMetro && resolved !== 'AudioRouteStore') return null;
        return stores[resolved] || stores[name] || null;
      },
    },
    storage:
      version === '1.x'
        ? {
            getBucket(id) {
              return {
                get(key, def) {
                  const full = `${id}:${key}`;
                  return state.storage.has(full) ? state.storage.get(full) : def;
                },
                set(key, val) {
                  state.storage.set(`${id}:${key}`, val);
                },
              };
            },
          }
        : {
            get(id, key, def) {
              const full = `${id}:${key}`;
              return state.storage.has(full) ? state.storage.get(full) : def;
            },
            set(id, key, val) {
              state.storage.set(`${id}:${key}`, val);
            },
          },
  };

  if (version === '1.x') {
    unbound.flux = {
      getStore(name) {
        state.metroSearchesAtLoad += 1;
        if (hideVoiceStoresFromMetro && name !== 'AudioRouteStore') return null;
        return stores[name] || null;
      },
    };
    unbound.metro.stores = hideVoiceStoresFromMetro
      ? { AudioRouteStore: stores.AudioRouteStore }
      : stores;
  }

  function emitAppState(next) {
    state.appState = next;
    for (const fn of [...state.appStateListeners]) fn(next);
  }

  function emitFluxAppState(next) {
    state.appState = next;
    Dispatcher.dispatch({ type: 'APP_STATE_UPDATE', state: next });
  }

  function emitRtcState(rtcState, channelId = state.voiceChannelId) {
    state.inVoice = rtcState === 'RTC_CONNECTED';
    state.voiceChannelId = rtcState === 'DISCONNECTED' ? null : channelId;
    Dispatcher.dispatch({ type: 'RTC_CONNECTION_STATE', state: rtcState, channelId });
  }

  function emitAudioRouteChange(nextRoute, nextNativeRoute = null) {
    state.routeType = nextRoute;
    state.nativeRouteType = nextNativeRoute !== null ? nextNativeRoute : nextRoute;
    for (const fn of [...state.audioRouteListeners]) fn();
  }

  return {
    state,
    unbound,
    React,
    ReactNative,
    Dispatcher,
    emitAppState,
    emitFluxAppState,
    emitRtcState,
    emitAudioRouteChange,
  };
}

function loadLikeUnboundV053(env) {
  const prevUnbound = globalThis.unbound;
  globalThis.unbound = env.unbound;
  try {
    const res = eval('(() => { return ' + bundle + ' })')();
    const plugin = typeof res === 'function' ? res() : res;
    return plugin?.default ?? plugin;
  } finally {
    if (prevUnbound === undefined) delete globalThis.unbound;
    else globalThis.unbound = prevUnbound;
  }
}

function loadLikeUnboundV1(env) {
  const scopeNames = [
    'React',
    'unbound',
    'addon',
    'patcher',
    'logger',
    'commands',
    'setTimeout',
    'setInterval',
    'clearTimeout',
    'clearInterval',
    'fetch',
  ];
  const factory = new Function(...scopeNames, 'return ' + bundle);
  const res = factory(
    env.React,
    env.unbound,
    { manifest },
    {},
    console,
    {},
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    fetch
  );
  const plugin = typeof res === 'function' ? res() : res;
  return plugin?.default ?? plugin;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('manifest satisfies Unbound v0.5.3 and v1.x required fields', () => {
  for (const field of ['id', 'name', 'description', 'authors', 'version', 'main']) {
    assert.ok(manifest[field] !== undefined, `missing ${field}`);
  }
  assert.ok(Array.isArray(manifest.authors) && manifest.authors.length > 0);
  assert.equal(manifest.type, 'plugin');
  assert.equal(manifest.main, 'index.js');
  assert.ok(bundle.startsWith('(() => {'), 'bundle must start directly with IIFE to avoid return ASI');
});

test('loads cleanly in Unbound v0.5.3 and v1.x without top-level Metro lookups', () => {
  const env053 = createMockEnv({ version: '0.5.3' });
  const p053 = loadLikeUnboundV053(env053);
  assert.equal(typeof p053.start, 'function');
  assert.equal(typeof p053.stop, 'function');
  assert.equal(typeof p053.getSettingsPanel, 'function');
  assert.equal(env053.state.metroSearchesAtLoad, 0);

  const env1 = createMockEnv({ version: '1.x' });
  const p1 = loadLikeUnboundV1(env1);
  assert.equal(typeof p1.start, 'function');
  assert.equal(typeof p1.stop, 'function');
  assert.equal(typeof p1.getSettingsPanel, 'function');
  assert.equal(env1.state.metroSearchesAtLoad, 0);
});

test('discovers all voice stores and live Dispatcher via Store.getAll() from AudioRouteStore even when Metro misses', async () => {
  const env = createMockEnv({
    version: '0.5.3',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: 'server-voice-42',
    routeType: 'receiver',
    nativeRouteType: 'Receiver',
    hideVoiceStoresFromMetro: true,
    hideDispatcherFromCommon: true,
  });
  const prevUnbound = globalThis.unbound;
  globalThis.unbound = env.unbound;
  try {
    const plugin = loadLikeUnboundV053(env);
    plugin.start();

    env.emitFluxAppState('active');
    await wait(220);

    assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
    assert.equal(env.state.routeType, 'speaker');
    plugin.stop();
  } finally {
    if (prevUnbound === undefined) delete globalThis.unbound;
    else globalThis.unbound = prevUnbound;
  }
});

test('entering Discord while on voice switches from receiver to speakerphone (v0.5.3)', async () => {
  const env = createMockEnv({
    version: '0.5.3',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'receiver',
    nativeRouteType: 'Receiver',
  });
  const prevUnbound = globalThis.unbound;
  globalThis.unbound = env.unbound;
  try {
    const plugin = loadLikeUnboundV053(env);
    plugin.start();
    assert.deepEqual(env.state.toggleSpeakerCalls, []);

    env.emitAppState('active');
    await wait(220);

    assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
    assert.equal(env.state.routeType, 'speaker');
    plugin.stop();
  } finally {
    if (prevUnbound === undefined) delete globalThis.unbound;
    else globalThis.unbound = prevUnbound;
  }
});

test('cooldown prevents back-to-back double-toggle when iOS route lags as receiver', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'receiver',
    nativeRouteType: 'Receiver',
    pickerAutoUpdatesRoute: false,
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  await wait(600);

  // At 150ms it switches once; at 500ms (350ms later, within 700ms cooldown) it must NOT double-toggle
  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  plugin.stop();
});

test('catches live AudioRouteStore drop from speaker -> receiver right after returning from another app', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'speaker',
    nativeRouteType: 'Speaker',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  await wait(200);
  assert.deepEqual(env.state.toggleSpeakerCalls, []);

  // Simulate iOS/Discord dropping speaker -> receiver right after returning from Safari
  env.emitAudioRouteChange('receiver', 'Receiver');
  await wait(40);

  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  assert.equal(env.state.routeType, 'speaker');
  plugin.stop();
});

test('never blindly calls toggleSpeaker when route is unknown', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'unknown',
    nativeRouteType: '',
    hasNativeEmitter: false,
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  await wait(1350);

  assert.deepEqual(env.state.toggleSpeakerCalls, []);
  plugin.stop();
});

test('never calls toggleSpeaker when already on speakerphone and staying on speakerphone', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'speaker',
    nativeRouteType: 'Speaker',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  await wait(650);

  assert.deepEqual(env.state.toggleSpeakerCalls, []);
  plugin.stop();
});

test('deduplicates simultaneous AppState and APP_STATE_UPDATE foreground events', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'receiver',
    nativeRouteType: 'Receiver',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  env.emitFluxAppState('active');
  await wait(220);

  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  plugin.stop();
});

test('respects Bluetooth/AirPods and wired headphones by default, overrides when disabled', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: true,
    voiceChannelId: '12345',
    routeType: 'bluetooth',
    nativeRouteType: 'BluetoothHFP',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  await wait(220);
  assert.deepEqual(env.state.toggleSpeakerCalls, []);

  env.unbound.storage.getBucket(manifest.id).set('respectExternalAudio', false);
  env.emitAppState('background');
  env.emitAppState('active');
  await wait(220);
  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);

  plugin.stop();
});

test('does nothing when entering Discord while NOT on a voice call', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'background',
    inVoice: false,
    voiceChannelId: null,
    routeType: 'receiver',
    nativeRouteType: 'Receiver',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitAppState('active');
  await wait(220);
  assert.deepEqual(env.state.toggleSpeakerCalls, []);

  plugin.stop();
});

test('switches to speakerphone on connecting to a DM or server voice call', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'active',
    inVoice: false,
    voiceChannelId: null,
    routeType: 'receiver',
    nativeRouteType: 'Receiver',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  env.emitRtcState('RTC_CONNECTED', 'dm-call-99');
  await wait(220);
  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);

  plugin.stop();
});

test('stop() unsubscribes every AppState, Dispatcher, and AudioRouteStore listener with zero leaks', () => {
  const env = createMockEnv({ version: '1.x', initialAppState: 'active' });
  const plugin = loadLikeUnboundV1(env);

  plugin.start();
  assert.equal(env.state.appStateListeners.size, 1);
  assert.equal(env.state.fluxListeners.get('APP_STATE_UPDATE')?.size, 1);
  assert.equal(env.state.fluxListeners.get('RTC_CONNECTION_STATE')?.size, 1);
  assert.equal(env.state.audioRouteListeners.size, 1);

  plugin.stop();
  assert.equal(env.state.appStateListeners.size, 0);
  assert.equal(env.state.fluxListeners.get('APP_STATE_UPDATE')?.size, 0);
  assert.equal(env.state.fluxListeners.get('RTC_CONNECTION_STATE')?.size, 0);
  assert.equal(env.state.audioRouteListeners.size, 0);
});

test('manual Switch to Speakerphone Now button forces toggleSpeaker(true)', async () => {
  const env = createMockEnv({
    version: '1.x',
    initialAppState: 'active',
    inVoice: true,
    voiceChannelId: '777',
    routeType: 'speaker',
    nativeRouteType: 'Speaker',
  });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  const el = plugin.getSettingsPanel();
  const tree = el.type();
  const button = tree.children[tree.children.length - 1];
  button.props.onPress();
  await wait(30);

  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  plugin.stop();
});
