"""Tests for tray_core: a fake HTTP server and fake child processes only."""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import tray_core  # noqa: E402


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class FakeServer:
    def __init__(self, routes):
        class Handler(BaseHTTPRequestHandler):
            def reply(self):
                status, body = routes.get((self.command, self.path), (404, {'error': 'not found'}))
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = reply

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.httpd.server_address[1]

    def __enter__(self):
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        return self.port

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()


def alive(pid):
    try:
        with open(f'/proc/{pid}/stat') as f:
            return f.read().rsplit(')', 1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False


def wait_until(predicate, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


class HttpTests(unittest.TestCase):
    def test_server_is_up_for_any_http_answer_and_down_when_nothing_listens(self):
        with FakeServer({}) as port:
            self.assertTrue(tray_core.server_is_up(port))
        self.assertFalse(tray_core.server_is_up(free_port()))

    def test_get_admin_pin(self):
        with FakeServer({('GET', '/api/admin/pin'): (200, {'pin': '0421'})}) as port:
            self.assertEqual(tray_core.get_admin_pin(port), '0421')

    def action(self, name, status, body):
        with FakeServer({('POST', f'/api/library/{name}'): (status, body)}) as port:
            return tray_core.run_library_action(port, name)

    def test_rescan_messages(self):
        self.assertEqual(
            self.action('rescan', 200, {'songCount': 12, 'added': 2, 'removed': 1}),
            'Library rescanned: 12 song(s), 2 added, 1 removed.',
        )
        self.assertEqual(
            self.action('rescan', 200, {'songCount': 12, 'cancelled': True}),
            'Library rescan cancelled: 12 song(s) unchanged.',
        )
        self.assertEqual(
            self.action('rescan', 503, {'error': 'no media folder configured'}),
            "Couldn't rescan the library: no media folder configured",
        )

    def test_optimize_messages(self):
        self.assertEqual(
            self.action('optimize', 200, {'songCount': 9, 'extracted': 7}),
            'Library optimized: 7/9 thumbnail(s) extracted.',
        )
        self.assertEqual(
            self.action('optimize', 200, {'songCount': 9, 'extracted': 3, 'cancelled': True}),
            'Library optimize cancelled: 3/9 thumbnail(s) extracted so far.',
        )

    def test_action_against_a_stopped_server_reports_instead_of_raising(self):
        self.assertTrue(tray_core.run_library_action(free_port(), 'rescan').startswith("Couldn't rescan the library: "))


class ProcessTests(unittest.TestCase):
    def spawn(self, code):
        proc = subprocess.Popen(
            [sys.executable, '-c', code], stdout=subprocess.PIPE, text=True, start_new_session=True
        )
        self.addCleanup(proc.stdout.close)
        return proc

    def test_stop_server_terminates_a_polite_child(self):
        proc = self.spawn('import time; print("ready", flush=True); time.sleep(60)')
        proc.stdout.readline()
        tray_core.stop_server(proc, timeout=5)
        self.assertEqual(proc.returncode, -15)

    def test_stop_server_kills_a_child_that_ignores_sigterm_and_its_children(self):
        proc = self.spawn(
            'import signal, subprocess, sys, time\n'
            'signal.signal(signal.SIGTERM, signal.SIG_IGN)\n'
            'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
            'print(child.pid, flush=True)\n'
            'time.sleep(60)\n'
        )
        grandchild = int(proc.stdout.readline())
        tray_core.stop_server(proc, timeout=0.5)
        self.assertEqual(proc.returncode, -9)
        self.assertTrue(wait_until(lambda: not alive(grandchild)))

    def test_stop_server_cleans_up_children_left_by_a_crashed_server(self):
        proc = self.spawn(
            'import subprocess, sys\n'
            'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], stdout=subprocess.DEVNULL)\n'
            'print(child.pid, flush=True)\n'
        )
        grandchild = int(proc.stdout.readline())
        proc.wait()
        tray_core.stop_server(proc, timeout=1)
        self.assertTrue(wait_until(lambda: not alive(grandchild)))

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_start_server_runs_server_js_in_its_own_session_and_logs_output(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, 'src'))
            with open(os.path.join(root, 'src', 'server.js'), 'w') as f:
                f.write("console.log('out line'); console.error('err line'); setTimeout(() => {}, 60000);\n")
            log_path = os.path.join(root, 'state', 'server.log')
            proc = tray_core.start_server(root, log_path)
            try:
                self.assertEqual(os.getpgid(proc.pid), proc.pid)
                self.assertTrue(wait_until(lambda: {'out line', 'err line'} <= set(Path(log_path).read_text().split('\n'))))
            finally:
                tray_core.stop_server(proc, timeout=2)


class FolderWarningTests(unittest.TestCase):
    def test_warns_about_a_missing_or_unset_song_folder_only(self):
        self.assertIsNone(tray_core.media_dir_warning({'MEDIA_DIR': tempfile.gettempdir()}))
        self.assertIn('/run/media/nobody/USB', tray_core.media_dir_warning({'MEDIA_DIR': '/run/media/nobody/USB'}))
        self.assertIn('No song folder', tray_core.media_dir_warning({'MEDIA_DIR': ''}))


class InstanceLockTests(unittest.TestCase):
    def test_only_one_instance_can_hold_the_lock(self):
        with tempfile.TemporaryDirectory() as runtime:
            path = tray_core.lock_path({'XDG_RUNTIME_DIR': runtime})
            self.assertEqual(path, os.path.join(runtime, 'karaoke-app.lock'))
            first = tray_core.acquire_instance_lock(path)
            self.assertIsNotNone(first)
            self.assertIsNone(tray_core.acquire_instance_lock(path))
            first.close()
            again = tray_core.acquire_instance_lock(path)
            self.assertIsNotNone(again)
            again.close()


class InstalledLayoutTest(unittest.TestCase):
    def test_config_path_follows_the_environment(self):
        self.assertEqual(tray_core.config_path({'KARAOKE_CONFIG_PATH': '/home/x/c.json'}, '/app'), '/home/x/c.json')
        self.assertEqual(tray_core.config_path({}, '/app'), os.path.join('/app', 'config.local.json'))

    def pick(self, *available):
        def require(namespace, version):
            if namespace not in available:
                raise ValueError(f'{namespace} not available')

        return tray_core.pick_indicator(require)

    def test_pick_indicator_prefers_appindicator_then_ayatana(self):
        self.assertEqual(self.pick('AppIndicator3', 'AyatanaAppIndicator3'), 'AppIndicator3')
        self.assertEqual(self.pick('AyatanaAppIndicator3'), 'AyatanaAppIndicator3')
        self.assertIsNone(self.pick())


if __name__ == '__main__':
    unittest.main()
