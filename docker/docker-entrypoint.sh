#!/bin/sh
# Napuketto 容器入口：校验配置 → 对齐数据卷属主 → 降权到 node(1000) 后 exec。
#
# 为什么要这层：
# - Docker 在 bind mount 目标不存在时会建成**空目录**，直接交给 cli 只会得到一句
#   TOML 解析错误；这里提前给出可操作的提示，并以 78（配置校验失败契约）退出。
# - 数据根可能是新建命名卷（root 属主）或宿主机 bind mount，首启统一对齐到 node。
# - 用 exec 替换 PID 1，SIGTERM 直接到达 cli/supervisor，容器停止才能走优雅退出
#   （supervisor 收到信号后停止全部账号，8s 兜底强杀）。
# - 降权用 util-linux 自带的 setpriv（Debian 基础镜像已有），不再安装 gosu。
set -eu

APP_DIR="${APP_DIR:-/app}"
DATA_ROOT="${NAPUKETTO_DATA:-$APP_DIR/.napuketto}"
CONFIG="${NAPUKETTO_CONFIG:-$APP_DIR/napuketto.toml}"

export NAPUKETTO_DATA="$DATA_ROOT"
export NAPUKETTO_CONFIG="$CONFIG"

if [ ! -f "$CONFIG" ]; then
    cat >&2 <<EOF
[entrypoint] 未找到配置文件：$CONFIG

请把项目的 napuketto.toml 挂载进容器，例如：
  volumes:
    - ./napuketto.toml:/app/napuketto.toml:ro

没有现成配置时，可从模板开始（仓库 docker/napuketto.toml.example）：
  cp napuketto.toml.example napuketto.toml

请替换 token 占位值，再把所需 HTTP / WS 监听的 enabled 改为 true。
宿主机发布到 127.0.0.1 时，同网络容器仍可能直连。
EOF
    exit 78
fi

mkdir -p "$DATA_ROOT"

# 只在属主不是 node 时对齐一次；.owner-ok 标记避免 Windows/macOS 的 bind mount
# 每次启动都重复 chown 整个数据根（QQ 原生文件约 300MB）。
# 标记文件须降权为 node 且确认非符号链接后再写，避免以 root 截断任意目标文件。
if [ "$(id -u)" = "0" ]; then
    if [ "$(stat -c %u "$DATA_ROOT")" != "1000" ] && [ ! -e "$DATA_ROOT/.owner-ok" ] && [ ! -L "$DATA_ROOT/.owner-ok" ]; then
        chown -R node:node "$DATA_ROOT" 2>/dev/null || true
        setpriv --reuid=node --regid=node --init-groups --no-new-privs \
            sh -c 'test ! -L "$1" && : >"$1"' _ "$DATA_ROOT/.owner-ok" 2>/dev/null || true
    fi
    exec setpriv --reuid=node --regid=node --init-groups --no-new-privs "$@"
fi

exec "$@"
