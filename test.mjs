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
        if (on) {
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

  const stores = {
    RTCConnectionStore: {
      isConnected: () => state.inVoice,
      getChannelId: () => state.voiceChannelId,
    },
    SelectedChannelStore: {
      getVoiceChannelId: () => state.voiceChannelId,
    },
    AudioRouteStore: {
      getCurrentRouteType: () => state.routeType,
    },
    AppStateStore: {
      getState: () => state.appState,
    },
  };

  const unbound = {
    metro: {
      common: { React, ReactNative, Dispatcher },
      findByProps() {
        state.metroSearchesAtLoad += 1;
        return null;
      },
      findStore(name, opts) {
        state.metroSearchesAtLoad += 1;
        if (opts && opts.short === false) return stores[name] || null;
        return stores[`${name}Store`] || stores[name] || null;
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
        return stores[name] || null;
      },
    };
    unbound.metro.stores = stores;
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

  return { state, unbound, React, ReactNative, Dispatcher, emitAppState, emitFluxAppState, emitRtcState };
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

const flush = () => new Promise((r) => setTimeout(r, 20));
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
    await flush();

    assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
    assert.equal(env.state.routeType, 'speaker');
    plugin.stop();
  } finally {
    if (prevUnbound === undefined) delete globalThis.unbound;
    else globalThis.unbound = prevUnbound;
  }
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
  await flush();

  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  plugin.stop();
});

test('recovers if iOS audio session resets route back to receiver shortly after foregrounding', async () => {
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
  await flush();
  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);

  // Simulate iOS AudioSessionModeManager reverting route back to receiver after 80ms
  await wait(80);
  env.state.routeType = 'receiver';
  env.state.nativeRouteType = 'Receiver';

  // Wait for 200ms retry wave to run
  await wait(180);
  assert.deepEqual(env.state.toggleSpeakerCalls, [true, true]);
  assert.equal(env.state.routeType, 'speaker');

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
  await flush();
  assert.deepEqual(env.state.toggleSpeakerCalls, []);

  // Turn off respectExternalAudio in storage and re-enter Discord
  env.unbound.storage.getBucket(manifest.id).set('respectExternalAudio', false);
  env.emitAppState('background');
  env.emitAppState('active');
  await flush();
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
  await flush();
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
  await flush();
  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);

  plugin.stop();
});

test('stop() unsubscribes every AppState and Dispatcher listener with zero leaks', () => {
  const env = createMockEnv({ version: '1.x', initialAppState: 'active' });
  const plugin = loadLikeUnboundV1(env);

  plugin.start();
  assert.equal(env.state.appStateListeners.size, 1);
  assert.equal(env.state.fluxListeners.get('APP_STATE_UPDATE')?.size, 1);
  assert.equal(env.state.fluxListeners.get('RTC_CONNECTION_STATE')?.size, 1);

  plugin.stop();
  assert.equal(env.state.appStateListeners.size, 0);
  assert.equal(env.state.fluxListeners.get('APP_STATE_UPDATE')?.size, 0);
  assert.equal(env.state.fluxListeners.get('RTC_CONNECTION_STATE')?.size, 0);
});

test('getSettingsPanel renders a React element without crashing', () => {
  const env = createMockEnv({ version: '1.x', initialAppState: 'active', inVoice: true, voiceChannelId: '777' });
  const plugin = loadLikeUnboundV1(env);
  plugin.start();

  const el = plugin.getSettingsPanel();
  assert.ok(el && el.$$typeof === 'mock-element');
  assert.equal(typeof el.type, 'function');
  const tree = el.type();
  assert.ok(tree && tree.$$typeof === 'mock-element');

  plugin.stop();
});

test('handles APP_STATE_UPDATE active even when RN AppState.currentState lags behind', async () => {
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

  // Dispatch Flux APP_STATE_UPDATE('active') while AppState.currentState is still 'background'
  env.Dispatcher.dispatch({ type: 'APP_STATE_UPDATE', state: 'active' });
  await flush();

  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  plugin.stop();
});

test('manual Switch to Speakerphone Now button forces toggleSpeaker(true) even if route cache says speaker', async () => {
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
  await flush();

  assert.deepEqual(env.state.toggleSpeakerCalls, [true]);
  plugin.stop();
});
