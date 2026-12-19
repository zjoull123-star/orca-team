"""Exercise only the request translation. No inference process or socket."""
import json
import runpy
from pathlib import Path

infer=runpy.run_path(str(Path(__file__).resolve().parents[2]/'platform/site/support/relay.py'))['infer']
class Capture:
    status=200
    def __init__(self,host):
        assert host=='localhost'
    def request(self,method,path,raw,_):
        assert (method,path)==('POST','/v1/responses')
        calls.append(json.loads(raw)['chat_template_kwargs']['enable_thinking'])
    def getresponse(self):return self
    def read(self,_):return b'response.completed'
    def close(self):pass

infer.__globals__['Engine']=Capture
calls=[]
for level in (None,'none','high','medium'):
    data={'input':[{'role':'user','content':[{'type':'input_text','text':'Example'}]}]}
    if level:data['reasoning']={'effort':level}
    try:
        assert infer(json.dumps(data))==b'response.completed'
        assert level!='medium'
    except ValueError:
        assert level=='medium'
assert calls==[False,False,True]
print('PASS local Qwen default, disabled, enabled and unsupported effort')
image={'input':[{'role':'user','content':[{'type':'input_text','text':'Read'},{'type':'input_image','image_url':'data:image/jpeg;base64,AA=='}]}]}
assert infer(json.dumps(image))==b'response.completed'
try:
    infer(json.dumps({'input':[{'role':'user','content':[{'type':'input_audio','data':'AA=='}]}]}));raise AssertionError('audio accepted')
except ValueError:pass
print('PASS local Qwen receives photos, other content types still refused')
