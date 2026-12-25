(() => {
  'use strict';

  var PLUGIN_ID = 'platberlitz.always-speakerphone';
  var WAVE_DELAYS_MS = [150, 500, 1200];
  var DEDUPE_WINDOW_MS = 250;
  var MAX_LOGS = 8;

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
  var lastAppState = null;
  var lastVoiceChannelId = null;
  var recentLogs = [];
  var lastRawNativeRoute = null;

  var cachedStores = null;
  var cachedRN = null;
  var cachedDispatcher = null;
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

  function getDispatcher() {
    if (cachedDispatcher) return cachedDispatcher;
    var ub = getUnbound();
    if (ub && ub.metro && ub.metro.common && ub.metro.common.Dispatcher) {
      cachedDispatcher = ub.metro.common.Dispatcher;
      return cachedDispatcher;
    }
    if (ub && ub.flux && ub.flux.Dispatcher) {
      cachedDispatcher = ub.flux.Dispatcher;
      return cachedDispatcher;
    }
    if (ub && ub.metro && typeof ub.metro.findByProps === 'function') {
      try {
        var found = ub.metro.findByProps('dispatch', 'subscribe');
        if (found) {
          cachedDispatcher = found;
          return cachedDispatcher;
        }
      } catch (_) {}
    }
    return null;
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

  function findStore(name, fallbackProps) {
    var ub = getUnbound();
    if (!ub) return null;

    if (ub.flux && typeof ub.flux.getStore === 'function') {
      try {
        var fluxStore = ub.flux.getStore(name);
        if (fluxStore) return fluxStore;
      } catch (_) {}
    }

    if (ub.metro && ub.metro.stores && ub.metro.stores[name]) {
      return ub.metro.stores[name];
    }

    if (ub.metro && typeof ub.metro.findStore === 'function') {
      try {
        var exact = ub.metro.findStore(name, { short: false });
        if (exact) return exact;
      } catch (_) {}
      try {
        var shortName = name.replace(/Store$/, '');
        var shortStore = ub.metro.findStore(shortName);
        if (shortStore) return shortStore;
      } catch (_) {}
    }

    if (ub.metro && typeof ub.metro.findByStoreName === 'function') {
      try {
        var byName = ub.metro.findByStoreName(name);
        if (byName) return byName;
      } catch (_) {}
    }

    if (fallbackProps && fallbackProps.length > 0) {
      var byProps = findByPropsSafe.apply(null, fallbackProps);
      if (byProps) return byProps;
    }

    return null;
  }

  function getStores() {
    if (!cachedStores) {
      cachedStores = {
        RTCConnectionStore: findStore('RTCConnectionStore', ['isConnected', 'getChannelId', 'getMediaSessionId']),
        SelectedChannelStore: findStore('SelectedChannelStore', ['getVoiceChannelId', 'getChannelId']),
        AudioRouteStore: findStore('AudioRouteStore', ['getCurrentRouteType', 'getMultipleRoutesAvailable']) || findByPropsSafe('getCurrentRouteType'),
        AppStateStore: findStore('AppStateStore'),
      };
    } else {
      if (!cachedStores.RTCConnectionStore) cachedStores.RTCConnectionStore = findStore('RTCConnectionStore', ['isConnected', 'getChannelId', 'getMediaSessionId']);
      if (!cachedStores.SelectedChannelStore) cachedStores.SelectedChannelStore = findStore('SelectedChannelStore', ['getVoiceChannelId', 'getChannelId']);
      if (!cachedStores.AudioRouteStore) cachedStores.AudioRouteStore = findStore('AudioRouteStore', ['getCurrentRouteType', 'getMultipleRoutesAvailable']) || findByPropsSafe('getCurrentRouteType');
      if (!cachedStores.AppStateStore) cachedStores.AppStateStore = findStore('AppStateStore');
    }
    return cachedStores;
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
    }

    return getCurrentAudioRoute().then(function (route) {
      if (expectedToken !== null && expectedToken !== waveToken) {
        return { switched: false, reason: 'cancelled' };
      }
      if (!force) {
        if (!running) return { switched: false, reason: 'stopped' };
        if (!isAppActive()) return { switched: false, reason: 'not-active' };
        if (!isInVoice()) return { switched: false, reason: 'not-in-voice' };
      }

      if (!force && route === 'speaker') {
        addLog(reasonTag + ': already speaker');
        return { switched: false, reason: 'already-speaker', route: route };
      }

      if (!force && route === 'unknown') {
        addLog(reasonTag + ': route unknown (skip)');
        return { switched: false, reason: 'route-unknown-skip', route: route };
      }

      var respectExternal = !force && getSetting('respectExternalAudio');
      if (respectExternal && (route === 'bluetooth' || route === 'wired')) {
        addLog(reasonTag + ': keep ' + route);
        return { switched: false, reason: 'external-audio', route: route };
      }

      try {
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
    if (now - lastWaveAt < DEDUPE_WINDOW_MS && pendingTimers.length > 0) {
      return;
    }

    clearPendingTimers();
    lastWaveAt = now;
    var token = waveToken;
    var settled = false;

    for (var i = 0; i < WAVE_DELAYS_MS.length; i++) {
      (function (delay) {
        var runAttempt = function () {
          if (!running || settled || token !== waveToken) return;
          applySpeakerphoneOnce({
            force: false,
            token: token,
            reasonTag: reasonTag || 'wave',
          }).then(function (res) {
            if (!res || token !== waveToken) return;
            // Once we explicitly switched to speakerphone OR saw Bluetooth/wired to respect,
            // stop the wave immediately so we never double-toggle AudioRoutePicker.toggleSpeaker!
            if (res.switched || res.reason === 'external-audio') {
              settled = true;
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

  function handleAppStateChange(nextState) {
    if (!running || typeof nextState !== 'string') return;
    var prevState = lastAppState;
    lastAppState = nextState;

    if (nextState === 'active') {
      if (prevState !== 'active' && getSetting('enabledOnForeground') && isInVoice()) {
        scheduleSpeakerphoneWave('fg');
      }
    } else {
      clearPendingTimers();
    }
  }

  function handleFluxAppStateUpdate(action) {
    if (!action || typeof action.state !== 'string') return;
    handleAppStateChange(action.state);
  }

  function handleRtcConnectionState(action) {
    if (!running) return;
    var state = action && action.state;

    if (state === 'DISCONNECTED') {
      lastVoiceChannelId = null;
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

      var _status = ReactLib.useState(function () {
        var stores = getStores();
        return {
          inVoice: isInVoice(),
          route: getStoreAudioRoute(),
          storeFound: Boolean(stores.AudioRouteStore),
          emitterFound: Boolean(getNativeAudioRouteEmitter()),
          rawNative: lastRawNativeRoute,
          hasPicker: Boolean(getAudioRoutePicker() && typeof getAudioRoutePicker().toggleSpeaker === 'function'),
          logs: recentLogs.slice(),
          note: '',
        };
      });
      var status = _status[0];
      var setStatus = _status[1];

      function refreshStatus(noteText) {
        var stores = getStores();
        var voiceNow = isInVoice();
        var pickerNow = Boolean(getAudioRoutePicker() && typeof getAudioRoutePicker().toggleSpeaker === 'function');
        var storeFoundNow = Boolean(stores.AudioRouteStore);
        var emitterFoundNow = Boolean(getNativeAudioRouteEmitter());
        getCurrentAudioRoute().then(function (route) {
          setStatus({
            inVoice: voiceNow,
            route: route,
            storeFound: storeFoundNow,
            emitterFound: emitterFoundNow,
            rawNative: lastRawNativeRoute,
            hasPicker: pickerNow,
            logs: recentLogs.slice(),
            note: typeof noteText === 'string' ? noteText : '',
          });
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
            'STATUS (v1.0.1)'
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 14, color: '#DBDEE1', marginBottom: 3 } },
            'In voice call: ' + (status.inVoice ? 'Yes' : 'No')
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 14, color: '#DBDEE1', marginBottom: 3 } },
            'Detected audio route: ' + status.route + (status.rawNative ? ' (raw: ' + status.rawNative + ')' : '')
          ),
          ReactLib.createElement(
            Text,
            { style: { fontSize: 14, color: '#DBDEE1', marginBottom: 3 } },
            'Route store / emitter: ' + (status.storeFound ? 'Store OK' : 'No store') + ' / ' + (status.emitterFound ? 'Emitter OK' : 'No emitter')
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
      cachedDispatcher = null;
      cachedNativeEmitter = null;
      nativeEmitterSearched = false;
      lastAppState = readAppState();
      lastVoiceChannelId = getActiveVoiceChannelId();
      addLog('started');

      var rn = getReactNative();
      if (rn && rn.AppState && typeof rn.AppState.addEventListener === 'function') {
        try {
          var sub = rn.AppState.addEventListener('change', handleAppStateChange);
          if (sub && typeof sub.remove === 'function') {
            cleanupFns.push(function () {
              try {
                sub.remove();
              } catch (_) {}
            });
          } else if (typeof rn.AppState.removeEventListener === 'function') {
            cleanupFns.push(function () {
              try {
                rn.AppState.removeEventListener('change', handleAppStateChange);
              } catch (_) {}
            });
          }
        } catch (_) {}
      }

      var dispatcher = getDispatcher();
      if (dispatcher && typeof dispatcher.subscribe === 'function') {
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
      lastAppState = null;
      lastVoiceChannelId = null;
      cachedStores = null;
      cachedRN = null;
      cachedDispatcher = null;
      cachedNativeEmitter = null;
      nativeEmitterSearched = false;
    },

    getSettingsPanel: function getSettingsPanel() {
      return createSettingsPanel();
    },
  };
})()
