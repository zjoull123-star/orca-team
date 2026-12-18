"""Offline. Select the quota group matching the exact agy model."""
from pathlib import Path
import runpy

ns=runpy.run_path(str(Path(__file__).resolve().parents[2]/'src/quota.py'))
limits,Closed=ns['agy_limits'],ns['Closed']
def group(name,prefix,fraction):
    return {'name':name,'buckets':[{'id':prefix+'-'+span,'remaining_fraction':fraction}
                                  for span in ('weekly','5h')]}
def check(primary,third):
    groups=[group('Gemini Models','gemini',primary),group('Claude and GPT models','3p',third)]
    limits.__globals__['run']=lambda *args:{'status':'SUCCESS','num_turns':0,'command':{'data':{'groups':groups}}}
    for model,value,key in [('gemini-pro-orchestrator',primary,'gemini'),('gemini-helium-xhigh',primary,'gemini'),
                            ('claude-opus-5-5-low',third,'3p'),('claude-sonnet-5-5-high',third,'3p')]:
        try:
            quota=limits(model)
        except Closed as error:
            assert value<.10 and str(error)=='reserve'
        else:
            assert value>=.10 and quota['plan']==key and quota['credits']=='off-per-request'
check(.01,.8)
check(.7,.02)
print('PASS agy quota selection, reserve enforced independently, additional credits disabled')
