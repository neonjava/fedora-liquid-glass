// SPDX-License-Identifier: GPL-3.0-or-later
//
// Dock magnification for Dash to Dock.
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {clamp, findDock} from './util.js';

// How big the icon under the pointer gets.
const MAX_SCALE = 1.6;
// How many icons to each side of the pointer still grow.
const REACH = 2.6;
const DURATION = 140;

/**
 * Dock magnification. The Dock's scroll view would cut off icons that grow out
 * of it, so the big ones are drawn on a layer above; the real items below only
 * get wider, which keeps clicks right and lets the Dock's glass grow with them.
 */
export class DockMagnifier {
    constructor() {
        this._dock = null;
        this._items = null;
        // The Dock is rebuilt when its settings or the monitors change.
        Main.layoutManager.uiGroup.connectObject('child-added', () => this._attach(), this);
        this._attach();
    }

    destroy() {
        Main.layoutManager.uiGroup.disconnectObject(this);
        this._detach();
    }

    // Starts following the Dock, once there is one.
    _attach() {
        const dock = findDock();
        if (dock === this._dock || !dock?.dash?._box || !dock._box)
            return;
        this._detach();
        this._dock = dock;
        this._amount = new St.Adjustment({actor: dock, value: 0, lower: 0, upper: 1});
        this._amount.connect('notify::value', () => this._apply());
        dock._box.connectObject(
            'motion-event', (_a, event) => {
                // Not while an icon is being dragged.
                if ((event.get_state() & Clutter.ModifierType.BUTTON1_MASK) === 0)
                    this._point(event.get_coords()[0]);
                return Clutter.EVENT_PROPAGATE;
            },
            'leave-event', (_a, event) => {
                const to = event.get_related();
                if (!to || !dock._box.contains(to))
                    this._ease(0);
                return Clutter.EVENT_PROPAGATE;
            }, this);
        dock.dash._box.connectObject(
            'child-added', () => this._reset(), 'child-removed', () => this._reset(), this);
        dock.connectObject('destroy', () => this._detach(false), this);
    }

    // Lets go of the Dock; `alive` is false when it has been destroyed already.
    _detach(alive = true) {
        if (!this._dock)
            return;
        const dock = this._dock;
        if (alive) {
            this._reset();
            dock._box.disconnectObject(this);
            dock.dash._box.disconnectObject(this);
            dock.disconnectObject(this);
            this._amount.remove_transition('value');
        } else {
            this._layer?.destroy();
            this._layer = this._items = null;
        }
        this._dock = this._amount = null;
    }

    // Grows (1) or shrinks (0) the whole effect as the pointer enters or leaves.
    _ease(target) {
        if (this._target === target)
            return;
        this._target = target;
        this._amount.remove_transition('value');
        this._amount.ease(target, {
            duration: DURATION, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => target === 0 && this._reset(),
        });
    }

    // The pointer is at `x`. A Dock on the left or right side is left alone.
    _point(x) {
        if (this._dock.dash._position !== undefined && this._dock.dash._isHorizontal === false)
            return;
        this._x = x;
        if (!this._items)
            this._build();
        this._ease(1);
        this._apply();
    }

    // Collects the Dock's items and draws a picture of each on the layer above.
    _build() {
        const {dash} = this._dock;
        this._layer = new St.Widget();
        Main.layoutManager.uiGroup.insert_child_above(this._layer, this._dock);
        this._items = [];
        // Not only the Dock's own list: Downloads, the Trash and minimised windows sit beside it.
        const all = [];
        const collect = actor => {
            if (actor.has_style_class_name?.('dash-item-container'))
                all.push(actor);
            else
                actor.get_children().forEach(collect);
        };
        collect(dash._dashContainer);
        for (const box of all) {
            const icon = box.child?.icon?._iconBin ?? box.icon?._iconBin;
            if (!box.mapped || !box.child || box.width < 24)
                continue;
            const source = icon ?? box.child;
            const size = source.width;
            // Drawn at the largest size, so it stays sharp; other items are copied.
            const {app} = box.child;
            const picture = icon && app?.create_icon_texture
                ? app.create_icon_texture(Math.round(size * MAX_SCALE))
                : new Clutter.Clone({source});
            picture.set_size(size, size * (source.height / source.width));
            this._layer.add_child(picture);
            this._items.push({box, source, picture, width: box.width, size, height: picture.height});
        }
        // Where each one rests, from the first one's left edge.
        this._items.forEach(i => (i.rest = i.box.get_transformed_position()[0] + i.width / 2));
        this._items.sort((a, b) => a.rest - b.rest);
        const left = this._items[0].rest - this._items[0].width / 2;
        this._items.forEach(i => (i.rest -= left));
        const last = this._items.at(-1);
        this._restWidth = last.rest + last.width / 2;
    }

    // Works out each icon's size from its distance to the pointer, on a cosine curve.
    _apply() {
        if (!this._items)
            return;
        const amount = this._amount.value;
        const first = this._items[0].box;
        const last = this._items.at(-1).box;
        const left = first.get_transformed_position()[0];
        const right = last.get_transformed_position()[0] + last.width;
        if (!(right > left))
            return;
        // Measured against the Dock at rest, or its own growth would move the target.
        const x = clamp((this._x - left) / (right - left), 0, 1) * this._restWidth;
        for (const item of this._items) {
            const far = Math.abs(item.rest - x) / (REACH * item.width);
            const wave = far >= 1 ? 0 : Math.cos(far * Math.PI / 2) ** 2;
            item.scale = 1 + (MAX_SCALE - 1) * wave * amount;
            // Only the icon grows; the gaps stay as they are.
            item.box.width = Math.round(item.width + item.size * (item.scale - 1));
        }
        this._layer.queue_relayout();
        this._draw();
        global.stage.disconnectObject(this);
        // The items get their new places in the next layout.
        global.stage.connectObject('after-update', () => {
            global.stage.disconnectObject(this);
            this._draw();
        }, this);
    }

    // Puts the pictures over the real icons, growing upwards from the Dock's floor.
    _draw() {
        for (const {source, picture, scale, size, height, box} of this._items ?? []) {
            const [x, y] = source.get_transformed_position();
            if (Number.isNaN(x))
                continue;
            source.opacity = 0;
            picture.set_size(size * scale, height * scale);
            picture.set_position(x + (source.width - size * scale) / 2, y + source.height - height * scale);
            if (box.label)
                box.label.translation_y = -(scale - 1) * height;
        }
    }

    // Back to the plain Dock.
    _reset() {
        global.stage.disconnectObject(this);
        this._amount?.remove_transition('value');
        this._target = 0;
        for (const {box, source} of this._items ?? []) {
            // Items the Dock has just thrown away cannot be touched any more.
            try {
                source.opacity = 255;
                box.width = -1;
                if (box.label)
                    box.label.translation_y = 0;
            } catch {}
        }
        this._items = null;
        this._layer?.destroy();
        this._layer = null;
        if (this._amount?.value)
            this._amount.value = 0;
    }
}
