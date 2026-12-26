import base64, hashlib, hmac, importlib.util, io, json, os, sys, time, types, unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('spotify',Path(__file__).parents[1]/'api/spotify.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
class ImportTests(unittest.TestCase):
 def setUp(self):
  self.env=patch.dict(os.environ,{
   'USER_PASSWORD':'test-password',
   'ADMIN_PASSWORD':'',
   'MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES':'',
   'ACES_AUDIO_BACKEND':'auto',
   'ACES_LEGACY_BLOB_FALLBACK':'false',
   'R2_ACCOUNT_ID':'acct-test',
   'R2_BUCKET_NAME':'aces-music-private',
   'R2_ACCESS_KEY_ID':'ak-secret-test',
   'R2_SECRET_ACCESS_KEY':'sk-secret-test',
   'R2_KEY_PREFIX':'aces-music/',
   'BLOB_READ_WRITE_TOKEN':'test-blob',
  });self.env.start()
  self.headers=self.make_headers('test-password',{'name':'Test','exp':time.time()*1000+60000})
 def tearDown(self): self.env.stop()
 def make_headers(self,secret,data,origin='https://music.test',host='music.test',extra_cookie=''):
  payload=base64.urlsafe_b64encode(json.dumps(data).encode()).decode().rstrip('=')
  sig=base64.urlsafe_b64encode(hmac.new(secret.encode('utf-8'),('aces-music-session:v1:'+payload).encode('utf-8'),hashlib.sha256).digest()).decode().rstrip('=')
  cookie='aces_music_session='+payload+'.'+sig
  if extra_cookie: cookie=extra_cookie+'; '+cookie
  headers={'Cookie':cookie,'Host':host}
  if origin is not None: headers['Origin']=origin
  return headers
 def call(self,body,headers=None):
  h=module.handler.__new__(module.handler);data=json.dumps(body).encode();h.headers={**(self.headers if headers is None else headers),'Content-Length':str(len(data))};h.rfile=io.BytesIO(data);result=[];h.reply=lambda status,data:result.append((status,data));h.do_POST();return result[0]
 def mock_import(self,headers=None):
  def download(command,folder,env,notify):
   Path(folder,'Test song.mp3').write_bytes(b'fake audio');return types.SimpleNamespace(returncode=0,stdout=b'',stderr=b'')
  requests=types.SimpleNamespace(put=lambda url,**kwargs:types.SimpleNamespace(ok=kwargs['headers'].get('Authorization','').startswith('AWS4-HMAC-SHA256') and kwargs['headers'].get('Content-Type')=='audio/mpeg'))
  with patch.dict(sys.modules,{'requests':requests}),patch.object(module,'run_download',side_effect=download):
   return self.call({'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True},headers=headers)
 def test_auth_and_origin(self):
  self.assertTrue(module.valid_session(self.headers));self.assertFalse(module.valid_session({**self.headers,'Origin':'https://evil.test'}));self.assertFalse(module.valid_session({}))
 def test_reject_playlist_and_unconfirmed(self):
  self.assertEqual(self.call({'url':'https://open.spotify.com/playlist/'+'a'*22,'rightsConfirmed':True})[0],400)
  self.assertEqual(self.call({'url':'https://open.spotify.com/track/'+'a'*22})[0],400)
 def test_download_and_private_persistence(self):
  captured={}
  def download(command,folder,env,notify):
   self.assertIn('--threads',command);self.assertEqual(command[6],'https://open.spotify.com/track/'+'a'*22)
   Path(folder,'Test song.mp3').write_bytes(b'fake audio');return types.SimpleNamespace(returncode=0,stdout=b'',stderr=b'')
  def fake_put(url,**kwargs):
   captured['url']=url;captured['headers']=kwargs['headers'];captured['body']=kwargs['data'].read()
   return types.SimpleNamespace(ok=True,status_code=200)
  requests=types.SimpleNamespace(put=fake_put)
  with patch.dict(sys.modules,{'requests':requests,'imageio_ffmpeg':types.SimpleNamespace(get_ffmpeg_exe=lambda:'/ffmpeg')}),patch.object(module,'run_download',side_effect=download):
   status,data=self.call({'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True})
  expected_owner=hashlib.sha256(b'Test').hexdigest()[:32]
  self.assertEqual(status,200)
  self.assertTrue(data['path'].startswith(f'music/{expected_owner}/'))
  self.assertIn('/aces-music-private/aces-music/' + data['path'], captured['url'])
  self.assertTrue(captured['headers']['Authorization'].startswith('AWS4-HMAC-SHA256'))
  self.assertEqual(captured['headers']['x-amz-content-sha256'], hashlib.sha256(b'fake audio').hexdigest())
  self.assertEqual(captured['headers']['Content-Type'], 'audio/mpeg')
  self.assertNotIn('sk-secret-test',json.dumps(data))
  self.assertNotIn('ak-secret-test',json.dumps(data))
  self.assertNotIn('test-blob',json.dumps(data))
 def test_unconfigured_fails_closed_and_legacy_blob_opt_in(self):
  def download(command,folder,env,notify):
   Path(folder,'Test song.mp3').write_bytes(b'fake audio');return types.SimpleNamespace(returncode=0,stdout=b'',stderr=b'')
  with patch.dict(os.environ,{'R2_BUCKET_NAME':'','ACES_AUDIO_BACKEND':'auto','ACES_LEGACY_BLOB_FALLBACK':'false'}):
   with patch.dict(sys.modules,{'requests':types.SimpleNamespace(put=lambda *a,**k:self.fail('Should not upload'))}),patch.object(module,'run_download',side_effect=download):
    status,data=self.call({'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True})
   self.assertEqual(status,503)
   self.assertTrue(data.get('storageUnavailable'))
  with patch.dict(os.environ,{'ACES_AUDIO_BACKEND':'blob','BLOB_READ_WRITE_TOKEN':'test-blob'}):
   requests=types.SimpleNamespace(put=lambda url,**kwargs:types.SimpleNamespace(ok=kwargs['headers'].get('x-vercel-blob-access')=='private',status_code=200))
   with patch.dict(sys.modules,{'requests':requests}),patch.object(module,'run_download',side_effect=download):
    status,data=self.call({'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True})
   self.assertEqual(status,200)
   self.assertNotIn('test-blob',json.dumps(data))
 def test_dynamic_dependency_paths_reach_child(self):
  import tempfile, subprocess
  with tempfile.TemporaryDirectory() as folder:
   Path(folder,'aces_runtime_dependency.py').write_text('VALUE=42')
   sys.path.insert(0,folder)
   try:
    result=subprocess.run([sys.executable,'-c','import aces_runtime_dependency; print(aces_runtime_dependency.VALUE)'],cwd='/tmp',env=module.downloader_environment(folder),capture_output=True)
    self.assertEqual(result.returncode,0,result.stderr);self.assertIn(b'42',result.stdout)
   finally:sys.path.remove(folder)
 @unittest.skipUnless(sys.platform.startswith('linux'), 'Production downloader runs on Linux')
 def test_runtime_binaries_and_ejs_cache_reused(self):
  import tempfile, subprocess
  with tempfile.TemporaryDirectory() as root:
   base = Path(root)
   cache = base / 'runtime'
   utils = base / 'spotdl' / 'utils'
   utils.mkdir(parents=True)
   (utils.parent / '__init__.py').touch()
   (utils / '__init__.py').touch()
   for name in ('ffmpeg', 'deno'):
    (utils / (name + '.py')).write_text(
     'from pathlib import Path\n'
     'get_spotdl_path = Path.home\n'
     f'def download_{name}():\n'
     f'    print("downloaded:{name}")\n'
     f'    binary = get_spotdl_path() / "{name}"\n'
     '    binary.write_text("#!/bin/sh\\nexit 0\\n")\n'
     '    binary.chmod(0o700)\n'
     '    return binary\n'
    )
   (base / 'yt_dlp.py').write_text(
    'import json\nclass YoutubeDL:\n'
    '    def __init__(self, params): print(json.dumps(params["cachedir"]))\n'
   )
   (utils.parent / '__main__.py').write_text('import yt_dlp\nyt_dlp.YoutubeDL({})\n')
   bootstrap = module.BOOTSTRAP.replace("'/tmp/aces-runtime-cache'", repr(str(cache)))
   def invoke():
    with tempfile.TemporaryDirectory(prefix='aces-import-') as folder:
     env = module.downloader_environment(folder)
     env['PYTHONPATH'] = root
     self.assertEqual(env['XDG_CONFIG_HOME'], folder)
     result = subprocess.run([sys.executable, '-B', '-c', bootstrap, folder], cwd=folder, env=env, check=True, capture_output=True, text=True)
     self.assertIn(json.dumps(str(cache / 'yt-dlp')), result.stdout)
     return result.stdout
   first = invoke()
   self.assertIn('downloaded:ffmpeg', first)
   self.assertIn('downloaded:deno', first)
   self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
   self.assertNotIn('downloaded:', invoke())
   (cache / 'ffmpeg').write_text('#!/bin/sh\nexit 1\n')
   repaired = invoke()
   self.assertIn('downloaded:ffmpeg', repaired)
   self.assertNotIn('downloaded:deno', repaired)
 def test_streamed_download_progress(self):
  import tempfile
  events=[]
  with tempfile.TemporaryDirectory() as folder:
   result=module.run_download([sys.executable,'-c','print(\'ACES_PROGRESS:{"stage":"Downloading audio","percent":42}\'); print("diagnostic")'],folder,os.environ.copy(),events.append)
  self.assertEqual(events,[{'stage':'Downloading audio','percent':42}])
  self.assertEqual(result.returncode,0);self.assertIn(b'diagnostic',result.stdout)
 def test_optional_cookies_validation_permissions_and_cleanup(self):
  import tempfile, stat
  raw='# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tprivate-value\n.example.com\tTRUE\t/\tTRUE\t0\tSID\tunrelated-value\n'
  with patch.dict(os.environ,{'YOUTUBE_COOKIES_BASE64':''}),tempfile.TemporaryDirectory() as folder:
   self.assertIsNone(module.prepare_cookie_file(folder))
  with patch.dict(os.environ,{'YOUTUBE_COOKIES_BASE64':base64.b64encode(raw.encode()).decode()}):
   with tempfile.TemporaryDirectory() as folder:
    path=Path(module.prepare_cookie_file(folder))
    self.assertEqual(stat.S_IMODE(path.stat().st_mode),0o600)
    self.assertNotIn('unrelated-value',path.read_text())
    self.assertNotIn('YOUTUBE_COOKIES_BASE64',module.downloader_environment(folder))
   self.assertFalse(path.exists())
  for invalid in ['bad!',base64.b64encode(b'not a cookie file').decode()]:
   with patch.dict(os.environ,{'YOUTUBE_COOKIES_BASE64':invalid}),tempfile.TemporaryDirectory() as folder:
    with self.assertRaises(module.CookieConfigurationError):module.prepare_cookie_file(folder)
 def test_cookie_diagnostics_do_not_log_session_data(self):
  result=types.SimpleNamespace(returncode=1,stderr=b'ACES_STAGE:download not a bot private-value',stdout=b'')
  output=io.StringIO()
  from contextlib import redirect_stdout
  with redirect_stdout(output):module.download_failure(result,using_cookies=True)
  self.assertNotIn('private-value',output.getvalue())
 def test_cookies_passed_to_worker_and_removed_on_failure(self):
  raw='# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tprivate-value\n'
  captured=[]
  def fail(command,folder,env,notify):
   path=Path(command[command.index('--cookie-file')+1]);captured.append(path)
   self.assertTrue(path.exists());self.assertNotIn('YOUTUBE_COOKIES_BASE64',env)
   raise RuntimeError('worker failed')
  with patch.dict(os.environ,{'YOUTUBE_COOKIES_BASE64':base64.b64encode(raw.encode()).decode()}),patch.dict(sys.modules,{'requests':types.SimpleNamespace()}),patch.object(module,'run_download',side_effect=fail):
   self.assertEqual(self.call({'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True})[0],502)
  self.assertFalse(captured[0].exists())
 def test_error_classification(self):
  missing=types.SimpleNamespace(returncode=1,stderr=b"ModuleNotFoundError: No module named 'spotdl'",stdout=b'')
  self.assertEqual(module.download_failure(missing)['code'],'IMPORT_DEPENDENCY')
  blocked=types.SimpleNamespace(returncode=1,stderr=b'ACES_STAGE:download\nSign in to confirm you are not a bot',stdout=b'')
  self.assertEqual(module.download_failure(blocked)['code'],'IMPORT_SOURCE_BLOCKED')
 def test_auth_modes_without_and_with_admin_password(self):
  exp=time.time()*1000+60000
  # Regular user without ADMIN_PASSWORD
  headers=self.make_headers('test-password',{'name':'User','role':'user','exp':exp})
  self.assertTrue(module.valid_session(headers))
  self.assertEqual(self.mock_import(headers)[0],200)
  # Regular user WITH ADMIN_PASSWORD
  with patch.dict(os.environ,{'USER_PASSWORD':'test-password','ADMIN_PASSWORD':'admin-password'}):
   headers=self.make_headers('test-password:admin-password',{'name':'User','role':'user','exp':exp})
   self.assertTrue(module.valid_session(headers))
   self.assertEqual(self.mock_import(headers)[0],200)
   # Admin user WITH USER_PASSWORD + ADMIN_PASSWORD
   admin_headers=self.make_headers('test-password:admin-password',{'name':'Admin','role':'admin','exp':exp})
   self.assertTrue(module.valid_session(admin_headers))
   self.assertEqual(module.verify_session(admin_headers)[1]['role'],'admin')
   self.assertEqual(self.mock_import(admin_headers)[0],200)
   # Cookie signed only with USER_PASSWORD when ADMIN_PASSWORD is set is rejected as unauthenticated
   stale_secret_headers=self.make_headers('test-password',{'name':'User','role':'user','exp':exp})
   self.assertFalse(module.valid_session(stale_secret_headers))
   self.assertEqual(module.verify_session(stale_secret_headers),('unauthenticated',None))
   self.assertEqual(self.call({'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True},headers=stale_secret_headers),(401,{'error':'Please sign in to import music.'}))
  # Admin user WITH ONLY ADMIN_PASSWORD (USER_PASSWORD empty)
  with patch.dict(os.environ,{'USER_PASSWORD':'','ADMIN_PASSWORD':'admin-password'}):
   admin_only_headers=self.make_headers(':admin-password',{'name':'Admin','role':'admin','exp':exp})
   self.assertTrue(module.valid_session(admin_only_headers))
   self.assertEqual(self.mock_import(admin_only_headers)[0],200)
 def test_expired_and_forged_sessions(self):
  body={'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True}
  past=time.time()*1000-60000
  expired_msg='Your session has expired. Please sign in again to import music.'
  # Expired without ADMIN_PASSWORD
  expired_headers=self.make_headers('test-password',{'name':'User','role':'user','exp':past})
  self.assertFalse(module.valid_session(expired_headers))
  self.assertEqual(module.verify_session(expired_headers),('expired',None))
  self.assertEqual(self.call(body,headers=expired_headers),(401,{'error':expired_msg}))
  # Expired with ADMIN_PASSWORD for both regular and admin roles
  with patch.dict(os.environ,{'USER_PASSWORD':'test-password','ADMIN_PASSWORD':'admin-password'}):
   for role in ('user','admin'):
    headers=self.make_headers('test-password:admin-password',{'name':'Account','role':role,'exp':past})
    self.assertFalse(module.valid_session(headers))
    self.assertEqual(module.verify_session(headers),('expired',None))
    self.assertEqual(self.call(body,headers=headers),(401,{'error':expired_msg}))
   # Forged/tampered cookie with past exp must NOT leak 'expired'
   forged=self.make_headers('wrong-secret',{'name':'Account','role':'user','exp':past})
   self.assertEqual(module.verify_session(forged),('unauthenticated',None))
   self.assertEqual(self.call(body,headers=forged),(401,{'error':'Please sign in to import music.'}))
   # Non-finite or boolean exp must NOT classify as 'expired'
   for bad_exp in (True,False,float('nan'),float('inf')):
    bad=self.make_headers('test-password:admin-password',{'name':'Account','role':'user','exp':bad_exp})
    self.assertEqual(module.verify_session(bad),('unauthenticated',None))
    self.assertEqual(self.call(body,headers=bad),(401,{'error':'Please sign in to import music.'}))
 def test_missing_cookie_unconfigured_origin_and_invalid_role(self):
  body={'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True}
  self.assertEqual(self.call(body,headers={}),(401,{'error':'Please sign in to import music.'}))
  with patch.dict(os.environ,{'USER_PASSWORD':'','ADMIN_PASSWORD':''}):
   self.assertEqual(self.call(body,headers=self.headers),(401,{'error':'Please sign in to import music.'}))
  bad_origin={**self.headers,'Origin':'https://evil.test'}
  self.assertFalse(module.valid_session(bad_origin))
  self.assertEqual(self.call(body,headers=bad_origin),(403,{'error':'Request origin is not allowed.'}))
  # Default port stripped to match URL.host in JS
  default_port={**self.headers,'Origin':'https://music.test:443','Host':'music.test'}
  self.assertTrue(module.valid_session(default_port))
  exp=time.time()*1000+60000
  for role in ('superadmin',None):
   bad_role=self.make_headers('test-password',{'name':'User','role':role,'exp':exp})
   self.assertEqual(self.call(body,headers=bad_role),(401,{'error':'Please sign in to import music.'}))
 def test_export_password_version_and_unrelated_cookies(self):
  digest=hashlib.sha256(b'owner-export').hexdigest()
  version=base64.urlsafe_b64encode(hashlib.sha256(f'Owner\0{digest}'.encode('utf-8')).digest()).decode('ascii').rstrip('=')
  exp=time.time()*1000+60000
  body={'url':'https://open.spotify.com/track/'+'a'*22,'rightsConfirmed':True}
  with patch.dict(os.environ,{'USER_PASSWORD':'test-password','ADMIN_PASSWORD':'admin-password','MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES':json.dumps({'Owner':digest})}):
   valid_owner=self.make_headers('test-password:admin-password',{'name':'Owner','role':'user','exportVersion':version,'exp':exp},extra_cookie='weird="a;b:c", bad[cookie]=val')
   self.assertTrue(module.valid_session(valid_owner))
   self.assertEqual(self.mock_import(valid_owner)[0],200)
   for bad_version in (None,'wrong-version'):
    data={'name':'Owner','role':'user','exp':exp}
    if bad_version is not None: data['exportVersion']=bad_version
    headers=self.make_headers('test-password:admin-password',data)
    self.assertEqual(module.verify_session(headers),('expired',None))
    self.assertEqual(self.call(body,headers=headers),(401,{'error':'Your session has expired. Please sign in again to import music.'}))
   admin_owner=self.make_headers('test-password:admin-password',{'name':'Owner','role':'admin','exp':exp})
   self.assertTrue(module.valid_session(admin_owner))
   self.assertEqual(self.mock_import(admin_owner)[0],200)
if __name__=='__main__': unittest.main()
