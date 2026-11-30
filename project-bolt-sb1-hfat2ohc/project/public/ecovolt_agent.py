#!/usr/bin/env python3
"""EcoVolt Windows customer agent with per-user DPAPI credential storage."""
import ctypes
from ctypes import wintypes
import json
import logging
import os
from pathlib import Path
import platform
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

import psutil

ECOVOLT_ENDPOINT = "https://ecovoltofficial.in/api/telemetry"  # Fixed trusted HTTPS destination; never accept an environment override.
ECOVOLT_NODE_ID = ""  # Compatibility marker used by the existing dashboard Script Hub.
INTERVAL_SECONDS = max(5, int(os.environ.get("ECOVOLT_INTERVAL_SECONDS", "5")))
APP_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "EcoVolt"
TOKEN_FILE = APP_DIR / "agent-token.bin"
LOG_FILE = APP_DIR / "agent.log"
TASK_NAME = "EcoVoltCustomerTelemetry"
APP_EXE = APP_DIR / "EcoVoltAgent.exe"
APP_SCRIPT = APP_DIR / "ecovolt_agent.py"


def configure_logging():
    APP_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        filename=str(LOG_FILE), level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        encoding="utf-8"
    )


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


def _blob(data):
    buffer = ctypes.create_string_buffer(data)
    return DATA_BLOB(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_byte))), buffer


def dpapi_protect(plaintext):
    if os.name != "nt":
        raise RuntimeError("The EcoVolt installer is supported on Windows only.")
    source, keepalive = _blob(plaintext)
    output = DATA_BLOB()
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    protect = crypt32.CryptProtectData
    protect.argtypes = [
        ctypes.POINTER(DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(DATA_BLOB),
        ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB)
    ]
    protect.restype = wintypes.BOOL
    if not protect(
        ctypes.byref(source), "EcoVolt device credential", None, None, None, 0,
        ctypes.byref(output)
    ):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(output.pbData, output.cbData)
    finally:
        local_free = ctypes.WinDLL("kernel32", use_last_error=True).LocalFree
        local_free.argtypes = [ctypes.c_void_p]
        local_free.restype = ctypes.c_void_p
        local_free(ctypes.cast(output.pbData, ctypes.c_void_p))


def dpapi_unprotect(ciphertext):
    if os.name != "nt":
        raise RuntimeError("DPAPI credentials can only be opened on Windows.")
    source, keepalive = _blob(ciphertext)
    output = DATA_BLOB()
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    unprotect = crypt32.CryptUnprotectData
    unprotect.argtypes = [
        ctypes.POINTER(DATA_BLOB), ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(DATA_BLOB), ctypes.c_void_p, ctypes.c_void_p,
        wintypes.DWORD, ctypes.POINTER(DATA_BLOB)
    ]
    unprotect.restype = wintypes.BOOL
    if not unprotect(
        ctypes.byref(source), None, None, None, None, 0, ctypes.byref(output)
    ):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(output.pbData, output.cbData).decode("utf-8")
    finally:
        local_free = ctypes.WinDLL("kernel32", use_last_error=True).LocalFree
        local_free.argtypes = [ctypes.c_void_p]
        local_free.restype = ctypes.c_void_p
        local_free(ctypes.cast(output.pbData, ctypes.c_void_p))


def run_powershell(command):
    if platform.system() != "Windows":
        return None
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", command],
            capture_output=True, text=True, timeout=8, check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        logging.exception("Hardware discovery command failed")
    return None


def discover_hardware(node_id):
    cpu = platform.processor() or platform.machine()
    gpu = run_powershell(
        "Get-CimInstance Win32_VideoController | "
        "Select-Object -First 1 -ExpandProperty Name"
    )
    return {
        "node_id": node_id or socket.gethostname(),
        "hardware_type": ", ".join(part for part in [
            cpu, gpu, f"{round(psutil.virtual_memory().total / (1024 ** 3), 1)} GB RAM"
        ] if part),
    }


def read_gpu_engine_peak():
    raw = run_powershell(
        "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine "
        "| Measure-Object -Property UtilizationPercentage -Maximum "
        "| Select-Object -ExpandProperty Maximum"
    )
    try:
        return round(float(raw), 2) if raw is not None else None
    except (ValueError, TypeError):
        return None


def read_gpu_adapter_memory():
    raw = run_powershell(
        "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory "
        "| Select-Object Name,DedicatedUsage,SharedUsage,TotalCommitted "
        "| ConvertTo-Json -Compress"
    )
    if not raw:
        return None
    try:
        data = json.loads(raw)
        rows = data if isinstance(data, list) else [data]
        for row in rows:
            for key in ("DedicatedUsage", "SharedUsage", "TotalCommitted"):
                value = row.get(key)
                if isinstance(value, (int, float)):
                    row[key + "_MiB"] = round(value / (1024 ** 2), 2)
        return rows
    except (ValueError, TypeError):
        return None


def read_metrics():
    return {
        "cpu_utilization_percent": psutil.cpu_percent(interval=1),
        "ram_utilization_percent": psutil.virtual_memory().percent,
        "gpu_engine_peak_utilization_percent": read_gpu_engine_peak(),
        "gpu_adapter_memory": read_gpu_adapter_memory(),
        "gpu_temperature_celsius": None,
        "gpu_utilization_percent": None,
        "vram_utilization_percent": None,
        "gpu_power_draw_watts": None,
        "sensor_note": "GPU temperature, total utilization, VRAM percentage and power are null unless a supported vendor sensor is added."
    }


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
        "Authorization": "Bearer " + token
    }
    # Optional Preview-only bypass; never embed this value in the installer.
    vercel_bypass_secret = os.environ.get("ECOVOLT_VERCEL_BYPASS_SECRET", "").strip()
    if vercel_bypass_secret:
        headers["x-vercel-protection-bypass"] = vercel_bypass_secret
    request = urllib.request.Request(
        ECOVOLT_ENDPOINT,
        data=json.dumps(payload, allow_nan=False).encode("utf-8"),
        headers=headers,
        method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            result = json.loads(response.read().decode("utf-8"))
            logging.info("Telemetry accepted: HTTP %s, node=%s, updated=%s",
                         response.status, result.get("node_id"), result.get("last_updated"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        logging.error("Telemetry HTTP %s: %s", error.code, detail[:1000])
        if error.code in (401, 403):
            raise RuntimeError("EcoVolt rejected this device credential. Reconnect the device from your EcoVolt account.")
        if error.code == 400:
            raise RuntimeError("EcoVolt rejected the telemetry payload (HTTP 400). Check agent compatibility.")
    except (urllib.error.URLError, TimeoutError) as error:
        logging.warning("Network error; will retry: %s", error)


def install_task():
    if getattr(sys, "frozen", False):
        command = f'"{APP_EXE}" --run'
    else:
        command = f'"{sys.executable}" "{APP_SCRIPT}" --run'
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.run(
        ["schtasks", "/Create", "/TN", TASK_NAME, "/SC", "ONLOGON",
         "/TR", command, "/RL", "LIMITED", "/F"],
        check=True, capture_output=True, text=True, creationflags=flags
    )
    subprocess.run(
        ["schtasks", "/Run", "/TN", TASK_NAME],
        check=True, capture_output=True, text=True, creationflags=flags
    )


def uninstall():
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.run(
        ["schtasks", "/End", "/TN", TASK_NAME],
        check=False, capture_output=True, text=True, creationflags=flags
    )
    deletion = subprocess.run(
        ["schtasks", "/Delete", "/TN", TASK_NAME, "/F"],
        check=False, capture_output=True, text=True, creationflags=flags
    )
    if deletion.returncode != 0:
        query = subprocess.run(
            ["schtasks", "/Query", "/TN", TASK_NAME],
            check=False, capture_output=True, text=True, creationflags=flags
        )
        if query.returncode == 0:
            raise RuntimeError("Windows could not remove the EcoVolt scheduled task.")
    try:
        TOKEN_FILE.unlink(missing_ok=True)
        (APP_DIR / "node-id.txt").unlink(missing_ok=True)
    except OSError:
        logging.exception("Could not remove local credential file")
        raise
    return True


def setup_window():
    import tkinter as tk
    from tkinter import messagebox

    root = tk.Tk()
    root.title("EcoVolt Device Setup")
    root.geometry("470x330")
    root.resizable(False, False)
    root.configure(bg="#101820")

    tk.Label(root, text="ECOVOLT", fg="#62e6b5", bg="#101820",
             font=("Segoe UI", 18, "bold")).pack(pady=(18, 2))
    tk.Label(root, text="Secure device onboarding", fg="white", bg="#101820",
             font=("Segoe UI", 11)).pack(pady=(0, 14))

    form = tk.Frame(root, bg="#101820")
    form.pack(fill="x", padx=30)
    tk.Label(form, text="Device / Node ID", fg="white", bg="#101820").pack(anchor="w")
    node_entry = tk.Entry(form, font=("Segoe UI", 10))
    node_entry.insert(0, os.environ.get("ECOVOLT_NODE_ID") or ECOVOLT_NODE_ID)
    node_entry.pack(fill="x", pady=(4, 12), ipady=5)
    tk.Label(form, text="One-time device token", fg="white", bg="#101820").pack(anchor="w")
    token_entry = tk.Entry(form, show="•", font=("Segoe UI", 10))
    token_entry.pack(fill="x", pady=(4, 6), ipady=5)

    status = "Existing encrypted credential found" if TOKEN_FILE.exists() else "Your token will be encrypted locally."
    tk.Label(root, text=status, fg="#9aa8b4", bg="#101820",
             font=("Segoe UI", 8)).pack(pady=(4, 8))

    def do_install():
        node_id = node_entry.get().strip()
        token = token_entry.get().strip()
        if not node_id or not token:
            messagebox.showerror("Missing details", "Enter both the Node ID and one-time token.")
            return
        if len(node_id) > 120 or any(ord(c) < 32 for c in node_id):
            messagebox.showerror("Invalid Node ID", "Use a valid device ID (maximum 120 characters).")
            return
        try:
            APP_DIR.mkdir(parents=True, exist_ok=True)
            if getattr(sys, "frozen", False):
                source_exe = Path(sys.executable)
                if source_exe.resolve() != APP_EXE.resolve():
                    shutil.copy2(source_exe, APP_EXE)
            else:
                source_script = Path(__file__).resolve()
                if source_script != APP_SCRIPT.resolve():
                    shutil.copy2(source_script, APP_SCRIPT)
            encrypted = dpapi_protect(token.encode("utf-8"))
            node_file = APP_DIR / "node-id.txt"
            old_value = TOKEN_FILE.read_bytes() if TOKEN_FILE.exists() else None
            old_node_id = node_file.read_text(encoding="utf-8") if node_file.exists() else None
            task_query = subprocess.run(
                ["schtasks", "/Query", "/TN", TASK_NAME],
                check=False, capture_output=True, text=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
            )
            task_existed = task_query.returncode == 0
            temporary_token_file = TOKEN_FILE.with_suffix(".tmp")
            try:
                # Stop the old task only inside the rollback-protected section.
                subprocess.run(
                    ["schtasks", "/End", "/TN", TASK_NAME],
                    check=False, capture_output=True, text=True,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
                )
                temporary_token_file.write_bytes(encrypted)
                temporary_token_file.replace(TOKEN_FILE)
                node_file.write_text(node_id, encoding="utf-8")
                install_task()
            except Exception:
                if old_value is None:
                    TOKEN_FILE.unlink(missing_ok=True)
                else:
                    TOKEN_FILE.write_bytes(old_value)
                if old_node_id is None:
                    node_file.unlink(missing_ok=True)
                else:
                    node_file.write_text(old_node_id, encoding="utf-8")
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                if task_existed:
                    subprocess.run(
                        ["schtasks", "/Run", "/TN", TASK_NAME],
                        check=False, capture_output=True, text=True, creationflags=flags
                    )
                else:
                    subprocess.run(
                        ["schtasks", "/Delete", "/TN", TASK_NAME, "/F"],
                        check=False, capture_output=True, text=True, creationflags=flags
                    )
                raise
            token_entry.delete(0, tk.END)
            messagebox.showinfo(
                "EcoVolt connected",
                "Setup completed. Your token is encrypted for this Windows account. "
                "The monitoring agent launch was requested and it will run at future sign-ins. " "Verify that this device appears LIVE in your EcoVolt dashboard."
            )
        except Exception as error:
            messagebox.showerror("Setup failed", f"EcoVolt could not finish setup:\n{error}")

    def do_uninstall():
        if not messagebox.askyesno(
            "Remove EcoVolt device",
            "Stop automatic telemetry and delete this device's locally stored encrypted credential?"
        ):
            return
        try:
            uninstall()
            messagebox.showinfo("Device disconnected", "The scheduled agent and local credential were removed.")
        except Exception as error:
            messagebox.showerror("Uninstall failed", str(error))

    buttons = tk.Frame(root, bg="#101820")
    buttons.pack(pady=8)
    tk.Button(buttons, text="Connect device", command=do_install,
              bg="#62e6b5", fg="#101820", relief="flat",
              font=("Segoe UI", 10, "bold"), padx=18, pady=8).pack(side="left", padx=5)
    tk.Button(buttons, text="Disconnect", command=do_uninstall,
              bg="#263542", fg="white", relief="flat",
              font=("Segoe UI", 10), padx=14, pady=8).pack(side="left", padx=5)
    tk.Label(root, text="Monitoring only • No hardware control • Runs after user sign-in",
             fg="#82919d", bg="#101820", font=("Segoe UI", 8)).pack(side="bottom", pady=12)
    root.mainloop()


def run_agent():
    configure_logging()
    if not TOKEN_FILE.exists():
        logging.error("No encrypted credential found. Run the installer setup first.")
        return 2
    try:
        token = dpapi_unprotect(TOKEN_FILE.read_bytes())
        node_id = (APP_DIR / "node-id.txt").read_text(encoding="utf-8").strip()
        if not token or not node_id:
            raise RuntimeError("Local device configuration is incomplete.")
        hardware = discover_hardware(node_id)
        logging.info("Agent started for node=%s; monitoring only.", node_id)
        while True:
            send_packet(token, hardware)
            time.sleep(INTERVAL_SECONDS)
    except Exception as error:
        logging.exception("Agent stopped: %s", error)
        return 1


def main():
    if os.name != "nt":
        raise SystemExit("The packaged EcoVolt installer is for Windows only.")
    if "--run" in sys.argv:
        return run_agent()
    configure_logging()
    setup_window()
    return 0


if __name__ == "__main__":
    raise SystemExit(main() or 0)
