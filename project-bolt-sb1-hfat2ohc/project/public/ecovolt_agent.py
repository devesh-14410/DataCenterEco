#!/usr/bin/env python3
"""EcoVolt transparent, monitoring-only host telemetry agent.

Uses Python's standard library and documented OS interfaces. It does not hide,
modify security settings, install services, persist itself, or control hardware.
Unsupported metrics are reported as null rather than guessed.
"""
import ctypes
import getpass
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request

ECOVOLT_ENDPOINT = os.environ.get(
    "ECOVOLT_ENDPOINT", "https://ecovoltofficial.in/api/telemetry"
)
ECOVOLT_NODE_ID = ""  # Set by Script Hub; ECOVOLT_NODE_ID environment variable takes priority.
INTERVAL_SECONDS = max(5, int(os.environ.get("ECOVOLT_INTERVAL_SECONDS", "5")))
REQUEST_TIMEOUT_SECONDS = 15


def run_command(args, timeout=8):
    """Run a documented system utility without a shell; return stdout or None."""
    try:
        result = subprocess.run(
            args, capture_output=True, text=True, timeout=timeout, check=False
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return None


def _filetime_value(value):
    return (value.dwHighDateTime << 32) | value.dwLowDateTime


def windows_memory():
    """Return (total_bytes, used_percent) via the documented Windows API."""
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    try:
        status = MEMORYSTATUSEX()
        status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return None, None
        return int(status.ullTotalPhys), float(status.dwMemoryLoad)
    except (AttributeError, OSError, TypeError):
        return None, None


def windows_cpu_percent(interval=0.25):
    """Sample CPU busy time with GetSystemTimes; no third-party extension."""
    class FILETIME(ctypes.Structure):
        _fields_ = [("dwLowDateTime", ctypes.c_ulong), ("dwHighDateTime", ctypes.c_ulong)]

    try:
        kernel_a, user_a, idle_a = FILETIME(), FILETIME(), FILETIME()
        kernel_b, user_b, idle_b = FILETIME(), FILETIME(), FILETIME()
        get_times = ctypes.windll.kernel32.GetSystemTimes
        if not get_times(ctypes.byref(idle_a), ctypes.byref(kernel_a), ctypes.byref(user_a)):
            return None
        time.sleep(interval)
        if not get_times(ctypes.byref(idle_b), ctypes.byref(kernel_b), ctypes.byref(user_b)):
            return None
        idle_delta = _filetime_value(idle_b) - _filetime_value(idle_a)
        kernel_delta = _filetime_value(kernel_b) - _filetime_value(kernel_a)
        user_delta = _filetime_value(user_b) - _filetime_value(user_a)
        total_delta = kernel_delta + user_delta
        if total_delta <= 0:
            return None
        return round(max(0.0, min(100.0, (total_delta - idle_delta) * 100.0 / total_delta)), 2)
    except (AttributeError, OSError, TypeError):
        return None


def linux_cpu_times():
    try:
        with open("/proc/stat", "r", encoding="utf-8") as stream:
            fields = stream.readline().split()
        values = [int(value) for value in fields[1:]]
        if len(values) < 4:
            return None
        idle = values[3] + (values[4] if len(values) > 4 else 0)
        return sum(values), idle
    except (OSError, ValueError, IndexError):
        return None


def linux_cpu_percent(interval=0.25):
    first = linux_cpu_times()
    if first is None:
        return None
    time.sleep(interval)
    second = linux_cpu_times()
    if second is None:
        return None
    total_delta = second[0] - first[0]
    idle_delta = second[1] - first[1]
    if total_delta <= 0:
        return None
    return round(max(0.0, min(100.0, (total_delta - idle_delta) * 100.0 / total_delta)), 2)


def mac_cpu_percent():
    output = run_command(["/usr/bin/top", "-l", "2", "-n", "0"], timeout=8)
    if not output:
        return None
    matches = re.findall(r"([0-9.]+)%\s*idle", output, flags=re.IGNORECASE)
    if not matches:
        return None
    try:
        return round(max(0.0, min(100.0, 100.0 - float(matches[-1]))), 2)
    except ValueError:
        return None


def read_cpu_percent():
    system = platform.system()
    if system == "Windows":
        return windows_cpu_percent()
    if system == "Linux":
        return linux_cpu_percent()
    if system == "Darwin":
        return mac_cpu_percent()
    return None


def memory_stats():
    """Return (total_bytes, used_percent), or (None, None) if unavailable."""
    system = platform.system()
    if system == "Windows":
        return windows_memory()
    if system == "Linux":
        values = {}
        try:
            with open("/proc/meminfo", "r", encoding="utf-8") as stream:
                for line in stream:
                    key, raw = line.split(":", 1)
                    values[key] = int(raw.strip().split()[0]) * 1024
            total = values.get("MemTotal")
            available = values.get("MemAvailable")
            if total and available is not None:
                return total, round(max(0.0, min(100.0, (total - available) * 100.0 / total)), 2)
        except (OSError, ValueError, IndexError):
            pass
        return None, None
    if system == "Darwin":
        total_raw = run_command(["/usr/sbin/sysctl", "-n", "hw.memsize"])
        vm = run_command(["/usr/bin/vm_stat"])
        try:
            total = int(total_raw) if total_raw else 0
            page_match = re.search(r"page size of (\d+) bytes", vm or "")
            page_size = int(page_match.group(1)) if page_match else 0
            page_values = {}
            for line in (vm or "").splitlines():
                match = re.match(r"Pages (free|inactive|speculative|purgeable):\s+(\d+)", line)
                if match:
                    page_values[match.group(1)] = int(match.group(2))
            available_pages = sum(page_values.values())
            if total > 0 and page_size > 0:
                available = min(total, available_pages * page_size)
                return total, round(max(0.0, min(100.0, (total - available) * 100.0 / total)), 2)
        except (ValueError, TypeError):
            pass
    return None, None


def discover_gpu_name():
    system = platform.system()
    if system == "Windows":
        command = shutil.which("powershell") or shutil.which("powershell.exe")
        if command:
            output = run_command([
                command, "-NoProfile", "-NonInteractive", "-Command",
                "Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name"
            ])
            if output:
                return output.splitlines()[0].strip()
    if shutil.which("nvidia-smi"):
        output = run_command(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"])
        if output:
            return output.splitlines()[0].strip()
    return None


def read_windows_gpu_counters():
    if platform.system() != "Windows":
        return None, None
    command = shutil.which("powershell") or shutil.which("powershell.exe")
    if not command:
        return None, None
    engine = run_command([
        command, "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine "
        "| Measure-Object -Property UtilizationPercentage -Maximum "
        "| Select-Object -ExpandProperty Maximum"
    ])
    adapter = run_command([
        command, "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory "
        "| Select-Object Name,DedicatedUsage,SharedUsage,TotalCommitted | ConvertTo-Json -Compress"
    ])
    try:
        engine_value = round(float(engine), 2) if engine is not None else None
    except ValueError:
        engine_value = None
    try:
        data = json.loads(adapter) if adapter else None
        rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else None)
        if rows is not None:
            for row in rows:
                for key in ("DedicatedUsage", "SharedUsage", "TotalCommitted"):
                    value = row.get(key)
                    if isinstance(value, (int, float)):
                        row[key + "_MiB"] = round(value / (1024 ** 2), 2)
    except (ValueError, TypeError):
        rows = None
    return engine_value, rows


def read_nvidia_metrics():
    """Use NVIDIA's documented CLI only when installed; otherwise return no GPU data."""
    executable = shutil.which("nvidia-smi")
    if not executable:
        return {}
    output = run_command([
        executable, "--query-gpu=name,utilization.gpu,memory.total,memory.used,temperature.gpu,power.draw",
        "--format=csv,noheader,nounits"
    ], timeout=8)
    if not output:
        return {}
    rows = []
    for line in output.splitlines():
        parts = [part.strip() for part in line.split(",")]
        if len(parts) != 6:
            continue
        name, util, total, used, temperature, power = parts
        row = {"name": name}
        try:
            row["utilization_percent"] = float(util)
            row["memory_total_mib"] = float(total)
            row["memory_used_mib"] = float(used)
            row["temperature_celsius"] = float(temperature)
            row["power_draw_watts"] = float(power)
        except ValueError:
            pass
        rows.append(row)
    if not rows:
        return {}
    first = rows[0]
    result = {"gpu_adapter_memory": rows}
    for source, target in (
        ("utilization_percent", "gpu_utilization_percent"),
        ("temperature_celsius", "gpu_temperature_celsius"),
        ("power_draw_watts", "gpu_power_draw_watts"),
    ):
        if isinstance(first.get(source), (int, float)):
            result[target] = round(first[source], 2)
    total = first.get("memory_total_mib")
    used = first.get("memory_used_mib")
    if isinstance(total, (int, float)) and total > 0 and isinstance(used, (int, float)):
        result["vram_utilization_percent"] = round(max(0.0, min(100.0, used * 100.0 / total)), 2)
    return result


def discover_hardware():
    total_memory, _ = memory_stats()
    memory_label = f"{round(total_memory / (1024 ** 3), 1)} GB RAM" if total_memory else None
    cpu = platform.processor() or platform.machine() or "CPU information unavailable"
    gpu = discover_gpu_name()
    parts = [part for part in (cpu, gpu, memory_label) if part]
    return {
        "node_id": os.environ.get("ECOVOLT_NODE_ID") or ECOVOLT_NODE_ID or input("EcoVolt Node ID: ").strip() or socket.gethostname(),
        "hardware_type": ", ".join(parts),
        "os": platform.platform(),
        "cpu_cores": None,
        "cpu_threads": os.cpu_count(),
    }


def read_metrics():
    _, ram_percent = memory_stats()
    gpu_engine, gpu_memory = read_windows_gpu_counters()
    metrics = {
        "cpu_utilization_percent": read_cpu_percent(),
        "ram_utilization_percent": ram_percent,
        "gpu_engine_peak_utilization_percent": gpu_engine,
        "gpu_adapter_memory": gpu_memory,
        "gpu_temperature_celsius": None,
        "gpu_utilization_percent": None,
        "vram_utilization_percent": None,
        "gpu_power_draw_watts": None,
        "sensor_note": "Only supported, measured sensors are reported. Unsupported sensors remain null."
    }
    metrics.update(read_nvidia_metrics())
    return metrics


def send_packet(token, hardware):
    payload = {
        "node_id": hardware["node_id"],
        "hardware_type": hardware["hardware_type"],
        "facility_type": "compute_node",
        "metrics": read_metrics()
    }
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": "Bearer " + token.strip()
    }
    request = urllib.request.Request(
        ECOVOLT_ENDPOINT,
        data=json.dumps(payload, allow_nan=False).encode("utf-8"),
        headers=headers,
        method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            result = json.loads(response.read().decode("utf-8"))
            print("[EcoVolt] HTTP", response.status, "|", result.get("node_id"), "|", result.get("last_updated"))
            return True
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        print("[EcoVolt] HTTP", error.code, "|", detail[:500])
        if error.code in (401, 403):
            raise SystemExit("Agent credential rejected. Check that this node ID matches its active Script Hub credential.")
        return False
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        print("[EcoVolt] Network error:", str(error)[:300])
        return False
    except (ValueError, json.JSONDecodeError) as error:
        print("[EcoVolt] Invalid server response:", str(error)[:300])
        return False


def main():
    print("=== EcoVolt Customer Telemetry Agent ===")
    print("Platform:", platform.platform())
    print("Python:", platform.python_version())
    print("No third-party Python packages are required.")
    token = os.environ.get("ECOVOLT_AGENT_TOKEN") or getpass.getpass("Paste your private EcoVolt node credential: ").strip()
    if not token:
        raise SystemExit("Missing agent credential.")
    hardware = discover_hardware()
    if not hardware["node_id"]:
        raise SystemExit("Node ID is required.")
    print("Node:", hardware["node_id"])
    print("Hardware:", hardware["hardware_type"])
    print("Endpoint:", ECOVOLT_ENDPOINT)
    print("Monitoring only. No persistence, privilege escalation, security-policy changes, or hardware control.")
    while True:
        try:
            send_packet(token, hardware)
            time.sleep(INTERVAL_SECONDS)
        except KeyboardInterrupt:
            print("\nEcoVolt agent stopped.")
            break


if __name__ == "__main__":
    main()
