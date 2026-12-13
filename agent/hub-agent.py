#!/usr/bin/env python3
"""hub-agent: posila stav domaciho serveru do hubu (modul Servery, /private/servery).

Spousti ho systemd timer kazdych 5 minut. Jen cte: nic nerestartuje, nespousti
`apt update` ani nic neinstaluje. Do hubu posila jen pole z pevneho seznamu, zadne
promenne prostredi kontejneru, prikazove radky ani obsah logu.

Pouziti:
  hub-agent.py                 sebere stav a posle ho
  hub-agent.py --dry-run       jen vypise report (JSON), nic neposle
  hub-agent.py --config CESTA  jiny config (vychozi /etc/hub-agent/config.json)

Jen standardni knihovna Pythonu 3 (Debian, Raspberry Pi OS, Proxmox).
Navrh: docs/superpowers/specs/2026-11-29-homeserver-admin-design.md
"""
import argparse
import datetime as dt
import glob
import json
import os
import random
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

AGENT_VERSION = "0.1.3"
DEFAULT_CONFIG = "/etc/hub-agent/config.json"
STATE_DIR = "/var/lib/hub-agent"
CACHE_FILE = os.path.join(STATE_DIR, "cache.json")

SMART_EVERY_S = 3600
IMAGES_EVERY_S = 6 * 3600
OCC_SLOW_EVERY_S = 6 * 3600

errors = []  # kratke popisy toho, co se nepodarilo sebrat (jde do reportu)


def note_error(where, exc):
    errors.append(f"{where}: {str(exc)[:160]}")


def now_iso():
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def iso_from_ts(ts):
    if not ts:
        return None
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def run(cmd, timeout=30, check=False):
    """Spusti prikaz bez shellu; vrati (exit code, stdout). Chybejici prikaz = (127, '')."""
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           env={**os.environ, "LC_ALL": "C", "LANG": "C"})
    except FileNotFoundError:
        return 127, ""
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{cmd[0]} timeout")
    if check and p.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd[:3])} exit {p.returncode}: {p.stderr.strip()[:120]}")
    return p.returncode, p.stdout


def run_json(cmd, timeout=30):
    _, out = run(cmd, timeout=timeout, check=True)
    return json.loads(out) if out.strip() else None


def read(path, default=None):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return default


def load_cache():
    try:
        with open(CACHE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_cache(cache):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = CACHE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cache, f)
        os.replace(tmp, CACHE_FILE)
    except OSError as e:
        note_error("cache", e)


# ---------------------------------------------------------------------------
# System
# ---------------------------------------------------------------------------

def version_key(v):
    return tuple(int(x) for x in re.findall(r"\d+", v)[:4])


KVER_RE = re.compile(r"^\d+\.\d+(?:\.\d+)?(?:-\d+)?")


def kernel_info():
    running = os.uname().release
    flavor = KVER_RE.sub("", running)
    latest = running
    try:
        for d in os.listdir("/lib/modules"):
            if KVER_RE.sub("", d) == flavor and KVER_RE.match(d) and version_key(d) > version_key(latest):
                latest = d
    except OSError:
        pass
    return running, latest


def os_release():
    info = {}
    for line in (read("/etc/os-release") or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            info[k] = v.strip().strip('"')
    pve = None
    if shutil.which("pveversion"):
        _, out = run(["pveversion"])
        m = re.search(r"pve-manager/([\d.]+)", out)
        if m:
            pve = m.group(1)
    name = f"Proxmox VE {pve}" if pve else info.get("PRETTY_NAME", "Linux")
    return name, info.get("ID"), info.get("VERSION_ID")


def cpu_temp():
    best = None
    for zone in glob.glob("/sys/class/thermal/thermal_zone*"):
        typ = (read(zone + "/type") or "").strip()
        if typ in ("x86_pkg_temp", "cpu-thermal", "cpu_thermal", "soc_thermal"):
            t = read(zone + "/temp")
            if t and t.strip().lstrip("-").isdigit():
                val = int(t) / 1000
                best = val if best is None else max(best, val)
    if best is None:
        for hw in glob.glob("/sys/class/hwmon/hwmon*"):
            if (read(hw + "/name") or "").strip() in ("coretemp", "k10temp", "zenpower"):
                vals = []
                for f in glob.glob(hw + "/temp*_input"):
                    t = read(f)
                    if t and t.strip().isdigit():
                        vals.append(int(t) / 1000)
                if vals:
                    best = max(vals)
    return round(best, 1) if best is not None else None


def meminfo():
    m = {}
    for line in (read("/proc/meminfo") or "").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            m[parts[0].rstrip(":")] = int(parts[1]) * 1024
    return m


def root_readonly():
    for line in (read("/proc/mounts") or "").splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[1] == "/":
            return "ro" in parts[3].split(",")
    return None


def pi_throttled():
    if not shutil.which("vcgencmd"):
        return None
    code, out = run(["vcgencmd", "get_throttled"])
    m = re.search(r"0x([0-9a-fA-F]+)", out)
    if code != 0 or not m:
        return None
    v = int(m.group(1), 16)
    # bity: 0 podpětí, 1 omezená frekvence, 2 škrcení, 3 měkký teplotní limit;
    # +16 totéž „od startu“. Teplotní limit není podpětí, hlásí se zvlášť.
    return {
        "raw": hex(v),
        "undervolt_now": bool(v & 0x1),
        "throttled_now": bool(v & 0x6),
        "softtemp_now": bool(v & 0x8),
        "undervolt_boot": bool(v & 0x10000),
        "throttled_boot": bool(v & 0x60000),
        "softtemp_boot": bool(v & 0x80000),
    }


def load_avg():
    """Load stroje. V LXC None: /proc/loadavg tam ukazuje load celého hostitele
    a s počtem jader kontejneru se poměřovat nedá. Hostitel ho hlásí sám."""
    if (read("/run/systemd/container") or "").strip() == "lxc":
        return None
    return [float(x) for x in (read("/proc/loadavg") or "0 0 0").split()[:3]]


def collect_system():
    name, os_id, os_ver = os_release()
    running, latest = kernel_info()
    mem = meminfo()
    up = read("/proc/uptime")
    reboot_flag = os.path.exists("/var/run/reboot-required") or os.path.exists("/run/reboot-required")
    return {
        "os": name,
        "os_id": os_id,
        "os_version_id": os_ver,
        "kernel": running,
        "kernel_latest": latest,
        "reboot_required": reboot_flag or latest != running,
        "uptime_s": int(float(up.split()[0])) if up else None,
        "load": load_avg(),
        "cpus": os.cpu_count(),
        "mem": {"total": mem.get("MemTotal"), "available": mem.get("MemAvailable")},
        "swap": {"total": mem.get("SwapTotal"), "free": mem.get("SwapFree")},
        "temp_c": cpu_temp(),
        "root_ro": root_readonly(),
        "throttled": pi_throttled(),
    }


# ---------------------------------------------------------------------------
# Sluzby: systemd, Docker, HTTP, DNS, pripojene svazky, cerstvost souboru
# ---------------------------------------------------------------------------

def systemd_units(names):
    services = []
    seen = set()
    for name in names:
        unit = name if "." in name else name + ".service"
        code, out = run(["systemctl", "show", unit, "--timestamp=unix",
                         "-p", "Id,LoadState,ActiveState,SubState,ActiveEnterTimestamp,NRestarts"])
        props = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
        since = props.get("ActiveEnterTimestamp", "").lstrip("@")
        services.append({
            "type": "systemd",
            "name": name.replace(".service", ""),
            "state": props.get("ActiveState") if props.get("LoadState") != "not-found" else "not-found",
            "sub": props.get("SubState"),
            "since": iso_from_ts(int(since)) if since.isdigit() and since != "0" else None,
            "restarts": int(props["NRestarts"]) if props.get("NRestarts", "").isdigit() else None,
        })
        seen.add(unit)
    # a navic vsechny jednotky ve stavu failed
    _, out = run(["systemctl", "list-units", "--state=failed", "--plain", "--no-legend", "--no-pager"])
    for line in out.splitlines():
        parts = line.split()
        if parts and parts[0] not in seen:
            services.append({"type": "systemd", "name": parts[0].replace(".service", ""), "state": "failed",
                             "sub": "failed", "since": None, "restarts": None})
    return services


IMAGE_ACCEPT = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
])


def split_image(ref):
    ref = ref.split("@", 1)[0]
    name, tag = ref, "latest"
    if ":" in ref.rsplit("/", 1)[-1]:
        name, tag = ref.rsplit(":", 1)
    parts = name.split("/")
    if len(parts) > 1 and ("." in parts[0] or ":" in parts[0] or parts[0] == "localhost"):
        registry, repo = parts[0], "/".join(parts[1:])
    else:
        registry, repo = "registry-1.docker.io", name if len(parts) > 1 else "library/" + name
    if registry == "docker.io":
        registry = "registry-1.docker.io"
    return registry, repo, tag


def remote_digest(ref):
    registry, repo, tag = split_image(ref)
    url = f"https://{registry}/v2/{repo}/manifests/{tag}"
    headers = {"Accept": IMAGE_ACCEPT, "User-Agent": f"hub-agent/{AGENT_VERSION}"}
    for _ in range(2):
        req = urllib.request.Request(url, method="HEAD", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.headers.get("Docker-Content-Digest")
        except urllib.error.HTTPError as e:
            auth = e.headers.get("WWW-Authenticate", "")
            if e.code != 401 or not auth.lower().startswith("bearer") or "Authorization" in headers:
                raise
            params = dict(re.findall(r'(\w+)="([^"]*)"', auth))
            q = urllib.parse.urlencode({k: v for k, v in params.items() if k in ("service", "scope")})
            with urllib.request.urlopen(f"{params['realm']}?{q}", timeout=10) as r:
                tok = json.load(r)
            headers["Authorization"] = "Bearer " + (tok.get("token") or tok.get("access_token"))
    return None


def docker_containers(cache):
    if not shutil.which("docker"):
        return []
    code, out = run(["docker", "ps", "-a", "-q", "--no-trunc"])
    if code != 0:
        raise RuntimeError("docker ps selhal")
    ids = out.split()
    if not ids:
        return []
    info = run_json(["docker", "inspect"] + ids)
    image_ids = sorted({c["Image"] for c in info})
    images = {i["Id"]: i for i in (run_json(["docker", "image", "inspect"] + image_ids) or [])}
    img_cache = cache.setdefault("images", {})
    services = []
    for c in info:
        # jednorázové úlohy (docker run --rm, docker compose run) nejsou služby:
        # po doběhnutí zmizí a hub by hlásil „služba zmizela"
        labels = c.get("Config", {}).get("Labels") or {}
        if (c.get("HostConfig") or {}).get("AutoRemove") or labels.get("com.docker.compose.oneoff") == "True":
            continue
        st = c.get("State", {})
        ref = c.get("Config", {}).get("Image", "")
        local = images.get(c["Image"], {})
        digests = {d.split("@", 1)[1] for d in local.get("RepoDigests", []) if "@" in d}
        update = None
        if digests and not ref.startswith("sha256:"):
            entry = img_cache.get(ref)
            if not entry or time.time() - entry.get("checked", 0) > IMAGES_EVERY_S:
                try:
                    entry = {"checked": time.time(), "digest": remote_digest(ref)}
                except Exception as e:  # registry nedostupna, rate limit...
                    entry = {"checked": time.time() - IMAGES_EVERY_S + 1800, "digest": None}
                    note_error(f"image {ref}", e)
                img_cache[ref] = entry
            if entry.get("digest"):
                update = entry["digest"] not in digests
        started = st.get("StartedAt", "")
        services.append({
            "type": "docker",
            "name": c.get("Name", "").lstrip("/"),
            "state": st.get("Status"),
            "exit_code": st.get("ExitCode"),
            "health": (st.get("Health") or {}).get("Status"),
            "since": started[:19] + "Z" if started and not started.startswith("0001") else None,
            "restarts": c.get("RestartCount"),
            "image": ref[:120],
            "image_update": update,
        })
    return services


def http_check(chk):
    t0 = time.time()
    res = {"type": "http", "name": chk["name"], "link": chk.get("link")}
    try:
        req = urllib.request.Request(chk["url"], headers={"User-Agent": f"hub-agent/{AGENT_VERSION}",
                                                          **chk.get("headers", {})})
        with urllib.request.urlopen(req, timeout=chk.get("timeout", 5)) as r:
            body = r.read(65536).decode("utf-8", "replace")
            res["code"] = r.status
    except urllib.error.HTTPError as e:
        res["code"] = e.code
        body = ""
    except Exception as e:
        res.update(state="down", error=str(getattr(e, "reason", e))[:120], ms=int((time.time() - t0) * 1000))
        return res
    res["ms"] = int((time.time() - t0) * 1000)
    ok = 200 <= res["code"] < 400
    if ok and chk.get("expect") is not None and chk["expect"] not in body:
        ok = False
        res["error"] = "neocekavana odpoved"
    res["state"] = "up" if ok else "down"
    return res


def dns_check(chk):
    t0 = time.time()
    res = {"type": "dns", "name": chk["name"], "link": chk.get("link")}
    qid = random.randint(0, 0xFFFF)
    qname = b"".join(bytes([len(p)]) + p.encode() for p in chk.get("query", "mmaly.cz").split(".")) + b"\0"
    packet = struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0) + qname + struct.pack(">HH", 1, 1)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(chk.get("timeout", 2))
            s.sendto(packet, (chk["server"], 53))
            data, _ = s.recvfrom(4096)
        rid, flags, _, an = struct.unpack(">HHHH", data[:8])
        rcode = flags & 0xF
        res["ms"] = int((time.time() - t0) * 1000)
        ok = rid == qid and rcode == 0 and an > 0
        res["state"] = "up" if ok else "down"
        if not ok:
            res["error"] = f"rcode {rcode}, odpovedi {an}"
    except Exception as e:
        res.update(state="down", error=str(e)[:120], ms=int((time.time() - t0) * 1000))
    return res


def mount_checks(paths):
    return [{"type": "mount", "name": p, "state": "up" if os.path.ismount(p) else "down"} for p in paths]


def freshness(items):
    out = []
    for it in items:
        try:
            age = (time.time() - os.path.getmtime(it["path"])) / 3600
            out.append({"name": it["name"], "age_h": round(age, 1), "max_h": it["max_hours"]})
        except OSError:
            out.append({"name": it["name"], "age_h": None, "max_h": it["max_hours"], "missing": True})
    return out


# ---------------------------------------------------------------------------
# Aktualizace
# ---------------------------------------------------------------------------

def apt_updates():
    if not shutil.which("apt"):
        return None
    _, out = run(["apt", "list", "--upgradable"], timeout=60)
    pkgs = []
    for line in out.splitlines():
        m = re.match(r"^(\S+?)/(\S+)\s+(\S+)\s+\S+\s+\[upgradable from: (\S+)\]", line)
        if m:
            pkgs.append({"name": m.group(1), "to": m.group(3), "from": m.group(4),
                         "security": "-security" in m.group(2) or "security" in m.group(2).split(",")[0]})
    newest = 0
    for f in glob.glob("/var/lib/apt/lists/*"):
        if os.path.isfile(f) and not f.endswith("lock"):
            newest = max(newest, os.path.getmtime(f))
    return {
        "total": len(pkgs),
        "security": sum(1 for p in pkgs if p["security"]),
        "lists_age_h": round((time.time() - newest) / 3600, 1) if newest else None,
        "packages": pkgs[:150],
    }


# ---------------------------------------------------------------------------
# Disky: filesystemy, SMART
# ---------------------------------------------------------------------------

SKIP_FS = {"tmpfs", "devtmpfs", "overlay", "squashfs", "efivarfs", "ramfs", "fuse.lxcfs", "nsfs"}


def filesystems():
    _, out = run(["df", "-PT", "-B1"])
    _, iout = run(["df", "-Pi"])
    inodes = {}
    for line in iout.splitlines()[1:]:
        p = line.split()
        if len(p) >= 6 and p[4].endswith("%"):
            inodes[p[5]] = int(p[4].rstrip("%")) if p[4] != "-%" else None
    res = []
    for line in out.splitlines()[1:]:
        p = line.split()
        if len(p) < 7 or p[1] in SKIP_FS or p[1].startswith("fuse") and p[1] != "fuse.zfs":
            continue
        mount = " ".join(p[6:])
        # ZFS datasety hlásí Proxmox přes pooly; kořen kontejneru (LXC na ZFS subvolu) ale hlídat
        if p[1] == "zfs" and mount != "/":
            continue
        if mount.startswith(("/run", "/dev", "/sys", "/proc", "/var/lib/docker", "/boot/efi")):
            continue
        res.append({"mount": mount, "fs": p[1], "size": int(p[2]), "used": int(p[3]), "inodes_pct": inodes.get(mount)})
    return res[:30]


ATA_ATTRS = {5: "realloc", 197: "pending", 198: "offline_unc", 199: "crc"}


def smart_disks(cache):
    if not shutil.which("smartctl"):
        return None
    sc = cache.setdefault("smart", {})
    if sc.get("checked") and time.time() - sc["checked"] < SMART_EVERY_S:
        return sc.get("disks")
    _, out = run(["smartctl", "--scan-open"])
    disks = []
    prev = {d["dev"]: d for d in (sc.get("disks") or [])}
    for line in out.splitlines():
        m = re.match(r"^(/dev/\S+)\s+-d\s+(\S+)", line)
        if not m:
            continue
        dev, dtype = m.group(1), m.group(2)
        code, sout = run(["smartctl", "--json", "-a", "-n", "standby", "-d", dtype, dev], timeout=60)
        try:
            j = json.loads(sout)
        except ValueError:
            disks.append({"dev": dev, "error": "smartctl bez JSON"})
            continue
        msgs = " ".join(m.get("string", "") for m in j.get("smartctl", {}).get("messages", []))
        if "STANDBY" in msgs.upper() and dev in prev:
            disks.append({**prev[dev], "standby": True})
            continue
        kind = "nvme" if "nvme" in dtype or "nvme" in dev else ("hdd" if j.get("rotation_rate", 0) else "ssd")
        smart = {
            "passed": j.get("smart_status", {}).get("passed"),
            "temp_c": j.get("temperature", {}).get("current"),
            "power_on_h": j.get("power_on_time", {}).get("hours"),
        }
        for a in j.get("ata_smart_attributes", {}).get("table", []):
            if a.get("id") in ATA_ATTRS:
                smart[ATA_ATTRS[a["id"]]] = a.get("raw", {}).get("value")
        nv = j.get("nvme_smart_health_information_log")
        if nv:
            smart.update(wear_pct=nv.get("percentage_used"), media_errors=nv.get("media_errors"),
                         critical_warning=nv.get("critical_warning"))
        disks.append({
            "dev": dev,
            "model": (j.get("model_name") or j.get("model_family") or "")[:60],
            "kind": kind,
            "size": j.get("user_capacity", {}).get("bytes") or j.get("nvme_total_capacity"),
            "smart": smart,
        })
    sc.update(checked=time.time(), disks=disks)
    return disks


# ---------------------------------------------------------------------------
# Proxmox host
# ---------------------------------------------------------------------------

def proxmox(cfg):
    node = socket.gethostname().split(".")[0]
    res = {}
    vms = run_json(["pvesh", "get", "/cluster/resources", "--type", "vm", "--output-format", "json"]) or []
    storages = run_json(["pvesh", "get", f"/nodes/{node}/storage", "--output-format", "json"]) or []
    # posledni zaloha kazde VM ze vsech uloziste se zalohami
    last_backup = {}
    for s in storages:
        if "backup" in (s.get("content") or "") and s.get("active"):
            try:
                items = run_json(["pvesh", "get", f"/nodes/{node}/storage/{s['storage']}/content",
                                  "--content", "backup", "--output-format", "json"]) or []
            except Exception as e:
                note_error(f"zalohy {s['storage']}", e)
                continue
            for it in items:
                vmid = it.get("vmid")
                if vmid is not None and it.get("ctime", 0) > last_backup.get(vmid, 0):
                    last_backup[vmid] = it["ctime"]
    guests = []
    for v in vms:
        if v.get("template"):
            continue
        onboot = None
        try:
            conf = run_json(["pvesh", "get", f"/nodes/{v['node']}/{v['type']}/{v['vmid']}/config",
                             "--output-format", "json"]) or {}
            onboot = bool(int(conf.get("onboot", 0)))
        except Exception as e:
            note_error(f"config {v['vmid']}", e)
        guests.append({
            "vmid": v["vmid"], "type": v["type"], "name": v.get("name"), "status": v.get("status"),
            "onboot": onboot, "uptime_s": v.get("uptime"), "cpu": round(v.get("cpu", 0) * 100, 1),
            "cpus": v.get("maxcpu"), "mem": v.get("mem"), "maxmem": v.get("maxmem"),
            "last_backup": iso_from_ts(last_backup.get(v["vmid"])),
        })
    res["guests"] = guests
    res["storage"] = [{"id": s["storage"], "type": s.get("type"), "total": s.get("total"), "used": s.get("used"),
                       "active": bool(s.get("active")), "content": s.get("content")} for s in storages]
    try:
        tasks = run_json(["pvesh", "get", f"/nodes/{node}/tasks", "--typefilter", "vzdump", "--limit", "1",
                          "--output-format", "json"]) or []
        if tasks:
            res["backup_job"] = {"status": tasks[0].get("status"), "end": iso_from_ts(tasks[0].get("endtime"))}
    except Exception as e:
        note_error("vzdump", e)
    # LVM-thin
    try:
        lv = run_json(["lvs", "--reportformat", "json", "--units", "b", "-o",
                       "lv_name,vg_name,lv_attr,data_percent,metadata_percent"])
        res["lvm"] = [{"lv": x["lv_name"], "vg": x["vg_name"], "data_pct": float(x["data_percent"] or 0),
                       "meta_pct": float(x["metadata_percent"] or 0)}
                      for x in lv["report"][0]["lv"] if x["lv_attr"].startswith("t")]
    except Exception as e:
        note_error("lvs", e)
    res["zfs"] = zfs_pools()
    return res


def zfs_pools():
    if not shutil.which("zpool"):
        return None
    _, out = run(["zpool", "list", "-Hp", "-o", "name,size,alloc,frag,cap,health"])
    pools = []
    for line in out.splitlines():
        p = line.split("\t")
        if len(p) < 6:
            continue
        name = p[0]
        _, st = run(["zpool", "status", "-p", name])
        errs = {"read": 0, "write": 0, "cksum": 0}
        for l in st.splitlines():
            cols = l.split()
            if len(cols) >= 5 and cols[0] == name:
                for k, v in zip(("read", "write", "cksum"), cols[2:5]):
                    errs[k] = int(v) if v.isdigit() else errs[k]
        scrub_end, scrub_state = None, None
        m = re.search(r"scan:\s*(.*)", st)
        if m:
            scan = m.group(1)
            if "in progress" in scan:
                scrub_state = "running"
            elif scan.startswith("scrub"):
                scrub_state = "done"
                d = re.search(r"on (\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})", scan)
                if d:
                    try:
                        local = dt.datetime.strptime(" ".join(d.group(1).split()), "%a %b %d %H:%M:%S %Y")
                        scrub_end = iso_from_ts(local.timestamp())
                    except ValueError:
                        pass
            else:
                scrub_state = "none"
        pools.append({
            "pool": name, "size": int(p[1]), "alloc": int(p[2]),
            "frag_pct": int(p[3]) if p[3].isdigit() else None, "cap_pct": int(p[4]) if p[4].isdigit() else None,
            "health": p[5], "errors": errs, "scrub_end": scrub_end, "scrub_state": scrub_state,
        })
    return pools


def aer_total(path, key):
    for line in (read(path) or "").splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0] == key and parts[1].isdigit():
            return int(parts[1])
    return None


def nvme_state():
    ctrls = sorted(glob.glob("/sys/class/nvme/nvme*"))
    if not ctrls:
        return None, None
    res = []
    for c in ctrls:
        dev = os.path.realpath(c + "/device")
        port = os.path.dirname(dev)
        res.append({
            "dev": os.path.basename(c),
            "state": (read(c + "/state") or "").strip() or None,
            "aer_correctable": aer_total(dev + "/aer_dev_correctable", "TOTAL_ERR_COR"),
            "aer_nonfatal": aer_total(dev + "/aer_dev_nonfatal", "TOTAL_ERR_NONFATAL"),
            "aer_fatal": aer_total(dev + "/aer_dev_fatal", "TOTAL_ERR_FATAL"),
            "port_aer_correctable": int((read(port + "/aer_rootport_total_err_cor") or "x").strip())
            if (read(port + "/aer_rootport_total_err_cor") or "").strip().isdigit() else None,
        })
    fix = "nvme_core.default_ps_max_latency_us=0" in (read("/proc/cmdline") or "")
    return res, fix


# ---------------------------------------------------------------------------
# Nextcloud
# ---------------------------------------------------------------------------

def occ(cfg, *args, timeout=60):
    path = cfg.get("path", "/var/www/nextcloud")
    user = cfg.get("user", "www-data")
    return run(["runuser", "-u", user, "--", "php", os.path.join(path, "occ"), *args], timeout=timeout)


def nextcloud(cfg, cache):
    res = {}
    code, out = occ(cfg, "status", "--output=json")
    try:
        st = json.loads(out[out.index("{"):])
        res["status"] = {k: st.get(k) for k in ("installed", "maintenance", "needsDbUpgrade", "versionstring")}
    except (ValueError, IndexError):
        res["status"] = None
        res["error"] = f"occ status exit {code}"
    _, out = occ(cfg, "config:app:get", "core", "lastcron")
    if out.strip().isdigit():
        res["cron_age_min"] = round((time.time() - int(out.strip())) / 60, 1)
    nc = cache.setdefault("nextcloud", {})
    if time.time() - nc.get("slow_checked", 0) > OCC_SLOW_EVERY_S:
        try:
            _, out = occ(cfg, "update:check", timeout=120)
            nc["updates"] = [l.strip()[:160] for l in out.splitlines() if "available" in l.lower()][:30]
            _, out = occ(cfg, "setupchecks", "--output=json", timeout=120)
            checks = json.loads(out[out.index("{"):])
            items = []
            for cat in checks.values():
                for chk in (cat or {}).values():
                    if chk.get("severity") in ("warning", "error"):
                        items.append({"severity": chk["severity"], "title": (chk.get("name") or "")[:120]})
            nc["setupchecks"] = items[:30]
            nc["slow_checked"] = time.time()
        except Exception as e:
            note_error("occ", e)
    res["updates"] = nc.get("updates")
    res["setupchecks"] = nc.get("setupchecks")
    res["setupchecks_at"] = iso_from_ts(nc.get("slow_checked"))
    # PHP-FPM narazil na pm.max_children od minuleho behu (tak vypadalo zaseknuti 29. 11.)
    hits = 0
    fpm = cache.setdefault("fpm", {})
    for log in glob.glob("/var/log/php*-fpm.log"):
        try:
            st_ = os.stat(log)
            prev = fpm.get(log)
            if prev is None:  # prvni beh: jen si zapamatovat konec, stare radky nepocitat
                offset = st_.st_size
            elif prev.get("inode") == st_.st_ino:
                offset = prev.get("offset", 0)
            else:  # log se otocil
                offset = 0
            if offset > st_.st_size:
                offset = 0
            with open(log, encoding="utf-8", errors="replace") as f:
                f.seek(offset)
                hits += sum(1 for l in f if "reached pm.max_children" in l)
                fpm[log] = {"inode": st_.st_ino, "offset": f.tell()}
        except OSError as e:
            note_error("fpm log", e)
    res["fpm_max_children_hits"] = hits
    return res


# ---------------------------------------------------------------------------

def collect(cfg, cache):
    report = {"v": 1, "agent": AGENT_VERSION, "host": cfg["host"], "collected_at": now_iso()}

    def safe(key, fn, *a):
        try:
            val = fn(*a)
            if val is not None:
                report[key] = val
        except Exception as e:
            note_error(key, e)

    safe("system", collect_system)
    services = []
    for fn, arg in ((systemd_units, cfg.get("systemd", [])),):
        try:
            services += fn(arg)
        except Exception as e:
            note_error("systemd", e)
    if cfg.get("docker", "all") and shutil.which("docker"):
        try:
            services += docker_containers(cache)
        except Exception as e:
            note_error("docker", e)
    services += [http_check(c) for c in cfg.get("http", [])]
    services += [dns_check(c) for c in cfg.get("dns", [])]
    services += mount_checks(cfg.get("mounts", []))
    report["services"] = services
    safe("freshness", freshness, cfg.get("freshness", []))
    upd = {}
    try:
        apt = apt_updates()
        if apt:
            upd["apt"] = apt
    except Exception as e:
        note_error("apt", e)
    report["updates"] = upd
    safe("filesystems", filesystems)
    safe("disks", smart_disks, cache)
    if shutil.which("pvesh"):
        try:
            report.update(proxmox(cfg))
        except Exception as e:
            note_error("proxmox", e)
    try:
        nv, fix = nvme_state()
        if nv is not None:
            report["nvme"] = nv
            report["cmdline_nvme_fix"] = fix
    except Exception as e:
        note_error("nvme", e)
    if cfg.get("nextcloud"):
        safe("nextcloud", nextcloud, cfg["nextcloud"], cache)
    # volne poznamky z configu (napr. "data X vedome bez zalohy"); ukazou se u disku
    report["notes"] = [str(n)[:200] for n in cfg.get("notes", [])][:10]
    report["errors"] = errors[:20]
    return report


def send(cfg, report):
    body = json.dumps(report, separators=(",", ":")).encode()
    req = urllib.request.Request(cfg["url"], data=body, method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg["token"],
        "User-Agent": f"hub-agent/{AGENT_VERSION}",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read(500).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(500).decode("utf-8", "replace")


def main():
    ap = argparse.ArgumentParser(description="hub-agent: stav serveru do hubu")
    ap.add_argument("--config", default=DEFAULT_CONFIG)
    ap.add_argument("--dry-run", action="store_true", help="jen vypsat report, nic neposilat")
    args = ap.parse_args()
    with open(args.config, encoding="utf-8") as f:
        cfg = json.load(f)
    cache = load_cache()
    report = collect(cfg, cache)
    save_cache(cache)
    if args.dry_run:
        json.dump(report, sys.stdout, indent=2, ensure_ascii=False)
        print()
        return 0
    status, text = send(cfg, report)
    if status != 200:
        print(f"hub odmitl report: HTTP {status} {text[:200]}", file=sys.stderr)
        return 1
    print(f"report odeslan ({len(json.dumps(report))} B, chyb sberu {len(errors)})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
