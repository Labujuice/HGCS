#!/usr/bin/env python3
"""Loopback tests for bridge/hgcs_bridge.py (standard library only).

Run from the repo root:

    python3 bridge/tests/test_bridge.py
    python3 -m unittest bridge.tests.test_bridge   # also works if
                                                   # bridge/ is a package
                                                   # on sys.path; the
                                                   # direct form above is
                                                   # the supported one.

Every test is local loopback (UDP/TCP on 127.0.0.1, PTY pairs) with
hard timeouts so a broken bridge fails instead of hanging.
"""

from __future__ import annotations

import contextlib
import ctypes
import hashlib
import json
import os
import random
import select
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest import mock

sys.path.insert(
    0, os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)

import hgcs_bridge  # noqa: E402
from hgcs_bridge import (  # noqa: E402
    SourceConfig,
    VirtualTtyBridge,
    WindowsSerialPort,
    make_web_server,
)

TIMEOUT = 5.0


def read_exactly_fd(fd: int, count: int, timeout: float = TIMEOUT) -> bytes:
    """Read exactly ``count`` bytes from a nonblocking fd or raise."""
    chunks = []
    got = 0
    deadline = time.monotonic() + timeout
    while got < count:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"read_exactly_fd: got {got}/{count} bytes")
        ready, _, _ = select.select([fd], [], [], remaining)
        if not ready:
            raise TimeoutError(f"read_exactly_fd: got {got}/{count} bytes")
        data = os.read(fd, count - got)
        if not data:
            raise EOFError(f"read_exactly_fd: EOF at {got}/{count} bytes")
        chunks.append(data)
        got += len(data)
    return b"".join(chunks)


def read_exactly_sock(sock: socket.socket, count: int,
                      timeout: float = TIMEOUT) -> bytes:
    chunks = []
    got = 0
    sock.settimeout(timeout)
    while got < count:
        data = sock.recv(count - got)
        if not data:
            raise EOFError(f"read_exactly_sock: EOF at {got}/{count} bytes")
        chunks.append(data)
        got += len(data)
    return b"".join(chunks)


def write_all_fd(fd: int, data: bytes, timeout: float = TIMEOUT) -> None:
    view = memoryview(data)
    deadline = time.monotonic() + timeout
    while view:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("write_all_fd timed out")
        _, ready, _ = select.select([], [fd], [], remaining)
        if not ready:
            raise TimeoutError("write_all_fd timed out")
        written = os.write(fd, view)
        view = view[written:]


class BridgeTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.link = os.path.join(self.tmp.name, "ttyACM_HGCS")
        self.bridge: VirtualTtyBridge | None = None
        self.slave_fd: int | None = None

    def tearDown(self) -> None:
        if self.slave_fd is not None:
            os.close(self.slave_fd)
            self.slave_fd = None
        if self.bridge is not None:
            self.bridge.stop()
            self.bridge = None
        self.tmp.cleanup()

    def start_bridge(self, config: SourceConfig) -> VirtualTtyBridge:
        self.bridge = VirtualTtyBridge(config, link_path=self.link)
        self.bridge.start()
        return self.bridge

    def open_virtual_device(self) -> int:
        """Open the virtual device through the symlink, like the browser."""
        fd = os.open(self.link, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        self.slave_fd = fd
        return fd


class TestUdp(BridgeTestCase):
    def test_udp_listen_roundtrip(self) -> None:
        bridge = self.start_bridge(
            SourceConfig.udp_listen(0, host="127.0.0.1")
        )
        slave = self.open_virtual_device()
        udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        udp.settimeout(TIMEOUT)
        # Connected UDP + send(): some sandboxes block sendto() outright.
        udp.connect(("127.0.0.1", bridge.source_port))
        try:
            payload = bytes(range(256)) * 4  # binary, incl. 0x00 / 0xff
            udp.send(payload)
            self.assertEqual(read_exactly_fd(slave, len(payload)), payload)

            reply = b"\xfd\x09\x00mavlink-ish\x00\xff"
            write_all_fd(slave, reply)
            data, _addr = udp.recvfrom(65536)
            self.assertEqual(data, reply)
        finally:
            udp.close()

    def test_udp_connect_roundtrip(self) -> None:
        peer = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        peer.bind(("127.0.0.1", 0))
        peer.settimeout(TIMEOUT)
        try:
            self.start_bridge(
                SourceConfig.udp_connect("127.0.0.1", peer.getsockname()[1])
            )
            slave = self.open_virtual_device()

            write_all_fd(slave, b"from-browser")
            data, _addr = peer.recvfrom(65536)
            self.assertEqual(data, b"from-browser")

            peer.connect(_addr)  # send(), not sendto(): see UDP-listen test
            peer.send(b"from-sitl")
            self.assertEqual(
                read_exactly_fd(slave, len(b"from-sitl")), b"from-sitl"
            )
        finally:
            peer.close()


class TestTcp(BridgeTestCase):
    def _fake_flight_controller(self):
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        server.settimeout(TIMEOUT)
        return server

    def test_tcp_connect_roundtrip(self) -> None:
        server = self._fake_flight_controller()
        try:
            self.start_bridge(
                SourceConfig.tcp_connect("127.0.0.1", server.getsockname()[1])
            )
            slave = self.open_virtual_device()
            conn, _addr = server.accept()
            try:
                conn.sendall(b"heartbeat-from-fc")
                self.assertEqual(
                    read_exactly_fd(slave, len(b"heartbeat-from-fc")),
                    b"heartbeat-from-fc",
                )
                write_all_fd(slave, b"param-request")
                self.assertEqual(
                    read_exactly_sock(conn, len(b"param-request")),
                    b"param-request",
                )
            finally:
                conn.close()
        finally:
            server.close()

    def test_tcp_listen_roundtrip(self) -> None:
        bridge = self.start_bridge(
            SourceConfig.tcp_listen(0, host="127.0.0.1")
        )
        slave = self.open_virtual_device()
        client = socket.create_connection(
            ("127.0.0.1", bridge.source_port), timeout=TIMEOUT
        )
        try:
            client.sendall(b"tcp-client-to-browser")
            self.assertEqual(
                read_exactly_fd(slave, len(b"tcp-client-to-browser")),
                b"tcp-client-to-browser",
            )
            write_all_fd(slave, b"browser-to-tcp-client")
            self.assertEqual(
                read_exactly_sock(client, len(b"browser-to-tcp-client")),
                b"browser-to-tcp-client",
            )
        finally:
            client.close()

    def test_tcp_reconnect_after_drop(self) -> None:
        server = self._fake_flight_controller()
        try:
            self.start_bridge(
                SourceConfig.tcp_connect(
                    "127.0.0.1", server.getsockname()[1],
                    reconnect=True, reconnect_delay=0.1,
                )
            )
            slave = self.open_virtual_device()
            conn1, _ = server.accept()
            conn1.sendall(b"first")
            self.assertEqual(read_exactly_fd(slave, 5), b"first")
            conn1.close()  # flight controller "reboots"

            conn2, _ = server.accept()  # bridge must reconnect by itself
            try:
                conn2.sendall(b"second")
                self.assertEqual(read_exactly_fd(slave, 6), b"second")
                write_all_fd(slave, b"back")
                self.assertEqual(read_exactly_sock(conn2, 4), b"back")
            finally:
                conn2.close()
            self.assertGreaterEqual(self.bridge.stats["reconnects"], 1)
        finally:
            server.close()

    def test_64k_random_segmented_no_loss(self) -> None:
        server = self._fake_flight_controller()
        rng = random.Random(20261231)
        payload = rng.randbytes(64 * 1024)
        digest = hashlib.sha256(payload).hexdigest()
        try:
            self.start_bridge(
                SourceConfig.tcp_connect("127.0.0.1", server.getsockname()[1])
            )
            slave = self.open_virtual_device()
            conn, _addr = server.accept()
            try:
                # source -> virtual device, random segmentation,
                # reader runs concurrently so PTY buffers never stall.
                received: dict[str, bytes] = {}

                def reader() -> None:
                    received["data"] = read_exactly_fd(
                        slave, len(payload), timeout=15.0
                    )

                thread = threading.Thread(target=reader, daemon=True)
                thread.start()
                offset = 0
                while offset < len(payload):
                    step = rng.randint(1, 8192)
                    conn.sendall(payload[offset:offset + step])
                    offset += step
                thread.join(15.0)
                self.assertFalse(thread.is_alive(), "reader thread stuck")
                self.assertEqual(
                    hashlib.sha256(received["data"]).hexdigest(), digest
                )

                # virtual device -> source, random segmentation.
                def writer() -> None:
                    off = 0
                    while off < len(payload):
                        step = rng.randint(1, 8192)
                        write_all_fd(
                            slave, payload[off:off + step], timeout=15.0
                        )
                        off += step

                thread = threading.Thread(target=writer, daemon=True)
                thread.start()
                data = read_exactly_sock(conn, len(payload), timeout=15.0)
                thread.join(15.0)
                self.assertFalse(thread.is_alive(), "writer thread stuck")
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
            finally:
                conn.close()
        finally:
            server.close()


class TestTty(BridgeTestCase):
    def test_tty_source_roundtrip(self) -> None:
        import tty as tty_module

        fake_master, fake_slave = os.openpty()
        try:
            tty_module.setraw(fake_slave)
            os.set_blocking(fake_master, False)
            self.start_bridge(
                SourceConfig.tty(os.ttyname(fake_slave), baud=57600)
            )
            slave = self.open_virtual_device()

            write_all_fd(fake_master, b"telemetry-down")
            self.assertEqual(
                read_exactly_fd(slave, len(b"telemetry-down")),
                b"telemetry-down",
            )
            write_all_fd(slave, b"telemetry-up")
            self.assertEqual(
                read_exactly_fd(fake_master, len(b"telemetry-up")),
                b"telemetry-up",
            )
        finally:
            os.close(fake_master)
            os.close(fake_slave)


class TestLifecycle(BridgeTestCase):
    def test_stop_removes_symlink(self) -> None:
        bridge = self.start_bridge(
            SourceConfig.udp_listen(0, host="127.0.0.1")
        )
        self.assertTrue(os.path.islink(self.link))
        self.assertEqual(os.readlink(self.link), bridge.slave_path)
        self.assertTrue(os.path.exists(self.link))
        bridge.stop()
        self.assertFalse(os.path.lexists(self.link))
        bridge.stop()  # double stop is a no-op, must not raise
        self.bridge = None  # already stopped; tearDown would redo it

    def test_stats_count_forwarded_bytes(self) -> None:
        bridge = self.start_bridge(
            SourceConfig.udp_listen(0, host="127.0.0.1")
        )
        slave = self.open_virtual_device()
        udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        udp.settimeout(TIMEOUT)
        udp.connect(("127.0.0.1", bridge.source_port))
        try:
            udp.send(b"1234567890")
            self.assertEqual(read_exactly_fd(slave, 10), b"1234567890")
            write_all_fd(slave, b"abcde")
            data, _ = udp.recvfrom(65536)
            self.assertEqual(data, b"abcde")
            # Counters are updated by the bridge thread; give it a beat.
            deadline = time.monotonic() + TIMEOUT
            while time.monotonic() < deadline:
                stats = bridge.stats
                if (stats["bytes_source_to_pty"] >= 10
                        and stats["bytes_pty_to_source"] >= 5):
                    break
                time.sleep(0.02)
            self.assertGreaterEqual(stats["bytes_source_to_pty"], 10)
            self.assertGreaterEqual(stats["bytes_pty_to_source"], 5)
        finally:
            udp.close()


class TestWebApi(BridgeTestCase):
    """Local web interface: HTML page + JSON start/status/stop API."""

    def _request(self, base, path, payload=None):
        if payload is None:
            req = urllib.request.Request(base + path)
        else:
            req = urllib.request.Request(
                base + path,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return resp.status, resp.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode("utf-8")

    def test_web_interface_udp_roundtrip(self) -> None:
        server = make_web_server("127.0.0.1", 0)  # random free port
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        udp.settimeout(TIMEOUT)
        try:
            status, html = self._request(base, "/")
            self.assertEqual(status, 200)
            self.assertIn("HGCS virtual-serial bridge", html)
            self.assertIn("/api/start", html)

            status, body = self._request(base, "/api/status")
            self.assertEqual(status, 200)
            self.assertFalse(json.loads(body)["running"])

            # Bad source kind -> 400, bridge stays stopped.
            status, body = self._request(
                base, "/api/start", {"kind": "carrier-pigeon"})
            self.assertEqual(status, 400)
            self.assertFalse(json.loads(body)["ok"])

            status, body = self._request(base, "/api/start", {
                "kind": "udp-listen", "host": "127.0.0.1", "port": 0,
                "link_path": self.link,
            })
            self.assertEqual(status, 200, body)
            started = json.loads(body)
            self.assertTrue(started["running"])
            self.assertEqual(started["virtual_device"], self.link)
            udp_port = started["source_port"]
            self.assertIsInstance(udp_port, int)
            self.assertTrue(os.path.islink(self.link))

            slave = self.open_virtual_device()
            udp.connect(("127.0.0.1", udp_port))
            udp.send(b"web-api-down")
            self.assertEqual(
                read_exactly_fd(slave, len(b"web-api-down")), b"web-api-down")
            write_all_fd(slave, b"web-api-up")
            data, _addr = udp.recvfrom(65536)
            self.assertEqual(data, b"web-api-up")

            status, body = self._request(base, "/api/status")
            self.assertEqual(status, 200)
            info = json.loads(body)
            self.assertTrue(info["running"])
            self.assertGreaterEqual(
                info["stats"]["bytes_source_to_virtual"], len(b"web-api-down"))
            self.assertGreaterEqual(
                info["stats"]["bytes_virtual_to_source"], len(b"web-api-up"))
            self.assertTrue(info["log"])

            status, body = self._request(base, "/api/stop", {})
            self.assertEqual(status, 200)
            self.assertFalse(json.loads(body)["running"])
            self.assertFalse(os.path.lexists(self.link))

            # Stop is idempotent; unknown route is a JSON 404.
            status, _body = self._request(base, "/api/stop", {})
            self.assertEqual(status, 200)
            status, body = self._request(base, "/api/nope")
            self.assertEqual(status, 404)
            self.assertFalse(json.loads(body)["ok"])
        finally:
            udp.close()
            server.controller.stop_bridge()
            server.shutdown()
            server.server_close()
            thread.join(TIMEOUT)


class WebApiTestCase(BridgeTestCase):
    """Shared helpers for web-API security / validation tests."""

    @contextlib.contextmanager
    def web_server(self):
        server = make_web_server("127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            yield server, base
        finally:
            server.controller.stop_bridge()
            server.shutdown()
            server.server_close()
            thread.join(TIMEOUT)

    def request(self, base, path, payload=None, headers=None, raw=None,
                content_type="application/json"):
        hdrs = {}
        if raw is not None:
            data = raw
            if content_type is not None:
                hdrs["Content-Type"] = content_type
            method = "POST"
        elif payload is not None:
            data = json.dumps(payload).encode("utf-8")
            if content_type is not None:
                hdrs["Content-Type"] = content_type
            method = "POST"
        else:
            data = None
            method = "GET"
        hdrs.update(headers or {})
        req = urllib.request.Request(base + path, data=data,
                                     headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return resp.status, resp.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode("utf-8")

    def start_payload(self, **overrides):
        payload = {
            "kind": "udp-listen", "host": "127.0.0.1", "port": 0,
            "link_path": self.link,
        }
        payload.update(overrides)
        return payload

    def assert_not_running(self, base):
        status, body = self.request(base, "/api/status")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["running"])


class TestWebApiCsrf(WebApiTestCase):
    """Drive-by CSRF: any visited web page can blind-POST loopback."""

    def test_simple_request_poc_blocked(self) -> None:
        # Exact review PoC: CORS simple request (text/plain, no
        # preflight) + foreign Origin must not start the bridge or
        # create the attacker-chosen symlink.
        poc_link = os.path.join(self.tmp.name, "hgcs_csrf_poc")
        with self.web_server() as (_server, base):
            status, body = self.request(
                base, "/api/start",
                raw=json.dumps(self.start_payload(
                    link_path=poc_link)).encode("utf-8"),
                content_type="text/plain",
                headers={"Origin": "https://evil.example"},
            )
            self.assertIn(status, (403, 415), body)
            self.assertFalse(json.loads(body)["ok"])
            self.assert_not_running(base)
            self.assertFalse(os.path.lexists(poc_link))

    def test_json_with_foreign_origin_or_referer_blocked(self) -> None:
        with self.web_server() as (server, base):
            port = server.server_address[1]
            for headers in (
                {"Origin": "https://evil.example"},
                {"Origin": "null"},
                # Another local origin (different port) is still
                # cross-origin and must not drive the bridge.
                {"Origin": f"http://127.0.0.1:{port + 1}"},
                {"Origin": f"http://localhost:{port + 1}"},
                {"Referer": "https://evil.example/attack.html"},
                {"Sec-Fetch-Site": "cross-site"},
                {"Sec-Fetch-Site": "same-site"},
            ):
                status, body = self.request(
                    base, "/api/start", self.start_payload(),
                    headers=headers)
                self.assertEqual(status, 403, (headers, body))
                self.assertFalse(json.loads(body)["ok"])
            self.assert_not_running(base)
            self.assertFalse(os.path.lexists(self.link))

    def test_text_plain_without_origin_rejected_415(self) -> None:
        with self.web_server() as (_server, base):
            status, body = self.request(
                base, "/api/start",
                raw=json.dumps(self.start_payload()).encode("utf-8"),
                content_type="text/plain")
            self.assertEqual(status, 415, body)
            self.assert_not_running(base)
            # No Content-Type at all is equally not JSON.
            status, body = self.request(
                base, "/api/stop", raw=b"{}", content_type=None)
            self.assertEqual(status, 415, body)

    def test_same_origin_and_no_origin_json_start_stop(self) -> None:
        with self.web_server() as (server, base):
            port = server.server_address[1]
            same_origin = {
                "Origin": f"http://127.0.0.1:{port}",
                "Referer": f"http://127.0.0.1:{port}/",
                "Sec-Fetch-Site": "same-origin",
            }
            status, body = self.request(
                base, "/api/start", self.start_payload(),
                headers=same_origin)
            self.assertEqual(status, 200, body)
            self.assertTrue(json.loads(body)["running"])

            # A foreign page cannot stop the running bridge either.
            status, body = self.request(
                base, "/api/stop", {},
                headers={"Origin": "https://evil.example"})
            self.assertEqual(status, 403, body)
            status, body = self.request(base, "/api/status")
            self.assertTrue(json.loads(body)["running"])

            status, body = self.request(
                base, "/api/stop", {}, headers=same_origin)
            self.assertEqual(status, 200, body)
            self.assertFalse(json.loads(body)["running"])

            # Local CLI/curl: no Origin, but JSON content type.
            status, body = self.request(
                base, "/api/start", self.start_payload())
            self.assertEqual(status, 200, body)
            self.assertTrue(json.loads(body)["running"])
            status, body = self.request(base, "/api/stop", {})
            self.assertEqual(status, 200, body)
            self.assertFalse(json.loads(body)["running"])


class TestWebApiValidation(WebApiTestCase):
    """Bad field types -> 400 JSON, handler stays alive."""

    def test_bad_field_types_return_400_not_crash(self) -> None:
        bad_overrides = [
            {"port": None},          # review crash: cleared port box
            {"port": "abc"}, {"port": 1.5}, {"port": True},
            {"port": -1}, {"port": 65536}, {"port": [14540]},
            {"host": None}, {"host": 123}, {"host": ""},
            {"kind": None}, {"kind": 123}, {"kind": ""},
            {"baud": None}, {"baud": "fast"}, {"baud": True},
            {"baud": 0}, {"device": None}, {"device": 123},
            {"reconnect": None}, {"reconnect": "yes"},
            {"reconnect": 1}, {"reconnect": 0},
            {"reconnect_delay": None}, {"reconnect_delay": "soon"},
            {"reconnect_delay": -1}, {"reconnect_delay": True},
            {"link_path": None}, {"link_path": 123}, {"link_path": ""},
            {"virtual_com": None}, {"virtual_com": 123},
            {"virtual_baud": None}, {"virtual_baud": "fast"},
        ]
        with self.web_server() as (_server, base):
            for overrides in bad_overrides:
                status, body = self.request(
                    base, "/api/start", self.start_payload(**overrides))
                self.assertEqual(status, 400, (overrides, body))
                self.assertFalse(json.loads(body)["ok"])
            # Non-object / malformed JSON bodies are 400 too.
            for raw in (b"[1, 2]", b'"start"', b"null", b"{not json"):
                status, body = self.request(base, "/api/start", raw=raw)
                self.assertEqual(status, 400, (raw, body))
            self.assert_not_running(base)
            # Handler survived every bad request: a valid start works.
            status, body = self.request(
                base, "/api/start", self.start_payload())
            self.assertEqual(status, 200, body)
            self.assertTrue(json.loads(body)["running"])
            status, _body = self.request(base, "/api/stop", {})
            self.assertEqual(status, 200)

    def test_reconnect_string_false_is_actually_false(self) -> None:
        # bool("false") is True -- the parser must not coerce.
        with self.web_server() as (server, base):
            for value, expected in (("false", False), ("true", True),
                                    (False, False), (True, True)):
                status, body = self.request(
                    base, "/api/start",
                    self.start_payload(reconnect=value))
                self.assertEqual(status, 200, body)
                bridge = server.controller._bridge
                self.assertIs(bridge.config.reconnect, expected)
                status, _body = self.request(base, "/api/stop", {})
                self.assertEqual(status, 200)

    def _raw_http(self, port: int, request: bytes) -> tuple[int, str]:
        with socket.create_connection(("127.0.0.1", port),
                                      timeout=TIMEOUT) as sock:
            sock.settimeout(TIMEOUT)
            sock.sendall(request)
            sock.shutdown(socket.SHUT_WR)
            chunks = []
            while True:
                data = sock.recv(65536)
                if not data:
                    break
                chunks.append(data)
        text = b"".join(chunks).decode("utf-8", "replace")
        return int(text.split(" ", 2)[1]), text

    def test_bad_content_length_rejected(self) -> None:
        with self.web_server() as (server, base):
            port = server.server_address[1]
            template = (
                b"POST /api/stop HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                b"Content-Type: application/json\r\n"
                b"Content-Length: %s\r\n\r\n{}"
            )
            status, _ = self._raw_http(port, template % b"-5")
            self.assertEqual(status, 400)   # negative
            status, _ = self._raw_http(port, template % b"abc")
            self.assertEqual(status, 400)   # non-numeric
            status, _ = self._raw_http(port, template % b"1.5")
            self.assertEqual(status, 400)   # fractional
            status, _ = self._raw_http(port, template % b"999999")
            self.assertEqual(status, 413)   # over the 64 KiB cap
            status, _ = self._raw_http(
                port, template % b"99999999999999999999999999")
            self.assertEqual(status, 413)   # absurd digit count
            # Server still alive and responsive afterwards.
            self.assert_not_running(base)


class TestIPv6(BridgeTestCase):
    """IPv6 literals must pick AF_INET6 end to end, not crash."""

    def setUp(self) -> None:
        super().setUp()
        if not socket.has_ipv6:
            self.skipTest("socket.has_ipv6 is False on this machine")
        probe = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
        try:
            probe.bind(("::1", 0))
        except OSError as exc:
            self.skipTest(f"::1 loopback unavailable here: {exc}")
        finally:
            probe.close()

    def test_parse_and_resolve_ipv6(self) -> None:
        self.assertEqual(
            hgcs_bridge.parse_host_port("[::1]:5760"), ("::1", 5760))
        family, sockaddr = hgcs_bridge._resolve_sockaddr(
            "::1", 5760, socket.SOCK_STREAM)
        self.assertEqual(family, socket.AF_INET6)
        self.assertEqual(sockaddr[0], "::1")
        self.assertEqual(sockaddr[1], 5760)
        family, _sockaddr = hgcs_bridge._resolve_sockaddr(
            "127.0.0.1", 5760, socket.SOCK_STREAM)
        self.assertEqual(family, socket.AF_INET)

    def test_udp_listen_ipv6_roundtrip(self) -> None:
        bridge = self.start_bridge(
            SourceConfig.udp_listen(0, host="::1"))
        slave = self.open_virtual_device()
        udp = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
        udp.settimeout(TIMEOUT)
        udp.connect(("::1", bridge.source_port))
        try:
            udp.send(b"v6-down")
            self.assertEqual(read_exactly_fd(slave, 7), b"v6-down")
            write_all_fd(slave, b"v6-up")
            data, _addr = udp.recvfrom(65536)
            self.assertEqual(data, b"v6-up")
        finally:
            udp.close()

    def test_udp_connect_ipv6_roundtrip(self) -> None:
        peer = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
        peer.bind(("::1", 0))
        peer.settimeout(TIMEOUT)
        try:
            self.start_bridge(
                SourceConfig.udp_connect("::1", peer.getsockname()[1]))
            slave = self.open_virtual_device()
            write_all_fd(slave, b"v6-from-browser")
            data, addr = peer.recvfrom(65536)
            self.assertEqual(data, b"v6-from-browser")
            peer.connect(addr)
            peer.send(b"v6-from-sitl")
            self.assertEqual(
                read_exactly_fd(slave, len(b"v6-from-sitl")),
                b"v6-from-sitl")
        finally:
            peer.close()

    def test_tcp_connect_ipv6_roundtrip(self) -> None:
        server = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("::1", 0))
        server.listen(1)
        server.settimeout(TIMEOUT)
        try:
            self.start_bridge(
                SourceConfig.tcp_connect("::1", server.getsockname()[1]))
            slave = self.open_virtual_device()
            conn, _addr = server.accept()
            try:
                conn.sendall(b"v6-heartbeat")
                self.assertEqual(
                    read_exactly_fd(slave, len(b"v6-heartbeat")),
                    b"v6-heartbeat")
                write_all_fd(slave, b"v6-request")
                self.assertEqual(
                    read_exactly_sock(conn, len(b"v6-request")),
                    b"v6-request")
            finally:
                conn.close()
        finally:
            server.close()

    def test_tcp_listen_ipv6_roundtrip(self) -> None:
        bridge = self.start_bridge(
            SourceConfig.tcp_listen(0, host="::1"))
        slave = self.open_virtual_device()
        client = socket.create_connection(
            ("::1", bridge.source_port), timeout=TIMEOUT)
        try:
            client.sendall(b"v6-client-to-browser")
            self.assertEqual(
                read_exactly_fd(slave, len(b"v6-client-to-browser")),
                b"v6-client-to-browser")
            write_all_fd(slave, b"v6-browser-to-client")
            self.assertEqual(
                read_exactly_sock(client, len(b"v6-browser-to-client")),
                b"v6-browser-to-client")
        finally:
            client.close()


class TestWindowsStructure(unittest.TestCase):
    """Windows ctypes path: structure checks only.

    This dev machine is Linux, so the Win32 calls themselves are NOT
    exercised here -- these tests only prove the module imports
    cleanly off Windows, the DCB/COMMTIMEOUTS layouts exist, and the
    public API accepts Windows-style configuration.  Real Windows +
    com0com behaviour remains unverified (see bridge/README.md).
    """

    def test_import_has_no_gui_or_pip_deps(self) -> None:
        self.assertNotIn("tkinter", sys.modules)
        with open(hgcs_bridge.__file__, encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn("import tkinter", source)
        self.assertNotIn("import serial", source)
        # WinDLL must only be touched behind the Windows guard.
        self.assertIn("ctypes.WinDLL", source)
        self.assertIn("if not IS_WINDOWS", source)

    def test_kernel32_use_last_error(self) -> None:
        # Without use_last_error=True, ctypes.get_last_error() never
        # sees the real Win32 error code.  Structure check only --
        # no Windows machine here to exercise the calls.
        with open(hgcs_bridge.__file__, encoding="utf-8") as fh:
            source = fh.read()
        self.assertIn(
            'ctypes.WinDLL("kernel32", use_last_error=True)', source)
        self.assertNotIn("ctypes.windll", source)
        self.assertGreaterEqual(source.count("ctypes.get_last_error()"), 5)

    def test_windows_connect_waits_for_writable(self) -> None:
        # Regression: Winsock SO_ERROR is 0 before the handshake
        # finishes, so completion must be gated on select()
        # writable/exceptional.  Fake socket + patched select --
        # real Windows behaviour remains UNVERIFIED.
        with open(hgcs_bridge.__file__, encoding="utf-8") as fh:
            source = fh.read()
        self.assertIn("_poll_connect_completion(self._source_sock)", source)
        self.assertIn("_WSAEWOULDBLOCK = 10035", source)

        class FakeSock:
            def __init__(self, so_error):
                self.so_error = so_error

            def getsockopt(self, _level, _opt):
                return self.so_error

        sock = FakeSock(0)  # SO_ERROR already reads 0 mid-handshake
        with mock.patch.object(hgcs_bridge.select, "select",
                               return_value=([], [], [])):
            self.assertIsNone(hgcs_bridge._poll_connect_completion(sock))
        with mock.patch.object(hgcs_bridge.select, "select",
                               return_value=([], [sock], [])):
            self.assertEqual(hgcs_bridge._poll_connect_completion(sock), 0)
        refused = FakeSock(10061)  # WSAECONNREFUSED
        with mock.patch.object(hgcs_bridge.select, "select",
                               return_value=([], [], [refused])):
            self.assertEqual(
                hgcs_bridge._poll_connect_completion(refused), 10061)

    def test_dcb_and_timeouts_layout(self) -> None:
        dcb_fields = {name for name, *_ in hgcs_bridge._DCB._fields_}
        for expected in ("DCBlength", "BaudRate", "ByteSize", "Parity",
                         "StopBits", "fBinary", "fDtrControl",
                         "fRtsControl"):
            self.assertIn(expected, dcb_fields)
        # MSDN: sizeof(DCB) == 28 on Win32/Win64.
        self.assertEqual(ctypes.sizeof(hgcs_bridge._DCB), 28)
        timeout_fields = [name for name, *_ in
                          hgcs_bridge._COMMTIMEOUTS._fields_]
        self.assertEqual(timeout_fields, [
            "ReadIntervalTimeout", "ReadTotalTimeoutMultiplier",
            "ReadTotalTimeoutConstant", "WriteTotalTimeoutMultiplier",
            "WriteTotalTimeoutConstant",
        ])
        self.assertEqual(ctypes.sizeof(hgcs_bridge._COMMTIMEOUTS), 20)

    def test_windows_serial_port_guards_off_windows(self) -> None:
        port = WindowsSerialPort("COM10", baud=57600)
        self.assertEqual(port.port, "COM10")
        self.assertEqual(port._device_path(), "\\\\.\\COM10")
        self.assertFalse(port.is_open)
        if not sys.platform.startswith("win"):
            with self.assertRaises(RuntimeError):
                port.open()

    def test_windows_style_config_constructs(self) -> None:
        config = SourceConfig.tty("COM3", baud=115200)
        bridge = VirtualTtyBridge(config, virtual_com="COM10")
        self.assertEqual(bridge.virtual_com, "COM10")
        self.assertEqual(bridge.stats["virtual_com"], "COM10")
        self.assertIn("COM3", bridge.stats["source"])
        self.assertFalse(bridge.running)


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromModule(
        sys.modules[__name__]
    )
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    passed = (
        result.testsRun
        - len(result.failures)
        - len(result.errors)
        - len(result.skipped)
    )
    print(
        f"PASS={passed} FAIL={len(result.failures)} "
        f"ERROR={len(result.errors)} SKIPPED={len(result.skipped)} "
        f"TOTAL={result.testsRun}"
    )
    sys.exit(0 if result.wasSuccessful() else 1)
