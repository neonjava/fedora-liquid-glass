// SPDX-License-Identifier: GPL-3.0-or-later
//
// Entry point: creates every part, takes over GNOME's overview and offers
// the same actions over D-Bus for the Dock's Apps icon and custom shortcuts.
import Gio from 'gi://Gio';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {AppsPanel} from './apps.js';
import {Gestures} from './gestures.js';
import {DockMagnifier} from './magnify.js';
import {Island, routeToIsland} from './island.js';
import {MissionControl, Mode} from './mission.js';
import {ShowDesktop} from './showDesktop.js';
import {TrafficLights} from './trafficLights.js';
import {Widgets} from './widgets.js';

// The actions other programs can call, for example with gdbus.
const IFACE = `<node><interface name="io.github.neonjava.MacSpaces">
<method name="MissionControl"/><method name="AppExpose"/><method name="Apps"/><method name="ShowDesktop"/>
</interface></node>`;

export default class MacSpacesExtension extends Extension {
    enable() {
        this._apps = new AppsPanel();
        this._desktop = new ShowDesktop();
        this._mission = new MissionControl({onType: text => this._apps.open(text), getExtras: () => [this._island?.actor, this._widgets?.layer]});
        this._gestures = new Gestures({mission: this._mission, apps: this._apps, desktop: this._desktop});

        this._magnifier = new DockMagnifier();
        this._lights = new TrafficLights(`${this.path}/icons`);

        // Everything that opens GNOME's overview (the Super key, the Dock, shortcuts) gets the Mac one.
        this._injections = new InjectionManager();
        this._island = new Island();
        routeToIsland(this._injections, this._island);
        this._widgets = new Widgets(this._injections);
        const self = this;
        this._injections.overrideMethod(Main.overview, 'show', original => function (state = ControlsState.WINDOW_PICKER) {
            if (Main.layoutManager._startingUp || Main.sessionMode.isLocked)
                original.call(this, state);
            else if (state === ControlsState.APP_GRID)
                self.Apps();
            else
                self.MissionControl();
        });
        this._injections.overrideMethod(Main.overview, 'toggle', original => function () {
            if (this.visible)
                original.call(this);
            else
                this.show();
        });

        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._dbus.export(Gio.DBus.session, '/io/github/neonjava/MacSpaces');

        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                this._closeAll();
        }, this);
    }

    disable() {
        Main.sessionMode.disconnectObject(this);
        this._dbus.unexport();
        this._dbus = null;
        this._injections.clear();
        this._injections = null;
        this._closeAll();
        this._widgets.destroy();
        this._widgets = null;
        this._island.destroy();
        this._island = null;
        this._magnifier.destroy();
        this._magnifier = null;
        this._lights.destroy();
        this._lights = null;
        this._gestures.destroy();
        this._gestures = null;
        this._mission = null;
        this._apps = null;
        this._desktop = null;
    }

    // Everything back to the plain desktop, without animations.
    _closeAll() {
        this._mission.destroy();
        this._apps.close(false);
        this._desktop.restore(false);
    }

    // The methods below are the D-Bus interface as well. Each closes the others first.
    MissionControl() {
        this._apps.close();
        this._desktop.restore(false);
        this._mission.toggle(Mode.MISSION);
    }

    AppExpose() {
        this._apps.close();
        this._desktop.restore(false);
        this._mission.toggle(Mode.EXPOSE);
    }

    Apps() {
        this._mission.destroy();
        this._apps.toggle();
    }

    ShowDesktop() {
        this._mission.destroy();
        this._apps.close();
        this._desktop.toggle();
    }
}
