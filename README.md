# Always Speakerphone

Unbound plugin for Discord iOS that flips voice calls back to speakerphone whenever I open or return to Discord while I'm in a call.

Discord's own route switching only tries to turn on speakerphone once when you first join a server voice or stage channel - it ignores DM and Group DM calls, and it doesn't do anything when you switch back into Discord mid-call. This watches app foregrounding and voice connection state and calls Discord's native `AudioRoutePicker.toggleSpeaker(true)` with a short retry wave (`0ms`, `200ms`, `600ms`, `1200ms`) in case iOS resets the audio session right after foregrounding.

## Install

In Discord on iOS: **Settings -> Unbound -> Plugins -> +**, then paste:

```
https://raw.githubusercontent.com/platberlitz/unbound-always-speakerphone/main/manifest.json
```

## Settings

Open the plugin's gear icon in Unbound -> Plugins:

- **Switch on entering Discord** (default ON) - switches to speakerphone whenever Discord comes back to the foreground during a voice call.
- **Switch on joining voice calls** (default ON) - also switches when connecting to DM, Group DM, or server voice calls.
- **Respect Bluetooth & wired headphones** (default ON) - leaves AirPods, Bluetooth headsets, and wired headphones alone instead of hijacking them. Turn it off if you really want speakerphone no matter what's plugged in.

There's also a status readout and a **Switch to Speakerphone Now** button at the bottom of the panel to check what Discord's audio route looks like on device.

## Compatibility

Written as a plain static `manifest.json` + `index.js` pair with no build step, targeting both Unbound `v0.5.3` and Unbound `v1.x` on Discord iOS.

Note: I've only verified the plugin lifecycle, event handling, and Discord store contracts with mock tests so far - I haven't run it on an iPhone yet.
