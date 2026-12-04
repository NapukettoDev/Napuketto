# @napuketto/loader 原生加载、解包与协议探针样本

> 本页保存动态库加载、`7zz` 解包、实例锁、非 Node 宿主探针命令及字段/边界样本，不是 API 契约。
> 对应机制见 [artifacts-and-platform.md](../artifacts-and-platform.md) 与 [lifecycle-and-host.md](../lifecycle-and-host.md)。

## 探针与复现命令

### 动态库加载（`dlopen`）

```powershell
$stub = "packages/loader/native/prebuilt/win32-x64"
$app  = "$env:LOCALAPPDATA\Programs\Tencent\QQNT\versions\9.9.33-52230\resources\app"
$env:PATH = "$stub;$app;$env:PATH"
$env:NAPUKETTO_STUB_DIR = $stub
$env:W = "$app\wrapper.node"
node -e "const m={exports:{}};process.dlopen(m,process.env.W);console.log(Object.keys(m.exports).length)"
```

```bash
W=$PWD/qq/root/opt/QQ/resources/app/wrapper.node
LD_PRELOAD=$PWD/libnapuketto_stub.so:/usr/lib/x86_64-linux-gnu/libgnutls.so.30 \
  node -e 'const m={exports:{}};process.dlopen(m,process.env.W);console.log(Object.keys(m.exports).length)'
readelf --dyn-syms --wide packages/loader/native/prebuilt/linux-x64/libnapuketto_stub.so | grep -v UND
```

- Linux `wrapper.node` 直接 `DT_NEEDED`：`libvips-cpp.so.42` / `libX11.so.6` / `libX11-xcb.so.1` / `libuuid.so.1` / `libbugly.so` / `libz` / `libXext` / `libc`；`libbugly.so` 另含约 70 个无 `DT_NEEDED` 的 gnutls 未定义符号（Ubuntu 24.04 为 `libgnutls30t64`，Debian 12 为 `libgnutls30`，Alpine musl 不支持）。
- Linux stub 导出 3 个符号：`qq_magic_napi_register`、`_ZN4node21IsEnvironmentStoppingEPN2v87IsolateE`、`PerfTrace`。

### 安装包解包与实例锁

```bash
7zz x QQ_3.2.35_261103_amd64_01.deb -od0 -y && 7zz x d0/data.tar.xz -od1 -y && 7zz x d1/data.tar -od2 -y
```

- Windows exe 须完整版 `7z`（`Files/versions/<版本>/resources/app`）；Linux 内置 `7zz` 为 x86-64 ELF，非 x64 须系统 `7zz`/`7z` 或 `NAPUKETTO_7Z_PATH`。
- 实例锁命令行交叉核验：Windows `(Get-CimInstance Win32_Process -Filter 'ProcessId=<pid>').CommandLine`；Linux `tr '\0' ' ' < /proc/<pid>/cmdline`。非 Node 宿主（如 `bun.exe`）可通过 `$env:NAPUKETTO_WIN_NODE_PATH` 与 `$env:NAPUKETTO_WIN_NODE_VERSION` 覆盖。

## 字段样本与边界表现

- **CDN 与尺寸边界**：Windows 安装包约 330 MB（提取 `*.node`+`*.dll` 约 235 MB），Linux x64 deb 约 188 MB。原样 URL `/QQNTV2/` 段返回 `403 Forbidden`，经 `normalizeDownloadUrl` 降为小写 `/qqntv2/` 后返回 `200 OK` / `206`。
- **缓存布局**：`<数据根>/qq-files/<版本>/versions/<版本>/resources/app/` 下放置 `wrapper.node` / `major.node` 及平台依赖（Linux 另含 `sharp-lib/`、`pub.key`、`cacert.pem`）；Windows 非 Node 宿主缓存于 `<数据根>/runtime/win-node/<版本>/node.exe`；Linux 受管 HOME 崩盘落点 `<数据根>/home/.config/QQ/crash_files/`。
- **`instance.lock` 判定**：无锁/损坏/`pid` 非法 → 可启动并重建；`ESRCH` 或 `cmdline` 不匹配（PID 复用）→ 接管；`EPERM`、`cmdline` 匹配、查不到 `cmdline` 或旧锁缺 `cmdline` → 保守判占用。
- **IPC 边界与 `toJsonSafe`**：非法行（未知 `type`、非 `v=1`、非对象）解码为 `null` 丢弃并记日志；`toJsonSafe` 将 `Map` 转对象、`Set` 转数组、环引用丢弃对应分支。
- **典型退出表现**：stub 缺失 → spawn 前抛「未找到」；PE wrapper 误用于 Linux → 报「不是 ELF」；数据目录占用 → exit 1 + IPC `failed`；配置校验失败 → exit `78`；请求式关停 → exit `0`。
