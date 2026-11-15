/*
 * peer-exe: approach (a), spawn per request. Node passes the accepted socket in spawn's stdio array, so it is fd 3
 * here; print one JSON line with the peer's audit token and its verified chain up to launchd, then exit.
 *
 *   peer-exe [--fd N] [--no-args] [--envnames] [--marker SPEC]...     peer of the socket at fd N (default 3)
 *   peer-exe --pid PID [--pidversion V] [...]                         chain of a pid (no socket)
 */
#include "peercore.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    int fd = 3;
    pid_t pid = -1;
    int pidversion = -1;
    const char *specs[32];
    int nspecs = 0;
    pc_chain_opts o = {0};
    o.with_args = 1;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--fd") == 0 && i + 1 < argc) fd = atoi(argv[++i]);
        else if (strcmp(argv[i], "--pid") == 0 && i + 1 < argc) pid = atoi(argv[++i]);
        else if (strcmp(argv[i], "--pidversion") == 0 && i + 1 < argc) pidversion = atoi(argv[++i]);
        else if (strcmp(argv[i], "--no-args") == 0) o.with_args = 0;
        else if (strcmp(argv[i], "--envnames") == 0) o.debug_envnames = 1;
        else if (strcmp(argv[i], "--marker") == 0 && i + 1 < argc && nspecs < 32) specs[nspecs++] = argv[++i];
        else {
            fprintf(stderr, "usage: peer-exe [--fd N | --pid PID [--pidversion V]] [--no-args] [--envnames] [--marker SPEC]...\n");
            return 2;
        }
    }
    pc_markers m = {specs, nspecs};
    o.markers = &m;
    pc_buf b;
    pc_buf_init(&b);
    if (pid > 0) {
        uint64_t t0 = pc_now_us();
        pc_put(&b, "{\"type\":\"chain\",");
        pc_chain_json(&b, pid, pidversion, &o);
        pc_putf(&b, ",\"us\":%llu}", (unsigned long long)(pc_now_us() - t0));
    } else {
        pc_peer_json(&b, fd, &o);
        close(fd);
    }
    if (b.oom) {
        puts("{\"type\":\"error\",\"code\":\"oom\"}");
        return 1;
    }
    pc_put(&b, "\n");
    fwrite(b.buf, 1, b.len, stdout);
    fflush(stdout);
    pc_buf_free(&b);
    return 0;
}
