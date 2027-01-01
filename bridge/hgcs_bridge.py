#!/usr/bin/env python3
"""HGCS virtual-serial bridge -- one file for Windows / Linux / macOS.

Browsers cannot open raw UDP/TCP sockets, but they can open a serial
device through Web Serial.  This small bridge therefore exposes a
*virtual* serial device and forwards bytes bidirectionally between it
and one real byte source:

* UDP  -- listen for a SITL (e.g. PX4/ArduPilot on UDP 14540) or
  connect out to a UDP endpoint.  In listen mode replies go back to
  the most recently seen sender address.
* TCP  -- connect to a flight controller / SITL (e.g. TCP 5760) or
  listen and accept one TCP client at a time.
* TTY  -- open a real serial device (``/dev/ttyUSB0`` telemetry radio
  on Linux/macOS, ``COM3`` on Windows) and forward it.

Virtual device per platform, same file, no compilation, no pip
packages (Python 3 standard library only):

* Linux / macOS: a PTY pair, symlinked to a stable name such as
  ``/tmp/ttyACM_HGCS``; the browser opens that path via Web Serial.
* Windows: no PTY exists, so the bridge opens one end of a com0com
  virtual COM pair (e.g. ``--virtual-com COM10``) through the Win32
  serial API via ``ctypes`` (no pyserial); the browser picks the
  other end (``COM11``).  Installing com0com is a one-time driver
  step -- see ``WINDOWS_GUIDANCE`` / bridge/README.md.

The small control interface is a local web page served by the stdlib
``http.server`` (``--web``, ``--gui`` kept as a compatibility alias),
identical on all three platforms; there is no GUI-toolkit dependency.

The HGCS web UI then just opens the virtual device with Web Serial
and speaks MAVLink (or any byte protocol) over it; the bridge is
protocol-agnostic and never parses the stream.

Usage examples (same file everywhere)::

    python hgcs_bridge.py --web
    python hgcs_bridge.py --udp-listen 14540 --link /tmp/ttyACM_HGCS
    python hgcs_bridge.py --tcp-connect 127.0.0.1:5760
    python hgcs_bridge.py --tty /dev/ttyUSB0 --baud 57600
    python hgcs_bridge.py --udp-listen 14540 --virtual-com COM10   (Windows)
    python hgcs_bridge.py --tty COM3 --baud 57600 --virtual-com COM10
"""

from __future__ import annotations

import argparse
import collections
import ctypes
import errno
import json
import math
import os
import re
import select
import selectors
import signal
import socket
import sys
import threading
import time
import webbrowser
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

__all__ = [
    "SourceConfig",
    "VirtualTtyBridge",
    "WindowsSerialPort",
    "BridgeController",
    "WINDOWS_GUIDANCE",
    "DEFAULT_LINK",
    "DEFAULT_WEB_PORT",
    "parse_host_port",
    "make_web_server",
    "run_web",
    "run_gui",
    "main",
]

DEFAULT_LINK = "/tmp/ttyACM_HGCS"
DEFAULT_WEB_PORT = 8765
_READ_SIZE = 65536
_MAX_BUFFER = 8 * 1024 * 1024  # per direction; excess is dropped+counted
_MAX_REQUEST_BODY = 65536  # web API JSON bodies are tiny; cap them

# Winsock error codes.  On Windows, connect_ex() returns these (not the
# POSIX errno values), so the nonblocking-connect state machine must
# recognise both spellings.  Values per MSDN / WinSock2.h.
_WSAEWOULDBLOCK = 10035
_WSAEINPROGRESS = 10036
_WSAEALREADY = 10037
_WSAEISCONN = 10056
_CONNECT_IN_PROGRESS = frozenset({
    errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EALREADY,
    _WSAEWOULDBLOCK, _WSAEINPROGRESS, _WSAEALREADY,
})
_CONNECT_DONE = frozenset({0, errno.EISCONN, _WSAEISCONN})

IS_WINDOWS = sys.platform.startswith("win")

WINDOWS_GUIDANCE = (
    "Windows has no PTY, so the virtual device there is one end of a "
    "com0com virtual COM pair (one-time driver install):\n"
    "  1. Install com0com (https://com0com.sourceforge.net/) and create a\n"
    "     virtual COM pair, e.g. COM10 <-> COM11 (com0com setup GUI or\n"
    "     `setupc.exe install PortName=COM10 PortName=COM11`).\n"
    "  2. Run this bridge on one end, e.g.:\n"
    "       python hgcs_bridge.py --udp-listen 14540 --virtual-com COM10\n"
    "     (or --web and fill in the virtual COM field).\n"
    "  3. In the HGCS web page, pick the other end (COM11) in the Web\n"
    "     Serial device picker.\n"
    "No pyserial / pip package is needed: the bridge talks to COM ports\n"
    "through the Win32 API via ctypes.  Without com0com there is no\n"
    "virtual device on Windows -- use a real USB serial device instead."
)


# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

_SOURCE_KINDS = ("udp-listen", "udp-connect", "tcp-connect", "tcp-listen", "tty")


@dataclass
class SourceConfig:
    """Where the bytes come from.  ``kind`` is one of ``_SOURCE_KINDS``."""

    kind: str
    host: str = "127.0.0.1"
    port: int | None = None
    device: str | None = None
    baud: int = 57600
    reconnect: bool = True
    reconnect_delay: float = 1.0

    def __post_init__(self) -> None:
        # Strict types: JSON null / "false" / 1.5 / True must fail here
        # with ValueError, never crash a caller with TypeError or be
        # silently coerced (bool("false") is True!).
        if not isinstance(self.kind, str) or self.kind not in _SOURCE_KINDS:
            raise ValueError(
                f"unknown source kind {self.kind!r}; expected one of {_SOURCE_KINDS}"
            )
        if not isinstance(self.host, str) or not self.host.strip():
            raise ValueError(f"host must be a non-empty string, got {self.host!r}")
        self.host = self.host.strip()
        if isinstance(self.baud, bool) or not isinstance(self.baud, int) \
                or not (1 <= self.baud <= 10_000_000):
            raise ValueError(f"baud must be an integer in 1..10000000, got {self.baud!r}")
        if not isinstance(self.reconnect, bool):
            raise ValueError(f"reconnect must be a boolean, got {self.reconnect!r}")
        if isinstance(self.reconnect_delay, bool) \
                or not isinstance(self.reconnect_delay, (int, float)) \
                or not math.isfinite(self.reconnect_delay) \
                or self.reconnect_delay < 0:
            raise ValueError(
                f"reconnect_delay must be a finite number >= 0, "
                f"got {self.reconnect_delay!r}"
            )
        self.reconnect_delay = float(self.reconnect_delay)
        if self.kind == "tty":
            if not isinstance(self.device, str) or not self.device.strip():
                raise ValueError(
                    "tty source requires device=... (e.g. /dev/ttyUSB0), "
                    f"got {self.device!r}"
                )
            self.device = self.device.strip()
        else:
            if isinstance(self.port, bool) or not isinstance(self.port, int):
                raise ValueError(
                    f"{self.kind} source requires an integer port, "
                    f"got {self.port!r}"
                )
            if not (0 <= self.port <= 65535):
                raise ValueError(f"port out of range: {self.port!r}")

    # Convenience constructors -------------------------------------------
    @classmethod
    def udp_listen(cls, port: int, host: str = "0.0.0.0", **kw) -> "SourceConfig":
        return cls(kind="udp-listen", host=host, port=port, **kw)

    @classmethod
    def udp_connect(cls, host: str, port: int, **kw) -> "SourceConfig":
        return cls(kind="udp-connect", host=host, port=port, **kw)

    @classmethod
    def tcp_connect(cls, host: str, port: int, **kw) -> "SourceConfig":
        return cls(kind="tcp-connect", host=host, port=port, **kw)

    @classmethod
    def tcp_listen(cls, port: int, host: str = "0.0.0.0", **kw) -> "SourceConfig":
        return cls(kind="tcp-listen", host=host, port=port, **kw)

    @classmethod
    def tty(cls, device: str, baud: int = 57600, **kw) -> "SourceConfig":
        return cls(kind="tty", device=device, baud=baud, **kw)

    def describe(self) -> str:
        if self.kind == "tty":
            return f"tty {self.device} @ {self.baud} baud"
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{self.kind} {host}:{self.port}"


def parse_host_port(text: str, default_host: str | None = None) -> tuple[str, int]:
    """Parse ``host:port`` (also ``[::1]:5760``) or a bare ``port``."""
    text = text.strip()
    if text.startswith("["):  # IPv6 literal
        host, sep, port = text[1:].partition("]:")
        if not sep:
            raise ValueError(f"expected [host]:port, got {text!r}")
        return host, int(port)
    if ":" in text:
        host, _, port = text.rpartition(":")
        if not host:
            raise ValueError(f"expected host:port, got {text!r}")
        return host, int(port)
    if default_host is None:
        raise ValueError(f"expected host:port, got {text!r}")
    return default_host, int(text)


def _resolve_sockaddr(host: str, port: int, socktype: int,
                      *, passive: bool = False) -> tuple[int, tuple]:
    """Resolve ``host`` to (address family, sockaddr) for a socket.

    IPv6 literals (``::1``, from ``parse_host_port("[::1]:5760")``)
    yield AF_INET6; IPv4 literals yield AF_INET.  For host *names*
    IPv4 is preferred when both families resolve, preserving the
    pre-IPv6 behaviour (a SITL listening on 127.0.0.1 must not be
    missed because ``localhost`` resolved to ::1 first); a name that
    only resolves to IPv6 still works.
    """
    flags = socket.AI_PASSIVE if passive else 0
    infos = socket.getaddrinfo(
        host or None, port, socket.AF_UNSPEC, socktype, 0, flags
    )
    if not infos:
        raise socket.gaierror(f"cannot resolve host {host!r}")
    for wanted in (socket.AF_INET, socket.AF_INET6):
        for family, _type, _proto, _canon, sockaddr in infos:
            if family == wanted:
                return family, sockaddr
    family, _type, _proto, _canon, sockaddr = infos[0]
    return family, sockaddr


def _make_socket(host: str, port: int, socktype: int,
                 *, passive: bool = False) -> tuple[socket.socket, tuple]:
    """Create a socket of the right family for ``host`` (v4 or v6)."""
    family, sockaddr = _resolve_sockaddr(host, port, socktype, passive=passive)
    return socket.socket(family, socktype), sockaddr


def _poll_connect_completion(sock: socket.socket) -> int | None:
    """Nonblocking TCP connect completion check.

    Returns ``None`` while the handshake is still in flight, ``0``
    when connected, or the SO_ERROR code on failure.

    The select() gate is the whole point on Windows: Winsock reports
    ``SO_ERROR == 0`` *before* the handshake finishes, so polling
    SO_ERROR alone (the old _run_windows code) declares a connection
    that does not exist yet.  Per MSDN, a nonblocking connect is
    complete when the socket becomes writable (success) or
    exceptional (failure); only then is SO_ERROR meaningful.  The
    same semantics hold on POSIX.  UNVERIFIED on real Windows --
    structure/unit tested with a fake socket, see bridge/README.md.
    """
    _readable, writable, exceptional = select.select([], [sock], [sock], 0)
    if not writable and not exceptional:
        return None  # still connecting; SO_ERROR would lie (0)
    return sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)


# --------------------------------------------------------------------------
# Web-API payload field validation (strict types, no silent coercion)
# --------------------------------------------------------------------------

_INT_TEXT_RE = re.compile(r"^[+-]?\d+$")


def _field_bool(payload: dict, name: str) -> bool:
    """Boolean field: only a real bool or "true"/"false" text.

    ``bool("false")`` is True in Python, so truthiness coercion is
    banned here; anything else (1, "yes", null, ...) is a 400.
    """
    value = payload[name]
    if isinstance(value, bool):
        return value
    if isinstance(value, str) and value.strip().lower() in ("true", "false"):
        return value.strip().lower() == "true"
    raise ValueError(f"{name} must be true or false, got {value!r}")


def _field_int(payload: dict, name: str, *, minimum: int,
               maximum: int) -> int:
    value = payload[name]
    if isinstance(value, bool):
        raise ValueError(f"{name} must be an integer, got {value!r}")
    if isinstance(value, str) and _INT_TEXT_RE.match(value.strip()):
        value = int(value.strip())
    if not isinstance(value, int):
        raise ValueError(f"{name} must be an integer, got {value!r}")
    if not (minimum <= value <= maximum):
        raise ValueError(
            f"{name} out of range {minimum}..{maximum}: {value!r}"
        )
    return value


def _field_number(payload: dict, name: str, *, minimum: float,
                  maximum: float) -> float:
    value = payload[name]
    if isinstance(value, bool):
        raise ValueError(f"{name} must be a number, got {value!r}")
    if isinstance(value, str):
        try:
            value = float(value.strip())
        except ValueError:
            raise ValueError(
                f"{name} must be a number, got {payload[name]!r}"
            ) from None
    if not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number, got {value!r}")
    if not (minimum <= value <= maximum):
        raise ValueError(
            f"{name} out of range {minimum}..{maximum}: {value!r}"
        )
    return float(value)


def _field_str(payload: dict, name: str) -> str:
    value = payload[name]
    if not isinstance(value, str) or not value.strip():
        raise ValueError(
            f"{name} must be a non-empty string, got {value!r}"
        )
    return value.strip()


# --------------------------------------------------------------------------
# Windows serial via ctypes / Win32 API (no pyserial)
#
# The DCB / COMMTIMEOUTS structure *definitions* below use only plain
# ctypes, so defining them is harmless on Linux/macOS and lets tests
# check the layout anywhere.  ``ctypes.WinDLL`` is touched exclusively
# inside WindowsSerialPort.open(), which refuses to run off Windows,
# so importing this module never requires Windows.
# --------------------------------------------------------------------------

class _DCB(ctypes.Structure):
    """Win32 DCB (device control block) -- layout per MSDN."""

    _fields_ = [
        ("DCBlength", ctypes.c_uint32),
        ("BaudRate", ctypes.c_uint32),
        ("fBinary", ctypes.c_uint32, 1),
        ("fParity", ctypes.c_uint32, 1),
        ("fOutxCtsFlow", ctypes.c_uint32, 1),
        ("fOutxDsrFlow", ctypes.c_uint32, 1),
        ("fDtrControl", ctypes.c_uint32, 2),
        ("fDsrSensitivity", ctypes.c_uint32, 1),
        ("fTXContinueOnXoff", ctypes.c_uint32, 1),
        ("fOutX", ctypes.c_uint32, 1),
        ("fInX", ctypes.c_uint32, 1),
        ("fErrorChar", ctypes.c_uint32, 1),
        ("fNull", ctypes.c_uint32, 1),
        ("fRtsControl", ctypes.c_uint32, 2),
        ("fAbortOnError", ctypes.c_uint32, 1),
        ("fDummy2", ctypes.c_uint32, 17),
        ("wReserved", ctypes.c_uint16),
        ("XonLim", ctypes.c_uint16),
        ("XoffLim", ctypes.c_uint16),
        ("ByteSize", ctypes.c_uint8),
        ("Parity", ctypes.c_uint8),      # 0 = NOPARITY
        ("StopBits", ctypes.c_uint8),    # 0 = ONESTOPBIT
        ("XonChar", ctypes.c_char),
        ("XoffChar", ctypes.c_char),
        ("ErrorChar", ctypes.c_char),
        ("EofChar", ctypes.c_char),
        ("EvtChar", ctypes.c_char),
        ("wReserved1", ctypes.c_uint16),
    ]


class _COMMTIMEOUTS(ctypes.Structure):
    """Win32 COMMTIMEOUTS -- layout per MSDN."""

    _fields_ = [
        ("ReadIntervalTimeout", ctypes.c_uint32),
        ("ReadTotalTimeoutMultiplier", ctypes.c_uint32),
        ("ReadTotalTimeoutConstant", ctypes.c_uint32),
        ("WriteTotalTimeoutMultiplier", ctypes.c_uint32),
        ("WriteTotalTimeoutConstant", ctypes.c_uint32),
    ]


_COM_PORT_RE = re.compile(r"^COM\d+$", re.IGNORECASE)


def _is_com_port(name: str | None) -> bool:
    return bool(name) and bool(_COM_PORT_RE.match(name.strip()))


class WindowsSerialPort:
    """A Windows COM port opened through the Win32 API via ctypes.

    Used both for the virtual device (one end of a com0com pair, e.g.
    ``COM10``) and for a real TTY source (``COM3`` telemetry radio).
    8N1, DTR/RTS asserted, short read/write timeouts so the forwarding
    loop can poll: ``read()`` returns ``b""`` on timeout (not EOF --
    a real error raises ``OSError``), ``write()`` may return a short
    count on timeout.

    UNVERIFIED on real Windows/com0com hardware from the Linux dev
    machine: structure layout and call sequence follow MSDN, and the
    class is structure-checked by tests, but no Windows run has been
    performed yet.  See bridge/README.md "未驗證清單".
    """

    # Win32 constants (MSDN).
    _GENERIC_READ = 0x80000000
    _GENERIC_WRITE = 0x40000000
    _OPEN_EXISTING = 3
    _INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    _DTR_CONTROL_ENABLE = 1
    _RTS_CONTROL_ENABLE = 1
    _PURGE_TXABORT = 0x0001
    _PURGE_RXABORT = 0x0002
    _PURGE_TXCLEAR = 0x0004
    _PURGE_RXCLEAR = 0x0008

    def __init__(self, port: str, baud: int = 57600,
                 read_timeout_ms: int = 5, write_timeout_ms: int = 200) -> None:
        self.port = port.strip().upper() if port else port
        self.baud = int(baud)
        self.read_timeout_ms = int(read_timeout_ms)
        self.write_timeout_ms = int(write_timeout_ms)
        self._handle = None
        self._kernel32 = None

    @property
    def is_open(self) -> bool:
        return self._handle is not None

    def _device_path(self) -> str:
        # \\.\COM10 form works for every port number (plain "COM10"
        # only reliably works for COM1..COM9).
        return "\\\\.\\" + self.port

    def open(self) -> "WindowsSerialPort":
        if not IS_WINDOWS:
            raise RuntimeError(
                "WindowsSerialPort requires Windows (Win32 serial API); "
                f"current platform is {sys.platform!r}. On Linux/macOS "
                "the bridge uses a PTY + termios instead."
            )
        if not _is_com_port(self.port):
            raise ValueError(
                f"expected a COM port name like COM10, got {self.port!r}"
            )
        # use_last_error=True is REQUIRED: without it ctypes does not
        # capture the Win32 last-error code around each call, and
        # every ctypes.get_last_error() below reads a stale/zero code
        # instead of the real failure (access denied, port absent...).
        # win32-only; never touched elsewhere.
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.restype = ctypes.c_void_p
        kernel32.CreateFileW.argtypes = [
            ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32,
            ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        kernel32.ReadFile.restype = ctypes.c_int
        kernel32.ReadFile.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
        ]
        kernel32.WriteFile.restype = ctypes.c_int
        kernel32.WriteFile.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
        ]
        kernel32.GetCommState.restype = ctypes.c_int
        kernel32.GetCommState.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(_DCB),
        ]
        kernel32.SetCommState.restype = ctypes.c_int
        kernel32.SetCommState.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(_DCB),
        ]
        kernel32.SetCommTimeouts.restype = ctypes.c_int
        kernel32.SetCommTimeouts.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(_COMMTIMEOUTS),
        ]
        kernel32.PurgeComm.restype = ctypes.c_int
        kernel32.PurgeComm.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.CloseHandle.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        self._kernel32 = kernel32

        handle = kernel32.CreateFileW(
            self._device_path(),
            self._GENERIC_READ | self._GENERIC_WRITE,
            0,                      # no sharing: exclusive access
            None,                   # default security attributes
            self._OPEN_EXISTING,
            0,                      # synchronous I/O (timeouts poll)
            None,                   # no template file
        )
        if handle is None or handle == self._INVALID_HANDLE_VALUE:
            raise ctypes.WinError(ctypes.get_last_error())
        self._handle = handle
        try:
            self._configure()
        except BaseException:
            self.close()
            raise
        return self

    def _configure(self) -> None:
        kernel32 = self._kernel32
        dcb = _DCB()
        dcb.DCBlength = ctypes.sizeof(_DCB)
        if not kernel32.GetCommState(self._handle, ctypes.byref(dcb)):
            raise ctypes.WinError(ctypes.get_last_error())
        dcb.BaudRate = self.baud
        dcb.ByteSize = 8
        dcb.Parity = 0              # NOPARITY -> 8N1
        dcb.StopBits = 0            # ONESTOPBIT
        dcb.fBinary = 1
        dcb.fParity = 0
        dcb.fOutxCtsFlow = 0
        dcb.fOutxDsrFlow = 0
        dcb.fDtrControl = self._DTR_CONTROL_ENABLE
        dcb.fRtsControl = self._RTS_CONTROL_ENABLE
        dcb.fOutX = 0               # no XON/XOFF software flow control
        dcb.fInX = 0
        dcb.fAbortOnError = 0
        if not kernel32.SetCommState(self._handle, ctypes.byref(dcb)):
            raise ctypes.WinError(ctypes.get_last_error())
        timeouts = _COMMTIMEOUTS(
            ReadIntervalTimeout=self.read_timeout_ms,
            ReadTotalTimeoutMultiplier=0,
            ReadTotalTimeoutConstant=self.read_timeout_ms,
            WriteTotalTimeoutMultiplier=0,
            WriteTotalTimeoutConstant=self.write_timeout_ms,
        )
        if not kernel32.SetCommTimeouts(self._handle, ctypes.byref(timeouts)):
            raise ctypes.WinError(ctypes.get_last_error())
        kernel32.PurgeComm(
            self._handle,
            self._PURGE_RXCLEAR | self._PURGE_TXCLEAR
            | self._PURGE_RXABORT | self._PURGE_TXABORT,
        )

    def read(self, size: int = _READ_SIZE) -> bytes:
        """Read up to ``size`` bytes; ``b""`` means timeout, not EOF."""
        if self._handle is None:
            raise OSError(f"{self.port} is not open")
        buffer = ctypes.create_string_buffer(size)
        read_count = ctypes.c_uint32(0)
        ok = self._kernel32.ReadFile(
            self._handle, buffer, size, ctypes.byref(read_count), None
        )
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())
        return buffer.raw[:read_count.value]

    def write(self, data: bytes) -> int:
        """Write bytes; may return a short count on write timeout."""
        if self._handle is None:
            raise OSError(f"{self.port} is not open")
        if not data:
            return 0
        buffer = ctypes.create_string_buffer(bytes(data), len(data))
        written = ctypes.c_uint32(0)
        ok = self._kernel32.WriteFile(
            self._handle, buffer, len(data), ctypes.byref(written), None
        )
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())
        return written.value

    def close(self) -> None:
        handle, self._handle = self._handle, None
        if handle is not None and self._kernel32 is not None:
            self._kernel32.CloseHandle(handle)


# --------------------------------------------------------------------------
# termios helpers (POSIX only; imported lazily so --help works anywhere)
# --------------------------------------------------------------------------

def _baud_constant(baud: int) -> int:
    import termios

    const = getattr(termios, f"B{baud}", None)
    if const is None:
        supported = sorted(
            int(name[1:])
            for name in dir(termios)
            if name.startswith("B") and name[1:].isdigit()
        )
        raise ValueError(f"unsupported baud rate {baud}; supported: {supported}")
    return const


def _set_raw(fd: int) -> None:
    import termios
    import tty

    # TCSANOW, not tty.setraw's TCSAFLUSH default: flushing would
    # discard bytes that arrived before we finished configuring.
    tty.setraw(fd, termios.TCSANOW)


def _configure_serial(fd: int, baud: int) -> None:
    """Raw 8N1 at ``baud`` on an already-open serial fd."""
    import termios
    import tty

    tty.setraw(fd, termios.TCSANOW)
    attrs = termios.tcgetattr(fd)
    speed = _baud_constant(baud)
    attrs[4] = speed  # ispeed
    attrs[5] = speed  # ospeed
    # CLOCAL: ignore modem control lines; CREAD: enable receiver.
    attrs[2] |= termios.CLOCAL | termios.CREAD
    termios.tcsetattr(fd, termios.TCSANOW, attrs)


# --------------------------------------------------------------------------
# The bridge
# --------------------------------------------------------------------------

@dataclass
class _Stats:
    bytes_source_to_pty: int = 0   # forwarded source -> virtual device
    bytes_pty_to_source: int = 0   # forwarded virtual device -> source
    dropped_bytes: int = 0         # buffer overflow / no UDP peer yet
    connections: int = 0           # successful source (re)connections
    reconnects: int = 0            # reconnection attempts after a drop
    errors: int = 0


class VirtualTtyBridge:
    """Forward bytes between a source and a virtual serial device.

    ``source_config`` is a :class:`SourceConfig` (or a dict of its
    fields).  On Linux/macOS ``link_path`` is the stable PTY symlink
    name the browser picks, e.g. ``/tmp/ttyACM_HGCS``.  On Windows
    pass ``virtual_com="COM10"`` -- one end of a com0com pair; the
    browser picks the other end.  (A ``link_path`` that looks like
    ``COM10`` is also accepted as ``virtual_com`` on Windows.)
    ``on_status`` (optional) is called with human-readable status
    strings from the bridge thread.

    Lifecycle: ``start()`` creates the virtual device (PTY + symlink,
    or opens the virtual COM port) and spawns the forwarding thread;
    ``stop()`` tears everything down and removes the symlink.  Both
    are idempotent-ish (double ``stop()`` is a no-op).  Listening
    sockets are bound synchronously in ``start()`` so bind errors
    raise immediately and ``source_port`` is valid on return;
    TCP-connect / TTY sources connect in the background and
    auto-reconnect (unless ``reconnect=False``), buffering virtual
    device input meanwhile.
    """

    def __init__(
        self,
        source_config: SourceConfig | dict,
        link_path: str = DEFAULT_LINK,
        on_status=None,
        virtual_com: str | None = None,
        virtual_baud: int = 57600,
    ) -> None:
        if isinstance(source_config, dict):
            source_config = SourceConfig(**source_config)
        if not isinstance(link_path, str) or not link_path.strip():
            raise ValueError(
                f"link_path must be a non-empty string, got {link_path!r}"
            )
        if virtual_com is not None and (
                not isinstance(virtual_com, str)
                or not virtual_com.strip()):
            raise ValueError(
                f"virtual_com must be a non-empty string, got {virtual_com!r}"
            )
        if isinstance(virtual_baud, bool) \
                or not isinstance(virtual_baud, int) \
                or not (1 <= virtual_baud <= 10_000_000):
            raise ValueError(
                f"virtual_baud must be an integer in 1..10000000, "
                f"got {virtual_baud!r}"
            )
        self.config = source_config
        self.link_path = link_path
        self.on_status = on_status
        if virtual_com is None and IS_WINDOWS and _is_com_port(link_path):
            virtual_com = link_path
        self.virtual_com = virtual_com.strip().upper() if virtual_com else None
        self.virtual_baud = virtual_baud

        self._stats = _Stats()
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._status = "stopped"
        self.fatal_error: str | None = None

        self._master_fd: int | None = None
        self._slave_fd: int | None = None
        self.slave_path: str | None = None  # real /dev/pts/N (or ttysNNN)
        # Windows virtual device (com0com end), None on POSIX.
        self._virtual_serial: WindowsSerialPort | None = None

        # Source state, owned by the forwarding thread after start().
        self._listen_sock: socket.socket | None = None
        self._source_sock: socket.socket | None = None   # UDP or TCP client
        self._source_fd: int | None = None               # TTY device fd (POSIX)
        self._source_serial: WindowsSerialPort | None = None  # TTY COM (Windows)
        self._source_state = "closed"  # listening|connecting|connected|retry|closed
        self._udp_peer: tuple | None = None              # last UDP sender
        self._udp_send_fallback = False  # sendto() blocked -> connected send()
        self._next_retry = 0.0
        self._ever_connected = False

        self._to_pty = bytearray()
        self._to_source = bytearray()
        self._udp_queue: list[bytes] = []

    # -- public surface ---------------------------------------------------

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    @property
    def status(self) -> str:
        with self._lock:
            return self._status

    @property
    def virtual_device(self) -> str:
        """Name the browser picks: PTY link path, or the peer COM port
        hint on Windows (the bridge holds ``virtual_com``; the browser
        picks the other end of the com0com pair)."""
        if IS_WINDOWS:
            return self.virtual_com or "(no --virtual-com set)"
        return self.link_path

    @property
    def stats(self) -> dict:
        with self._lock:
            s = self._stats
            return {
                # Historical key names (PTY era) -- kept for compat.
                "bytes_source_to_pty": s.bytes_source_to_pty,
                "bytes_pty_to_source": s.bytes_pty_to_source,
                # Platform-neutral aliases for the same counters.
                "bytes_source_to_virtual": s.bytes_source_to_pty,
                "bytes_virtual_to_source": s.bytes_pty_to_source,
                "dropped_bytes": s.dropped_bytes,
                "connections": s.connections,
                "reconnects": s.reconnects,
                "errors": s.errors,
                "status": self._status,
                "running": self.running,
                "platform": sys.platform,
                "source": self.config.describe(),
                "link_path": self.link_path,
                "slave_path": self.slave_path,
                "virtual_com": self.virtual_com,
                "virtual_device": self.virtual_device,
                "source_port": self.source_port,
            }

    @property
    def source_port(self) -> int | None:
        """Bound port for listen modes (useful with port=0), else target."""
        if self._listen_sock is not None:
            return self._listen_sock.getsockname()[1]
        if self.config.kind == "udp-listen" and self._source_sock is not None:
            return self._source_sock.getsockname()[1]
        return self.config.port

    def start(self) -> None:
        if self.running:
            return
        if IS_WINDOWS:
            if not self.virtual_com:
                raise RuntimeError(
                    "Windows needs --virtual-com COMx (one end of a "
                    "com0com pair).\n" + WINDOWS_GUIDANCE
                )
            if not _is_com_port(self.virtual_com):
                raise ValueError(
                    f"virtual_com must look like COM10, got {self.virtual_com!r}"
                )
        elif not hasattr(os, "openpty"):
            raise RuntimeError(
                f"PTYs are not available on platform {sys.platform!r}; "
                "the virtual-serial bridge needs Windows, Linux or macOS."
            )

        self._stop_event.clear()
        self.fatal_error = None
        try:
            if IS_WINDOWS:
                self._open_virtual_com()
            else:
                self._open_pty()
            self._prepare_source()  # binds listeners; may raise
        except BaseException:
            self._cleanup_files()
            raise

        target = self._run_windows if IS_WINDOWS else self._run
        self._thread = threading.Thread(
            target=target, name="hgcs-bridge", daemon=True
        )
        self._thread.start()
        if IS_WINDOWS:
            self._set_status(
                f"virtual device {self.virtual_com} (com0com end held by "
                f"bridge; pick the other end in the browser); "
                f"source: {self.config.describe()}"
            )
        else:
            self._set_status(
                f"virtual device {self.link_path} -> {self.slave_path}; "
                f"source: {self.config.describe()}"
            )

    def _open_virtual_com(self) -> None:
        port = WindowsSerialPort(self.virtual_com, baud=self.virtual_baud)
        port.open()  # raises OSError/WinError if com0com pair is absent
        self._virtual_serial = port
        self.slave_path = self.virtual_com

    def stop(self, timeout: float = 5.0) -> None:
        self._stop_event.set()
        thread, self._thread = self._thread, None
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout)
        self._cleanup_files()
        self._set_status("stopped")

    # -- setup ------------------------------------------------------------

    def _open_pty(self) -> None:
        master_fd, slave_fd = os.openpty()
        try:
            _set_raw(slave_fd)
            os.set_blocking(master_fd, False)
            os.set_blocking(slave_fd, False)
            slave_path = os.ttyname(slave_fd)
            self._make_link(slave_path)
        except BaseException:
            os.close(master_fd)
            os.close(slave_fd)
            raise
        self._master_fd = master_fd
        self._slave_fd = slave_fd
        self.slave_path = slave_path
        # NOTE: we keep our slave fd open for the bridge's lifetime.
        # That keeps the master side from getting EIO/EOF whenever the
        # browser disconnects, so the virtual device survives page
        # reloads.  We never read from it, so it cannot steal bytes
        # meant for the browser.

    def _make_link(self, slave_path: str) -> None:
        parent = os.path.dirname(os.path.abspath(self.link_path))
        if not os.path.isdir(parent):
            raise FileNotFoundError(
                f"link directory does not exist: {parent} "
                f"(for --link {self.link_path})"
            )
        if os.path.lexists(self.link_path):
            if os.path.islink(self.link_path) and not os.path.exists(self.link_path):
                os.unlink(self.link_path)  # stale symlink from a crashed run
            else:
                raise FileExistsError(
                    f"{self.link_path} already exists; remove it or pick "
                    "another --link path (refusing to hijack an existing device)"
                )
        os.symlink(slave_path, self.link_path)

    def _prepare_source(self) -> None:
        kind = self.config.kind
        if kind == "udp-listen":
            # Family follows the host: ::1 -> AF_INET6, 127.0.0.1 -> v4.
            sock, sockaddr = _make_socket(
                self.config.host, self.config.port,
                socket.SOCK_DGRAM, passive=True,
            )
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind(sockaddr)
            except BaseException:
                sock.close()
                raise
            sock.setblocking(False)
            self._source_sock = sock
            self._source_state = "connected"
            self._mark_connected()
        elif kind == "udp-connect":
            sock, sockaddr = _make_socket(
                self.config.host, self.config.port, socket.SOCK_DGRAM
            )
            try:
                sock.setblocking(False)
                sock.connect(sockaddr)
            except BaseException:
                sock.close()
                raise
            self._source_sock = sock
            self._source_state = "connected"
            self._mark_connected()
        elif kind == "tcp-listen":
            sock, sockaddr = _make_socket(
                self.config.host, self.config.port,
                socket.SOCK_STREAM, passive=True,
            )
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind(sockaddr)
                sock.listen(1)
            except BaseException:
                sock.close()
                raise
            sock.setblocking(False)
            self._listen_sock = sock
            self._source_state = "listening"
        else:  # tcp-connect / tty: connected by the forwarding thread
            self._source_state = "retry"
            self._next_retry = 0.0

    def _cleanup_files(self) -> None:
        for sock in (self._listen_sock, self._source_sock):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
        self._listen_sock = None
        self._source_sock = None
        if self._source_fd is not None:
            try:
                os.close(self._source_fd)
            except OSError:
                pass
            self._source_fd = None
        if self._source_serial is not None:
            self._source_serial.close()
            self._source_serial = None
        if self._virtual_serial is not None:
            self._virtual_serial.close()
            self._virtual_serial = None
        # Remove the symlink only if it still points at our PTY.
        try:
            if os.path.islink(self.link_path) and (
                self.slave_path is None
                or os.readlink(self.link_path) == self.slave_path
            ):
                os.unlink(self.link_path)
        except OSError:
            pass
        for fd in (self._master_fd, self._slave_fd):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        self._master_fd = None
        self._slave_fd = None
        self._source_state = "closed"

    # -- status / stats ----------------------------------------------------

    def _set_status(self, message: str) -> None:
        with self._lock:
            self._status = message
        if self.on_status is not None:
            try:
                self.on_status(message)
            except Exception:
                pass  # a broken callback must not kill forwarding

    def _mark_connected(self) -> None:
        with self._lock:
            self._stats.connections += 1
            if self._ever_connected:
                self._stats.reconnects += 1
            self._ever_connected = True

    def _count(self, **kw) -> None:
        with self._lock:
            for key, delta in kw.items():
                setattr(self._stats, key, getattr(self._stats, key) + delta)

    # -- forwarding thread --------------------------------------------------

    def _run(self) -> None:
        selector = selectors.DefaultSelector()
        registered: dict[str, tuple] = {}  # key -> (fileobj, events)

        def sync_selector(desired: dict[str, tuple]) -> None:
            for key in list(registered):
                if key not in desired or desired[key][0] is not registered[key][0]:
                    try:
                        selector.unregister(registered[key][0])
                    except (KeyError, ValueError, OSError):
                        pass
                    del registered[key]
            for key, (fileobj, events) in desired.items():
                if key not in registered:
                    selector.register(fileobj, events, key)
                    registered[key] = (fileobj, events)
                elif registered[key][1] != events:
                    selector.modify(fileobj, events, key)
                    registered[key] = (fileobj, events)

        try:
            while not self._stop_event.is_set():
                self._maybe_connect()
                sync_selector(self._desired_events())
                timeout = 0.1
                if self._source_state == "retry":
                    timeout = max(0.01, min(timeout, self._next_retry - time.monotonic()))
                for key, mask in selector.select(timeout):
                    if key.data == "pty":
                        if mask & selectors.EVENT_READ:
                            self._read_pty()
                        if mask & selectors.EVENT_WRITE:
                            self._flush_to_pty()
                    elif key.data == "listener":
                        self._accept_tcp()
                    elif key.data == "source":
                        self._source_event(mask)
                if self.fatal_error is not None:
                    break
        except Exception as exc:  # never die silently
            self.fatal_error = f"bridge error: {exc!r}"
            self._count(errors=1)
            self._set_status(self.fatal_error)
        finally:
            selector.close()

    def _run_windows(self) -> None:
        """Forwarding loop for Windows.

        Win32 serial handles cannot go through ``selectors``, so this
        polls: serial reads carry a short timeout (see
        WindowsSerialPort), sockets are nonblocking.  All byte
        handling (buffers, UDP peer tracking, reconnect) is shared
        with the POSIX selector loop.  UNVERIFIED on real Windows --
        see bridge/README.md.
        """
        try:
            while not self._stop_event.is_set():
                self._maybe_connect()
                if (self._listen_sock is not None
                        and self._source_sock is None):
                    self._accept_tcp()  # nonblocking; no client = no-op
                if self._source_state == "connecting":
                    # Do NOT poll SO_ERROR alone: Winsock reports
                    # SO_ERROR == 0 before the handshake completes, so
                    # the old code marked still-connecting sockets as
                    # connected on the first loop turn.  Wait for
                    # writable/exceptional via select() first
                    # (_poll_connect_completion); None = still in
                    # flight (WSAEWOULDBLOCK territory), stay put.
                    err = _poll_connect_completion(self._source_sock)
                    if err == 0:
                        self._source_state = "connected"
                        self._mark_connected()
                        self._set_status(
                            f"connected to {self.config.describe()}"
                        )
                    elif err is not None:
                        self._source_failed(
                            f"cannot connect to {self.config.describe()}: "
                            f"error {err} ({os.strerror(err)})"
                        )
                # Browser side: virtual COM (read timeout paces the loop).
                if self._virtual_serial is not None:
                    try:
                        data = self._virtual_serial.read(_READ_SIZE)
                    except OSError as exc:
                        self._count(errors=1)
                        self.fatal_error = f"virtual device read failed: {exc}"
                        self._set_status(self.fatal_error)
                        break
                    if data:
                        self._handle_virtual_data(data)
                # Source side.
                if self._source_state == "connected":
                    if self._source_sock is not None:
                        # Drain what's available without blocking.
                        for _ in range(64):
                            before = len(self._to_pty)
                            self._read_source()
                            if (self._source_state != "connected"
                                    or len(self._to_pty) == before):
                                break
                    elif self._source_serial is not None:
                        self._read_source()  # timeout read; b"" = idle
                if self._source_state == "connected":
                    self._flush_to_source()
                self._flush_to_pty()
                if self.fatal_error is not None:
                    break
                if self._virtual_serial is None:
                    time.sleep(0.005)
        except Exception as exc:  # never die silently
            self.fatal_error = f"bridge error: {exc!r}"
            self._count(errors=1)
            self._set_status(self.fatal_error)

    def _desired_events(self) -> dict[str, tuple]:
        desired: dict[str, tuple] = {}
        if self._master_fd is not None:
            events = selectors.EVENT_READ
            if self._to_pty:
                events |= selectors.EVENT_WRITE
            desired["pty"] = (self._master_fd, events)
        if self._listen_sock is not None and self._source_sock is None:
            desired["listener"] = (self._listen_sock, selectors.EVENT_READ)
        if self._source_sock is not None:
            if self._source_state == "connecting":
                desired["source"] = (self._source_sock, selectors.EVENT_WRITE)
            elif self._source_state == "connected":
                events = selectors.EVENT_READ
                if self._to_source or self._udp_queue:
                    events |= selectors.EVENT_WRITE
                desired["source"] = (self._source_sock, events)
        elif self._source_fd is not None and self._source_state == "connected":
            events = selectors.EVENT_READ
            if self._to_source:
                events |= selectors.EVENT_WRITE
            desired["source"] = (self._source_fd, events)
        return desired

    # -- source connection management ---------------------------------------

    def _maybe_connect(self) -> None:
        if self._source_state != "retry" or time.monotonic() < self._next_retry:
            return
        kind = self.config.kind
        try:
            if kind == "tcp-connect":
                # Family follows the host (::1 -> AF_INET6).  On
                # Windows connect_ex returns WSAEWOULDBLOCK (10035)
                # for an in-flight handshake; _CONNECT_IN_PROGRESS
                # covers both POSIX and Winsock spellings.
                sock, sockaddr = _make_socket(
                    self.config.host, self.config.port, socket.SOCK_STREAM
                )
                try:
                    sock.setblocking(False)
                    err = sock.connect_ex(sockaddr)
                except BaseException:
                    sock.close()
                    raise
                if err in _CONNECT_DONE:
                    self._source_sock = sock
                    self._source_state = "connected"
                    self._mark_connected()
                    self._set_status(f"connected to {self.config.describe()}")
                elif err in _CONNECT_IN_PROGRESS:
                    self._source_sock = sock
                    self._source_state = "connecting"
                else:
                    sock.close()
                    raise OSError(err, os.strerror(err))
            elif kind == "tty":
                if IS_WINDOWS:
                    port = WindowsSerialPort(
                        self.config.device, baud=self.config.baud
                    )
                    port.open()
                    self._source_serial = port
                else:
                    fd = os.open(
                        self.config.device,
                        os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK,
                    )
                    try:
                        _configure_serial(fd, self.config.baud)
                    except BaseException:
                        os.close(fd)
                        raise
                    self._source_fd = fd
                self._source_state = "connected"
                self._mark_connected()
                self._set_status(f"opened {self.config.describe()}")
        except (OSError, ValueError, RuntimeError) as exc:
            self._source_failed(f"cannot connect to {self.config.describe()}: {exc}")

    def _source_failed(self, message: str) -> None:
        """Source dropped / failed: schedule a retry or go fatal."""
        self._close_source()
        self._count(errors=1)
        if self.config.kind == "tcp-listen":
            self._source_state = "listening"
            self._set_status(f"{message}; waiting for next TCP client")
        elif self.config.reconnect and not self._stop_event.is_set():
            self._source_state = "retry"
            self._next_retry = time.monotonic() + self.config.reconnect_delay
            self._set_status(
                f"{message}; retrying in {self.config.reconnect_delay:g}s"
            )
        else:
            self._source_state = "closed"
            self.fatal_error = message
            self._set_status(message)

    def _close_source(self) -> None:
        # Selector registration is dropped by _desired_events() on the
        # next loop turn; unregistering a closed socket is handled
        # there.  Listener socket (tcp-listen) is kept.
        if self._source_sock is not None:
            try:
                self._source_sock.close()
            except OSError:
                pass
            self._source_sock = None
        if self._source_fd is not None:
            try:
                os.close(self._source_fd)
            except OSError:
                pass
            self._source_fd = None
        if self._source_serial is not None:
            self._source_serial.close()
            self._source_serial = None

    def _accept_tcp(self) -> None:
        try:
            conn, addr = self._listen_sock.accept()
        except (BlockingIOError, InterruptedError):
            return
        except OSError as exc:
            self._count(errors=1)
            self._set_status(f"TCP accept failed: {exc}")
            return
        conn.setblocking(False)
        self._source_sock = conn
        self._source_state = "connected"
        self._mark_connected()
        peer = f"[{addr[0]}]:{addr[1]}" if ":" in str(addr[0]) \
            else f"{addr[0]}:{addr[1]}"
        self._set_status(f"TCP client connected from {peer}")

    # -- data path ------------------------------------------------------------

    def _queue(self, buffer: bytearray, data: bytes) -> None:
        room = _MAX_BUFFER - len(buffer)
        if room <= 0:
            self._count(dropped_bytes=len(data))
            return
        if len(data) > room:
            self._count(dropped_bytes=len(data) - room)
            data = data[:room]
        buffer += data

    def _read_pty(self) -> None:
        try:
            data = os.read(self._master_fd, _READ_SIZE)
        except BlockingIOError:
            return
        except OSError:
            # EIO if the slave side vanished; we hold a slave fd, so
            # this should be transient -- avoid a busy spin.
            time.sleep(0.05)
            return
        if not data:
            time.sleep(0.05)
            return
        self._handle_virtual_data(data)

    def _handle_virtual_data(self, data: bytes) -> None:
        """Bytes arrived from the browser side (PTY or virtual COM)."""
        if self.config.kind in ("udp-listen", "udp-connect"):
            if self.config.kind == "udp-listen" and self._udp_peer is None:
                # Nobody has sent to us yet, so we have nowhere to reply.
                self._count(dropped_bytes=len(data))
                return
            if len(self._udp_queue) > 4096:
                self._count(dropped_bytes=len(data))
                return
            self._udp_queue.append(data)
        else:
            self._queue(self._to_source, data)

    def _flush_to_pty(self) -> None:
        """Flush buffered source bytes to the virtual device
        (PTY master on POSIX, com0com COM port on Windows)."""
        if not self._to_pty:
            return
        if self._virtual_serial is not None:
            try:
                written = self._virtual_serial.write(bytes(self._to_pty))
            except OSError as exc:
                self._count(errors=1, dropped_bytes=len(self._to_pty))
                self._to_pty.clear()
                self._set_status(f"virtual device write failed: {exc}")
                return
            del self._to_pty[:written]
            self._count(bytes_source_to_pty=written)
            return
        if self._master_fd is None:
            return
        try:
            written = os.write(self._master_fd, bytes(self._to_pty))
        except BlockingIOError:
            return
        except OSError as exc:
            self._count(errors=1, dropped_bytes=len(self._to_pty))
            self._to_pty.clear()
            self._set_status(f"virtual device write failed: {exc}")
            return
        del self._to_pty[:written]
        self._count(bytes_source_to_pty=written)

    def _source_event(self, mask: int) -> None:
        if self._source_state == "connecting":
            err = self._source_sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            if err == 0:
                self._source_state = "connected"
                self._mark_connected()
                self._set_status(f"connected to {self.config.describe()}")
            else:
                self._source_failed(
                    f"cannot connect to {self.config.describe()}: "
                    f"{os.strerror(err)}"
                )
            return
        if mask & selectors.EVENT_READ:
            self._read_source()
        if self._source_state == "connected" and mask & selectors.EVENT_WRITE:
            self._flush_to_source()

    def _read_source(self) -> None:
        kind = self.config.kind
        try:
            if kind in ("udp-listen", "udp-connect"):
                data, addr = self._source_sock.recvfrom(_READ_SIZE)
                if kind == "udp-listen":
                    self._udp_peer = addr
            elif kind in ("tcp-connect", "tcp-listen"):
                data = self._source_sock.recv(_READ_SIZE)
                if not data:
                    self._source_failed(f"{self.config.describe()} disconnected")
                    return
            else:  # tty
                if self._source_serial is not None:
                    # Windows: b"" is a read timeout, not EOF.
                    data = self._source_serial.read(_READ_SIZE)
                    if not data:
                        return
                else:
                    data = os.read(self._source_fd, _READ_SIZE)
                    if not data:
                        self._source_failed(
                            f"{self.config.describe()} disconnected (EOF)"
                        )
                        return
        except (BlockingIOError, InterruptedError):
            return
        except ConnectionRefusedError:
            return  # ICMP port-unreachable on connected UDP; keep going
        except OSError as exc:
            self._source_failed(f"{self.config.describe()} read failed: {exc}")
            return
        if data:
            self._queue(self._to_pty, data)
            self._flush_to_pty()  # opportunistic; selector retries the rest

    def _flush_to_source(self) -> None:
        kind = self.config.kind
        if kind in ("udp-listen", "udp-connect"):
            while self._udp_queue:
                data = self._udp_queue[0]
                try:
                    if kind == "udp-listen":
                        if self._udp_peer is None:
                            self._count(dropped_bytes=len(data))
                            self._udp_queue.pop(0)
                            continue
                        if self._udp_send_fallback:
                            sent = self._source_sock.send(data)
                        else:
                            try:
                                sent = self._source_sock.sendto(
                                    data, self._udp_peer
                                )
                            except PermissionError:
                                # Some sandboxes block the sendto()
                                # syscall but allow connected UDP send().
                                # Connect to the current peer and retry;
                                # note the socket then only receives
                                # from that peer until restarted.
                                self._source_sock.connect(self._udp_peer)
                                self._udp_send_fallback = True
                                self._set_status(
                                    "UDP sendto() not permitted; using "
                                    f"connected send() to {self._udp_peer}"
                                )
                                sent = self._source_sock.send(data)
                    else:
                        sent = self._source_sock.send(data)
                except (BlockingIOError, InterruptedError):
                    return
                except OSError as exc:
                    self._count(errors=1, dropped_bytes=len(data))
                    self._udp_queue.pop(0)
                    self._set_status(f"UDP send failed: {exc}")
                    continue
                self._udp_queue.pop(0)
                self._count(bytes_pty_to_source=sent)
            return

        if not self._to_source:
            return
        try:
            if self._source_sock is not None:
                sent = self._source_sock.send(bytes(self._to_source))
            elif self._source_serial is not None:
                sent = self._source_serial.write(bytes(self._to_source))
            else:
                sent = os.write(self._source_fd, bytes(self._to_source))
        except (BlockingIOError, InterruptedError):
            return
        except OSError as exc:
            self._source_failed(f"{self.config.describe()} write failed: {exc}")
            return
        del self._to_source[:sent]
        self._count(bytes_pty_to_source=sent)


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hgcs_bridge.py",
        description=(
            "Bridge UDP/TCP/TTY bytes to a virtual serial device that "
            "the HGCS web page can open via Web Serial. One file for "
            "Windows / Linux / macOS, standard library only: PTY "
            "symlink on Linux/macOS, com0com virtual COM on Windows."
        ),
        epilog=(
            "examples:\n"
            "  %(prog)s --web\n"
            "  %(prog)s --udp-listen 14540 --link /tmp/ttyACM_HGCS\n"
            "  %(prog)s --udp-listen 127.0.0.1:14540\n"
            "  %(prog)s --udp-connect 127.0.0.1:14550\n"
            "  %(prog)s --tcp-connect 127.0.0.1:5760\n"
            "  %(prog)s --tcp-listen 5760\n"
            "  %(prog)s --tty /dev/ttyUSB0 --baud 57600\n"
            "  %(prog)s --udp-listen 14540 --virtual-com COM10   (Windows)\n"
            "  %(prog)s --tty COM3 --baud 57600 --virtual-com COM10\n"
            "\n"
            "Then in the HGCS web page (Chrome/Edge, https or localhost),\n"
            "click Connect and pick the virtual device (default "
            "/tmp/ttyACM_HGCS on Linux/macOS; the other end of the\n"
            "com0com pair, e.g. COM11, on Windows).\n"
            "Ctrl-C stops the bridge and removes the symlink."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    source = parser.add_mutually_exclusive_group()
    source.add_argument(
        "--udp-listen", metavar="[HOST:]PORT",
        help="listen for UDP datagrams (e.g. SITL); replies go to the "
             "most recent sender. Bare PORT binds --host.",
    )
    source.add_argument(
        "--udp-connect", metavar="HOST:PORT",
        help="send/receive UDP with a fixed remote endpoint",
    )
    source.add_argument(
        "--tcp-connect", metavar="HOST:PORT",
        help="connect as TCP client (e.g. ArduPilot SITL 127.0.0.1:5760)",
    )
    source.add_argument(
        "--tcp-listen", metavar="[HOST:]PORT",
        help="listen for one TCP client at a time. Bare PORT binds --host.",
    )
    source.add_argument(
        "--tty", metavar="DEVICE",
        help="forward a real serial device (e.g. /dev/ttyUSB0 on "
             "Linux/macOS, COM3 on Windows)",
    )
    parser.add_argument(
        "--host", default="0.0.0.0",
        help="bind address for --udp-listen/--tcp-listen bare ports "
             "(default 0.0.0.0; use 127.0.0.1 to stay local-only)",
    )
    parser.add_argument(
        "--baud", type=int, default=57600,
        help="baud rate for --tty (default 57600; ignored otherwise)",
    )
    parser.add_argument(
        "--link", default=DEFAULT_LINK,
        help=f"virtual device symlink path, Linux/macOS "
             f"(default {DEFAULT_LINK})",
    )
    parser.add_argument(
        "--virtual-com", metavar="COMx", default=None,
        help="Windows: virtual COM port the bridge holds, one end of "
             "a com0com pair (e.g. COM10; browser picks COM11). "
             "Required on Windows, ignored elsewhere.",
    )
    parser.add_argument(
        "--virtual-baud", type=int, default=57600,
        help="baud for --virtual-com (default 57600)",
    )
    parser.add_argument(
        "--no-reconnect", action="store_true",
        help="do not auto-reconnect TCP/TTY sources after a drop",
    )
    parser.add_argument(
        "--reconnect-delay", type=float, default=1.0,
        help="seconds between reconnect attempts (default 1.0)",
    )
    parser.add_argument(
        "--web", "--gui", dest="web", action="store_true",
        help="open the small local web control interface (same on "
             "Windows/Linux/macOS; source options above pre-fill it). "
             "--gui is a compatibility alias.",
    )
    parser.add_argument(
        "--web-port", type=int, default=DEFAULT_WEB_PORT,
        help=f"port for --web interface (default {DEFAULT_WEB_PORT})",
    )
    parser.add_argument(
        "--web-host", default="127.0.0.1",
        help="bind address for --web interface (default 127.0.0.1; "
             "keep it local -- the interface can start/stop the bridge)",
    )
    parser.add_argument(
        "--no-browser", action="store_true",
        help="with --web, do not auto-open the browser",
    )
    return parser


def _config_from_args(args) -> SourceConfig | None:
    common = {
        "reconnect": not args.no_reconnect,
        "reconnect_delay": args.reconnect_delay,
    }
    if args.udp_listen:
        host, port = parse_host_port(args.udp_listen, default_host=args.host)
        return SourceConfig.udp_listen(port, host=host, **common)
    if args.udp_connect:
        host, port = parse_host_port(args.udp_connect)
        return SourceConfig.udp_connect(host, port, **common)
    if args.tcp_connect:
        host, port = parse_host_port(args.tcp_connect)
        return SourceConfig.tcp_connect(host, port, **common)
    if args.tcp_listen:
        host, port = parse_host_port(args.tcp_listen, default_host=args.host)
        return SourceConfig.tcp_listen(port, host=host, **common)
    if args.tty:
        return SourceConfig.tty(args.tty, baud=args.baud, **common)
    return None


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        config = _config_from_args(args)
    except ValueError as exc:
        parser.error(str(exc))

    if args.web:
        return run_web(
            initial=config,
            link_path=args.link,
            virtual_com=args.virtual_com,
            virtual_baud=args.virtual_baud,
            web_host=args.web_host,
            web_port=args.web_port,
            open_browser=not args.no_browser,
        )
    if config is None:
        parser.error(
            "choose a source: --udp-listen, --udp-connect, --tcp-connect, "
            "--tcp-listen, --tty, or --web"
        )

    def log(message: str) -> None:
        print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)

    bridge = VirtualTtyBridge(
        config,
        link_path=args.link,
        on_status=log,
        virtual_com=args.virtual_com,
        virtual_baud=args.virtual_baud,
    )
    def _sigterm(_signum, _frame):
        raise KeyboardInterrupt

    # Install before start() so an early Ctrl-C/SIGTERM still cleans
    # up the symlink / COM port instead of leaving it behind.
    try:
        signal.signal(signal.SIGTERM, _sigterm)
    except (ValueError, OSError):
        pass
    try:
        bridge.start()
    except KeyboardInterrupt:
        bridge.stop()
        return 130
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    log("pick this device in the HGCS web page; Ctrl-C to stop")

    try:
        while bridge.running:
            time.sleep(0.2)
    except KeyboardInterrupt:
        log("stopping...")
    finally:
        stats = bridge.stats
        bridge.stop()
    log(
        "done: source->device {bytes_source_to_pty} B, "
        "device->source {bytes_pty_to_source} B, "
        "dropped {dropped_bytes} B".format(**stats)
    )
    if bridge.fatal_error:
        print(f"error: {bridge.fatal_error}", file=sys.stderr)
        return 1
    return 0


# --------------------------------------------------------------------------
# Local web control interface (stdlib http.server; same on all platforms)
#
# Replaces the old tkinter window: no GUI toolkit, no pip packages.
#   GET  /              single-page HTML interface (embedded below)
#   GET  /api/status    JSON: running, counters, virtual device, log
#   POST /api/start     JSON body: source kind/host/port/device/baud,
#                       link (POSIX) or virtual_com (Windows)
#   POST /api/stop      stop the bridge (idempotent)
# Binds 127.0.0.1 by default -- it can start/stop the bridge, so keep
# it local unless you know why not.  Loopback binding alone does not
# stop drive-by CSRF from other web pages, so POSTs additionally
# require Content-Type: application/json and a loopback same-origin
# Origin/Referer when those headers are present (see _csrf_rejection).
# --------------------------------------------------------------------------

class BridgeController:
    """Owns at most one VirtualTtyBridge plus a status log.

    This is the object the web API drives; it is also directly usable
    from tests / other code without HTTP.
    """

    def __init__(self, initial: SourceConfig | None = None,
                 link_path: str = DEFAULT_LINK,
                 virtual_com: str | None = None,
                 virtual_baud: int = 57600) -> None:
        self._lock = threading.Lock()
        self._log_lock = threading.Lock()
        self._log: collections.deque[str] = collections.deque(maxlen=200)
        self._bridge: VirtualTtyBridge | None = None
        self.defaults = {
            "kind": initial.kind if initial else "udp-listen",
            "host": (initial.host if initial and initial.host
                     else "127.0.0.1"),
            "port": initial.port if initial and initial.port else 14540,
            "device": (initial.device if initial and initial.device
                       else ("COM3" if IS_WINDOWS else "/dev/ttyUSB0")),
            "baud": initial.baud if initial else 57600,
            "link_path": link_path,
            "virtual_com": virtual_com or "COM10",
            "virtual_baud": virtual_baud,
        }

    # -- log ---------------------------------------------------------------
    def _append_log(self, message: str) -> None:
        line = f"[{time.strftime('%H:%M:%S')}] {message}"
        with self._log_lock:
            self._log.append(line)

    # -- lifecycle -----------------------------------------------------------
    @staticmethod
    def _validated_payload(payload: dict | None) -> dict:
        """Strictly validate every known /api/start field.

        Returns a normalised dict containing only the fields that
        were present.  Any bad type -- ``port: null`` (the web UI
        sends that when the port box is cleared), ``port: "abc"``,
        ``reconnect: "yes"``, ``host: 123`` -- raises ValueError so
        the HTTP layer answers 400 JSON instead of crashing the
        handler with an uncaught TypeError.  Fields are validated
        even when the chosen kind does not use them, so a malformed
        request is rejected whole rather than half-applied.
        """
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            raise ValueError(
                f"payload must be a JSON object, got {payload!r}"
            )
        out: dict = {}
        for alias in ("kind", "source_kind", "type"):
            if alias in payload:
                kind = _field_str(payload, alias).replace("_", "-")
                out.setdefault("kind", kind)
        if "host" in payload:
            out["host"] = _field_str(payload, "host")
        if "port" in payload:
            out["port"] = _field_int(payload, "port",
                                     minimum=0, maximum=65535)
        if "device" in payload:
            out["device"] = _field_str(payload, "device")
        if "baud" in payload:
            out["baud"] = _field_int(payload, "baud",
                                     minimum=1, maximum=10_000_000)
        if "reconnect" in payload:
            out["reconnect"] = _field_bool(payload, "reconnect")
        if "reconnect_delay" in payload:
            out["reconnect_delay"] = _field_number(
                payload, "reconnect_delay", minimum=0.0, maximum=3600.0
            )
        for alias in ("link_path", "link"):
            if alias in payload:
                out.setdefault("link_path", _field_str(payload, alias))
        if "virtual_com" in payload:
            out["virtual_com"] = _field_str(payload, "virtual_com")
        if "virtual_baud" in payload:
            out["virtual_baud"] = _field_int(
                payload, "virtual_baud", minimum=1, maximum=10_000_000
            )
        return out

    def start_bridge(self, payload: dict | None = None) -> dict:
        payload = self._validated_payload(payload)
        with self._lock:
            if self._bridge is not None and self._bridge.running:
                raise ValueError("bridge is already running; stop it first")
            if self._bridge is not None:
                self._bridge.stop()  # dead/fatal bridge: clean up first
                self._bridge = None
            config = self._config_from_payload(payload)
            bridge = VirtualTtyBridge(
                config,
                link_path=payload.get("link_path",
                                      self.defaults["link_path"]),
                on_status=self._append_log,
                virtual_com=payload.get(
                    "virtual_com",
                    self.defaults["virtual_com"] if IS_WINDOWS else None,
                ),
                virtual_baud=payload.get(
                    "virtual_baud", self.defaults["virtual_baud"]),
            )
            bridge.start()  # bind/open errors propagate to the caller
            self._bridge = bridge
        self._append_log("pick the virtual device in the HGCS web page")
        return self.status_dict()

    def stop_bridge(self) -> dict:
        with self._lock:
            bridge, self._bridge = self._bridge, None
        if bridge is not None:
            bridge.stop()
            self._append_log("stopped")
        return self.status_dict()

    def _config_from_payload(self, payload: dict) -> SourceConfig:
        # Re-validate (idempotent on _validated_payload output) so
        # direct callers get the same strict types as the HTTP API.
        # In particular reconnect goes through _field_bool: the old
        # bool(payload["reconnect"]) turned "false" into True.
        payload = self._validated_payload(payload)
        kind = payload.get("kind", self.defaults["kind"])
        common = {}
        if "reconnect" in payload:
            common["reconnect"] = payload["reconnect"]
        if "reconnect_delay" in payload:
            common["reconnect_delay"] = payload["reconnect_delay"]
        if kind == "tty":
            device = payload.get("device", self.defaults["device"])
            baud = payload.get("baud", self.defaults["baud"])
            return SourceConfig.tty(device, baud=baud, **common)
        host = payload.get("host", self.defaults["host"])
        port = payload.get("port", self.defaults["port"])
        factory = {
            "udp-listen": SourceConfig.udp_listen,
            "udp-connect": SourceConfig.udp_connect,
            "tcp-connect": SourceConfig.tcp_connect,
            "tcp-listen": SourceConfig.tcp_listen,
        }.get(kind)
        if factory is None:
            raise ValueError(
                f"unknown source kind {kind!r}; expected udp-listen, "
                "udp-connect, tcp-connect, tcp-listen or tty"
            )
        if kind.endswith("listen"):
            return factory(port, host=host, **common)
        return factory(host, port, **common)

    # -- status ----------------------------------------------------------------
    def status_dict(self) -> dict:
        with self._lock:
            bridge = self._bridge
        if bridge is not None:
            stats = bridge.stats
            running = bridge.running
            status = bridge.status
            fatal = bridge.fatal_error
        else:
            stats = {
                "bytes_source_to_pty": 0, "bytes_pty_to_source": 0,
                "bytes_source_to_virtual": 0, "bytes_virtual_to_source": 0,
                "dropped_bytes": 0, "connections": 0, "reconnects": 0,
                "errors": 0, "source_port": None,
                "virtual_device": (
                    self.defaults["virtual_com"] if IS_WINDOWS
                    else self.defaults["link_path"]
                ),
                "virtual_com": self.defaults["virtual_com"],
                "link_path": self.defaults["link_path"],
                "slave_path": None, "source": None,
            }
            running = False
            status = "stopped"
            fatal = None
        with self._log_lock:
            log = list(self._log)
        return {
            "ok": True,
            "running": running,
            "status": status,
            "fatal_error": fatal,
            "platform": sys.platform,
            "is_windows": IS_WINDOWS,
            "virtual_device": stats.get("virtual_device"),
            "source": stats.get("source"),
            "source_port": stats.get("source_port"),
            "stats": stats,
            "defaults": self.defaults,
            "log": log,
            "windows_guidance": WINDOWS_GUIDANCE if IS_WINDOWS else None,
        }


_WEB_HTML = r"""<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HGCS virtual-serial bridge</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 1.5rem auto;
         max-width: 640px; padding: 0 1rem; line-height: 1.5; }
  label { display: block; margin: .6rem 0 .2rem; font-weight: 600; }
  input, select { width: 100%; box-sizing: border-box; padding: .45rem;
                  font-size: 1rem; }
  .row { display: flex; gap: .8rem; } .row > div { flex: 1; }
  button { font-size: 1rem; padding: .5rem 1.4rem; margin: 1rem .6rem 0 0;
           cursor: pointer; }
  button:disabled { cursor: default; opacity: .5; }
  #status { margin-top: 1rem; font-weight: 600; }
  #counters { font-variant-numeric: tabular-nums; }
  #log { background: #111; color: #ddd; padding: .8rem; height: 180px;
         overflow-y: auto; white-space: pre-wrap; font-size: .85rem; }
  .hint { color: #555; font-size: .9rem; }
  #win-note { display: none; background: #fff7e0; border: 1px solid #d8b13c;
              padding: .6rem .8rem; margin-top: 1rem; }
</style>
</head>
<body>
<h1>HGCS virtual-serial bridge</h1>
<p class="hint">把 UDP / TCP / 真實序列裝置轉成瀏覽器 Web Serial 能開的虛擬裝置。
同一份 <code>hgcs_bridge.py</code> 跑 Windows / Linux / macOS。</p>

<label for="kind">來源類型 Source</label>
<select id="kind">
  <option value="udp-listen">UDP listen（SITL 送到我們，如 14540）</option>
  <option value="udp-connect">UDP connect</option>
  <option value="tcp-connect">TCP connect（如 SITL 127.0.0.1:5760）</option>
  <option value="tcp-listen">TCP listen</option>
  <option value="tty">TTY / COM 裝置（數傳電台）</option>
</select>

<div class="row">
  <div><label for="host">Host</label><input id="host" value="127.0.0.1"></div>
  <div><label for="port">Port</label><input id="port" type="number" value="14540"></div>
</div>
<div class="row">
  <div><label for="device">TTY device / COM</label>
       <input id="device" value="/dev/ttyUSB0"></div>
  <div><label for="baud">Baud</label><input id="baud" type="number" value="57600"></div>
</div>
<label for="link_path">虛擬裝置路徑（Linux/macOS PTY link）</label>
<input id="link_path" value="/tmp/ttyACM_HGCS">
<label for="virtual_com">虛擬 COM（Windows，com0com 一端）</label>
<input id="virtual_com" value="COM10">
<p class="hint" id="virtual-hint"></p>

<div id="win-note"><strong>Windows：</strong>需先一次性安裝 com0com 並建立虛擬
COM pair（例如 COM10 &lt;-&gt; COM11）。bridge 佔 COM10，HGCS 網頁在 Web Serial
選擇器選另一端 COM11。沒有 com0com 就沒有虛擬裝置。</div>

<button id="start">啟動 Start</button>
<button id="stop" disabled>停止 Stop</button>
<div id="status">stopped</div>
<div id="counters">source-&gt;device 0 B&nbsp;&nbsp;device-&gt;source 0 B&nbsp;&nbsp;dropped 0 B</div>
<h2>Log</h2>
<pre id="log"></pre>

<script>
const $ = id => document.getElementById(id);
let defaultsApplied = false;

async function api(path, body) {
  const opts = body === undefined ? {} : {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body),
  };
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function applyDefaults(d) {
  if (!d) return;
  $("kind").value = d.kind; $("host").value = d.host;
  $("port").value = d.port; $("device").value = d.device;
  $("baud").value = d.baud; $("link_path").value = d.link_path;
  $("virtual_com").value = d.virtual_com;
}

function render(s) {
  if (!defaultsApplied) { applyDefaults(s.defaults); defaultsApplied = true; }
  $("win-note").style.display = s.is_windows ? "block" : "none";
  $("virtual-hint").textContent = s.is_windows
    ? "目前平台 Windows：虛擬裝置 = com0com pair，bridge 佔上面填的 COM，瀏覽器選另一端。"
    : "目前平台 " + s.platform + "：虛擬裝置 = PTY link 路徑，瀏覽器在 Web Serial 選它。";
  $("status").textContent = (s.running ? "running: " : "") + s.status +
    (s.virtual_device ? "  |  virtual device: " + s.virtual_device : "");
  const st = s.stats || {};
  $("counters").textContent =
    "source->device " + (st.bytes_source_to_virtual || 0) + " B   " +
    "device->source " + (st.bytes_virtual_to_source || 0) + " B   " +
    "dropped " + (st.dropped_bytes || 0) + " B   " +
    "connections " + (st.connections || 0);
  $("start").disabled = s.running;
  $("stop").disabled = !s.running;
  const log = $("log");
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
  log.textContent = (s.log || []).join("\n");
  if (atBottom) log.scrollTop = log.scrollHeight;
}

async function refresh() {
  try { render(await api("/api/status")); }
  catch (e) { $("status").textContent = "status error: " + e.message; }
}

$("start").onclick = async () => {
  try {
    render(await api("/api/start", {
      kind: $("kind").value,
      host: $("host").value.trim(),
      port: parseInt($("port").value, 10),
      device: $("device").value.trim(),
      baud: parseInt($("baud").value, 10),
      link_path: $("link_path").value.trim(),
      virtual_com: $("virtual_com").value.trim(),
    }));
  } catch (e) { alert("啟動失敗: " + e.message); refresh(); }
};
$("stop").onclick = async () => {
  try { render(await api("/api/stop", {})); }
  catch (e) { alert("停止失敗: " + e.message); refresh(); }
};

refresh();
setInterval(refresh, 500);
</script>
</body>
</html>
"""


_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _header_url_is_local(value: str, server_port: int, *,
                         allow_path: bool) -> bool:
    """True iff an Origin/Referer header is this bridge's own origin.

    Loopback host (localhost / 127.0.0.1 / ::1) *and* the same port
    the web interface is actually served on -- a random local dev
    server on another port is still a different origin and must not
    drive /api/start.  ``Origin: null`` (sandboxed iframe, file://)
    and unparseable values are not local.
    """
    value = value.strip()
    if not value or value.lower() == "null":
        return False
    try:
        parsed = urlparse(value)
        port = parsed.port  # raises ValueError on a bogus port
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    if parsed.username or parsed.password:
        return False
    hostname = (parsed.hostname or "").lower().rstrip(".")
    if hostname not in _LOOPBACK_HOSTS:
        return False
    effective_port = port if port is not None else (
        443 if parsed.scheme == "https" else 80
    )
    if effective_port != server_port:
        return False
    if not allow_path and parsed.path not in ("", "/"):
        return False
    return True


def make_web_server(host: str = "127.0.0.1", port: int = DEFAULT_WEB_PORT,
                    controller: BridgeController | None = None,
                    initial: SourceConfig | None = None,
                    link_path: str = DEFAULT_LINK,
                    virtual_com: str | None = None,
                    virtual_baud: int = 57600) -> ThreadingHTTPServer:
    """Build (but do not start) the local web-interface HTTP server.

    ``port=0`` picks a free port -- read it back from
    ``server.server_address[1]`` (tests do this).
    """
    if controller is None:
        controller = BridgeController(
            initial=initial, link_path=link_path,
            virtual_com=virtual_com, virtual_baud=virtual_baud,
        )

    class Handler(BaseHTTPRequestHandler):
        server_version = "HGCSBridge/1.0"

        def log_message(self, fmt, *args):  # keep the console clean
            pass

        def _send(self, code: int, body: bytes, content_type: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, code: int, obj: dict) -> None:
            self._send(code, json.dumps(obj).encode("utf-8"),
                       "application/json; charset=utf-8")

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path in ("/", "/index.html"):
                self._send(200, _WEB_HTML.encode("utf-8"),
                           "text/html; charset=utf-8")
            elif path == "/api/status":
                self._send_json(200, controller.status_dict())
            else:
                self._send_json(404, {"ok": False,
                                      "error": f"not found: {path}"})

        def _csrf_rejection(self) -> tuple[int, str] | None:
            """CSRF gate for the state-changing POST endpoints.

            Binding 127.0.0.1 is NOT a defence: any web page the user
            visits can fire a CORS "simple request" (text/plain, no
            preflight) at http://127.0.0.1:8765/api/start and start
            or stop the bridge blind.  So a POST must prove it is
            our own UI or a local non-browser client:

            * Origin / Referer, when present, must be this server's
              own loopback origin (same host class, same port);
              anything else -- https://evil.example, Origin: null,
              another localhost port -- is 403.
            * Sec-Fetch-Site, when present, must be same-origin/none.
            * Content-Type must be application/json.  A cross-origin
              page cannot send that without a CORS preflight, which
              this server never approves, so requiring it kills the
              simple-request drive-by.  Local CLI/curl clients send
              no Origin and are allowed, but still need JSON.

            Returns (status, error) to reject, or None to proceed.
            Nothing is started/stopped on a rejection.
            """
            server_port = self.server.server_address[1]
            origin = self.headers.get("Origin")
            if origin is not None and not _header_url_is_local(
                    origin, server_port, allow_path=False):
                return 403, f"forbidden Origin: {origin!r}"
            referer = self.headers.get("Referer")
            if referer is not None and not _header_url_is_local(
                    referer, server_port, allow_path=True):
                return 403, f"forbidden Referer: {referer!r}"
            fetch_site = self.headers.get("Sec-Fetch-Site")
            if fetch_site is not None and fetch_site.strip().lower() \
                    not in ("same-origin", "none"):
                return 403, f"forbidden Sec-Fetch-Site: {fetch_site!r}"
            content_type = self.headers.get("Content-Type") or ""
            media_type = content_type.split(";", 1)[0].strip().lower()
            if media_type != "application/json":
                return 415, (
                    "Content-Type must be application/json, "
                    f"got {content_type!r}"
                )
            return None

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path not in ("/api/start", "/api/stop"):
                self._send_json(404, {"ok": False,
                                      "error": f"not found: {path}"})
                return
            rejection = self._csrf_rejection()
            if rejection is not None:
                code, error = rejection
                self._send_json(code, {"ok": False, "error": error})
                return
            if self.headers.get("Transfer-Encoding") is not None:
                self._send_json(400, {"ok": False, "error":
                                      "Transfer-Encoding not supported"})
                return
            raw_length = self.headers.get("Content-Length")
            if raw_length is None:
                length = 0
            else:
                text = raw_length.strip()
                # Digits only: a negative, signed, fractional or
                # junk Content-Length is a 400, never silently 0
                # (and never passed to rfile.read()).
                if re.fullmatch(r"[0-9]+", text) is None:
                    self._send_json(400, {"ok": False, "error":
                                          f"bad Content-Length: "
                                          f"{raw_length!r}"})
                    return
                if len(text) > 18:
                    self._send_json(413, {"ok": False,
                                          "error": "request body too large"})
                    return
                length = int(text)
            if length > _MAX_REQUEST_BODY:
                self._send_json(413, {"ok": False,
                                      "error": "request body too large"})
                return
            raw = self.rfile.read(length) if length > 0 else b""
            if len(raw) < length:
                self._send_json(400, {"ok": False,
                                      "error": "incomplete request body"})
                return
            try:
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                if not isinstance(payload, dict):
                    raise ValueError("JSON body must be an object")
            except (ValueError, UnicodeDecodeError) as exc:
                self._send_json(400, {"ok": False,
                                      "error": f"bad JSON: {exc}"})
                return
            try:
                if path == "/api/start":
                    result = controller.start_bridge(payload)
                else:
                    result = controller.stop_bridge()
            except (ValueError, TypeError, OSError, RuntimeError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return
            except Exception as exc:  # never drop the connection silently
                self._send_json(500, {"ok": False,
                                      "error": f"internal error: {exc}"})
                return
            self._send_json(200, result)

    class _Server(ThreadingHTTPServer):
        # ThreadingHTTPServer defaults to AF_INET; an IPv6 web host
        # (e.g. --web-host ::1) needs AF_INET6 to bind at all.
        address_family = socket.AF_INET6 if ":" in host else socket.AF_INET

    server = _Server((host, port), Handler)
    server.daemon_threads = True
    server.controller = controller  # type: ignore[attr-defined]
    return server


def run_web(initial: SourceConfig | None = None,
            link_path: str = DEFAULT_LINK,
            virtual_com: str | None = None,
            virtual_baud: int = 57600,
            web_host: str = "127.0.0.1",
            web_port: int = DEFAULT_WEB_PORT,
            open_browser: bool = True) -> int:
    """Serve the local web control interface until Ctrl-C."""
    controller = BridgeController(
        initial=initial, link_path=link_path,
        virtual_com=virtual_com, virtual_baud=virtual_baud,
    )
    try:
        server = make_web_server(web_host, web_port, controller=controller)
    except OSError as exc:
        print(f"error: cannot bind web interface {web_host}:{web_port}: {exc}",
              file=sys.stderr)
        return 1
    url_host = f"[{web_host}]" if ":" in web_host else web_host
    url = f"http://{url_host}:{server.server_address[1]}/"
    print(f"HGCS bridge web interface: {url}", flush=True)
    print("Ctrl-C to stop.", flush=True)
    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass  # headless box: the printed URL still works

    def _sigterm(_signum, _frame):
        raise KeyboardInterrupt

    try:
        signal.signal(signal.SIGTERM, _sigterm)
    except (ValueError, OSError):
        pass  # not the main thread / unsupported: Ctrl-C still works
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("stopping...", flush=True)
    finally:
        controller.stop_bridge()
        server.shutdown()
        server.server_close()
    return 0


def run_gui(initial: SourceConfig | None = None,
            link_path: str = DEFAULT_LINK, **kwargs) -> int:
    """Compatibility alias: the old GUI is now the local web interface."""
    return run_web(initial=initial, link_path=link_path, **kwargs)


if __name__ == "__main__":
    raise SystemExit(main())
