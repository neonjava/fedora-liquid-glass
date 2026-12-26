// SPDX-License-Identifier: GPL-3.0-or-later
//
// Entry point: creates every part and offers
// the same actions over D-Bus for the Dock's Apps icon and custom shortcuts.
import Gio from 'gi://Gio';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {AppsPanel} from './apps.js';

// The actions other programs can call, for example with gdbus.
const IFACE = `<node><interface name="io.github.neonjava.MacSpaces">
<method name="Apps"/>
</interface></node>`;

export default class MacSpacesExtension extends Extension {
    enable() {
        this._apps = new AppsPanel();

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
        this._closeAll();
        this._apps = null;
    }

    // Everything back to the plain desktop, without animations.
    _closeAll() {
        this._apps.close(false);
    }

    // The methods below are the D-Bus interface as well.
    Apps() {
        this._apps.toggle();
    }
}
