// SPDX-License-Identifier: GPL-3.0-or-later
//
// Trackpad gestures, following the fingers like on a Mac.
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SwipeTracker from 'resource:///org/gnome/shell/ui/swipeTracker.js';
import {Mode} from './mission.js';

const MODES = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
// Two fingers stay with the apps, for zooming a page or a picture.
const PINCH_FINGERS = 3;
// How far the fingers must close or spread, relative to where they started.
const PINCH_IN = 0.78;
const PINCH_OUT = 1.3;

/**
 * One vertical swipe runs from App Exposé (-1) through the desktop (0) to
 * Mission Control (1), under the fingers. Pinching opens Apps, spreading shows
 * the desktop.
 */
export class Gestures {
    // GNOME's own three-finger swipe up would open its overview, so it is switched off.
    constructor({mission, apps, desktop}) {
        this._mission = mission;
        this._apps = apps;
        this._desktop = desktop;

        const {_swipeTracker: stock} = Main.overview;
        this._stock = stock;
        if (stock)
            stock.enabled = false;

        const params = {allowDrag: false, allowScroll: false, phase: Clutter.EventPhase.CAPTURE};
        this._vertical = new SwipeTracker.SwipeTracker(global.stage, Clutter.Orientation.VERTICAL, MODES,
            {...params, name: 'Mac Spaces vertical'});
        this._vertical.connect('begin', tracker => this._begin(tracker));
        this._vertical.connect('update', (_t, progress) => this._update(progress));
        this._vertical.connect('end', (_t, duration, target) => this._end(duration, target));

        // The shell's own tracker switches desktops, but not while Mission Control is up.
        this._sideways = new SwipeTracker.SwipeTracker(global.stage, Clutter.Orientation.HORIZONTAL,
            Shell.ActionMode.OVERVIEW, {...params, name: 'Mac Spaces sideways'});
        this._sideways.connect('begin', tracker => {
            if (this._mission.mode === Mode.MISSION)
                tracker.confirmSwipe(global.stage.width, [-1, 0, 1], 0, 0);
        });
        this._sideways.connect('end', (_t, _duration, target) => {
            if (target)
                this._mission.switchBy(Math.sign(target));
        });

        global.stage.connectObject('event::touchpad', (_s, event) => this._onTouchpad(event), this);
    }

    /** Hands the gestures back to GNOME. */
    destroy() {
        global.stage.disconnectObject(this);
        this._vertical.destroy();
        this._sideways.destroy();
        if (this._stock)
            this._stock.enabled = true;
    }

    // A new swipe starts from what is on screen, so it can also close what is open.
    _begin(tracker) {
        const {mode} = this._mission;
        this._side = {[Mode.MISSION]: 1, [Mode.EXPOSE]: -1}[mode] ?? 0;
        const now = this._side * this._mission.progress;
        if (this._side)
            this._mission.begin(mode);
        const points = this._side > 0 ? [0, 1] : this._side < 0 ? [-1, 0] : [-1, 0, 1];
        tracker.confirmSwipe(global.stage.height, points, now, Math.round(now));
    }

    // The direction is only known once the fingers have moved; then the right view opens.
    _update(progress) {
        if (!this._side) {
            if (progress === 0)
                return;
            this._side = Math.sign(progress);
            if (this._desktop.isOpen)
                this._desktop.restore(false);
            if (!this._mission.begin(this._side > 0 ? Mode.MISSION : Mode.EXPOSE)) {
                this._side = 0;
                return;
            }
        }
        this._mission.setProgress(progress * this._side);
    }

    // The tracker has decided from distance and speed where the swipe should end.
    _end(duration, target) {
        if (this._side)
            this._mission.finish(target * this._side > 0 ? 1 : 0, Math.max(duration, 120));
        this._side = 0;
    }

    // Clutter has no tracker for pinches, so these events are followed by hand.
    _onTouchpad(event) {
        if (event.type() !== Clutter.EventType.TOUCHPAD_PINCH ||
            event.get_touchpad_gesture_finger_count() < PINCH_FINGERS)
            return Clutter.EVENT_PROPAGATE;
        const phase = event.get_gesture_phase();
        if (phase === Clutter.TouchpadGesturePhase.BEGIN)
            this._pinched = false;
        else if (phase === Clutter.TouchpadGesturePhase.UPDATE && !this._pinched)
            this._pinched = this.pinch(event.get_gesture_pinch_scale());
        return Clutter.EVENT_STOP;
    }

    /** Acts on a pinch of `scale`; returns whether it went far enough. */
    pinch(scale) {
        if (scale > PINCH_IN && scale < PINCH_OUT)
            return false;
        // Not over the lock screen, a menu or a dialog.
        if ((Main.actionMode & MODES) === 0 && !this._apps.isOpen)
            return true;
        if (scale <= PINCH_IN) {
            if (this._desktop.isOpen) {
                this._desktop.restore();
            } else if (!this._apps.isOpen) {
                this._mission.destroy();
                this._apps.open();
            }
        } else if (this._apps.isOpen) {
            this._apps.close();
        } else if (this._mission.isOpen) {
            this._mission.close();
        } else {
            this._desktop.show();
        }
        return true;
    }
}
