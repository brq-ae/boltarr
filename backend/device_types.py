"""Device types: the ONE list (types debate 2026-12-19, owner-approved).

Each type is "always on" (Boltarr expects it home all the time: offline = listed on Home under
Needs attention) or "comes and goes" (offline is normal daily life: never listed as a problem —
its phone alerts, if you have them on, are unchanged). An "unknown" device on a fixed address counts
as always on (you meant to keep it home); otherwise as comes and goes.
The browser has the same list in frontend/js/app/core.js (DEVICE_TYPE_INFO); a test keeps them equal.
"""

# (key, label shown in the list, group)
TYPES = [
    ("router", "Router", "always"),
    ("gateway", "Gateway", "always"),
    ("modem", "Modem (internet box)", "always"),
    ("firewall", "Firewall", "always"),
    ("switch", "Switch", "always"),
    ("unmanaged-switch", "Switch (simple, no settings)", "always"),
    ("ap", "Access point (Wi-Fi)", "always"),
    ("server", "Server", "always"),
    ("nas", "NAS (storage)", "always"),
    ("vm", "VM (virtual machine)", "always"),
    ("container", "Container", "always"),
    ("camera", "Camera (wired, always on)", "always"),
    ("ups", "UPS (battery backup)", "always"),
    ("hub", "Hub (smart-home bridge)", "always"),
    ("pc", "PC", "comes"),
    ("workstation", "Workstation", "comes"),
    ("laptop", "Laptop", "comes"),
    ("phone", "Phone", "comes"),
    ("tablet", "Tablet", "comes"),
    ("tv", "TV / media player", "comes"),
    ("console", "Game console", "comes"),
    ("printer", "Printer", "comes"),
    ("iot", "Smart home (plugs, bulbs, sensors)", "comes"),
    ("unknown", "Unknown", "comes"),
]
KEYS = [t[0] for t in TYPES]
ALWAYS_ON = {k for k, _, g in TYPES if g == "always"}
# Network gear: the status page's "Network" group, the outage Explain's "path to the router", …
NETWORK_GEAR = {"router", "gateway", "modem", "switch", "unmanaged-switch", "firewall", "ap"}


def is_untyped(device_type) -> bool:
    return (device_type or "unknown") in ("", "unknown")


def expected_home(device_type, fixed_address: bool) -> bool:
    """Should Boltarr expect this device to be on all the time (list it on Home when it's offline)?"""
    if is_untyped(device_type):
        return bool(fixed_address)
    return device_type in ALWAYS_ON
