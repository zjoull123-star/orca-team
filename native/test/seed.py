"""Minimal, offline pre-existing Bot profile, imported by the unmodified profile loader."""
import uuid,json,time,os
from pathlib import Path
def seed(state):
 now=int(time.time()*1000)-90000
 ident=lambda:str(uuid.uuid4())
 home=state/'home/.orca/bots/beacon'
 home.mkdir(parents=True,mode=0o700,exist_ok=True)
 (home/'SOUL.md').write_text('Synthetic workspace assistant.')
 group=dict(id=ident(),name='Bots',createdFrom='manual',parentPath=None,parentGroupId=None,tabOrder=0,isCollapsed=False,color=None,createdAt=now,updatedAt=now)
 folder=dict(id=ident(),projectGroupId=group['id'],name='Beacon',folderPath='/state/home/.orca/bots/beacon',linkedTask=None,comment='',isArchived=False,isUnread=False,isPinned=False,sortOrder=0,lastActivityAt=now,createdAt=now,updatedAt=now)
 bot=dict(id=ident(),hostId='local',agent='claude',name='Beacon',folder='beacon',folderWorkspaceId=folder['id'],createdAt=now,updatedAt=now,permissionMode='full-access',avatar=None,paused=False,members=[],notifications=dict(needsPermission=True,taskComplete=True,couldNotFinish=True),slack=None,linear=None,github=None,chatSessionId=None)
 alt=dict(folder,id=ident(),name='Sail',folderPath='/state/home/.orca/bots/sail')
 other=dict(bot,id=ident(),folder='sail',folderWorkspaceId=alt['id'],name='Sail')
 (home.parent/'sail').mkdir(mode=0o700)
 (home.parent/'sail/SOUL.md').write_text('Existing synthetic agent.')
 profile=state/'orca/profiles/local-default'
 profile.mkdir(parents=True,exist_ok=True)
 (profile/'orca-data.json').write_text(json.dumps(dict(version=1,repos=[],bots=[bot,other],projectGroups=[group],folderWorkspaces=[folder,alt])))
if __name__=='__main__':
 import sys
 seed(Path(sys.argv[1]))
