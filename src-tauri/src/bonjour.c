// macOS system DNS-SD fallback for ADB servers with incomplete mDNS lists.
// One shared connection per snapshot. Callbacks run synchronously on the
// polling thread and all child operations end when the parent is released.
#include <arpa/inet.h>
#include <dns_sd.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

typedef struct {
    DNSServiceRef parent;
    uint32_t interface;
    char name[256], type[32], address[INET6_ADDRSTRLEN + 16];
    uint16_t port;
    int family;
    int removed;
} Entry;

typedef struct {
    DNSServiceRef parent;
    DNSServiceErrorType error;
    size_t count;
    Entry entries[256];
} Scan;

static void address_found(DNSServiceRef ref, DNSServiceFlags flags, uint32_t interface,
                          DNSServiceErrorType error, const char *host,
                          const struct sockaddr *address, uint32_t ttl, void *context) {
    (void)ref;
    (void)host;
    (void)ttl;
    Entry *entry = context;
    if (error || !address || entry->removed) return;
    int family = address->sa_family;
    char value[sizeof(entry->address)];
    if (family == AF_INET) {
        const struct sockaddr_in *v4 = (const struct sockaddr_in *)address;
        if (!inet_ntop(AF_INET, &v4->sin_addr, value, sizeof(value))) return;
    } else if (family == AF_INET6) {
        const struct sockaddr_in6 *v6 = (const struct sockaddr_in6 *)address;
        char ip[INET6_ADDRSTRLEN];
        if (!inet_ntop(AF_INET6, &v6->sin6_addr, ip, sizeof(ip))) return;
        if (IN6_IS_ADDR_LINKLOCAL(&v6->sin6_addr)) {
            snprintf(value, sizeof(value), "[%s%%%u]", ip, interface);
        } else {
            snprintf(value, sizeof(value), "[%s]", ip);
        }
    } else return;
    if (!(flags & kDNSServiceFlagsAdd)) {
        if (!strcmp(entry->address, value)) entry->family = 0;
    } else if (!entry->family || (family == AF_INET && entry->family == AF_INET6)) {
        entry->family = family;
        strlcpy(entry->address, value, sizeof(entry->address));
    }
}

static void resolved(DNSServiceRef ref, DNSServiceFlags flags, uint32_t interface,
                     DNSServiceErrorType error, const char *fullname, const char *host,
                     uint16_t port, uint16_t txt_len, const unsigned char *txt, void *context) {
    (void)ref;
    (void)flags;
    (void)fullname;
    (void)txt_len;
    (void)txt;
    Entry *entry = context;
    if (error || !port || entry->removed || entry->port) return;
    size_t len = strlen(host);
    if (len <= 7 || strcasecmp(host + len - 7, ".local.")) return;
    DNSServiceRef child = entry->parent;
    if (!DNSServiceGetAddrInfo(&child, kDNSServiceFlagsShareConnection, interface,
                               kDNSServiceProtocol_IPv4 | kDNSServiceProtocol_IPv6,
                               host, address_found, entry)) {
        entry->port = ntohs(port);
    }
}

static void browsed(DNSServiceRef ref, DNSServiceFlags flags, uint32_t interface,
                    DNSServiceErrorType error, const char *name, const char *type,
                    const char *domain, void *context) {
    (void)ref;
    Scan *scan = context;
    if (error) {
        scan->error = error;
        return;
    }
    if (strpbrk(name, "\r\n\t") || strlen(name) >= sizeof(scan->entries[0].name)) return;
    for (size_t i = 0; i < scan->count; i++) {
        Entry *entry = &scan->entries[i];
        if (!entry->removed && entry->interface == interface &&
            !strcmp(entry->name, name) && !strcmp(entry->type, type)) {
            if (!(flags & kDNSServiceFlagsAdd)) entry->removed = 1;
            return;
        }
    }
    if (!(flags & kDNSServiceFlagsAdd) || scan->count >= sizeof(scan->entries)/sizeof(Entry)) return;
    Entry *entry = &scan->entries[scan->count++];
    entry->parent = scan->parent;
    entry->interface = interface;
    strlcpy(entry->name, name, sizeof(entry->name));
    strlcpy(entry->type, type, sizeof(entry->type));
    DNSServiceRef child = scan->parent;
    DNSServiceResolve(&child, kDNSServiceFlagsShareConnection, interface,
                      name, type, domain, resolved, entry);
}

// The output uses the same name/type/address format as host:mdns:services.
int32_t adbtool_bonjour(char *out, size_t capacity) {
    static const char *types[] = {"_adb-tls-pairing._tcp", "_adb-tls-connect._tcp", "_adb._tcp"};
    Scan *scan = calloc(1, sizeof(Scan));
    if (!scan) return kDNSServiceErr_NoMemory;
    scan->error = DNSServiceCreateConnection(&scan->parent);
    if (scan->error) {
        int32_t error = scan->error;
        free(scan);
        return error;
    }
    for (size_t i = 0; i < sizeof(types)/sizeof(*types); i++) {
        DNSServiceRef child = scan->parent;
        DNSServiceErrorType error = DNSServiceBrowse(&child, kDNSServiceFlagsShareConnection, 0,
                                                     types[i], "local.", browsed, scan);
        if (error) scan->error = error;
    }
    struct pollfd fd = {.fd = DNSServiceRefSockFD(scan->parent), .events = POLLIN};
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC) + 1200000000ULL;
    while (!scan->error) {
        uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC);
        if (now >= deadline) break;
        int ready = poll(&fd, 1, (int)((deadline - now) / 1000000) + 1);
        if (ready < 0 && errno == EINTR) continue;
        if (!ready) break;
        if (ready < 0 || !(fd.revents & POLLIN)) {
            scan->error = kDNSServiceErr_ServiceNotRunning;
            break;
        }
        DNSServiceErrorType error = DNSServiceProcessResult(scan->parent);
        if (error) scan->error = error;
    }
    DNSServiceRefDeallocate(scan->parent);
    size_t used = 0;
    for (size_t i = 0; i < scan->count; i++) {
        Entry *entry = &scan->entries[i];
        if (entry->removed || !entry->family || !entry->port) continue;
        int n = snprintf(out + used, capacity - used, "%s\t%s\t%s:%u\n",
                         entry->name, entry->type, entry->address, (unsigned)entry->port);
        if (n < 0 || (size_t)n >= capacity - used) break;
        used += (size_t)n;
    }
    int32_t result = used ? (int32_t)used : scan->error;
    free(scan);
    return result;
}
