from __future__ import annotations

import struct

import pytest

from pennotes.mdns import (
    CLASS_IN,
    QU_BIT,
    TYPE_A,
    build_a_response,
    decode_dns_name,
    encode_dns_name,
    normalize_mdns_name,
    parse_queries,
    pick_address,
)
from pennotes.web import host_allowed


def test_normalize_mdns_name() -> None:
    assert normalize_mdns_name("notes") == "notes.local"
    assert normalize_mdns_name("Notes.LOCAL.") == "notes.local"
    assert normalize_mdns_name("my-notes.local") == "my-notes.local"
    for bad in ["", " ", "-bad", "bad-", "a..b", "bad name", "bad_name", "café.local", "notes²"]:
        with pytest.raises(ValueError, match="mDNS name"):
            normalize_mdns_name(bad)


def test_dns_name_roundtrip_and_pointer_loop_safety() -> None:
    wire = encode_dns_name("notes.local")
    assert decode_dns_name(wire, 0) == ("notes.local", len(wire))
    # Self-referential compression pointer must not loop infinitely.
    loop = b"\xc0\x00"
    assert decode_dns_name(loop, 0) is None


def test_parse_queries_and_build_response() -> None:
    query = (
        struct.pack(">HHHHHH", 0x1234, 0, 1, 0, 0, 0)
        + encode_dns_name("Notes.local")
        + struct.pack(">HH", TYPE_A, CLASS_IN | QU_BIT)
    )
    assert parse_queries(query) == [("notes.local", TYPE_A, CLASS_IN, True)]
    resp = build_a_response("notes.local", "192.168.1.103", ttl=120, txid=0x1234)
    # Responses have QR=1 so parse_queries ignores them.
    assert parse_queries(resp) == []
    assert resp[-4:] == bytes([192, 168, 1, 103])


def test_pick_address_prefers_same_subnet_and_real_lan() -> None:
    addrs = ["100.74.161.167", "192.168.79.1", "192.168.1.103", "172.23.128.1"]
    assert pick_address(addrs) == "192.168.1.103"
    assert pick_address(addrs, peer_ip="192.168.1.42") == "192.168.1.103"
    assert pick_address(addrs, peer_ip="100.74.161.5") == "100.74.161.167"
    assert pick_address(["127.0.0.1"]) is None


def test_host_allowed_accepts_extra_mdns_name() -> None:
    assert host_allowed("notes.local:8765", {"localhost", "notes.local"})
    assert host_allowed("notes.local", {"localhost", "notes.local"})
    assert not host_allowed("other.local:8765", {"localhost", "notes.local"})


def test_legacy_unicast_response_echoes_question() -> None:
    resp = build_a_response("notes.local", "192.168.1.103", ttl=120, txid=0x1234, legacy=True)
    txid, _flags, qd, an, _ns, _ar = struct.unpack(">HHHHHH", resp[:12])
    assert (txid, qd, an) == (0x1234, 1, 1)
    q = b"\x05notes\x05local\x00"
    assert resp[12 : 12 + len(q)] == q
    qtype, qclass = struct.unpack(">HH", resp[12 + len(q) : 16 + len(q)])
    assert (qtype, qclass) == (1, 1)
    rtype, rclass, ttl, rdlen = struct.unpack(">HHIH", resp[16 + 2 * len(q) : 26 + 2 * len(q)])
    assert (rtype, rclass, ttl, rdlen) == (1, 1, 10, 4)  # no cache-flush bit, TTL capped
    assert resp[-4:] == bytes([192, 168, 1, 103])
