// SPDX-License-Identifier: GPL-3.0-or-later
//
// Red, yellow and green window buttons for apps that draw their own.
//
// Chrome-based apps (Claude, Brave, VS Code and so on) ignore the GTK theme and
// paint grey buttons inside their window. This covers those buttons with the
// title bar's own colour and puts Mac ones on top. The new buttons are children
// of the window's actor, so they move, stack, minimize and show up in Mission
// Control together with the window.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

// Size of a button and the distance from one to the next, in pixels.
const SIZE = 14;
const STEP = 21;
// One clean column of the title bar is stretched this much to cover the old buttons.
const STRETCH = 200;

// Where each app paints its buttons, in logical pixels from the window's top
// left: `cover` is [x, y, width, height] around the old buttons, `first` the
// middle of the red one, and `clean` a column with nothing but title bar.
// `right: true` counts x from the window's right edge instead.
const APPS = [
    {match: /^com\.anthropic\.Claude$/i, cover: [8, 6, 103, 32], first: [22, 22], clean: 113},
    {match: /^(brave-browser|chromium-browser|google-chrome)$/i, cover: [6, 6, 86, 28], first: [20, 20], clean: 94},
    {match: /^(com\.microsoft\.VSCode|code)$/i, cover: [6, 4, 84, 28], first: [20, 18], clean: 93},
    {match: /^dev\.zed\.Zed$/i, cover: [10, 3, 88, 26], first: [23, 16], clean: 101},
    {match: /^kiro$/i, right: true, cover: [-96, 4, 92, 27], first: [-62, 17], clean: -100},
];

// The three buttons from left to right, and what a click on each does.
const LIGHTS = [
    {name: 'close', run: win => win.delete(global.get_current_time())},
    {name: 'minimize', run: win => win.minimize()},
    {name: 'zoom', run: win => win.is_maximized() ? win.unmaximize() : win.maximize()},
];

// A copy of one column of the window, stretched sideways. It follows the title
// bar's colour by itself when the app changes theme or loses focus.
const TitleBarCover = GObject.registerClass(
class MacSpacesTitleBarCover extends Clutter.Clone {
    // Without this, every change in the window would redraw the whole stretched copy.
    vfunc_get_paint_volume(volume) {
        if (!this.area)
            return false;
        const [x, y, width, height] = this.area;
        volume.set_origin(new Graphene.Point3D({x, y, z: 0}));
        volume.set_width(width);
        volume.set_height(height);
        return true;
    }
});

/** The buttons of one window. */
class WindowLights {
    constructor(win, windowActor, app, iconDir) {
        this._win = win;
        this._app = app;
        const [, , width, height] = app.cover;
        this.actor = new St.Widget({
            style_class: 'mac-lights', reactive: true, track_hover: true, clip_to_allocation: true, width, height,
        });
        this._cover = new TitleBarCover({source: windowActor.get_first_child(), scale_x: STRETCH});
        this.actor.add_child(this._cover);

        for (const [i, light] of LIGHTS.entries()) {
            const button = new St.Button({
                style_class: `mac-light ${light.name}`, width: SIZE, height: SIZE, can_focus: false,
                accessible_name: light.name,
                child: new St.Icon({
                    gicon: Gio.icon_new_for_string(`${iconDir}/mac-${light.name}-symbolic.svg`),
                    icon_size: 8, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
                }),
            });
            const [x, y] = app.first;
            button.set_position(x - app.cover[0] + i * STEP - SIZE / 2, y - app.cover[1] - SIZE / 2);
            button.connect('clicked', () => light.run(win));
            this.actor.add_child(button);
        }

        this.actor.connect('button-press-event', (_a, event) => this._onPress(event));
        this.actor.connect('notify::hover', () => this._sync());
        // The window's actor takes this one with it when it goes.
        this.actor.connect('destroy', () => {
            win.disconnectObject(this);
            this.actor = null;
        });
        win.connectObject(
            'size-changed', () => this._sync(),
            'notify::fullscreen', () => this._sync(),
            'notify::appears-focused', () => this._sync(), this);
        windowActor.add_child(this.actor);
        this._sync();
    }

    // Follows the window's size, focus and full-screen state.
    _sync() {
        if (!this.actor)
            return;
        const {cover, clean, right} = this._app;
        const frame = this._win.get_frame_rect();
        const buffer = this._win.get_buffer_rect();
        // The actor starts at the buffer, which has an invisible margin around the window.
        const left = frame.x - buffer.x + (right ? frame.width : 0);
        const top = frame.y - buffer.y;
        this.actor.visible = !this._win.fullscreen;
        this.actor.set_position(left + cover[0], top + cover[1]);

        const column = left + clean;
        this._cover.area = [column, top + cover[1], cover[2] / STRETCH, cover[3]];
        this._cover.set_position(-column * STRETCH, -(top + cover[1]));
        this._cover.queue_redraw();

        const lit = this.actor.hover;
        this.actor[lit ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('hover');
        this.actor[lit || this._win.appears_focused ? 'remove_style_class_name' : 'add_style_class_name']('unfocused');
    }

    // Around the buttons it still is the title bar: drag moves, a double click zooms.
    _onPress(event) {
        // A press on a button reaches its parent too; that one is a click.
        const onButton = global.stage.get_event_actor(event) !== this.actor;
        if (onButton || event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        this._win.activate(event.get_time());
        if (event.get_click_count?.() === 2) {
            LIGHTS[2].run(this._win);
            return Clutter.EVENT_STOP;
        }
        const [x, y] = event.get_coords();
        const backend = global.stage.context.get_backend();
        const sprite = backend.get_sprite(global.stage, event) || backend.get_pointer_sprite(global.stage);
        this._win.begin_grab_op(Meta.GrabOp.MOVING, sprite, event.get_time(), new Graphene.Point({x, y}));
        return Clutter.EVENT_STOP;
    }

    destroy() {
        this.actor?.destroy();
    }
}

/** Finds the windows that need the buttons and looks after them. */
export class TrafficLights {
    constructor(iconDir) {
        this._iconDir = iconDir;
        this._lights = new Map();
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this._settings.connectObject('changed::button-layout', () => this._reload(), this);
        global.window_manager.connectObject('map', (_wm, actor) => this._add(actor), this);
        this._reload();
    }

    // Starts over, for the windows that are open already.
    _reload() {
        this._clear();
        // The apps put their buttons on the left only while GNOME does.
        this._left = /^close,minimize,maximize:/.test(this._settings.get_string('button-layout'));
        for (const actor of global.get_window_actors())
            this._add(actor);
    }

    // `decorated` windows have a title bar from GNOME, which is themed already.
    _add(actor) {
        const win = actor.meta_window;
        if (this._lights.has(win) || win.window_type !== Meta.WindowType.NORMAL || win.decorated)
            return;
        const app = APPS.find(a => a.match.test(win.get_wm_class() ?? ''));
        if (!app || !actor.get_first_child() || (!app.right && !this._left))
            return;
        this._lights.set(win, new WindowLights(win, actor, app, this._iconDir));
        win.connectObject('unmanaged', () => this._lights.delete(win), this);
    }

    _clear() {
        for (const [win, lights] of this._lights) {
            win.disconnectObject(this);
            lights.destroy();
        }
        this._lights.clear();
    }

    destroy() {
        this._clear();
        global.window_manager.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._settings = null;
    }
}
