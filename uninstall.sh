#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Undoes install.sh: removes what it added, puts replaced files back and
# restores the GNOME settings from before. Fedora packages stay installed.
set -euo pipefail

state=${XDG_STATE_HOME:-$HOME/.local/state}/fedora-liquid-glass
backup=$state/backup

[ -e "$backup/done" ] || { echo "There is no backup in $backup, so there is nothing to undo." >&2; exit 1; }

for d in shell desktop mutter; do
    dconf reset -f "/org/gnome/$d/"
    dconf load "/org/gnome/$d/" < "$backup/$d.ini"
done

while IFS= read -r path; do
    # Only ever touch what install.sh wrote below the home folder.
    case $path in "$HOME"/?*) ;; *) echo "Skipping $path" >&2; continue ;; esac
    rm -rf "$path"
    if [ -e "$backup/files$path" ] || [ -L "$backup/files$path" ]; then
        cp -a "$backup/files$path" "$path"
    fi
done < "$state/installed"

# Where the widgets were moved to.
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/mac-spaces-widgets.json"
rm -rf "$state"
echo "Your old desktop is back. Log out and in again to finish."
