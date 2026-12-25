(() => {
  'use strict';

  var PLUGIN_ID = 'platberlitz.always-speakerphone';
  var PLUGIN_VERSION = '1.0.2';
  var WAVE_DELAYS_MS = [150, 500, 1200, 2200];
  var FOREGROUND_GUARD_MS = 4500;
  var SWITCH_COOLDOWN_MS = 700;
  var DEDUPE_WINDOW_MS = 250;
  var MAX_LOGS = 10;

  var DEFAULT_SETTINGS = {
    enabledOnForeground: true,
    enabledOnVoiceJoin: true,
    respectExternalAudio: true,
  };

  var memorySettings = {
    enabledOnForeground: DEFAULT_SETTINGS.enabledOnForeground,
    enabledOnVoiceJoin: DEFAULT_SETTINGS.enabledOnVoiceJoin,
    respectExternalAudio: DEFAULT_SETTINGS.respectExternalAudio,
  };

  var running = false;
  var cleanupFns = [];
  var pendingTimers = [];
  var waveToken = 0;
  var lastWaveAt = 0;
  var lastSwitchAt = 0;
  var foregroundGuardUntil = 0;
  var lastAppState = null;
  var appStateEventCount = 0;
  var lastVoiceChannelId = null;
  var recentLogs = [];
  var lastRawNativeRoute = null;

  var cachedStores = null;
  var cachedRN = null;
  var cachedNativeEmitter = null;
  var nativeEmitterSearched = false;

  function addLog(message) {
    try {
      var now = new Date();
      var hh = String(now.getHours());
      var mm = String(now.getMinutes());
      var ss = String(now.getSeconds());
      if (hh.length < 2) hh = '0' + hh;
      if (mm.length < 2) mm = '0' + mm;
      if (ss.length < 2) ss = '0' + ss;
      recentLogs.unshift(hh + ':' + mm + ':' + ss + ' ' + message);
      if (recentLogs.length > MAX_LOGS) {
        recentLogs.length = MAX_LOGS;
      }
    } catch (_) {}
  }

  function getGlobal() {
    if (typeof globalThis !== 'undefined') return globalThis;
    if (typeof window !== 'undefined') return window;
    if (typeof global !== 'undefined') return global;
    return {};
  }

  function getUnbound() {
    try {
      if (typeof unbound !== 'undefined' && unbound) return unbound;
    } catch (_) {}
    var g = getGlobal();
    return g.unbound || null;
  }

  function getReact() {
    try {
      if (typeof React !== 'undefined' && React) return React;
    } catch (_) {}
    var ub = getUnbound();
    if (ub && ub.metro && ub.metro.common && ub.metro.common.React) {
      return ub.metro.common.React;
    }
    var g = getGlobal();
    return g.React || null;
  }

  function getReactNative() {
    if (cachedRN) return cachedRN;
    var ub = getUnbound();
    if (ub && ub.metro && ub.metro.common && ub.metro.common.ReactNative) {
      cachedRN = ub.metro.common.ReactNative;
      return cachedRN;
    }
    var g = getGlobal();
    if (g.ReactNative) {
      cachedRN = g.ReactNative;
      return cachedRN;
    }
    if (ub && ub.metro && typeof ub.metro.findByProps === 'function') {
      try {
        var found = ub.metro.findByProps('AppState', 'NativeModules');
        if (found) {
          cachedRN = found;
          return cachedRN;
        }
      } catch (_) {}
    }
    return null;
  }

  function unwrapModule(mod, expectedMethod) {
    if (!mod) return null;
    if (expectedMethod && typeof mod[expectedMethod] === 'function') return mod;
    if (mod.default && (!expectedMethod || typeof mod.default[expectedMethod] === 'function')) {
      return mod.default;
    }
    return mod;
  }

  function findByPropsSafe() {
    var ub = getUnbound();
    if (!ub || !ub.metro || typeof ub.metro.findByProps !== 'function') return null;
    try {
      return ub.metro.findByProps.apply(ub.metro, arguments) || null;
    } catch (_) {
      return null;
    }
  }

  function getFluxStoresList(seedStore) {
    var ub = getUnbound();

    // 1. Walk prototype chain of a known live Flux store (like AudioRouteStore) to reach Store.getAll()
    if (seedStore && seedStore.constructor) {
      var ctor = seedStore.constructor;
      for (var depth = 0; depth < 6 && ctor; depth++) {
        try {
          if (typeof ctor.getAll === 'function') {
            var allFromSeed = ctor.getAll();
            if (Array.isArray(allFromSeed) && allFromSeed.length > 0) return allFromSeed;
          }
        } catch (_) {}
        try {
          ctor = Object.getPrototypeOf(ctor);
        } catch (_) {
          ctor = null;
        }
      }
    }

    // 2. Check unbound.flux.Store.getAll()
    if (ub && ub.flux && ub.flux.Store && typeof ub.flux.Store.getAll === 'function') {
      try {
        var allFromUb = ub.flux.Store.getAll();
        if (Array.isArray(allFromUb) && allFromUb.length > 0) return allFromUb;
      } catch (_) {}
    }

    // 3. Check Metro for the Flux package exporting Store
    var fluxPkg = findByPropsSafe('Store', 'Dispatcher') || findByPropsSafe('Store', 'useStateFromStores');
    if (fluxPkg && fluxPkg.Store && typeof fluxPkg.Store.getAll === 'function') {
      try {
        var allFromPkg = fluxPkg.Store.getAll();
        if (Array.isArray(allFromPkg) && allFromPkg.length > 0) return allFromPkg;
      } catch (_) {}
    }

    return null;
  }

  function getStoreName(store) {
    if (!store) return '';
    try {
      if (typeof store.getName === 'function') {
        var n = store.getName();
        if (typeof n === 'string' && n) return n;
      }
    } catch (_) {}
    try {
      if (store.constructor && typeof store.constructor.displayName === 'string') {
        return store.constructor.displayName;
      }
    } catch (_) {}
    return '';
  }

  function findStoreFromList(allStores, name, predicate) {
    if (!Array.isArray(allStores)) return null;
    for (var i = 0; i < allStores.length; i++) {
      var s = allStores[i];
      if (!s) continue;
      if (getStoreName(s) === name) return s;
    }
    if (typeof predicate === 'function') {
      for (var j = 0; j < allStores.length; j++) {
        var candidate = allStores[j];
        try {
          if (candidate && predicate(candidate)) return candidate;
        } catch (_) {}
      }
    }
    return null;
  }

  function findStoreDirect(name, expectedMethod, fallbackProps) {
    var ub = getUnbound();
    if (!ub) return null;

    if (ub.flux && typeof ub.flux.getStore === 'function') {
      try {
        var fluxStore = unwrapModule(ub.flux.getStore(name), expectedMethod);
        if (fluxStore && (!expectedMethod || typeof fluxStore[expectedMethod] === 'function')) {
          return fluxStore;
        }
      } catch (_) {}
    }

    if (ub.metro && ub.metro.stores && ub.metro.stores[name]) {
      var mapped = unwrapModule(ub.metro.stores[name], expectedMethod);
      if (mapped && (!expectedMethod || typeof mapped[expectedMethod] === 'function')) {
        return mapped;
      }
    }

    if (ub.metro && typeof ub.metro.findStore === 'function') {
      try {
        var exact = unwrapModule(ub.metro.findStore(name, { short: false }), expectedMethod);
        if (exact && (!expectedMethod || typeof exact[expectedMethod] === 'function')) {
          return exact;
        }
      } catch (_) {}
      try {
        var shortName = name.replace(/Store$/, '');
        var shortStore = unwrapModule(ub.metro.findStore(shortName), expectedMethod);
        if (shortStore && (!expectedMethod || typeof shortStore[expectedMethod] === 'function')) {
          return shortStore;
        }
      } catch (_) {}
    }

    if (ub.metro && typeof ub.metro.findByStoreName === 'function') {
      try {
        var byName = unwrapModule(ub.metro.findByStoreName(name), expectedMethod);
        if (byName && (!expectedMethod || typeof byName[expectedMethod] === 'function')) {
          return byName;
        }
      } catch (_) {}
    }

    if (fallbackProps && fallbackProps.length > 0) {
      var byProps = unwrapModule(findByPropsSafe.apply(null, fallbackProps), expectedMethod);
      if (byProps && (!expectedMethod || typeof byProps[expectedMethod] === 'function')) {
        return byProps;
      }
    }

    return null;
  }

  function getStores() {
    if (!cachedStores) {
      cachedStores = {
        AudioRouteStore: null,
        RTCConnectionStore: null,
        SelectedChannelStore: null,
        VoiceStateStore: null,
        AppStateStore: null,
      };
    }

    if (!cachedStores.AudioRouteStore) {
      cachedStores.AudioRouteStore =
        findStoreDirect('AudioRouteStore', 'getCurrentRouteType', ['getCurrentRouteType', 'getMultipleRoutesAvailable']) ||
        unwrapModule(findByPropsSafe('getCurrentRouteType'), 'getCurrentRouteType');
    }

    var allStores = null;
    if (
      !cachedStores.RTCConnectionStore ||
      !cachedStores.SelectedChannelStore ||
      !cachedStores.VoiceStateStore ||
      !cachedStores.AppStateStore ||
      !cachedStores.AudioRouteStore
    ) {
      allStores = getFluxStoresList(cachedStores.AudioRouteStore);
    }

    if (!cachedStores.AudioRouteStore && allStores) {
      cachedStores.AudioRouteStore = findStoreFromList(allStores, 'AudioRouteStore', function (s) {
        return typeof s.getCurrentRouteType === 'function';
      });
    }

    if (!cachedStores.RTCConnectionStore) {
      cachedStores.RTCConnectionStore =
        findStoreFromList(allStores, 'RTCConnectionStore', function (s) {
          return typeof s.getRTCConnection === 'function' || (typeof s.isConnected === 'function' && typeof s.getChannelId === 'function' && typeof s.getState === 'function');
        }) ||
        findStoreDirect('RTCConnectionStore', 'isConnected', ['isConnected', 'getChannelId', 'getRTCConnection']) ||
        findStoreDirect('RTCConnectionStore', 'isConnected', ['isConnected', 'getChannelId', 'getState']);
    }

    if (!cachedStores.SelectedChannelStore) {
      cachedStores.SelectedChannelStore =
        findStoreFromList(allStores, 'SelectedChannelStore', function (s) {
          return typeof s.getVoiceChannelId === 'function';
        }) ||
        findStoreDirect('SelectedChannelStore', 'getVoiceChannelId', ['getVoiceChannelId', 'getChannelId']) ||
        unwrapModule(findByPropsSafe('getVoiceChannelId'), 'getVoiceChannelId');
    }

    if (!cachedStores.VoiceStateStore) {
      cachedStores.VoiceStateStore =
        findStoreFromList(allStores, 'VoiceStateStore', function (s) {
          return typeof s.isCurrentClientInVoiceChannel === 'function' || typeof s.getCurrentClientVoiceChannelId === 'function';
        }) ||
        findStoreDirect('VoiceStateStore', 'isCurrentClientInVoiceChannel', ['isCurrentClientInVoiceChannel']) ||
        unwrapModule(findByPropsSafe('isCurrentClientInVoiceChannel'), 'isCurrentClientInVoiceChannel');
    }

    if (!cachedStores.AppStateStore) {
      cachedStores.AppStateStore =
        findStoreFromList(allStores, 'AppStateStore', function (s) {
          return getStoreName(s) === 'AppStateStore';
        }) ||
        findStoreDirect('AppStateStore', 'getState', null);
    }

    return cachedStores;
  }

  function getDispatchers() {
    var list = [];
    function pushUnique(d) {
      if (!d || typeof d.subscribe !== 'function') return;
      for (var i = 0; i < list.length; i++) {
        if (list[i] === d) return;
      }
      list.push(d);
    }

    var stores = getStores();
    if (stores.AudioRouteStore && stores.AudioRouteStore._dispatcher) pushUnique(stores.AudioRouteStore._dispatcher);
    if (stores.RTCConnectionStore && stores.RTCConnectionStore._dispatcher) pushUnique(stores.RTCConnectionStore._dispatcher);
    if (stores.SelectedChannelStore && stores.SelectedChannelStore._dispatcher) pushUnique(stores.SelectedChannelStore._dispatcher);
    if (stores.VoiceStateStore && stores.VoiceStateStore._dispatcher) pushUnique(stores.VoiceStateStore._dispatcher);

    var ub = getUnbound();
    if (ub && ub.metro && ub.metro.common && ub.metro.common.Dispatcher) {
      pushUnique(ub.metro.common.Dispatcher);
    }
    if (ub && ub.flux && ub.flux.Dispatcher) {
      pushUnique(ub.flux.Dispatcher);
    }
    if (list.length === 0) {
      var found = findByPropsSafe('dispatch', 'subscribe');
      pushUnique(found);
    }
    return list;
  }

  function getSetting(key) {
    var fallback = DEFAULT_SETTINGS[key];
    var ub = getUnbound();
    if (ub && ub.storage) {
      try {
        if (typeof ub.storage.getBucket === 'function') {
          var bucket = ub.storage.getBucket(PLUGIN_ID);
          if (bucket && typeof bucket.get === 'function') {
            var v1Val = bucket.get(key, fallback);
            if (typeof v1Val === 'boolean') return v1Val;
          }
        }
      } catch (_) {}
      try {
        if (typeof ub.storage.get === 'function') {
          var v0Val = ub.storage.get(PLUGIN_ID, key, fallback);
          if (typeof v0Val === 'boolean') return v0Val;
        }
      } catch (_) {}
    }
    return typeof memorySettings[key] === 'boolean' ? memorySettings[key] : fallback;
  }

  function setSetting(key, value) {
    var boolVal = Boolean(value);
    memorySettings[key] = boolVal;
    var ub = getUnbound();
    if (ub && ub.storage) {
      try {
        if (typeof ub.storage.getBucket === 'function') {
          var bucket = ub.storage.getBucket(PLUGIN_ID);
          if (bucket && typeof bucket.set === 'function') {
            bucket.set(key, boolVal);
            return;
          }
        }
      } catch (_) {}
      try {
        if (typeof ub.storage.set === 'function') {
          ub.storage.set(PLUGIN_ID, key, boolVal);
          return;
        }
      } catch (_) {}
    }
  }

  function getAudioRoutePicker() {
    var rn = getReactNative();
    if (!rn || !rn.NativeModules) return null;
    return rn.NativeModules.AudioRoutePicker || null;
  }

  function getNativeAudioRouteEmitter() {
    if (cachedNativeEmitter) return cachedNativeEmitter;
    var rn = getReactNative();
    if (rn) {
      if (rn.TurboModuleRegistry && typeof rn.TurboModuleRegistry.get === 'function') {
        try {
          var mod = rn.TurboModuleRegistry.get('NativeAudioRouteEmitterModule');
          if (mod) {
            cachedNativeEmitter = mod;
            return mod;
          }
        } catch (_) {}
      }
      if (rn.NativeModules && rn.NativeModules.NativeAudioRouteEmitterModule) {
        cachedNativeEmitter = rn.NativeModules.NativeAudioRouteEmitterModule;
        return cachedNativeEmitter;
      }
    }
    if (!nativeEmitterSearched) {
      nativeEmitterSearched = true;
      var byMetro = findByPropsSafe('getCurrentRoute', 'addListener');
      if (byMetro && typeof byMetro.getCurrentRoute === 'function') {
        cachedNativeEmitter = byMetro;
        return cachedNativeEmitter;
      }
    }
    return null;
  }

  function normalizeRoute(raw) {
    if (!raw || typeof raw !== 'string') return 'unknown';
    var lower = raw.toLowerCase();
    if (lower === 'speaker' || lower.indexOf('speaker') !== -1) return 'speaker';
    if (lower === 'bluetooth' || lower.indexOf('bluetooth') !== -1) return 'bluetooth';
    if (lower === 'wired' || lower.indexOf('headphone') !== -1 || lower.indexOf('headset') !== -1 || lower.indexOf('wired') !== -1) return 'wired';
    if (lower === 'receiver' || lower.indexOf('receiver') !== -1 || lower.indexOf('earpiece') !== -1) return 'receiver';
    return 'unknown';
  }

  function getStoreAudioRoute() {
    var stores = getStores();
    var audioRouteStore = stores.AudioRouteStore;
    if (audioRouteStore && typeof audioRouteStore.getCurrentRouteType === 'function') {
      try {
        return normalizeRoute(audioRouteStore.getCurrentRouteType());
      } catch (_) {}
    }
    return 'unknown';
  }

  function getCurrentAudioRoute() {
    var emitter = getNativeAudioRouteEmitter();
    if (emitter && typeof emitter.getCurrentRoute === 'function') {
      try {
        var maybePromise = emitter.getCurrentRoute();
        if (maybePromise && typeof maybePromise.then === 'function') {
          return maybePromise.then(
            function (result) {
              var rawStr = result && typeof result.routeType === 'string' ? result.routeType : (typeof result === 'string' ? result : null);
              lastRawNativeRoute = rawStr;
              var routeFromNative = normalizeRoute(rawStr);
              if (routeFromNative !== 'unknown') return routeFromNative;
              return getStoreAudioRoute();
            },
            function () {
              return getStoreAudioRoute();
            }
          );
        }
        var directRaw = maybePromise && typeof maybePromise.routeType === 'string' ? maybePromise.routeType : (typeof maybePromise === 'string' ? maybePromise : null);
        lastRawNativeRoute = directRaw;
        var directRoute = normalizeRoute(directRaw);
        if (directRoute !== 'unknown') return Promise.resolve(directRoute);
      } catch (_) {}
    }
    return Promise.resolve(getStoreAudioRoute());
  }

  function getActiveVoiceChannelId() {
    var stores = getStores();
    var rtc = stores.RTCConnectionStore;
    if (rtc) {
      try {
        if (typeof rtc.getChannelId === 'function') {
          var rtcChannel = rtc.getChannelId();
          if (rtcChannel) return rtcChannel;
        }
      } catch (_) {}
    }
    var selected = stores.SelectedChannelStore;
    if (selected) {
      try {
        if (typeof selected.getVoiceChannelId === 'function') {
          var voiceChannel = selected.getVoiceChannelId();
          if (voiceChannel) return voiceChannel;
        }
      } catch (_) {}
    }
    var vs = stores.VoiceStateStore;
    if (vs) {
      try {
        if (typeof vs.getCurrentClientVoiceChannelId === 'function') {
          var clientChannel = vs.getCurrentClientVoiceChannelId();
          if (clientChannel) return clientChannel;
        }
      } catch (_) {}
    }
    return null;
  }

  function isInVoice() {
    var stores = getStores();
    var rtc = stores.RTCConnectionStore;
    if (rtc) {
      try {
        if (typeof rtc.isConnected === 'function' && rtc.isConnected()) return true;
      } catch (_) {}
      try {
        if (typeof rtc.getChannelId === 'function' && rtc.getChannelId()) return true;
      } catch (_) {}
    }
    var selected = stores.SelectedChannelStore;
    if (selected) {
      try {
        if (typeof selected.getVoiceChannelId === 'function' && selected.getVoiceChannelId()) return true;
      } catch (_) {}
    }
    var vs = stores.VoiceStateStore;
    if (vs) {
      try {
        if (typeof vs.isCurrentClientInVoiceChannel === 'function' && vs.isCurrentClientInVoiceChannel()) return true;
      } catch (_) {}
      try {
        if (typeof vs.getCurrentClientVoiceChannelId === 'function' && vs.getCurrentClientVoiceChannelId()) return true;
      } catch (_) {}
    }
    // Last-resort fallback only when none of the three voice stores could be located:
    // Discord's AudioRouteStore holds a live non-unknown route only while connected to voice.
    if (!rtc && !selected && !vs) {
      var routeFromStore = getStoreAudioRoute();
      if (routeFromStore !== 'unknown') return true;
    }
    return false;
  }

  function readAppState() {
    var rn = getReactNative();
    if (rn && rn.AppState && typeof rn.AppState.currentState === 'string') {
      return rn.AppState.currentState;
    }
    var stores = getStores();
    if (stores.AppStateStore && typeof stores.AppStateStore.getState === 'function') {
      try {
        var state = stores.AppStateStore.getState();
        if (typeof state === 'string') return state;
      } catch (_) {}
    }
    return null;
  }

  function isAppActive() {
    if (lastAppState === 'active') return true;
    if (lastAppState === 'background' || lastAppState === 'inactive') return false;
    var state = readAppState();
    if (state === null) return true;
    return state === 'active';
  }

  function clearPendingTimers() {
    waveToken += 1;
    for (var i = 0; i < pendingTimers.length; i++) {
      try {
        clearTimeout(pendingTimers[i]);
      } catch (_) {}
    }
    pendingTimers = [];
  }

  function applySpeakerphoneOnce(options) {
    var force = Boolean(options && options.force);
    var reasonTag = (options && options.reasonTag) || 'check';
    var expectedToken = options && typeof options.token === 'number' ? options.token : null;

    var picker = getAudioRoutePicker();
    if (!picker || typeof picker.toggleSpeaker !== 'function') {
      addLog(reasonTag + ': picker missing');
      return Promise.resolve({ switched: false, reason: 'picker-missing' });
    }

    if (!force) {
      if (!running) return Promise.resolve({ switched: false, reason: 'stopped' });
      if (!isAppActive()) return Promise.resolve({ switched: false, reason: 'not-active' });
      if (!isInVoice()) return Promise.resolve({ switched: false, reason: 'not-in-voice' });
      if (Date.now() - lastSwitchAt < SWITCH_COOLDOWN_MS) {
        return Promise.resolve({ switched: false, reason: 'cooldown' });
      }
    }

    return getCurrentAudioRoute().then(function (route) {
      if (expectedToken !== null && expectedToken !== waveToken) {
        return { switched: false, reason: 'cancelled' };
      }
      if (!force) {
        if (!running) return { switched: false, reason: 'stopped' };
        if (!isAppActive()) return { switched: false, reason: 'not-active' };
        if (!isInVoice()) return { switched: false, reason: 'not-in-voice' };
        if (Date.now() - lastSwitchAt < SWITCH_COOLDOWN_MS) {
          return { switched: false, reason: 'cooldown', route: route };
        }
      }

      if (!force && route === 'speaker') {
        return { switched: false, reason: 'already-speaker', route: route };
      }

      if (!force && route === 'unknown') {
        return { switched: false, reason: 'route-unknown-skip', route: route };
      }

      var respectExternal = !force && getSetting('respectExternalAudio');
      if (respectExternal && (route === 'bluetooth' || route === 'wired')) {
        addLog(reasonTag + ': keep ' + route);
        return { switched: false, reason: 'external-audio', route: route };
      }

      try {
        lastSwitchAt = Date.now();
        picker.toggleSpeaker(true);
        addLog(reasonTag + ': ' + route + ' -> speaker');
        return { switched: true, reason: 'switched', route: route };
      } catch (_) {
        addLog(reasonTag + ': toggleSpeaker error');
        return { switched: false, reason: 'native-error', route: route };
      }
    });
  }

  function scheduleSpeakerphoneWave(reasonTag) {
    if (!running) return;
    if (!isAppActive() || !isInVoice()) return;

    var now = Date.now();
    foregroundGuardUntil = now + FOREGROUND_GUARD_MS;

    if (now - lastWaveAt < DEDUPE_WINDOW_MS && pendingTimers.length > 0) {
      return;
    }

    clearPendingTimers();
    lastWaveAt = now;
    var token = waveToken;

    for (var i = 0; i < WAVE_DELAYS_MS.length; i++) {
      (function (delay) {
        var runAttempt = function () {
          if (!running || token !== waveToken) return;
          applySpeakerphoneOnce({
            force: false,
            token: token,
            reasonTag: reasonTag || 'wave',
          }).then(function (res) {
            if (!res || token !== waveToken) return;
            if (res.reason === 'external-audio') {
              clearPendingTimers();
            }
          });
        };

        if (delay === 0) {
          runAttempt();
        } else {
          var id = setTimeout(runAttempt, delay);
          pendingTimers.push(id);
        }
      })(WAVE_DELAYS_MS[i]);
    }
  }

  function handleAudioRouteStoreChange() {
    if (!running) return;
    if (!isAppActive() || !isInVoice()) return;
    if (Date.now() > foregroundGuardUntil) return;

    var route = getStoreAudioRoute();
    if (route === 'receiver') {
      applySpeakerphoneOnce({ force: false, reasonTag: 'route-drop' });
    } else if (!getSetting('respectExternalAudio') && (route === 'bluetooth' || route === 'wired')) {
      applySpeakerphoneOnce({ force: false, reasonTag: 'route-drop' });
    }
  }

  function handleAppStateChange(nextState, sourceTag) {
    if (!running || typeof nextState !== 'string') return;
    var prevState = lastAppState;
    lastAppState = nextState;
    appStateEventCount += 1;

    if (nextState === 'active') {
      if (prevState !== 'active') {
        var voiceNow = isInVoice();
        addLog('fg(' + (sourceTag || 'rn') + '): voice=' + (voiceNow ? 'yes' : 'no'));
        if (getSetting('enabledOnForeground') && voiceNow) {
          scheduleSpeakerphoneWave('fg');
        }
      }
    } else {
      clearPendingTimers();
      foregroundGuardUntil = 0;
    }
  }

  function handleFluxAppStateUpdate(action) {
    if (!action || typeof action.state !== 'string') return;
    handleAppStateChange(action.state, 'flux');
  }

  function handleRtcConnectionState(action) {
    if (!running) return;
    var state = action && action.state;

    if (state === 'DISCONNECTED') {
      lastVoiceChannelId = null;
      foregroundGuardUntil = 0;
      clearPendingTimers();
      return;
    }

    var currentChannelId = (action && action.channelId) || getActiveVoiceChannelId();
    var connected = state === 'RTC_CONNECTED' || isInVoice();

    if (connected && currentChannelId) {
      var changedCall = currentChannelId !== lastVoiceChannelId;
      lastVoiceChannelId = currentChannelId;
      if (changedCall && getSetting('enabledOnVoiceJoin') && isAppActive()) {
        scheduleSpeakerphoneWave('join');
      }
    } else if (!isInVoice()) {
      lastVoiceChannelId = null;
      foregroundGuardUntil = 0;
      clearPendingTimers();
    }
  }

  function createSettingsPanel() {
    var ReactLib = getReact();
    var rn = getReactNative();
    if (!ReactLib || !rn) return null;

    var ScrollView = rn.ScrollView || rn.View;
    var View = rn.View;
    var Text = rn.Text;
    var TouchableOpacity = rn.TouchableOpacity || rn.Pressable || rn.View;

    if (!View || !Text) return null;

    function SettingsView() {
      var _onFg = ReactLib.useState(function () { return getSetting('enabledOnForeground'); });
      var enabledOnForeground = _onFg[0];
      var setEnabledOnForeground = _onFg[1];

      var _onJoin = ReactLib.useState(function () { return getSetting('enabledOnVoiceJoin'); });
      var enabledOnVoiceJoin = _onJoin[0];
      var setEnabledOnVoiceJoin = _onJoin[1];

      var _respect = ReactLib.useState(function () { return getSetting('respectExternalAudio'); });
      var respectExternalAudio = _respect[0];
      var setRespectExternalAudio = _respect[1];

      function buildStatusSnapshot(route, noteText) {
        var stores = getStores();
        var picker = getAudioRoutePicker();
        return {
          inVoice: isInVoice(),
          voiceChannelId: getActiveVoiceChannelId(),
          route: route,
          rawNative: lastRawNativeRoute,
          storesSummary:
            'RTC:' + (stores.RTCConnectionStore ? 'OK' : 'No') +
            ' Sel:' + (stores.SelectedChannelStore ? 'OK' : 'No') +
            ' Voice:' + (stores.VoiceStateStore ? 'OK' : 'No') +
            ' Route:' + (stores.AudioRouteStore ? 'OK' : 'No'),
          appStateInfo: (lastAppState || readAppState() || '?') + ' (events: ' + appStateEventCount + ')',
          hasPicker: Boolean(picker && typeof picker.toggleSpeaker === 'function'),
          logs: recentLogs.slice(),
          note: typeof noteText === 'string' ? noteText : '',
        };
      }

      var _status = ReactLib.useState(function () {
        return buildStatusSnapshot(getStoreAudioRoute(), '');
      });
      var status = _status[0];
      var setStatus = _status[1];

      function refreshStatus(noteText) {
        getCurrentAudioRoute().then(function (route) {
          setStatus(buildStatusSnapshot(route, noteText));
        });
      }

      ReactLib.useEffect(function () {
        refreshStatus('');
      }, []);

      function renderToggleRow(title, subtitle, value, onToggle) {
        return ReactLib.createElement(
          TouchableOpacity,
          {
            activeOpacity: 0.7,
            onPress: onToggle,
            style: {
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingVertical: 14,
              paddingHorizontal: 14,
              marginBottom: 10,
              borderRadius: 12,
              backgroundColor: 'rgba(128, 132, 142, 0.14)',
            },
          },
          ReactLib.createElement(
            View,
            { style: { flex: 1, paddingRight: 12 } },
            ReactLib.createElement(
              Text,
              { style: { fontSize: 16, fontWeight: '600', color: '#F2F3F5', marginBottom: 4 } },
              title
            ),
            ReactLib.createElement(
              Text,
              { style: { fontSize: 13, color: '#B5BAC1', lineHeight: 18 } },
              subtitle
            )
          ),
          ReactLib.createElement(
            View,
            {
              style: {
                minWidth: 52,
                paddingVertical: 6,
                paddingHorizontal: 12,
                borderRadius: 999,
                alignItems: 'center',
                backgroundColor: value ? '#23A55A' : '#4E5058',
              },
            },
            ReactLib.createElement(
              Text,
              { style: { fontSize: 12, fontWeight: '700', color: '#FFFFFF' } },
              value ? 'ON' : 'OFF'
            )
          )
        );
      }

      return ReactLib.createElement(
        ScrollView,
        { style: { flex: 1 }, contentContainerStyle: { padding: 16 } },
        renderToggleRow(
          'Switch on entering Discord',
          'Turn on speakerphone whenever you open or return to Discord while already in a voice call.',
          enabledOnForeground,
          function () {
            var next = !enabledOnForeground;
            setSetting('enabledOnForeground', next);
            setEnabledOnForeground(next);
          }
        ),
        renderToggleRow(
          'Switch on joining voice calls',
          'Also switch to speakerphone when connecting to DM, Group DM, or server voice calls.',
          enabledOnVoiceJoin,
          function () {
            var next = !enabledOnVoiceJoin;
            setSetting('enabledOnVoiceJoin', next);
            setEnabledOnVoiceJoin(next);
          }
        ),
        renderToggleRow(
          'Respect Bluetooth & wired headphones',
          'Leave AirPods, Bluetooth headsets, and wired headphones alone instead of forcing speakerphone.',
          respectExternalAudio,
          function () {
            var next = !respectExternalAudio;
            setSetting('respectExternalAudio', next);
            setRespectExternalAudio(next);
          }
        ),
        ReactLib.createElement(
          View,
          {
            style: {
              padding: 14,
              marginTop: 6,
              marginBottom: 12,
              borderRadius: 12,
              backgroundColor: 'rgba(128, 132, 142, 0.10)',
            },
          },
          ReactLib.createElement(
            Text,
            { style: { fontSize: 13, fontWeight: '700', color: '#B5BAC1', marginBottom: 6 } },
            'STATUS (v' + PLUGIN_VERSION + ')'
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 14, color: '#DBDEE1', marginBottom: 3 } },
            'In voice call: ' + (status.inVoice ? 'Yes' : 'No') + (status.voiceChannelId ? ' (' + status.voiceChannelId + ')' : '')
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 14, color: '#DBDEE1', marginBottom: 3 } },
            'Detected audio route: ' + status.route + (status.rawNative ? ' (raw: ' + status.rawNative + ')' : '')
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 13, color: '#DBDEE1', marginBottom: 3 } },
            'Stores: ' + status.storesSummary
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 13, color: '#DBDEE1', marginBottom: 3 } },
            'AppState: ' + status.appStateInfo
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 14, color: '#DBDEE1' } },
            'iOS AudioRoutePicker: ' + (status.hasPicker ? 'Available' : 'Not found')
          ),
          status.logs && status.logs.length > 0
            ? ReactLib.createElement(
                Text,
                { style: { fontSize: 12, color: '#949BA4', marginTop: 8, lineHeight: 17 } },
                'Recent:\n' + status.logs.join('\n')
              )
            : null,
          status.note
            ? ReactLib.createElement(
                Text,
                { style: { fontSize: 13, color: '#5865F2', marginTop: 8 } },
                status.note
              )
            : null
        ),
        ReactLib.createElement(
          TouchableOpacity,
          {
            activeOpacity: 0.75,
            onPress: function () {
              applySpeakerphoneOnce({ force: true, reasonTag: 'manual' }).then(function (res) {
                var msg = res && res.switched
                  ? 'Called toggleSpeaker(true).'
                  : 'Result: ' + (res && res.reason ? res.reason : 'no change');
                refreshStatus(msg);
              });
            },
            style: {
              paddingVertical: 14,
              paddingHorizontal: 16,
              borderRadius: 12,
              alignItems: 'center',
              backgroundColor: '#5865F2',
            },
          },
          ReactLib.createElement(
            Text,
            { style: { fontSize: 15, fontWeight: '700', color: '#FFFFFF' } },
            'Switch to Speakerphone Now'
          )
        )
      );
    }

    return ReactLib.createElement(SettingsView, null);
  }

  return {
    start: function start() {
      if (running) return;
      running = true;
      cachedStores = null;
      cachedRN = null;
      cachedNativeEmitter = null;
      nativeEmitterSearched = false;
      lastSwitchAt = 0;
      foregroundGuardUntil = 0;
      appStateEventCount = 0;
      lastAppState = readAppState();
      lastVoiceChannelId = getActiveVoiceChannelId();
      addLog('started (v' + PLUGIN_VERSION + ')');

      var rn = getReactNative();
      if (rn && rn.AppState && typeof rn.AppState.addEventListener === 'function') {
        try {
          var appStateHandler = function (next) {
            handleAppStateChange(next, 'rn');
          };
          var sub = rn.AppState.addEventListener('change', appStateHandler);
          if (sub && typeof sub.remove === 'function') {
            cleanupFns.push(function () {
              try {
                sub.remove();
              } catch (_) {}
            });
          } else if (typeof rn.AppState.removeEventListener === 'function') {
            cleanupFns.push(function () {
              try {
                rn.AppState.removeEventListener('change', appStateHandler);
              } catch (_) {}
            });
          }
        } catch (_) {}
      }

      var dispatchers = getDispatchers();
      for (var d = 0; d < dispatchers.length; d++) {
        (function (dispatcher) {
          try {
            dispatcher.subscribe('APP_STATE_UPDATE', handleFluxAppStateUpdate);
            cleanupFns.push(function () {
              try {
                dispatcher.unsubscribe('APP_STATE_UPDATE', handleFluxAppStateUpdate);
              } catch (_) {}
            });
          } catch (_) {}

          try {
            dispatcher.subscribe('RTC_CONNECTION_STATE', handleRtcConnectionState);
            cleanupFns.push(function () {
              try {
                dispatcher.unsubscribe('RTC_CONNECTION_STATE', handleRtcConnectionState);
              } catch (_) {}
            });
          } catch (_) {}
        })(dispatchers[d]);
      }

      var stores = getStores();
      if (stores.AudioRouteStore && typeof stores.AudioRouteStore.addChangeListener === 'function') {
        try {
          stores.AudioRouteStore.addChangeListener(handleAudioRouteStoreChange);
          cleanupFns.push(function () {
            try {
              if (typeof stores.AudioRouteStore.removeChangeListener === 'function') {
                stores.AudioRouteStore.removeChangeListener(handleAudioRouteStoreChange);
              }
            } catch (_) {}
          });
        } catch (_) {}
      }

      if (getSetting('enabledOnForeground') && isAppActive() && isInVoice()) {
        scheduleSpeakerphoneWave('start');
      }
    },

    stop: function stop() {
      running = false;
      clearPendingTimers();
      for (var i = 0; i < cleanupFns.length; i++) {
        try {
          cleanupFns[i]();
        } catch (_) {}
      }
      cleanupFns = [];
      lastWaveAt = 0;
      lastSwitchAt = 0;
      foregroundGuardUntil = 0;
      lastAppState = null;
      lastVoiceChannelId = null;
      cachedStores = null;
      cachedRN = null;
      cachedNativeEmitter = null;
      nativeEmitterSearched = false;
    },

    getSettingsPanel: function getSettingsPanel() {
      return createSettingsPanel();
    },
  };
})()
