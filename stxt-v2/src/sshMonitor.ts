import { sshApi } from "./ipc/ssh";

export interface MonitorSnapshot {
  cpuPct: number;
  memUsedMb: number;
  memTotalMb: number;
  memPct: number;
  diskUsed: string;
  diskTotal: string;
  diskPct: number;
  loadAvg: string;
  uptime: string;
  rxBytes: number;
  txBytes: number;
}

const PROBE_CMD = [
  "LC_ALL=C",
  "echo __LOAD__; cat /proc/loadavg 2>/dev/null || echo 0 0 0",
  "echo __UP__; cut -d' ' -f1 /proc/uptime 2>/dev/null || echo 0",
  "echo __STAT__; head -n1 /proc/stat 2>/dev/null",
  "echo __MEM__; grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached):' /proc/meminfo 2>/dev/null",
  "echo __DISK__; df -hP / 2>/dev/null | tail -n1",
  "echo __NET__; awk 'NR>2 && $1!=\"lo:\" {rx+=$2; tx+=$10} END {print rx+0, tx+0}' /proc/net/dev 2>/dev/null",
].join("; ");

function parseSection(raw: string, tag: string): string {
  const re = new RegExp(`${tag}\\r?\\n([\\s\\S]*?)(?=__[A-Z]+__|$)`);
  return (raw.match(re)?.[1] ?? "").trim();
}

function formatUptime(secRaw: string): string {
  const sec = Math.max(0, Math.floor(Number(secRaw) || 0));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天 ${h}时 ${m}分`;
  if (h > 0) return `${h}时 ${m}分`;
  return `${m}分`;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 / 1024).toFixed(2)} MB/s`;
}

export interface MonitorPanelController {
  attachSession: (sessionId: string | null, title?: string) => void;
  dispose: () => void;
}

export function mountSshMonitorPanel(container: HTMLElement): MonitorPanelController {
  container.innerHTML = `
    <div class="ssh-mon-head">
      <span id="ssh-mon-title">实时监控</span>
      <span id="ssh-mon-status" class="ssh-mon-dot"></span>
    </div>
    <div id="ssh-mon-body" class="ssh-mon-body">
      <div class="ssh-mon-empty">连接 SSH 主机后自动采集 CPU / 内存 / 磁盘 / 网络</div>
    </div>
  `;

  const titleEl = container.querySelector("#ssh-mon-title") as HTMLElement;
  const statusEl = container.querySelector("#ssh-mon-status") as HTMLElement;
  const bodyEl = container.querySelector("#ssh-mon-body") as HTMLElement;

  let activeSessionId: string | null = null;
  let timer: number | null = null;
  let disposed = false;
  let prevCpu: { total: number; idle: number } | null = null;
  let prevNet: { rx: number; tx: number; ts: number } | null = null;
  let busy = false;

  const stopTimer = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };

  const renderSnapshot = (s: MonitorSnapshot, rxRate: number, txRate: number) => {
    const barClass = (pct: number) => (pct >= 85 ? "danger" : pct >= 65 ? "warn" : "");
    bodyEl.innerHTML = `
      <div class="ssh-mon-card">
        <div class="ssh-mon-row"><span>CPU</span><strong>${s.cpuPct.toFixed(1)}%</strong></div>
        <div class="ssh-mon-bar"><div class="ssh-mon-fill ${barClass(s.cpuPct)}" style="width:${Math.min(100, s.cpuPct)}%"></div></div>
      </div>
      <div class="ssh-mon-card">
        <div class="ssh-mon-row"><span>内存</span><strong>${s.memPct.toFixed(1)}%</strong></div>
        <div class="ssh-mon-bar"><div class="ssh-mon-fill ${barClass(s.memPct)}" style="width:${Math.min(100, s.memPct)}%"></div></div>
        <div class="ssh-mon-sub">${s.memUsedMb} MB / ${s.memTotalMb} MB</div>
      </div>
      <div class="ssh-mon-card">
        <div class="ssh-mon-row"><span>根分区磁盘</span><strong>${s.diskPct}%</strong></div>
        <div class="ssh-mon-bar"><div class="ssh-mon-fill ${barClass(s.diskPct)}" style="width:${Math.min(100, s.diskPct)}%"></div></div>
        <div class="ssh-mon-sub">${s.diskUsed} / ${s.diskTotal}</div>
      </div>
      <div class="ssh-mon-card">
        <div class="ssh-mon-row"><span>网络流量</span></div>
        <div class="ssh-mon-sub">↓ ${formatRate(rxRate)} &nbsp; ↑ ${formatRate(txRate)}</div>
      </div>
      <div class="ssh-mon-card">
        <div class="ssh-mon-row"><span>系统负载</span><strong>${s.loadAvg}</strong></div>
        <div class="ssh-mon-sub">运行时长：${s.uptime}</div>
      </div>
    `;
  };

  const poll = async () => {
    if (disposed || !activeSessionId || busy) return;
    busy = true;
    const sid = activeSessionId;
    try {
      const raw = await sshApi.execOnce(sid, PROBE_CMD);
      if (disposed || sid !== activeSessionId) return;

      const statLine = parseSection(raw, "__STAT__").split(/\s+/).slice(1).map(Number);
      const total = statLine.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
      const idle = (statLine[3] || 0) + (statLine[4] || 0);
      let cpuPct = 0;
      if (prevCpu && total > prevCpu.total) {
        cpuPct = ((total - prevCpu.total - (idle - prevCpu.idle)) / (total - prevCpu.total)) * 100;
      }
      prevCpu = { total, idle };

      const memText = parseSection(raw, "__MEM__");
      const getKb = (k: string) => {
        const m = memText.match(new RegExp(`${k}:\\s*(\\d+)`));
        return m ? Number(m[1]) : 0;
      };
      const memTotalKb = getKb("MemTotal");
      const memAvailKb = getKb("MemAvailable") || getKb("MemFree") + getKb("Buffers") + getKb("Cached");
      const memUsedKb = Math.max(0, memTotalKb - memAvailKb);
      const memPct = memTotalKb > 0 ? (memUsedKb / memTotalKb) * 100 : 0;

      const diskParts = parseSection(raw, "__DISK__").split(/\s+/);
      const diskTotal = diskParts[1] || "-";
      const diskUsed = diskParts[2] || "-";
      const diskPct = parseInt((diskParts[4] || "0").replace("%", ""), 10) || 0;

      const loadAvg = parseSection(raw, "__LOAD__").split(/\s+/).slice(0, 3).join(" ");
      const uptime = formatUptime(parseSection(raw, "__UP__"));

      const netParts = parseSection(raw, "__NET__").split(/\s+/).map(Number);
      const rxBytes = netParts[0] || 0;
      const txBytes = netParts[1] || 0;
      const now = Date.now();
      let rxRate = 0;
      let txRate = 0;
      if (prevNet && now > prevNet.ts) {
        const dt = (now - prevNet.ts) / 1000;
        rxRate = Math.max(0, (rxBytes - prevNet.rx) / dt);
        txRate = Math.max(0, (txBytes - prevNet.tx) / dt);
      }
      prevNet = { rx: rxBytes, tx: txBytes, ts: now };

      statusEl.className = "ssh-mon-dot ok";
      renderSnapshot(
        {
          cpuPct: Math.max(0, Math.min(100, cpuPct)),
          memUsedMb: Math.round(memUsedKb / 1024),
          memTotalMb: Math.round(memTotalKb / 1024),
          memPct,
          diskUsed,
          diskTotal,
          diskPct,
          loadAvg,
          uptime,
          rxBytes,
          txBytes,
        },
        rxRate,
        txRate,
      );
    } catch {
      if (sid === activeSessionId) {
        statusEl.className = "ssh-mon-dot err";
      }
    } finally {
      busy = false;
    }
  };

  return {
    attachSession(sessionId, title) {
      if (sessionId === activeSessionId) return;
      activeSessionId = sessionId;
      prevCpu = null;
      prevNet = null;
      stopTimer();
      titleEl.textContent = title ? `监控 · ${title}` : "实时监控";
      if (!sessionId) {
        statusEl.className = "ssh-mon-dot";
        bodyEl.innerHTML = `<div class="ssh-mon-empty">当前未连接 SSH 会话</div>`;
        return;
      }
      statusEl.className = "ssh-mon-dot ok";
      void poll();
      timer = window.setInterval(() => void poll(), 2500);
    },
    dispose() {
      disposed = true;
      stopTimer();
    },
  };
}
