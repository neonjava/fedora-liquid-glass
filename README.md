# Fedora Liquid Glass

A Fedora GNOME desktop that looks and works like macOS: a glass Dock, Mission
Control under three fingers, a Dynamic Island, the app's menus in the menu bar,
glass widgets and red, yellow and green window buttons.

![The desktop](docs/images/desktop.jpg)

## Install

You need Fedora with **GNOME 50** on Wayland (Fedora 44). Check with
`gnome-shell --version`.

```sh
git clone https://github.com/neonjava/fedora-liquid-glass.git
cd fedora-liquid-glass
./install.sh
```

Then log out and in again. The script asks for your password only if Fedora
packages are missing. Everything else goes into your home folder, and your old
settings are saved first.

To go back to the desktop you had:

```sh
./uninstall.sh
```

## What you get

### Mission Control

Swipe up with three fingers, or press <kbd>Super</kbd>. It follows your fingers,
so you can stop halfway or turn back. Drag a window onto a desktop at the top to
move it there, or onto another screen. The × on a window closes it. Add desktops
with +, or just type to search apps.

![Mission Control](docs/images/mission-control.jpg)

| Gesture | Key | What it does |
| --- | --- | --- |
| 3 fingers up | <kbd>Super</kbd> | Mission Control |
| 3 fingers down | | The windows of the current app (App Exposé) |
| 3 fingers left or right | | Next or previous desktop |
| Pinch with 3 or more fingers | <kbd>Super</kbd>+<kbd>A</kbd> | Apps |
| Spread 3 or more fingers | | Show the desktop |
| | <kbd>Super</kbd>+<kbd>Space</kbd> | Search |

### Dynamic Island

The black pill shows the song that is playing, volume and brightness, and your
notifications. Click a song for its controls, or a notification to open it.

![The island with music, the player, the volume and a notification](docs/images/island.jpg)

### Dock and Apps

A low glass Dock whose icons grow under the pointer. Windows shrink into it with
the genie effect.

![Dock magnification](docs/images/dock.jpg)

![The Apps panel](docs/images/apps.jpg)

### Widgets

A glass clock, this month and the weather, on the desktop below your windows.
Drag one to move it, and it lines up with the others. Click one to open its app.
Right-click the desktop and choose **Widgets** to show or hide them.

For the weather, pick your city once in GNOME Weather.

![The clock, calendar and weather widgets](docs/images/widgets.jpg)

### Window buttons

Some apps paint their own grey buttons and ignore every theme. Those of Claude,
Brave, Chrome, Chromium, VS Code, Zed and Kiro are covered by Mac ones.

![Before and after](docs/images/window-buttons.png)

To add another app, measure where its buttons are and add a line to `APPS` in
[`trafficLights.js`](extensions/mac-spaces@neonjava/trafficLights.js).

## How it fits together

| Folder | What is in it |
| --- | --- |
| [`extensions/mac-spaces@neonjava`](extensions/mac-spaces@neonjava) | The GNOME Shell extension written for this project |
| [`patches`](patches) | A small change to Liquid Glass that lowers its CPU use |
| [`config`](config) | Settings for the Dock, the glass and the menu bar |
| [`install.sh`](install.sh), [`uninstall.sh`](uninstall.sh) | Set everything up, and undo it |

The themes, icons and other extensions are the work of others. The installer
downloads them from their authors at fixed versions and checks them, so nothing
is copied here. See [CREDITS.md](CREDITS.md) for who made what.

## Good to know

- Your wallpaper stays as it is. The one in the pictures is Apple's and is not
  included.
- App windows are not see-through. Liquid Glass can do it, but there are
  reports of it freezing the desktop, so it is switched off here.
- A full-screen app does not get a desktop of its own, as it would on a Mac.
- For the full menus of apps in the menu bar, also install the
  [Global Menu daemon](https://github.com/Unmade760/orbit-global-menu#installing-the-daemon).
  Without it you get a set of common menu items.
- Blur my Shell and Dash to Panel change the same things and are switched off.
- Something wrong? `journalctl --user -b _COMM=gnome-shell` shows the errors;
  please add them when you open an issue.

## Licence

[GPL-3.0-or-later](LICENSE). Not affiliated with Apple; see
[CREDITS.md](CREDITS.md#trademarks).
