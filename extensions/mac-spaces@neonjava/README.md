# Mac Spaces

The GNOME Shell 50 extension behind Fedora Liquid Glass. The main
[README](../../README.md) shows what it does and how to install it.

| File | What it does |
| --- | --- |
| `extension.js` | Starts every part, replaces GNOME's overview, offers the actions over D-Bus |
| `mission.js` | Mission Control and App Exposé |
| `apps.js` | The Apps panel |
| `gestures.js` | Three-finger swipes and pinches |
| `showDesktop.js` | Show Desktop |
| `magnify.js` | Dock magnification, for Dash to Dock |
| `island.js` | The Dynamic Island |
| `trafficLights.js` | Mac window buttons for apps that draw their own |
| `widgets.js` | The clock, calendar and weather on the desktop |
| `util.js` | Shared helpers |

It works without the other extensions too: with no Dash to Dock there is no
magnification, and with no Liquid Glass the Apps panel is plain dark.

Any action can be bound to a key or a script:

```sh
gdbus call --session --dest org.gnome.Shell \
    --object-path /io/github/neonjava/MacSpaces \
    --method io.github.neonjava.MacSpaces.MissionControl
```

The others are `AppExpose`, `Apps` and `ShowDesktop`.
