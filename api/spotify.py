"""Single-track spotDL import. Audio is persisted privately, never in a response body."""
from http.server import BaseHTTPRequestHandler
import base64, datetime, hashlib, hmac, json, math, os, re, subprocess, sys, tempfile, time, uuid, queue, threading
from pathlib import Path
from urllib.parse import urlparse, quote


def _header(headers, name):
    value = headers.get(name)
    if value is not None:
        return value
    target = name.lower()
    for key, val in headers.items():
        if isinstance(key, str) and key.lower() == target:
            return val
    return None


def signing_secret():
    # Keep synchronized with signingSecret() in server/auth.ts.
    user_password = os.environ.get('USER_PASSWORD', '')
    admin_password = os.environ.get('ADMIN_PASSWORD', '')
    if admin_password:
        return f'{user_password}:{admin_password}'
    return user_password


def same_origin(headers):
    origin = _header(headers, 'Origin')
    if not origin:
        return True
    try:
        parsed = urlparse(origin)
        if parsed.scheme not in ('http', 'https') or not parsed.netloc:
            return False
        origin_host = parsed.netloc
        if parsed.scheme == 'http' and origin_host.endswith(':80'):
            origin_host = origin_host[:-3]
        elif parsed.scheme == 'https' and origin_host.endswith(':443'):
            origin_host = origin_host[:-4]
        return origin_host == _header(headers, 'Host')
    except Exception:
        return False


def session_cookie_token(headers):
    raw = str(_header(headers, 'Cookie') or '')
    prefix = 'aces_music_session='
    for entry in raw.split(';'):
        item = entry.strip()
        if item.startswith(prefix):
            return item[len(prefix):]
    return ''


def export_password_version(name):
    # Keep synchronized with exportPasswordVersion() in server/exportIdentity.ts.
    try:
        accounts = json.loads(os.environ.get('MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES', '') or '{}')
        if not isinstance(accounts, dict) or name not in accounts:
            return None
        digest = accounts[name]
        if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest):
            return None
        raw = f'{name}\0{digest}'.encode('utf-8')
        return base64.urlsafe_b64encode(hashlib.sha256(raw).digest()).decode('ascii').rstrip('=')
    except Exception:
        return None


def verify_session(headers):
    # Keep synchronized with inspectSession() in server/auth.ts.
    if not same_origin(headers):
        return ('invalid_origin', None)
    try:
        secret = signing_secret()
        if not secret:
            return ('unauthenticated', None)
        token = session_cookie_token(headers)
        if not token or len(token) > 2048:
            return ('unauthenticated', None)
        parts = token.split('.')
        if len(parts) != 2 or not parts[0] or not parts[1]:
            return ('unauthenticated', None)
        payload, signature = parts
        expected = base64.urlsafe_b64encode(
            hmac.new(
                secret.encode('utf-8'),
                ('aces-music-session:v1:' + payload).encode('utf-8'),
                hashlib.sha256,
            ).digest()
        ).decode('ascii').rstrip('=')
        if not hmac.compare_digest(signature, expected):
            return ('unauthenticated', None)
        data = json.loads(
            base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)).decode('utf-8')
        )
        if not isinstance(data, dict):
            return ('unauthenticated', None)
        name = data.get('name')
        exp = data.get('exp')
        if (
            not isinstance(name, str)
            or not 0 < len(name) <= 80
            or not isinstance(exp, (int, float))
            or isinstance(exp, bool)
            or not math.isfinite(exp)
        ):
            return ('unauthenticated', None)
        if 'role' in data and data['role'] not in ('user', 'admin'):
            return ('unauthenticated', None)
        role = 'admin' if data.get('role') == 'admin' and bool(os.environ.get('ADMIN_PASSWORD', '')) else 'user'
        if exp <= time.time() * 1000:
            return ('expired', None)
        version = export_password_version(name)
        if role == 'user' and version and data.get('exportVersion') != version:
            return ('expired', None)
        return ('valid', {'name': name, 'role': role, 'exp': exp})
    except Exception:
        return ('unauthenticated', None)


def valid_session(headers):
    return verify_session(headers)[0] == 'valid'


class CookieConfigurationError(ValueError):
    pass


def prepare_cookie_file(folder):
    """Optional secret, restricted to YouTube domains and this request's temp directory."""
    encoded = os.environ.get('YOUTUBE_COOKIES_BASE64', '').strip()
    if not encoded:
        return None
    try:
        if len(encoded) > 65536:
            raise ValueError('too large')
        content = base64.b64decode(''.join(encoded.split()), validate=True).decode('utf-8-sig')
        lines = content.splitlines()
        if not lines or lines[0] not in ('# Netscape HTTP Cookie File', '# HTTP Cookie File'):
            raise ValueError('header')
        accepted = ['# Netscape HTTP Cookie File']
        for line in lines[1:]:
            if not line.strip() or (line.startswith('#') and not line.startswith('#HttpOnly_')):
                continue
            fields = line.split('\t')
            if len(fields) != 7:
                raise ValueError('columns')
            domain = fields[0].removeprefix('#HttpOnly_').lstrip('.').lower()
            if domain != 'youtube.com' and not domain.endswith('.youtube.com'):
                continue
            if fields[1] not in ('TRUE', 'FALSE') or fields[3] not in ('TRUE', 'FALSE') or not fields[4].isdigit() or not fields[5]:
                raise ValueError('format')
            accepted.append(line)
        if len(accepted) == 1:
            raise ValueError('no YouTube cookies')
        path = Path(folder) / 'youtube-cookies.txt'
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            output.write('\n'.join(accepted) + '\n')
        return str(path)
    except (ValueError, UnicodeError) as error:
        raise CookieConfigurationError('Invalid server YouTube cookie configuration. Set YOUTUBE_COOKIES_BASE64 to a base64-encoded Netscape cookies.txt export containing YouTube cookies, or remove it.') from None


def downloader_environment(folder):
    # Vercel adds downloaded dependencies to sys.path in the parent process.
    # A fresh Python subprocess does not inherit those additions automatically.
    paths = [str(Path(path).resolve()) for path in sys.path if path and Path(path).is_dir()]
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(paths), XDG_CACHE_HOME=folder, XDG_CONFIG_HOME=folder)
    env.pop('YOUTUBE_COOKIES_BASE64', None)
    return env


def download_failure(result, using_cookies=False):
    output=(result.stderr or b'').decode('utf-8', errors='replace')+'\n'+(result.stdout or b'').decode('utf-8', errors='replace')
    if 'No module named' in output or 'ModuleNotFoundError' in output:
        code='IMPORT_DEPENDENCY'
        message='The download worker could not load a required component. Please retry; the project owner can check the worker logs.'
    elif 'ACES_STAGE:download' not in output:
        code='IMPORT_FFMPEG'
        message='The download worker could not prepare FFmpeg. Please retry or upload your audio file.'
    elif any(word in output.lower() for word in ['sign in to confirm','not a bot','http error 403','http error 429','login required']):
        code='IMPORT_SOURCE_BLOCKED'
        message='The music source rejected the server download. Please upload the recording instead.'
    else:
        code='IMPORT_DOWNLOAD'
        message='The downloader could not retrieve this recording. Please retry or upload the audio file.'
    if using_cookies:
        # Downloader exceptions may contain decoded session data. Never log raw output.
        print('Spotify import diagnostic:', json.dumps({'code':code,'exitCode':result.returncode,'cookiesEnabled':True}), flush=True)
        if code == 'IMPORT_SOURCE_BLOCKED':
            message = 'YouTube rejected the download with server cookies enabled. The owner can refresh the cookies; upload the recording if the block continues.'
        return {'code':code,'error':message}
    # Keep diagnostics on the server and remove URLs, credentials and control codes.
    safe=re.sub(r'\x1b\[[0-9;]*m','',output)
    for key,value in os.environ.items():
        if len(value)>7 and any(word in key.upper() for word in ['KEY','TOKEN','SECRET','PASSWORD','COOKIE']): safe=safe.replace(value,'[redacted]')
    safe=re.sub(r'https?://[^\s]+','[url]',safe)
    print('Spotify import diagnostic:',json.dumps({'code':code,'exitCode':result.returncode,'detail':safe[-2500:]}),flush=True)
    return {'code':code,'error':message}


BOOTSTRAP = r"""
import fcntl, json, os, pathlib, runpy, stat, subprocess, sys, tempfile
work = sys.argv.pop(1)
pathlib.Path.home = classmethod(lambda cls: pathlib.Path(work))
sys.argv[0] = 'spotdl'
def event(stage, percent=None):
    print('ACES_PROGRESS:' + json.dumps({'stage':stage,'percent':percent}), flush=True)
def private_cache_dir(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise RuntimeError('Invalid runtime cache directory')
    path.chmod(0o700)
    return path

def executable_works(path, version_flag):
    if not path.is_file() or path.is_symlink():
        return False
    try:
        subprocess.run([str(path), version_flag], check=True, timeout=5,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return True
    except (OSError, subprocess.SubprocessError):
        return False

def cached_binary(name, version_flag, module, download):
    path = runtime_cache / name
    if executable_works(path, version_flag):
        return path
    # spotDL downloads directly into its configured directory. Stage that
    # download privately, then publish the verified executable atomically.
    with tempfile.TemporaryDirectory(prefix='binary-', dir=runtime_cache) as staging:
        original_path = module.get_spotdl_path
        module.get_spotdl_path = lambda: pathlib.Path(staging)
        try:
            candidate = pathlib.Path(download())
        finally:
            module.get_spotdl_path = original_path
        if not executable_works(candidate, version_flag):
            raise RuntimeError('Downloaded runtime binary did not pass its version check')
        candidate.chmod(0o700)
        candidate.replace(path)
    return path

runtime_cache = private_cache_dir(pathlib.Path('/tmp/aces-runtime-cache'))
yt_cache = private_cache_dir(runtime_cache / 'yt-dlp')
event('Preparing audio converter')
print('ACES_STAGE:dependencies', file=sys.stderr, flush=True)
from spotdl.utils import ffmpeg, deno
# A warm instance may serve concurrent requests. Only one worker installs
# binaries at a time, and the lock is released if that worker exits.
fd = os.open(runtime_cache / 'install.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, 'w') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    cached_binary('ffmpeg', '-version', ffmpeg, ffmpeg.download_ffmpeg)
    event('Preparing YouTube runtime')
    deno_path = cached_binary('deno', '--version', deno, deno.download_deno)
os.environ['PATH'] = str(runtime_cache) + os.pathsep + os.environ.get('PATH', '')
import yt_dlp
original_init = yt_dlp.YoutubeDL.__init__
def progress(data):
    if data.get('status') == 'downloading':
        total = data.get('total_bytes') or data.get('total_bytes_estimate')
        event('Downloading audio', min(100, round(data.get('downloaded_bytes',0)*100/total)) if total else None)
    elif data.get('status') == 'finished':
        event('Converting audio', None)
def init(self, params=None, *args, **kwargs):
    params = dict(params or {})
    params['progress_hooks'] = list(params.get('progress_hooks',[])) + [progress]
    params['remote_components'] = ['ejs:github']
    params['js_runtimes'] = {'deno': {'path': str(deno_path)}}
    params['cachedir'] = str(yt_cache)
    original_init(self, params, *args, **kwargs)
yt_dlp.YoutubeDL.__init__ = init
event('Finding matching recording')
print('ACES_STAGE:download', file=sys.stderr, flush=True)
runpy.run_module('spotdl', run_name='__main__')
"""

def run_download(command, folder, env, notify):
    lines = queue.Queue()
    output = []
    with subprocess.Popen(command, cwd=folder, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        def read():
            for line in process.stdout:
                lines.put(line)
            lines.put(None)
        threading.Thread(target=read, daemon=True).start()
        deadline = time.monotonic() + 210
        try:
            while True:
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(command,210)
                try: line = lines.get(timeout=1)
                except queue.Empty: continue
                if line is None: break
                if line.startswith(b'ACES_PROGRESS:'):
                    try: notify(json.loads(line[len(b'ACES_PROGRESS:'):]))
                    except (ValueError, TypeError): pass
                else:
                    output.append(line)
                    if len(output)>1000: output.pop(0)
            process.wait(timeout=max(1,deadline-time.monotonic()))
        finally:
            if process.poll() is None:
                process.kill(); process.wait()
    return subprocess.CompletedProcess(command,process.returncode,b''.join(output),b'')


def r2_config():
    bucket = os.environ.get('R2_BUCKET_NAME', '').strip()
    access_key = os.environ.get('R2_ACCESS_KEY_ID', '').strip()
    secret_key = os.environ.get('R2_SECRET_ACCESS_KEY', '').strip()
    raw_endpoint = os.environ.get('R2_ENDPOINT', '').strip()
    account_id = os.environ.get('R2_ACCOUNT_ID', '').strip()
    endpoint = (raw_endpoint or (f'https://{account_id}.r2.cloudflarestorage.com' if account_id else '')).rstrip('/')
    if not endpoint or not bucket or not access_key or not secret_key:
        return None
    parsed = urlparse(endpoint)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc:
        return None
    raw_prefix = os.environ.get('R2_KEY_PREFIX')
    prefix = ('aces-music/' if raw_prefix is None else raw_prefix).strip()
    if prefix:
        if prefix.startswith('/') or '..' in prefix or '\\' in prefix:
            raise ValueError('Invalid R2_KEY_PREFIX.')
        if not prefix.endswith('/'):
            prefix += '/'
    return {
        'endpoint': endpoint,
        'bucket': bucket,
        'access_key': access_key,
        'secret_key': secret_key,
        'prefix': prefix,
    }


def r2_configured():
    try:
        return r2_config() is not None
    except ValueError:
        return False


def r2_object_key(logical_path, prefix=None):
    if not logical_path or logical_path.startswith('/') or '..' in logical_path or '\\' in logical_path:
        raise ValueError('Invalid audio storage path.')
    if prefix is None:
        cfg = r2_config()
        prefix = cfg['prefix'] if cfg else 'aces-music/'
    return f'{prefix}{logical_path}'


def _hmac_sha256(key, msg):
    return hmac.new(key, msg.encode('utf-8'), hashlib.sha256).digest()


def _r2_sign_put(cfg, key, content_type, content_length, payload_sha256, now=None):
    ts = now or datetime.datetime.now(datetime.timezone.utc)
    amz_date = ts.strftime('%Y%m%dT%H%M%SZ')
    date_stamp = amz_date[:8]
    endpoint_parsed = urlparse(cfg['endpoint'])
    base_path = endpoint_parsed.path.rstrip('/')
    encoded_key = '/'.join(quote(part, safe='-_.~') for part in key.split('/'))
    canonical_uri = f"{base_path}/{quote(cfg['bucket'], safe='-_.~')}/{encoded_key}"
    url = f"{endpoint_parsed.scheme}://{endpoint_parsed.netloc}{canonical_uri}"
    host = endpoint_parsed.netloc
    canonical_headers = (
        f'content-length:{content_length}\n'
        f'content-type:{content_type}\n'
        f'host:{host}\n'
        f'x-amz-content-sha256:{payload_sha256}\n'
        f'x-amz-date:{amz_date}\n'
    )
    signed_headers = 'content-length;content-type;host;x-amz-content-sha256;x-amz-date'
    canonical_request = '\n'.join(['PUT', canonical_uri, '', canonical_headers, signed_headers, payload_sha256])
    credential_scope = f'{date_stamp}/auto/s3/aws4_request'
    string_to_sign = '\n'.join([
        'AWS4-HMAC-SHA256',
        amz_date,
        credential_scope,
        hashlib.sha256(canonical_request.encode('utf-8')).hexdigest(),
    ])
    k_date = _hmac_sha256(('AWS4' + cfg['secret_key']).encode('utf-8'), date_stamp)
    k_region = _hmac_sha256(k_date, 'auto')
    k_service = _hmac_sha256(k_region, 's3')
    k_signing = _hmac_sha256(k_service, 'aws4_request')
    signature = hmac.new(k_signing, string_to_sign.encode('utf-8'), hashlib.sha256).hexdigest()
    headers = {
        'Content-Type': content_type,
        'Content-Length': str(content_length),
        'x-amz-date': amz_date,
        'x-amz-content-sha256': payload_sha256,
        'Authorization': f"AWS4-HMAC-SHA256 Credential={cfg['access_key']}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
    }
    return url, headers


def r2_put_file(requests_mod, logical_path, audio_path, content_type='audio/mpeg'):
    cfg = r2_config()
    if not cfg:
        return None
    hasher = hashlib.sha256()
    with audio_path.open('rb') as stream:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
    size = audio_path.stat().st_size
    key = r2_object_key(logical_path, cfg['prefix'])
    url, headers = _r2_sign_put(cfg, key, content_type, size, hasher.hexdigest())
    with audio_path.open('rb') as body:
        return requests_mod.put(url, data=body, headers=headers, timeout=45)


class handler(BaseHTTPRequestHandler):
    def reply(self, status, data):
        if getattr(self,'streaming',False):
            return self.event({'type':'result' if status<400 else 'error',**data})
        self.send_response(status); self.send_header('Content-Type','application/json'); self.send_header('Cache-Control','no-store'); self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def event(self, data):
        self.wfile.write((json.dumps(data)+'\n').encode()); self.wfile.flush()

    def do_POST(self):
        auth_status, current_user = verify_session(self.headers)
        if auth_status == 'invalid_origin':
            return self.reply(403, {'error': 'Request origin is not allowed.'})
        if auth_status == 'expired':
            return self.reply(401, {'error': 'Your session has expired. Please sign in again to import music.'})
        if auth_status != 'valid' or not current_user:
            return self.reply(401, {'error': 'Please sign in to import music.'})
        try:
            length = int(self.headers.get('Content-Length','0'))
            if length < 1 or length > 2048: return self.reply(400, {'error':'Invalid import request.'})
            data = json.loads(self.rfile.read(length))
            match = re.fullmatch(r'https://open\.spotify\.com/(?:intl-[a-z]+/)?track/([A-Za-z0-9]{22})(?:\?[^\s]*)?', data.get('url',''))
            if not match: return self.reply(400, {'error':'Paste a single Spotify track link. Albums and playlists are not supported.'})
            if data.get('rightsConfirmed') is not True: return self.reply(400, {'error':'Confirm that you have permission to download and analyze this recording.'})
            import requests
            canonical = 'https://open.spotify.com/track/'+match[1]
            with tempfile.TemporaryDirectory(prefix='aces-import-') as folder:
                # Keep request configuration, credentials and output in this folder.
                cookie_file = prepare_cookie_file(folder)
                env = downloader_environment(folder)
                streaming = 'application/x-ndjson' in self.headers.get('Accept','')
                if streaming:
                    self.send_response(200); self.send_header('Content-Type','application/x-ndjson'); self.send_header('Cache-Control','no-store'); self.end_headers()
                    self.streaming=True
                notify = lambda event: self.event({'type':'progress',**event}) if streaming else None
                command = [sys.executable,'-u','-c',BOOTSTRAP,folder,'download',canonical,'--output',folder+'/{title}.{output-ext}', '--format','mp3','--bitrate','192k','--threads','1','--no-cache','--audio','youtube','youtube-music','--log-level','INFO' if cookie_file else 'DEBUG']
                if cookie_file:
                    command.extend(['--cookie-file', cookie_file])
                result = run_download(command, folder, env, notify)
                files = list(Path(folder).glob('*.mp3'))
                if result.returncode or len(files) != 1:
                    return self.reply(502, download_failure(result, using_cookies=bool(cookie_file)))
                audio = files[0]
                if not 0 < audio.stat().st_size <= 100*1024*1024: return self.reply(413, {'error':'Imported audio exceeds 100 MB.'})
                notify({'stage':'Saving private audio','percent':None})
                account_hash = hashlib.sha256(current_user['name'].encode('utf-8')).hexdigest()[:32]
                path = f'music/{account_hash}/{uuid.uuid4()}.mp3'
                backend = os.environ.get('ACES_AUDIO_BACKEND', 'auto').strip().lower()
                use_r2 = backend == 'r2' or (backend == 'auto' and r2_configured())
                use_blob = backend == 'blob' or (backend == 'auto' and not use_r2 and os.environ.get('ACES_LEGACY_BLOB_FALLBACK') == 'true')
                if use_r2:
                    if not r2_configured():
                        return self.reply(503, {'code':'STORAGE_UNAVAILABLE','storageUnavailable':True,'error':'Private audio storage is not configured.'})
                    response = r2_put_file(requests, path, audio, 'audio/mpeg')
                elif use_blob:
                    token = os.environ.get('BLOB_READ_WRITE_TOKEN') or os.environ.get('VERCEL_OIDC_TOKEN')
                    if not token:
                        return self.reply(503, {'code':'STORAGE_UNAVAILABLE','storageUnavailable':True,'error':'Private audio storage is not configured.'})
                    headers = {'Authorization':'Bearer '+token,'x-api-version':'13','x-vercel-blob-store-id':os.environ.get('BLOB_STORE_ID','store_PntqkokZ1AMhBkcC'),'x-vercel-blob-access':'private','x-content-type':'audio/mpeg','x-add-random-suffix':'0','Content-Type':'audio/mpeg'}
                    with audio.open('rb') as body:
                        response = requests.put('https://vercel.com/api/blob/?pathname='+quote(path,safe=''),data=body,headers=headers,timeout=45)
                else:
                    return self.reply(503, {'code':'STORAGE_UNAVAILABLE','storageUnavailable':True,'error':'Private audio storage is not configured.'})
                if not response or not response.ok:
                    status_code = getattr(response, 'status_code', 502)
                    if status_code in (402, 429, 503):
                        return self.reply(
                            429 if status_code == 429 else 503,
                            {
                                'code': 'STORAGE_RATE_LIMITED' if status_code == 429 else 'STORAGE_SUSPENDED' if status_code == 402 else 'STORAGE_UNAVAILABLE',
                                'storageUnavailable': True,
                                'retryAfterSeconds': 120 if status_code == 429 else 300 if status_code == 402 else 60,
                                'error': 'Private audio storage is temporarily unavailable. Please wait before retrying.',
                            },
                        )
                    return self.reply(502, {'error':'The download completed but private storage failed. Please retry.'})
                return self.reply(200, {'path':path,'name':audio.name,'sourceUrl':canonical,'source':'spotDL / matched YouTube recording'})
        except CookieConfigurationError as error: self.reply(503, {'code':'IMPORT_COOKIE_CONFIG','error':str(error)})
        except subprocess.TimeoutExpired: self.reply(504, {'error':'Music import timed out. Try again or upload your audio file.'})
        except Exception as error:
            print('Spotify import failed:', type(error).__name__)
            self.reply(502, {'error':'Music import failed. Please retry or upload your audio file.'})
