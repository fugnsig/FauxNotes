from __future__ import annotations

import http.client
import json
import ssl
import threading
from pathlib import Path

import pytest

from pennotes.store import NoteStore
from pennotes.tls import ensure_certificates
from pennotes.web import PenNotesServer


@pytest.fixture(scope="module")
def tls_server(tmp_path_factory: pytest.TempPathFactory):
    root = tmp_path_factory.mktemp("tls")
    srv = PenNotesServer(("127.0.0.1", 0), NoteStore(root / "notes"), mdns_name="notes.local", tls_dir=root / "tls")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv, root / "tls"
    srv.shutdown()
    srv.server_close()


def test_http_and_https_share_one_port(tls_server) -> None:
    srv, tls_dir = tls_server
    port = srv.server_port

    plain = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    plain.request("GET", "/api/health", headers={"Host": f"localhost:{port}"})
    assert plain.getresponse().status == 200

    # The leaf must verify against the CA alone, for both a name and an address.
    ctx = ssl.create_default_context(cafile=str(tls_dir / "ca.crt"))
    for host in ("localhost", "127.0.0.1"):
        conn = http.client.HTTPSConnection(host, port, timeout=5, context=ctx)
        conn.request("GET", "/api/health")
        res = conn.getresponse()
        assert res.status == 200
        assert json.loads(res.read())["ok"] is True

    conn = http.client.HTTPSConnection("127.0.0.1", port, timeout=5, context=ctx)
    conn.request("GET", "/api/connect/ca.crt")
    res = conn.getresponse()
    assert res.status == 200
    assert res.getheader("Content-Type") == "application/x-x509-ca-cert"
    assert ssl.DER_cert_to_PEM_cert(res.read()).split() == (tls_dir / "ca.crt").read_text().split()


def test_ca_is_kept_and_leaf_follows_names(tmp_path: Path) -> None:
    ensure_certificates(tmp_path, ["localhost", "192.168.1.5"])
    ca = (tmp_path / "ca.crt").read_text()
    leaf = (tmp_path / "server.crt").read_text()
    ensure_certificates(tmp_path, ["localhost", "192.168.1.5"])
    assert (tmp_path / "server.crt").read_text() == leaf  # unchanged names: nothing re-signed
    ensure_certificates(tmp_path, ["localhost", "192.168.1.9", "example.com", "8.8.8.8"])
    assert (tmp_path / "ca.crt").read_text() == ca  # tablets keep trusting the same CA
    sans = json.loads((tmp_path / "server.json").read_text())["sans"]
    assert sans == ["192.168.1.9", "localhost"]  # public names are outside the CA's constraints
