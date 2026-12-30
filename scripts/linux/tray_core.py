"""Everything the Linux tray does that isn't GTK, so it can be tested headlessly."""
import fcntl
import json
import os
import signal
import subprocess
import tempfile
import urllib.error
import urllib.request

# The endpoints trust loopback (see src/auth.js), and a proxy from the
# environment must never sit between the tray and its own server.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

_ACTION_TIMEOUTS = {'rescan': 300, 'optimize': 1800}


def _request(port, path, method='GET', timeout=3):
    request = urllib.request.Request(f'http://localhost:{port}{path}', method=method)
    with _opener.open(request, timeout=timeout) as response:
        return json.load(response)


def server_is_up(port):
    try:
        with _opener.open(f'http://localhost:{port}/api/queue', timeout=2):
            return True
    except urllib.error.HTTPError as err:
        err.close()
        return True
    except TimeoutError:
        return True  # something holds the port but is busy
    except OSError:
        return False


def get_admin_pin(port):
    return str(_request(port, '/api/admin/pin')['pin'])


def _error_message(err):
    if isinstance(err, urllib.error.HTTPError):
        with err:
            try:
                return json.load(err)['error']
            except (ValueError, KeyError, TypeError):
                pass
    return str(getattr(err, 'reason', err))


def run_library_action(port, action):
    """Returns the sentence to show. Failures start with "Couldn't"."""
    try:
        result = _request(port, f'/api/library/{action}', method='POST', timeout=_ACTION_TIMEOUTS[action])
    except (OSError, ValueError) as err:
        return f"Couldn't {action} the library: {_error_message(err)}"
    count = result.get('songCount')
    if action == 'rescan':
        if result.get('cancelled'):
            return f'Library rescan cancelled: {count} song(s) unchanged.'
        return f"Library rescanned: {count} song(s), {result.get('added')} added, {result.get('removed')} removed."
    extracted = result.get('extracted')
    if result.get('cancelled'):
        return f'Library optimize cancelled: {extracted}/{count} thumbnail(s) extracted so far.'
    return f'Library optimized: {extracted}/{count} thumbnail(s) extracted.'


def media_dir_warning(env=os.environ):
    """What to tell the user about the song folder, or None if it is fine."""
    folder = env.get('MEDIA_DIR')
    if not folder:
        return 'No song folder is set, so the song list is empty. Choose one in the control center.'
    if not os.path.isdir(folder):
        return f'The song folder is not available: {folder}'
    return None


def config_path(env, repo_root):
    """Where the user's config.local.json lives (installed packages move it)."""
    return env.get('KARAOKE_CONFIG_PATH') or os.path.join(repo_root, 'config.local.json')


def pick_indicator(require):
    """The tray library to load, or None. Ubuntu and Debian ship only Ayatana's."""
    for namespace in ('AppIndicator3', 'AyatanaAppIndicator3'):
        try:
            require(namespace, '0.1')
        except ValueError:
            continue
        return namespace
    return None


def lock_path(env=os.environ):
    runtime = env.get('XDG_RUNTIME_DIR')
    if runtime:
        return os.path.join(runtime, 'karaoke-app.lock')
    return os.path.join(tempfile.gettempdir(), f'karaoke-app-{os.getuid()}.lock')


def acquire_instance_lock(path):
    """The open, locked file (keep it for as long as the app runs), or None.

    A port probe isn't enough: the server only starts listening after its
    library scan. launch.sh takes the same lock when it runs without a tray.
    """
    handle = open(path, 'a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def start_server(repo_root, log_path):
    os.makedirs(os.path.dirname(log_path), exist_ok=True)
    with open(log_path, 'w') as log:
        # Own session: the whole tree (node, mpv, headless Chromium) can be
        # cleaned up as one process group.
        return subprocess.Popen(
            ['node', 'src/server.js'],
            cwd=repo_root,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def stop_server(proc, timeout=8):
    """SIGTERM so server.js can close mpv itself, then kill whatever is left."""
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            pass
    try:
        # Leftovers: mpv survives if the server died before (or without)
        # running its own shutdown handler, e.g. mid boot scan.
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()
