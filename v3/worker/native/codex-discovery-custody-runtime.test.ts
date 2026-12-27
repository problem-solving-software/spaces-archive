import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function expectHarnessFailure(executable: string, expectedStatus: number, ...args: string[]) {
  try {
    execFileSync(executable, args);
  } catch (error) {
    expect((error as { status?: number }).status).toBe(expectedStatus);
    return;
  }
  throw new Error(`harness unexpectedly succeeded: ${args.join(" ")}`);
}

function expectHarnessSuccess(executable: string, ...args: string[]) {
  try { execFileSync(executable, args); } catch (error) {
    throw new Error(`harness failed with status ${(error as { status?: number }).status ?? "unknown"}`);
  }
}

test("clears a bounded nested schemas tree and empty custody", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-discovery-runtime-test."));
  roots.push(root);
  const source = join(root, "harness.c");
  const executable = join(root, "harness");
  writeFileSync(source, `
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <stdlib.h>
#include <unistd.h>
typedef struct { int mode, root_fd, codex_fd, schemas_fd; char root_path[1024]; struct stat root_stat, codex_stat, schemas_stat, schema_files[4]; bool diagnostic; int diagnostic_bridge; } spaces_discovery_custody_t;
static const char *spaces_discovery_schema_names[4] = {"codex_app_server_protocol.schemas.json", "codex_app_server_protocol.v2.schemas.json", "ClientRequest.json", "ClientNotification.json"};
static void spaces_discovery_custody_init(spaces_discovery_custody_t *c) { memset(c, 0, sizeof(*c)); c->root_fd=c->codex_fd=c->schemas_fd=-1; }
static bool spaces_discovery_directory_identity_matches(const struct stat *a, const struct stat *b) { return a->st_dev==b->st_dev && a->st_ino==b->st_ino && a->st_uid==b->st_uid && (a->st_mode&(S_IFMT|07777))==(b->st_mode&(S_IFMT|07777)); }
static bool spaces_codex_discovery_diagnostic_bridge_clear(int *unused) { (void)unused; return true; }
#include "codex-discovery-custody-runtime.inc"
int main(int argc, char **argv) {
  spaces_discovery_custody_t empty; spaces_discovery_custody_init(&empty);
  if (!spaces_discovery_custody_clear(&empty)) return 1;
  if (argc < 2) return 2;
  char root[1024]; snprintf(root,sizeof(root),"%s/custody.XXXXXX",argv[1]); if (!mkdtemp(root)) return 2;
  spaces_discovery_custody_t c; spaces_discovery_custody_init(&c); c.root_fd=open(root,O_RDONLY|O_DIRECTORY|O_CLOEXEC); strcpy(c.root_path,root);
  mkdirat(c.root_fd,".codex",0700); mkdirat(c.root_fd,"schemas",0700); c.codex_fd=openat(c.root_fd,".codex",O_RDONLY|O_DIRECTORY|O_CLOEXEC); c.schemas_fd=openat(c.root_fd,"schemas",O_RDONLY|O_DIRECTORY|O_CLOEXEC);
  if (fstat(c.root_fd,&c.root_stat)||fstat(c.codex_fd,&c.codex_stat)||fstat(c.schemas_fd,&c.schemas_stat)) return 3;
  char root_marker[1024]; struct stat root_marker_stat; if (argc > 2 && strcmp(argv[2], "root-replacement") == 0) { snprintf(root_marker,sizeof(root_marker),"%s/root-marker",root); int rmf=open(root_marker,O_CREAT|O_WRONLY,0600); if(rmf<0)return 15; write(rmf,"root",4); fstat(rmf,&root_marker_stat); close(rmf); }
  int smf=openat(c.schemas_fd,"schemas-marker",O_CREAT|O_WRONLY,0644); if(smf<0)return 16; write(smf,"schemas",7); struct stat schemas_marker_stat; fstat(smf,&schemas_marker_stat); close(smf);
  for (int i=0;i<4;i++) { int f=openat(c.schemas_fd,spaces_discovery_schema_names[i],O_CREAT|O_RDWR,0600); close(f); }
  mkdirat(c.schemas_fd,"v1",0755); mkdirat(c.schemas_fd,"v2",0755);
  for (int i=0;i<300;i++) { char n[64]; snprintf(n,sizeof(n),"v%d/schema-%03d.json",i%2+1,i); int f=openat(c.schemas_fd,n,O_CREAT|O_WRONLY,0644); if(f<0)return 4; write(f,"{}",2); close(f); }
  char adversary[1024]; char outside[1024]; snprintf(outside,sizeof(outside),"%s/outside-sentinel",argv[1]); mkdir(outside,0700); char marker[1024]; snprintf(marker,sizeof(marker),"%s/marker",outside); int mf=open(marker,O_CREAT|O_WRONLY|O_TRUNC,0600); if(mf<0)return 13; write(mf,"keep",4); close(mf);
  if (argc > 2 && strcmp(argv[2], "partial-root") == 0) { close(c.codex_fd); c.codex_fd = -1; unlinkat(c.schemas_fd,"schemas-marker",0); for(int i=0;i<4;i++) unlinkat(c.schemas_fd,spaces_discovery_schema_names[i],0); for(int i=0;i<300;i++){char n[64];snprintf(n,sizeof(n),"v%d/schema-%03d.json",i%2+1,i);unlinkat(c.schemas_fd,n,0);} unlinkat(c.schemas_fd,"v1",AT_REMOVEDIR); unlinkat(c.schemas_fd,"v2",AT_REMOVEDIR); close(c.schemas_fd); c.schemas_fd = -1; unlinkat(c.root_fd, ".codex", AT_REMOVEDIR); unlinkat(c.root_fd, "schemas", AT_REMOVEDIR); }
  if (argc > 2 && strcmp(argv[2], "partial-codex") == 0) { unlinkat(c.schemas_fd,"schemas-marker",0); for(int i=0;i<4;i++) unlinkat(c.schemas_fd,spaces_discovery_schema_names[i],0); for(int i=0;i<300;i++){char n[64];snprintf(n,sizeof(n),"v%d/schema-%03d.json",i%2+1,i);unlinkat(c.schemas_fd,n,0);} unlinkat(c.schemas_fd,"v1",AT_REMOVEDIR); unlinkat(c.schemas_fd,"v2",AT_REMOVEDIR); close(c.schemas_fd); c.schemas_fd = -1; unlinkat(c.root_fd, "schemas", AT_REMOVEDIR); }
  if (argc > 2 && strcmp(argv[2], "missing-fd") == 0) { close(c.schemas_fd); c.schemas_fd = -1; }
  if (argc > 2 && strcmp(argv[2], "depth") == 0) { int d=c.schemas_fd; for (int i=0;i<17;i++) { char n[32]; snprintf(n,sizeof(n),"d%d",i); mkdirat(d,n,0755); int next=openat(d,n,O_RDONLY|O_DIRECTORY|O_CLOEXEC); if(i>0)close(d); d=next; } int f=openat(d,"leaf",O_CREAT|O_WRONLY,0644); write(f,"{}",2); close(f); close(d); }
  if (argc > 2 && strcmp(argv[2], "entries") == 0) { for (int i=300;i<4097;i++) { char n[64]; snprintf(n,sizeof(n),"extra-%04d",i); int f=openat(c.schemas_fd,n,O_CREAT|O_WRONLY,0644); if(f<0)return 8; close(f); } }
  if (argc > 2 && strcmp(argv[2], "root-replacement") == 0) { char moved[1024]; snprintf(moved,sizeof(moved),"%s-moved",root); if(rename(root,moved)!=0 || mkdir(root,0700)!=0)return 9; }
  if (argc > 2 && strcmp(argv[2], "schemas-replacement") == 0) { char moved[1024]; snprintf(moved,sizeof(moved),"%s-away",root); if(renameat(c.root_fd,"schemas",c.root_fd,"schemas-away")!=0 || mkdirat(c.root_fd,"schemas",0700)!=0)return 10; }
  if (argc > 2 && strcmp(argv[2], "codex-replacement") == 0) { int k=openat(c.codex_fd,"keep",O_CREAT|O_WRONLY,0600); if(k<0)return 17; write(k,"keep",4); close(k); if(renameat(c.root_fd,".codex",c.root_fd,".codex-away")!=0 || mkdirat(c.root_fd,".codex",0700)!=0)return 18; }
  if (argc > 2 && strcmp(argv[2], "symlink") == 0) { snprintf(adversary,sizeof(adversary),"%s/schemas/outside",root); symlink(outside, adversary); }
  if (argc > 2 && strcmp(argv[2], "fifo") == 0) { snprintf(adversary,sizeof(adversary),"%s/schemas/fifo",root); mkfifo(adversary, 0600); }
  if (argc > 2 && strcmp(argv[2], "unsafe") == 0) { snprintf(adversary,sizeof(adversary),"%s/schemas/v1/schema-000.json",root); chmod(adversary, 0664); }
  if (argc > 2 && strcmp(argv[2], "hardlink") == 0) {
    snprintf(adversary,sizeof(adversary),"%s/schemas/v1/schema-000.json",root);
    char linked[1024]; snprintf(linked,sizeof(linked),"%s/schemas/v1/hardlink",root); if (link(adversary, linked) != 0) return 7;
  }
  bool ok=spaces_discovery_custody_clear(&c);
  if (argc > 2 && (strcmp(argv[2], "partial-root") == 0 || strcmp(argv[2], "partial-codex") == 0)) return ok && access(root,F_OK)!=0 ? 0 : 11;
  int check=open(marker,O_RDONLY); char kept[5]={0}; if(check<0 || read(check,kept,4)!=4 || memcmp(kept,"keep",4)!=0)return 14; close(check);
  if (argc > 2 && strcmp(argv[2], "root-replacement") == 0) { char moved[1024]; snprintf(moved,sizeof(moved),"%s-moved/root-marker",root); struct stat now; int f=open(moved,O_RDONLY); char b[5]={0}; if(f<0||fstat(f,&now)!=0||now.st_ino!=root_marker_stat.st_ino||read(f,b,4)!=4||memcmp(b,"root",4)!=0)return 19; close(f); }
  if (argc > 2 && strcmp(argv[2], "schemas-replacement") == 0) { char p[1024]; snprintf(p,sizeof(p),"%s/schemas-away/schemas-marker",root); struct stat now; int f=open(p,O_RDONLY); char b[8]={0}; if(f<0||fstat(f,&now)!=0||now.st_ino!=schemas_marker_stat.st_ino||read(f,b,7)!=7||memcmp(b,"schemas",7)!=0)return 20; close(f); }
  if (argc > 2 && strcmp(argv[2], "codex-replacement") == 0) { char p[1024]; snprintf(p,sizeof(p),"%s/.codex-away/keep",root); struct stat now; int f=open(p,O_RDONLY); char b[5]={0}; if(f<0||fstat(f,&now)!=0||read(f,b,4)!=4||memcmp(b,"keep",4)!=0)return 21; close(f); }
  if (argc > 2 && (strcmp(argv[2], "missing-fd") == 0 || strcmp(argv[2], "root-replacement") == 0 || strcmp(argv[2], "schemas-replacement") == 0 || strcmp(argv[2], "codex-replacement") == 0 || strcmp(argv[2], "depth") == 0 || strcmp(argv[2], "entries") == 0)) return !ok && access(root,F_OK)==0 ? 5 : 12;
  if(!ok) return 5; return access(root,F_OK)==0?6:0;
}
`);
  execFileSync("clang", ["-I", join(process.cwd(), "worker/native"), source, "-o", executable]);
  execFileSync(executable, [root]);
  expectHarnessFailure(executable, 5, root, "symlink");
  expectHarnessFailure(executable, 5, root, "fifo");
  expectHarnessFailure(executable, 5, root, "unsafe");
  expectHarnessFailure(executable, 5, root, "hardlink");
  expectHarnessSuccess(executable, root, "partial-root");
  expectHarnessSuccess(executable, root, "partial-codex");
  expectHarnessFailure(executable, 5, root, "missing-fd");
  expectHarnessFailure(executable, 5, root, "depth");
  expectHarnessFailure(executable, 5, root, "entries");
  expectHarnessFailure(executable, 5, root, "root-replacement");
  expectHarnessFailure(executable, 5, root, "schemas-replacement");
  expectHarnessFailure(executable, 5, root, "codex-replacement");
  const closeExecutable = join(root, "harness-close");
  execFileSync("clang", ["-DSPACES_WORKER_TEST_FAIL_CLOSE", "-I", join(process.cwd(), "worker/native"), source, "-o", closeExecutable]);
  expectHarnessFailure(closeExecutable, 5, root, "close-failure");
});
