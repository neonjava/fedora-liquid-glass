// SPDX-License-Identifier: GPL-3.0-or-later
//
// Mission Control and App Exposé.
//
// Everything is drawn on one layer under the Dock. A single adjustment runs from
// 0 (the plain desktop) to 1 (fully open); the trackpad moves it by hand and
// finish() animates the rest, so a swipe can be stopped or reversed anywhere.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {RoundedClip, addBelowDock, centeredLabel, clamp, findDock, lerp} from './util.js';

// The strip of desktops along the top, in pixels.
const STRIP_HEIGHT = 158;
const STRIP_MARGIN = 8;
const STRIP_RADIUS = 28;
const STRIP_BLUR = 40;
const THUMB_HEIGHT = 100;
const THUMB_TOP = 22;
const THUMB_GAP = 20;
// Room around and between the spread windows.
const SIDE_MARGIN = 70;
const GAP = 46;
// Even a single window shrinks a little, so it is clear that this is an overview.
const MAX_SCALE = 0.86;
// The pointer has to move this far before a click becomes a drag.
const DRAG_THRESHOLD = 10;
const MAX_DESKTOPS = 16;
// The round × on the corner of the window under the pointer.
const CLOSE_SIZE = 30;
// How long an app gets to close before its window is shown, as it may be asking to save.
const CLOSE_WAIT = 1500;
// Length of the animations in milliseconds.
const DURATION = 280;

export const Mode = {MISSION: 'mission', EXPOSE: 'expose'};

/** Whether a window belongs in the overview: no panels, tooltips or attached dialogs. */
function isShown(win) {
    return !win.skip_taskbar && !win.is_attached_dialog() && !win.is_override_redirect() &&
        win.get_compositor_private();
}

/**
 * Places windows in rows that keep their rough positions, all at one scale.
 * Returns [{item, x, y, scale}] in stage coordinates.
 */
export function spread(items, area, maxScale = MAX_SCALE, gap = GAP) {
    const n = items.length;
    if (!n)
        return [];
    const cx = i => i.rect.x + i.rect.width / 2;
    const cy = i => i.rect.y + i.rect.height / 2;
    let best = null;
    for (let count = 1; count <= n; count++) {
        const perRow = Math.ceil(n / count);
        if (Math.ceil(n / perRow) !== count)
            continue;
        const byY = [...items].sort((a, b) => cy(a) - cy(b) || cx(a) - cx(b));
        const rows = [];
        for (let i = 0; i < n; i += perRow)
            rows.push(byY.slice(i, i + perRow).sort((a, b) => cx(a) - cx(b)));
        const heights = rows.map(r => Math.max(...r.map(i => i.rect.height)));
        let scale = (area.height - gap * (rows.length - 1)) / heights.reduce((a, b) => a + b, 0);
        for (const r of rows) {
            const total = r.reduce((a, i) => a + i.rect.width, 0);
            scale = Math.min(scale, (area.width - gap * (r.length - 1)) / total);
        }
        scale = Math.min(scale, maxScale);
        if (!best || scale > best.scale + 0.01)
            best = {rows, heights, scale};
    }
    const {rows, heights, scale} = best;
    const usedHeight = heights.reduce((a, b) => a + b, 0) * scale + gap * (rows.length - 1);
    const out = [];
    let y = area.y + (area.height - usedHeight) / 2;
    rows.forEach((row, r) => {
        const width = row.reduce((a, i) => a + i.rect.width, 0) * scale + gap * (row.length - 1);
        let x = area.x + (area.width - width) / 2;
        for (const item of row) {
            out.push({
                item, scale, x: Math.round(x),
                y: Math.round(y + (heights[r] - item.rect.height) * scale / 2),
            });
            x += item.rect.width * scale + gap;
        }
        y += heights[r] * scale + gap;
    });
    return out;
}

/** Whether a point of the stage is on a monitor, or on anything else with these four values. */
function contains({x, y, width, height}, px, py) {
    return px >= x && px < x + width && py >= y && py < y + height;
}

/** The window's picture, with its attached dialogs, in an actor the size of its frame. */
function windowPicture(win) {
    const box = new St.Widget();
    fillPicture(box, win);
    return box;
}

/** Draws the picture, again when the window has got another size. */
function fillPicture(box, win) {
    const frame = win.get_frame_rect();
    box.destroy_all_children();
    box.set_size(frame.width, frame.height);
    const add = w => {
        const actor = w.get_compositor_private();
        if (!actor)
            return;
        const buffer = w.get_buffer_rect();
        box.add_child(new Clutter.Clone({
            source: actor, x: buffer.x - frame.x, y: buffer.y - frame.y,
        }));
        w.foreach_transient(t => {
            if (t.is_attached_dialog())
                add(t);
            return true;
        });
    };
    add(win);
}

/** Draws the overview and handles the mouse and keyboard while it is open. */
export class MissionControl {
    /**
     * onType(text) is called when the user starts typing, to search apps.
     * getExtras() returns the actors that belong to the desktop, if there are any: the island and the widgets.
     */
    constructor({onType, getExtras}) {
        this._onType = onType;
        this._getExtras = getExtras;
        this._root = null;
        this._items = [];
        this._wm = global.workspace_manager;
        this._tracker = Shell.WindowTracker.get_default();
    }

    get isOpen() {
        return this._root !== null;
    }

    get mode() {
        return this._root ? this._mode : null;
    }

    /** How far it is open, from 0 to 1. */
    get progress() {
        return this._adjustment?.value ?? 0;
    }

    /** For keys and clicks: opens with an animation, or closes when open already. */
    toggle(mode = Mode.MISSION) {
        if (this._root && !this._closing) {
            this.close();
            return;
        }
        this.begin(mode);
        this.finish(1);
    }

    /** Builds everything at progress 0; the gesture or finish() moves it on. */
    begin(mode) {
        if (this._root) {
            this._adjustment.remove_transition('value');
            this._closing = false;
            return true;
        }
        // A window is being moved or resized.
        if (global.display.is_grabbed())
            return false;
        this._grab = Main.pushModal(global.stage, {actionMode: Shell.ActionMode.OVERVIEW});
        this._mode = mode;
        this._closing = false;
        this._backgrounds = [];
        this._strip = null;
        this._thumbs = [];

        this._root = new St.Widget({
            name: 'mac-spaces', reactive: true, style_class: 'mac-spaces',
            width: global.stage.width, height: global.stage.height,
        });
        // Handled here for all windows: a press sometimes skips the window under
        // the pointer and only reaches this layer.
        this._root.connect('button-press-event', (_a, event) => this._onPress(event));
        this._root.connect('motion-event', (_a, event) => this._onMotion(event));
        this._root.connect('button-release-event', (_a, event) => this._onRelease(event));
        this._root.connect('scroll-event', () => Clutter.EVENT_STOP);
        addBelowDock(this._root);

        this._adjustment = new St.Adjustment({actor: this._root, value: 0, lower: 0, upper: 1});
        this._adjustment.connect('notify::value', () => this._sync());

        const wallpaper = new Meta.BackgroundGroup();
        this._root.add_child(wallpaper);
        for (const monitor of Main.layoutManager.monitors) {
            this._backgrounds.push(new Background.BackgroundManager({
                container: wallpaper, monitorIndex: monitor.index,
            }));
        }
        this._dim = new St.Widget({
            style_class: 'mac-spaces-dim', width: this._root.width, height: this._root.height, opacity: 0,
        });
        this._root.add_child(this._dim);
        // The real menu bar and widgets are covered at once, so a copy of them fades instead.
        const {panelBox} = Main.layoutManager;
        this._panel = new Clutter.Actor();
        for (const source of [panelBox, ...this._getExtras()]) {
            if (source)
                this._panel.add_child(new Clutter.Clone({source, x: source.x, y: source.y}));
        }
        this._root.add_child(this._panel);

        this._windowLayer = new St.Widget({width: this._root.width, height: this._root.height});
        this._root.add_child(this._windowLayer);
        this._outline = new St.Widget({style_class: 'mac-spaces-outline', visible: false});
        this._root.add_child(this._outline);
        this._caption = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, style_class: 'mac-spaces-caption', visible: false,
        });
        this._root.add_child(this._caption);
        this._buildClose();

        if (mode === Mode.MISSION)
            this._buildStrip();
        this._buildWindows();
        this._watch();
        this._sync();
        return true;
    }

    /** Follows the fingers: 0 is the plain desktop, 1 fully open. */
    setProgress(value) {
        if (this._root)
            this._adjustment.value = clamp(value, 0, 1);
    }

    /** Runs on to fully open (1) or closed (0). */
    finish(target, duration = DURATION) {
        if (!this._root)
            return;
        this._closing = target === 0;
        if (this._closing)
            this._setHover(null);
        this._adjustment.remove_transition('value');
        if (this._adjustment.value === target) {
            if (this._closing)
                this._destroy();
            return;
        }
        this._adjustment.ease(target, {
            duration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (target === 0)
                    this._destroy();
            },
        });
    }

    /** Closes with an animation, bringing `win` to the front when one was picked. */
    close(win = null) {
        if (!this._root || this._closing)
            return;
        if (win) {
            const item = this._items.find(i => i.win === win);
            if (item)
                this._windowLayer.set_child_above_sibling(item.actor, null);
            if (win.minimized)
                win.unminimize();
            this._ownFocusChange = true;
            Main.activateWindow(win);
        }
        this.finish(0);
    }

    /** Closes at once, without an animation. */
    destroy() {
        this._destroy();
    }

    _destroy() {
        if (!this._root)
            return;
        const root = this._root;
        this._root = null;
        global.stage.disconnectObject(this);
        global.display.disconnectObject(this);
        this._wm.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._items.forEach(i => i.win.disconnectObject(this));
        for (const id of [this._rebuildId, this._dockId, this._goneId, this._askId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._rebuildId = this._dockId = this._goneId = this._askId = 0;
        this._hovered = null;
        this._backgrounds.forEach(b => b.destroy());
        this._backgrounds = [];
        this._items = [];
        this._thumbs = [];
        this._drag = null;
        this._ownFocusChange = false;
        this._adjustment.remove_transition('value');
        root.destroy();
        this._adjustment = null;
        Main.popModal(this._grab);
        this._grab = null;
    }

    // Listens for whatever should close or redraw the overview while it is open.
    _watch() {
        global.stage.connectObject(
            'key-press-event', (_s, event) => this._onKey(event),
            // Something was picked in the Dock: get out of its way.
            'captured-event', (_s, event) => this._onStageEvent(event), this);
        global.display.connectObject(
            'window-created', () => this._leaveSoon(),
            'notify::focus-window', () => {
                if (!this._ownFocusChange && !this._switching && !this._goneId && global.display.focus_window)
                    this._leaveSoon();
            }, this);
        this._wm.connectObject(
            'active-workspace-changed', () => this._queueRebuild(),
            'notify::n-workspaces', () => this._queueRebuild(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._destroy(), this);
    }

    // Waits a moment before closing, so the click that caused it is handled first.
    _leaveSoon() {
        if (this._dockId || !this._root || this._closing)
            return;
        this._dockId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._dockId = 0;
            this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Clicks in the Dock never reach the overview below it, so they are seen here.
    _onStageEvent(event) {
        if (event.type() === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1) {
            const dock = findDock();
            const target = global.stage.get_event_actor(event);
            if (dock && target && target !== dock && dock.contains(target))
                this._leaveSoon();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Esc closes, the arrows change desktop, and letters or digits search apps.
    _onKey(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        const step = {[Clutter.KEY_Left]: -1, [Clutter.KEY_Right]: 1}[symbol];
        if (step) {
            this.switchBy(step);
            return Clutter.EVENT_STOP;
        }
        const held = Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.SUPER_MASK;
        const char = event.get_key_unicode();
        if ((event.get_state() & held) === 0 && char && /[\p{L}\p{N}]/u.test(char)) {
            this._destroy();
            this._onType(char);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    /** Goes `step` desktops to the right, or to the left when negative. */
    switchBy(step) {
        const next = clamp(this._wm.get_active_workspace_index() + step, 0, this._wm.n_workspaces - 1);
        this._goTo(next);
    }

    _goTo(index) {
        if (index === this._wm.get_active_workspace_index())
            return;
        this._switching = true;
        this._wm.get_workspace_by_index(index)?.activate(global.get_current_time());
    }

    // Desktops

    // Needs GNOME's fixed number of desktops; with dynamic ones empty desktops vanish.
    _addDesktop() {
        if (this._wm.n_workspaces >= MAX_DESKTOPS)
            return;
        this._wm.append_new_workspace(false, global.get_current_time());
        this._saveCount();
    }

    _removeDesktop(index) {
        if (this._wm.n_workspaces <= 1)
            return;
        this._switching = true;
        this._wm.remove_workspace(this._wm.get_workspace_by_index(index), global.get_current_time());
        this._saveCount();
    }

    // Mutter keeps the number of fixed workspaces in this key across logins.
    _saveCount() {
        if (!Meta.prefs_get_dynamic_workspaces()) {
            new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'})
                .set_int('num-workspaces', this._wm.n_workspaces);
        }
    }

    // Several changes in one go (a new desktop, then a switch to it) rebuild once.
    _queueRebuild() {
        if (this._rebuildId || !this._root || this._closing)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            this._rebuild();
            this._switching = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    // Draws the current desktop anew, sliding in from the side it lies on.
    _rebuild() {
        this._setHover(null);
        this._drag = null;
        const before = this._shownIndex;
        this._items.forEach(i => i.win.disconnectObject(this));
        this._windowLayer.destroy_all_children();
        if (this._mode === Mode.MISSION) {
            this._strip.destroy();
            this._buildStrip();
        }
        this._buildWindows();
        this._sync();
        const now = this._wm.get_active_workspace_index();
        if (before !== now) {
            this._windowLayer.translation_x = Math.sign(now - before) * this._root.width * 0.5;
            this._windowLayer.opacity = 0;
            this._windowLayer.ease({
                translation_x: 0, opacity: 255, duration: DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    // The strip with a small picture of every desktop, and a + to add one.
    _buildStrip() {
        const monitor = Main.layoutManager.primaryMonitor;
        const strip = new St.Widget({
            style_class: 'mac-spaces-strip', reactive: true,
            x: monitor.x + STRIP_MARGIN, y: monitor.y + STRIP_MARGIN,
            width: monitor.width - 2 * STRIP_MARGIN, height: STRIP_HEIGHT,
        });
        strip.add_child(this._frost(monitor, strip.width));
        strip.connect('button-release-event', () => Clutter.EVENT_STOP);
        this._strip = strip;
        this._thumbs = [];
        this._root.insert_child_below(strip, this._outline);

        const count = this._wm.n_workspaces;
        const active = this._wm.get_active_workspace_index();
        const room = strip.width - 2 * 100;
        let height = THUMB_HEIGHT;
        let width = Math.round(height * monitor.width / monitor.height);
        if (count * (width + THUMB_GAP) > room) {
            width = Math.floor(room / count) - THUMB_GAP;
            height = Math.round(width * monitor.height / monitor.width);
        }
        let x = Math.round((strip.width - count * width - (count - 1) * THUMB_GAP) / 2);
        for (let i = 0; i < count; i++) {
            this._thumbs.push(this._buildThumb(strip, monitor, i, i === active, x, width, height));
            x += width + THUMB_GAP;
        }

        const add = new St.Button({
            style_class: 'mac-spaces-add', width: 48, height: 48,
            x: strip.width - 82, y: THUMB_TOP + (THUMB_HEIGHT - 48) / 2,
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 20}),
            accessible_name: 'Add desktop',
        });
        add.connect('clicked', () => this._addDesktop());
        strip.add_child(add);
    }

    /** The wallpaper behind the strip, blurred once and cut to the strip's round shape. */
    _frost(monitor, width) {
        const clip = new St.Widget({width, height: STRIP_HEIGHT, clip_to_allocation: true});
        const bg = this._backgrounds[monitor.index]?.backgroundActor;
        if (bg) {
            const blurred = new St.Widget({width, height: STRIP_HEIGHT, clip_to_allocation: true});
            blurred.add_child(new Clutter.Clone({
                source: bg, x: -STRIP_MARGIN, y: -STRIP_MARGIN, width: monitor.width, height: monitor.height,
            }));
            blurred.add_effect(new Shell.BlurEffect({radius: STRIP_BLUR, brightness: 0.75, mode: Shell.BlurMode.ACTOR}));
            clip.add_child(blurred);
        }
        clip.add_effect(new RoundedClip(STRIP_RADIUS));
        return clip;
    }

    // One desktop in the strip: its wallpaper, windows, name and a × to remove it.
    _buildThumb(strip, monitor, index, active, x, width, height) {
        const button = new St.Button({
            style_class: active ? 'mac-spaces-thumb active' : 'mac-spaces-thumb',
            x: x - 3, y: THUMB_TOP - 3, width: width + 6, height: height + 6, track_hover: true,
            accessible_name: `Desktop ${index + 1}`,
        });
        const screen = new St.Widget({
            width: monitor.width, height: monitor.height,
            scale_x: width / monitor.width, scale_y: height / monitor.height,
        });
        const bg = this._backgrounds[monitor.index]?.backgroundActor;
        if (bg)
            screen.add_child(new Clutter.Clone({source: bg, width: monitor.width, height: monitor.height}));
        const windows = global.display.sort_windows_by_stacking(
            this._wm.get_workspace_by_index(index).list_windows()
                .filter(w => isShown(w) && !w.minimized && w.get_monitor() === monitor.index));
        for (const win of windows) {
            const frame = win.get_frame_rect();
            const picture = windowPicture(win);
            picture.set_position(frame.x - monitor.x, frame.y - monitor.y);
            screen.add_child(picture);
        }
        const clip = new St.Widget({width, height, clip_to_allocation: true});
        clip.add_child(screen);
        clip.add_effect(new RoundedClip(11));
        button.set_child(clip);
        button.connect('clicked', () => {
            if (index === this._wm.get_active_workspace_index())
                this.close();
            else
                this._goTo(index);
        });
        strip.add_child(button);

        const label = centeredLabel({
            style_class: 'mac-spaces-desktop-name', text: `Desktop ${index + 1}`,
            x: x - 3, y: THUMB_TOP + height + 10, width: width + 6,
        });
        strip.add_child(label);

        if (this._wm.n_workspaces > 1) {
            const remove = new St.Button({
                style_class: 'mac-spaces-remove', x: x - 11, y: THUMB_TOP - 11, width: 24, height: 24,
                opacity: 0, track_hover: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                accessible_name: `Remove desktop ${index + 1}`,
            });
            remove.connect('clicked', () => this._removeDesktop(index));
            const update = () => remove.ease({
                opacity: button.hover || remove.hover ? 255 : 0, duration: 120,
            });
            button.connect('notify::hover', update);
            remove.connect('notify::hover', update);
            strip.add_child(remove);
        }
        return {index, button};
    }

    // Windows

    // Mission Control shows every window of the desktop. App Exposé shows those of the
    // current app, minimized ones in a row below, and lets the others fade away.
    _buildWindows() {
        this._items = [];
        // The windows that share an area: [{items, area, maxScale, gap, monitor}].
        this._groups = [];
        this._shownIndex = this._wm.get_active_workspace_index();
        const workspace = this._wm.get_active_workspace();
        const visible = global.display.sort_windows_by_stacking(
            workspace.list_windows().filter(w => isShown(w) && !w.minimized));

        if (this._mode === Mode.MISSION) {
            for (const monitor of Main.layoutManager.monitors) {
                const items = visible.filter(w => w.get_monitor() === monitor.index)
                    .map(w => this._addItem(w, monitor));
                const area = this._area(monitor, monitor.index === Main.layoutManager.primaryIndex);
                this._addGroup({items, area, monitor});
            }
            return;
        }

        const app = this._tracker.focus_app;
        const appWindows = new Set(app?.get_windows().filter(isShown) ?? []);
        for (const win of visible.filter(w => !appWindows.has(w))) {
            const item = this._addItem(win, null);
            item.fades = true;
        }
        const monitor = Main.layoutManager.currentMonitor;
        const area = this._area(monitor, false);
        const open = [...appWindows].filter(w => !w.minimized);
        const hidden = [...appWindows].filter(w => w.minimized);
        let top = area;
        if (hidden.length) {
            const low = Math.round(area.height * 0.26);
            top = {...area, height: area.height - low - 60};
            const bottom = {...area, y: area.y + area.height - low, height: low};
            const line = new St.Widget({
                style_class: 'mac-spaces-divider', height: 1,
                x: area.x, y: bottom.y - 24, width: area.width,
            });
            this._windowLayer.add_child(line);
            this._line = line;
            this._addGroup({items: hidden.map(w => this._addItem(w, monitor, true)), area: bottom, maxScale: 0.34, gap: 32});
        } else {
            this._line = null;
        }
        this._addGroup({items: global.display.sort_windows_by_stacking(open).map(w => this._addItem(w, monitor, true)), area: top});
        if (!appWindows.size) {
            const label = centeredLabel({
                style_class: 'mac-spaces-empty', text: 'No open windows',
                x: monitor.x, y: monitor.y + monitor.height / 2 - 20, width: monitor.width,
            });
            this._windowLayer.add_child(label);
        }
    }

    // The space windows are spread in: below the strip or menu bar and above the Dock.
    _area(monitor, withStrip) {
        const work = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const top = withStrip ? monitor.y + STRIP_MARGIN + STRIP_HEIGHT + 34 : work.y + 40;
        // Room for the name under the lowest window, clear of the Dock.
        const dock = findDock();
        let end = work.y + work.height;
        if (dock?.visible && monitor.index === Main.layoutManager.primaryIndex)
            end = Math.min(end, dock.get_transformed_position()[1]);
        return {
            x: monitor.x + SIDE_MARGIN, y: top,
            width: monitor.width - 2 * SIDE_MARGIN, height: end - 48 - top,
        };
    }

    // Adds a window's picture. Without a monitor it is only there to fade out.
    _addItem(win, monitor, titled = false) {
        const frame = win.get_frame_rect();
        const actor = windowPicture(win);
        actor.set_pivot_point(0, 0);
        const item = {
            win, actor, rect: frame, fades: false,
            // A window that is not on screen now grows out of its place instead of flying in.
            fromNothing: win.minimized || !win.located_on_workspace(this._wm.get_active_workspace()),
            from: {x: frame.x, y: frame.y, scale: 1},
            to: {x: frame.x, y: frame.y, scale: 1},
        };
        this._windowLayer.add_child(actor);
        this._items.push(item);
        win.connectObject(
            // Another window gets the focus now, which is no reason to leave.
            'unmanaging', () => this._expectFocusChange(),
            'unmanaged', () => this._removeItem(item),
            'size-changed', () => this._refresh(item),
            'position-changed', () => this._refresh(item), this);
        if (!monitor)
            return item;
        actor.reactive = true;
        actor.track_hover = true;
        actor.connect('notify::hover', () => {
            if (actor.hover)
                this._setHover(item);
            else if (this._hovered === item && !this._overClose())
                this._setHover(null);
        });
        if (titled) {
            item.title = centeredLabel({style_class: 'mac-spaces-title', text: win.title ?? ''});
            this._windowLayer.add_child(item.title);
        }
        return item;
    }

    // The × that closes the window under the pointer; App Exposé has none.
    _buildClose() {
        const button = new St.Button({
            style_class: 'mac-spaces-close', width: CLOSE_SIZE, height: CLOSE_SIZE, track_hover: true,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 15}),
            accessible_name: 'Close window',
        });
        button.connect('clicked', () => this._closeWindow(this._hovered));
        button.connect('notify::hover', () => {
            if (!button.hover && !this._hovered?.actor.hover)
                this._setHover(null);
        });
        // The box keeps the click from the overview below, which would close.
        this._close = new St.Bin({reactive: true, visible: false, child: button});
        this._close.connect('button-release-event', () => Clutter.EVENT_STOP);
        this._root.add_child(this._close);
    }

    // The pointer leaves a window when it moves onto its ×.
    _overClose() {
        const [x, y] = global.get_pointer();
        return this._close.visible && contains(this._close, x, y);
    }

    _closeWindow(item) {
        if (!item)
            return;
        const {win} = item;
        win.delete(global.get_current_time());
        if (this._askId)
            GLib.source_remove(this._askId);
        this._askId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_WAIT, () => {
            this._askId = 0;
            if (this._items.some(i => i.win === win))
                this.close(win);
            return GLib.SOURCE_REMOVE;
        });
    }

    // The focus moves on when a window closes. That is over once the shell is idle again.
    _expectFocusChange() {
        if (this._goneId)
            return;
        this._goneId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._goneId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    // Its window was closed: fade the picture away and let the others use the room.
    _removeItem(item) {
        item.win.disconnectObject(this);
        if (this._hovered === item)
            this._setHover(null);
        if (this._drag?.item === item) {
            this._drag = null;
            this._root.set_child_below_sibling(this._windowLayer, this._strip ?? this._outline);
        }
        this._items = this._items.filter(i => i !== item);
        for (const group of this._groups)
            group.items = group.items.filter(i => i !== item);
        item.title?.destroy();
        item.actor.reactive = false;
        item.actor.ease({opacity: 0, duration: 150, onComplete: () => item.actor.destroy()});
        this._rearrange();
    }

    // The window has moved or got another size, for example on another screen.
    _refresh(item) {
        const frame = item.win.get_frame_rect();
        if (frame.equal(item.rect))
            return;
        item.rect = frame;
        item.from = {x: frame.x, y: frame.y, scale: 1};
        fillPicture(item.actor, item.win);
        if (this._mode === Mode.MISSION) {
            this._strip.destroy();
            this._buildStrip();
        }
        this._rearrange();
    }

    _addGroup(group) {
        this._groups.push(group);
        this._place(group);
    }

    // Finds new places for the windows and lets them glide there.
    _rearrange() {
        this._groups.forEach(group => this._place(group));
        if (this._hovered)
            this._setHover(null);
        if (this._adjustment.value < 1 || this._closing) {
            this._sync();
            return;
        }
        const before = this._items.map(({actor}) => [actor.x, actor.y, actor.scale_x]);
        this._sync();
        this._items.forEach((item, i) => {
            if (item.dragging || item.fades)
                return;
            const [x, y, scale] = before[i];
            const {actor, to} = item;
            actor.set_position(x, y);
            actor.set_scale(scale, scale);
            actor.ease({
                x: to.x, y: to.y, scale_x: to.scale, scale_y: to.scale, duration: 220,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
    }

    // Decides where each window ends up once the overview is fully open.
    _place({items, area, maxScale, gap}) {
        for (const slot of spread(items, area, maxScale, gap)) {
            slot.item.to = {x: slot.x, y: slot.y, scale: slot.scale};
            if (slot.item.fromNothing) {
                const {rect} = slot.item;
                const small = slot.scale * 0.7;
                slot.item.from = {
                    x: slot.x + rect.width * (slot.scale - small) / 2,
                    y: slot.y + rect.height * (slot.scale - small) / 2, scale: small,
                };
            }
        }
    }

    // Draws the state between closed and open that belongs to the current progress.
    _sync() {
        const p = this._adjustment.value;
        this._panel.opacity = 255 * (1 - clamp(p * 1.6, 0, 1));
        this._dim.opacity = this._mode === Mode.EXPOSE ? 255 * p : 0;
        if (this._mode === Mode.MISSION)
            this._strip.translation_y = -(1 - p) * (STRIP_HEIGHT + STRIP_MARGIN);
        if (this._line)
            this._line.opacity = 255 * p;
        for (const item of this._items) {
            const {actor, from, to} = item;
            if (item.dragging)
                continue;
            actor.set_position(lerp(from.x, to.x, p), lerp(from.y, to.y, p));
            const scale = lerp(from.scale, to.scale, p);
            actor.set_scale(scale, scale);
            if (item.fades)
                actor.opacity = 255 * (1 - clamp(p * 1.5, 0, 1));
            else if (item.fromNothing)
                actor.opacity = 255 * p;
            if (item.title) {
                const width = item.rect.width * to.scale;
                item.title.set_position(to.x, to.y + item.rect.height * to.scale + 9);
                item.title.width = width;
                item.title.opacity = 255 * clamp(p * 3 - 2, 0, 1);
            }
        }
    }

    // Outlines the window under the pointer and shows its app icon and title.
    _setHover(item) {
        if (!this._root || (item && (this._adjustment.value < 1 || this._closing || this._drag?.moved)))
            return;
        this._hovered = item;
        this._outline.visible = !!item;
        this._caption.visible = this._close.visible = !!item && this._mode === Mode.MISSION;
        if (!item)
            return;
        const {to, rect, win} = item;
        const [w, h] = [rect.width * to.scale, rect.height * to.scale];
        this._outline.set_position(to.x - 5, to.y - 5);
        this._outline.set_size(w + 10, h + 10);
        this._close.set_position(Math.round(to.x - CLOSE_SIZE / 2), Math.round(to.y - CLOSE_SIZE / 2));
        if (!this._caption.visible)
            return;
        this._caption.destroy_all_children();
        const app = this._tracker.get_window_app(win);
        if (app) {
            this._caption.add_child(new St.Bin({
                child: app.create_icon_texture(46), x_align: Clutter.ActorAlign.CENTER, x_expand: true,
            }));
        }
        const label = centeredLabel({style_class: 'mac-spaces-title', text: win.title ?? app?.get_name() ?? ''});
        this._caption.add_child(label);
        const width = Math.max(w, 220);
        this._caption.set_position(Math.round(to.x + (w - width) / 2), Math.round(to.y + h - 24));
        this._caption.width = width;
    }

    // Clicking opens a window; dragging it onto a desktop or another screen moves it there.

    // The topmost window at a point of the stage, or null.
    _itemAt(x, y) {
        const over = this._windowLayer.get_children().reverse().find(actor => actor.reactive &&
            contains({x: actor.x, y: actor.y, width: actor.width * actor.scale_x, height: actor.height * actor.scale_y}, x, y));
        return this._items.find(i => i.actor === over) ?? null;
    }

    _onPress(event) {
        const [x, y] = event.get_coords();
        this._drag = null;
        // Buttons get their clicks only when the press is not stopped here.
        if (this._overClose() || (this._strip && contains(this._strip, x, y)))
            return Clutter.EVENT_PROPAGATE;
        const item = this._itemAt(x, y);
        this._drag = item && event.get_button() === 1 ? {item, x, y, moved: false} : null;
        return Clutter.EVENT_STOP;
    }

    _onMotion(event) {
        const drag = this._drag;
        const [x, y] = event.get_coords();
        if (!drag) {
            // The pointer was here already when the overview opened.
            const item = this._itemAt(x, y);
            if (item && this._hovered !== item && !this._overClose())
                this._setHover(item);
            return Clutter.EVENT_PROPAGATE;
        }
        const {item} = drag;
        const [dx, dy] = [x - drag.x, y - drag.y];
        if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD)
            return Clutter.EVENT_STOP;
        if (!drag.moved) {
            this._setHover(null);
            drag.moved = item.dragging = true;
            this._root.set_child_above_sibling(this._windowLayer, null);
            this._windowLayer.set_child_above_sibling(item.actor, null);
        }
        // Shrinks as it nears the strip, around the point it is held at.
        const {primaryMonitor} = Main.layoutManager;
        const near = this._mode === Mode.MISSION && contains(primaryMonitor, x, y)
            ? clamp((y - primaryMonitor.y - 100) / 260, 0.22, 1) : 1;
        const {to} = item;
        item.actor.set_scale(to.scale * near, to.scale * near);
        item.actor.set_position(x - (drag.x - to.x) * near, y - (drag.y - to.y) * near);
        const over = this._thumbAt(x, y);
        this._thumbs.forEach(t => (t === over ? t.button.add_style_class_name('drop')
            : t.button.remove_style_class_name('drop')));
        return Clutter.EVENT_STOP;
    }

    _onRelease(event) {
        const drag = this._drag;
        this._drag = null;
        const item = drag?.item;
        if (!drag?.moved) {
            // A click on the empty desktop closes as well; other buttons do nothing on a window.
            if (item || !this._itemAt(...event.get_coords()))
                this.close(item?.win);
            return Clutter.EVENT_STOP;
        }
        const [x, y] = event.get_coords();
        const over = this._thumbAt(x, y);
        this._root.set_child_below_sibling(this._windowLayer, this._strip ?? this._outline);
        this._thumbs.forEach(t => t.button.remove_style_class_name('drop'));
        item.dragging = false;
        if (this._mode === Mode.MISSION)
            this._moveToMonitor(item, Main.layoutManager.monitors.find(m => contains(m, x, y)));
        if (over && over.index !== this._wm.get_active_workspace_index()) {
            this._switching = true;
            item.win.change_workspace_by_index(over.index, false);
            this._queueRebuild();
        } else {
            this._rearrange();
        }
        return Clutter.EVENT_STOP;
    }

    // Puts a window on the screen it was dropped on, and among the pictures there.
    _moveToMonitor(item, monitor) {
        const group = this._groups.find(g => g.monitor === monitor);
        if (!group || group.items.includes(item))
            return;
        for (const other of this._groups)
            other.items = other.items.filter(i => i !== item);
        group.items.push(item);
        item.win.move_to_monitor(monitor.index);
    }

    // The desktop in the strip at a point of the stage, or null.
    _thumbAt(x, y) {
        return this._thumbs.find(({button}) => {
            const [bx, by] = button.get_transformed_position();
            return contains({x: bx, y: by, width: button.width, height: button.height}, x, y);
        }) ?? null;
    }
}
