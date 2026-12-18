        generation=Path('/opt/team-codex14/generation').read_text().strip()
        if not re.fullmatch('[a-f0-9-]{36}',generation):raise RuntimeError('invalid target')
        result=subprocess.run([ROOT/'release/candidate/program/node/bin/node','/opt/team-ops/settle.mjs',target,route,generation],timeout=28,capture_output=True)
        if result.returncode:
            try:stage=json.loads(result.stdout)['phase']
            except Exception:stage='unknown'
            if re.fullmatch('[a-z-]{1,40}',stage):print('settle-stage-'+stage,flush=True)
            raise RuntimeError('workbench publication failed')
