// SPDX-License-Identifier: GPL-3.0-or-later
//
// Show Desktop: windows slide to the screen's sides, as when spreading the
// fingers on a Mac trackpad.
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Length of the slide in milliseconds.
const DURATION = 320;
// How much of each window stays in view at the screen's edge.
const PEEK = 10;

/** Slides the windows to the screen's sides, and back once one is needed. */
export class ShowDesktop {
    constructor() {
        this._moved = new Map();
    }

    get isOpen() {
        return this._moved.size > 0;
    }

    // Only the pictures of the windows move; the windows keep their real place.
    show() {
        if (this.isOpen)
            return;
        const workspace = global.workspace_manager.get_active_workspace();
        for (const actor of global.get_window_actors()) {
            const win = actor.get_meta_window();
            if (!win || win.minimized || win.is_override_redirect() || !win.located_on_workspace(workspace) ||
                win.skip_taskbar)
                continue;
            const monitor = Main.layoutManager.monitors[win.get_monitor()];
            if (!monitor)
                continue;
            const frame = win.get_frame_rect();
            const left = frame.x + frame.width / 2 < monitor.x + monitor.width / 2;
            const x = left ? monitor.x - frame.width + PEEK : monitor.x + monitor.width - PEEK;
            this._moved.set(actor, actor.connect('destroy', () => this._moved.delete(actor)));
            actor.ease({
                translation_x: x - frame.x, opacity: 150, duration: DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
        if (!this.isOpen)
            return;
        global.display.connectObject(
            'notify::focus-window', () => global.display.focus_window && this.restore(),
            'window-created', () => this.restore(), this);
        global.workspace_manager.connectObject('active-workspace-changed', () => this.restore(), this);
        // A click on what is left of a window brings them all back.
        global.stage.connectObject('captured-event', (_s, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS) {
                const target = global.stage.get_event_actor(event);
                if ([...this._moved.keys()].some(a => a.contains(target))) {
                    this.restore();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        }, this);
    }

    /** Brings the windows back, at once when `animate` is false. */
    restore(animate = true) {
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        global.stage.disconnectObject(this);
        for (const [actor, id] of this._moved) {
            actor.disconnect(id);
            actor.ease({
                translation_x: 0, opacity: 255, duration: animate ? DURATION : 0,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
        this._moved.clear();
    }

    toggle() {
        if (this.isOpen)
            this.restore();
        else
            this.show();
    }
}
