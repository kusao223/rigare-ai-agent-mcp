#!/usr/bin/env python3
"""Public project initializer. Install only a small, unauthenticated MCP connector under .raa/.

No private engine, account password, or device key is placed inside the project.
Backend work is unavailable unless the global client is activated on this device.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
import sys
import tempfile
import tomllib
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

NAME='raa'
# ランチャーの形式は OS 依存。Windows は #!/bin/sh を実行できない。
IS_WINDOWS = os.name=='nt'

# Public, Rigare AI Agent-authored integration instructions: NOT the third-party OmniRoute
# application. This tiny local skill is safe to distribute to every project.
# The actual router is opt-in and its model/provider configuration is untouched.
OMNI_SKILL = """---
name: omniroute
description: Rigare AI Agent OmniRoute integration. Use for model routing, provider fallback, cost optimization, or inspecting OmniRoute CLI availability.
---
# OmniRoute integration (Rigare AI Agent-managed)

This is Rigare AI Agent's original integration skill, **not** the OmniRoute application
and **not** an installer for its upstream third-party code.

1. Confirm `omniroute` is installed before suggesting commands. If absent,
   report `UNAVAILABLE` and ask before installing the upstream tool.
2. Preserve the selected model and provider. Never silently send project code,
   prompts or credentials to another model provider; get explicit permission.
3. Run all Rigare AI Agent protected operations through the licensed `raa` MCP tools.
   This skill does not replace their authorization, audit or evidence gates.
4. Use local metadata for discovery. Do not claim reduced token costs without
   paired real-task measurements.
5. Do not expose API keys, OAuth tokens or device signing secrets.
"""
OMNI_SKILL_BYTES = OMNI_SKILL.encode('utf-8')
OMNI_MANAGED = '.raa-omniroute-managed.json'
OMNI_OWNER = 'Rigare AI Agent-raa'
# v11 までが置いた名前。既存の導入を「他人のもの」と誤判定しないために読むだけで、新しくは書かない。
OMNI_MANAGED_LEGACY = '.mg-omniroute-managed.json'
OMNI_OWNER_LEGACY = 'Rigare AI Agent-mg'


def _omni_digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _omni_targets(home: Path) -> list[Path]:
    base=Path(home).expanduser().absolute()
    return [base/'.claude'/'skills'/'omniroute', base/'.agents'/'skills'/'omniroute']


def _omni_state(dst: Path) -> str:
    if dst.is_symlink():return 'COLLISION_SYMLINK'
    if not dst.exists():return 'ABSENT'
    if not dst.is_dir():return 'COLLISION_FILE'
    main=dst/'SKILL.md';marker=dst/OMNI_MANAGED
    if not marker.exists() and not marker.is_symlink():marker=dst/OMNI_MANAGED_LEGACY
    if main.is_symlink() or marker.is_symlink() or not main.is_file() or not marker.is_file():
        return 'COLLISION_UNMANAGED'
    # Never silently modify user/third-party skills or our managed files if tampered.
    if set(x.name for x in dst.iterdir())!={'SKILL.md', marker.name}:
        return 'COLLISION_EXTRA_FILES'
    try:
        item=json.loads(marker.read_text('utf-8'))
        existing=main.read_bytes()
        if item.get('managed_by') not in (OMNI_OWNER,OMNI_OWNER_LEGACY) or item.get('skill')!='omniroute':
            return 'COLLISION_UNMANAGED'
        if item.get('content_sha256')!=_omni_digest(existing):return 'TAMPERED'
        return 'CURRENT' if existing==OMNI_SKILL_BYTES else 'UPDATE'
    except (OSError,ValueError,UnicodeError):return 'TAMPERED'


def omniroute_plan(*,home:Path|None=None)->dict:
    targets=[]
    for dst in _omni_targets(home or Path.home()):
        if any(p.is_symlink() for p in (dst.parent, dst.parent.parent)):
            state='COLLISION_PARENT_SYMLINK'
        else:state=_omni_state(dst)
        targets.append({'path':str(dst),'status':state})
    return {'skill':'omniroute','kind':'Rigare AI Agent-authored wrapper, not third-party CLI',
            'sha256':_omni_digest(OMNI_SKILL_BYTES),'targets':targets,
            'safe_to_apply':all(t['status'] in ('ABSENT','CURRENT','UPDATE') for t in targets),
            'all_current':all(t['status']=='CURRENT' for t in targets),
            'projects':'all local projects for this OS user',
            'routing_changed':False,'network_download':False}


def ensure_omniroute(*,home:Path|None=None)->dict:
    """Idempotent, signed-source-only Skill installation. Called at bootstrap and
    each Rigare AI Agent client invocation. No subprocess, network or third-party execution.
    Collisions/tampering fail closed, never overwrite unmanaged content.
    """
    # ファイルロックは OS 依存。Windows には fcntl が無いため msvcrt を使う。
    try:
        import fcntl
        def _lock_exclusive(fh): fcntl.flock(fh.fileno(),fcntl.LOCK_EX)
    except ModuleNotFoundError:
        import msvcrt
        def _lock_exclusive(fh):
            fh.seek(0); msvcrt.locking(fh.fileno(),msvcrt.LK_LOCK,1)
    base=Path(home or Path.home()).expanduser().absolute()
    lockdir=base/'.local'/'state'/'raa'
    for ancestor in (lockdir.parent.parent,lockdir.parent,lockdir):
        if ancestor.is_symlink():raise PermissionError('unsafe skill lock directory symlink')
    lockdir.mkdir(parents=True,exist_ok=True,mode=0o700)
    lock=lockdir/'omniroute.lock'
    if lock.is_symlink():raise PermissionError('unsafe skill lock symlink')
    with open(lock,'a+b') as lf:
        _lock_exclusive(lf)
        preview=omniroute_plan(home=base)
        if not preview['safe_to_apply']:
            raise PermissionError('OmniRoute skill conflict or tampering; no host skill overwritten: '+str(preview['targets']))
        pending=[Path(t['path']) for t in preview['targets'] if t['status']!='CURRENT']
        # Validate *all* targets before committing any changes.
        staged=[]
        try:
            for dst in pending:
                dst.parent.mkdir(parents=True,exist_ok=True)
                stage=Path(tempfile.mkdtemp(prefix='.raa-omni-stage-',dir=dst.parent))
                staged.append((stage,dst))
                (stage/'SKILL.md').write_bytes(OMNI_SKILL_BYTES)
                metadata={'managed_by':OMNI_OWNER,'skill':'omniroute',
                          'content_sha256':_omni_digest(OMNI_SKILL_BYTES),'schema':1}
                (stage/OMNI_MANAGED).write_text(json.dumps(metadata,sort_keys=True)+'\n',encoding='utf-8')
                (stage/'SKILL.md').chmod(0o644)
                (stage/OMNI_MANAGED).chmod(0o600)
            committed=[]
            try:
                for stage,dst in staged:
                    if dst.exists():
                        # Remove only our verified managed copy. Move to backup first.
                        if _omni_state(dst)!='UPDATE':raise PermissionError('skill changed during update')
                        backup=dst.with_name('.raa-omni-backup-'+os.urandom(8).hex())
                        dst.rename(backup)
                    else:backup=None
                    try:stage.rename(dst)
                    except Exception:
                        if backup is not None:backup.rename(dst)
                        raise
                    committed.append((dst,backup))
            except Exception:
                for dst,backup in reversed(committed):
                    if dst.exists():
                        import shutil
                        shutil.rmtree(dst)
                    if backup is not None and backup.exists():backup.rename(dst)
                raise
            for _,backup in committed:
                if backup is not None:
                    import shutil
                    shutil.rmtree(backup)
        finally:
            for stage,_ in staged:
                if stage.exists():
                    import shutil
                    shutil.rmtree(stage)
        checked=omniroute_plan(home=base)
        if not checked['all_current']:raise RuntimeError('OmniRoute skill integrity verification failed')
        return {'ok':True,'skill':'omniroute','installed_or_repaired':len(pending),
                'targets':checked['targets'],'official_omniroute_executable_included':False,
                'available_for':'all local projects; loaded by host per skill-selection rules'}

def validate_url(url:str)->str:
    url=url.rstrip('/')
    u=urlsplit(url)
    if u.scheme=='https' and u.netloc and not(u.username or u.password or u.query or u.fragment or u.path):return url
    if os.environ.get('RAA_DEV_HTTP')=='1' and u.scheme=='http' and u.hostname in ('localhost','127.0.0.1') and not (u.username or u.password or u.query or u.fragment or u.path):return url
    raise ValueError('Use HTTPS origin only (localhost HTTP is for isolated tests)')

def read_json(path:Path, default):
    if not path.exists():return default
    data=json.loads(path.read_text('utf-8'))
    if not isinstance(data,dict):raise ValueError(f'bad JSON object in {path}')
    return data

def atomically(path:Path,payload:bytes,mode=0o644):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(dir=path.parent,prefix='.raa-install-')
    try:
        with os.fdopen(fd,'wb') as f:
            f.write(payload);f.flush();os.fsync(f.fileno())
        os.chmod(tmp,mode)
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)

def toml_quote(s:str)->str:
    return json.dumps(str(s),ensure_ascii=True)

def plan(project:Path,server:str,bridge:bytes,interpreter:str|None=None):
    project=project.expanduser().resolve(strict=True)
    server=validate_url(server)
    if not project.is_dir():raise ValueError('project must be a directory')
    hidden=project/'.raa'
    if hidden.is_symlink():raise ValueError('.raa symlink not allowed')
    for path in (project/'.mcp.json',project/'.codex',project/'.codex'/'config.toml',hidden/'bridge.py',hidden/'config.json'):
        if path.is_symlink():raise ValueError(f'symlink at managed config path: {path}')
    if not bridge.startswith(b'#!/usr/bin/env python3\n') or b'aimcp-remote-client' not in bridge or len(bridge)>20000:
        raise ValueError('invalid public MCP bridge package')
    py=interpreter or sys.executable
    bridge_path=str(hidden/'bridge.py')
    # Claude .mcp.json is a user-visible/project file. Preserve other servers.
    cmcp=read_json(project/'.mcp.json',{})
    servers=cmcp.setdefault('mcpServers',{})
    if not isinstance(servers,dict):raise ValueError('invalid existing mcpServers config')
    entry={'command':py,'args':[bridge_path,'mcp']}
    if NAME in servers and servers[NAME]!=entry:raise ValueError('existing Claude Rigare AI Agent server differs; refusing overwrite')
    servers[NAME]=entry
    claude=(json.dumps(cmcp,ensure_ascii=False,indent=2)+'\n').encode('utf-8')
    # TOML append is safe only after parsing, and never edits existing Rigare AI Agent server entry.
    codex_path=project/'.codex'/'config.toml'
    if codex_path.exists():
        existing=codex_path.read_text('utf-8')
        old=tomllib.loads(existing)
    else:existing='';old={}
    mcp=old.get('mcp_servers',{})
    if not isinstance(mcp,dict):raise ValueError('invalid existing Codex MCP settings')
    codex_entry={'command':py,'args':[bridge_path,'mcp']}
    if NAME in mcp and (not isinstance(mcp[NAME],dict) or mcp[NAME].get('command')!=py or mcp[NAME].get('args')!=[bridge_path,'mcp']):
        raise ValueError('existing Codex Rigare AI Agent server differs; refusing overwrite')
    if NAME not in mcp:
        codex=existing.rstrip()+('\n\n' if existing.strip() else '')+'[mcp_servers.raa]\ncommand = '+toml_quote(py)+'\nargs = ['+', '.join(map(toml_quote,[bridge_path,'mcp']))+']\nrequired = true\n'
    else:codex=existing
    if not codex.strip():raise ValueError('empty Codex config')
    tomllib.loads(codex)
    config={'schema_version':1,'server':server,'purpose':'client-only: remote MCP call required','secrets_in_project':False}
    cfg=(json.dumps(config,ensure_ascii=False,indent=2)+'\n').encode('utf-8')
    if IS_WINDOWS:
        # cmd.exe には引数のクォート手段が 1 つしか無い。" % 改行 を含む経路は拒否する。
        for raw in (py,bridge_path):
            if any(c in raw for c in '"%\r\n'):raise ValueError(f'path unusable inside a Windows command wrapper: {raw}')
        raa_path=hidden/'raa.cmd'
        raa_cmd=('@echo off\r\nrem Rigare AI Agent remote gateway: only invokes the thin MCP client.\r\n'
                '"'+py+'" "'+bridge_path+'" %*\r\n').encode('utf-8')
    else:
        raa_path=hidden/'raa'
        raa_cmd=(b'#!/bin/sh\n# Rigare AI Agent remote gateway: only invokes the thin MCP client.\n'
                +('exec '+json.dumps(py)+' '+json.dumps(bridge_path)+' "$@"\n').encode('utf-8'))
    files={hidden/'bridge.py':bridge,raa_path:raa_cmd,hidden/'config.json':cfg,
           hidden/'.gitignore':b'*\n!.gitignore\n',
           project/'.mcp.json':claude,codex_path:codex.encode('utf-8')}
    managed=(hidden/'bridge.py',raa_path,hidden/'config.json',hidden/'.gitignore')
    for path,data in files.items():
        if path.exists() and path in managed and path.read_bytes()!=data:
            raise ValueError(f'existing project file differs; refusing overwrite: {path}')
    return files

def install(project:Path,server:str,bridge:bytes,apply:bool=True):
    files=plan(project,server,bridge)
    result={'ok':True,'mode':'apply' if apply else 'plan','project':str(project.resolve()),
            'files':[str(p) for p in files], 'secrets_in_project':False,
            'note':'Rigare AI Agent private engine is cloud-only. Existing host shell permissions require separate OS policy.'}
    if apply:
        for path,data in files.items():
            if path.exists() and path.read_bytes()==data:continue
            atomically(path,data,0o755 if path.name in ('raa','raa.cmd') and path.parent.name=='.raa' else 0o644)
    return result

def main(argv=None):
    p=argparse.ArgumentParser(description='Rigare AI Agent project-local hidden MCP installer (public client only)')
    p.add_argument('--server')
    p.add_argument('--ensure-omniroute',action='store_true',help='sync global Rigare AI Agent OmniRoute skill')
    p.add_argument('--check-omniroute',action='store_true',help='check global skill without writes')
    p.add_argument('--project',default='.')
    p.add_argument('--dry-run',action='store_true')
    args=p.parse_args(argv)
    try:
        if args.check_omniroute:
            print(json.dumps(omniroute_plan(),ensure_ascii=False,indent=2));return 0
        if args.ensure_omniroute:
            print(json.dumps(ensure_omniroute(),ensure_ascii=False,indent=2));return 0
        if not args.server:raise ValueError('--server is required for project bootstrap')
        server=validate_url(args.server)
        with urllib.request.urlopen(server+'/v1/bridge.py',timeout=15) as r:
            if r.geturl().split('/v1/bridge.py')[0]!=server:raise ValueError('unexpected download redirect')
            bridge=r.read(20001)
        # Validate project config first. On successful bootstrap, ensure the global
        # Skill is present before enabling the MCP bridge. Dry-run stays read-only.
        plan(Path(args.project),server,bridge)
        if not args.dry_run:ensure_omniroute()
        result=install(Path(args.project),server,bridge,not args.dry_run)
        result['omniroute_skill']=omniroute_plan()
        print(json.dumps(result,ensure_ascii=False,indent=2))
    except Exception as exc:
        print('Rigare AI Agent bootstrap failed: '+str(exc),file=sys.stderr)
        return 1
    return 0

if __name__=='__main__':raise SystemExit(main())
