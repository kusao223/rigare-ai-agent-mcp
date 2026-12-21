#!/usr/bin/env python3
"""Public Rigare AI Agent cloud-only stdio MCP bridge: NO proprietary engine here.

Remote MCP requests are Ed25519 signed, nonce protected and verified for each call.
No authenticated offline execution is available. The private engine runs on the server.
"""
from __future__ import annotations
import argparse
import csv
import io as _io
import shutil
import subprocess
import platform
import base64
import getpass
import hashlib
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives import hashes, serialization

BASE=Path(os.environ.get('RAA_CLIENT_HOME',str(Path.home()/'.raa-client'))).expanduser()
KEY=BASE/'device-private.pem'
CONFIG=BASE/'config.json'
SUBSCRIPTION=BASE/'subscription.json'  # statusline が読む契約情報の控え (表示専用)
ACTIVITY=BASE/'activity.json'          # statusline が読む稼働記録 (表示専用)
PATH='/v1/mcp/execute'
DEACTIVATE_PATH='/v1/device/deactivate'
MAX_WIRE=30000

# Compile the PUBLIC signing helper locally only on compatible Macs. Never
# fall back to an exportable key when Secure Enclave was explicitly requested.
HELPER_SOURCE = Path(__file__).resolve().parent / 'security' / 'raa_secure_enclave.swift'
HELPER_BIN = BASE / 'bin' / 'raa-secure-enclave'

# 改名の履歴: ~/.aimcp-client (AIMCP) -> ~/.mgagi-client (2 番目の名前) -> ~/.raa-client (Rigare AI Agent)
LEGACY_BASES=[Path.home()/'.mgagi-client', Path.home()/'.aimcp-client']

def migrate_legacy_home()->None:
    """旧名の端末鍵フォルダを 1 度だけ新しい場所へ移す。

    RAA_CLIENT_HOME で明示指定されているときは触らない。新しい方 (.mgagi-client) を優先。
    """
    if os.environ.get('RAA_CLIENT_HOME'):return
    if BASE.exists():return
    for legacy in LEGACY_BASES:
        if legacy.is_dir():
            try:
                BASE.parent.mkdir(parents=True,exist_ok=True)
                legacy.rename(BASE)
                print(f'Rigare AI Agent: moved device credentials from {legacy} to {BASE}',file=sys.stderr)
            except OSError as e:
                print(f'Rigare AI Agent: could not move {legacy} to {BASE} ({e}); move it manually',file=sys.stderr)
            return

IS_WINDOWS = platform.system() == 'Windows'
IS_MAC = platform.system() == 'Darwin'
DEFAULT_LABEL = 'win' if IS_WINDOWS else ('mac' if IS_MAC else 'linux')

# Windows の TPM 署名鍵 (CNG Microsoft Platform Crypto Provider)。
# Secure Enclave と同じ役割: 秘密鍵をエクスポート不可の形で端末に封じる。
TPM_HELPER = Path(__file__).resolve().parent / 'security' / 'raa_windows_tpm.ps1'
TPM_KEY_NAME = 'RAA-device-signing-key'

def enclave_helper() -> Path:
    if not IS_MAC:
        raise RuntimeError('Secure Enclave is macOS only; use --key-type windows-tpm on Windows, '
                           'or --key-type ed25519 (default) elsewhere')
    if not HELPER_SOURCE.is_file():
        raise RuntimeError('Secure Enclave helper source not installed')
    if not HELPER_BIN.is_file():
        HELPER_BIN.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(HELPER_BIN.parent,0o700)
        swiftc=subprocess.run(['xcrun','--find','swiftc'],capture_output=True,text=True,timeout=10)
        if swiftc.returncode != 0:
            raise RuntimeError('Apple command line tools (swiftc) are required')
        tmp=HELPER_BIN.with_suffix('.building')
        try:
            result=subprocess.run(['xcrun','swiftc','-O',str(HELPER_SOURCE),'-o',str(tmp)],
                                  capture_output=True,text=True,timeout=120)
            if result.returncode != 0:
                raise RuntimeError('Secure Enclave helper build failed; consult local build logs')
            os.chmod(tmp,0o700)
            os.replace(tmp,HELPER_BIN)
        finally:
            tmp.unlink(missing_ok=True)
    return HELPER_BIN

def enclave_run(operation: str, payload: bytes = b'') -> str:
    result=subprocess.run([str(enclave_helper()),operation],input=payload,
                          capture_output=True,timeout=20)
    if result.returncode != 0:
        raise RuntimeError('Secure Enclave unavailable, Mac locked, or key missing')
    return result.stdout.decode('ascii').strip()

def encoded(data:bytes)->str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')

def decoded(text:str)->bytes:
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))

# ---- Windows: TPM 署名鍵 (Secure Enclave 相当) ----

def powershell()->str:
    for exe in ('pwsh','powershell'):
        found=shutil.which(exe)
        if found:return found
    raise RuntimeError('PowerShell not found; TPM-backed keys require powershell.exe')

def tpm_run(operation:str,payload:bytes=b'')->bytes:
    """TPM ヘルパーを 1 回呼ぶ。戻り値は base64 を解いた生バイト列。"""
    if not IS_WINDOWS:
        raise RuntimeError('TPM-backed keys are Windows only; use --key-type ed25519 '
                           '(or --key-type secure-enclave on macOS)')
    if not TPM_HELPER.is_file():
        raise RuntimeError('Windows TPM helper script not installed; reinstall the public Rigare AI Agent client')
    cmd=[powershell(),'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
         '-File',str(TPM_HELPER),'-Operation',operation,'-KeyName',TPM_KEY_NAME]
    if payload:cmd+=['-PayloadB64',base64.b64encode(payload).decode('ascii')]
    result=subprocess.run(cmd,capture_output=True,timeout=60)
    if result.returncode!=0:
        detail=result.stderr.decode('utf-8','replace').strip().splitlines()
        raise RuntimeError('Windows TPM key unavailable (TPM 2.0 and Platform Crypto Provider required): '
                           +(detail[-1][:180] if detail else 'no diagnostic output'))
    try:
        return base64.b64decode(result.stdout.decode('ascii','strict').strip(),validate=True)
    except Exception:
        raise RuntimeError('Windows TPM helper returned unreadable output') from None

def der_from_rs(raw:bytes)->bytes:
    """CNG は IEEE P1363 (r||s) を返す。サーバーは DER ECDSA を検証する。"""
    if len(raw)!=64:
        raise RuntimeError('unexpected ECDSA signature length from the TPM helper')
    return encode_dss_signature(int.from_bytes(raw[:32],'big'),int.from_bytes(raw[32:],'big'))

def tpm_public()->str:
    public=tpm_run('init')
    if len(public)!=65 or public[0]!=0x04:
        raise RuntimeError('TPM helper returned an unexpected public key format')
    return encoded(public)

def tpm_sign(signed:bytes)->str:
    return encoded(der_from_rs(tpm_run('sign',signed)))

def tpm_selftest(public:str)->None:
    """端末登録の前にローカルで署名→検証まで通す。

    1 アカウント 1 端末のため、署名できない鍵で登録してしまうと
    端末枠を消費したまま使えなくなる。登録前に必ず実証する。
    """
    probe=b'raa-tpm-selftest\n'+secrets.token_bytes(32)
    signature=decoded(tpm_sign(probe))
    point=ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(),decoded(public))
    point.verify(signature,probe,ec.ECDSA(hashes.SHA256()))

# ---- NTFS の権限強化 (POSIX のモードビットが効かない環境向け) ----

def windows_sid()->str|None:
    try:
        result=subprocess.run(['whoami','/user','/fo','csv','/nh'],
                              capture_output=True,text=True,timeout=15)
        if result.returncode!=0:return None
        row=next(csv.reader(_io.StringIO(result.stdout.strip())),None)
        if not row:return None
        sid=row[-1].strip()
        return sid if sid.upper().startswith('S-1-') else None
    except Exception:
        return None

def harden(path:Path,*,directory:bool=False)->dict:
    """NTFS では chmod 0o600 が読み取り専用フラグしか動かさない。

    継承 ACE を切り、所有ユーザーの SID だけにフルコントロールを付け直す。
    POSIX ではモードビットが実効なので何もしない。
    """
    if not IS_WINDOWS:
        return {'path':str(path),'applied':False,'method':'posix-mode-bits'}
    sid=windows_sid()
    if sid is None:
        return {'path':str(path),'applied':False,'method':'sid-unavailable'}
    spec=f'*{sid}:(OI)(CI)(F)' if directory else f'*{sid}:(F)'
    result=subprocess.run(['icacls',str(path),'/inheritance:r','/grant:r',spec],
                          capture_output=True,text=True,timeout=30)
    info={'path':str(path),'applied':result.returncode==0,'method':'icacls','sid':sid}
    if result.returncode!=0:
        info['detail']=((result.stderr or result.stdout) or '').strip()[:200]
    return info

def warn_unhardened(info:dict)->None:
    if not IS_WINDOWS or info.get('applied'):return
    print('Rigare AI Agent warning: NTFS permissions on '+info['path']+' could not be restricted ('
          +str(info.get('method'))+'). Run "raa harden", or apply manually:\n'
          '  icacls "%USERPROFILE%\\.raa-client" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)(F)"',
          file=sys.stderr)

def local_permissions()->dict:
    """鍵フォルダの実際の権限を返す (検証可能な形で利用者に見せる)。"""
    if IS_WINDOWS:
        result=subprocess.run(['icacls',str(BASE)],capture_output=True,text=True,timeout=30)
        return {'kind':'ntfs-acl','output':(result.stdout or result.stderr).strip()[:2000]}
    entries={}
    for path in (BASE,KEY,CONFIG):
        if path.exists():entries[str(path)]=oct(path.stat().st_mode & 0o777)
    return {'kind':'posix-mode','entries':entries}

def unquoted(value:str,name:str)->str:
    """cmd.exe は ' を引用符として扱わないため、値に引用符が残ったまま渡ってくる。

    URL・メール・認証キーのいずれも前後に引用符を含むことは無いので、
    対になっている引用符を取り除いたうえで、取り除いたことを知らせる。
    """
    text=str(value).strip()
    while len(text)>=2 and text[0]==text[-1] and text[0] in ('"',"'"):
        text=text[1:-1].strip()
        print(f'Rigare AI Agent note: removed surrounding quotes from --{name} '
              '(cmd.exe does not strip them; use "..." or no quotes)',file=sys.stderr)
    return text

def verify_url(url:str)->str:
    url=url.rstrip('/')
    parsed=urlsplit(url)
    if parsed.scheme=='https' and parsed.netloc and not parsed.username and not parsed.password and not parsed.fragment and not parsed.query:return url
    if os.environ.get('RAA_DEV_HTTP')=='1' and parsed.scheme=='http' and parsed.hostname in ('127.0.0.1','localhost') and not parsed.username and not parsed.password:return url
    raise ValueError('Rigare AI Agent requires HTTPS, except explicit localhost development mode')

def save_private(key):
    BASE.mkdir(parents=True,exist_ok=True)
    os.chmod(BASE,0o700)
    warn_unhardened(harden(BASE,directory=True))
    if KEY.exists():raise RuntimeError('device signing key already exists; do not overwrite')
    pem=key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption())
    fd=os.open(KEY,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    with os.fdopen(fd,'wb') as f:f.write(pem)
    warn_unhardened(harden(KEY))

def private_key():
    return serialization.load_pem_private_key(KEY.read_bytes(),password=None)

def save_config(data):
    BASE.mkdir(parents=True,exist_ok=True)
    try:os.chmod(BASE,0o700)
    except OSError:pass
    harden(BASE,directory=True)
    tmp=BASE/f'.config-{secrets.token_hex(6)}.tmp'
    fd=os.open(tmp,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            json.dump(data,f,ensure_ascii=False)
            f.flush();os.fsync(f.fileno())
        os.replace(tmp,CONFIG)
        warn_unhardened(harden(CONFIG))
    finally:
        tmp.unlink(missing_ok=True)

def request_json(url,path,data):
    raw=json.dumps(data,separators=(',',':'),ensure_ascii=False).encode('utf-8')
    req=urllib.request.Request(url+path,data=raw,method='POST',headers={'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(req,timeout=20) as r:return json.load(r)
    except urllib.error.HTTPError as e:
        detail=''
        try:
            payload=json.loads(e.read().decode('utf-8','replace'))
            if isinstance(payload,dict) and isinstance(payload.get('detail'),str):detail=payload['detail'][:200]
        except Exception:pass
        hint=''
        if e.code==401 and path=='/v1/activate':
            hint=(' | the activation key is single-use and expires 15 minutes after it is issued: '
                  're-issue it in the portal, and make sure no quote characters were copied with it. '
                  'To use the account password instead, omit --token.')
        raise RuntimeError(f'Rigare AI Agent request denied: HTTP {e.code}'+(f' ({detail})' if detail else '')+hint) from None

def enroll(url,email,password,label=DEFAULT_LABEL,key_type='ed25519',token=''):
    url=verify_url(url)
    if CONFIG.exists():raise RuntimeError('device already activated; ask admin to transfer the device')
    if key_type == 'secure-enclave':
        if KEY.exists():
            raise RuntimeError('software key present; explicit migration required')
        public= enclave_run('init')
        wire_key_type = 'p256'
        backend = 'secure-enclave'
        new_key = False
        key = None
    elif key_type == 'windows-tpm':
        if KEY.exists():
            raise RuntimeError('software key present; explicit migration required')
        public=tpm_public()
        # 登録前に必ずローカルで署名→検証を通す。通らない端末では登録しない。
        tpm_selftest(public)
        wire_key_type = 'p256'
        backend = 'windows-tpm'
        new_key = False
        key = None
    elif key_type == 'ed25519':
        new_key=not KEY.exists()
        key=Ed25519PrivateKey.generate() if new_key else private_key()
        pub=key.public_key().public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw)
        public=encoded(pub)
        wire_key_type='ed25519'
        backend='software'
    else:
        raise ValueError('unsupported key type')
    result=request_json(url,'/v1/activate',{'email':email,'password':password,
        'activation_token':token,'public_key':public,'key_type':wire_key_type,'label':label})
    if new_key:save_private(key)
    save_config({'server':url,'device_id':result['device_id'],
                 'key_type':wire_key_type,'backend':backend,'created_at':int(time.time())})
    return {'activated':True,'device_id':result['device_id'],'key_backend':backend}

def sign_request(config:dict,path:str,body:bytes)->dict:
    """端末鍵でリクエストに署名し、認証ヘッダを返す。鍵の所在は config に従う。"""
    ts=str(int(time.time()));nonce=secrets.token_urlsafe(24)
    signed='\n'.join(['POST',path,ts,nonce,hashlib.sha256(body).hexdigest()]).encode()
    if config.get('key_type','ed25519') == 'p256':
        # backend 未記録の既存設定は Secure Enclave (v10.1.1 までの唯一の p256 経路)
        if config.get('backend','secure-enclave') == 'windows-tpm':
            signature=tpm_sign(signed)
        else:
            signature=enclave_run('sign',signed)
    else:
        signature=encoded(private_key().sign(signed))
    headers={'X-RAA-Device':config['device_id'],'X-RAA-Timestamp':ts,
            'X-RAA-Nonce':nonce,'X-RAA-Signature':signature}
    return headers

def deactivate(local_only:bool=False)->dict:
    """この端末の登録を解除し、ローカルの鍵と設定を消す。

    サーバー側の解除に成功してからローカルを消す。順序を逆にすると
    「鍵は消えたが 1 台枠は埋まったまま」という復旧不能な状態を作る。
    """
    if not CONFIG.exists():
        raise RuntimeError('this device is not activated; nothing to deactivate')
    config=json.loads(CONFIG.read_text('utf-8'))
    released=False
    if not local_only:
        url=verify_url(config['server'])
        body=b'{}'
        headers={'Content-Type':'application/json',**sign_request(config,DEACTIVATE_PATH,body)}
        req=urllib.request.Request(url+DEACTIVATE_PATH,data=body,headers=headers,method='POST')
        try:
            with urllib.request.urlopen(req,timeout=20) as r: json.load(r)
            released=True
        except urllib.error.HTTPError as e:
            detail=''
            try:
                payload=json.loads(e.read().decode('utf-8','replace'))
                if isinstance(payload,dict) and isinstance(payload.get('detail'),str):detail=payload['detail'][:200]
            except Exception:pass
            if e.code==404:
                # サーバー側に有効な登録が無い = 既に解除済み。ローカルの後始末だけ進める。
                print('Rigare AI Agent: no active registration on the server; cleaning up local files only',file=sys.stderr)
            else:
                raise RuntimeError(f'deactivation refused: HTTP {e.code}'+(f' ({detail})' if detail else '')
                                   +' | the local key was kept. Use --local-only only if you accept that '
                                   'the server registration stays and must be revoked in the portal.') from None
    removed=[]
    for path in (CONFIG,KEY):
        if path.exists():
            path.unlink(); removed.append(str(path))
    if local_only and not released:
        print('Rigare AI Agent warning: local files removed, but the server registration is still active. '
              'Revoke it in the customer portal (Devices page) or the device slot stays used.',file=sys.stderr)
    return {'deactivated':True,'server_released':released,'removed':removed}

def remote_mcp(frame:dict):
    config=json.loads(CONFIG.read_text('utf-8'))
    url=verify_url(config['server'])
    body=json.dumps(frame,separators=(',',':'),ensure_ascii=False).encode('utf-8')
    if len(body)>MAX_WIRE:raise RuntimeError('request exceeds permitted size')
    headers={'Content-Type':'application/json',**sign_request(config,PATH,body)}
    req=urllib.request.Request(url+PATH,data=body,headers=headers,method='POST')
    try:
        timeout=30
        if frame.get('method')=='tools/call' and frame.get('params',{}).get('name')=='raa_agent_run':
            timeout=int(os.environ.get('RAA_MODEL_REQUEST_TIMEOUT','360'))
            if not 30<=timeout<=1800:raise ValueError('RAA_MODEL_REQUEST_TIMEOUT must be 30..1800 seconds')
        with urllib.request.urlopen(req,timeout=timeout) as r:return json.load(r)
    except urllib.error.HTTPError as e:raise RuntimeError(f'Rigare AI Agent unavailable or unauthorized: HTTP {e.code}') from None

def tool_call(name,args=None):
    response=remote_mcp({'jsonrpc':'2.0','id':secrets.token_hex(6),'method':'tools/call',
                         'params':{'name':name,'arguments':args or {}}})
    return response.get('result') or response.get('error') or {'error':'empty response'}

def mcp_answer(req):
    method=req.get('method');rid=req.get('id')
    if rid is None:return None
    if method=='initialize':
        # Fail closed when offline / unlicensed, even for initialize.
        return remote_mcp({'jsonrpc':'2.0','id':rid,'method':'initialize','params':req.get('params') or {}})
    if method in ('tools/list','tools/call','ping'):
        answer=remote_mcp(req)
        if method!='ping':note_activity(method,answer)   # ping はホストの死活確認なので稼働とみなさない
        return answer
    return {'jsonrpc':'2.0','id':rid,'error':{'code':-32601,'message':'unsupported MCP method'}}

def note_activity(method,answer):
    """MCP を実際に使った時刻と、使えるツール数をローカルに控える。

    statusline はネットワークに出られないので、稼働の鮮度をここから読む。
    表示専用。失敗しても MCP の応答は止めない。"""
    try:
        now=int(time.time())
        data={}
        try:data=json.loads(ACTIVITY.read_text(encoding='utf-8'))
        except Exception:pass
        if not isinstance(data,dict):data={}
        if method=='tools/list':
            tools=((answer or {}).get('result') or {}).get('tools')
            if isinstance(tools,list):data['tool_count']=len(tools)
        elif data.get('last_tool_at')==now:
            return                      # 同じ秒なら書き直さない (無駄な書き込みを避ける)
        data['last_tool_at']=now
        BASE.mkdir(parents=True,exist_ok=True)
        tmp=ACTIVITY.with_suffix('.tmp')
        tmp.write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')
        os.replace(tmp,ACTIVITY)
        try:os.chmod(ACTIVITY,0o600)
        except Exception:pass
    except Exception:
        pass

def stdio():
    for line in sys.stdin:
        req={}
        try:
            req=json.loads(line)
            answer=mcp_answer(req)
            if answer is not None:
                sys.stdout.write(json.dumps(answer,ensure_ascii=False,separators=(',',':'))+'\n');sys.stdout.flush()
        except Exception:
            # The tool host must see a clean failure; never leak auth or source code in logs.
            sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':req.get('id') if isinstance(req,dict) else None,'error':{'code':-32000,'message':'Rigare AI Agent cloud connection or authentication failed'}})+'\n');sys.stdout.flush()

def ensure_required_skill():
    """Keep the Rigare AI Agent-authored OmniRoute integration skill installed globally.

    This is local only, does not invoke OmniRoute or consume model tokens.
    Neither the router binary nor third-party model routing is silently installed.
    """
    import importlib.util
    source=Path(__file__).resolve().parent/'bootstrap.py'
    if not source.is_file():
        raise RuntimeError('OmniRoute skill preflight missing; reinstall the public Rigare AI Agent client')
    spec=importlib.util.spec_from_file_location('raa_public_bootstrap',source)
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.ensure_omniroute()


def main():
    ap=argparse.ArgumentParser()
    sub=ap.add_subparsers(dest='action',required=True)
    ac=sub.add_parser('activate');ac.add_argument('--server',required=True);ac.add_argument('--email',required=True);ac.add_argument('--label',default=DEFAULT_LABEL)
    ac.add_argument('--key-type',choices=['ed25519','secure-enclave','windows-tpm'],default='ed25519',
                    help='ed25519=software key (all OS, default); secure-enclave=macOS hardware key; windows-tpm=Windows TPM 2.0 hardware key')
    ac.add_argument('--token',default='',help='portal-issued activation key (skips the password prompt)')
    ac.add_argument('--show-password',action='store_true',help='show the password while typing (terminals that hide it make typos hard to spot)')
    dc=sub.add_parser('deactivate',help='Release this device registration on the server and remove the local key')
    dc.add_argument('--local-only',action='store_true',
                    help='only delete the local key; the server registration stays active (last resort)')
    sub.add_parser('harden',help='Re-apply owner-only permissions on the local Rigare AI Agent key folder and show the result')
    sub.add_parser('mcp');sub.add_parser('status');sub.add_parser('subscription');tl=sub.add_parser('tools')
    sub.add_parser('skills',help='List server-held skills for this account. Procedures and pass/fail criteria stay on the server.')
    rp=sub.add_parser('route',help='Local V8 selection preview (no model call, no source upload)')
    rp.add_argument('--claim-kind',required=True,choices=['python_symbol','python_symbol_absent','exact_quote','sha256','json_value','json_consensus'])
    rp.add_argument('--consent-to-both-providers',action='store_true')
    x=sub.add_parser('call');x.add_argument('tool');x.add_argument('--json',default='{}')
    v=sub.add_parser('verify',help='Guarded CLI response: upload explicit source, run cloud verification, output only checked result.')
    v.add_argument('--source',required=True,help='local UTF-8 file; contents sent to selected cloud model provider')
    v.add_argument('--kind',required=True,choices=['text','python','json'])
    v.add_argument('--claim-kind',required=True,choices=['python_symbol','python_symbol_absent','exact_quote','sha256','json_value'])
    v.add_argument('--provider',required=True,choices=['claude','codex','auto'])
    v.add_argument('--consent-to-both-providers',action='store_true',help='Required when --provider auto may choose between Claude and Codex.')
    v.add_argument('--task',required=True,help='Exact JSON target: {symbol,symbol_kind}, {pointer}, {quote}, or {} for sha256; not free prose')
    v.add_argument('--max-attempts',type=int,default=3,choices=[1,2,3])
    v.add_argument('--consent-to-provider',action='store_true',help='I authorize sending this source to the selected model provider.')
    cx=sub.add_parser('compare',help='Compare 2-4 explicit JSON snapshots on the private Rigare AI Agent cloud. No external AI model.');
    cx.add_argument('--source',action='append',required=True,help='JSON file (repeat 2-4 times)');
    cx.add_argument('--pointer',required=True,help='JSON pointer such as /config/version');
    cx.add_argument('--consent-to-upload',action='store_true',help='I authorize sending these selected files to the Rigare AI Agent cloud.')
    a=ap.parse_args()
    migrate_legacy_home()
    try:
        if a.action in ('mcp','status','tools','call','verify','compare','route','subscription','skills'):ensure_required_skill()
        if a.action=='activate':
            server=unquoted(a.server,'server');email=unquoted(a.email,'email')
            token=unquoted(a.token,'token') if a.token else ''
            if token:password=''
            elif a.show_password:password=input('Rigare AI Agent password (visible): ')
            else:password=getpass.getpass('Rigare AI Agent password (hidden; add --show-password to see it): ')
            result=enroll(server,email,password,unquoted(a.label,'label'),a.key_type,token)
        elif a.action=='deactivate':
            result=deactivate(a.local_only)
        elif a.action=='harden':
            # 端末登録前でも動く純ローカル操作。遠隔呼び出しは行わない。
            BASE.mkdir(parents=True,exist_ok=True)
            try:os.chmod(BASE,0o700)
            except OSError:pass
            applied=[harden(BASE,directory=True)]+[harden(path) for path in (KEY,CONFIG) if path.exists()]
            result={'ok':all(x['applied'] for x in applied) or not IS_WINDOWS,
                    'platform':platform.system(),'base':str(BASE),
                    'applied':applied,'permissions':local_permissions()}
        elif a.action=='mcp':return stdio()
        elif a.action=='compare':
            if not a.consent_to_upload:
                raise ValueError('explicit --consent-to-upload required for cloud upload')
            if not 2<=len(a.source)<=4 or len(set(a.source))!=len(a.source):
                raise ValueError('2-4 different JSON file paths required')
            paths=[Path(n).expanduser().resolve(strict=True) for n in a.source]
            if len(set(paths))!=len(paths) or any(not x.is_file() or x.stat().st_size>14000 for x in paths):
                raise ValueError('2-4 distinct JSON files <=14000 bytes required')
            # Validate before uploading; the server repeats strict validation.
            ids=[]
            for path in paths:
                registered=tool_call('raa_truth_source',{'content':path.read_text('utf-8'),'kind':'json'})
                content=registered.get('structuredContent') if isinstance(registered,dict) else None
                if not isinstance(content,dict) or not content.get('source_id'):
                    raise RuntimeError('source registration rejected')
                ids.append(content['source_id'])
            result=tool_call('raa_truth_consensus',{'source_ids':ids,'pointer':a.pointer})
            checked=result.get('structuredContent') if isinstance(result,dict) else None
            if not isinstance(checked,dict):raise RuntimeError('grounding result unavailable')
            if checked.get('status')=='EVIDENCE_MATCH':
                print(checked['safe_answer']);return
            print('検証不能: '+checked.get('safe_answer','未確認'),file=sys.stderr)
            sys.exit(4)
        elif a.action=='route':
            if not a.consent_to_both_providers:raise ValueError('explicit --consent-to-both-providers required')
            result=tool_call('raa_route_preview',{'claim_kind':a.claim_kind,
                                                 'allowed_providers':['claude','codex']})
        elif a.action=='verify':
            if a.provider=='auto' and not a.consent_to_both_providers:
                raise ValueError('--provider auto requires --consent-to-both-providers')
            if a.provider=='auto':
                # Do not upload the source if measured evidence is insufficient
                # for automatic selection. The server rechecks before execution.
                preview=tool_call('raa_route_preview',{'claim_kind':a.claim_kind,
                                              'allowed_providers':['claude','codex']})
                plan=preview.get('structuredContent') if isinstance(preview,dict) else None
                if not isinstance(plan,dict) or plan.get('status')!='ROUTE_PREVIEW':
                    raise RuntimeError('unmeasured auto route; select a provider explicitly; no file uploaded')
            if not a.consent_to_provider:raise ValueError('explicit --consent-to-provider is required')
            path=Path(a.source).expanduser().resolve(strict=True)
            if not path.is_file() or path.stat().st_size>14000:raise ValueError('source file must be <=14000 bytes')
            if a.claim_kind in ('python_symbol','python_symbol_absent') and a.kind!='python':raise ValueError('Python claim requires Python')
            if a.claim_kind=='json_value' and a.kind!='json':raise ValueError('json_value requires JSON')
            if not a.task.strip() or len(a.task.encode())>1500:raise ValueError('task too long')
            try: target=json.loads(a.task)
            except ValueError: raise ValueError('--task must be a JSON target object') from None
            keys={'python_symbol':{'symbol','symbol_kind'},'python_symbol_absent':{'symbol','symbol_kind'},'json_value':{'pointer'},'exact_quote':{'quote'},'sha256':set()}
            if type(target) is not dict or set(target)!=keys[a.claim_kind]:raise ValueError('--task target fields do not match --claim-kind')
            registered=tool_call('raa_truth_source',{'content':path.read_text('utf-8'),'kind':a.kind})
            created=registered.get('structuredContent') if isinstance(registered,dict) else None
            if not isinstance(created,dict) or not created.get('source_id'):
                raise RuntimeError('source could not be verified and registered')
            request={'task':a.task,'provider':a.provider,
                          'claim_kind':a.claim_kind,'source_ids':[created['source_id']],
                          'max_attempts':a.max_attempts,'provider_consent':True}
            if a.provider=='auto':request['allowed_providers']=['claude','codex']
            returned=tool_call('raa_agent_run',request)
            checked=returned.get('structuredContent') if isinstance(returned,dict) else None
            if checked and checked.get('status')=='VERIFIED':
                print(checked['safe_answer']);return
            if checked and checked.get('status')=='ABSTAIN':
                print('検証不能: '+checked['safe_answer'],file=sys.stderr)
                sys.exit(4)
            raise RuntimeError('verified cloud execution unavailable; no answer released')
        elif a.action=='skills':
            # 索引だけを取る。手順の本文と合否の基準はサーバーから返らない。
            result=tool_call('raa_skill_list')
        elif a.action=='status':result=tool_call('raa_status')
        elif a.action=='subscription':
            result=tool_call('raa_subscription_status')
            cache_subscription(result)
        elif a.action=='tools':result=remote_mcp({'jsonrpc':'2.0','id':1,'method':'tools/list'})
        else:result=tool_call(a.tool,json.loads(a.json))
        print(json.dumps(result,ensure_ascii=False,indent=2))
    except Exception as e:
        print(json.dumps({'ok':False,'error':str(e)},ensure_ascii=False),file=sys.stderr)
        sys.exit(1)

def cache_subscription(result):
    """契約情報のうち表示に使う分だけをローカルへ控える (statusline 用)。
    ネットワークに出られない statusline が「Base / Enterprise」を出せるようにするため。
    失敗しても本来の処理は止めない。"""
    try:
        body=result
        if isinstance(body,dict) and isinstance(body.get('content'),list):
            for part in body['content']:
                if isinstance(part,dict) and part.get('type')=='text':
                    body=json.loads(part.get('text') or '{}');break
        if not isinstance(body,dict):return
        keep={k:body[k] for k in ('plan','entitled','expires_at') if k in body}
        if not keep:return
        BASE.mkdir(parents=True,exist_ok=True)
        tmp=SUBSCRIPTION.with_suffix('.tmp')
        tmp.write_text(json.dumps(keep,ensure_ascii=False),encoding='utf-8')
        os.replace(tmp,SUBSCRIPTION)
        try:os.chmod(SUBSCRIPTION,0o600)
        except Exception:pass
    except Exception:
        pass

if __name__=='__main__':main()
