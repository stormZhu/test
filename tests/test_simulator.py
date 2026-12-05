import unittest
from dataclasses import replace
from datetime import date, datetime, time, timedelta
from decimal import Decimal as D
from pathlib import Path

from engine import Config, Simulator, breakout_signal, run_backtest, trend
from market import CsvMarketSource, JST, MarketDataError, MarketEvent, Minute, ReplayMarketSource

DAY = date(2026, 12, 4)
SYMBOL = "8253.T"
HEADER = "timestamp_jst,open,high,low,close,volume\n"
SAMPLE = Path(__file__).resolve().parents[1] / "8253.T-20261204-1m.csv"


def at(hour, minute):
    return datetime.combine(DAY, time(hour, minute), JST)


def bar(stamp, price, high=None, low=None, close=None, volume=100):
    price = D(price)
    return Minute(stamp, price, D(high) if high is not None else price,
                  D(low) if low is not None else price, D(close) if close is not None else price, volume)


def signal_window(direction=1, start=None):
    start = start or at(9, 0)
    return [
        bar(start + timedelta(minutes=index), 100 if index < 5 else 100 + direction)
        for index in range(10)
    ]


class SimulatorTests(unittest.TestCase):
    def setUp(self):
        self.config = Config(algorithm="endpoints", lookback=2, threshold=D(".5"),
                             take_profit=D("1"), stop_loss=D("1"), shares=10)

    def simulate(self, bars, config=None):
        result = run_backtest(ReplayMarketSource(bars), SYMBOL, DAY, config or self.config)
        self.assertEqual(sum(item["net"] for item in result["trades"]),
                         result["metrics"]["equity"] - (config or self.config).capital)
        return result

    def test_sample_and_replay_match(self):
        source = CsvMarketSource(SAMPLE.read_text(encoding="utf-8-sig"))
        batch = run_backtest(source, SYMBOL, DAY, Config())
        replay = run_backtest(ReplayMarketSource(item.bar for item in source.events(SYMBOL, DAY)),
                              SYMBOL, DAY, Config())
        for key in ("trades", "signals", "metrics", "candles", "frames", "quality"):
            self.assertEqual(batch[key], replay[key])
        self.assertEqual(source.summary()["days"][0]["count"], 320)
        self.assertEqual(batch["quality"]["complete_candles"], 62)
        self.assertEqual(batch["quality"]["missing_minutes"], 7)
        self.assertEqual(batch["metrics"]["net"], D("-2473.20"))
        self.assertEqual(batch["metrics"]["trades"], 11)
        self.assertEqual(batch["metrics"]["wins"], 3)
        self.assertEqual(batch["trades"][-1]["exit_at"], at(15, 30))

    def test_trend_methods_use_different_information(self):
        prices = [D("100"), D("110"), D("100"), D("100")]
        self.assertEqual(trend(prices, "endpoints"), D(0))
        self.assertEqual(trend(prices, "regression"), D(-3))

    def test_breakout_uses_historical_highs_lows_and_volatility(self):
        prior = [bar(at(9, 0), 100, high=102, low=98), bar(at(9, 5), 103, high=104, low=103)]
        for close, direction, reason in (
            ("105.25", 1, "confirmed"), ("96.75", -1, "confirmed"),
            ("105.00", 0, "below_buffer"), ("104.75", 0, "below_buffer"), ("103", 0, "inside"),
        ):
            with self.subTest(close=close):
                check = prior + [bar(at(9, 10), close, high=110, low=90)]
                actual, _, basis = breakout_signal(check, D(".25"))
                self.assertEqual(actual, direction)
                self.assertEqual(basis["reason"], reason)
                self.assertEqual(basis["average_range"], D(4))
                self.assertEqual(basis["buffer"], D(1))
                self.assertEqual((basis["lower"], basis["upper"]), (D(98), D(104)))

    def test_breakout_enters_next_minute_after_confirmed_close(self):
        config = replace(self.config, algorithm="breakout", atr_buffer=D(".25"))
        bars = [bar(at(9, minute), 100, high=102, low=98) for minute in range(10)]
        bars.extend(bar(at(9, minute), 104) for minute in range(10, 15))
        bars.append(bar(at(9, 15), 105))
        result = self.simulate(bars, config)
        signal = result["signals"][0]
        self.assertEqual(signal["at"], at(9, 15))
        self.assertEqual(signal["known_at"], at(9, 16))
        self.assertEqual(signal["basis"]["reason"], "confirmed")
        self.assertEqual(result["trades"][0]["entry_price"], D(105))

    def test_breakout_warms_up_again_after_a_missing_minute(self):
        config = replace(self.config, algorithm="breakout")
        bars = [
            bar(at(9, minute), 100 + minute // 5) for minute in range(25)
            if minute != 11
        ]
        result = self.simulate(bars, config)
        self.assertFalse(result["signals"])
        self.assertEqual(result["quality"]["complete_candles"], 4)

    def test_long_take_profit_and_two_sided_costs(self):
        config = replace(self.config, fee=D(2), slippage_bps=D(10))
        result = self.simulate(signal_window() + [bar(at(9, 10), 100, high=102, low=100, close=101)], config)
        trade = result["trades"][0]
        self.assertEqual(trade["entry_at"], at(9, 10))
        self.assertEqual(trade["entry_market_open"], D(100))
        self.assertEqual(trade["entry_price"], D("100.100000"))
        self.assertEqual(trade["take_profit_price"], D("101.101000"))
        self.assertEqual(trade["exit_reference_price"], trade["take_profit_price"])
        self.assertEqual(trade["exit_bar"], {"open": D(100), "high": D(102), "low": D(100)})
        self.assertEqual(trade["exit_price"], D("100.999899"))
        self.assertEqual(trade["fees"], D(4))
        self.assertEqual(trade["net"], D("4.998990"))
        self.assertEqual(trade["reason"], "take_profit")
        self.assertEqual(result["signals"][0]["known_at"], at(9, 11))

    def test_short_take_profit(self):
        result = self.simulate(signal_window(-1) + [bar(at(9, 10), 100, high=100, low=98, close=99)])
        trade = result["trades"][0]
        self.assertEqual((trade["direction"], trade["exit_price"], trade["net"]), (-1, D(99), D(10)))

    def test_long_and_short_dual_touch_favor_stop(self):
        for direction in (1, -1):
            with self.subTest(direction=direction):
                result = self.simulate(signal_window(direction) + [bar(at(9, 10), 100, high=102, low=98)])
                trade = result["trades"][0]
                self.assertEqual(trade["reason"], "stop_loss")
                self.assertEqual(trade["net"], D(-10))
                self.assertTrue(trade["ambiguous"])
                self.assertEqual(trade["exit_reference_price"], trade["stop_loss_price"])
                self.assertEqual(trade["exit_bar"]["high"], D(102))
                self.assertEqual(trade["exit_bar"]["low"], D(98))

    def test_stop_loss_at_open_can_exceed_configured_loss(self):
        for direction in (1, -1):
            with self.subTest(direction=direction):
                result = self.simulate(signal_window(direction) + [
                    bar(at(9, 10), 100),
                    bar(at(9, 11), 100 - 3 * direction, high=104, low=96),
                ])
                trade = result["trades"][0]
                self.assertEqual(trade["exit_phase"], "open")
                self.assertEqual(trade["exit_reference_price"], trade["exit_bar"]["open"])
                self.assertEqual(trade["net"], D(-30))
                self.assertFalse(trade["ambiguous"])

    def test_missing_minute_cancels_open_and_resets_trend_window(self):
        bars = signal_window() + [bar(at(9, minute), 103) for minute in range(11, 20)]
        result = self.simulate(bars)
        self.assertEqual(result["trades"], [])
        self.assertEqual(result["signals"][0]["status"], "missing_minute")
        self.assertEqual(len(result["signals"]), 1)
        self.assertEqual(result["quality"]["complete_candles"], 3)

    def test_zero_volume_and_insufficient_capital_cancel_open(self):
        for status, volume, config in (
            ("zero_volume", 0, self.config),
            ("insufficient_funds", 100, replace(self.config, capital=D(990))),
        ):
            with self.subTest(status=status):
                result = self.simulate(signal_window() + [bar(at(9, 10), 100, volume=volume)], config)
                self.assertEqual(result["signals"][0]["status"], status)
                self.assertEqual(result["metrics"]["trades"], 0)
                self.assertIsNone(result["metrics"]["win_pct"])

    def test_clear_lunch_trend_but_keep_position(self):
        bars = signal_window(start=at(11, 15)) + [
            bar(at(11, 25), 100), bar(at(11, 30), 100, volume=0),
            bar(at(12, 30), 98), bar(at(15, 30), 100, volume=0),
        ]
        result = self.simulate(bars)
        self.assertEqual(result["quality"]["close_source"], "auction")
        self.assertEqual(len(result["signals"]), 1)
        trade = result["trades"][0]
        self.assertEqual((trade["entry_at"], trade["exit_at"]), (at(11, 25), at(12, 30)))
        self.assertEqual((trade["exit_phase"], trade["net"]), ("open", D(-20)))

    def test_reverse_signal_is_logged_without_closing(self):
        bars = signal_window() + [bar(at(9, minute), 99, volume=100) for minute in range(10, 15)]
        config = replace(self.config, take_profit=D(10), stop_loss=D(10))
        result = self.simulate(bars + [bar(at(15, 30), 101, volume=0)], config)
        self.assertEqual(result["signals"][1]["status"], "holding")
        self.assertEqual(result["signals"][1]["direction"], -1)
        self.assertEqual(result["trades"][0]["exit_price"], D(101))
        self.assertEqual(result["trades"][0]["exit_phase"], "auction")

    def test_session_boundary_does_not_open_and_auction_is_separate(self):
        bars = signal_window(start=at(15, 15)) + [bar(at(15, 30), 103, volume=0)]
        result = self.simulate(bars)
        self.assertEqual(result["signals"][0]["status"], "session_end")
        self.assertEqual(result["trades"], [])
        self.assertEqual(result["quality"]["complete_candles"], 2)

    def test_fallback_uses_latest_continuous_trade_reference(self):
        result = self.simulate(signal_window() + [
            bar(at(9, 10), 100), bar(at(15, 24), "100.50"), bar(at(15, 29), 101),
        ])
        trade = result["trades"][0]
        self.assertEqual(result["quality"]["ignored_rows"], 1)
        self.assertEqual(trade["exit_at"], at(15, 30))
        self.assertEqual(trade["reference_at"], at(15, 24))
        self.assertEqual(trade["exit_reference_price"], D("100.5"))
        self.assertEqual(trade["exit_price"], D("100.5"))
        self.assertEqual(trade["exit_phase"], "estimated")

    def test_future_source_contract_accepts_status_and_rejects_stale_bars(self):
        simulator = Simulator(SYMBOL, DAY, self.config)
        simulator.feed(MarketEvent(SYMBOL, at(9, 0), "connected"))
        simulator.feed(MarketEvent(SYMBOL, at(9, 1), "ready", bar(at(9, 0), 100)))
        with self.assertRaises(MarketDataError):
            simulator.feed(MarketEvent(SYMBOL, at(9, 2), "ready", bar(at(9, 0), 100)))
        self.assertEqual([event["status"] for event in simulator.finish()["source_updates"]],
                         ["connected", "ready"])


class InputTests(unittest.TestCase):
    def test_multiday_defaults_latest_and_normalizes_offsets(self):
        content = HEADER + "2026-12-03T00:00:00Z,100,102,99,100,20\n2026-12-04 09:01,100,102,99,101,30\n"
        source = CsvMarketSource(content)
        self.assertEqual([item["date"] for item in source.summary()["days"]], ["2026-12-04", "2026-12-03"])
        prior = next(source.events(SYMBOL, date(2026, 12, 3)))
        self.assertEqual(prior.bar.start.hour, 9)

    def test_errors_include_line_numbers(self):
        sample_row = "2026-12-04T09:00:00+09:00,100,102,99,100,20\n"
        for content, line in (
            ("open,close\n", 1),
            (HEADER + "2026-12-04,100,102,99,100,20\n", 2),
            (HEADER + "2026-12-04T09:00,100,99,99,100,20\n", 2),
            (HEADER + sample_row + sample_row, 3),
        ):
            with self.subTest(content=content):
                with self.assertRaisesRegex(MarketDataError, f"第 {line} 行"):
                    CsvMarketSource(content)

    def test_invalid_parameters(self):
        for key, value in (("stop_loss", 0), ("lookback", "2.5"), ("fee", "NaN"),
                           ("algorithm", []), ("capital", -1), ("atr_buffer", -1)):
            with self.subTest(key=key):
                with self.assertRaises(ValueError):
                    Config.parse({key: value})


if __name__ == "__main__":
    unittest.main()
