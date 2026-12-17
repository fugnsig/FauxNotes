"""Local HTTPS with no dependencies: a private CA plus a server certificate.

Browsers only allow sharing (the system share sheet) on secure pages. Tablets
reach FauxNotes over the home network, so the server gets its own small
certificate authority. A tablet installs the CA certificate once; the server
certificate is re-signed whenever this PC's names or addresses change, and the
tablet keeps trusting it.

Pure standard library: RSA keys, DER encoding and PKCS#1 v1.5 signing are done
by hand because ``ssl`` can load certificates but not make them.
"""

from __future__ import annotations

import base64
import contextlib
import datetime as dt
import hashlib
import ipaddress
import json
import re
import secrets
import ssl
from collections.abc import Iterable
from pathlib import Path

from .store import APP_DIR

TLS_DIR = APP_DIR / "tls"
E = 65537
CA_DAYS = 3650
LEAF_DAYS = 397  # Apple refuses server certificates valid for longer than 398 days
RENEW_DAYS = 30

_SMALL_PRIMES = [p for p in range(3, 2000) if all(p % q for q in range(2, int(p**0.5) + 1))]


# ------------------------------------------------------------------ RSA
def _is_probable_prime(n: int, rounds: int = 40) -> bool:
    if any(n % p == 0 for p in _SMALL_PRIMES):
        return n in _SMALL_PRIMES
    d, s = n - 1, 0
    while d % 2 == 0:
        d //= 2
        s += 1
    for _ in range(rounds):
        x = pow(secrets.randbelow(n - 3) + 2, d, n)
        if x in (1, n - 1):
            continue
        for _ in range(s - 1):
            x = pow(x, 2, n)
            if x == n - 1:
                break
        else:
            return False
    return True


def _prime(bits: int) -> int:
    while True:
        n = secrets.randbits(bits) | (3 << (bits - 2)) | 1  # top two bits set so p*q has the full length
        if (n - 1) % E and _is_probable_prime(n):
            return n


def generate_key(bits: int = 2048) -> tuple[int, ...]:
    """Return (n, e, d, p, q, dp, dq, qinv)."""
    while True:
        p, q = _prime(bits // 2), _prime(bits // 2)
        if p == q:
            continue
        n = p * q
        if n.bit_length() != bits:
            continue
        d = pow(E, -1, (p - 1) * (q - 1))
        return n, E, d, p, q, d % (p - 1), d % (q - 1), pow(q, -1, p)


# ------------------------------------------------------------------ DER
def _len(n: int) -> bytes:
    if n < 0x80:
        return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(b)]) + b


def _tlv(tag: int, body: bytes) -> bytes:
    return bytes([tag]) + _len(len(body)) + body


def _int(v: int) -> bytes:
    return _tlv(0x02, v.to_bytes(v.bit_length() // 8 + 1, "big"))


def _seq(*parts: bytes) -> bytes:
    return _tlv(0x30, b"".join(parts))


def _oid(dotted: str) -> bytes:
    nums = [int(x) for x in dotted.split(".")]
    out = bytearray([40 * nums[0] + nums[1]])
    for num in nums[2:]:
        chunk = [num & 0x7F]
        v = num >> 7
        while v:
            chunk.append(0x80 | (v & 0x7F))
            v >>= 7
        out += bytes(reversed(chunk))
    return _tlv(0x06, bytes(out))


def _bits(b: bytes) -> bytes:
    return _tlv(0x03, b"\x00" + b)


def _octets(b: bytes) -> bytes:
    return _tlv(0x04, b)


def _time(t: dt.datetime) -> bytes:
    return _tlv(0x17, t.strftime("%y%m%d%H%M%SZ").encode())


def _name(cn: str) -> bytes:
    return _seq(_tlv(0x31, _seq(_oid("2.5.4.3"), _tlv(0x0C, cn.encode("utf-8")))))


def _ext(oid: str, value: bytes, critical: bool = False) -> bytes:
    return _seq(_oid(oid), *([b"\x01\x01\xff"] if critical else []), _octets(value))


_SHA256_RSA = _seq(_oid("1.2.840.113549.1.1.11"), b"\x05\x00")
_SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


_DOMAINS = ("local", "localhost", "lan", "home", "home.arpa")
_NETS = tuple(
    ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16")
)


def _name_constraints() -> bytes:
    """Limit the CA to local names and private addresses, so its key can never vouch for a real web site."""
    subtrees = [_seq(_tlv(0x82, d.encode())) for d in _DOMAINS]
    for n in _NETS:
        subtrees.append(_seq(_tlv(0x87, n.network_address.packed + n.netmask.packed)))
    return _seq(_tlv(0xA0, b"".join(subtrees)))


_NAME_CONSTRAINTS = _name_constraints()


def _public_key_bits(key: tuple[int, ...]) -> bytes:
    return _seq(_int(key[0]), _int(key[1]))


def _spki(key: tuple[int, ...]) -> bytes:
    return _seq(_seq(_oid("1.2.840.113549.1.1.1"), b"\x05\x00"), _bits(_public_key_bits(key)))


def _sign(key: tuple[int, ...], data: bytes) -> bytes:
    n, d = key[0], key[2]
    k = (n.bit_length() + 7) // 8
    t = _SHA256_PREFIX + hashlib.sha256(data).digest()
    em = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return pow(int.from_bytes(em, "big"), d, n).to_bytes(k, "big")


def make_cert(
    subject_key: tuple[int, ...],
    subject_cn: str,
    issuer_key: tuple[int, ...],
    issuer_cn: str,
    *,
    days: int,
    is_ca: bool,
    sans: Iterable[str] = (),
) -> bytes:
    """Return a DER certificate for ``subject_key`` signed by ``issuer_key``."""
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    serial = int.from_bytes(secrets.token_bytes(16), "big") >> 1
    ski = hashlib.sha1(_public_key_bits(subject_key)).digest()  # noqa: S324 - key identifier, not security
    aki = hashlib.sha1(_public_key_bits(issuer_key)).digest()  # noqa: S324
    if is_ca:
        exts = [
            _ext("2.5.29.19", _seq(b"\x01\x01\xff"), critical=True),
            _ext("2.5.29.15", b"\x03\x02\x01\x86", critical=True),  # digitalSignature, keyCertSign, cRLSign
            _ext("2.5.29.14", _octets(ski)),
            _ext("2.5.29.30", _NAME_CONSTRAINTS, critical=True),
        ]
    else:
        names = b""
        for s in sans:
            try:
                names += _tlv(0x87, ipaddress.ip_address(s).packed)
            except ValueError:
                names += _tlv(0x82, s.encode("ascii"))
        exts = [
            _ext("2.5.29.19", _seq(), critical=True),
            _ext("2.5.29.15", b"\x03\x02\x05\xa0", critical=True),  # digitalSignature, keyEncipherment
            _ext("2.5.29.37", _seq(_oid("1.3.6.1.5.5.7.3.1"))),  # serverAuth
            _ext("2.5.29.17", _seq(names)),
            _ext("2.5.29.14", _octets(ski)),
            _ext("2.5.29.35", _seq(_tlv(0x80, aki))),
        ]
    tbs = _seq(
        _tlv(0xA0, _int(2)),
        _int(serial),
        _SHA256_RSA,
        _name(issuer_cn),
        _seq(_time(now - dt.timedelta(days=1)), _time(now + dt.timedelta(days=days))),
        _name(subject_cn),
        _spki(subject_key),
        _tlv(0xA3, _seq(*exts)),
    )
    return _seq(tbs, _SHA256_RSA, _bits(_sign(issuer_key, tbs)))


# ------------------------------------------------------------------ files
def _pem(label: str, der: bytes) -> str:
    b64 = base64.encodebytes(der).decode().replace("\n", "")
    lines = [b64[i : i + 64] for i in range(0, len(b64), 64)]
    return f"-----BEGIN {label}-----\n" + "\n".join(lines) + f"\n-----END {label}-----\n"


def _key_pem(key: tuple[int, ...]) -> str:
    return _pem("RSA PRIVATE KEY", _seq(_int(0), *(_int(v) for v in key)))


def _load_key(path: Path) -> tuple[int, ...]:
    return tuple(json.loads(path.read_text(encoding="utf-8"))["key"])


def _save_key(path: Path, key: tuple[int, ...]) -> None:
    path.write_text(json.dumps({"key": list(key)}), encoding="utf-8")


def _private(path: Path) -> None:
    with contextlib.suppress(OSError):
        path.chmod(0o600)


def _allowed(name: str) -> bool:
    try:
        ip = ipaddress.ip_address(name)
        return any(ip in n for n in _NETS)
    except ValueError:
        pass
    if not name.isascii() or not re.fullmatch(r"[a-z0-9.-]+", name):
        return False
    return any(name == d or name.endswith("." + d) for d in _DOMAINS)


def ensure_certificates(tls_dir: Path, names: Iterable[str]) -> ssl.SSLContext:
    """Create or refresh the CA and server certificate; return a server SSL context.

    The CA is made once and kept, so tablets that trust it keep working. The
    server certificate is re-signed when ``names`` change or it nears expiry.
    """
    tls_dir.mkdir(parents=True, exist_ok=True)
    ca_key_file, ca_cert_file = tls_dir / "ca-key.json", tls_dir / "ca.crt"
    key_file, cert_file, meta_file = tls_dir / "server-key.pem", tls_dir / "server.crt", tls_dir / "server.json"
    ca_cn = "FauxNotes Local CA"

    if not ca_key_file.is_file() or not ca_cert_file.is_file():
        ca_key = generate_key()
        _save_key(ca_key_file, ca_key)
        _private(ca_key_file)
        ca_cert_file.write_text(_pem("CERTIFICATE", make_cert(ca_key, ca_cn, ca_key, ca_cn, days=CA_DAYS, is_ca=True)))
        meta_file.unlink(missing_ok=True)
    ca_key = _load_key(ca_key_file)

    sans = sorted({n for n in (x.strip().lower().rstrip(".") for x in names) if n and _allowed(n)})
    today = dt.date.today()
    try:
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
        fresh = (
            meta.get("sans") == sans
            and dt.date.fromisoformat(meta["renew_after"]) > today
            and key_file.is_file()
            and cert_file.is_file()
            and meta.get("ca") == ca_cert_file.read_text()
        )
    except (OSError, ValueError, KeyError, TypeError):
        fresh = False
    if not fresh:
        server_key = generate_key()
        key_file.write_text(_key_pem(server_key))
        _private(key_file)
        leaf = make_cert(
            server_key, sans[0] if sans else "localhost", ca_key, ca_cn, days=LEAF_DAYS, is_ca=False, sans=sans
        )
        cert_file.write_text(_pem("CERTIFICATE", leaf) + ca_cert_file.read_text())
        renew = today + dt.timedelta(days=LEAF_DAYS - RENEW_DAYS)
        meta_file.write_text(
            json.dumps({"sans": sans, "renew_after": renew.isoformat(), "ca": ca_cert_file.read_text()})
        )

    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(cert_file, key_file)
    return ctx


def ca_der(tls_dir: Path) -> bytes:
    """The CA certificate in DER form, the format phones install most easily."""
    return ssl.PEM_cert_to_DER_cert((tls_dir / "ca.crt").read_text())
