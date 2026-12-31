import Gio from 'gi://Gio';

function execStatus(argv) {
    const proc = new Gio.Subprocess({
        argv,
        flags: Gio.SubprocessFlags.NONE,
    });
    proc.init(null);
    proc.wait(null);
    return proc.get_exit_status();
}

function execSh(command) {
    return execStatus(['/bin/sh', '-c', command]);
}

export function execHideTitlebars() {
    // If there isn't a matching prefixed & suffixed line in gtk.css, then append the CSS line.
    // Before appending the line, do a sanity check whether a newline is missing before EOF.
    // Also insert a leading newline for non-existent files, for consistency with empty files.
    // If there is a prefixed & suffixed line but otherwise different, exit with status 67.
    // See GNOME/gtk gtk/theme/Default/_common.scss
    return execSh(
        // Copy and run for raw text (include the following ');' below): console.log(
        "css_line='" +
            '/* Context + Window Title GNOME shell extension, ' +
            'Hide Titlebars: do NOT modify or break this single line */' +
            'window.tiled-top > .titlebar.default-decoration, ' +
            'window.tiled-bottom > .titlebar.default-decoration, ' +
            'window.tiled-left > .titlebar.default-decoration, ' +
            'window.tiled-right > .titlebar.default-decoration ' +
            '{ margin-top: -999px; opacity: 0; }/* single line ends */' +
            "'; for config_gtk in ~/.config/gtk-3.0 ~/.config/gtk-4.0; do " +
            "css_old=$(grep -se '^/\\* Context + Window Title GNOME shell extension, " +
            'Hide Titlebars:.*/\\* single line ends \\*/$\' "$config_gtk/gtk.css") && ' +
            '{ if [ "$css_line" != "$css_old" ]; then exit 67; fi; } || ' +
            '{ mkdir -p "$config_gtk" && { [ -f "$config_gtk/gtk.css" ] && ' +
            'tail -c1 < "$config_gtk/gtk.css" | read -r _ && ' +
            'printf \'%s\\n\' "$css_line" >> "$config_gtk/gtk.css" || ' +
            'printf \'\\n%s\\n\' "$css_line" >> "$config_gtk/gtk.css"; }; }; done'
    );
}

export function execUnhideTitlebars() {
    // Delete all prefixed & suffixed lines in gtk.css
    return execSh(
        // Copy and run for raw text: console.log(
        'for config_gtk in ~/.config/gtk-3.0 ~/.config/gtk-4.0; ' +
            "do sed -i '/^" +
            '\\/\\* Context + Window Title GNOME shell extension, ' +
            'Hide Titlebars:.*\\/\\* single line ends \\*\\/' +
            '$/d\' "$config_gtk/gtk.css"; done'
    );
}
