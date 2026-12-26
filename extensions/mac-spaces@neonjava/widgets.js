// SPDX-License-Identifier: GPL-3.0-or-later
//
// Desktop widgets, below the windows: a clock, this month and the weather.
// Drag one to move it. A right click on the desktop chooses which are shown.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GWeather from 'gi://GWeather';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {BackgroundMenu} from 'resource:///org/gnome/shell/ui/backgroundMenu.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Ornament, PopupSeparatorMenuItem, PopupSubMenuMenuItem} from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {MonitorGroup} from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {GLASS_UUID, clamp, createGlass} from './util.js';

// A small widget is SMALL x SMALL, a wide one as wide as two small ones.
const SMALL = 170;
const GAP = 20;
const WIDE = SMALL * 2 + GAP;
const RADIUS = 28;
// Room around a card for the shadow of its glass.
const MARGIN = 40;
// A press that moves less than this is a click, and a widget dropped this
// close to being in line with another one snaps into line.
const CLICK_SLOP = 6;
const SNAP = 14;
const HOURS = 6;
const WEATHER_REFRESH = 30 * 60;

const now = () => GLib.DateTime.new_now_local();
const text = (style_class, params = {}) => new St.Label({style_class, ...params});

/** A card of glass, or a plain dark one without Liquid Glass. */
class Card {
    constructor(width, height, app) {
        this.width = width;
        this.height = height;
        this._app = app;
        this.actor = new St.Widget({width: width + MARGIN * 2, height: height + MARGIN * 2});
        this.box = new St.BoxLayout({
            style_class: 'mac-widget', reactive: true, orientation: Clutter.Orientation.VERTICAL,
            x: MARGIN, y: MARGIN, width, height,
        });
        this.actor.add_child(this.box);
    }

    open() {
        Shell.AppSystem.get_default().lookup_app(this._app)?.activate();
    }

    /** Called every second in which the desktop can be seen. */
    tick() {
    }

    async addGlass() {
        const wanted = this._wanted = {};
        const glass = await createGlass(this.actor, () => [MARGIN, MARGIN, this.width, this.height], RADIUS, 'desktop-widget');
        // The card may be gone by now, or Liquid Glass switched off again.
        if (this._wanted !== wanted) {
            glass?.destroy();
            return;
        }
        this._glass = glass;
        if (glass)
            this.box.add_style_class_name('on-glass');
    }

    removeGlass() {
        this._wanted = null;
        this._glass?.destroy();
        this._glass = null;
        this.box.remove_style_class_name('on-glass');
    }

    destroy() {
        this.removeGlass();
        this.actor.destroy();
    }
}

/** An analogue clock. */
class ClockCard extends Card {
    constructor() {
        super(SMALL, SMALL, 'org.gnome.clocks.desktop');
        this.box.add_style_class_name('clock');
        this._face = new St.DrawingArea({x_expand: true, y_expand: true});
        this._face.connect('repaint', () => this._draw());
        this.box.add_child(this._face);
    }

    tick() {
        this._face.queue_repaint();
    }

    _draw() {
        const cr = this._face.get_context();
        const [w, h] = this._face.get_surface_size();
        const r = Math.min(w, h) / 2 - 1;
        cr.translate(w / 2, h / 2);

        // A line along the hand's direction, `turn` being a part of a full circle.
        const line = (turn, from, to, width, color) => {
            const [x, y] = [Math.sin(turn * 2 * Math.PI), -Math.cos(turn * 2 * Math.PI)];
            cr.setSourceRGBA(...color);
            cr.setLineWidth(width);
            cr.moveTo(x * from, y * from);
            cr.lineTo(x * to, y * to);
            cr.stroke();
        };
        const white = [1, 1, 1, 1];
        cr.setLineCap(1);
        for (let i = 0; i < 60; i++)
            line(i / 60, r - (i % 5 ? 2 : 4), r, 1.5, [1, 1, 1, i % 5 ? 0.35 : 0.9]);

        const layout = PangoCairo.create_layout(cr);
        const font = this._face.get_theme_node().get_font();
        font.set_weight(Pango.Weight.SEMIBOLD);
        font.set_absolute_size(r * 0.22 * Pango.SCALE);
        layout.set_font_description(font);
        cr.setSourceRGBA(...white);
        for (let hour = 1; hour <= 12; hour++) {
            layout.set_text(`${hour}`, -1);
            const [width, height] = layout.get_pixel_size();
            const angle = hour / 12 * 2 * Math.PI;
            cr.moveTo(Math.sin(angle) * r * 0.78 - width / 2, -Math.cos(angle) * r * 0.78 - height / 2);
            PangoCairo.show_layout(cr, layout);
        }

        const time = now();
        const seconds = time.get_second();
        const minutes = time.get_minute() + seconds / 60;
        const hours = time.get_hour() % 12 + minutes / 60;
        // The hands are thin near the middle, as on a Mac.
        for (const [turn, length] of [[hours / 12, 0.5], [minutes / 60, 0.84]]) {
            line(turn, 0, r * 0.18, 2.5, white);
            line(turn, r * 0.18, r * length, 5.5, white);
        }
        const orange = [1, 0.62, 0.04, 1];
        line(seconds / 60, -r * 0.16, r * 0.92, 1.5, orange);
        cr.setSourceRGBA(...orange);
        cr.arc(0, 0, 3.5, 0, 2 * Math.PI);
        cr.fill();
        cr.$dispose();
    }
}

/** This month, with today marked. */
class CalendarCard extends Card {
    constructor() {
        super(SMALL, SMALL, 'org.gnome.Calendar.desktop');
        this.tick();
    }

    tick() {
        const today = now();
        const key = today.format('%F');
        if (key === this._shown)
            return;
        this._shown = key;
        this.box.destroy_all_children();
        this.box.add_child(text('mac-widget-month', {text: today.format('%OB').toUpperCase()}));

        const layout = new Clutter.GridLayout({column_homogeneous: true, row_homogeneous: true});
        const grid = new St.Widget({layout_manager: layout, x_expand: true, y_expand: true});
        this.box.add_child(grid);
        const add = (label, column, row, style) => layout.attach(text(`mac-widget-day ${style}`, {
            text: label, x_expand: true, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        }), column, row, 1, 1);

        // Weekdays count from Sunday = 0 here, as in Shell.util_get_week_start().
        const start = Shell.util_get_week_start();
        const first = today.add_days(1 - today.get_day_of_month());
        const column = date => (date.get_day_of_week() % 7 - start + 7) % 7;
        for (let i = 0; i < 7; i++) {
            const date = first.add_days(i);
            add([...date.format('%a')][0].toUpperCase(), column(date), 0, 'weekday');
        }
        const offset = column(first);
        for (let date = first; date.get_month() === first.get_month(); date = date.add_days(1)) {
            const day = date.get_day_of_month();
            const cell = offset + day - 1;
            const weekend = date.get_day_of_week() > 5;
            add(`${day}`, cell % 7, 1 + Math.floor(cell / 7),
                day === today.get_day_of_month() ? 'today' : weekend ? 'weekend' : '');
        }
    }
}

/**
 * The weather now and in the next hours, for the city chosen in GNOME
 * Weather. It shares the forecast of GNOME's own calendar menu.
 */
class WeatherCard extends Card {
    constructor() {
        super(WIDE, SMALL, 'org.gnome.Weather.desktop');
        this._client = Main.panel.statusArea.dateMenu._weatherItem._weatherClient;
        this._changed = this._client.connect('changed', () => this._sync());
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._interface.connectObject('changed::clock-format', () => this._sync(), this.actor);
        this._units = new Gio.Settings({schema_id: 'org.gnome.GWeather4'});
        this._units.connectObject('changed::temperature-unit', () => this._sync(), this.actor);
        // First the forecast GNOME has already, as asking for a new one clears it.
        this._sync();
        this._client.update();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, WEATHER_REFRESH, () => {
            this._client.update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        this._client.disconnect(this._changed);
        GLib.Source.remove(this._timer);
        super.destroy();
    }

    _message(title, body) {
        this._shownPlace = null;
        this.box.destroy_all_children();
        this.box.add_child(text('mac-widget-place', {text: title}));
        const label = text('mac-widget-note', {text: body});
        label.clutter_text.set({line_wrap: true, ellipsize: Pango.EllipsizeMode.NONE});
        this.box.add_child(label);
    }

    _sync() {
        const {info} = this._client;
        if (!this._client.available)
            this._message('Weather', 'Install GNOME Weather to see the forecast.');
        else if (!this._client.hasLocation)
            this._message('Weather', 'Click to choose your city in Weather.');
        else if (info.is_valid())
            this._show(info);
        // An old forecast of the same city stays while a new one is loading.
        else if (this._client.loading) {
            if (this._shownPlace !== this._place(info))
                this._message(this._place(info), 'Loading…');
        }
        else
            this._message(this._place(info), info.network_error() ? 'No internet connection.' : 'No forecast right now.');
    }

    _place(info) {
        return info.location.get_city_name() ?? info.location.get_name() ?? 'Weather';
    }

    _show(info) {
        const degrees = GWeather.TemperatureUnit.DEFAULT;
        const temperature = i => {
            const [known, value] = i.get_value_temp(degrees);
            return known ? Math.round(value) : null;
        };
        const show = value => value === null ? '–' : `${value}°`.replace(/^-0°/, '0°');
        // The theme's colored icon; Adwaita has only the symbolic one.
        const icon = (i, size) => new St.Icon({
            gicon: Gio.ThemedIcon.new_from_names([i.get_icon_name(), i.get_symbolic_icon_name()]), icon_size: size,
        });

        const time = now().to_unix();
        const forecast = info.get_forecast_list().filter(i => i.get_value_update()[1] > time);
        const day = forecast.filter(i => i.get_value_update()[1] <= time + 24 * 3600).map(temperature).filter(t => t !== null);

        this._shownPlace = this._place(info);
        this.box.destroy_all_children();
        const top = new St.BoxLayout({x_expand: true});
        const left = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        left.add_child(text('mac-widget-place', {text: this._place(info)}));
        left.add_child(text('mac-widget-temperature', {text: show(temperature(info))}));
        const right = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        const end = {x_align: Clutter.ActorAlign.END};
        const picture = icon(info, 24);
        picture.set(end);
        right.add_child(picture);
        const conditions = info.get_conditions();
        right.add_child(text('mac-widget-small', {text: conditions && conditions !== '-' ? conditions : info.get_sky(), ...end}));
        // The highest and lowest of the next 24 hours.
        if (day.length)
            right.add_child(text('mac-widget-small', {text: `H:${show(Math.max(...day))} L:${show(Math.min(...day))}`, ...end}));
        top.add_child(left);
        top.add_child(right);
        this.box.add_child(top);

        const hours = new St.BoxLayout({style_class: 'mac-widget-hours', x_expand: true, y_expand: true, y_align: Clutter.ActorAlign.END});
        hours.layout_manager.homogeneous = true;
        const format = this._interface.get_string('clock-format') === '24h' ? '%H' : '%-l %p';
        for (const i of forecast.slice(0, HOURS)) {
            const column = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'mac-widget-hour'});
            const center = {x_align: Clutter.ActorAlign.CENTER};
            const hour = GLib.DateTime.new_from_unix_local(i.get_value_update()[1]).format(format);
            column.add_child(text('mac-widget-hour-name', {text: hour, ...center}));
            const small = icon(i, 24);
            small.set(center);
            column.add_child(small);
            column.add_child(text('mac-widget-small', {text: show(temperature(i)), ...center}));
            hours.add_child(column);
        }
        this.box.add_child(hours);
    }
}

// Every widget: its name in the menu, and where it is until it gets moved.
const WIDGETS = {
    clock: {name: 'Clock', card: ClockCard, x: 0, y: 0},
    calendar: {name: 'Calendar', card: CalendarCard, x: SMALL + GAP, y: 0},
    weather: {name: 'Weather', card: WeatherCard, x: 0, y: SMALL + GAP},
};

/** Shows the widgets, and remembers where they are in mac-spaces-widgets.json. */
export class Widgets {
    constructor(injections) {
        this._file = Gio.File.new_for_path(`${GLib.get_user_config_dir()}/mac-spaces-widgets.json`);
        this._saved = this._load();
        this._cards = new Map();
        this._menus = new Map();

        this.layer = new St.Widget({name: 'mac-widgets'});
        Main.layoutManager._backgroundGroup.add_child(this.layer);
        // A new wallpaper is added on top.
        Main.layoutManager._backgroundGroup.connectObject('child-added', (group, actor) => {
            if (actor !== this.layer)
                group.set_child_above_sibling(this.layer, null);
        }, this);
        Main.layoutManager.connectObject('monitors-changed', () => this._place(), this);
        global.display.connectObject('workareas-changed', () => this._place(), this);
        Main.layoutManager.uiGroup.connectObject('child-added', (_group, actor) => {
            if (actor instanceof MonitorGroup)
                this._addToSwitch(actor);
        }, this);
        // Liquid Glass may start after this extension, or be switched on and off.
        Main.extensionManager.connectObject('extension-state-changed', (_manager, extension) => {
            if (extension.uuid === GLASS_UUID)
                this._syncGlass(extension.state === 1);
        }, this);

        for (const id of Object.keys(WIDGETS)) {
            if (!this._saved[id]?.hidden)
                this._add(id);
        }
        this._place();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this._covered()) {
                for (const card of this._cards.values())
                    card.tick();
            }
            return GLib.SOURCE_CONTINUE;
        });

        const self = this;
        injections.overrideMethod(BackgroundMenu.prototype, 'open', original => function (...args) {
            self._extendMenu(this);
            original.apply(this, args);
        });
    }

    destroy() {
        GLib.Source.remove(this._timer);
        this._grab?.dismiss();
        this._grab = null;
        for (const target of [Main.layoutManager._backgroundGroup, Main.layoutManager, global.display, Main.layoutManager.uiGroup, Main.extensionManager])
            target.disconnectObject(this);
        for (const [menu, items] of this._menus) {
            menu.disconnectObject(this);
            items.forEach(item => item.destroy());
        }
        this._menus.clear();
        for (const card of this._cards.values())
            card.destroy();
        this._cards.clear();
        this.layer.destroy();
    }

    _load() {
        try {
            const [, bytes] = this._file.load_contents(null);
            const saved = JSON.parse(new TextDecoder().decode(bytes));
            return saved && typeof saved === 'object' ? saved : {};
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`Mac Spaces: starting with the default widgets: ${e}`);
            return {};
        }
    }

    _save(id, values) {
        this._saved[id] = {...this._saved[id], ...values};
        try {
            this._file.replace_contents(JSON.stringify(this._saved), null, false, Gio.FileCreateFlags.NONE, null);
        } catch (e) {
            console.warn(`Mac Spaces: could not save the widgets: ${e}`);
        }
    }

    _add(id) {
        const card = new WIDGETS[id].card();
        this._cards.set(id, card);
        this.layer.add_child(card.actor);
        this._makeMovable(id, card);
        this._glassFor(card);
    }

    _toggle(id) {
        const card = this._cards.get(id);
        this._save(id, {hidden: !!card});
        if (card) {
            card.destroy();
            this._cards.delete(id);
        } else {
            this._add(id);
            this._place();
        }
    }

    _glassFor(card) {
        card.addGlass().catch(e => console.error(`Mac Spaces: no glass for a widget: ${e}`));
    }

    _syncGlass(on) {
        for (const card of this._cards.values()) {
            card.removeGlass();
            if (on)
                this._glassFor(card);
        }
    }

    // Nobody can see the clock under a maximized window, so it need not run.
    _covered() {
        const monitor = Main.layoutManager.primaryIndex;
        return Main.sessionMode.isLocked || global.workspace_manager.get_active_workspace().list_windows().some(w =>
            w.get_monitor() === monitor && !w.minimized && (w.is_fullscreen() || w.is_maximized()));
    }

    _area() {
        return Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
    }

    // Moves a card, by the corner of its glass, to a place where all of it can be seen.
    _moveTo(card, x, y) {
        const area = this._area();
        x = clamp(x, area.x, Math.max(area.x, area.x + area.width - card.width));
        y = clamp(y, area.y, Math.max(area.y, area.y + area.height - card.height));
        card.actor.set_position(Math.round(x) - MARGIN, Math.round(y) - MARGIN);
    }

    // Positions are kept relative to the work area, so they fit after a change of screen.
    _place() {
        if (!Main.layoutManager.primaryMonitor)
            return;
        const area = this._area();
        for (const [id, card] of this._cards) {
            const {x = WIDGETS[id].x + GAP, y = WIDGETS[id].y + GAP} = this._saved[id] ?? {};
            this._moveTo(card, area.x + x, area.y + y);
        }
    }

    // The place in line with another widget, or the usual distance from it, if (x, y) is close to one.
    _snap(card, x, y) {
        const area = this._area();
        const near = (value, size, start, length, others) => {
            const lines = [start + GAP, start + length - size - GAP];
            for (const [from, extent] of others)
                lines.push(from, from + extent - size, from + extent + GAP, from - size - GAP);
            const best = lines.reduce((a, b) => Math.abs(b - value) < Math.abs(a - value) ? b : a);
            return Math.abs(best - value) <= SNAP ? best : value;
        };
        const others = [...this._cards.values()].filter(other => other !== card);
        return [
            near(x, card.width, area.x, area.width, others.map(o => [o.actor.x + MARGIN, o.width])),
            near(y, card.height, area.y, area.height, others.map(o => [o.actor.y + MARGIN, o.height])),
        ];
    }

    _makeMovable(id, card) {
        let start = null;
        const end = () => {
            start = null;
            this._grab?.dismiss();
            this._grab = null;
        };
        card.box.connect('button-press-event', (_box, event) => {
            const [x, y] = event.get_coords();
            if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                this._openMenu(x, y);
            } else if (event.get_button() === Clutter.BUTTON_PRIMARY && !this._grab) {
                start = {x, y, left: card.actor.x + MARGIN, top: card.actor.y + MARGIN, moved: false};
                this._grab = global.stage.grab(card.box);
                this.layer.set_child_above_sibling(card.actor, null);
            }
            return Clutter.EVENT_STOP;
        });
        card.box.connect('motion-event', (_box, event) => {
            if (!start)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            start.moved ||= Math.hypot(x - start.x, y - start.y) > CLICK_SLOP;
            if (start.moved)
                this._moveTo(card, ...this._snap(card, start.left + x - start.x, start.top + y - start.y));
            return Clutter.EVENT_STOP;
        });
        card.box.connect('button-release-event', (_box, event) => {
            if (!start || event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            const {moved} = start;
            end();
            if (moved) {
                const area = this._area();
                this._save(id, {x: card.actor.x + MARGIN - area.x, y: card.actor.y + MARGIN - area.y});
            } else {
                card.open();
            }
            return Clutter.EVENT_STOP;
        });
        card.box.connect('destroy', () => start && end());
    }

    // The desktop's own menu, also when a widget is clicked.
    _openMenu(x, y) {
        const menu = Main.layoutManager._bgManagers[Main.layoutManager.primaryIndex]?.backgroundActor._backgroundMenu;
        Main.layoutManager.setDummyCursorGeometry(x, y, 0, 0);
        menu?.open(PopupAnimation.FULL);
    }

    // Adds "Widgets" to a desktop menu that does not have it, and ticks what is shown.
    _extendMenu(menu) {
        if (!this._menus.has(menu)) {
            const list = new PopupSubMenuMenuItem('Widgets', false);
            list.entries = Object.entries(WIDGETS).map(([id, {name}]) => [id, list.menu.addAction(name, () => this._toggle(id))]);
            const line = new PopupSeparatorMenuItem();
            menu.addMenuItem(list, 0);
            menu.addMenuItem(line, 1);
            this._menus.set(menu, [list, line]);
            menu.connectObject('destroy', () => this._menus.delete(menu), this);
        }
        for (const [id, entry] of this._menus.get(menu)[0].entries)
            entry.setOrnament(this._cards.has(id) ? Ornament.CHECK : Ornament.NONE);
    }

    // GNOME covers the desktop with pictures of the two desktops while it
    // slides from one to the other. Put the widgets on those as well.
    _addToSwitch(group) {
        const {x, y} = group._monitor;
        for (const {_background} of group._workspaceGroups)
            _background.add_child(new Clutter.Clone({source: this.layer, x: -x, y: -y}));
    }
}
