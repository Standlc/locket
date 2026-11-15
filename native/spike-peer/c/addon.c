/*
 * peer.node: approach (c), an N-API addon calling peercore in-process (Node-API version 8, ABI-stable across Node
 * releases, so one binary per arch).
 *
 *   token(fd)                    → JSON string: the audit token only (the accept-time capture)
 *   peer(fd, markers)            → JSON string: token + chain (same shape as peer-exe)
 *   chain(pid, pidversion, markers) → JSON string
 *   info(pid)                    → JSON string: one process (pidversion, uniqueid, start, status)
 *
 * `fd` is socket._handle.fd (undocumented but long-stable for Pipe handles on Unix).
 */
#define NAPI_VERSION 8
#include <node_api.h>

#include "peercore.h"

#include <stdlib.h>
#include <string.h>

#define CHECK(call)                                                                                                   \
    do {                                                                                                              \
        if ((call) != napi_ok) {                                                                                      \
            napi_throw_error(env, NULL, #call " failed");                                                             \
            return NULL;                                                                                              \
        }                                                                                                             \
    } while (0)

static napi_value make_string(napi_env env, pc_buf *b) {
    napi_value out;
    if (b->oom || napi_create_string_utf8(env, b->buf ? b->buf : "", b->len, &out) != napi_ok) {
        pc_buf_free(b);
        napi_throw_error(env, NULL, "out of memory");
        return NULL;
    }
    pc_buf_free(b);
    return out;
}

/* markers: an array of strings (at most 32, each at most 255 bytes). Strings are malloc'ed into specs. */
static int read_markers(napi_env env, napi_value v, char **specs, int *n) {
    *n = 0;
    bool is_array = false;
    if (napi_is_array(env, v, &is_array) != napi_ok || !is_array) return 1;
    uint32_t len = 0;
    napi_get_array_length(env, v, &len);
    for (uint32_t i = 0; i < len && *n < 32; i++) {
        napi_value e;
        char tmp[256];
        size_t got = 0;
        if (napi_get_element(env, v, i, &e) != napi_ok) continue;
        if (napi_get_value_string_utf8(env, e, tmp, sizeof tmp, &got) != napi_ok || got == 0) continue;
        specs[*n] = strdup(tmp);
        if (specs[*n]) (*n)++;
    }
    return 1;
}

static void free_markers(char **specs, int n) {
    for (int i = 0; i < n; i++) free(specs[i]);
}

static napi_value js_token(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    int32_t fd = -1;
    CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
    if (argc < 1 || napi_get_value_int32(env, argv[0], &fd) != napi_ok) {
        napi_throw_type_error(env, NULL, "token(fd)");
        return NULL;
    }
    pc_buf b;
    pc_buf_init(&b);
    pc_token t;
    int e = pc_peer_token(fd, &t);
    if (e) pc_putf(&b, "{\"type\":\"error\",\"code\":\"peer_token\",\"errno\":%d}", e);
    else {
        pc_put(&b, "{\"type\":\"token\",\"peer\":");
        pc_token_json(&b, &t);
        pc_put(&b, "}");
    }
    return make_string(env, &b);
}

static napi_value js_peer(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    int32_t fd = -1;
    CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
    if (argc < 1 || napi_get_value_int32(env, argv[0], &fd) != napi_ok) {
        napi_throw_type_error(env, NULL, "peer(fd, markers)");
        return NULL;
    }
    char *specs[32];
    int n = 0;
    if (argc >= 2) read_markers(env, argv[1], specs, &n);
    pc_markers m = {(const char *const *)specs, n};
    pc_chain_opts o = {0};
    o.with_args = 1;
    o.markers = &m;
    pc_buf b;
    pc_buf_init(&b);
    pc_peer_json(&b, fd, &o);
    free_markers(specs, n);
    return make_string(env, &b);
}

static napi_value js_chain(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    int32_t pid = -1, pv = -1;
    CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
    if (argc < 2 || napi_get_value_int32(env, argv[0], &pid) != napi_ok || napi_get_value_int32(env, argv[1], &pv) != napi_ok) {
        napi_throw_type_error(env, NULL, "chain(pid, pidversion, markers)");
        return NULL;
    }
    char *specs[32];
    int n = 0;
    if (argc >= 3) read_markers(env, argv[2], specs, &n);
    pc_markers m = {(const char *const *)specs, n};
    pc_chain_opts o = {0};
    o.with_args = 1;
    o.markers = &m;
    pc_buf b;
    pc_buf_init(&b);
    pc_put(&b, "{\"type\":\"chain\",");
    pc_chain_json(&b, pid, pv, &o);
    pc_put(&b, "}");
    free_markers(specs, n);
    return make_string(env, &b);
}

/* info(pid) → JSON string of one process (the cheap lazy "is the session root still the same process?" check). */
static napi_value js_info(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    int32_t pid = -1;
    CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
    if (argc < 1 || napi_get_value_int32(env, argv[0], &pid) != napi_ok) {
        napi_throw_type_error(env, NULL, "info(pid)");
        return NULL;
    }
    pc_info in;
    pc_buf b;
    pc_buf_init(&b);
    int e = pc_proc_info(pid, &in);
    if (e) pc_putf(&b, "{\"type\":\"error\",\"errno\":%d}", e);
    else
        pc_putf(&b, "{\"type\":\"info\",\"pid\":%d,\"ppid\":%d,\"pidversion\":%d,\"uniqueid\":%llu,\"start\":%llu,\"status\":%u}",
                in.pid, in.ppid, in.pidversion, (unsigned long long)in.uniqueid, (unsigned long long)in.start_us, in.status);
    return make_string(env, &b);
}

NAPI_MODULE_INIT(/* napi_env env, napi_value exports */) {
    napi_property_descriptor d[] = {
        {"token", NULL, js_token, NULL, NULL, NULL, napi_enumerable, NULL},
        {"peer", NULL, js_peer, NULL, NULL, NULL, napi_enumerable, NULL},
        {"chain", NULL, js_chain, NULL, NULL, NULL, napi_enumerable, NULL},
        {"info", NULL, js_info, NULL, NULL, NULL, napi_enumerable, NULL},
    };
    if (napi_define_properties(env, exports, sizeof d / sizeof d[0], d) != napi_ok) return NULL;
    return exports;
}
