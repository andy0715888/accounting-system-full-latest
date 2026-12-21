#!/bin/bash
# ============================================================
# 主机状态 Agent 安装器 + 常驻上报 Worker
# 用法（在被监控 VPS 上执行）：
#   curl -fsSL "<BASE_URL>/host-agent.sh" -o /tmp/host-agent.sh \
#     && BASE_URL="<BASE_URL>" AGENT_KEY="<KEY>" bash /tmp/host-agent.sh
# ============================================================

BASE_URL="${BASE_URL:-}"
AGENT_KEY="${AGENT_KEY:-}"
INTERVAL="${INTERVAL:-30}"
AGENT_DIR="/opt/host-agent"
WORKER_FILE="$AGENT_DIR/worker.sh"
SERVICE_NAME="host-agent"

if [ -z "$BASE_URL" ] || [ -z "$AGENT_KEY" ]; then
    echo "❌ 缺少 BASE_URL 或 AGENT_KEY 环境变量"
    exit 1
fi

# ---------- 安装 Worker ----------
mkdir -p "$AGENT_DIR"

cat > "$WORKER_FILE" <<'WORKER_EOF'
#!/bin/bash
# 主机状态常驻上报 Worker
BASE_URL="${BASE_URL:?BASE_URL 未设置}"
AGENT_KEY="${AGENT_KEY:?AGENT_KEY 未设置}"
INTERVAL="${INTERVAL:-30}"
PREV_STAT="/tmp/host-agent-cpu.prev"

# 取默认出口网卡
default_iface() {
    local iface
    iface=$(ip route show default 2>/dev/null | awk '{print $5; exit}')
    if [ -z "$iface" ]; then
        if [ -d /sys/class/net/eth0 ]; then iface=eth0; else iface=$(ls /sys/class/net 2>/dev/null | grep -v lo | head -1); fi
    fi
    echo "$iface"
}

# 读取 /proc/stat 累计 cpu 时间（total, idle）
read_cpu() {
    local line parts total idle
    line=$(head -1 /proc/stat)
    parts=$(echo "$line" | awk '{for(i=2;i<=NF;i++) s+=$i; print s, $5}')
    echo "$parts"
}

# 计算 cpu 使用率（%），基于相邻两次采样差值
cpu_usage() {
    local cur_t cur_idle prev_t prev_idle usage
    read -r cur_t cur_idle < <(read_cpu)
    if [ -f "$PREV_STAT" ]; then
        read -r prev_t prev_idle < "$PREV_STAT"
    else
        prev_t="$cur_t"; prev_idle="$cur_idle"
    fi
    echo "$cur_t $cur_idle" > "$PREV_STAT"
    local dt=$((cur_t - prev_t)); local di=$((cur_idle - prev_idle))
    if [ "$dt" -le 0 ]; then echo 0; return; fi
    usage=$(( (dt - di) * 100 / dt ))
    [ "$usage" -lt 0 ] && usage=0
    [ "$usage" -gt 100 ] && usage=100
    echo "$usage"
}

collect() {
    local iface rx tx
    iface=$(default_iface)
    rx=0; tx=0
    if [ -n "$iface" ]; then
        [ -r "/sys/class/net/$iface/statistics/rx_bytes" ] && rx=$(cat "/sys/class/net/$iface/statistics/rx_bytes")
        [ -r "/sys/class/net/$iface/statistics/tx_bytes" ] && tx=$(cat "/sys/class/net/$iface/statistics/tx_bytes")
    fi

    local mem_total mem_avail mem_used mem_usage swap_total swap_free swap_used
    mem_total=0; mem_avail=0
    while read -r k v _; do
        case "$k" in
            MemTotal:) mem_total=$v ;;
            MemAvailable:) mem_avail=$v ;;
            SwapTotal:) swap_total=$v ;;
            SwapFree:) swap_free=$v ;;
        esac
    done < /proc/meminfo
    swap_total=${swap_total:-0}; swap_free=${swap_free:-0}
    swap_used=$((swap_total - swap_free)); [ "$swap_used" -lt 0 ] && swap_used=0
    mem_used=$((mem_total - mem_avail)); [ "$mem_used" -lt 0 ] && mem_used=0
    if [ "$mem_total" -gt 0 ]; then
        mem_usage=$((mem_used * 100 / mem_total))
    else mem_usage=0; fi

    local load1 load5 load15
    read -r load1 load5 load15 _ < /proc/loadavg

    local uptime_s; uptime_s=$(awk '{print int($1)}' /proc/uptime)

    local cpu_model cpu_cores
    cpu_model=$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | xargs)
    cpu_cores=$(grep -c '^processor' /proc/cpuinfo)

    local processes login_users
    processes=$(ps -e --no-headers 2>/dev/null | wc -l)
    login_users=$(who 2>/dev/null | wc -l)

    # 探测本机公网出口 IP（多源兜底；失败留空，由后端用来源 IP 兜底）
    local public_ip=""
    local ip_src
    for ip_src in "https://api.ipify.org" "https://ifconfig.me/ip" "https://ip.sb"; do
        public_ip=$(curl -s -m 4 "$ip_src" 2>/dev/null | tr -d '[:space:]')
        if echo "$public_ip" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$|^[0-9a-fA-F:]+$'; then break; fi
        public_ip=""
    done

    local os_pretty kernel arch
    if [ -r /etc/os-release ]; then
        os_pretty=$(grep -m1 '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '"')
    fi
    [ -z "$os_pretty" ] && os_pretty=$(uname -s)
    kernel=$(uname -r)
    arch=$(uname -m)

    # 真实磁盘挂载点：df -P 列固定为 Filesystem/Blocks/Used/Avail/Use%/Mount
    local disks_json=""
    disks_json=$(df -P -B1 -x tmpfs -x devtmpfs -x squashfs 2>/dev/null | tail -n +2 | awk '
        BEGIN{ first=1; printf "[" }
        {
            mount=$6; total=$2+0; used=$3+0
            if (total<=0) next
            if (mount=="" || mount ~ /^\/(proc|sys|dev|run)/) next
            gsub(/"/, "", mount)
            usage=sprintf("%.1f", used*100/total)
            obj="{\"mount\":\""mount"\",\"total\":"total",\"used\":"used",\"usage\":"usage"}"
            if (!first) printf ","
            first=0
            printf "%s", obj
        }
        END{ printf "]" }')
    [ -z "$disks_json" ] && disks_json="[]"

    local cpu_use; cpu_use=$(cpu_usage)

    cat <<JSON
{
  "hostname": "$(hostname)",
  "ip": "$public_ip",
  "os": "$os_pretty",
  "kernel": "$kernel",
  "arch": "$arch",
  "cpu_model": "$cpu_model",
  "cpu_cores": "$cpu_cores",
  "cpu_usage": "$cpu_use",
  "mem_total": "$mem_total",
  "mem_used": "$mem_used",
  "mem_usage": "$mem_usage",
  "swap_total": "$swap_total",
  "swap_used": "$swap_used",
  "load_1": "$load1",
  "load_5": "$load5",
  "load_15": "$load15",
  "uptime": "$uptime_s",
  "net_iface": "$iface",
  "rx_bytes": "$rx",
  "tx_bytes": "$tx",
  "processes": "$processes",
  "login_users": "$login_users",
  "disks": [$disks_json]
}
JSON
}

while true; do
    body=$(collect)
    resp=$(curl -s -m 10 -X POST "$BASE_URL/api/host-status/report" \
        -H "Content-Type: application/json" \
        -H "X-Agent-Key: $AGENT_KEY" \
        -d "$body" || true)

    # 服务端按关注状态下发间隔：关注 2 秒，否则 30 秒；解析失败回退 30
    next=$(echo "$resp" | grep -oE '"interval"[[:space:]]*:[[:space:]]*[0-9]+' | grep -oE '[0-9]+' | head -1)
    if [ -z "$next" ] || [ "$next" -lt 1 ]; then next="$INTERVAL"; fi
    sleep "$next"
done
WORKER_EOF

chmod +x "$WORKER_FILE"

# 写 systemd 服务（无 systemd 时退化为 nohup）
if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
    cat > "/etc/systemd/system/$SERVICE_NAME.service" <<EOF
[Unit]
Description=Host Status Agent
After=network.target

[Service]
Type=simple
Environment=BASE_URL=$BASE_URL
Environment=AGENT_KEY=$AGENT_KEY
Environment=INTERVAL=$INTERVAL
ExecStart=/bin/bash $WORKER_FILE
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable "$SERVICE_NAME"
    systemctl restart "$SERVICE_NAME"
    echo "✅ Agent 已安装并通过 systemd 运行（服务名 $SERVICE_NAME）"
else
    # 无 systemd：nohup 常驻
    pkill -f "$WORKER_FILE" 2>/dev/null || true
    BASE_URL="$BASE_URL" AGENT_KEY="$AGENT_KEY" INTERVAL="$INTERVAL" nohup bash "$WORKER_FILE" >/dev/null 2>&1 &
    echo "✅ Agent 已安装（无 systemd，已用 nohup 常驻）"
fi
