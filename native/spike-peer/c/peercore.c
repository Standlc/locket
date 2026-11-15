/* peercore: see peercore.h. */
#include "peercore.h"

#include <bsm/libbsm.h>
#include <errno.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#include <sys/ucred.h>
#include <sys/un.h>
#include <time.h>

/*
 * Private libproc flavors (xnu bsd/sys/proc_info_private.h). Stable since 10.7 for 17/18; the two int32 fields
 * after p_puniqueid were reserved before xnu-8792 (macOS 13). Every call checks the size the kernel copied.
 */
#define PC_PROC_PIDUNIQIDENTIFIERINFO 17
#define PC_PROC_PIDT_BSDINFOWITHUNIQID 18

struct pc_uniqidentifierinfo {
    uint8_t p_uuid[16];
    uint64_t p_uniqueid;
    uint64_t p_puniqueid;
    int32_t p_idversion;
    int32_t p_orig_ppidversion;
    uint64_t p_reserve3;
    uint64_t p_reserve4;
};

struct pc_bsdinfowithuniqid {
    struct proc_bsdinfo pbsd;
    struct pc_uniqidentifierinfo p_uniqidentifier;
};

/* ------------------------------------------------------------------------------------------------ buffer */

void pc_buf_init(pc_buf *b) {
    b->buf = NULL;
    b->len = b->cap = 0;
    b->oom = 0;
}

void pc_buf_free(pc_buf *b) {
    free(b->buf);
    pc_buf_init(b);
}

static int reserve(pc_buf *b, size_t extra) {
    if (b->oom) return 0;
    if (b->len + extra + 1 <= b->cap) return 1;
    size_t cap = b->cap ? b->cap : 1024;
    while (cap < b->len + extra + 1) cap *= 2;
    char *n = realloc(b->buf, cap);
    if (!n) {
        b->oom = 1;
        return 0;
    }
    b->buf = n;
    b->cap = cap;
    return 1;
}

static void put_n(pc_buf *b, const char *s, size_t n) {
    if (!reserve(b, n)) return;
    memcpy(b->buf + b->len, s, n);
    b->len += n;
    b->buf[b->len] = 0;
}

void pc_put(pc_buf *b, const char *s) { put_n(b, s, strlen(s)); }

void pc_putf(pc_buf *b, const char *fmt, ...) {
    char tmp[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof tmp, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if ((size_t)n < sizeof tmp) {
        put_n(b, tmp, (size_t)n);
        return;
    }
    if (!reserve(b, (size_t)n)) return;
    va_start(ap, fmt);
    vsnprintf(b->buf + b->len, (size_t)n + 1, fmt, ap);
    va_end(ap);
    b->len += (size_t)n;
}

/* Length of a valid UTF-8 sequence at s (1..4), or 0. */
static size_t utf8_len(const unsigned char *s, size_t avail) {
    unsigned char c = s[0];
    size_t n;
    if (c < 0x80) return 1;
    if (c >= 0xC2 && c <= 0xDF) n = 2;
    else if (c >= 0xE0 && c <= 0xEF) n = 3;
    else if (c >= 0xF0 && c <= 0xF4) n = 4;
    else return 0;
    if (n > avail) return 0;
    for (size_t i = 1; i < n; i++)
        if ((s[i] & 0xC0) != 0x80) return 0;
    return n;
}

void pc_put_jstr(pc_buf *b, const char *s, size_t max) {
    put_n(b, "\"", 1);
    size_t len = strnlen(s, max);
    const unsigned char *p = (const unsigned char *)s;
    size_t i = 0;
    while (i < len) {
        unsigned char c = p[i];
        if (c == '"' || c == '\\') {
            char e[2] = {'\\', (char)c};
            put_n(b, e, 2);
            i++;
        } else if (c < 0x20 || c == 0x7f) {
            pc_putf(b, "\\u%04x", c);
            i++;
        } else {
            size_t n = utf8_len(p + i, len - i);
            if (n == 0) {
                put_n(b, "?", 1);
                i++;
            } else {
                put_n(b, (const char *)p + i, n);
                i += n;
            }
        }
    }
    put_n(b, "\"", 1);
}

/* ------------------------------------------------------------------------------------------------ peer */

int pc_peer_token(int fd, pc_token *t) {
    audit_token_t tok;
    socklen_t len = sizeof tok;
    memset(t, 0, sizeof *t);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &tok, &len) != 0) return errno;
    if (len != sizeof tok) return EINVAL;
    t->pid = audit_token_to_pid(tok);
    t->pidversion = audit_token_to_pidversion(tok);
    t->euid = audit_token_to_euid(tok);
    t->ruid = audit_token_to_ruid(tok);
    t->auid = audit_token_to_auid(tok);
    t->egid = audit_token_to_egid(tok);
    t->rgid = audit_token_to_rgid(tok);
    t->asid = audit_token_to_asid(tok);
    return 0;
}

int pc_peer_pid(int fd, int opt, pid_t *pid) {
    socklen_t len = sizeof *pid;
    *pid = -1;
    if (getsockopt(fd, SOL_LOCAL, opt, pid, &len) != 0) return errno;
    return 0;
}

int pc_peer_cred(int fd, uid_t *uid, gid_t *gid) {
    struct xucred xu;
    socklen_t len = sizeof xu;
    *uid = (uid_t)-1;
    *gid = (gid_t)-1;
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &xu, &len) != 0) return errno;
    if (xu.cr_version != XUCRED_VERSION) return EINVAL;
    *uid = xu.cr_uid;
    *gid = xu.cr_ngroups > 0 ? xu.cr_groups[0] : (gid_t)-1;
    return 0;
}

void pc_token_json(pc_buf *b, const pc_token *t) {
    pc_putf(b, "{\"pid\":%d,\"pidversion\":%d,\"euid\":%u,\"egid\":%u,\"ruid\":%u,\"rgid\":%u,\"auid\":%u,\"asid\":%d}",
            t->pid, t->pidversion, t->euid, t->egid, t->ruid, t->rgid, t->auid, t->asid);
}

/* ------------------------------------------------------------------------------------------------ process */

static void copy_cstr(char *dst, size_t cap, const char *src, size_t srcmax) {
    size_t n = strnlen(src, srcmax);
    if (n >= cap) n = cap - 1;
    memcpy(dst, src, n);
    dst[n] = 0;
}

/* Flavor 17 alone works for every uid (18 and PROC_PIDTBSDINFO are same-uid only: EPERM for root's processes). */
static int uniq_info(pid_t pid, struct pc_uniqidentifierinfo *u) {
    int n = proc_pidinfo(pid, PC_PROC_PIDUNIQIDENTIFIERINFO, 0, u, sizeof *u);
    if (n <= 0) return errno ? errno : ESRCH;
    if ((size_t)n != sizeof *u) return EINVAL;
    return 0;
}

/* Another uid's process (login, sudo, launchd): uniqid + short info + kinfo start time, bracketed by two uniqid reads. */
static int proc_info_other_uid(pid_t pid, pc_info *out) {
    struct pc_uniqidentifierinfo u1, u2;
    struct proc_bsdshortinfo si;
    struct kinfo_proc kp;
    int e = uniq_info(pid, &u1);
    if (e) return e;
    int n = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &si, sizeof si);
    if (n <= 0) return errno ? errno : ESRCH;
    if ((size_t)n != sizeof si) return EINVAL;
    size_t sz = sizeof kp;
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
    if (sysctl(mib, 4, &kp, &sz, NULL, 0) != 0) return errno;
    if (sz != sizeof kp || kp.kp_proc.p_pid != pid) return ESRCH;
    e = uniq_info(pid, &u2);
    if (e) return e;
    if (u1.p_uniqueid != u2.p_uniqueid) return ESRCH; /* the pid changed hands between the reads */
    out->pid = pid;
    out->ppid = (pid_t)si.pbsi_ppid;
    out->uid = si.pbsi_uid;
    out->ruid = si.pbsi_ruid;
    out->status = si.pbsi_status;
    out->pidversion = u1.p_idversion;
    out->orig_ppidversion = u1.p_orig_ppidversion;
    out->uniqueid = u1.p_uniqueid;
    out->puniqueid = u1.p_puniqueid;
    out->start_us = (uint64_t)kp.kp_proc.p_starttime.tv_sec * 1000000ull + (uint64_t)kp.kp_proc.p_starttime.tv_usec;
    copy_cstr(out->comm, sizeof out->comm, si.pbsi_comm, sizeof si.pbsi_comm);
    copy_cstr(out->name, sizeof out->name, si.pbsi_comm, sizeof si.pbsi_comm);
    out->other_uid = 1;
    return 0;
}

int pc_proc_info(pid_t pid, pc_info *out) {
    struct pc_bsdinfowithuniqid bi;
    memset(out, 0, sizeof *out);
    errno = 0;
    int n = proc_pidinfo(pid, PC_PROC_PIDT_BSDINFOWITHUNIQID, 0, &bi, sizeof bi);
    if (n <= 0) {
        int e = errno ? errno : ESRCH;
        if (e == EPERM) return proc_info_other_uid(pid, out);
        return e;
    }
    if ((size_t)n != sizeof bi) return EINVAL; /* layout changed: fail closed */
    out->pid = (pid_t)bi.pbsd.pbi_pid;
    out->ppid = (pid_t)bi.pbsd.pbi_ppid;
    out->uid = bi.pbsd.pbi_uid;
    out->ruid = bi.pbsd.pbi_ruid;
    out->status = bi.pbsd.pbi_status;
    out->pidversion = bi.p_uniqidentifier.p_idversion;
    out->orig_ppidversion = bi.p_uniqidentifier.p_orig_ppidversion;
    out->uniqueid = bi.p_uniqidentifier.p_uniqueid;
    out->puniqueid = bi.p_uniqidentifier.p_puniqueid;
    out->start_us = bi.pbsd.pbi_start_tvsec * 1000000ull + bi.pbsd.pbi_start_tvusec;
    copy_cstr(out->comm, sizeof out->comm, bi.pbsd.pbi_comm, sizeof bi.pbsd.pbi_comm);
    copy_cstr(out->name, sizeof out->name, bi.pbsd.pbi_name, sizeof bi.pbsd.pbi_name);
    if (out->pid != pid) return ESRCH;
    return 0;
}

int pc_proc_info_public(pid_t pid, pc_info *out) {
    struct proc_bsdinfo bi;
    memset(out, 0, sizeof *out);
    int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bi, sizeof bi);
    if (n <= 0) return errno ? errno : ESRCH;
    if ((size_t)n != sizeof bi) return EINVAL;
    out->pid = (pid_t)bi.pbi_pid;
    out->ppid = (pid_t)bi.pbi_ppid;
    out->uid = bi.pbi_uid;
    out->ruid = bi.pbi_ruid;
    out->status = bi.pbi_status;
    out->start_us = bi.pbi_start_tvsec * 1000000ull + bi.pbi_start_tvusec;
    copy_cstr(out->comm, sizeof out->comm, bi.pbi_comm, sizeof bi.pbi_comm);
    copy_cstr(out->name, sizeof out->name, bi.pbi_name, sizeof bi.pbi_name);
    return 0;
}

int pc_proc_path(pid_t pid, char *out, size_t cap) {
    char tmp[PROC_PIDPATHINFO_MAXSIZE];
    out[0] = 0;
    int n = proc_pidpath(pid, tmp, sizeof tmp);
    if (n <= 0) return errno ? errno : ESRCH;
    copy_cstr(out, cap, tmp, sizeof tmp);
    return 0;
}

/* ------------------------------------------------------------------------------------------------ args */

static const char *const AGENT_PREFIXES[] = {
    "CLAUDE", "CODEX", "CURSOR", "GEMINI", "AIDER", "OPENCODE", "AI_AGENT", "AGENT", "TERM_PROGRAM", NULL,
};

static int is_interpreter(const char *comm) {
    static const char *const names[] = {"node", "bun", "deno", "ruby", "perl", "Python", NULL};
    for (int i = 0; names[i]; i++)
        if (strcmp(comm, names[i]) == 0) return 1;
    return strncmp(comm, "python", 6) == 0;
}

static size_t g_argmax = 0;

int pc_proc_args(pid_t pid, const pc_markers *m, pc_args *out, pc_buf *envnames) {
    memset(out, 0, sizeof *out);
    if (g_argmax == 0) {
        int mib[2] = {CTL_KERN, KERN_ARGMAX};
        int argmax = 0;
        size_t sz = sizeof argmax;
        if (sysctl(mib, 2, &argmax, &sz, NULL, 0) != 0 || argmax <= 0) argmax = 1024 * 1024;
        g_argmax = (size_t)argmax;
    }
    int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
    /* Size query first (the args area is fixed at exec); argmax if the size grew or the query failed. */
    size_t want = 0;
    if (sysctl(mib, 3, NULL, &want, NULL, 0) != 0 || want == 0 || want > g_argmax) want = g_argmax;
    char *buf = malloc(want);
    if (!buf) return out->err = ENOMEM;
    size_t size = want;
    int r = sysctl(mib, 3, buf, &size, NULL, 0);
    if (r != 0 && errno == ENOMEM && want < g_argmax) {
        char *bigger = realloc(buf, g_argmax);
        if (!bigger) {
            free(buf);
            return out->err = ENOMEM;
        }
        buf = bigger;
        want = size = g_argmax;
        r = sysctl(mib, 3, buf, &size, NULL, 0);
    }
    if (r != 0) {
        out->err = errno;
        free(buf);
        if (envnames) pc_put(envnames, "[]");
        return out->err;
    }
    char *end = buf + size;
    if (size < sizeof(int)) {
        free(buf);
        return out->err = EINVAL;
    }
    memcpy(&out->argc, buf, sizeof(int));
    char *p = buf + sizeof(int);
    /* exec path */
    char *q = memchr(p, 0, (size_t)(end - p));
    if (!q) {
        free(buf);
        return out->err = EINVAL;
    }
    copy_cstr(out->exec_path, sizeof out->exec_path, p, (size_t)(q - p));
    p = q;
    while (p < end && *p == 0) p++; /* padding */
    /* argv */
    for (int i = 0; i < out->argc && p < end; i++) {
        q = memchr(p, 0, (size_t)(end - p));
        if (!q) q = end;
        if (i == 0) copy_cstr(out->argv0, sizeof out->argv0, p, (size_t)(q - p));
        if (i == 1) copy_cstr(out->argv1, sizeof out->argv1, p, (size_t)(q - p));
        p = q + 1;
    }
    /* environment: until the first empty string */
    int first_name = 1;
    if (envnames) pc_put(envnames, "[");
    while (p < end && *p != 0) {
        q = memchr(p, 0, (size_t)(end - p));
        if (!q) q = end;
        size_t len = (size_t)(q - p);
        out->env_count++;
        const char *eq = memchr(p, '=', len);
        size_t nlen = eq ? (size_t)(eq - p) : len;
        if (m) {
            for (int i = 0; i < m->n && i < 32; i++) {
                const char *spec = m->specs[i];
                size_t slen = strlen(spec);
                const char *seq = memchr(spec, '=', slen);
                if (seq) {
                    if (slen == len && memcmp(spec, p, len) == 0) out->matched |= 1u << i;
                } else if (slen == nlen && memcmp(spec, p, nlen) == 0) {
                    out->matched |= 1u << i;
                }
            }
        }
        if (envnames) {
            for (int i = 0; AGENT_PREFIXES[i]; i++) {
                size_t pl = strlen(AGENT_PREFIXES[i]);
                if (nlen >= pl && memcmp(p, AGENT_PREFIXES[i], pl) == 0) {
                    char name[128];
                    copy_cstr(name, sizeof name, p, nlen);
                    if (!first_name) pc_put(envnames, ",");
                    pc_put_jstr(envnames, name, sizeof name);
                    first_name = 0;
                    break;
                }
            }
        }
        p = q + 1;
    }
    if (envnames) pc_put(envnames, "]");
    /* scrub: the buffer held another process's environment */
    memset(buf, 0, size);
    free(buf);
    return 0;
}

/* ------------------------------------------------------------------------------------------------ chain */

static void entry_json(pc_buf *b, const pc_info *in, const char *link, const pc_chain_opts *o) {
    char path[1024];
    int perr = pc_proc_path(in->pid, path, sizeof path);
    pc_putf(b, "{\"pid\":%d,\"ppid\":%d,\"pidversion\":%d,\"uniqueid\":%llu,\"puniqueid\":%llu,\"start\":%llu,\"uid\":%u,",
            in->pid, in->ppid, in->pidversion, (unsigned long long)in->uniqueid, (unsigned long long)in->puniqueid,
            (unsigned long long)in->start_us, in->uid);
    pc_put(b, "\"name\":");
    pc_put_jstr(b, in->name[0] ? in->name : in->comm, sizeof in->name);
    pc_put(b, ",\"comm\":");
    pc_put_jstr(b, in->comm, sizeof in->comm);
    pc_put(b, ",\"path\":");
    if (perr) pc_put(b, "null");
    else pc_put_jstr(b, path, sizeof path);
    if (o && o->with_args) {
        pc_args a;
        pc_buf names;
        pc_buf_init(&names);
        pc_proc_args(in->pid, o->markers, &a, o->debug_envnames ? &names : NULL);
        if (a.err) {
            pc_putf(b, ",\"args_errno\":%d", a.err);
        } else {
            pc_put(b, ",\"argv0\":");
            pc_put_jstr(b, a.argv0, sizeof a.argv0);
            if (a.argc > 1 && is_interpreter(in->comm)) {
                pc_put(b, ",\"script\":");
                pc_put_jstr(b, a.argv1, sizeof a.argv1);
            }
            pc_putf(b, ",\"env_count\":%d", a.env_count);
        }
        pc_put(b, ",\"markers\":[");
        int first = 1;
        if (o->markers) {
            for (int i = 0; i < o->markers->n && i < 32; i++) {
                if (a.matched & (1u << i)) {
                    if (!first) pc_put(b, ",");
                    pc_put_jstr(b, o->markers->specs[i], 256);
                    first = 0;
                }
            }
        }
        pc_put(b, "]");
        if (o->debug_envnames) {
            pc_put(b, ",\"envnames\":");
            pc_put(b, names.len ? names.buf : "[]");
        }
        pc_buf_free(&names);
    }
    pc_put(b, ",\"link\":");
    pc_put_jstr(b, link, 32);
    pc_put(b, "}");
}

int pc_chain_json(pc_buf *b, pid_t pid, int expect_pidversion, const pc_chain_opts *o) {
    int max_depth = (o && o->max_depth > 0) ? o->max_depth : 64;
    const char *reason = NULL;
    int complete = 0;
    pc_info cur, child;
    int have_child = 0;
    pid_t next = pid;
    pid_t err_pid = 0;
    int err_no = 0;
    pc_put(b, "\"chain\":[");
    for (int depth = 0; depth < max_depth; depth++) {
        int e = pc_proc_info(next, &cur);
        if (e) {
            reason = depth == 0 ? "peer_gone" : "link_broken";
            err_pid = next;
            err_no = e;
            break;
        }
        const char *link = "peer";
        if (depth == 0) {
            if (expect_pidversion >= 0 && cur.pidversion != expect_pidversion) {
                reason = "pid_reused";
                break;
            }
        } else {
            if (cur.uniqueid == child.puniqueid) link = "parent";
            else if (child.ppid == 1 && cur.pid == 1) link = "adopted"; /* its real parent exited (tmux, screen, nohup) */
            else {
                reason = "link_broken"; /* the parent pid now names another process */
                break;
            }
        }
        if (depth > 0) pc_put(b, ",");
        entry_json(b, &cur, link, o);
        if (cur.pid == 1 || cur.ppid == 0) {
            complete = 1;
            break;
        }
        child = cur;
        have_child = 1;
        next = cur.ppid;
    }
    (void)have_child;
    if (!complete && !reason) reason = "too_deep";
    /* The first process must still be the same one now (it could have exited during the walk). */
    if (complete && expect_pidversion >= 0) {
        pc_info again;
        if (pc_proc_info(pid, &again) != 0) {
            complete = 0;
            reason = "peer_gone";
        } else if (again.pidversion != expect_pidversion) {
            complete = 0;
            reason = "pid_reused";
        }
    }
    pc_put(b, "],\"complete\":");
    pc_put(b, complete ? "true" : "false");
    pc_put(b, ",\"reason\":");
    if (reason) pc_put_jstr(b, reason, 32);
    else pc_put(b, "null");
    if (err_no) pc_putf(b, ",\"error\":{\"pid\":%d,\"errno\":%d}", err_pid, err_no);
    return complete;
}

int pc_peer_json(pc_buf *b, int fd, const pc_chain_opts *o) {
    uint64_t t0 = pc_now_us();
    pc_token t;
    pid_t lp = -1, lep = -1;
    uid_t cu;
    gid_t cg;
    int e = pc_peer_token(fd, &t);
    pc_peer_pid(fd, LOCAL_PEERPID, &lp);
    pc_peer_pid(fd, LOCAL_PEEREPID, &lep);
    pc_peer_cred(fd, &cu, &cg);
    if (e) {
        pc_putf(b, "{\"type\":\"error\",\"code\":\"peer_token\",\"errno\":%d,\"message\":", e);
        pc_put_jstr(b, strerror(e), 128);
        pc_putf(b, ",\"alt\":{\"peerpid\":%d,\"peerepid\":%d,\"cred_uid\":%d}}", lp, lep, (int)cu);
        return 0;
    }
    pc_put(b, "{\"type\":\"peer\",\"peer\":");
    pc_token_json(b, &t);
    pc_putf(b, ",\"alt\":{\"peerpid\":%d,\"peerepid\":%d,\"cred_uid\":%d},", lp, lep, (int)cu);
    int ok = pc_chain_json(b, t.pid, t.pidversion, o);
    pc_putf(b, ",\"us\":%llu}", (unsigned long long)(pc_now_us() - t0));
    return ok;
}

uint64_t pc_now_us(void) {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000;
}
