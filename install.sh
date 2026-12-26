#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Gives a Fedora GNOME desktop the look and feel of macOS with Liquid Glass.
# Everything goes into your home folder; only the Fedora packages need sudo.
# The themes and extensions of other projects are downloaded from where their
# authors publish them, at the exact versions this was tested with.
#
# Undo it all with uninstall.sh.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
data=${XDG_DATA_HOME:-$HOME/.local/share}
config=${XDG_CONFIG_HOME:-$HOME/.config}
state=${XDG_STATE_HOME:-$HOME/.local/state}/fedora-liquid-glass
ext=$data/gnome-shell/extensions
backup=$state/backup

# Pinned commits of the projects that are fetched with git.
GTK_THEME=(https://github.com/vinceliuice/MacTahoe-gtk-theme 1e45e19f510edb8cde18fa84d6cd5319f60b086b)
ICON_THEME=(https://github.com/vinceliuice/MacTahoe-icon-theme 839848b9a8a38a92a6936e30c4abe35cc6f2546d)
LIQUID_GLASS=(https://github.com/ryohsuke1231/liquid-glass 9962d0b2b8c407037744c3eb4715c59af4a7eab8)

# Pinned releases from extensions.gnome.org: uuid, version tag, sha256.
EXTENSIONS=(
    "kiwi@kemma 80395 f8d9cbb2ba81849adba173e13b909d05899b796b6b9996e9693c447e415f08f5"
    "kiwimenu@kemma 80304 0df783e9a7dd0249d3cf54c02e52951ab5df856cc142c1fa137c22b5d147203c"
    "compiz-alike-magic-lamp-effect@hermes83.github.com 76122 a3a445a0f0329b581fec6edd2c33f143eec9b267cbb9b028bb6d7bff990cc420"
    "rounded-window-corners@fxgn 73032 648c9f30ed3b1489fbfd1f63437fe9d8520857f0644c08774a23f369a0f531b3"
    "global-menu@unmade.space 77688 d74de95ddee17eb79c792d4d96a48c0cdb9936b25ee22fc2dbb156281dc43261"
)
GLASS_UUID=liquid-glass@thinkingcoding1231.gmail.com
OWN_UUID=mac-spaces@neonjava
# These change the same parts of the desktop, so they are switched off.
CONFLICTS=(blur-my-shell@aunetx dash-to-panel@jderose9.github.com ubuntu-dock@ubuntu.com)

PACKAGES=(gnome-shell-extension-dash-to-dock gnome-shell-extension-user-theme
    git-core curl unzip patch sassc glib2 glib2-devel dconf adwaita-sans-fonts)

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

check_system() {
    [ "$(id -u)" -ne 0 ] || die "Run this as your normal user, not with sudo."
    command -v gnome-shell >/dev/null || die "GNOME Shell was not found."
    local version
    version=$(gnome-shell --version | grep -oE '[0-9]+' | head -1)
    [ "$version" = 50 ] || die "This needs GNOME Shell 50; you have $version."
    grep -q '^ID=fedora' /etc/os-release || say "This is only tested on Fedora."
}

install_packages() {
    local missing=()
    for p in "${PACKAGES[@]}"; do rpm -q "$p" >/dev/null 2>&1 || missing+=("$p"); done
    [ ${#missing[@]} -eq 0 ] && return
    say "Installing Fedora packages: ${missing[*]}"
    sudo dnf install -y "${missing[@]}"
}

# fetch_git URL COMMIT FOLDER
fetch_git() {
    git init -q "$3"
    git -C "$3" fetch -q --depth 1 "$1" "$2"
    git -C "$3" -c advice.detachedHead=false checkout -q FETCH_HEAD
}

fetch_extension() {
    local uuid=$1 tag=$2 sum=$3
    curl -sfL -o "$work/$uuid.zip" \
        "https://extensions.gnome.org/download-extension/$uuid.shell-extension.zip?version_tag=$tag"
    echo "$sum  $work/$uuid.zip" | sha256sum -c --quiet - || die "$uuid is not the file that was tested."
    unzip -qo "$work/$uuid.zip" -d "$work/extensions/$uuid"
}

download() {
    say "Downloading the themes and extensions (about 200 MB)"
    mkdir -p "$work/extensions"
    local jobs=() e
    fetch_git "${GTK_THEME[@]}" "$work/gtk" & jobs+=($!)
    fetch_git "${ICON_THEME[@]}" "$work/icons" & jobs+=($!)
    fetch_git "${LIQUID_GLASS[@]}" "$work/glass" & jobs+=($!)
    for e in "${EXTENSIONS[@]}"; do
        # shellcheck disable=SC2086 # split into uuid, tag and checksum
        fetch_extension $e & jobs+=($!)
    done
    for e in "${jobs[@]}"; do wait "$e" || die "A download failed. Nothing has been changed."; done
    cp -r "$work/glass/$GLASS_UUID" "$work/extensions/"
    patch -s -d "$work/extensions/$GLASS_UUID" -p1 < "$here/patches/liquid-glass-refresh-rate.patch"
    cp -r "$here/extensions/$OWN_UUID" "$work/extensions/"
    for e in "$work"/extensions/*/schemas; do glib-compile-schemas "$e"; done
}

build_themes() {
    say "Building the theme and icons"
    # Both installers get a throwaway home folder, and no way to use sudo.
    mkdir -p "$work/home/.config" "$work/bin"
    printf '#!/bin/sh\nexit 1\n' > "$work/bin/sudo"; chmod +x "$work/bin/sudo"
    sed -i 's/^  install_app$/  :/' "$work/gtk/install.sh"
    (cd "$work/gtk" && env HOME="$work/home" XDG_CONFIG_HOME="$work/home/.config" PATH="$work/bin:$PATH" \
        TERM=xterm-256color ./install.sh -d "$work/home/.themes" -c dark -l --round --shell -i apple -sf \
        </dev/null >"$work/gtk.log" 2>&1) || die "The theme could not be built: $(tail -3 "$work/gtk.log")"
    (cd "$work/icons" && env HOME="$work/home" PATH="$work/bin:$PATH" \
        ./install.sh -d "$work/home/icons" </dev/null >"$work/icons.log" 2>&1) \
        || die "The icons could not be built: $(tail -3 "$work/icons.log")"
    cp -r "$work/icons/cursors/dist" "$work/home/icons/MacTahoe-cursors"
}

# Saves the settings and files as they are now. A second run keeps the first
# backup, so uninstall.sh always goes back to the original desktop.
save_old() {
    [ -e "$backup/done" ] && return
    say "Saving your current settings in $backup"
    mkdir -p "$backup/files"
    : > "$state/installed"
    local d
    for d in shell desktop mutter; do dconf dump "/org/gnome/$d/" > "$backup/$d.ini"; done
    touch "$backup/done"
}

# put SOURCE TARGET: installs a file or folder, and remembers how to undo it.
put() {
    if ! grep -qxF "$2" "$state/installed"; then
        [ -e "$2" ] || [ -L "$2" ] && { mkdir -p "$backup/files$(dirname "$2")"; cp -a "$2" "$backup/files$2"; }
        echo "$2" >> "$state/installed"
    fi
    rm -rf "$2"; mkdir -p "$(dirname "$2")"; cp -a "$1" "$2"
}

install_files() {
    say "Installing into your home folder"
    local f v
    for f in "$work"/home/.themes/*; do put "$f" "$HOME/.themes/${f##*/}"; done
    for f in "$work"/home/icons/MacTahoe{,-dark,-cursors}; do put "$f" "$data/icons/${f##*/}"; done
    for f in "$work"/extensions/*; do put "$f" "$ext/${f##*/}"; done
    put "$here/extensions/$OWN_UUID/data/io.github.neonjava.MacSpaces.Apps.desktop" \
        "$data/applications/io.github.neonjava.MacSpaces.Apps.desktop"

    # Modern GNOME apps ignore themes and read their look from here instead.
    for f in assets windows-assets gtk-Dark.css; do put "$work/home/.config/gtk-4.0/$f" "$config/gtk-4.0/$f"; done
    ln -sfn gtk-Dark.css "$work/link"
    for f in gtk.css gtk-dark.css; do put "$work/link" "$config/gtk-4.0/$f"; done
    for v in 3.0 4.0; do
        cat > "$work/settings.ini" <<INI
[Settings]
gtk-theme-name=MacTahoe-Dark
gtk-icon-theme-name=MacTahoe-dark
gtk-cursor-theme-name=MacTahoe-cursors
gtk-font-name=Adwaita Sans 11
gtk-application-prefer-dark-theme=1
INI
        put "$work/settings.ini" "$config/gtk-$v/settings.ini"
    done
}

# Prints a GSettings list of strings with some items added and others left out.
edit_list() {
    python3 -Ic 'import ast, sys
now, add, drop = (sys.argv[1].removeprefix("@as "), sys.argv[2].split(), sys.argv[3].split())
items = [i for i in ast.literal_eval(now) if i not in drop]
print(items + [i for i in add if i not in items])' "$1" "$2" "$3"
}

apply_settings() {
    say "Applying the settings"
    local i=org.gnome.desktop.interface e=/org/gnome/shell/extensions uuids
    gsettings set $i color-scheme prefer-dark
    gsettings set $i gtk-theme MacTahoe-Dark
    gsettings set $i icon-theme MacTahoe-dark
    gsettings set $i cursor-theme MacTahoe-cursors
    gsettings set $i font-name 'Adwaita Sans 11'
    gsettings set $i document-font-name 'Adwaita Sans 11'
    gsettings set $i enable-hot-corners false
    gsettings set org.gnome.desktop.wm.preferences button-layout close,minimize,maximize:
    # Desktops are added and removed by hand in Mission Control, as on a Mac.
    gsettings set org.gnome.mutter dynamic-workspaces false
    gsettings set org.gnome.desktop.wm.preferences num-workspaces 3

    dconf write $e/user-theme/name "'MacTahoe-Dark'"
    dconf reset -f $e/dash-to-dock/
    dconf load $e/dash-to-dock/ < "$here/config/dock.ini"
    dconf load $e/liquid-glass/ < "$here/config/glass.ini"
    dconf load $e/ < "$here/config/extensions.ini"

    gsettings set org.gnome.shell favorite-apps "$(edit_list "$(gsettings get org.gnome.shell favorite-apps)" \
        io.github.neonjava.MacSpaces.Apps.desktop "")"
    uuids="user-theme@gnome-shell-extensions.gcampax.github.com dash-to-dock@micxgx.gmail.com"
    uuids+=" global-menu@unmade.space kiwi@kemma kiwimenu@kemma compiz-alike-magic-lamp-effect@hermes83.github.com"
    uuids+=" rounded-window-corners@fxgn $OWN_UUID $GLASS_UUID"
    gsettings set org.gnome.shell enabled-extensions \
        "$(edit_list "$(gsettings get org.gnome.shell enabled-extensions)" "$uuids" "${CONFLICTS[*]}")"
    gsettings set org.gnome.shell disabled-extensions \
        "$(edit_list "$(gsettings get org.gnome.shell disabled-extensions)" "${CONFLICTS[*]}" "$uuids")"
    gsettings set org.gnome.shell disable-user-extensions false
}

# Flatpak apps cannot see the home folder's themes unless they are allowed to.
theme_flatpaks() {
    command -v flatpak >/dev/null || return 0
    local f=$data/flatpak/overrides/global
    if ! grep -qxF "$f" "$state/installed"; then
        [ -e "$f" ] && { mkdir -p "$backup/files$(dirname "$f")"; cp -a "$f" "$backup/files$f"; }
        echo "$f" >> "$state/installed"
    fi
    flatpak override --user --env=GTK_THEME=MacTahoe-Dark \
        --filesystem=~/.themes:ro --filesystem=xdg-config/gtk-4.0:ro
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
check_system
install_packages
download
build_themes
save_old
install_files
apply_settings
theme_flatpaks
say "Done. Log out and in again to see it. uninstall.sh brings the old desktop back."
