#!/usr/bin/env python3
"""Linux tray host for the karaoke server, counterpart of scripts/tray.ps1.

Started by launch.sh. All non-GTK behaviour lives in tray_core.py.
"""
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

import gi

gi.require_version('Gtk', '3.0')
from gi.repository import Gio, GLib, Gtk  # noqa: E402

try:  # newer PyGObject moved the Unix-only calls into their own namespace
    gi.require_version('GLibUnix', '2.0')
    from gi.repository import GLibUnix  # noqa: E402

    add_signal = GLibUnix.signal_add
except (ImportError, ValueError, AttributeError):
    add_signal = GLib.unix_signal_add

import tray_core  # noqa: E402

AppIndicator3 = None
indicator_namespace = tray_core.pick_indicator(gi.require_version)
if indicator_namespace:
    try:
        AppIndicator3 = getattr(__import__('gi.repository', fromlist=[indicator_namespace]), indicator_namespace)
    except (ImportError, AttributeError):
        pass

REPO_ROOT = Path(__file__).resolve().parents[2]
PORT = int(os.environ.get('PORT') or 3000)
URL = f'http://localhost:{PORT}/'
STATE_HOME = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local' / 'state')
LOG_PATH = STATE_HOME / 'karaoke-app' / 'server.log'
ICON_PATH = REPO_ROOT / 'public' / 'icons' / 'icon-192.png'
TITLE = 'Karaoke Server'


def xdg_open(target):
    subprocess.Popen(['xdg-open', str(target)], start_new_session=True)


def notify(message):
    if shutil.which('notify-send'):
        subprocess.Popen(['notify-send', '--app-name', TITLE, '--icon', str(ICON_PATH), TITLE, message])
    else:
        print(message, flush=True)


# dialog.run() has its own main loop that Gtk.main_quit() can't end.
open_dialogs = set()


def show_dialog(message, kind=Gtk.MessageType.INFO):
    dialog = Gtk.MessageDialog(message_type=kind, buttons=Gtk.ButtonsType.OK, text=TITLE)
    dialog.format_secondary_text(message)
    dialog.set_keep_above(True)
    open_dialogs.add(dialog)
    dialog.run()
    open_dialogs.discard(dialog)
    dialog.destroy()
    while Gtk.events_pending():
        Gtk.main_iteration()


def has_tray_support():
    """Stock GNOME shows no tray icons unless the AppIndicator extension runs."""
    if AppIndicator3 is None:
        return False
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        reply = bus.call_sync(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'NameHasOwner',
            GLib.Variant('(s)', ('org.kde.StatusNotifierWatcher',)),
            GLib.VariantType('(b)'), Gio.DBusCallFlags.NONE, 2000, None,
        )
    except GLib.Error:
        return False
    return reply.unpack()[0]


class TrayHost:
    def __init__(self, server):
        self.server = server
        self.ready = False
        self.quitting = False
        self.indicator = None
        self.window = None

    def actions(self):
        return [
            ('Open control center', self.open_control_center),
            ('Change song folder...', lambda: self.open_control_center('#song-folder')),
            ('Settings', lambda: self.open_control_center('#settings')),
            ('Show admin PIN', self.show_pin),
            ('Rescan library', lambda: self.library_action('rescan')),
            ('Optimize library (extract thumbnails)', lambda: self.library_action('optimize')),
            ('Open config file (advanced)', self.open_config),
            None,
            ('Quit', self.quit),
        ]

    def build_indicator(self):
        menu = Gtk.Menu()
        for action in self.actions():
            if action is None:
                menu.append(Gtk.SeparatorMenuItem())
                continue
            label, handler = action
            item = Gtk.MenuItem(label=label)
            item.connect('activate', lambda _item, run=handler: run())
            menu.append(item)
        menu.show_all()
        self.indicator = AppIndicator3.Indicator.new(
            'karaoke-app', str(ICON_PATH), AppIndicator3.IndicatorCategory.APPLICATION_STATUS
        )
        self.indicator.set_title(f'{TITLE} (starting...)')
        self.indicator.set_menu(menu)
        self.indicator.set_status(AppIndicator3.IndicatorStatus.ACTIVE)

    def build_window(self):
        self.window = Gtk.Window(title=f'{TITLE} (starting...)')
        self.window.set_icon_from_file(str(ICON_PATH))
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, margin=12)
        for action in self.actions():
            if action is None:
                box.add(Gtk.Separator())
                continue
            label, handler = action
            button = Gtk.Button(label=label)
            button.connect('clicked', lambda _button, run=handler: run())
            box.add(button)
        note = Gtk.Label(
            label='For a tray icon instead of this window, install libappindicator-gtk3 and '
            'enable gnome-shell-extension-appindicator, then log in again.\n'
            'Closing this window stops the server.',
            wrap=True,
            max_width_chars=40,
        )
        box.add(note)
        self.window.add(box)
        self.window.connect('delete-event', lambda *_: self.quit() or True)
        self.window.show_all()

    def set_title(self, title):
        if self.indicator:
            self.indicator.set_title(title)
        if self.window:
            self.window.set_title(title)

    def open_control_center(self, section=''):
        if not self.ready:
            notify('The server is still starting. It opens the control center as soon as it is ready.')
            return
        xdg_open(URL + section)

    def show_pin(self):
        def work():
            try:
                message, kind = f'Admin PIN: {tray_core.get_admin_pin(PORT)}', Gtk.MessageType.INFO
            except (OSError, ValueError, KeyError):
                message, kind = "Couldn't reach the server to read the PIN. Is it still starting?", Gtk.MessageType.WARNING
            GLib.idle_add(lambda: show_dialog(message, kind))

        threading.Thread(target=work, daemon=True).start()

    def library_action(self, action):
        def work():
            message = tray_core.run_library_action(PORT, action)
            if message.startswith("Couldn't"):
                GLib.idle_add(lambda: show_dialog(message, Gtk.MessageType.WARNING))
            else:
                notify(message)

        notify('Rescanning the library...' if action == 'rescan' else 'Extracting thumbnails...')
        threading.Thread(target=work, daemon=True).start()

    def open_config(self):
        config = Path(tray_core.config_path(os.environ, REPO_ROOT))
        if not config.exists():
            config.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(REPO_ROOT / 'config.example.json', config)
        xdg_open(config)

    def quit(self):
        if self.quitting:
            return
        self.quitting = True
        if self.indicator:
            self.indicator.set_status(AppIndicator3.IndicatorStatus.PASSIVE)
        if self.window:
            self.window.hide()
        for dialog in list(open_dialogs):
            dialog.response(Gtk.ResponseType.DELETE_EVENT)
        Gtk.main_quit()

    def tick(self):
        """Every 2 s: notice a dead server, and announce a ready one once."""
        if self.quitting:
            return False
        if self.server.poll() is not None:
            show_dialog(f'The karaoke server stopped unexpectedly.\n\nLog: {LOG_PATH}', Gtk.MessageType.ERROR)
            self.quit()
            return False
        if not self.ready and tray_core.server_is_up(PORT):
            self.ready = True
            self.set_title(TITLE)
            notify('The karaoke server is ready.')
            xdg_open(URL)
        return True


def main():
    lock = tray_core.acquire_instance_lock(tray_core.lock_path())
    if tray_core.server_is_up(PORT):
        xdg_open(URL)
        return 0
    if lock is None:
        notify('The karaoke app is already starting. The control center opens when it is ready.')
        return 0

    try:
        server = tray_core.start_server(str(REPO_ROOT), str(LOG_PATH))
    except OSError as err:
        show_dialog(f"Couldn't start the karaoke server:\n{err}", Gtk.MessageType.ERROR)
        return 1

    try:
        host = TrayHost(server)
        for signum in (1, 2, 15):  # SIGHUP, SIGINT, SIGTERM
            add_signal(GLib.PRIORITY_HIGH, signum, lambda: host.quit() or True)
        if has_tray_support():
            host.build_indicator()
        else:
            host.build_window()
        notify('Starting the karaoke server. A large song folder can take a few minutes.')
        warning = tray_core.media_dir_warning()
        if warning:
            notify(warning)
        GLib.timeout_add_seconds(2, host.tick)
        Gtk.main()
    finally:
        tray_core.stop_server(server)
        lock.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
