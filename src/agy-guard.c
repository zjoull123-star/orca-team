#define _GNU_SOURCE
#include <linux/landlock.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <errno.h>
#include <string.h>
static int rules;
static void allow(const char *p,unsigned long long rights){
 int fd=open(p,O_PATH|O_CLOEXEC);
 struct landlock_path_beneath_attr path={.parent_fd=fd,.allowed_access=rights};
 if(fd<0||syscall(SYS_landlock_add_rule,rules,LANDLOCK_RULE_PATH_BENEATH,&path,0))exit(121);
 close(fd);
}
int main(int argc,char **argv){
 if(argc<2||!getenv("HOME"))return 120;
 char *bin,*state,*hooks;
 if(asprintf(&bin,"%s/.local/bin/agy",getenv("HOME"))<0||
    asprintf(&state,"%s/.gemini/antigravity-cli",getenv("HOME"))<0||
    asprintf(&hooks,"%s/.gemini/config/hooks.json",getenv("HOME"))<0)return 120;
 const unsigned long long all=(1ULL<<15)-1,read=LANDLOCK_ACCESS_FS_READ_FILE,dir=read|LANDLOCK_ACCESS_FS_READ_DIR;
 const struct landlock_ruleset_attr policy={.handled_access_fs=all};
 rules=syscall(SYS_landlock_create_ruleset,&policy,sizeof(policy),0);
 if(rules<0)return 122;
 allow(bin,read|LANDLOCK_ACCESS_FS_EXECUTE);
 allow("/lib/ld-linux-aarch64.so.1",read|LANDLOCK_ACCESS_FS_EXECUTE);
 allow(".",all&~LANDLOCK_ACCESS_FS_EXECUTE);
 allow(state,all&~LANDLOCK_ACCESS_FS_EXECUTE);
 char *project; if(asprintf(&project,"%s/.gemini/config/projects/default-cli-project.json",getenv("HOME"))<0)return 120;
 /* Clean member homes can have no project selection or hooks yet. */
 if(access(project,F_OK)==0)allow(project,read);
 else if(errno!=ENOENT)return 127;
 allow("/usr",dir);allow("/etc",dir);allow("/dev/null",read|LANDLOCK_ACCESS_FS_WRITE_FILE);
 allow("/dev/urandom",read);
 if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)||syscall(SYS_landlock_restrict_self,rules,0))return 123;
 close(rules);
 if(open(hooks,O_RDONLY)>=0||(errno!=EACCES&&errno!=ENOENT))return 124;
 if(!strcmp(argv[1],"--self-check")&&argc==3){
   if(open(argv[2],O_RDONLY)>=0||errno!=EACCES)return 125;
   puts("external sentinel and user hooks denied");return 0;
 }
 argv[0]=bin;execv(bin,argv);return 126;
}
