"""Tests for UCI engine spawn handshake timeout handling."""

import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from chess_harness.engine import DEFAULT_UCI_TIMEOUT, UciEngineAdapter


def test_uci_timeout_retries_once_after_handshake_timeout():
    engine = MagicMock()
    with patch(
        "chess_harness.engine.chess.engine.SimpleEngine.popen_uci",
        side_effect=[TimeoutError(), engine],
    ) as popen:
        adapter = UciEngineAdapter("fake-stockfish", uci_timeout=0.01)
        assert adapter.engine is engine
        assert popen.call_count == 2
        adapter.quit()


def test_uci_timeout_error_names_the_timeout_not_empty():
    with patch(
        "chess_harness.engine.chess.engine.SimpleEngine.popen_uci",
        side_effect=TimeoutError(),
    ) as popen:
        with pytest.raises(RuntimeError) as excinfo:
            UciEngineAdapter("fake-stockfish", uci_timeout=0.01)
    assert popen.call_count == 2
    message = str(excinfo.value)
    assert "timed out" in message
    assert "fake-stockfish" in message
    assert not message.rstrip().endswith(":")


def test_uci_deterministic_failure_does_not_retry():
    with patch(
        "chess_harness.engine.chess.engine.SimpleEngine.popen_uci",
        side_effect=RuntimeError("engine process died unexpectedly (exit code: 1)"),
    ) as popen:
        with pytest.raises(RuntimeError) as excinfo:
            UciEngineAdapter("fake-stockfish", uci_timeout=0.01)
    assert popen.call_count == 1
    assert "engine process died" in str(excinfo.value)


def test_engine_spawned_without_console_window_on_windows():
    import subprocess
    import sys

    engine = MagicMock()
    with patch(
        "chess_harness.engine.chess.engine.SimpleEngine.popen_uci",
        return_value=engine,
    ) as popen:
        adapter = UciEngineAdapter("fake-stockfish", uci_timeout=0.01)
        adapter.quit()
    if sys.platform == "win32":
        assert popen.call_args.kwargs.get("creationflags") == subprocess.CREATE_NO_WINDOW
    else:
        assert "creationflags" not in popen.call_args.kwargs


def test_concurrent_get_adapter_spawns_pool_once():
    from concurrent.futures import ThreadPoolExecutor

    from chess_harness.engine import OpponentEngineManager
    from chess_harness.opponents import get_catalog

    with patch(
        "chess_harness.engine.chess.engine.SimpleEngine.popen_uci",
        return_value=MagicMock(),
    ) as popen:
        mgr = OpponentEngineManager()
        opp = get_catalog().get("stockfish-handicap:noise10")
        with ThreadPoolExecutor(max_workers=8) as ex:
            adapters = list(ex.map(lambda _: mgr.get_adapter(opp), range(8)))
        assert popen.call_count == 1
        assert all(a is adapters[0] for a in adapters)
        mgr.release()


def test_default_uci_timeout_is_generous_for_cold_first_exec():
    # python-chess raises a bare TimeoutError past this budget; a warm spawn
    # takes ~0.5s, so the default must leave ample head-room for a cold one.
    assert DEFAULT_UCI_TIMEOUT >= 20.0
