// SPDX-License-Identifier: GPL-3.0-or-later
//
// The Apps panel: a searchable grid of installed apps with category chips.
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {addBelowDock, createGlass} from './util.js';

// The panel's size in pixels; smaller screens get a smaller panel.
const WIDTH = 900;
const HEIGHT = 690;
const RADIUS = 34;
const COLUMNS = 7;
const ICON = 72;
const FADE = 200;
// The Dock's icon for this very panel.
const OWN_APP = 'io.github.neonjava.MacSpaces.Apps.desktop';

// The first group whose categories an app has is the one it is listed in.
const GROUPS = [
    ['Games', ['Game']],
    ['Developer', ['Development']],
    ['Creative', ['Graphics', 'AudioVideo', 'Audio', 'Video', 'AudioVideoEditing']],
    ['Social', ['InstantMessaging', 'Chat', 'Email', 'VideoConference']],
    ['Office', ['Office']],
    ['Internet', ['Network', 'WebBrowser']],
    ['Utilities', ['Utility', 'System', 'Settings', 'TerminalEmulator']],
];

/** The category an app is listed under; anything unknown counts as a utility. */
function groupOf(app) {
    const own = new Set((app.get_app_info()?.get_categories() ?? '').split(';'));
    return GROUPS.find(([, names]) => names.some(n => own.has(n)))?.[0] ?? 'Utilities';
}

/** The panel itself. It is built when opened and thrown away when closed. */
export class AppsPanel {
    constructor() {
        this._root = null;
        this._system = Shell.AppSystem.get_default();
    }

    get isOpen() {
        return this._root !== null;
    }

    toggle() {
        if (this._root)
            this.close();
        else
            this.open();
    }

    /** Opens with `text` already in the search field. */
    open(text = '') {
        if (this._root)
            return;
        const monitor = Main.layoutManager.currentMonitor;
        const work = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const width = Math.min(WIDTH, work.width - 80);
        const height = Math.min(HEIGHT, work.height - 60);

        const root = new St.Widget({
            name: 'mac-apps', reactive: true, opacity: 0,
            x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
        });
        root.connect('button-press-event', (_a, event) => {
            if (this._panel.contains(global.stage.get_event_actor(event)))
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });
        const panel = new St.BoxLayout({
            style_class: 'mac-apps-panel', orientation: Clutter.Orientation.VERTICAL, reactive: true,
            width, height,
            x: Math.round((monitor.width - width) / 2),
            y: Math.round(work.y - monitor.y + (work.height - height) / 2),
        });
        const entry = new St.Entry({
            style_class: 'mac-apps-entry', hint_text: 'Search apps', can_focus: true, x_expand: true,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', icon_size: 20}),
        });
        this._chips = new St.BoxLayout({style_class: 'mac-apps-chips'});
        this._grid = new St.Widget({
            layout_manager: new Clutter.GridLayout({column_homogeneous: true, row_spacing: 14}),
            x_expand: true, y_align: Clutter.ActorAlign.START,
        });
        const scroll = new St.ScrollView({
            style_class: 'mac-apps-scroll', x_expand: true, y_expand: true, overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        list.add_child(this._grid);
        scroll.set_child(list);
        panel.add_child(entry);
        panel.add_child(this._chips);
        panel.add_child(scroll);
        root.add_child(panel);
        addBelowDock(root);

        this._root = root;
        this._panel = panel;
        this._entry = entry;
        this._scroll = scroll;
        this._group = 'All';
        this._loadApps();
        this._buildChips();
        this._fill();

        const field = entry.clutter_text;
        field.connect('text-changed', () => this._fill());
        field.connect('activate', () => this._shown[0] && this._launch(this._shown[0]));
        field.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Down)
                return Clutter.EVENT_PROPAGATE;
            this._grid.get_first_child()?.grab_key_focus();
            return Clutter.EVENT_STOP;
        });
        root.connect('key-press-event', (_a, event) => this._onKey(event));

        this._grab = Main.pushModal(root, {actionMode: Shell.ActionMode.POPUP});
        entry.grab_key_focus();
        if (text) {
            entry.text = text;
            field.set_cursor_position(-1);
        }

        createGlass(root, () => [panel.x, panel.y, panel.width, panel.height], RADIUS).then(glass => {
            if (this._root !== root)
                glass?.destroy();
            else if (glass) {
                this._glass = glass;
                panel.add_style_class_name('on-glass');
            }
        }).catch(e => console.error(`Mac Spaces: no glass for the Apps panel: ${e}`));

        panel.set_pivot_point(0.5, 0.5);
        panel.set_scale(0.94, 0.94);
        panel.ease({scale_x: 1, scale_y: 1, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        root.ease({opacity: 255, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
    }

    /** Gives the keyboard back at once; the picture may still be fading out. */
    close(animate = true) {
        const root = this._root;
        if (!root)
            return;
        this._root = null;
        Main.popModal(this._grab);
        this._grab = null;
        const glass = this._glass;
        this._glass = null;
        const done = () => {
            glass?.destroy();
            root.destroy();
        };
        root.reactive = false;
        if (animate)
            root.ease({opacity: 0, duration: 130, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onStopped: done});
        else
            done();
    }

    // Esc first clears the search, then closes. The arrows walk through the grid.
    _onKey(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            if (this._entry.text)
                this._entry.text = '';
            else
                this.close();
            return Clutter.EVENT_STOP;
        }
        const move = {
            [Clutter.KEY_Left]: St.DirectionType.LEFT, [Clutter.KEY_Right]: St.DirectionType.RIGHT,
            [Clutter.KEY_Up]: St.DirectionType.UP, [Clutter.KEY_Down]: St.DirectionType.DOWN,
        }[symbol];
        const focus = global.stage.key_focus;
        if (move === undefined || !this._grid.contains(focus))
            return Clutter.EVENT_PROPAGATE;
        if (!this._grid.navigate_focus(focus, move, false) && symbol === Clutter.KEY_Up)
            this._entry.grab_key_focus();
        return Clutter.EVENT_STOP;
    }

    // Reads the installed apps, with the words that a search should find them by.
    _loadApps() {
        this._apps = this._system.get_installed()
            .filter(info => info.should_show())
            .map(info => this._system.lookup_app(info.get_id()))
            .filter(app => app && app.get_id() !== OWN_APP)
            .map(app => ({
                app, name: app.get_name(), group: groupOf(app),
                words: [app.get_name(), app.get_app_info().get_generic_name?.() ?? '',
                    ...app.get_app_info().get_keywords?.() ?? []].join(' ').toLowerCase(),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    // One chip for each category that has at least one app.
    _buildChips() {
        const used = new Set(this._apps.map(a => a.group));
        for (const name of ['All', ...GROUPS.map(g => g[0]).filter(g => used.has(g))]) {
            const chip = new St.Button({style_class: 'mac-apps-chip', label: name, checked: name === 'All'});
            chip.connect('clicked', () => {
                this._group = name;
                this._chips.get_children().forEach(c => (c.checked = c === chip));
                this._fill();
            });
            this._chips.add_child(chip);
        }
    }

    // Shows the apps that match the chosen category and the search text.
    _fill() {
        const query = this._entry.text.trim().toLowerCase();
        let apps = this._apps.filter(a => this._group === 'All' || a.group === this._group);
        if (query) {
            // Names that start with the text first, then any word, then anything else.
            const rank = a => {
                const name = a.name.toLowerCase();
                if (name.startsWith(query))
                    return 0;
                if (name.split(/[\s-]+/).some(w => w.startsWith(query)))
                    return 1;
                return a.words.includes(query) ? 2 : 3;
            };
            apps = apps.map(a => [rank(a), a]).filter(([r]) => r < 3)
                .sort((a, b) => a[0] - b[0]).map(([, a]) => a);
        }
        this._shown = apps;
        this._grid.destroy_all_children();
        apps.forEach((a, i) => {
            this._grid.layout_manager.attach(this._tile(a, i === 0 && !!query),
                i % COLUMNS, Math.floor(i / COLUMNS), 1, 1);
        });
        // Keeps the columns' width when a search leaves fewer apps than columns.
        for (let i = apps.length; i < COLUMNS; i++)
            this._grid.layout_manager.attach(new St.Widget({x_expand: true}), i, 0, 1, 1);
        this._scroll.vadjustment.value = 0;
    }

    // An app's icon and name. The first match is marked, since Enter opens it.
    _tile(entry, first) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        box.add_child(new St.Bin({
            child: entry.app.create_icon_texture(ICON), x_align: Clutter.ActorAlign.CENTER,
        }));
        const label = new St.Label({style_class: 'mac-apps-name', text: entry.name});
        label.clutter_text.set({ellipsize: Pango.EllipsizeMode.END, line_alignment: Pango.Alignment.CENTER});
        box.add_child(label);
        const tile = new St.Button({
            style_class: first ? 'mac-apps-tile first' : 'mac-apps-tile', child: box, can_focus: true,
            x_expand: true, accessible_name: entry.name,
        });
        tile.connect('clicked', () => this._launch(entry));
        return tile;
    }

    _launch({app}) {
        this.close();
        app.activate();
    }
}
