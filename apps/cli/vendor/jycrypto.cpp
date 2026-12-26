// jycrypto: 剪映 11.6 草稿加解密 CLI。用法:
//   jycrypto dec <in> <out>   解密(密文文本文件 -> 明文json)
//   jycrypto enc <in> <out>   加密(明文json -> 密文文本)
//   jycrypto rt  <in>         往返自检
//   jycrypto self             加密自检
#include <windows.h>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <string>
#include <vector>

using DecryptWithFlag = void *(*)(void *, void *, const void *, const void *, void *);
using Encrypt = void *(*)(void *, void *, const void *);
using Enable = void (*)(void *, bool);
using CommandLineToArgvWFn = LPWSTR *(WINAPI *)(LPCWSTR, int *);

static constexpr uint64_t kMaxDraftFileBytes = 256ULL * 1024ULL * 1024ULL;

struct MSS {
    unsigned char b[32];
    unsigned char *heap = nullptr;
    void set(const void *data, uint64_t n) {
        memset(b, 0, 32);
        if (n <= 15) {
            memcpy(b, data, (size_t)n);
            put64(16, n);
            put64(24, 15);
        } else {
            heap = new unsigned char[(size_t)n + 1];
            memcpy(heap, data, (size_t)n);
            heap[n] = 0;
            put64(0, (uint64_t)(uintptr_t)heap);
            put64(16, n);
            put64(24, n);
        }
    }
    void put64(int off, uint64_t v) { memcpy(b + off, &v, 8); }
    uint64_t get64(int off) {
        uint64_t v;
        memcpy(&v, b + off, 8);
        return v;
    }
    std::string str() {
        uint64_t n = get64(16), cap = get64(24);
        if (cap < 16) return std::string((char *)b, (size_t)n);
        uint64_t p;
        memcpy(&p, b, 8);
        return std::string((char *)(uintptr_t)p, (size_t)n);
    }
};

static std::string w_to_utf8(const std::wstring &w) {
    if (w.empty()) return std::string();
    int len = ::WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return std::string();
    std::string out((size_t)len, '\0');
    ::WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), out.data(), len, nullptr, nullptr);
    return out;
}

static bool get_wide_args(std::vector<std::wstring> &args) {
    args.clear();
    HMODULE shell32 = ::LoadLibraryExW(L"shell32.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!shell32) return false;
    auto parse_fn = reinterpret_cast<CommandLineToArgvWFn>(
        reinterpret_cast<void *>(::GetProcAddress(shell32, "CommandLineToArgvW")));
    if (!parse_fn) {
        ::FreeLibrary(shell32);
        return false;
    }
    int wargc = 0;
    LPWSTR *wargv = parse_fn(::GetCommandLineW(), &wargc);
    if (!wargv || wargc <= 0) {
        ::FreeLibrary(shell32);
        return false;
    }
    args.reserve((size_t)wargc);
    for (int i = 0; i < wargc; ++i) {
        args.emplace_back(wargv[i] ? wargv[i] : L"");
    }
    ::LocalFree(wargv);
    ::FreeLibrary(shell32);
    return true;
}

static bool read_text(const std::wstring &p, std::string &out) {
    out.clear();
    if (p.empty()) return false;
    HANDLE h = ::CreateFileW(
        p.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        printf("[x] read open fail gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
        return false;
    }
    LARGE_INTEGER file_size{};
    if (!::GetFileSizeEx(h, &file_size) || file_size.QuadPart < 0 || (uint64_t)file_size.QuadPart > kMaxDraftFileBytes) {
        printf("[x] read size invalid gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
        ::CloseHandle(h);
        return false;
    }
    const size_t total = (size_t)file_size.QuadPart;
    out.resize(total);
    size_t offset = 0;
    while (offset < total) {
        const size_t remaining = total - offset;
        const DWORD chunk = remaining > 0x40000000U ? 0x40000000U : (DWORD)remaining;
        DWORD bytes_read = 0;
        if (!::ReadFile(h, out.data() + offset, chunk, &bytes_read, nullptr)) {
            printf("[x] read fail gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
            ::CloseHandle(h);
            out.clear();
            return false;
        }
        if (bytes_read == 0) {
            break;
        }
        offset += (size_t)bytes_read;
    }
    ::CloseHandle(h);
    out.resize(offset);
    return offset == total;
}

static bool write_text(const std::wstring &p, const std::string &t) {
    if (p.empty()) return false;
    {   // 建父目录（保留完整 UTF-16 路径，仅一层；调用方保证上层层级）
        size_t last = p.find_last_of(L"\\/");
        if (last != std::wstring::npos && last > 0) {
            std::wstring dir = p.substr(0, last);
            if (!(dir.size() == 2 && dir[1] == L':')) {
                if (!::CreateDirectoryW(dir.c_str(), nullptr)) {
                    DWORD gle = ::GetLastError();
                    if (gle != ERROR_ALREADY_EXISTS) {
                        printf("[x] create parent dir fail gle=%lu: %s\n", gle, w_to_utf8(dir).c_str());
                        return false;
                    }
                }
            }
        }
    }
    HANDLE h = ::CreateFileW(
        p.c_str(),
        GENERIC_WRITE,
        0,
        nullptr,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        printf("[x] write open fail gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
        return false;
    }
    size_t offset = 0;
    while (offset < t.size()) {
        const size_t remaining = t.size() - offset;
        const DWORD chunk = remaining > 0x40000000U ? 0x40000000U : (DWORD)remaining;
        DWORD written = 0;
        if (!::WriteFile(h, t.data() + offset, chunk, &written, nullptr) || written == 0) {
            printf("[x] write fail gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
            ::CloseHandle(h);
            return false;
        }
        offset += (size_t)written;
    }
    if (!::FlushFileBuffers(h)) {
        printf("[x] write flush fail gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
        ::CloseHandle(h);
        return false;
    }
    if (!::CloseHandle(h)) {
        printf("[x] write close fail gle=%lu: %s\n", ::GetLastError(), w_to_utf8(p).c_str());
        return false;
    }
    return true;
}

static bool has_videoeditor_dll(const std::wstring &dir) {
    if (dir.empty()) return false;
    DWORD attr = ::GetFileAttributesW((dir + L"\\videoeditor.dll").c_str());
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

static std::wstring resolve_jianying_dir() {
    const wchar_t *jydir = ::_wgetenv(L"JY_DIR");
    if (jydir && *jydir) {
        std::wstring wdir(jydir);
        if (has_videoeditor_dll(wdir)) return wdir;
        printf("[x] JY_DIR missing videoeditor.dll: %s\n", w_to_utf8(wdir).c_str());
        ::SetLastError(ERROR_FILE_NOT_FOUND);
        return std::wstring();
    }
    const wchar_t *local_app_data = ::_wgetenv(L"LOCALAPPDATA");
    if (local_app_data && *local_app_data) {
        std::wstring base(local_app_data);
        const wchar_t *suffixes[] = {
            L"\\JianyingPro\\Apps\\11.6.0.14552",
            L"\\JianyingPro\\11.6.0.14552"
        };
        for (const wchar_t *suffix : suffixes) {
            std::wstring candidate = base + suffix;
            if (has_videoeditor_dll(candidate)) return candidate;
        }
    }
    printf("[x] videoeditor.dll not found; set JY_DIR or install JianyingPro 11.6.0.14552 under LOCALAPPDATA\n");
    ::SetLastError(ERROR_FILE_NOT_FOUND);
    return std::wstring();
}

static std::wstring g_prev_cwd;
static HMODULE load_engine() {
    std::wstring wdir = resolve_jianying_dir();
    if (wdir.empty()) return nullptr;
    {
        std::wstring cwd(32768, L'\0');
        DWORD n = ::GetCurrentDirectoryW((DWORD)cwd.size(), cwd.data());
        if (n > 0 && n < cwd.size()) g_prev_cwd.assign(cwd.c_str(), n);
    }
    ::SetCurrentDirectoryW(wdir.c_str());
    ::AddDllDirectory(wdir.c_str());
    const wchar_t *crts[] = {
        L"vcruntime140.dll",
        L"vcruntime140_1.dll",
        L"vcruntime140_threads.dll",
        L"msvcp140.dll",
        L"msvcp140_1.dll",
        L"msvcp140_2.dll",
        L"msvcp140_atomic_wait.dll"
    };
    for (const wchar_t *c : crts) {
        ::LoadLibraryExW(
            (wdir + L"\\" + c).c_str(),
            nullptr,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    }
    HMODULE m = ::LoadLibraryExW(
        (wdir + L"\\videoeditor.dll").c_str(),
        nullptr,
        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_USER_DIRS);
    if (!g_prev_cwd.empty()) ::SetCurrentDirectoryW(g_prev_cwd.c_str());
    return m;
}

static void terminate_now(UINT exit_code) {
    fflush(stdout);
    fflush(stderr);
    ::TerminateProcess(::GetCurrentProcess(), exit_code);
}

int main() {
    setvbuf(stdout, nullptr, _IONBF, 0);
    std::vector<std::wstring> args;
    if (!get_wide_args(args) || args.size() < 2) {
        printf("usage: jycrypto dec|enc|rt|self <in> [out]\n");
        return 64;
    }
    const std::wstring &mode = args[1];
    if (mode != L"self" && mode != L"dec" && mode != L"enc" && mode != L"rt") {
        printf("[x] bad mode\n");
        return 64;
    }
    if (mode != L"self" && args.size() < 3) {
        printf("[x] need input\n");
        return 64;
    }

    HMODULE m = load_engine();
    if (!m) {
        printf("[x] videoeditor load fail gle=%lu\n", ::GetLastError());
        return 8;
    }
    auto with_flag = reinterpret_cast<DecryptWithFlag>(reinterpret_cast<void *>(::GetProcAddress(
        m,
        "?decrypt@EncryptUtils@lvve@@QEAA?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@"
        "std@@AEBV34@0AEA_N@Z")));
    auto enc = reinterpret_cast<Encrypt>(reinterpret_cast<void *>(::GetProcAddress(
        m,
        "?encrypt@EncryptUtils@lvve@@QEAA?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@"
        "std@@AEBV34@@Z")));
    auto enb = reinterpret_cast<Enable>(reinterpret_cast<void *>(
        ::GetProcAddress(m, "?enable@EncryptUtils@lvve@@QEAAX_N@Z")));
    if (!with_flag || !enc || !enb) {
        printf("[x] exports missing\n");
        terminate_now(9);
    }
    MSS param;
    param.set("{}", 2);

    auto decrypt = [&](const std::string &s, bool *ok) {
        MSS in;
        in.set(s.data(), s.size());
        MSS out;
        memset(out.b, 0, 32);
        bool good = false;
        with_flag(nullptr, &out, &in, &param, &good);
        if (ok) *ok = good;
        return out.str();
    };
    auto encrypt = [&](const std::string &s) {
        enb(nullptr, true);
        MSS in;
        in.set(s.data(), s.size());
        MSS out;
        memset(out.b, 0, 32);
        enc(nullptr, &out, &in);
        return out.str();
    };

    if (mode == L"self") {
        std::string sample =
            "{\"id\":\"11111111-2222-3333-4444-555555555555\",\"version\":360000,\"new_version\":\"189.0.0\","
            "\"duration\":0,\"color_space\":0,\"config\":{},\"canvas_config\":{\"width\":720,\"height\":1280},"
            "\"tracks\":[],\"materials\":{},\"keyframes\":{},\"extra_info\":{}}";
        std::string e = encrypt(sample);
        bool ok = false;
        std::string b = decrypt(e, &ok);
        printf("self: %zu -> %zu -> %zu match=%d ok=%d\n", sample.size(), e.size(), b.size(), b == sample, (int)ok);
        terminate_now(b == sample && !e.empty() ? 0 : 11);
    }

    const std::wstring &inp = args[2];
    const std::wstring outp = args.size() > 3 ? args[3] : std::wstring();
    std::string src;
    if (!read_text(inp, src) || src.empty()) {
        printf("[x] read fail: %s\n", w_to_utf8(inp).c_str());
        terminate_now(1);
    }

    if (mode == L"dec") {
        bool ok = false;
        std::string plain = decrypt(src, &ok);
        if (plain.empty()) {
            printf("[x] decrypt empty ok=%d\n", (int)ok);
            terminate_now(11);
        }
        if (outp.empty()) {
            if (fwrite(plain.data(), 1, plain.size(), stdout) != plain.size()) {
                printf("[x] stdout write fail\n");
                terminate_now(12);
            }
        } else {
            if (!write_text(outp, plain)) {
                terminate_now(12);
            }
            printf("[dec] %zu -> %zu ok=%d\n", src.size(), plain.size(), (int)ok);
        }
    } else if (mode == L"rt") {
        bool ok = false;
        std::string plain = decrypt(src, &ok);
        if (plain.empty()) {
            printf("[x] decrypt empty ok=%d\n", (int)ok);
            terminate_now(11);
        }
        printf("[dec] %zu -> %zu ok=%d\n", src.size(), plain.size(), (int)ok);
        std::string e = encrypt(plain);
        bool ok2 = false;
        std::string b2 = decrypt(e, &ok2);
        if (e.empty() || b2 != plain) {
            printf("[rt] enc=%zu roundtrip=0 ok=%d\n", e.size(), (int)ok2);
            terminate_now(11);
        }
        if (!outp.empty() && !write_text(outp, e)) {
            terminate_now(12);
        }
        printf("[rt] enc=%zu roundtrip=1 ok=%d\n", e.size(), (int)ok2);
    } else if (mode == L"enc") {
        std::string e = encrypt(src);
        if (e.empty()) {
            printf("[x] encrypt empty (not draft json?)\n");
            terminate_now(11);
        }
        bool ok = false;
        std::string b = decrypt(e, &ok);
        if (b != src) {
            printf("[enc] %zu -> %zu roundtrip=0 ok=%d\n", src.size(), e.size(), (int)ok);
            terminate_now(11);
        }
        if (!outp.empty() && !write_text(outp, e)) {
            terminate_now(12);
        }
        printf("[enc] %zu -> %zu roundtrip=1 ok=%d\n", src.size(), e.size(), (int)ok);
    }

    terminate_now(0);
    return 0;
}
