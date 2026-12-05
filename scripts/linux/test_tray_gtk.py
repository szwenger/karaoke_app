"""Tests for tray.py's GTK behaviour on a private, invisible broadway display."""
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).parent


def gtk_available():
    check = 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk'
    return bool(shutil.which('broadwayd')) and subprocess.run([sys.executable, '-c', check], capture_output=True).returncode == 0


@unittest.skipUnless(gtk_available(), 'GTK 3 with broadwayd not installed')
class TrayGtkTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runtime = tempfile.TemporaryDirectory()
        cls.env = {k: v for k, v in os.environ.items() if k not in ('DISPLAY', 'WAYLAND_DISPLAY')}
        cls.env.update(
            XDG_RUNTIME_DIR=cls.runtime.name, GDK_BACKEND='broadway', BROADWAY_DISPLAY=':23',
            NO_AT_BRIDGE='1', PYTHONDONTWRITEBYTECODE='1', DBUS_SESSION_BUS_ADDRESS='unix:path=/nonexistent',
        )
        cls.broadway = subprocess.Popen(['broadwayd', ':23'], env=cls.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(1)

    @classmethod
    def tearDownClass(cls):
        cls.broadway.terminate()
        cls.broadway.wait()
        cls.runtime.cleanup()

    def run_python(self, code):
        result = subprocess.run(
            [sys.executable, '-c', f'import sys; sys.path.insert(0, {str(HERE)!r})\n{code}'],
            env=self.env, capture_output=True, text=True, timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_quit_ends_an_open_dialog(self):
        out = self.run_python(
            'import tray\n'
            'from gi.repository import GLib, Gtk\n'
            'host = tray.TrayHost(None)\n'
            'Gtk.main_quit = lambda: None\n'
            'GLib.timeout_add(200, lambda: host.quit())\n'
            'GLib.timeout_add(5000, lambda: (print("STUCK", flush=True), sys.exit(1), __import__("os")._exit(1)))\n'
            'tray.show_dialog("Admin PIN: 1")\n'
            'print("closed")\n'
        )
        self.assertEqual(out.strip(), 'closed')

    def test_without_the_appindicator_library_the_window_fallback_is_used(self):
        out = self.run_python(
            'import gi\n'
            'real = gi.require_version\n'
            'def require(name, version):\n'
            '    if name == "AppIndicator3": raise ValueError("not installed")\n'
            '    real(name, version)\n'
            'gi.require_version = require\n'
            'import tray\n'
            'print(tray.AppIndicator3, tray.has_tray_support())\n'
        )
        self.assertEqual(out.strip(), 'None False')


if __name__ == '__main__':
    unittest.main()
