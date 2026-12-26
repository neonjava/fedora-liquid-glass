// SPDX-License-Identifier: GPL-3.0-or-later
//
// The Dynamic Island: music, volume, brightness and notifications in one pill.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {MprisSource} from 'resource:///org/gnome/shell/ui/mpris.js';
import {RoundedClip, clamp} from './util.js';

// The pill's [width, height] in each state, in pixels.
const IDLE = [116, 26];
const MUSIC = [190, 28];
const LEVEL = [250, 32];
const NOTE_WIDTH = 400;
const PLAYER = [390, 156];
// Times in milliseconds: changing shape, how long things stay, and when the
// player closes after the pointer has left.
const MORPH = 340;
const LEVEL_TIME = 1600;
const NOTE_TIME = 5000;
// With more waiting, each gets its turn sooner.
const NOTE_TIME_BUSY = 2500;
const LEAVE_TIME = 900;
// The music bars move in steps. Redrawing them in every frame cost 4% of a CPU core.
const BAR_TIME = 100;

/** A label that ends in … when it does not fit. */
function label(style_class, text, lines = 1) {
    const l = new St.Label({style_class, text, x_expand: true});
    l.clutter_text.set({ellipsize: Pango.EllipsizeMode.END, line_wrap: lines > 1});
    return l;
}

/** Microseconds, as MPRIS counts, written like 3:07. */
function time(us) {
    const s = Math.max(0, Math.round(us / 1e6));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A notification's text on one line, without the few HTML tags apps may use. */
function plainBody({body, useBodyMarkup}) {
    let text = body ?? '';
    if (useBodyMarkup) {
        text = text.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
            .replace(/&(apos|#39);/g, "'").replace(/&amp;/g, '&');
    }
    return text.replace(/\s+/g, ' ').trim();
}

/**
 * A black pill in the middle of the menu bar. It grows for what matters now:
 * a volume or brightness change first, then a notification, then the player
 * when it was clicked, then the playing song.
 */
export class Island {
    constructor() {
        this._level = null;
        this._note = null;
        this._waiting = [];
        this._open = false;
        this._timers = new Map();

        this.actor = new St.Widget({
            name: 'mac-island', style_class: 'mac-island', reactive: true, track_hover: true,
            clip_to_allocation: true,
        });
        this.actor.connect('button-release-event', (_a, event) => this._onClick(event));
        this.actor.connect('notify::hover', () => this._onHover());
        // Shown over full-screen windows too, but only while there is something to say.
        Main.layoutManager.addTopChrome(this.actor, {affectsStruts: false, trackFullscreen: false});
        // Right above the menu bar, so Mission Control covers both.
        Main.layoutManager.uiGroup.set_child_above_sibling(this.actor, Main.layoutManager.panelBox);

        this._players = new MprisSource();
        this._players.connectObject(
            'player-added', (_s, player) => this._addPlayer(player),
            'player-removed', (_s, player) => {
                player.disconnectObject(this);
                this._pickPlayer();
            }, this);
        Main.layoutManager.connectObject('monitors-changed', () => this._refresh(true), this);
        global.display.connectObject('in-fullscreen-changed', () => this._refresh(true), this);
        Main.layoutManager.panelBox.connectObject('notify::height', () => this._refresh(true), this);
        this._refresh(true);
    }

    destroy() {
        for (const id of this._timers.values())
            GLib.source_remove(id);
        this._timers.clear();
        this._note?.disconnectObject(this);
        for (const note of this._waiting)
            note.disconnectObject(this);
        for (const player of this._players.players)
            player.disconnectObject(this);
        this._players.disconnectObject(this);
        this._players = null;
        Main.layoutManager.disconnectObject(this);
        Main.layoutManager.panelBox.disconnectObject(this);
        global.display.disconnectObject(this);
        this._holdFullscreen(false);
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
        this.actor = null;
    }

    // Runs `callback` later; a new timer with the same name replaces the old one.
    _after(name, ms, callback) {
        this._cancel(name);
        this._timers.set(name, GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.delete(name);
            callback();
            return GLib.SOURCE_REMOVE;
        }));
    }

    _cancel(name) {
        const id = this._timers.get(name);
        if (id)
            GLib.source_remove(id);
        this._timers.delete(name);
    }

    // What to show

    /** A volume or brightness change. Without a level only the icon and text are shown. */
    showLevel(icon, text, level, maxLevel) {
        const max = maxLevel > 0 ? maxLevel : 1;
        this._level = {icon, text, value: level === undefined || level === null ? null : clamp(level / max, 0, 1),
            percent: Math.round((level ?? 0) * 100)};
        this._after('level', LEVEL_TIME, () => {
            this._level = null;
            this._refresh();
        });
        this._refresh();
    }

    /** Shows a notification now, or after the one that is open. */
    showNotification(note) {
        if (this._note === note) {
            this._refresh(true);
            this._startNoteTimer();
            return;
        }
        if (this._waiting.includes(note))
            return;
        note.connectObject('destroy', () => {
            this._waiting = this._waiting.filter(n => n !== note);
            if (this._note === note)
                this._nextNote();
        }, this);
        if (this._note) {
            this._waiting.push(note);
            this._startNoteTimer();
        } else {
            this._note = note;
            this._startNoteTimer();
            this._refresh();
        }
    }

    _startNoteTimer() {
        if (this.actor.hover)
            return;
        // Urgent ones stay until they are dealt with, like in stock GNOME.
        if (this._note.urgency === MessageTray.Urgency.CRITICAL) {
            this._cancel('note');
            return;
        }
        this._after('note', this._waiting.length ? NOTE_TIME_BUSY : NOTE_TIME, () => {
            const note = this._note;
            this._nextNote();
            if (note.isTransient)
                note.destroy(MessageTray.NotificationDestroyedReason.EXPIRED);
        });
    }

    // Puts the open notification away. It stays in the list under the clock.
    _nextNote() {
        this._cancel('note');
        this._note?.disconnectObject(this);
        this._note = this._waiting.shift() ?? null;
        if (this._note)
            this._startNoteTimer();
        this._refresh();
    }

    _addPlayer(player) {
        player.connectObject('changed', () => this._pickPlayer(), this);
        this._pickPlayer();
    }

    // Follows whichever player is playing.
    _pickPlayer() {
        const players = this._players.players;
        const playing = players.find(p => p.status === 'Playing');
        // A paused song stays for a moment, or it could not be started again from here.
        if (playing) {
            this._cancel('paused');
            this._player = playing;
        } else if (!players.includes(this._player)) {
            this._player = null;
        } else if (!this._timers.has('paused')) {
            this._after('paused', 30000, () => {
                this._player = null;
                this._refresh();
            });
        }
        if (!this._player)
            this._open = false;
        this._refresh();
    }

    // What matters most right now.
    _state() {
        if (this._level)
            return 'level';
        if (this._note)
            return 'note';
        if (this._player)
            return this._open ? 'player' : 'music';
        return 'idle';
    }

    // Drawing

    // Shows the current state: rebuilds what is inside if needed and changes the pill's shape.
    _refresh(force = false) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const state = this._state();
        const {inFullscreen} = monitor;
        const hidden = inFullscreen && !['level', 'note'].includes(state);
        this.actor.visible = !hidden;
        this._holdFullscreen(inFullscreen && !hidden);

        const subject = {note: this._note, music: this._player, player: this._player}[state] ?? null;
        const same = state === this._shown && subject === this._subject;
        if (same && !force && state !== 'idle') {
            this._update?.();
            if (state !== 'note')
                return;
        }
        if (!same || (force && state === 'note'))
            this._build(state, subject);

        const [width, height] = this._size;
        const bar = Main.layoutManager.panelBox.height || 32;
        const top = monitor.y + Math.max(2, Math.round((bar - Math.min(this._size[1], 32)) / 2));
        const to = {x: Math.round(monitor.x + (monitor.width - width) / 2), y: top, width, height};
        this.actor.remove_all_transitions();
        if (!this._placed || force) {
            this.actor.set(to);
            this._placed = true;
            return;
        }
        const grows = height > this.actor.height || width > this.actor.width;
        this.actor.ease({
            ...to, duration: MORPH,
            mode: grows ? Clutter.AnimationMode.EASE_OUT_BACK : Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    // Full-screen windows are normally drawn past the compositor, which would hide the island.
    _holdFullscreen(hold) {
        if (!!this._holding === hold)
            return;
        this._holding = hold;
        if (hold)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }

    // Swaps what is inside the pill, fading the old content out and the new in.
    _build(state, subject) {
        this._shown = state;
        this._subject = subject;
        this._update = null;
        this._cancel('bars');
        this._cancel('clock');
        const old = this._content;
        if (old) {
            old.reactive = false;
            old.ease({opacity: 0, duration: 110, onStopped: () => old.destroy()});
        }
        const builders = {
            level: () => this._buildLevel(), note: () => this._buildNote(subject),
            music: () => this._buildMusic(subject), player: () => this._buildPlayer(subject),
        };
        this._size = IDLE;
        this._content = builders[state]?.() ?? null;
        for (const s of ['idle', 'level', 'note', 'music', 'player'])
            this.actor[s === state ? 'add_style_class_name' : 'remove_style_class_name'](s);
        if (!this._content)
            return;
        // Laid out at its final size at once, so the pill uncovers it as it grows.
        this._content.set_size(...this._size);
        this._content.add_constraint(new Clutter.AlignConstraint({
            source: this.actor, align_axis: Clutter.AlignAxis.X_AXIS, factor: 0.5,
        }));
        this._content.opacity = 0;
        this.actor.add_child(this._content);
        this._content.ease({opacity: 255, duration: 220, delay: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    // A bar for volume or brightness.
    _buildLevel() {
        this._size = LEVEL;
        const box = new St.BoxLayout({style_class: 'mac-island-level'});
        const icon = new St.Icon({icon_size: 16, y_align: Clutter.ActorAlign.CENTER});
        const track = new St.Widget({
            style_class: 'mac-island-track', width: 142, height: 6, y_align: Clutter.ActorAlign.CENTER,
        });
        const fill = new St.Widget({style_class: 'mac-island-fill', height: 6});
        track.add_child(fill);
        const text = label('mac-island-small', '');
        text.set({y_align: Clutter.ActorAlign.CENTER, x_align: Clutter.ActorAlign.END});
        box.add_child(icon);
        box.add_child(track);
        box.add_child(text);
        let first = true;
        this._update = () => {
            const {icon: gicon, value, percent, text: words} = this._level;
            icon.gicon = gicon;
            track.visible = value !== null;
            text.text = value === null ? words ?? '' : `${percent}%`;
            fill.remove_all_transitions();
            const width = Math.round(142 * (value ?? 0));
            if (first)
                fill.width = width;
            else
                fill.ease({width, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            first = false;
        };
        this._update();
        return box;
    }

    // A notification: icon, app, title, text, a × and the app's own buttons.
    _buildNote(note) {
        const box = new St.BoxLayout({style_class: 'mac-island-note', orientation: Clutter.Orientation.VERTICAL});
        const row = new St.BoxLayout({style_class: 'mac-island-row'});
        row.add_child(new St.Icon({
            gicon: note.gicon ?? note.source?.icon ?? null, fallback_icon_name: 'preferences-system-notifications-symbolic',
            icon_size: 38, y_align: Clutter.ActorAlign.CENTER,
        }));
        const words = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        const from = note.source?.title;
        if (from && from !== note.title)
            words.add_child(label('mac-island-small', from));
        words.add_child(label('mac-island-title', note.title ?? ''));
        const body = plainBody(note);
        if (body)
            words.add_child(label('mac-island-body', body));
        row.add_child(words);
        const close = new St.Button({
            style_class: 'mac-island-close', y_align: Clutter.ActorAlign.CENTER, accessible_name: 'Close',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        // Only puts it away; it stays in the calendar's list.
        close.connect('clicked', () => this._nextNote());
        row.add_child(close);
        box.add_child(row);

        let height = from && from !== note.title && body ? 76 : 62;
        if (note.actions.length) {
            const buttons = new St.BoxLayout({style_class: 'mac-island-actions'});
            for (const action of note.actions.slice(0, 3)) {
                const button = new St.Button({style_class: 'mac-island-action', label: action.label, x_expand: true});
                button.connect('clicked', () => {
                    action.activate();
                    if (this._note === note)
                        this._nextNote();
                });
                buttons.add_child(button);
            }
            box.add_child(buttons);
            height += 42;
        }
        this._size = [NOTE_WIDTH, height];
        return box;
    }

    // The album cover with round corners, or a note symbol when there is none.
    _cover(player, size, radius) {
        const cover = new St.Icon({
            style_class: 'mac-island-cover', icon_size: size, y_align: Clutter.ActorAlign.CENTER,
            fallback_icon_name: 'audio-x-generic-symbolic',
        });
        cover.add_effect(new RoundedClip(radius));
        let url = null;
        const update = () => {
            if (url === player.trackCoverUrl)
                return;
            url = player.trackCoverUrl;
            cover.gicon = url
                ? new Gio.FileIcon({file: Gio.File.new_for_uri(url)})
                : player.app?.get_icon() ?? new Gio.ThemedIcon({name: 'audio-x-generic-symbolic'});
        };
        update();
        return {cover, update};
    }

    // The dancing bars of a playing song.
    _bars(player, height) {
        const box = new St.BoxLayout({style_class: 'mac-island-bars', height, y_align: Clutter.ActorAlign.CENTER});
        const bars = [0, 1, 2, 3].map(() => {
            const bar = new St.Widget({
                style_class: 'mac-island-bar', width: 3, height, y_align: Clutter.ActorAlign.CENTER,
                pivot_point: new Graphene.Point({x: 0.5, y: 0.5}), scale_y: 0.2,
            });
            box.add_child(bar);
            return bar;
        });
        const step = () => {
            const playing = player.status === 'Playing';
            // In steps: easing them would redraw the bar at the screen's full rate for the whole song.
            for (const bar of bars) {
                const goal = playing ? 0.25 + Math.random() * 0.75 : 0.2;
                bar.scale_y = playing ? (bar.scale_y + goal) / 2 : goal;
            }
            if (playing)
                this._after('bars', BAR_TIME, step);
            else
                this._cancel('bars');
        };
        step();
        return {box, update: () => !this._timers.has('bars') && step()};
    }

    // The small pill while music plays: cover and bars.
    _buildMusic(player) {
        this._size = MUSIC;
        const box = new St.BoxLayout({style_class: 'mac-island-music'});
        const {cover, update} = this._cover(player, 20, 5);
        const bars = this._bars(player, 14);
        box.add_child(cover);
        box.add_child(new St.Widget({x_expand: true}));
        box.add_child(bars.box);
        this._update = () => {
            update();
            bars.update();
        };
        return box;
    }

    // The unfolded player: cover, title, progress and controls.
    _buildPlayer(player) {
        this._size = PLAYER;
        const box = new St.BoxLayout({style_class: 'mac-island-player', orientation: Clutter.Orientation.VERTICAL});
        const row = new St.BoxLayout({style_class: 'mac-island-row'});
        const {cover, update} = this._cover(player, 54, 12);
        const words = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        const title = label('mac-island-title', '');
        const artist = label('mac-island-body', '');
        words.add_child(title);
        words.add_child(artist);
        const bars = this._bars(player, 20);
        row.add_child(cover);
        row.add_child(words);
        row.add_child(bars.box);

        const width = PLAYER[0] - 2 * 18 - 2 * 44;
        const line = new St.BoxLayout({style_class: 'mac-island-time'});
        const now = label('mac-island-small', '');
        const total = label('mac-island-small', '');
        now.set({width: 40, x_expand: false});
        total.set({width: 40, x_expand: false});
        total.clutter_text.set({x_expand: true, x_align: Clutter.ActorAlign.END});
        const track = new St.Widget({
            style_class: 'mac-island-track', width, height: 5, y_align: Clutter.ActorAlign.CENTER,
        });
        const fill = new St.Widget({style_class: 'mac-island-fill', height: 5});
        track.add_child(fill);
        line.add_child(now);
        line.add_child(track);
        line.add_child(total);

        const buttons = new St.BoxLayout({style_class: 'mac-island-controls', x_align: Clutter.ActorAlign.CENTER});
        const button = (icon_name, size, name, run) => {
            const b = new St.Button({
                style_class: 'mac-island-control', accessible_name: name,
                child: new St.Icon({icon_name, icon_size: size}),
            });
            b.connect('clicked', run);
            buttons.add_child(b);
            return b;
        };
        const back = button('media-skip-backward-symbolic', 18, 'Previous', () => player.previous());
        const play = button('media-playback-start-symbolic', 24, 'Play or pause', () => player.playPause());
        const next = button('media-skip-forward-symbolic', 18, 'Next', () => player.next());
        box.add_child(row);
        box.add_child(line);
        box.add_child(buttons);

        const clock = () => {
            this._position(player).then(at => {
                if (this._shown !== 'player' || this._subject !== player || !fill.get_stage())
                    return;
                const length = this._length(player);
                line.opacity = length > 0 ? 255 : 0;
                now.text = time(at);
                total.text = time(length);
                fill.width = Math.round(width * clamp(length > 0 ? at / length : 0, 0, 1));
            }).catch(() => (line.opacity = 0));
            if (player.status === 'Playing')
                this._after('clock', 1000, clock);
            else
                this._cancel('clock');
        };
        this._update = () => {
            update();
            bars.update();
            title.text = player.trackTitle ?? '';
            artist.text = (player.trackArtists ?? []).join(', ');
            play.child.icon_name = player.status === 'Playing'
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            back.reactive = !!player.canGoPrevious;
            next.reactive = !!player.canGoNext;
            back.opacity = back.reactive ? 255 : 90;
            next.opacity = next.reactive ? 255 : 90;
            clock();
        };
        this._update();
        return box;
    }

    // The song's length in microseconds, or 0 when the player does not say.
    _length(player) {
        const length = player._playerProxy?.Metadata?.['mpris:length']?.deepUnpack();
        return Number(length ?? 0);
    }

    // GNOME's own player object does not know the position.
    async _position(player) {
        const reply = await new Promise((resolve, reject) => {
            Gio.DBus.session.call(player._busName, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Position']), null,
                Gio.DBusCallFlags.NO_AUTO_START, 1000, null, (bus, result) => {
                    try {
                        resolve(bus.call_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        return Number(reply.recursiveUnpack()[0]);
    }

    // Input

    // Opens a notification, unfolds the player, or goes to the player's window.
    _onClick(event) {
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        if (this._shown === 'note') {
            const note = this._note;
            note.activate();
            if (this._note === note)
                this._nextNote();
        } else if (this._shown === 'music') {
            this._open = true;
            this._refresh();
        } else if (this._shown === 'player') {
            this._player.raise();
            this._open = false;
            this._refresh();
        }
        return Clutter.EVENT_STOP;
    }

    // Nothing closes while the pointer is on the island.
    _onHover() {
        if (this.actor.hover) {
            this._cancel('leave');
            this._cancel('note');
            return;
        }
        if (this._note)
            this._startNoteTimer();
        if (this._open) {
            this._after('leave', LEAVE_TIME, () => {
                this._open = false;
                this._refresh();
            });
        }
    }
}

/** Sends GNOME's volume popup and notification banners to the island. */
export function routeToIsland(injections, island) {
    const osd = Main.osdWindowManager;
    injections.overrideMethod(osd, 'showAll', () => (icon, text, level, maxLevel) =>
        island.showLevel(icon, text, level, maxLevel));
    injections.overrideMethod(osd, 'show', () => (icon, text, levels) => {
        const first = Object.values(levels)[0];
        island.showLevel(icon, text, first?.level, first?.maxLevel);
    });

    injections.overrideMethod(Main.messageTray, '_showNotification', () => function () {
        const note = this._notificationQueue.shift();
        this.emit('queue-changed');
        note.acknowledged = true;
        note.playSound();
        island.showNotification(note);
        // It hands over one at a time; the next may be waiting already.
        if (this._notificationQueue.length)
            Promise.resolve().then(() => this._updateState()).catch(logError);
    });
}
