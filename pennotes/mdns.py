"""Minimal mDNS responder (RFC 6762, standard library only).

Advertises a friendly ``.local`` name (default ``notes.local``) on the home
network so tablets and phones can open ``http://notes.local:8008`` instead of
typing an IP address.

If multicast or port 5353 is unavailable (for example in a restricted
container), the responder logs a warning and stays inactive without affecting
the web server.
"""

from __future__ import annotations

import contextlib
import ipaddress
import logging
import socket
import struct
import threading
from collections.abc import Callable

log = logging.getLogger("pennotes.mdns")

MDNS_ADDR = "224.0.0.251"
MDNS_PORT = 5353
TYPE_A = 1
TYPE_ANY = 255
CLASS_IN = 1
CLASS_FLUSH = 0x8001
QU_BIT = 0x8000
DEFAULT_TTL = 120


def normalize_mdns_name(name: str) -> str:
    """Normalise an mDNS hostname to lowercase ``<label>.local``."""
    cleaned = name.strip().lower().rstrip(".")
    if not cleaned or not cleaned.isascii():
        raise ValueError(f"invalid mDNS name: {name!r}")
    if not cleaned.endswith(".local"):
        cleaned = f"{cleaned}.local"
    labels = cleaned.split(".")
    if len(labels) < 2 or any(not (1 <= len(lbl) <= 63) for lbl in labels):
        raise ValueError(f"invalid mDNS name: {name!r}")
    for lbl in labels:
        if not all(c.isalnum() or c == "-" for c in lbl) or lbl.startswith("-") or lbl.endswith("-"):
            raise ValueError(f"invalid mDNS name: {name!r}")
    return cleaned


def encode_dns_name(name: str) -> bytes:
    """Encode a dotted hostname in DNS wire format."""
    parts = [p.encode("ascii") for p in name.rstrip(".").split(".") if p]
    return b"".join(bytes([len(p)]) + p for p in parts) + b"\x00"


def decode_dns_name(packet: bytes, offset: int) -> tuple[str, int] | None:
    """Decode a DNS name (with compression pointer support).

    Returns ``(lowercase_name, next_offset)`` or ``None`` if malformed.
    """
    labels: list[str] = []
    pos = offset
    next_offset: int | None = None
    seen: set[int] = set()
    n = len(packet)
    while pos < n:
        if pos in seen:
            return None  # pointer loop
        seen.add(pos)
        length = packet[pos]
        if length == 0:
            pos += 1
            if next_offset is None:
                next_offset = pos
            return ".".join(labels).lower(), next_offset
        if (length & 0xC0) == 0xC0:
            if pos + 1 >= n:
                return None
            ptr = ((length & 0x3F) << 8) | packet[pos + 1]
            if ptr >= n:
                return None
            if next_offset is None:
                next_offset = pos + 2
            pos = ptr
            continue
        if length & 0xC0:
            return None
        end = pos + 1 + length
        if end > n:
            return None
        try:
            labels.append(packet[pos + 1 : end].decode("ascii"))
        except UnicodeDecodeError:
            return None
        pos = end
    return None


def parse_queries(packet: bytes) -> list[tuple[str, int, int, bool]]:
    """Return ``[(name, qtype, qclass, unicast_requested), ...]`` from a DNS query."""
    if len(packet) < 12:
        return []
    _txid, flags, qdcount, _ancount, _nscount, _arcount = struct.unpack(">HHHHHH", packet[:12])
    if flags & 0x8000:  # QR bit set -> response, not a query
        return []
    offset = 12
    out: list[tuple[str, int, int, bool]] = []
    for _ in range(min(qdcount, 64)):
        decoded = decode_dns_name(packet, offset)
        if decoded is None:
            return out
        name, offset = decoded
        if offset + 4 > len(packet):
            return out
        qtype, raw_qclass = struct.unpack(">HH", packet[offset : offset + 4])
        offset += 4
        unicast = bool(raw_qclass & QU_BIT)
        qclass = raw_qclass & 0x7FFF
        out.append((name, qtype, qclass, unicast))
    return out


LEGACY_TTL = 10


def build_a_response(name: str, ip: str, ttl: int = DEFAULT_TTL, txid: int = 0, legacy: bool = False) -> bytes:
    """Build an authoritative DNS response with a single A record.

    ``legacy`` is for one-shot queries from a port other than 5353 (RFC 6762 6.7):
    the question is echoed, the TTL is capped at 10 s and the cache-flush bit is cleared.
    """
    qname = encode_dns_name(name)
    rdata = socket.inet_aton(ip)
    if legacy:
        header = struct.pack(">HHHHHH", txid, 0x8400, 1, 1, 0, 0)
        question = qname + struct.pack(">HH", TYPE_A, CLASS_IN)
        rr = qname + struct.pack(">HHIH", TYPE_A, CLASS_IN, min(ttl, LEGACY_TTL), len(rdata)) + rdata
        return header + question + rr
    header = struct.pack(">HHHHHH", txid, 0x8400, 0, 1, 0, 0)
    rr = qname + struct.pack(">HHIH", TYPE_A, CLASS_FLUSH, ttl, len(rdata)) + rdata
    return header + rr


def pick_address(candidates: list[str], peer_ip: str | None = None) -> str | None:
    """Choose the best local IPv4 address to answer with.

    If ``peer_ip`` is on the same /24 subnet as one of our addresses, prefer
    that exact interface; otherwise prefer a normal home-LAN RFC1918 address
    over CGNAT/VPN or virtual ``.1`` host-only adapters.
    """
    valid: list[ipaddress.IPv4Address] = []
    for raw in candidates:
        with contextlib.suppress(ValueError):
            addr = ipaddress.IPv4Address(raw)
            if not addr.is_loopback and not addr.is_link_local:
                valid.append(addr)
    if not valid:
        return None
    if peer_ip:
        with contextlib.suppress(ValueError):
            peer = ipaddress.IPv4Address(peer_ip)
            p_bytes = peer.packed
            for addr in valid:
                if addr.packed[:3] == p_bytes[:3]:
                    return str(addr)
            for addr in valid:
                if addr.packed[:2] == p_bytes[:2]:
                    return str(addr)

    def rank(addr: ipaddress.IPv4Address) -> tuple[int, int]:
        # Prefer RFC1918 private LAN (192.168/16, 10/8, 172.16/12) over CGNAT (100.64/10).
        is_cgnat = addr in ipaddress.IPv4Network("100.64.0.0/10")
        rfc1918 = addr.is_private and not is_cgnat
        # Virtual adapters (VMware, Hyper-V, WSL) commonly end in .1.
        looks_virtual = addr.packed[3] == 1
        return (0 if rfc1918 else 1, 1 if looks_virtual else 0)

    valid.sort(key=rank)
    return str(valid[0])


class MdnsResponder:
    """Background daemon thread that answers mDNS A queries for one hostname."""

    def __init__(self, name: str, get_addresses: Callable[[], list[str]], ttl: int = DEFAULT_TTL) -> None:
        self.name = normalize_mdns_name(name)
        self._get_addresses = get_addresses
        self._ttl = ttl
        self._sock: socket.socket | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> bool:
        """Start listening on 224.0.0.251:5353. Returns False if unavailable."""
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                with contextlib.suppress(OSError):
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            sock.bind(("", MDNS_PORT))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)

            joined = False
            addrs = self._get_addresses()
            primary = pick_address(addrs)
            if primary:
                with contextlib.suppress(OSError):
                    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(primary))
            for ip in addrs:
                with contextlib.suppress(OSError):
                    mreq = socket.inet_aton(MDNS_ADDR) + socket.inet_aton(ip)
                    sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
                    joined = True
            if not joined:
                mreq = struct.pack("4s4s", socket.inet_aton(MDNS_ADDR), socket.inet_aton("0.0.0.0"))
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
            sock.settimeout(0.5)
        except OSError as exc:
            log.warning("mDNS responder could not start for %s: %s", self.name, exc)
            sock.close()
            return False

        self._sock = sock
        self._stop.clear()
        self._announce(self._ttl)
        self._thread = threading.Thread(target=self._serve, name="pennotes-mdns", daemon=True)
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop.set()
        if self._sock is not None:
            self._announce(0)  # RFC 6762 goodbye packet
        if self._thread is not None:
            self._thread.join(timeout=1.5)
            self._thread = None
        if self._sock is not None:
            with contextlib.suppress(OSError):
                self._sock.close()
            self._sock = None

    def _announce(self, ttl: int) -> None:
        if self._sock is None:
            return
        ip = pick_address(self._get_addresses())
        if not ip:
            return
        packet = build_a_response(self.name, ip, ttl=ttl)
        with contextlib.suppress(OSError):
            self._sock.sendto(packet, (MDNS_ADDR, MDNS_PORT))

    def _serve(self) -> None:
        sock = self._sock
        if sock is None:
            return
        while not self._stop.is_set():
            try:
                data, peer = sock.recvfrom(4096)
            except TimeoutError:
                continue
            except OSError:
                break
            queries = parse_queries(data)
            if not queries:
                continue
            want_unicast = False
            matched = False
            for qname, qtype, qclass, unicast in queries:
                if qname == self.name and qtype in (TYPE_A, TYPE_ANY) and qclass in (CLASS_IN, TYPE_ANY):
                    matched = True
                    want_unicast = want_unicast or unicast
            if not matched:
                continue
            ip = pick_address(self._get_addresses(), peer_ip=peer[0])
            if not ip:
                continue
            legacy = peer[1] != MDNS_PORT
            txid = struct.unpack(">H", data[:2])[0] if legacy else 0
            resp = build_a_response(self.name, ip, ttl=self._ttl, txid=txid, legacy=legacy)
            dest = peer if (want_unicast or legacy) else (MDNS_ADDR, MDNS_PORT)
            with contextlib.suppress(OSError):
                sock.sendto(resp, dest)
