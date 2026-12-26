// SPDX-License-Identifier: GPL-3.0-or-later
//
// Helpers shared by the other files.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/** The value `t` of the way from `a` to `b`. */
export const lerp = (a, b, t) => a + (b - a) * t;
/** `v`, kept between `lo` and `hi`. */
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Cuts an actor to a rounded rectangle; Clutter clips are always square. */
export const RoundedClip = GObject.registerClass(
class MacSpacesRoundedClip extends Shell.GLSLEffect {
    constructor(radius) {
        super();
        this._radius = radius;
        this._size = this.get_uniform_location('ms_size');
        this._rad = this.get_uniform_location('ms_radius');
    }

    // The distance to the rounded edge gives a smooth, one pixel wide border.
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT,
            'uniform vec2 ms_size; uniform float ms_radius;',
            `vec2 ms_p = abs(cogl_tex_coord_in[0].st - 0.5) * ms_size - (ms_size * 0.5 - ms_radius);
             float ms_d = length(max(ms_p, 0.0)) + min(max(ms_p.x, ms_p.y), 0.0) - ms_radius;
             cogl_color_out *= 1.0 - smoothstep(-1.0, 0.5, ms_d);`, false);
    }

    vfunc_paint_target(node, paintContext) {
        const {actor} = this;
        this.set_uniform_float(this._size, 2, [actor.width, actor.height]);
        this.set_uniform_float(this._rad, 1, [this._radius]);
        super.vfunc_paint_target(node, paintContext);
    }
});

/** Puts `actor` over the windows and the menu bar, but under the Dock. */
export function addBelowDock(actor) {
    const {uiGroup} = Main.layoutManager;
    const dock = findDock();
    // Liquid Glass keeps the Dock's glass right behind it.
    const glass = dock?.get_previous_sibling();
    if (dock)
        uiGroup.insert_child_below(actor, glass?.name === 'liquid-glass-bg-actor' ? glass : dock);
    else
        uiGroup.insert_child_above(actor, Main.layoutManager.panelBox);
}

/** Dash to Dock's actor on the main monitor, or null. */
export function findDock() {
    return Main.layoutManager.uiGroup.get_children()
        .find(a => a.get_name?.() === 'dashtodockContainer') ?? null;
}

/** A label with its text in the middle; St only aligns text inside its own width. */
export function centeredLabel(params) {
    const label = new St.Label(params);
    label.clutter_text.set({
        x_expand: true, x_align: Clutter.ActorAlign.CENTER, ellipsize: Pango.EllipsizeMode.END,
    });
    return label;
}

/** The Liquid Glass extension, which draws the glass. */
export const GLASS_UUID = 'liquid-glass@thinkingcoding1231.gmail.com';
// The Liquid Glass shader needs this much room around the shape.
const PAD = 20;

/**
 * Glass drawn by the Liquid Glass extension, following a rectangle. Resolves
 * to null when that extension is off, so callers need a plain look as well.
 * `kind` is the part of Liquid Glass whose settings it uses.
 */
export async function createGlass(root, getRect, radius, kind = 'launcher') {
    const ext = Main.extensionManager.lookup(GLASS_UUID);
    if (!ext?.stateObj || ext.state !== 1)
        return null;
    const {BackdropGlass} = await import(`file://${ext.path}/dist/rendering/backdropGlass.js`);
    const {hexToColorArray} = await import(`file://${ext.path}/dist/animation.js`);
    const settings = ext.stateObj.getSettings();
    const glass = new BackdropGlass({
        extensionPath: ext.path, settings, logger: {log() {}, error() {}, warn() {}},
        owner: kind, outline: kind,
        // Lets it skip the work while windows cover it.
        underWindows: kind === 'desktop-widget',
    });
    glass.setPadding(PAD);
    glass.setIsDock(false);
    glass.setShadowMaxRadius(50);
    glass.setTintColor(...hexToColorArray(settings.get_string(`${kind}-tint-color`)));
    glass.setTintStrength(settings.get_double(`${kind}-tint-strength`));
    glass.setBlurRadius(settings.get_int(`${kind}-blur-radius`));
    glass.setCornerRadius(radius);
    glass.setBrightness(settings.get_double(`${kind}-brightness`));
    glass.setContrast(settings.get_double(`${kind}-contrast`));
    glass.setSaturation(settings.get_double(`${kind}-saturation`));
    root.insert_child_at_index(glass, 0);
    const sync = () => {
        const [x, y, w, h] = getRect();
        if (!(w > 1 && h > 1))
            return;
        glass.set_position(0, 0);
        glass.set_size(root.width, root.height);
        glass.setResolution(root.width, root.height);
        glass.setGlassGeometry(x - PAD, y - PAD, w + PAD * 2, h + PAD * 2);
        glass.syncSources();
    };
    const id = global.stage.connect('before-update', sync);
    return {
        destroy() {
            global.stage.disconnect(id);
            glass.cleanup();
        },
    };
}
