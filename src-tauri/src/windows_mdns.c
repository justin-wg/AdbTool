// One synchronous snapshot for the discovery dialog. Windows returns one
// service per callback, including the SRV record and the host's addresses.
#define UNICODE
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <windns.h>
#include <stdint.h>
#include <stdio.h>

static const WCHAR *const queries[] = {
    L"_adb-tls-pairing._tcp.local", L"_adb-tls-connect._tcp.local", L"_adb._tcp.local"
};
typedef struct {
    char *out;
    size_t capacity, used;
    DWORD error;
} Snapshot;

// Callbacks may race with cancellation. Pass an opaque generation, never a
// pointer into a caller's stack, and detach the buffer before returning.
static SRWLOCK lock = SRWLOCK_INIT;
static Snapshot *active;
static ULONG_PTR generation;

static void collect(Snapshot *scan, PDNS_RECORD list) {
    for (PDNS_RECORD srv = list; srv; srv = srv->pNext) {
        if (srv->wType != DNS_TYPE_SRV || !srv->dwTtl || !srv->pName ||
            !srv->Data.SRV.wPort || !srv->Data.SRV.pNameTarget) continue;
        size_t len = wcslen(srv->pName);
        if (len && srv->pName[len-1] == L'.') --len;
        for (size_t i = 0; i < ARRAYSIZE(queries); ++i) {
            size_t suffix = wcslen(queries[i]);
            if (len <= suffix + 1 || srv->pName[len-suffix-1] != L'.' ||
                _wcsnicmp(srv->pName + len - suffix, queries[i], suffix)) continue;
            char name[256], type[64];
            int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, srv->pName,
                        (int)(len-suffix-1), name, sizeof(name)-1, NULL, NULL);
            if (!n) continue;
            name[n] = 0;
            if (strpbrk(name, "\t\r\n")) continue;
            n = WideCharToMultiByte(CP_UTF8, 0, queries[i], (int)suffix - 6,
                                    type, sizeof(type)-1, NULL, NULL);
            if (!n) continue;
            type[n] = 0;
            char address[INET6_ADDRSTRLEN+2] = {0};
            for (PDNS_RECORD a = list; a; a = a->pNext) {
                if (!a->dwTtl || !a->pName || _wcsicmp(a->pName, srv->Data.SRV.pNameTarget)) continue;
                if (a->wType == DNS_TYPE_A) {
                    if (InetNtopA(AF_INET, &a->Data.A.IpAddress, address, sizeof(address))) break;
                } else if (a->wType == DNS_TYPE_AAAA && !address[0]) {
                    // The v1 callback has no interface index for link-local addresses.
                    IN6_ADDR ip;
                    memcpy(&ip, &a->Data.AAAA.Ip6Address, sizeof(ip));
                    if (IN6_IS_ADDR_LINKLOCAL(&ip)) continue;
                    char v6[INET6_ADDRSTRLEN];
                    if (InetNtopA(AF_INET6, &ip, v6, sizeof(v6)))
                        snprintf(address, sizeof(address), "[%s]", v6);
                }
            }
            if (!address[0]) continue;
            size_t left = scan->capacity - scan->used;
            n = snprintf(scan->out + scan->used, left, "%s\t%s\t%s:%u\n",
                         name, type, address, (unsigned)srv->Data.SRV.wPort);
            if (n > 0 && (size_t)n < left) scan->used += n;
            break;
        }
    }
}

static void WINAPI found(DWORD status, PVOID token, PDNS_RECORD list) {
    AcquireSRWLockExclusive(&lock);
    if (active && generation == (ULONG_PTR)token) {
        if (!status) collect(active, list);
        else if (status != ERROR_CANCELLED && status != DNS_INFO_NO_RECORDS)
            active->error = status;
    }
    ReleaseSRWLockExclusive(&lock);
    if (list) DnsRecordListFree(list, DnsFreeRecordList);
}

int32_t adbtool_windows_mdns(char *out, size_t capacity) {
    // Older Windows builds may lack the browse API. Keep ADB available there.
    HMODULE dns = GetModuleHandleW(L"dnsapi.dll");
    typedef DNS_STATUS (WINAPI *Browse)(PDNS_SERVICE_BROWSE_REQUEST, PDNS_SERVICE_CANCEL);
    typedef DNS_STATUS (WINAPI *Cancel)(PDNS_SERVICE_CANCEL);
    Browse browse = (Browse)(void *)GetProcAddress(dns, "DnsServiceBrowse");
    Cancel cancel = (Cancel)(void *)GetProcAddress(dns, "DnsServiceBrowseCancel");
    if (!browse || !cancel) return -ERROR_NOT_SUPPORTED;
    Snapshot scan = {out, capacity, 0, 0};
    AcquireSRWLockExclusive(&lock);
    if (active) {
        ReleaseSRWLockExclusive(&lock);
        return -ERROR_BUSY;
    }
    active = &scan;
    PVOID token = (PVOID)++generation;
    ReleaseSRWLockExclusive(&lock);

    DNS_SERVICE_CANCEL handles[ARRAYSIZE(queries)] = {0};
    DNS_SERVICE_BROWSE_REQUEST requests[ARRAYSIZE(queries)] = {0};
    BOOL pending[ARRAYSIZE(queries)] = {0};
    DWORD error = 0;
    BOOL started = FALSE;
    for (size_t i = 0; i < ARRAYSIZE(queries); ++i) {
        requests[i].Version = DNS_QUERY_REQUEST_VERSION1;
        requests[i].QueryName = queries[i];
        requests[i].pBrowseCallback = found;
        requests[i].pQueryContext = token;
        DWORD result = browse(&requests[i], &handles[i]);
        if (result == DNS_REQUEST_PENDING) pending[i] = started = TRUE;
        else error = result;
    }
    if (started) Sleep(1200);
    for (size_t i = 0; i < ARRAYSIZE(queries); ++i)
        if (pending[i]) cancel(&handles[i]);
    AcquireSRWLockExclusive(&lock);
    active = NULL;
    ReleaseSRWLockExclusive(&lock);
    if (scan.used) return (int32_t)scan.used;
    return -(int32_t)(scan.error ? scan.error : error);
}
